// Ponte com o servidor do protocolo de IDE do Claude Code (backend): atende openFile/openDiff/… e envia seleção.
import { monaco } from './monaco'
import { wsUrl, events, debounce, fileUri } from './ui'
import { editors, docs, openClaudeDiff, closeClaudeDiff, closeAllClaudeDiffs } from './editors'
import { languageOf } from './monaco'

let ws: WebSocket | null = null
export const ide = { port: 0, clients: 0 }

function send(o: any) { if (ws?.readyState === 1) ws.send(JSON.stringify(o)) }

function connect() {
  ws = new WebSocket(wsUrl('/ws/bus'))
  ws.onopen = () => pushState()
  ws.onmessage = async e => {
    const m = JSON.parse(e.data)
    if (m.type === 'call') {
      let result: any
      try { result = await handle(m.tool, m.args || {}) } catch (err: any) { result = { success: false, message: String(err?.message || err) } }
      send({ type: 'result', id: m.id, result })
    } else if (m.type === 'ide') { ide.port = m.port; ide.clients = m.clients; events.emit('ide-clients', m.clients) }
    else if (m.type === 'closeDiff') closeClaudeDiff(m.tab)
    else if (m.type === 'closeAllDiffs') closeAllClaudeDiffs()
    else if (m.type === 'claudeExec') events.emit('claude-exec', m)
    else if (m.type === 'visual') import('./visual').then(v => v.openVisual({ path: m.path }))
  }
  ws.onclose = () => setTimeout(connect, 1000)
}

async function handle(tool: string, a: any): Promise<any> {
  switch (tool) {
    case 'openFile': {
      const t = await editors.open(a.filePath, { preview: !!a.preview, background: a.makeFrontmost === false })
      if (t && (a.startText || a.endText)) {
        const ed = editors.editor, model = ed.getModel()
        if (model) {
          const text = model.getValue()
          const s = a.startText ? text.indexOf(a.startText) : 0
          if (s >= 0) {
            let e = a.endText ? text.indexOf(a.endText, s) : s + (a.startText?.length || 0)
            if (e >= 0 && a.endText) e += a.endText.length
            const sp = model.getPositionAt(s), ep = model.getPositionAt(Math.max(e, s))
            const sel = new monaco.Selection(sp.lineNumber, sp.column, ep.lineNumber, a.selectToEndOfLine ? model.getLineMaxColumn(ep.lineNumber) : ep.column)
            ed.setSelection(sel); ed.revealRangeInCenter(sel)
          }
        }
      }
      if (a.makeFrontmost === false) {
        const d = docs.get(a.filePath)
        return { success: true, filePath: a.filePath, languageId: languageOf(a.filePath), lineCount: d?.model.getLineCount() || 0 }
      }
      return `Opened file: ${a.filePath}`
    }
    case 'openDiff': return openClaudeDiff(a)
    case 'checkDocumentDirty': {
      const t = editors.tabs.find(x => x.path === a.filePath)
      if (!t) return { success: false, message: `Document not open: ${a.filePath}` }
      return { success: true, filePath: a.filePath, isDirty: !!t.dirty, isUntitled: false }
    }
    case 'saveDocument': {
      const t = editors.tabs.find(x => x.path === a.filePath)
      if (!t) return { success: false, message: `Document not open: ${a.filePath}` }
      await t.save?.()
      return { success: true, filePath: a.filePath, saved: true, message: 'Document saved successfully' }
    }
    case 'getDiagnostics': return diagnostics(a.uri)
  }
  return { success: false, message: 'ferramenta desconhecida' }
}

const SEV: Record<number, string> = { 8: 'Error', 4: 'Warning', 2: 'Information', 1: 'Hint' }
export function diagnostics(uri?: string) {
  const byUri = new Map<string, any[]>()
  for (const m of monaco.editor.getModelMarkers({})) {
    if (m.resource.scheme !== 'file') continue
    const u = 'file://' + m.resource.path
    if (uri && u !== uri && m.resource.path !== uri.replace(/^file:\/\//, '')) continue
    const arr = byUri.get(u) || byUri.set(u, []).get(u)!
    arr.push({ message: m.message, severity: SEV[m.severity] || 'Error', source: m.source, code: m.code,
      range: { start: { line: m.startLineNumber - 1, character: m.startColumn - 1 }, end: { line: m.endLineNumber - 1, character: m.endColumn - 1 } } })
  }
  return [...byUri].map(([uri, diagnostics]) => ({ uri, diagnostics }))
}

const pushState = debounce(() => {
  const active = editors.active
  send({
    type: 'state',
    editors: editors.tabs.filter(t => t.path).map(t => ({ uri: fileUri(t.path), isActive: t === active, label: t.title, languageId: languageOf(t.path!), isDirty: !!t.dirty })),
    notebook: active?.kind === 'notebook' ? active.path : null,
  })
}, 200)

export function startIdeBus() {
  connect()
  events.on('selection', (s: any) => send({ type: 'selection', selection: { text: s.text, filePath: s.filePath, fileUrl: s.fileUrl, selection: s.selection } }))
  events.on('active-tab', pushState)
  events.on('saved', pushState)
  events.on('at-mention', (m: any) => {
    send({ type: 'at_mention', ...m })
    events.emit('show-claude-terminal')
  })
}
