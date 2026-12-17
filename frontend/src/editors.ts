// Abas e editores: arquivos de texto (um Monaco compartilhado), notebooks, imagens, diffs (git e Claude).
import { monaco, baseOptions, languageOf, juliaSmartEnd, scopedCommand } from './monaco'
import { h, icon, ibtn, api, qs, toast, events, basename, dirname, extname, rel, menu, prompt, confirm, debounce, choose, fileIcon, upath } from './ui'
import { t as tr } from './i18n'
import { Preview } from './preview'
import { app } from './state'
import { attachModel } from './lsp'
import { keymap } from './keymap'
import { CodeMap } from './codemap'

export interface Tab {
  id: string
  kind: 'file' | 'notebook' | 'diff' | 'image' | 'merge' | 'claude-diff' | 'welcome' | 'settings' | 'visual' | 'nbdiff' | 'trace'
  path?: string
  title: string
  desc?: string
  pane: HTMLElement
  dirty?: boolean
  preview?: boolean
  claude?: boolean
  tabEl?: HTMLElement
  activate?(): void
  deactivate?(): void
  focus?(): void
  save?(): Promise<boolean>
  dispose?(): void
  editor?(): monaco.editor.ICodeEditor | null
}

type FileDoc = { path: string, model: monaco.editor.ITextModel, saved: number, mtime: number, view?: any, decorations?: string[] }
export const docs = new Map<string, FileDoc>()

const IMAGES = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg'])

class Editors {
  tabs: Tab[] = []
  active: Tab | null = null
  tabsEl!: HTMLElement
  host!: HTMLElement
  crumbs!: HTMLElement
  filePane!: HTMLElement
  editor!: monaco.editor.IStandaloneCodeEditor
  codemap!: CodeMap
  history: string[] = []
  preview!: Preview
  private cellDecos: string[] = []

  mount(root: HTMLElement) {
    this.tabsEl = h('div', { class: 'tabs', onwheel: (e: WheelEvent) => { this.tabsEl.scrollLeft += e.deltaY } })
    this.crumbs = h('div', { class: 'breadcrumbs' })
    this.host = h('div', { class: 'pane-host' })
    const edHost = h('div', { class: 'monaco-host' })
    const body = h('div', { class: 'file-body' }, edHost)
    this.filePane = h('div', { class: 'pane' }, this.crumbs, body)
    this.host.append(this.filePane)
    root.append(this.tabsEl, this.host)
    this.editor = monaco.editor.create(edHost, { ...baseOptions(app.settings), model: null, minimap: { enabled: false } } as any)
    this.codemap = new CodeMap(this.editor, edHost)
    this.codemap.setEnabled(app.settings.minimap !== false)
    juliaSmartEnd(this.editor)
    keymap.register(this.editor)
    this.setupEditor(this.editor)
    this.preview = new Preview(body, this.editor)
    events.on('preview-mode', () => { if (this.active?.kind === 'file') this.renderCrumbs(this.active) })
    events.on('minimap-changed', () => { this.codemap.setEnabled(app.settings.minimap !== false); if (this.active?.kind === 'file') this.renderCrumbs(this.active) })
    events.on('open-path', (p: string) => this.open(p, { preview: false }))
    this.showWelcome()
    setInterval(() => this.checkExternal(), 2000)
    addEventListener('focus', () => this.checkExternal())
    addEventListener('beforeunload', e => { if (this.tabs.some(t => t.dirty)) { e.preventDefault() } })
  }

  // ── comandos do editor de texto ──
  setupEditor(ed: monaco.editor.IStandaloneCodeEditor) {
    const K = monaco.KeyMod, C = monaco.KeyCode
    ed.addAction({ id: 'wb.docs', label: tr('Abrir documentação do símbolo'), keybindings: [C.F1], contextMenuGroupId: '1_wn', contextMenuOrder: 1,
      run: () => this.docsAtCursor(ed) })
    ed.addAction({ id: 'wb.save', label: tr('Salvar'), keybindings: [K.CtrlCmd | C.KeyS], run: () => { this.active?.save?.() } })
    ed.addAction({ id: 'wb.run', label: tr('Executar arquivo no terminal'), keybindings: [C.F5], contextMenuGroupId: '1_wn', contextMenuOrder: 2,
      run: () => this.runFile() })
    ed.addAction({ id: 'wb.runCell', label: tr('Executar célula (# %%) / seleção no console'), keybindings: [K.Shift | C.Enter], contextMenuGroupId: '1_wn', contextMenuOrder: 3,
      precondition: 'editorLangId == python || editorLangId == julia', run: () => this.runCell(ed, true) })
    ed.addAction({ id: 'wb.runLine', label: tr('Executar linha/seleção no console'), keybindings: [K.CtrlCmd | C.Enter],
      precondition: 'editorLangId == python || editorLangId == julia', run: () => this.runLine(ed) })
    ed.addAction({ id: 'wb.askClaude', label: tr('Claude: perguntar sobre a seleção'), keybindings: [K.CtrlCmd | C.KeyL], contextMenuGroupId: '2_claude', contextMenuOrder: 1,
      run: () => events.emit('chat-add-selection', true) })
    ed.addAction({ id: 'wb.editClaude', label: tr('Claude: editar seleção com instrução…'), keybindings: [K.CtrlCmd | C.KeyI], contextMenuGroupId: '2_claude', contextMenuOrder: 2,
      run: () => this.inlineEdit(ed) })
    ed.addAction({ id: 'wb.mention', label: tr('Claude Code: mencionar seleção no terminal (@arquivo#L)'), keybindings: [K.CtrlCmd | K.Alt | C.KeyK], contextMenuGroupId: '2_claude', contextMenuOrder: 3,
      run: () => this.atMention(ed) })
    ed.addAction({ id: 'wb.explainError', label: tr('Claude: explicar/corrigir erros desta linha'), contextMenuGroupId: '2_claude', contextMenuOrder: 4,
      run: () => this.fixDiagnostics(ed) })
    ed.addAction({ id: 'wb.blame', label: tr('Git: mostrar blame da linha'), contextMenuGroupId: '3_git', run: () => events.emit('git-blame-line', ed) })
    ed.onDidChangeCursorSelection(() => this.selectionChanged(ed))
    ed.onDidChangeCursorPosition(() => events.emit('cursor', ed.getPosition()))
    ed.onDidChangeModelContent(() => { this.markDirty(); this.updateCells(ed) })
    ed.onDidChangeModel(() => this.updateCells(ed))
  }

  selectionChanged = debounce((ed: monaco.editor.ICodeEditor) => {
    const model = ed.getModel(), sel = ed.getSelection()
    if (!model || !sel || model.uri.scheme !== 'file') return
    events.emit('selection', {
      text: model.getValueInRange(sel), filePath: upath(model.uri), fileUrl: model.uri.toString(),
      selection: { start: { line: sel.startLineNumber - 1, character: sel.startColumn - 1 }, end: { line: sel.endLineNumber - 1, character: sel.endColumn - 1 }, isEmpty: sel.isEmpty() },
    })
  }, 120)

  // ── abas ──
  renderTabs() {
    this.tabsEl.replaceChildren(...this.tabs.map(t => {
      const el = h('div', {
        class: `tab${t === this.active ? ' on' : ''}${t.dirty ? ' dirty' : ''}${t.preview ? ' preview' : ''}${t.claude ? ' claude' : ''}`,
        title: t.path || t.title, draggable: 'true',
        onmousedown: (e: MouseEvent) => { if (e.button === 1) { e.preventDefault(); this.close(t) } else if (e.button === 0) this.activate(t) },
        ondblclick: () => { t.preview = false; this.renderTabs() },
        oncontextmenu: (e: MouseEvent) => { e.preventDefault(); this.tabMenu(t, e) },
        ondragstart: (e: DragEvent) => { e.dataTransfer!.setData('wb/tab', t.id) },
        ondragover: (e: DragEvent) => e.preventDefault(),
        ondrop: (e: DragEvent) => {
          const id = e.dataTransfer!.getData('wb/tab'); const from = this.tabs.findIndex(x => x.id === id)
          if (from < 0) return
          const [m] = this.tabs.splice(from, 1); this.tabs.splice(this.tabs.indexOf(t) + (from <= this.tabs.indexOf(t) ? 1 : 0), 0, m); this.renderTabs()
        },
      }, t.path ? fileIconSmall(t.path) : null, h('span', { class: 'label' }, t.title), t.desc ? h('span', { class: 'desc' }, t.desc) : null,
        h('span', { class: 'x', onmousedown: (e: MouseEvent) => { e.stopPropagation(); this.close(t) } }, icon('x', 'icon xs')))
      t.tabEl = el
      return el
    }))
    this.tabsEl.querySelector('.tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }

  tabMenu(t: Tab, e: MouseEvent) {
    menu(e.clientX, e.clientY, [
      { label: tr('Fechar'), key: 'Ctrl+W', action: () => this.close(t) },
      { label: tr('Fechar outras'), action: () => this.tabs.filter(x => x !== t).forEach(x => this.close(x)) },
      { label: tr('Fechar à direita'), action: () => this.tabs.slice(this.tabs.indexOf(t) + 1).forEach(x => this.close(x)) },
      { label: tr('Fechar salvas'), action: () => this.tabs.filter(x => !x.dirty).forEach(x => this.close(x)) },
      { sep: true, label: '' },
      t.path ? { label: tr('Copiar caminho'), action: () => navigator.clipboard.writeText(t.path!) } : null,
      t.path ? { label: tr('Copiar caminho relativo'), action: () => navigator.clipboard.writeText(rel(t.path!, app.folder)) } : null,
      t.path ? { label: tr('Revelar no explorador'), action: () => events.emit('reveal', t.path) } : null,
      t.path && t.kind === 'file' ? { label: tr('Histórico do arquivo (git)'), action: () => events.emit('git-file-history', t.path) } : null,
      t.path ? { label: tr('Comparar com HEAD (git)'), action: () => t.path!.endsWith('.ipynb') ? import('./nbdiff').then(m => m.openNotebookGitDiff(t.path!, false)) : openGitDiff(t.path!, false) } : null,
    ])
  }

  add(t: Tab, background = false) {
    // substitui aba de prévia existente
    if (t.preview) { const p = this.tabs.find(x => x.preview && !x.dirty); if (p) this.close(p, true) }
    const i = this.active ? this.tabs.indexOf(this.active) + 1 : this.tabs.length
    this.tabs.splice(i, 0, t)
    if (t.pane !== this.filePane && !t.pane.isConnected) this.host.append(t.pane)
    if (!background) this.activate(t)
    else this.renderTabs()
  }

  activate(t: Tab) {
    if (this.active && this.active !== t) {
      this.active.deactivate?.()
      if (this.active.kind === 'file' && this.active.path) { const d = docs.get(this.active.path); if (d) d.view = this.editor.saveViewState() }
    }
    this.active = t
    for (const p of this.host.children) (p as HTMLElement).classList.toggle('on', p === t.pane)
    if (t.kind === 'file' && t.path) {
      const d = docs.get(t.path)!
      if (this.editor.getModel() !== d.model) this.editor.setModel(d.model)
      if (d.view) this.editor.restoreViewState(d.view)
      this.renderCrumbs(t)
      this.preview.show(t.path)
      this.editor.layout()
    }
    t.activate?.()
    this.history = [t.id, ...this.history.filter(x => x !== t.id)]
    this.renderTabs()
    events.emit('active-tab', t)
    requestAnimationFrame(() => t.focus ? t.focus() : t.kind === 'file' && this.editor.focus())
  }

  async close(t: Tab, force = false) {
    if (!force && t.dirty) {
      const c = await choose(tr('Salvar alterações em {name}?', { name: t.title }), tr('As alterações serão perdidas se você não salvar.'), [tr('Salvar'), tr('Não salvar')])
      if (c < 0) return
      if (c === 0 && !(await t.save?.())) return
    }
    const i = this.tabs.indexOf(t)
    if (i < 0) return
    this.tabs.splice(i, 1)
    t.dispose?.()
    if (t.kind === 'file' && t.path) {
      const d = docs.get(t.path)
      // mantém o modelo vivo se ainda há algo usando (diff aberto); senão libera
      if (d && !this.tabs.some(x => x.path === t.path)) {
        if (this.editor.getModel() === d.model) this.editor.setModel(null)
        d.model.dispose(); docs.delete(t.path)
      }
    } else if (t.pane !== this.filePane) t.pane.remove()
    if (this.active === t) {
      this.active = null
      const next = this.history.map(id => this.tabs.find(x => x.id === id)).find(Boolean) || this.tabs[Math.max(0, i - 1)]
      if (next) this.activate(next)
      else { this.showWelcome(); events.emit('active-tab', null) }
    }
    this.history = this.history.filter(x => x !== t.id)
    this.renderTabs()
  }

  find(path: string, kind?: string) { return this.tabs.find(t => t.path === path && (!kind || t.kind === kind)) }

  // ── abrir arquivos ──
  async open(path: string, opts: { line?: number, col?: number, endLine?: number, endCol?: number, preview?: boolean, background?: boolean, focus?: boolean } = {}): Promise<Tab | null> {
    const ext = extname(path)
    let t = this.tabs.find(x => x.path === path && (x.kind === 'file' || x.kind === 'notebook' || x.kind === 'image'))
    if (!t) {
      if (ext === 'ipynb') {
        const { NotebookTab } = await import('./notebook')
        t = await NotebookTab.open(path)
        if (!t) return null
      } else if (IMAGES.has(ext) && ext !== 'svg') {
        t = { id: 'img:' + path, kind: 'image', path, title: basename(path), pane: h('div', { class: 'pane' }, h('div', { class: 'img-view' }, h('img', { src: '/api/raw?' + qs({ path }) }))) }
      } else {
        const d = await this.loadDoc(path)
        if (!d) return null
        t = this.fileTab(path, opts.preview)
      }
      this.add(t, opts.background)
    } else if (!opts.background) {
      if (!opts.preview) t.preview = false
      this.activate(t)
    }
    if (opts.line && t.kind === 'file') {
      const sel = new monaco.Selection(opts.line, opts.col || 1, opts.endLine || opts.line, opts.endCol || opts.col || 1)
      this.editor.setSelection(sel)
      this.editor.revealRangeInCenterIfOutsideViewport(sel, monaco.editor.ScrollType.Smooth)
    }
    return t
  }

  fileTab(path: string, preview = false): Tab {
    const t: Tab = {
      id: 'file:' + path, kind: 'file', path, title: basename(path), pane: this.filePane, preview,
      save: () => this.saveFile(path), editor: () => this.editor,
    }
    return t
  }

  async loadDoc(path: string): Promise<FileDoc | null> {
    const ex = docs.get(path)
    if (ex) return ex
    const r = await api('/api/file?' + qs({ path }))
    if (r.error) { toast(r.error, 'err'); return null }
    if (r.binary) { toast(tr('Arquivo binário — não pode ser aberto como texto'), 'warn'); return null }
    const uri = monaco.Uri.file(path)
    let model = monaco.editor.getModel(uri)
    if (model) model.setValue(r.text)
    else model = monaco.editor.createModel(r.text, languageOf(path), uri)
    const d: FileDoc = { path, model, saved: model.getAlternativeVersionId(), mtime: r.mtime }
    docs.set(path, d)
    attachModel(model)
    model.onDidChangeContent(() => { this.markDirty(); autosave(path) })
    return d
  }

  markDirty() {
    let changed = false
    for (const t of this.tabs) {
      if (t.kind !== 'file' || !t.path) continue
      const d = docs.get(t.path)
      const dirty = !!d && d.model.getAlternativeVersionId() !== d.saved
      if (dirty !== !!t.dirty) {
        t.dirty = dirty; changed = true
        if (dirty) t.preview = false
      }
    }
    if (changed) this.renderTabs()
  }

  async saveFile(path: string): Promise<boolean> {
    const d = docs.get(path)
    if (!d) return false
    if (app.settings.formatOnSave && d.model.getLanguageId() === 'python') {
      const { ruffFormatModel } = await import('./ruff')
      await ruffFormatModel(d.model)
    }
    const text = d.model.getValue()
    const ver = d.model.getAlternativeVersionId()
    try {
      const r = await api('/api/file', { path, text })
      d.saved = ver
      d.mtime = r.mtime
      const { clients } = await import('./lsp')
      clients[d.model.getLanguageId()]?.save(d.model)
      this.markDirty()
      events.emit('saved', path)
      return true
    } catch (e: any) { toast(tr('Erro ao salvar: {msg}', { msg: e.message }), 'err'); return false }
  }

  async saveAll() { for (const t of this.tabs) if (t.dirty) await t.save?.() }

  /** recarrega arquivos alterados fora do WB (ex.: pelo Claude Code) */
  async checkExternal() {
    const paths = [...docs.keys()]
    if (!paths.length) return
    let st: Record<string, number | null>
    try { st = await api('/api/stat', { paths }) } catch { return }
    for (const [p, mt] of Object.entries(st)) {
      const d = docs.get(p)
      if (!d || mt == null || Math.abs(mt - d.mtime) < 1e-6) continue
      d.mtime = mt
      const r = await api('/api/file?' + qs({ path: p }))
      if (r.error || r.text === d.model.getValue()) { d.saved = d.model.getAlternativeVersionId(); this.markDirty(); continue }
      const dirty = d.model.getAlternativeVersionId() !== d.saved
      const apply = () => {
        d.model.pushEditOperations([], [{ range: d.model.getFullModelRange(), text: r.text }], () => null)
        d.saved = d.model.getAlternativeVersionId()
        d.mtime = r.mtime
        this.markDirty()
      }
      if (!dirty) apply()
      else toast(tr('{name} foi alterado no disco e tem edições não salvas aqui.', { name: basename(p) }), 'warn', 0, [[tr('Recarregar do disco'), apply], [tr('Manter o meu'), () => { }]])
    }
  }

  renderCrumbs(t: Tab) {
    const p = rel(t.path!, app.folder).split('/')
    const lang = languageOf(t.path!)
    const runnable = lang === 'python' || lang === 'julia'
    this.crumbs.replaceChildren(...p.flatMap((s, i) => i ? [h('span', { class: 'sep' }, '›'), h('span', null, s)] : [h('span', null, s)]),
      h('div', { class: 'actions' },
        this.preview.toggle(t.path!),
        runnable ? ibtn('play', tr('Executar arquivo no terminal (F5)'), () => this.runFile()) : null,
        runnable ? ibtn('bolt', tr('Executar célula/seleção no console (Shift+Enter)'), () => this.runCell(this.editor, false)) : null,
        lang === 'python' || lang === 'julia' ? ibtn('debug', tr('Rastrear execução passo a passo (Ctrl+F5) — veja cada variável mudando'), () => events.emit('cmd', 'traceFile')) : null,
        (() => { const b = ibtn('minimap', tr('Minimapa: miniatura do código com erros e avisos marcados (clique para mostrar/ocultar)'), () => events.emit('cmd', 'minimap')); b.classList.toggle('on', app.settings.minimap !== false); return b })(),
        ibtn('book', tr('Documentação do símbolo (F1)'), () => this.docsAtCursor(this.editor)),
        ibtn('sparkle', tr('Editar seleção com Claude (Ctrl+I)'), () => this.inlineEdit(this.editor)),
        ibtn('claude', tr('Perguntar ao Claude sobre a seleção (Ctrl+L)'), () => events.emit('chat-add-selection', true)),
      ))
  }

  showWelcome() {
    for (const p of this.host.children) (p as HTMLElement).classList.remove('on')
    let w = this.host.querySelector<HTMLElement>('.welcome-pane')
    if (!w) {
      w = h('div', { class: 'pane welcome-pane' })
      this.host.append(w)
      events.on('recent-changed', () => { if (w!.classList.contains('on')) this.showWelcome() })
    }
    const cmd = (id: string) => () => events.emit('cmd', id)
    const start = (ic: string, label: string, id: string) => h('a', { class: 'wl-link', onclick: cmd(id) }, icon(ic, 'icon sm'), label)
    const recent = (app.info.recent || []).filter((r: string) => r !== app.folder).slice(0, 8)
    const home = app.info.home as string
    const key = (k: string, label: string) => [h('span', { class: 'wl-k' }, label), h('span', null, ...k.split(' ').map(x => h('kbd', null, x)))]
    w.replaceChildren(h('div', { class: 'welcome' },
      h('div', { class: 'wl-head' }, h('img', { class: 'big', src: '/wb.svg' }),
        h('div', null, h('h1', null, 'WB'), h('div', { class: 'wl-sub' }, tr('Editor para Python e Julia, com Claude')))),
      h('div', { class: 'wl-cols' },
        h('div', { class: 'wl-col' },
          h('h2', null, tr('Iniciar')),
          start('newFile', tr('Novo arquivo…'), 'newFile'),
          start('goFile', tr('Abrir arquivo…'), 'openFile'),
          start('folderOpened', tr('Abrir pasta…'), 'openFolder'),
          start('clone', tr('Clonar repositório Git…'), 'clone'),
          start('window', tr('Nova janela'), 'newWindow'),
          h('h2', null, tr('Recentes')),
          ...(recent.length ? recent.map((r: string) => h('div', { class: 'wl-recent' },
            h('a', { onclick: () => events.emit('open-folder', r), title: r }, basename(r)),
            h('span', { class: 'wl-path' }, r.startsWith(home) ? '~' + r.slice(home.length) : r),
            h('button', { class: 'ibtn', title: tr('Remover da lista'), onclick: () => events.emit('recent-remove', r) }, icon('x', 'icon xs')))) :
            [h('div', { class: 'wl-path' }, tr('Nenhuma pasta recente'))]),
          recent.length ? h('a', { class: 'wl-more', onclick: cmd('openRecent') }, tr('Mais…') + ' (Ctrl+R)') : null),
        h('div', { class: 'wl-col' },
          h('h2', null, tr('Atalhos')),
          h('div', { class: 'wl-keys' },
            ...key('Ctrl+P', tr('Abrir arquivo')), ...key('Ctrl+Shift+P', tr('Comandos')),
            ...key('Ctrl+Shift+F', tr('Busca global')), ...key('Ctrl+N', tr('Novo arquivo / notebook')),
            ...key('F1', tr('Documentação do nome sob o cursor')), ...key('F5', tr('Executar arquivo')),
            ...key('Shift+Enter', tr('Executar célula')), ...key('Ctrl+L', tr('Perguntar ao Claude')),
            ...key('Ctrl+Shift+C', tr('Claude Code no terminal')), ...key('Ctrl+D', tr('Comentar linha')),
            ...key('Ctrl+B', tr('Explorador')), ...key('Ctrl+J', tr('Terminal')),
            ...key('Ctrl+Alt+V', tr('Modo Vim'))),
        )),
    ))
    w.classList.add('on')
  }

  // ── execução ──
  async runFile() {
    const t = this.active
    if (!t?.path) return
    if (t.kind === 'notebook') { events.emit('nb-run-all'); return }
    if (t.dirty) await t.save?.()
    const { terminals } = await import('./terminal')
    terminals.runFile(t.path)
  }

  /** regiões de célula: linhas "# %%" (Python) ou "##"/"# %%" (Julia) */
  cellRanges(model: monaco.editor.ITextModel) {
    const n = model.getLineCount(), lang = model.getLanguageId()
    const marks: number[] = []
    for (let i = 1; i <= n; i++) {
      const l = model.getLineContent(i)
      if (/^\s*#\s*%%/.test(l) || (lang === 'julia' && /^##(\s|$)/.test(l))) marks.push(i)
    }
    return marks
  }
  updateCells = debounce((ed: monaco.editor.ICodeEditor) => {
    const model = ed.getModel()
    if (!model) return
    const marks = this.cellRanges(model)
    this.cellDecos = ed.deltaDecorations(this.cellDecos, marks.map(l => ({ range: new monaco.Range(l, 1, l, 1), options: { isWholeLine: true, className: 'cell-sep-line' } })))
  }, 200)

  async runCell(ed: monaco.editor.ICodeEditor, advance: boolean) {
    const model = ed.getModel(), sel = ed.getSelection()
    if (!model || !sel) return
    let code: string, endLine: number
    if (!sel.isEmpty()) { code = model.getValueInRange(sel); endLine = sel.endLineNumber }
    else {
      const marks = this.cellRanges(model)
      const ln = sel.startLineNumber
      if (!marks.length) { code = model.getLineContent(ln); endLine = ln }
      else {
        const start = [...marks].reverse().find(m => m <= ln) ?? 1
        const next = marks.find(m => m > ln)
        endLine = next ? next - 1 : model.getLineCount()
        code = model.getValueInRange(new monaco.Range(start, 1, endLine, model.getLineMaxColumn(endLine)))
      }
    }
    const { consoles } = await import('./console')
    consoles.run(upath(model.uri), model.getLanguageId(), code)
    if (advance) {
      const target = Math.min(endLine + 1, model.getLineCount())
      let ln = target
      while (ln < model.getLineCount() && !model.getLineContent(ln).trim()) ln++
      if (sel.isEmpty() && !this.cellRanges(model).length) ln = target
      ed.setPosition({ lineNumber: ln, column: 1 })
      ed.revealLineInCenterIfOutsideViewport(ln)
    }
  }
  async runLine(ed: monaco.editor.ICodeEditor) {
    const model = ed.getModel(), sel = ed.getSelection()
    if (!model || !sel) return
    const code = sel.isEmpty() ? model.getLineContent(sel.startLineNumber) : model.getValueInRange(sel)
    const { consoles } = await import('./console')
    consoles.run(upath(model.uri), model.getLanguageId(), code)
  }

  // ── documentação ──
  async docsAtCursor(ed: monaco.editor.ICodeEditor, extra: { kernel?: any, before?: string, path?: string } = {}) {
    const model = ed.getModel(), pos = ed.getPosition()
    if (!model || !pos) return
    const lang = model.getLanguageId()
    if (lang !== 'python' && lang !== 'julia') { toast(tr('Documentação disponível para Python e Julia'), 'warn'); return }
    const before = extra.before || ''
    const offset = before ? before.split('\n').length : 0
    const { docsView } = await import('./docs')
    docsView.lookup({
      language: lang, code: (before ? before + '\n' : '') + model.getValue(), line: pos.lineNumber + offset, col: pos.column - 1,
      path: extra.path || (model.uri.scheme === 'file' ? upath(model.uri) : null), kernel: extra.kernel, cellCode: model.getValue(), cellPos: pos,
    })
  }

  // ── Claude ──
  atMention(ed: monaco.editor.ICodeEditor) {
    const model = ed.getModel(), sel = ed.getSelection()
    if (!model || !sel || model.uri.scheme !== 'file') return
    events.emit('at-mention', { filePath: upath(model.uri), lineStart: sel.startLineNumber - 1, lineEnd: sel.endLineNumber - 1 })
  }

  async inlineEdit(ed: monaco.editor.ICodeEditor) {
    const model = ed.getModel()
    let sel = ed.getSelection()
    if (!model || !sel) return
    if (sel.isEmpty()) {
      // sem seleção: usa a célula # %% atual ou a função/bloco… simplificando: o arquivo todo
      sel = new monaco.Selection(1, 1, model.getLineCount(), model.getLineMaxColumn(model.getLineCount()))
    }
    sel = new monaco.Selection(sel.startLineNumber, 1, sel.endLineNumber, model.getLineMaxColumn(sel.endLineNumber))
    const instr = await prompt(tr('Claude: o que fazer com o trecho selecionado?'), '', tr('ex.: vetorize com numpy, adicione type hints, corrija o bug…'))
    if (!instr) return
    const original = model.getValueInRange(sel)
    const path = model.uri.scheme === 'file' ? upath(model.uri) : 'notebook'
    const t = toast('✻ ' + tr('Claude está editando…'), 'info', 0)
    const prompt_ = `Arquivo: ${path} (linguagem: ${model.getLanguageId()}).\nContexto (arquivo completo, para referência):\n\`\`\`\n${model.getValue().slice(0, 60000)}\n\`\`\`\n\n` +
      `Reescreva APENAS o trecho abaixo (linhas ${sel.startLineNumber}-${sel.endLineNumber}) seguindo a instrução: "${instr}".\n` +
      `Mantenha a indentação original. Responda só com o trecho novo dentro de um único bloco de código.\n\nTrecho:\n\`\`\`\n${original}\n\`\`\``
    const r = await api('/api/ai/ask', { prompt: prompt_, cwd: app.folder }).catch(e => ({ ok: false, text: String(e) }))
    t.remove()
    if (!r.ok) { toast('Claude: ' + r.text, 'err', 8000); return }
    const m = /```[\w+-]*\n([\s\S]*?)\n```/.exec(r.text)
    const replacement = m ? m[1] : r.text
    const full = model.getValue()
    const startOff = model.getOffsetAt({ lineNumber: sel.startLineNumber, column: 1 })
    const endOff = model.getOffsetAt({ lineNumber: sel.endLineNumber, column: model.getLineMaxColumn(sel.endLineNumber) })
    const proposed = full.slice(0, startOff) + replacement + full.slice(endOff)
    if (model.uri.scheme === 'file') {
      const res = await openClaudeDiff({ old_file_path: path, new_file_path: path, new_file_contents: proposed, tab_name: `✻ ${basename(path)} (${tr('edição')})` })
      if (res.accepted) toast(tr('Edição aplicada'), 'ok')
    } else {
      // célula de notebook: aplica direto (dá para desfazer com Ctrl+Z)
      ed.executeEdits('claude', [{ range: sel, text: replacement }])
      toast(tr('Edição aplicada na célula (Ctrl+Z desfaz)'), 'ok')
    }
  }

  async fixDiagnostics(ed: monaco.editor.ICodeEditor) {
    const model = ed.getModel(), pos = ed.getPosition()
    if (!model || !pos) return
    const markers = monaco.editor.getModelMarkers({ resource: model.uri }).filter(m => m.startLineNumber <= pos.lineNumber && m.endLineNumber >= pos.lineNumber)
    const msg = markers.map(m => `- linha ${m.startLineNumber}: ${m.message}`).join('\n') || '(sem diagnósticos nesta linha)'
    events.emit('chat-send', `Explique e corrija os problemas abaixo em ${rel(upath(model.uri), app.folder)}:\n${msg}\n\nLinha ${pos.lineNumber}: \`${model.getLineContent(pos.lineNumber).trim()}\``)
  }
}

export const editors = new Editors()

const autosave = debounce((path: string) => {
  if (!app.settings.autosave) return
  const t = editors.tabs.find(x => x.path === path && x.kind === 'file')
  if (t?.dirty) t.save?.()
}, 1200)

function fileIconSmall(path: string) { return fileIcon(basename(path)) }

// ── diffs ──
/** Diff do git: HEAD (ou índice) × arquivo atual. O lado direito é editável quando é a cópia de trabalho. */
export async function openGitDiff(path: string, staged: boolean, ref?: string) {
  const root = app.git?.root || app.folder
  const id = `diff:${staged ? 's' : 'w'}:${ref || ''}:${path}`
  const ex = editors.tabs.find(t => t.id === id)
  if (ex) { editors.activate(ex); return }
  const left = await api('/api/git/show?' + qs({ root, file: path, ref: ref ? ref + '^' : staged ? 'HEAD' : ':0' }))
  let leftText = left.text
  if (!left.exists && !staged && !ref) leftText = (await api('/api/git/show?' + qs({ root, file: path, ref: 'HEAD' }))).text
  let rightModel: monaco.editor.ITextModel, temp: monaco.editor.ITextModel[] = []
  const lang = languageOf(path)
  if (ref) {
    const r = await api('/api/git/show?' + qs({ root, file: path, ref }))
    rightModel = monaco.editor.createModel(r.text, lang); temp.push(rightModel)
  } else if (staged) {
    const r = await api('/api/git/show?' + qs({ root, file: path, ref: ':0' }))
    rightModel = monaco.editor.createModel(r.text, lang); temp.push(rightModel)
  } else {
    const d = await editors.loadDoc(path)
    if (!d) return
    rightModel = d.model
  }
  const leftModel = monaco.editor.createModel(leftText, lang); temp.push(leftModel)
  const host = h('div', { class: 'monaco-host' })
  const bar = h('div', { class: 'breadcrumbs' }, h('span', null, rel(path, root)), h('span', { class: 'sep' }, ' · '),
    h('span', null, ref ? `${ref.slice(0, 8)}^ ↔ ${ref.slice(0, 8)}` : staged ? 'HEAD ↔ ' + tr('Índice (staged)') : tr('Índice') + ' ↔ ' + tr('Cópia de trabalho')),
    h('div', { class: 'actions' }, ibtn('files', tr('Abrir arquivo'), () => editors.open(path))))
  const pane = h('div', { class: 'pane' }, bar, host)
  const diff = monaco.editor.createDiffEditor(host, { ...baseOptions(app.settings), renderSideBySide: true, readOnly: !!(ref || staged), originalEditable: false, ignoreTrimWhitespace: false, renderMarginRevertIcon: true } as any)
  diff.setModel({ original: leftModel, modified: rightModel })
  const t: Tab = {
    id, kind: 'diff', path: ref || staged ? undefined : undefined, title: basename(path), desc: ref ? ref.slice(0, 7) : staged ? 'staged' : 'diff', pane,
    editor: () => diff.getModifiedEditor(), focus: () => diff.getModifiedEditor().focus(),
    save: async () => (ref || staged) ? true : editors.saveFile(path),
    dispose: () => { diff.dispose(); temp.forEach(m => m.dispose()) },
  }
  editors.add(t)
}

/** Diff proposto pelo Claude (protocolo de IDE ou edição inline). Resolve quando o usuário aceita/rejeita. */
const claudeDiffs = new Map<string, { tab: Tab, resolve: (v: any) => void }>()
export function openClaudeDiff(a: { old_file_path: string, new_file_path: string, new_file_contents: string, tab_name: string }): Promise<{ accepted: boolean, content?: string }> {
  return new Promise(async resolve => {
    const path = a.new_file_path || a.old_file_path
    const prev = claudeDiffs.get(a.tab_name)
    if (prev) { prev.resolve({ accepted: false }); editors.close(prev.tab, true) }
    let oldText = ''
    const open = docs.get(path)
    if (open) oldText = open.model.getValue()
    else {
      const r = await api('/api/file?' + qs({ path: a.old_file_path || path })).catch(() => ({ text: '' }))
      oldText = r.text || ''
    }
    const lang = languageOf(path)
    const left = monaco.editor.createModel(oldText, lang)
    const right = monaco.editor.createModel(a.new_file_contents, lang)
    const host = h('div', { class: 'monaco-host' })
    let settled = false
    const finish = async (accepted: boolean) => {
      if (settled) return
      settled = true
      claudeDiffs.delete(a.tab_name)
      const content = right.getValue()
      if (accepted) {
        await api('/api/file', { path, text: content })
        const d = docs.get(path)
        if (d) {
          d.model.pushEditOperations([], [{ range: d.model.getFullModelRange(), text: content }], () => null)
          d.saved = d.model.getAlternativeVersionId()
          editors.markDirty()
        }
        events.emit('saved', path)
      }
      resolve({ accepted, content })
      editors.close(t, true)
    }
    const stats = h('span', { class: 'desc', style: { color: 'var(--muted)' } })
    const bar = h('div', { class: 'diffbar' }, h('span', { style: { color: '#e0916f' } }, '✻'), h('span', { class: 't' }, tr('Claude propõe alterações em {file}', { file: rel(path, app.folder) })), stats,
      h('span', { class: 'grow' }),
      h('span', { style: { color: 'var(--muted)', fontSize: '12px' } }, tr('Você pode editar o lado direito antes de aceitar')),
      h('button', { class: 'btn ghost', onclick: () => finish(false) }, icon('x', 'icon xs'), tr('Rejeitar')),
      h('button', { class: 'btn', onclick: () => finish(true) }, icon('check', 'icon xs'), tr('Aceitar')))
    const pane = h('div', { class: 'pane' }, bar, host)
    const diff = monaco.editor.createDiffEditor(host, { ...baseOptions(app.settings), renderSideBySide: true, originalEditable: false, ignoreTrimWhitespace: false } as any)
    diff.setModel({ original: left, modified: right })
    diff.onDidUpdateDiff(() => {
      const ch = diff.getLineChanges() || []
      let add = 0, del = 0
      for (const c of ch) { if (c.modifiedEndLineNumber) add += c.modifiedEndLineNumber - c.modifiedStartLineNumber + 1; if (c.originalEndLineNumber) del += c.originalEndLineNumber - c.originalStartLineNumber + 1 }
      stats.textContent = `+${add} −${del}`
    })
    scopedCommand(diff.getModifiedEditor() as any, monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => finish(true))
    const t: Tab = {
      id: 'claude-diff:' + a.tab_name, kind: 'claude-diff', title: basename(path), desc: 'Claude', claude: true, pane,
      focus: () => diff.getModifiedEditor().focus(), editor: () => diff.getModifiedEditor(),
      dispose: () => { if (!settled) { settled = true; claudeDiffs.delete(a.tab_name); resolve({ accepted: false }) } diff.dispose(); left.dispose(); right.dispose() },
    }
    claudeDiffs.set(a.tab_name, { tab: t, resolve })
    editors.add(t)
    toast('✻ ' + tr('Claude quer alterar {name} — revise o diff', { name: basename(path) }), 'info', 4000)
  })
}
export function closeClaudeDiff(tab: string) {
  const d = claudeDiffs.get(tab)
  if (d) editors.close(d.tab, true)
}
export function closeAllClaudeDiffs() { for (const k of [...claudeDiffs.keys()]) closeClaudeDiff(k) }

export { dirname, confirm }
