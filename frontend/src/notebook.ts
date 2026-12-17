// Notebooks Jupyter (.ipynb) com kernels Python/Julia.
import { t } from './i18n'
import { monaco, baseOptions, juliaSmartEnd, scopedCommand } from './monaco'
import { h, icon, ibtn, api, qs, toast, events, basename, quickPick, menu, debounce, confirm, dirname, fileUri } from './ui'
import { app } from './state'
import { editors, Tab } from './editors'
import { Kernel } from './kernel'
import { OutputArea, join, splitLines } from './outputs'
import { renderMarkdown } from './markdown'
import { cellRegistry } from './completion'
import { keymap } from './keymap'
import { rememberKernel, openVariables, fmtBytes, fmtDelta } from './nbtools'
import { testVarsBadge } from './testvars'

type CellType = 'code' | 'markdown' | 'raw'
let uid = 0
const newId = () => Math.random().toString(36).slice(2, 10)

class Cell {
  id: string
  type: CellType
  model: monaco.editor.ITextModel
  editor: monaco.editor.IStandaloneCodeEditor | null = null
  el: HTMLElement
  body: HTMLElement
  edHost: HTMLElement
  mdView: HTMLElement
  out: OutputArea
  countEl: HTMLElement
  timeEl: HTMLElement
  count: number | null = null
  metadata: any
  attachments: any
  running = false
  queued = false
  started = 0
  editingMd = false
  rss: number | null = null         // memória do kernel ao fim da execução
  rssDelta: number | null = null    // variação durante a execução

  constructor(public nb: NotebookTab, raw: any) {
    this.id = raw.id || newId()
    this.type = raw.cell_type || 'code'
    this.metadata = raw.metadata || {}
    this.attachments = raw.attachments
    const lang = this.type === 'code' ? nb.language : this.type === 'markdown' ? 'markdown' : 'plaintext'
    this.model = monaco.editor.createModel(join(raw.source), lang, monaco.Uri.from({ scheme: 'wncell', path: nb.path, fragment: this.id + '-' + (uid++) }))
    this.model.onDidChangeContent(() => nb.changed())
    cellRegistry.set(this.model.uri.toString(), { kernel: () => nb.kernel, path: nb.path, before: () => nb.codeBefore(this) })
    this.out = new OutputArea()
    this.out.codeContext = () => this.model.getValue()
    if (this.type === 'code') this.out.load(raw.outputs || [])
    this.count = raw.execution_count ?? null
    this.countEl = h('div', { class: 'count' })
    this.timeEl = h('div', { class: 'time' })
    this.edHost = h('div', { class: 'ed' })
    this.mdView = h('div', { class: 'md-cell', ondblclick: () => this.editMd(true) })
    const run = h('button', { class: 'run', title: t('Executar (Shift+Enter)'), onclick: (e: MouseEvent) => { e.stopPropagation(); nb.runCells([this]) } }, icon('play', 'icon xs'))
    const tools = h('div', { class: 'ctools' },
      ibtn('chevU', t('Mover para cima'), () => nb.move(this, -1)), ibtn('chevD', t('Mover para baixo'), () => nb.move(this, 1)),
      ibtn(this.type === 'code' ? 'md' : 'code', this.type === 'code' ? t('Converter para Markdown (M)') : t('Converter para código (Y)'), () => nb.setType(this, this.type === 'code' ? 'markdown' : 'code')),
      ibtn('sparkle', t('Perguntar ao Claude sobre esta célula'), () => nb.askClaude(this)),
      this.type === 'code' && (nb.language === 'python' || nb.language === 'julia') ? ibtn('debug', t('Rastrear esta célula passo a passo (roda num processo separado; as células anteriores são executadas antes)'), () => {
        const ed = this.editor, p = ed?.getPosition(), w = p ? this.model.getWordAtPosition(p)?.word : undefined
        import('./tracer').then(m => m.traceCode(this.model.getValue(), { prelude: nb.codeBefore(this), title: basename(nb.path) + ' · ' + t('célula'), follow: w, cwd: dirname(nb.path), language: nb.language === 'julia' ? 'julia' : 'python' }))
      }) : null,
      ibtn('collapse', t('Recolher/mostrar código da célula (Shift+O)'), () => this.setSourceHidden(!this.sourceHidden)),
      this.type === 'code' ? ibtn('output', t('Recolher/mostrar saída (O)'), () => this.setOutputsHidden(!this.outputsHidden)) : null,
      ibtn('eraser', t('Limpar saída'), () => { this.out.clear(); nb.changed() }),
      ibtn('trash', t('Excluir célula (D D)'), () => nb.remove([this])))
    this.srcPh = h('div', { class: 'fold-ph src', title: t('Mostrar código'), onclick: () => this.setSourceHidden(false) })
    this.outPh = h('div', { class: 'fold-ph out', title: t('Mostrar saída'), onclick: () => this.setOutputsHidden(false) })
    // barra à esquerda de cada parte (como no JupyterLab): clique recolhe/mostra o código ou a saída
    const coll = (title: string, f: () => void) => h('div', { class: 'coll', title, onmousedown: (e: MouseEvent) => e.stopPropagation(), onclick: (e: MouseEvent) => { e.stopPropagation(); f() } })
    this.body = h('div', { class: 'body' },
      h('div', { class: 'sec src' }, coll(t('Recolher/mostrar código (Shift+O)'), () => this.setSourceHidden(!this.sourceHidden)), this.srcPh, this.type === 'markdown' ? this.mdView : null, this.edHost),
      h('div', { class: 'sec out' }, coll(t('Recolher/mostrar saída (O)'), () => this.setOutputsHidden(!this.outputsHidden)), this.out.el, this.outPh))
    this.el = h('div', { class: 'cell', onmousedown: () => nb.select(this) }, h('div', { class: 'gut' }, run, this.countEl), this.body, tools, this.timeEl)
    this.out.el.addEventListener('dblclick', () => this.setOutputsHidden(true))
    const jm = this.metadata.jupyter || {}
    this.setSourceHidden(!!jm.source_hidden, false)
    this.setOutputsHidden(!!(jm.outputs_hidden ?? this.metadata.collapsed), false)
    this.edHost.style.minHeight = (Math.max(1, this.model.getLineCount()) * this.lineH() + 14) + 'px'
    this.placeholder()
    this.renderCount()
    if (this.type === 'markdown') { this.renderMd(); this.edHost.style.display = 'none' }
  }
  srcPh: HTMLElement
  outPh: HTMLElement
  get sourceHidden() { return this.el.classList.contains('src-hidden') }
  get outputsHidden() { return this.el.classList.contains('out-hidden') }
  /** metadados no formato do JupyterLab (jupyter.source_hidden / outputs_hidden) — o estado vai junto com o .ipynb */
  private setMeta(key: string, v: boolean) {
    const jm = { ...(this.metadata.jupyter || {}) }
    if (v) jm[key] = true; else delete jm[key]
    if (Object.keys(jm).length) this.metadata.jupyter = jm; else delete this.metadata.jupyter
    if (key === 'outputs_hidden') delete this.metadata.collapsed
  }
  setSourceHidden(v: boolean, user = true) {
    this.el.classList.toggle('src-hidden', v)
    if (v) {
      const src = this.model.getValue(), lines = src.split('\n')
      const first = (lines.find(l => l.trim()) || '').trim()
      this.srcPh.replaceChildren(icon('chevR', 'icon xs'), h('span', { class: 'ph-txt' }, first || t('(célula vazia)')),
        h('span', { class: 'ph-n' }, lines.length === 1 ? t('1 linha') : t('{n} linhas', { n: lines.length })))
    }
    if (user) { this.setMeta('source_hidden', v); this.nb.changed() }
  }
  setOutputsHidden(v: boolean, user = true) {
    this.el.classList.toggle('out-hidden', v)
    if (v) this.outPh.replaceChildren(icon('chevR', 'icon xs'), h('span', { class: 'ph-txt' }, t('Saída recolhida')),
      h('span', { class: 'ph-n' }, this.out.outputs.length === 1 ? t('1 item') : t('{n} itens', { n: this.out.outputs.length })))
    if (user) { this.setMeta('outputs_hidden', v); this.nb.changed() }
  }
  lineH() { return Math.round((app.settings.fontSize || 14) * 1.5) }

  /** antes de criar o Monaco (sob demanda), mostra o código como texto simples com a altura certa */
  placeholder() {
    if (this.editor) return
    const pre = h('pre', { style: { margin: 0, padding: '0 0 0 14px', font: `${app.settings.fontSize || 14}px/${this.lineH()}px var(--mono)`, whiteSpace: 'pre', overflow: 'hidden', color: 'var(--fg-dim)' } }, this.model.getValue() || ' ')
    this.edHost.replaceChildren(pre)
    monaco.editor.colorize(this.model.getValue(), this.model.getLanguageId(), { tabSize: 4 }).then(html => { if (!this.editor) pre.innerHTML = html }).catch(() => { })
  }

  ensureEditor() {
    if (this.editor) return this.editor
    this.edHost.replaceChildren()
    const ed = monaco.editor.create(this.edHost, {
      ...baseOptions(app.settings), model: this.model, automaticLayout: false, minimap: { enabled: false }, scrollBeyondLastLine: false,
      lineNumbers: 'off', glyphMargin: false, folding: false, lineDecorationsWidth: 10, lineNumbersMinChars: 0, overviewRulerLanes: 0,
      scrollbar: { vertical: 'hidden', horizontal: 'auto', alwaysConsumeMouseWheel: false, verticalScrollbarSize: 0 }, renderLineHighlight: 'none',
      stickyScroll: { enabled: false }, padding: { top: 0, bottom: 0 }, wordWrap: this.type === 'markdown' ? 'on' : (app.settings.wordWrap || 'off'),
    } as any)
    this.editor = ed
    juliaSmartEnd(ed)
    keymap.register(ed)
    // .ed tem borda + padding (box-sizing: border-box): a altura da caixa precisa somá-los, senão a última linha fica cortada
    const chrome = () => { const cs = getComputedStyle(this.edHost); return parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth) }
    const padY = () => { const cs = getComputedStyle(this.edHost); return parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) }
    const fit = () => {
      const hgt = Math.max(ed.getContentHeight(), this.lineH())
      this.edHost.style.height = (hgt + chrome()) + 'px'
      this.edHost.style.minHeight = ''
      ed.layout({ width: this.edHost.clientWidth, height: hgt })
    }
    ed.onDidContentSizeChange(fit)
    new ResizeObserver(() => ed.layout({ width: this.edHost.clientWidth, height: this.edHost.clientHeight - padY() })).observe(this.edHost)
    fit()
    const K = monaco.KeyMod, C = monaco.KeyCode, nb = this.nb
    scopedCommand(ed, K.Shift | C.Enter, () => nb.runAndAdvance(this))
    scopedCommand(ed, K.CtrlCmd | C.Enter, () => nb.runCells([this]))
    scopedCommand(ed, K.Alt | C.Enter, () => { nb.runCells([this]); nb.insert(nb.cells.indexOf(this) + 1, 'code', true) })
    scopedCommand(ed, C.Escape, () => nb.commandMode(), '!suggestWidgetVisible && !findWidgetVisible && !parameterHintsVisible && !wbVim')
    scopedCommand(ed, K.CtrlCmd | C.KeyM, () => nb.commandMode())
    scopedCommand(ed, C.F1, () => editors.docsAtCursor(ed, { kernel: nb.kernel, before: nb.codeBefore(this), path: nb.path }))
    scopedCommand(ed, K.CtrlCmd | C.KeyS, () => nb.save())
    scopedCommand(ed, K.CtrlCmd | C.KeyI, () => editors.inlineEdit(ed))
    scopedCommand(ed, K.CtrlCmd | C.KeyL, () => nb.askClaude(this))
    ed.onKeyDown(e => {
      const pos = ed.getPosition()
      if (!pos || e.shiftKey || e.altKey || e.ctrlKey) return
      const sw = ed.getContribution<any>('editor.contrib.suggestController')?.widget?.value?._isVisible
      if (sw) return
      if (e.keyCode === C.UpArrow && pos.lineNumber === 1) {
        const i = nb.cells.indexOf(this)
        if (i > 0) { e.preventDefault(); nb.select(nb.cells[i - 1], true, 'end') }
      } else if (e.keyCode === C.DownArrow && pos.lineNumber === this.model.getLineCount()) {
        const i = nb.cells.indexOf(this)
        if (i < nb.cells.length - 1) { e.preventDefault(); nb.select(nb.cells[i + 1], true, 'start') }
      }
    })
    ed.onDidFocusEditorText(() => { nb.select(this, false); nb.mode = 'edit'; nb.renderSel() })
    ed.onDidChangeCursorSelection(() => nb.selectionChanged(this))
    return ed
  }

  renderCount() {
    if (this.type !== 'code') { this.countEl.textContent = ''; return }
    this.countEl.textContent = this.queued || this.running ? '[*]' : this.count != null ? `[${this.count}]` : '[ ]'
    this.el.classList.toggle('running', this.running)
  }
  /** tempo (ao vivo enquanto roda) e memória do kernel; discreto, embaixo à direita da célula */
  renderStats(aborted = false) {
    if (this.running) { this.timeEl.replaceChildren(fmtTime(Date.now() - this.started)); this.timeEl.title = ''; return }
    if (aborted) { this.timeEl.replaceChildren(t('interrompida')); return }
    if (!this.started) return
    const ms = this.finished - this.started
    const d = fmtDelta(this.rssDelta)
    this.timeEl.replaceChildren(...[h('span', null, fmtTime(ms)), d ? h('span', { class: 'mem' + (this.rssDelta! > 0 ? ' up' : '') }, d) : null].filter(Boolean) as HTMLElement[])
    this.timeEl.title = this.rss != null ? t('Memória do kernel: {total}', { total: fmtBytes(this.rss) }) + (d ? ` (${d})` : '') : ''
  }
  finished = 0
  renderMd() {
    this.mdView.innerHTML = renderMarkdown(this.model.getValue())
    // imagens anexadas (attachment:nome.png)
    this.mdView.querySelectorAll('img').forEach(img => {
      const src = img.getAttribute('src') || ''
      if (src.startsWith('attachment:') && this.attachments) {
        const a = this.attachments[src.slice(11)]
        const mime = a && Object.keys(a)[0]
        if (mime) img.src = `data:${mime};base64,${a[mime]}`
      } else if (src && !/^(https?:|data:|\/)/.test(src)) img.src = '/api/raw?' + qs({ path: this.nb.dir + '/' + src })
    })
  }
  editMd(on: boolean) {
    if (this.type !== 'markdown') return
    this.editingMd = on
    this.mdView.style.display = on ? 'none' : ''
    this.edHost.style.display = on ? '' : 'none'
    if (on) { this.ensureEditor(); this.editor!.layout(); this.editor!.focus() }
    else this.renderMd()
  }
  toJSON() {
    const c: any = { cell_type: this.type, id: this.id, metadata: this.metadata, source: splitLines(this.model.getValue()) }
    if (this.type === 'code') { c.execution_count = this.count; c.outputs = this.out.toJSON() }
    if (this.attachments) c.attachments = this.attachments
    return c
  }
  dispose() { cellRegistry.delete(this.model.uri.toString()); this.editor?.dispose(); this.model.dispose() }
}

export class NotebookTab implements Tab {
  id: string
  kind = 'notebook' as const
  title: string
  pane: HTMLElement
  dirty = false
  cells: Cell[] = []
  kernel: Kernel | null = null
  language = 'python'
  meta: any = {}
  nbformat = 4
  nbformat_minor = 5
  sel = 0
  mode: 'command' | 'edit' = 'command'
  list!: HTMLElement
  bar!: HTMLElement
  kernelEl!: HTMLElement
  mtime = 0
  dir: string
  clipboard: any[] = []
  deleted: { index: number, cells: any[] }[] = []
  private io: IntersectionObserver
  private timer: any
  private claudeBlock: HTMLElement | null = null
  private claudeOut: OutputArea | null = null
  private lastD = 0
  private lastI = 0
  private lastZero = 0

  static async open(path: string): Promise<NotebookTab | null> {
    const r = await api('/api/file?' + qs({ path }))
    if (r.error) { toast(r.error, 'err'); return null }
    let nb: any
    try { nb = r.text.trim() ? JSON.parse(r.text) : { cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 } }
    catch (e: any) { toast(t('Notebook inválido: {msg}', { msg: e.message }), 'err'); return null }
    return new NotebookTab(path, nb, r.mtime)
  }

  constructor(public path: string, nb: any, mtime: number) {
    this.id = 'nb:' + path
    this.title = basename(path)
    this.dir = path.replace(/\/[^/]*$/, '')
    this.mtime = mtime
    this.meta = nb.metadata || {}
    this.nbformat = nb.nbformat || 4
    this.nbformat_minor = Math.max(nb.nbformat_minor || 5, 5)
    this.language = (this.meta.kernelspec?.language || this.meta.language_info?.name || 'python').toLowerCase()
    if (this.language !== 'julia') this.language = this.language === 'python' ? 'python' : this.language
    this.io = new IntersectionObserver(entries => {
      for (const e of entries) if (e.isIntersecting) {
        const c = this.cells.find(c => c.el === e.target)
        if (c && (c.type !== 'markdown' || c.editingMd)) c.ensureEditor()
        this.io.unobserve(e.target)
      }
    }, { rootMargin: '800px 0px' })
    this.build()
    for (const raw of nb.cells || []) this.cells.push(new Cell(this, raw))
    if (!this.cells.length) this.cells.push(new Cell(this, { cell_type: 'code', source: '' }))
    this.renderList()
    this.startKernel()
    this.timer = setInterval(() => this.checkExternal(), 2500)
    events.on('claude-exec', (d: any) => { if (d.notebook === this.path) this.showClaudeExec(d.code) })
  }

  // ── kernel ──
  startKernel(spec?: string) {
    const wanted = spec || this.meta.kernelspec?.name || null
    const specs: any[] = app.info.kernelspecs || []
    const exists = wanted && specs.some(s => s.name === wanted)
    this.kernel = new Kernel(this.path, exists ? wanted : null, this.language, this.dir)
    this.kernel.handlers.add(m => this.onKernel(m))
    events.on('kernel-status', (k: Kernel) => { if (k === this.kernel) this.renderKernel() })
  }

  onKernel(m: any) {
    const cell = m.cell ? this.cells.find(c => c.id === m.cell) : null
    if (m.type === 'iopub') {
      if (cell && m.msg_type === 'execute_input') { if (m.content.execution_count != null) { cell.count = m.content.execution_count; cell.renderCount() } }
      else if (cell) { cell.out.handle(m.msg_type, m.content); this.changed(false) }
      else if (m.cell && String(m.cell).startsWith('claude-')) this.claudeOutput(m.msg_type, m.content)
      else if (!m.cell && (m.msg_type === 'stream' || m.msg_type === 'error')) {
        // saída de fundo (threads): vai para a última célula executada
        const last = this.cells.find(c => c.running) || this.lastRun
        last?.out.handle(m.msg_type, m.content)
      }
    } else if (m.type === 'reply' && cell) {
      if (m.execution_count != null) cell.count = m.execution_count
      if (m.rss !== undefined) {
        cell.rss = m.rss ?? null; cell.rssDelta = m.rss_delta ?? null
        if (!cell.running && !cell.queued && cell.finished >= cell.started) cell.renderStats()  // a resposta pode chegar depois do "done"
      }
      cell.renderCount()
    } else if (m.type === 'done' && cell) {
      cell.running = false; cell.queued = false
      if (m.aborted && cell.count == null) cell.count = null
      cell.finished = Date.now()
      cell.renderStats(!!m.aborted)
      cell.renderCount()
      // a próxima da fila passa a "rodando"
      const next = this.cells.find(c => c.queued)
      if (next && !m.aborted) { next.queued = false; next.running = true; next.started = Date.now(); next.renderCount(); this.tick() }
      if (m.aborted) for (const c of this.cells) if (c.queued) { c.queued = false; c.renderCount() }
      this.changed()
    } else if (m.type === 'input_request') {
      const target = cell || this.cells.find(c => c.running)
      if (target) this.askInput(target, m.prompt, m.password)
    } else if (m.type === 'stuck') {
      toast(t('O kernel não respondeu à interrupção (provavelmente preso em código nativo).'), 'warn', 0, [[t('Reiniciar kernel'), () => this.kernel?.restart()]])
    } else if (m.type === 'notice') toast(m.text, 'warn')
    else if (m.type === 'status' && m.status === 'dead' && m.detail) toast(m.detail, 'err', 7000)
  }
  lastRun: Cell | null = null

  askInput(cell: Cell, promptText: string, password: boolean) {
    const input = h('input', { class: 'input', type: password ? 'password' : 'text', placeholder: t('Digite e pressione Enter') }) as HTMLInputElement
    const box = h('div', { class: 'stdin-box' }, h('span', null, promptText), input)
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        this.kernel?.input(input.value)
        box.replaceWith(h('pre', { class: 'out-stream' }, promptText + (password ? '••••' : input.value)))
      }
      e.stopPropagation()
    })
    cell.out.el.append(box)
    input.focus()
  }

  renderKernel() {
    const k = this.kernel
    if (!k) return
    const spec = (app.info.kernelspecs || []).find((s: any) => s.name === k.spec)
    const label = { idle: t('ocioso'), busy: t('executando'), starting: t('iniciando'), dead: t('morto'), connecting: t('conectando'), stopped: t('parado') }[k.status] || k.status
    this.kernelEl.replaceChildren(h('span', { class: 'dot ' + k.status, style: { width: '8px', height: '8px', borderRadius: '50%', display: 'inline-block' } }),
      h('span', null, spec?.display || k.spec || '…'), h('span', { style: { color: 'var(--muted)' } }, label))
    this.kernelEl.title = k.detail || t('Trocar kernel')
    events.emit('nb-kernel', this)
  }

  async pickKernel() {
    const specs: any[] = (await api('/api/kernelspecs')).specs
    const v = await quickPick(specs.map(s => ({ label: s.display, detail: `${s.language} · ${s.name}`, value: s.name })), { placeholder: t('Escolha o kernel') })
    if (!v || !this.kernel) return
    const s = specs.find(x => x.name === v)
    const lang = (s.language || 'python').toLowerCase()
    this.meta.kernelspec = { name: s.name, display_name: s.display, language: lang }
    if (lang !== this.language) {
      this.language = lang
      for (const c of this.cells) if (c.type === 'code') monaco.editor.setModelLanguage(c.model, lang)
    }
    this.kernel.changeSpec(v)
    rememberKernel(lang, v)  // vira o padrão desta linguagem (nesta pasta e global) para notebooks/consoles novos
    this.changed()
  }

  /** cronômetro ao vivo das células em execução */
  private ticker: any = null
  tick() {
    if (this.ticker) return
    this.ticker = setInterval(() => {
      const run = this.cells.filter(c => c.running)
      for (const c of run) c.renderStats()
      if (!run.length) { clearInterval(this.ticker); this.ticker = null }
    }, 100)
  }

  // ── interface ──
  build() {
    this.kernelEl = h('div', { class: 'kernel', onclick: () => this.pickKernel() })
    const b = (n: string, t: string, f: () => void, label?: string) => label
      ? h('button', { class: 'btn ghost sm', title: t, onclick: f }, icon(n, 'icon xs'), label) : ibtn(n, t, f)
    this.bar = h('div', { class: 'nb-bar' },
      b('plus', t('Nova célula de código (B)'), () => this.insert(this.sel + 1, 'code', true), t('Código')),
      b('plus', t('Nova célula de texto'), () => this.insert(this.sel + 1, 'markdown', true), t('Texto')),
      h('span', { style: { width: '8px' } }),
      b('playAll', t('Executar todas (Ctrl+Shift+Enter)'), () => this.runAll(), t('Executar tudo')),
      ibtn('stop', t('Interromper (I I)'), () => this.kernel?.interrupt()),
      ibtn('restart', t('Reiniciar kernel (0 0)'), () => this.restart()),
      b('restart', t('Reiniciar e executar tudo'), () => this.restart(true), t('Reiniciar e executar')),
      ibtn('collapse', t('Recolher/expandir o código de todas as células'), () => { const v = this.cells.some(c => !c.sourceHidden); this.cells.forEach(c => c.setSourceHidden(v)) }),
      ibtn('output', t('Recolher/expandir todas as saídas'), () => { const v = this.cells.some(c => c.type === 'code' && !c.outputsHidden); this.cells.forEach(c => { if (c.type === 'code') c.setOutputsHidden(v) }) }),
      ibtn('eraser', t('Limpar todas as saídas'), () => { for (const c of this.cells) c.out.clear(); this.changed() }),
      ibtn('more', t('Mais'), (e) => menu(e.clientX, e.clientY, [
        { label: t('Executar acima'), action: () => this.runCells(this.cells.slice(0, this.sel)) },
        { label: t('Executar daqui para baixo'), action: () => this.runCells(this.cells.slice(this.sel)) },
        { label: t('Desligar kernel'), action: () => this.kernel?.shutdown() },
        { label: t('Trocar kernel…'), action: () => this.pickKernel() },
        { sep: true, label: '' },
        { label: t('Exportar como script (.py/.jl)'), action: () => this.exportScript() },
        { label: t('Abrir como JSON'), action: () => this.openJson() },
        { sep: true, label: '' },
        { label: '✻ ' + t('Pedir ao Claude para revisar o notebook'), action: () => this.askClaude(null) },
      ])),
      ibtn('variable', t('Variáveis do kernel'), () => openVariables()),
      h('span', { class: 'grow' }),
      testVarsBadge(),
      this.kernelEl)
    this.list = h('div', { class: 'nb', tabindex: '0' })
    this.list.addEventListener('keydown', e => this.onKey(e))
    this.pane = h('div', { class: 'pane' }, this.bar, this.list)
    this.renderKernel()
  }

  renderList() {
    this.list.replaceChildren()
    this.cells.forEach((c, i) => {
      this.list.append(this.adder(i), c.el)
      this.io.observe(c.el)
    })
    this.list.append(this.adder(this.cells.length))
    if (this.claudeBlock) this.list.append(this.claudeBlock)
    this.renderSel()
  }
  adder(i: number) {
    return h('div', { class: 'add-cell' },
      h('button', { class: 'btn sm', onclick: () => this.insert(i, 'code', true) }, '+ ' + t('Código')),
      h('button', { class: 'btn sm', onclick: () => this.insert(i, 'markdown', true) }, '+ ' + t('Texto')))
  }
  renderSel() {
    this.cells.forEach((c, i) => { c.el.classList.toggle('sel', i === this.sel); c.el.classList.toggle('edit', i === this.sel && this.mode === 'edit') })
  }

  select(c: Cell, edit = false, where?: 'start' | 'end') {
    this.sel = this.cells.indexOf(c)
    if (edit) {
      this.mode = 'edit'
      if (c.sourceHidden) c.setSourceHidden(false)
      if (c.type === 'markdown') c.editMd(true)
      const ed = c.ensureEditor()
      ed.focus()
      if (where === 'start') ed.setPosition({ lineNumber: 1, column: 1 })
      else if (where === 'end') { const l = c.model.getLineCount(); ed.setPosition({ lineNumber: l, column: c.model.getLineMaxColumn(l) }) }
    }
    this.renderSel()
    c.el.scrollIntoView({ block: 'nearest' })
  }
  commandMode() {
    this.mode = 'command'
    const c = this.cells[this.sel]
    if (c?.type === 'markdown' && c.editingMd) c.editMd(false)
    this.list.focus({ preventScroll: true })
    this.renderSel()
  }

  onKey(e: KeyboardEvent) {
    if (this.mode === 'edit' || (e.target as HTMLElement).closest('.ed, input, textarea')) return
    const c = this.cells[this.sel]
    const k = e.key, ctrl = e.ctrlKey || e.metaKey
    const now = Date.now()
    let handled = true
    if (k === 'Enter' && e.shiftKey) this.runAndAdvance(c)
    else if (k === 'Enter' && ctrl) this.runCells([c])
    else if (k === 'Enter' && e.altKey) { this.runCells([c]); this.insert(this.sel + 1, 'code', true) }
    else if (k === 'Enter') this.select(c, true)
    else if (k === 'ArrowUp' || k === 'k') { if (this.sel > 0) this.select(this.cells[this.sel - 1]) }
    else if (k === 'ArrowDown' || k === 'j') { if (this.sel < this.cells.length - 1) this.select(this.cells[this.sel + 1]) }
    else if (k === 'a' && !ctrl) this.insert(this.sel, 'code')
    else if (k === 'b' && !ctrl) this.insert(this.sel + 1, 'code')
    else if (k === 'm' && !ctrl) this.setType(c, 'markdown')
    else if (k === 'y' && !ctrl) this.setType(c, 'code')
    else if (k === 'r' && !ctrl) this.setType(c, 'raw')
    else if (k === 'd' && !ctrl) { if (now - this.lastD < 600) { this.remove([c]); this.lastD = 0 } else this.lastD = now }
    else if (k === 'i' && !ctrl) { if (now - this.lastI < 600) { this.kernel?.interrupt(); this.lastI = 0 } else this.lastI = now }
    else if (k === '0' && !ctrl) { if (now - this.lastZero < 600) { this.restart(); this.lastZero = 0 } else this.lastZero = now }
    else if (k === 'z' && !ctrl) this.undoDelete()
    else if (k === 'c' && !ctrl) this.clipboard = [c.toJSON()]
    else if (k === 'x' && !ctrl) { this.clipboard = [c.toJSON()]; this.remove([c]) }
    else if (k === 'v' && !ctrl) this.paste()
    else if (k === 'O' && !ctrl) c.setSourceHidden(!c.sourceHidden)
    else if (k === 'o' && !ctrl) c.setOutputsHidden(!c.outputsHidden)
    else if (k === 's' && ctrl) this.save()
    else if (k === 'Escape') { }
    else handled = false
    if (handled) { e.preventDefault(); e.stopPropagation() }
  }

  insert(i: number, type: CellType, edit = true, source = '') {
    const c = new Cell(this, { cell_type: type, source })
    this.cells.splice(i, 0, c)
    this.renderList()
    this.changed()
    this.sel = i
    if (edit) { if (type === 'markdown') c.editMd(true); this.select(c, true) } else this.select(c)
    return c
  }
  remove(cs: Cell[]) {
    const idx = this.cells.indexOf(cs[0])
    this.deleted.push({ index: idx, cells: cs.map(c => c.toJSON()) })
    for (const c of cs) { this.cells.splice(this.cells.indexOf(c), 1); c.el.remove(); c.dispose() }
    if (!this.cells.length) this.cells.push(new Cell(this, { cell_type: 'code', source: '' }))
    this.sel = Math.min(idx, this.cells.length - 1)
    this.renderList(); this.changed()
    this.commandMode()
  }
  undoDelete() {
    const d = this.deleted.pop()
    if (!d) return
    const cs = d.cells.map(r => new Cell(this, r))
    this.cells.splice(d.index, 0, ...cs)
    this.renderList(); this.changed()
  }
  paste() {
    if (!this.clipboard.length) return
    const cs = this.clipboard.map(r => new Cell(this, { ...r, id: newId() }))
    this.cells.splice(this.sel + 1, 0, ...cs)
    this.renderList(); this.changed()
  }
  move(c: Cell, d: number) {
    const i = this.cells.indexOf(c), j = i + d
    if (j < 0 || j >= this.cells.length) return
    this.cells.splice(i, 1); this.cells.splice(j, 0, c)
    this.sel = j
    this.renderList(); this.changed()
  }
  setType(c: Cell, type: CellType) {
    if (c.type === type) return
    const raw = c.toJSON()
    raw.cell_type = type
    if (type !== 'code') { delete raw.outputs; delete raw.execution_count }
    const n = new Cell(this, raw)
    const i = this.cells.indexOf(c)
    this.cells[i] = n
    c.dispose()
    this.renderList(); this.changed()
    if (type === 'markdown') n.editMd(true)
  }

  // ── execução ──
  runCells(cs: Cell[]) {
    if (!this.kernel) return
    for (const c of cs) {
      if (c.type === 'markdown') { c.editMd(false); continue }
      if (c.type !== 'code') continue
      const code = c.model.getValue()
      if (!code.trim()) continue
      c.out.clear()
      c.timeEl.textContent = ''
      c.rss = c.rssDelta = null
      const anyRunning = this.cells.some(x => x.running || x.queued)
      if (anyRunning) c.queued = true
      else { c.running = true; c.started = Date.now(); this.tick() }
      c.renderCount()
      this.lastRun = c
      this.kernel.execute(code, c.id)
    }
    this.changed()
  }
  runAndAdvance(c: Cell) {
    this.runCells([c])
    const i = this.cells.indexOf(c)
    if (i === this.cells.length - 1) this.insert(i + 1, 'code', true)
    else {
      const n = this.cells[i + 1]
      if (this.mode === 'edit') this.select(n, n.type === 'code', 'start')
      else this.select(n)
    }
  }
  runAll() { this.runCells(this.cells) }
  async restart(runAll = false) {
    if (!this.kernel) return
    if (!runAll && this.kernel.status === 'busy' && !(await confirm(t('Reiniciar o kernel?'), t('A execução atual será interrompida e as variáveis perdidas.'), t('Reiniciar')))) return
    for (const c of this.cells) { c.running = false; c.queued = false; c.renderCount() }
    this.kernel.restart()
    if (runAll) {
      const off = events.on('kernel-status', (k: Kernel) => {
        if (k === this.kernel && k.status === 'idle') { off(); this.runAll() }
      })
    }
  }

  codeBefore(c: Cell) {
    const out: string[] = []
    for (const x of this.cells) { if (x === c) break; if (x.type === 'code') out.push(x.model.getValue().split('\n').filter(l => !/^\s*[%!]/.test(l)).join('\n')) }
    return out.join('\n')
  }

  // ── Claude ──
  selectionChanged = debounce((c: Cell) => {
    const sel = c.editor?.getSelection()
    if (!sel) return
    events.emit('selection', {
      text: c.model.getValueInRange(sel), filePath: this.path, fileUrl: fileUri(this.path),
      selection: { start: { line: sel.startLineNumber - 1, character: sel.startColumn - 1 }, end: { line: sel.endLineNumber - 1, character: sel.endColumn - 1 }, isEmpty: sel.isEmpty() },
      cell: this.cells.indexOf(c),
    })
  }, 150)

  askClaude(c: Cell | null) {
    if (c) {
      const i = this.cells.indexOf(c)
      const out = c.out.text.slice(0, 4000)
      events.emit('chat-attach', { label: `${this.title} · ${t('célula {n}', { n: i + 1 })}`, text: `Notebook ${this.path}, célula ${i + 1} (${c.type}):\n\`\`\`${this.language}\n${c.model.getValue()}\n\`\`\`` + (out ? `\nSaída:\n\`\`\`\n${out}\n\`\`\`` : '') })
    } else events.emit('chat-send', `Revise o notebook ${this.path}: aponte bugs, problemas de reprodutibilidade (ordem de execução, estado oculto) e melhorias. Use a ferramenta executeCode se precisar inspecionar variáveis do kernel.`)
  }

  showClaudeExec(code: string) {
    this.claudeOut = new OutputArea()
    this.claudeBlock = h('div', { class: 'claude-exec' }, h('div', { class: 'h' }, '✻ ' + t('Claude executou no kernel:')),
      h('pre', { style: { margin: '0 0 4px', whiteSpace: 'pre-wrap' } }, code.length > 1500 ? code.slice(0, 1500) + '…' : code), this.claudeOut.el)
    this.list.querySelector('.claude-exec')?.remove()
    this.list.append(this.claudeBlock)
  }
  claudeOutput(t: string, c: any) { this.claudeOut?.handle(t, c) }

  // ── arquivo ──
  changed(markDirty = true) {
    if (!markDirty) { this.autosave(); return }
    if (!this.dirty) { this.dirty = true; editors.renderTabs() }
    this.autosave()
  }
  autosave = debounce(() => { if (app.settings.autosave && this.dirty) this.save() }, 1500)

  toJSON() {
    const meta = { ...this.meta }
    if (this.kernel?.spec) {
      const s = (app.info.kernelspecs || []).find((x: any) => x.name === this.kernel!.spec)
      if (s) meta.kernelspec = { name: s.name, display_name: s.display, language: s.language }
    }
    meta.language_info = { ...(meta.language_info || {}), name: this.language }
    return { cells: this.cells.map(c => c.toJSON()), metadata: meta, nbformat: this.nbformat, nbformat_minor: this.nbformat_minor }
  }
  async save() {
    const text = JSON.stringify(this.toJSON(), null, 1) + '\n'
    try {
      const r = await api('/api/file', { path: this.path, text })
      this.mtime = r.mtime
      this.dirty = false
      editors.renderTabs()
      events.emit('saved', this.path)
      return true
    } catch (e: any) { toast(t('Erro ao salvar: {msg}', { msg: e.message }), 'err'); return false }
  }
  async checkExternal() {
    if (!this.pane.isConnected) return
    const st = await api('/api/stat', { paths: [this.path] }).catch(() => null)
    const mt = st?.[this.path]
    if (mt == null || Math.abs(mt - this.mtime) < 1e-6) return
    this.mtime = mt
    const reload = async () => {
      const r = await api('/api/file?' + qs({ path: this.path }))
      const nb = JSON.parse(r.text)
      for (const c of this.cells) c.dispose()
      this.cells = (nb.cells || []).map((raw: any) => new Cell(this, raw))
      this.meta = nb.metadata || this.meta
      this.dirty = false
      this.renderList(); editors.renderTabs()
    }
    if (!this.dirty) reload()
    else toast(t('{name} foi alterado no disco (talvez pelo Claude).', { name: this.title }), 'warn', 0, [[t('Recarregar'), reload], [t('Manter o meu'), () => { }]])
  }
  exportScript() {
    const ext = this.language === 'julia' ? 'jl' : 'py'
    const sep = this.language === 'julia' ? '# %%' : '# %%'
    const text = this.cells.map(c => c.type === 'code' ? `${sep}\n${c.model.getValue()}` : `${sep} [markdown]\n` + c.model.getValue().split('\n').map(l => '# ' + l).join('\n')).join('\n\n') + '\n'
    const path = this.path.replace(/\.ipynb$/, '.' + ext)
    api('/api/file', { path, text }).then(() => { toast(t('Exportado: {name}', { name: basename(path) }), 'ok'); editors.open(path); events.emit('fs-changed') })
  }
  async openJson() {
    const t = editors.fileTab(this.path + '', false)
    t.id = 'json:' + this.path
    await editors.loadDoc(this.path)
    editors.add(t)
  }

  // ── Tab ──
  activate() { this.cells[this.sel]?.editor?.layout(); this.renderKernel(); if (this.mode === 'command') this.list.focus({ preventScroll: true }) }
  focus() { if (this.mode === 'edit') this.cells[this.sel]?.editor?.focus(); else this.list.focus({ preventScroll: true }) }
  editor() { return this.cells[this.sel]?.editor || null }
  dispose() {
    clearInterval(this.timer)
    clearInterval(this.ticker)
    this.io.disconnect()
    for (const c of this.cells) c.dispose()
    // o kernel continua vivo no backend só enquanto a aba existe
    if (this.kernel) { api('/api/kernel/shutdown', { id: this.path }).catch(() => { }); this.kernel.dispose() }
  }
}

function fmtTime(ms: number) {
  if (ms < 1000) return ms + ' ms'
  if (ms < 60000) return (ms / 1000).toFixed(1) + ' s'
  return `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`
}
