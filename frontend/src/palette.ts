// Ctrl+P (abrir arquivo, ":linha", "@símbolo", ">comando") e Ctrl+Shift+P (paleta de comandos).
import { t } from './i18n'
import { quickPick, api, qs, events, basename, dirname, Pick } from './ui'
import { app } from './state'
import { editors } from './editors'

export type Command = { id: string, label: string, key?: string, run: () => void }
export const commands: Command[] = []
export function command(id: string, label: string, run: () => void, key?: string) { commands.push({ id, label, run, key }) }

let files: string[] | null = null
let loading: Promise<void> | null = null
const recentCmds: string[] = []
events.on('fs-changed', () => { files = null })
events.on('renamed', () => { files = null })

async function loadFiles() {
  if (files) return
  loading ||= api('/api/list?' + qs({ root: app.folder })).then(r => { files = r.files }).finally(() => { loading = null })
  await loading
}

export async function quickOpen(initial = '') {
  const p = loadFiles()
  const recent = editors.history.filter(x => x.startsWith(app.folder + '/')).map(x => x.slice(app.folder.length + 1))
  if (!files) await Promise.race([p, new Promise(r => setTimeout(r, 300))])
  const items = (q: string): Pick<any>[] => {
    if (q.startsWith('>')) return cmdItems()
    if (q.startsWith(':')) return [{ label: t('Ir para a linha {line}', { line: q.slice(1) || '…' }), value: { line: q.slice(1) } }]
    const list = files || []
    const head = q ? [] : recent.slice(0, 15)
    const seen = new Set(head)
    return [...head, ...list.filter(f => !seen.has(f))].map(f => ({ label: basename(f), detail: dirname(f) === f ? '' : (f.includes('/') ? dirname(f) : ''), value: { file: f } }))
  }
  const v: any = await quickPick(items, { placeholder: t('Buscar arquivo (">" comandos, ":" linha)'), value: initial, matchOn: 'both', filter: q => q.startsWith('>') ? q.slice(1).trim() : q.startsWith(':') ? '' : q.replace(/:\d*$/, '') })
  if (!v) return
  if (v.cmd) return runCmd(v.cmd)
  if (v.line != null) { gotoLine(+v.line); return }
  const m = /^(.*?)(?::(\d+))?$/.exec(v.file)!
  editors.open(app.folder + '/' + m[1], { line: m[2] ? +m[2] : undefined, preview: false })
}

function gotoLine(n: number) {
  const ed = editors.active?.editor?.()
  if (!ed || !n) return
  ed.setPosition({ lineNumber: n, column: 1 }); ed.revealLineInCenter(n); ed.focus()
}

function cmdItems(): Pick<any>[] {
  const order = (c: Command) => { const i = recentCmds.indexOf(c.id); return i < 0 ? 1e9 : i }
  return [...commands].sort((a, b) => order(a) - order(b)).map(c => ({ label: c.label, detail: c.key || '', value: { cmd: c.id } }))
}
function runCmd(id: string) {
  const c = commands.find(x => x.id === id)
  if (!c) return
  const i = recentCmds.indexOf(id)
  if (i >= 0) recentCmds.splice(i, 1)
  recentCmds.unshift(id)
  c.run()
}

export async function commandPalette() {
  const v: any = await quickPick(cmdItems(), { placeholder: t('Comando…') })
  if (v?.cmd) runCmd(v.cmd)
}
