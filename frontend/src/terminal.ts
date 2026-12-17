// Terminais (xterm.js + PTY no backend): shell, execução de arquivos e o Claude Code CLI.
import { t } from './i18n'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import { h, api, qs, wsUrl, events, basename, toast } from './ui'
import { panel } from './panel'
import { app } from './state'

const THEME = {
  background: '#1e1e1e', foreground: '#d8d8dc', cursor: '#c79bf2', cursorAccent: '#1e1e1e', selectionBackground: '#5c2d9188',
  black: '#1e1e1e', red: '#f0707a', green: '#4ec98b', yellow: '#e2c06b', blue: '#6cb6ff', magenta: '#c586c0', cyan: '#4fc1ff', white: '#d8d8dc',
  brightBlack: '#6a6a72', brightRed: '#ff8d95', brightGreen: '#73e0a6', brightYellow: '#f0d68a', brightBlue: '#8cc8ff', brightMagenta: '#d7a6f5', brightCyan: '#7fd6ff', brightWhite: '#ffffff',
}

export class Term {
  term: Terminal
  fit: FitAddon
  ws: WebSocket | null = null
  host: HTMLElement
  exited = false
  constructor(public id: string, public title: string, host: HTMLElement) {
    this.host = host
    this.term = new Terminal({
      fontFamily: "'JetBrains Mono', 'Fira Code', 'DejaVu Sans Mono', monospace", fontSize: (app.settings.fontSize || 14) - 1,
      theme: THEME, cursorBlink: true, scrollback: 20000, allowProposedApi: true, macOptionIsMeta: true, rightClickSelectsWord: true,
    })
    this.fit = new FitAddon()
    this.term.loadAddon(this.fit)
    this.term.loadAddon(new WebLinksAddon((_e, uri) => window.open(uri, '_blank')))
    this.term.open(host)
    this.term.attachCustomKeyEventHandler(e => {
      // Ctrl+Shift+C/V copiar/colar; atalhos globais do WB passam direto
      if (e.type === 'keydown' && e.ctrlKey && e.shiftKey && e.code === 'KeyC') { navigator.clipboard.writeText(this.term.getSelection()); return false }
      if (e.type === 'keydown' && e.ctrlKey && e.shiftKey && e.code === 'KeyV') { navigator.clipboard.readText().then(t => this.send(t)); return false }
      if (e.ctrlKey && (e.code === 'KeyP' && !e.shiftKey || e.code === 'Backquote' || e.code === 'KeyJ' || e.code === 'KeyB' && !e.shiftKey)) return false
      if (e.ctrlKey && (e.shiftKey || e.altKey) && (e.code === 'KeyP' || e.code === 'KeyF')) return false
      return true
    })
    this.term.onData(d => this.send(d))
    this.term.onResize(({ cols, rows }) => this.ws?.readyState === 1 && this.ws.send(JSON.stringify({ type: 'resize', cols, rows })))
    new ResizeObserver(() => this.doFit()).observe(host)
    this.connect()
  }
  doFit() { if (this.host.offsetParent) try { this.fit.fit() } catch { } }
  connect() {
    const ws = new WebSocket(wsUrl('/ws/term?' + qs({ id: this.id })))
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    ws.onopen = () => { this.doFit(); ws.send(JSON.stringify({ type: 'resize', cols: this.term.cols, rows: this.term.rows })) }
    ws.onmessage = e => {
      if (typeof e.data === 'string') {
        const m = JSON.parse(e.data)
        if (m.type === 'exit') { this.exited = true; this.term.write(`\r\n\x1b[38;5;245m[${m.code ? t('processo encerrado com código {code}', { code: m.code }) : t('processo encerrado')}]\x1b[0m\r\n`); events.emit('term-exit', this) }
        return
      }
      this.term.write(new Uint8Array(e.data))
    }
  }
  send(d: string) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ type: 'input', data: d })) }
  focus() { this.term.focus() }
  dispose() { this.exited = true; this.ws?.close(); this.term.dispose(); api('/api/term/kill', { id: this.id }).catch(() => { }) }
}

class Terminals {
  list = new Map<string, Term>()
  n = 0

  async create(kind: 'shell' | 'claude' | 'run', opts: { file?: string, title?: string, args?: string[], id?: string, cwd?: string } = {}): Promise<Term | null> {
    const id = opts.id || `${kind}-${Date.now()}`
    const r = await api('/api/term', { id, kind, file: opts.file, args: opts.args, cwd: opts.cwd, python: app.settings.pythonPath || null })
    if (r.error) { toast(r.error, 'err'); return null }
    const host = h('div', { class: 'term-host' })
    const title = opts.title || (kind === 'claude' ? 'Claude Code' : kind === 'run' ? '▶ ' + basename(opts.file!) : `bash ${++this.n}`)
    panel.add(id, title, host, { closable: true, icon: kind === 'claude' ? 'claude' : 'terminal', onShow: () => { t.doFit(); setTimeout(() => t.focus(), 0) }, onClose: () => { t.dispose(); this.list.delete(id) } })
    const t = new Term(id, title, host)
    this.list.set(id, t)
    panel.show(id)
    return t
  }

  /** F5: roda o arquivo num terminal próprio por arquivo (reaproveitado nas próximas execuções) */
  async runFile(path: string) {
    const id = 'run:' + path
    const ex = this.list.get(id)
    if (ex) { panel.close(id) }
    await this.create('run', { file: path, id })
  }

  toggle() {
    const terms = [...this.list.values()].filter(t => !t.id.startsWith('claude'))
    if (!terms.length) { this.create('shell'); return }
    const cur = panel.active?.id
    if (panel.visible && terms.some(t => t.id === cur)) panel.hide()
    else panel.show(terms[terms.length - 1].id)
  }
}
export const terminals = new Terminals()

// ── Claude Code no terminal (com protocolo de IDE: diffs, seleção, diagnósticos) ──
let claudeTerm: Term | null = null
let claudeHost: HTMLElement | null = null
export function setClaudeHost(el: HTMLElement) { claudeHost = el }
export async function openClaudeCode(args: string[] = []) {
  if (claudeTerm && !claudeTerm.exited) {
    events.emit('show-claude-terminal')
    setTimeout(() => claudeTerm?.focus(), 0)
    return claudeTerm
  }
  if (!app.info.claude) { toast(t('Claude Code CLI não encontrado. Instale: {cmd}', { cmd: 'npm i -g @anthropic-ai/claude-code' }), 'err', 10000); return null }
  if (!claudeHost) return null
  claudeTerm?.dispose()
  const id = 'claude-' + Date.now()
  const r = await api('/api/term', { id, kind: 'claude', args })
  if (r.error) { toast(r.error, 'err'); return null }
  const host = h('div', { class: 'term-host', style: { flex: '1', minHeight: '0' } })
  claudeHost.replaceChildren(host)
  events.emit('show-claude-terminal')
  claudeTerm = new Term(id, 'Claude Code', host)
  setTimeout(() => claudeTerm?.focus(), 50)
  return claudeTerm
}
export function claudeTerminal() { return claudeTerm }
