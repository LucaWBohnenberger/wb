// Console interativo por arquivo: Shift+Enter num script (.py/.jl) executa a célula "# %%" ou a seleção aqui.
import { t } from './i18n'
import { monaco, baseOptions, scopedCommand } from './monaco'
import { h, ibtn, events, basename, quickPick, api, toast } from './ui'
import { panel } from './panel'
import { Kernel } from './kernel'
import { OutputArea } from './outputs'
import { cellRegistry } from './completion'
import { app } from './state'
import { dirname } from './ui'
import { keymap } from './keymap'
import { rememberKernel } from './nbtools'

class ConsoleSession {
  kernel: Kernel
  el: HTMLElement
  log: HTMLElement
  outs = new Map<string, OutputArea>()
  input: monaco.editor.IStandaloneCodeEditor | null = null
  inputModel: monaco.editor.ITextModel
  history: string[] = []
  hpos = -1
  statusEl: HTMLElement
  seq = 0
  lastCell: string | null = null

  constructor(public path: string, public language: string) {
    // sem spec: o backend usa o kernel lembrado para a linguagem (pasta, depois global) ou o padrão
    this.kernel = new Kernel('console:' + path, null, language, dirname(path))
    this.kernel.handlers.add(m => this.onKernel(m))
    this.statusEl = h('span', { class: 'row', style: { gap: '6px', fontSize: '12px', color: 'var(--fg-dim)', cursor: 'pointer' }, onclick: () => this.pickKernel() })
    this.log = h('div', { class: 'console' })
    this.inputModel = monaco.editor.createModel('', language, monaco.Uri.from({ scheme: 'wncell', path, fragment: 'console-' + Date.now() }))
    cellRegistry.set(this.inputModel.uri.toString(), { kernel: () => this.kernel, path, before: () => '' })
    const host = h('div', { class: 'host' })
    this.el = h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%' } },
      h('div', { class: 'nb-bar' }, h('span', { style: { color: 'var(--fg-dim)' } }, 'Console · ' + basename(path)), h('span', { class: 'grow' }),
        ibtn('stop', t('Interromper'), () => this.kernel.interrupt()), ibtn('restart', t('Reiniciar kernel'), () => this.kernel.restart()),
        ibtn('eraser', t('Limpar console'), () => { this.log.replaceChildren(); this.outs.clear() }), this.statusEl),
      this.log, h('div', { class: 'console-input' }, h('div', { class: 'lbl' }, language === 'julia' ? 'jl>' : '>>>'), host))
    requestAnimationFrame(() => this.mountInput(host))
    events.on('kernel-status', (k: Kernel) => { if (k === this.kernel) this.renderStatus() })
    this.renderStatus()
  }

  mountInput(host: HTMLElement) {
    const ed = monaco.editor.create(host, { ...baseOptions(app.settings), model: this.inputModel, lineNumbers: 'off', minimap: { enabled: false }, glyphMargin: false, folding: false, scrollBeyondLastLine: false, renderLineHighlight: 'none', stickyScroll: { enabled: false } } as any)
    this.input = ed
    keymap.register(ed)
    const K = monaco.KeyMod, C = monaco.KeyCode
    scopedCommand(ed, C.Enter, () => {
      const v = this.inputModel.getValue()
      // Enter executa se a última linha não abre bloco; senão quebra linha
      const last = v.split('\n').pop() || ''
      if (/[:(\[{,\\]\s*$/.test(last) || (this.language === 'julia' && /^\s*(function|for|if|while|begin|let|struct|do)\b/.test(v) && !/\bend\s*$/.test(v))) ed.trigger('k', 'type', { text: '\n' })
      else this.submit()
    }, '!suggestWidgetVisible')
    scopedCommand(ed, K.Shift | C.Enter, () => this.submit())
    scopedCommand(ed, C.UpArrow, () => this.hist(1), '!suggestWidgetVisible')
    scopedCommand(ed, C.DownArrow, () => this.hist(-1), '!suggestWidgetVisible')
    scopedCommand(ed, C.F1, async () => { const { editors } = await import('./editors'); editors.docsAtCursor(ed, { kernel: this.kernel, path: this.path }) })
  }
  hist(d: number) {
    const ed = this.input!, pos = ed.getPosition()!
    if (d > 0 && pos.lineNumber > 1) { ed.setPosition({ lineNumber: pos.lineNumber - 1, column: pos.column }); return }
    if (d < 0 && pos.lineNumber < this.inputModel.getLineCount()) { ed.setPosition({ lineNumber: pos.lineNumber + 1, column: pos.column }); return }
    this.hpos = Math.max(-1, Math.min(this.history.length - 1, this.hpos + d))
    this.inputModel.setValue(this.hpos < 0 ? '' : this.history[this.hpos])
    ed.setPosition({ lineNumber: this.inputModel.getLineCount(), column: 1e6 })
  }
  submit() {
    const v = this.inputModel.getValue()
    if (!v.trim()) return
    this.history.unshift(v); this.hpos = -1
    this.inputModel.setValue('')
    this.run(v)
  }

  run(code: string) {
    const cell = 'c' + (++this.seq)
    const out = new OutputArea('outputs')
    this.outs.set(cell, out)
    const lines = code.replace(/\s+$/, '').split('\n')
    const shown = lines.length > 8 ? [...lines.slice(0, 6), '… ' + t('(+{n} linhas)', { n: lines.length - 6 })] : lines
    const entry = h('div', { class: 'entry' }, h('div', { class: 'in' }, h('span', { class: 'p' }, this.language === 'julia' ? 'jl> ' : '>>> '), shown.join('\n')), out.el)
    this.log.append(entry)
    this.lastCell = cell
    this.kernel.execute(code, cell)
    this.scroll()
  }
  scroll() { requestAnimationFrame(() => { this.log.scrollTop = this.log.scrollHeight }) }
  onKernel(m: any) {
    const out = m.cell ? this.outs.get(m.cell) : (this.lastCell ? this.outs.get(this.lastCell) : null)
    if (m.type === 'iopub' && out) { out.handle(m.msg_type, m.content); this.scroll() }
    else if (m.type === 'input_request') {
      const inp = h('input', { class: 'input', type: m.password ? 'password' : 'text', style: { width: '100%' } }) as HTMLInputElement
      const box = h('div', { class: 'stdin-box' }, h('span', null, m.prompt), inp)
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') { this.kernel.input(inp.value); box.replaceWith(h('pre', { class: 'out-stream' }, m.prompt + inp.value)) } })
      this.log.append(box); inp.focus(); this.scroll()
    } else if (m.type === 'stuck') toast(t('O kernel do console não respondeu à interrupção.'), 'warn', 0, [[t('Reiniciar'), () => this.kernel.restart()]])
  }
  renderStatus() {
    const k = this.kernel
    const spec = (app.info.kernelspecs || []).find((s: any) => s.name === k.spec)
    this.statusEl.replaceChildren(h('span', { class: 'dot ' + k.status, style: { width: '8px', height: '8px', borderRadius: '50%', display: 'inline-block' } }), spec?.display || k.spec || '…')
    events.emit('console-kernel', this)
  }
  async pickKernel() {
    const specs: any[] = (await api('/api/kernelspecs')).specs
    const v = await quickPick(specs.filter(s => s.language.toLowerCase() === this.language).map(s => ({ label: s.display, detail: s.name, value: s.name })), { placeholder: t('Kernel do console') })
    if (v) { this.kernel.changeSpec(v); rememberKernel(this.language, v) }
  }
}

class Consoles {
  map = new Map<string, ConsoleSession>()
  host = h('div', { style: { height: '100%' } })
  current: ConsoleSession | null = null
  registered = false

  get(path: string, language: string) {
    let s = this.map.get(path)
    if (!s) { s = new ConsoleSession(path, language); this.map.set(path, s) }
    return s
  }
  showFor(path: string, language: string) {
    if (!this.registered) { panel.add('console', 'Console', this.host, { icon: 'bolt', before: 'problems' }); this.registered = true }
    const s = this.get(path, language)
    if (this.current !== s) { this.host.replaceChildren(s.el); this.current = s }
    panel.show('console')
    return s
  }
  run(path: string, language: string, code: string) {
    const s = this.showFor(path, language)
    s.run(code)
  }
}
export const consoles = new Consoles()
