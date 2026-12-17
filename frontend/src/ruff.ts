// Ruff integrado: avisos de lint enquanto você digita (com correções no Ctrl+.), "corrigir tudo" e formatação de Python.
import { monaco } from './monaco'
import { api, debounce, toast, upath } from './ui'
import { t } from './i18n'
import { app } from './state'

const OWNER = 'ruff'
type Fix = { message: string, safe: boolean, edits: { row: number, col: number, endRow: number, endCol: number, content: string }[] }
type Item = { code: string, message: string, url?: string, row: number, col: number, endRow: number, endCol: number, fix: Fix | null }
const fixes = new WeakMap<monaco.editor.ITextModel, Map<string, Item>>()
const attached = new WeakSet<monaco.editor.ITextModel>()
export const ruffEnabled = () => app.settings?.ruff !== false
const pathOf = (m: monaco.editor.ITextModel) => upath(m.uri)
const isCell = (m: monaco.editor.ITextModel) => m.uri.scheme === 'wncell'
const key = (r: { startLineNumber: number, startColumn: number }, code: string) => `${r.startLineNumber}:${r.startColumn}:${code}`

async function lint(model: monaco.editor.ITextModel) {
  if (model.isDisposed() || model.getLanguageId() !== 'python') return
  if (!ruffEnabled()) { monaco.editor.setModelMarkers(model, OWNER, []); return }
  const v = model.getVersionId()
  const r = await api('/api/ruff/check', { text: model.getValue(), path: pathOf(model), cell: isCell(model) }).catch(() => null)
  if (!r || model.isDisposed() || model.getVersionId() !== v) return
  const map = new Map<string, Item>()
  monaco.editor.setModelMarkers(model, OWNER, (r.items as Item[]).map(i => {
    const range = { startLineNumber: i.row, startColumn: i.col, endLineNumber: i.endRow, endColumn: Math.max(i.endCol, i.row === i.endRow ? i.col + 1 : i.endCol) }
    map.set(key(range, i.code), i)
    return {
      ...range, owner: OWNER, source: 'Ruff', message: i.message,
      code: i.url ? { value: i.code, target: monaco.Uri.parse(i.url) } : i.code,
      severity: i.code === 'syntax' ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
      tags: /^F401|F841/.test(i.code) ? [monaco.MarkerTag.Unnecessary] : undefined,
    }
  }))
  fixes.set(model, map)
}

function attach(model: monaco.editor.ITextModel) {
  if (attached.has(model) || model.getLanguageId() !== 'python') return
  attached.add(model)
  const run = debounce(() => lint(model), 450)
  model.onDidChangeContent(run)
  lint(model)
}
monaco.editor.onDidCreateModel(m => { attach(m); m.onDidChangeLanguage(() => attach(m)) })
for (const m of monaco.editor.getModels()) attach(m)
export function relintAll() { for (const m of monaco.editor.getModels()) if (m.getLanguageId() === 'python') lint(m) }

const toEdit = (model: monaco.editor.ITextModel, f: Fix) => f.edits.map(e => ({
  resource: model.uri, versionId: model.getVersionId(),
  textEdit: { range: new monaco.Range(e.row, e.col, e.endRow, e.endCol), text: e.content },
}))

monaco.languages.registerCodeActionProvider('python', {
  provideCodeActions(model, _range, ctx) {
    const map = fixes.get(model)
    const actions: monaco.languages.CodeAction[] = []
    const ms = ctx.markers.filter(m => m.owner === OWNER)
    for (const m of ms) {
      const i = map?.get(key(m, String(typeof m.code === 'object' ? m.code.value : m.code)))
      if (!i) continue
      if (i.fix?.edits.length) actions.push({ title: `Ruff: ${i.fix.message || t('corrigir')} (${i.code})`, kind: 'quickfix', diagnostics: [m], isPreferred: i.fix.safe, edit: { edits: toEdit(model, i.fix) } })
      if (i.code !== 'syntax') {
        const line = model.getLineContent(m.startLineNumber)
        const noqa = /#\s*noqa(:\s*[\w, ]+)?\s*$/.exec(line)
        const text = noqa ? line.replace(/#\s*noqa(:\s*([\w, ]+))?\s*$/, (_s, _a, codes) => `# noqa: ${codes ? codes.trim() + ', ' : ''}${i.code}`) : `${line}  # noqa: ${i.code}`
        actions.push({ title: t('Ruff: ignorar {code} nesta linha', { code: i.code }), kind: 'quickfix', diagnostics: [m],
          edit: { edits: [{ resource: model.uri, versionId: model.getVersionId(), textEdit: { range: new monaco.Range(m.startLineNumber, 1, m.startLineNumber, line.length + 1), text } }] } })
      }
    }
    if (ms.length && [...(map?.values() || [])].some(i => i.fix?.safe)) actions.push({ title: t('Ruff: corrigir tudo o que for seguro no arquivo'), kind: 'source.fixAll', command: { id: 'wb.ruff.fixAll', title: '' } })
    return { actions, dispose() { } }
  },
}, { providedCodeActionKinds: ['quickfix', 'source.fixAll'] })

function editorFor(model?: monaco.editor.ITextModel) {
  const eds = monaco.editor.getEditors()
  return (model ? eds.find(e => e.getModel() === model) : eds.find(e => e.hasTextFocus())) || eds.find(e => e.getModel()?.getLanguageId() === 'python') || null
}

/** Substitui o conteúdo do modelo mantendo o desfazer (Ctrl+Z) e o cursor. */
function replaceAll(ed: monaco.editor.ICodeEditor, text: string) {
  const model = ed.getModel()!
  if (text === model.getValue()) return false
  const sel = ed.getSelections()
  ed.pushUndoStop()
  ed.executeEdits('ruff', [{ range: model.getFullModelRange(), text }], sel || undefined)
  ed.pushUndoStop()
  return true
}

export async function ruffFixAll(ed = editorFor()) {
  const model = ed?.getModel()
  if (!ed || !model || model.getLanguageId() !== 'python') { toast(t('Abra um arquivo Python'), 'warn'); return }
  const r = await api('/api/ruff/fix', { text: model.getValue(), path: pathOf(model) })
  if (r.error) { toast(r.error, 'err'); return }
  toast(replaceAll(ed, r.text) ? t('Ruff aplicou as correções seguras') : t('Nada para corrigir'), 'ok', 2000)
}
monaco.editor.registerCommand('wb.ruff.fixAll', () => ruffFixAll(editorFor()))

/** Formata um modelo Python com o Ruff (usado também ao salvar, se ligado). */
export async function ruffFormatModel(model: monaco.editor.ITextModel): Promise<boolean> {
  const r = await api('/api/ruff/format', { text: model.getValue(), path: pathOf(model) }).catch(() => null)
  if (!r || r.error) { if (r?.error) toast(t('Ruff não conseguiu formatar: {msg}', { msg: r.error }), 'warn'); return false }
  const ed = editorFor(model)
  if (ed) return replaceAll(ed, r.text)
  if (r.text !== model.getValue()) { model.pushEditOperations([], [{ range: model.getFullModelRange(), text: r.text }], () => null); return true }
  return false
}

monaco.languages.registerDocumentFormattingEditProvider('python', {
  displayName: 'Ruff',
  async provideDocumentFormattingEdits(model) {
    const r = await api('/api/ruff/format', { text: model.getValue(), path: pathOf(model) }).catch(() => null)
    if (!r || r.error) { if (r?.error) toast(t('Ruff não conseguiu formatar: {msg}', { msg: r.error }), 'warn'); return [] }
    return r.text === model.getValue() ? [] : [{ range: model.getFullModelRange(), text: r.text }]
  },
})
