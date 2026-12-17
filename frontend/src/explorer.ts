// Explorador de arquivos: árvore preguiçosa, cores do git, menu de contexto, arrastar para mover.
import { t } from './i18n'
import { h, icon, ibtn, api, qs, events, basename, dirname, menu, prompt, confirm, toast, fileIcon, debounce, lastPointer } from './ui'
import { app } from './state'
import { editors } from './editors'

type Node = { name: string, path: string, dir: boolean }

class Explorer {
  el: HTMLElement
  tree: HTMLElement
  open = new Set<string>()
  cache = new Map<string, Node[]>()
  sel: string | null = null
  showHidden = false

  constructor() {
    this.tree = h('div', { class: 'tree', tabindex: 0, onkeydown: (e: KeyboardEvent) => this.key(e) })
    this.tree.addEventListener('contextmenu', e => { if (e.target === this.tree) { e.preventDefault(); this.ctx(e, { name: basename(app.folder), path: app.folder, dir: true }) } })
    this.el = h('div', { class: 'view-body' }, this.tree)
    // área vazia (abaixo/ao lado dos itens) = raiz da pasta aberta
    const onEmpty = (e: Event) => !(e.target as HTMLElement).closest('.trow')
    this.el.addEventListener('dragover', e => { if (onEmpty(e)) { e.preventDefault(); this.dropHint(app.folder) } })
    this.el.addEventListener('dragleave', e => { if (!this.el.contains(e.relatedTarget as globalThis.Node | null)) this.dropHint(null) })
    this.el.addEventListener('drop', e => { if (onEmpty(e)) this.drop(e, app.folder) })
    addEventListener('dragend', () => this.dropHint(null))
    try { for (const p of JSON.parse(localStorage.getItem('wb.open:' + app.folder) || '[]')) this.open.add(p) } catch { }
    events.on('fs-changed', () => this.refreshSoon())
    events.on('git-status', () => this.render())
    events.on('active-tab', () => { const p = editors.active?.path; if (p) this.reveal(p, false) })
    events.on('reveal', (p: string) => this.reveal(p, true))
    addEventListener('focus', () => this.refreshSoon())
  }
  head() {
    return [
      ibtn('newFile', t('Novo arquivo'), () => this.newFile(this.targetDir())),
      ibtn('newFolder', t('Nova pasta'), () => this.newFolder(this.targetDir())),
      ibtn('refresh', t('Atualizar'), () => this.refresh()),
      ibtn('collapse', t('Recolher tudo'), () => { this.open.clear(); this.save(); this.render() }),
      ibtn('more', t('Mais'), e => menu(e.clientX, e.clientY, [
        { label: t('Novo notebook Python'), action: () => this.newFile(this.targetDir(), '.ipynb', 'python') },
        { label: t('Novo notebook Julia'), action: () => this.newFile(this.targetDir(), '.ipynb', 'julia') },
        { label: (this.showHidden ? '☑ ' : '☐ ') + t('Mostrar arquivos ocultos'), action: () => { this.showHidden = !this.showHidden; this.refresh() } },
        { label: t('Abrir outra pasta…'), action: () => events.emit('open-folder') },
      ])),
    ]
  }
  targetDir() {
    if (!this.sel) return app.folder
    const n = this.find(this.sel)
    return n?.dir ? n.path : dirname(this.sel)
  }
  find(p: string): Node | undefined { for (const l of this.cache.values()) { const n = l.find(x => x.path === p); if (n) return n } }
  save() { try { localStorage.setItem('wb.open:' + app.folder, JSON.stringify([...this.open])) } catch { } }

  async load(dir: string, force = false) {
    if (!force && this.cache.has(dir)) return this.cache.get(dir)!
    const r = await api('/api/tree?' + qs({ path: dir, hidden: this.showHidden ? 1 : 0 }))
    this.cache.set(dir, r.items)
    return r.items as Node[]
  }
  refreshSoon = debounce(() => this.refresh(), 300)
  async refresh() {
    const dirs = [app.folder, ...this.open]
    await Promise.all(dirs.map(d => this.load(d, true).catch(() => { this.open.delete(d) })))
    for (const k of [...this.cache.keys()]) if (!dirs.includes(k)) this.cache.delete(k)
    this.render()
  }
  async init() { await this.refresh() }

  render() {
    const rows: HTMLElement[] = []
    const walk = (dir: string, depth: number) => {
      for (const n of this.cache.get(dir) || []) {
        rows.push(this.row(n, depth))
        if (n.dir && this.open.has(n.path) && this.cache.has(n.path)) walk(n.path, depth + 1)
      }
    }
    walk(app.folder, 0)
    if (!rows.length) rows.push(h('div', { class: 'empty-hint' }, t('Pasta vazia.') + ' ', h('a', { href: '#', onclick: (e: Event) => { e.preventDefault(); this.newFile(app.folder) } }, t('Criar arquivo'))))
    this.tree.replaceChildren(...rows)
  }
  gitOf(n: Node): string | null {
    const s = app.gitFiles.get(n.path)
    if (s) return s
    if (n.dir) { for (const [p, v] of app.gitFiles) if (p.startsWith(n.path + '/')) return v === 'C' ? 'C' : '•' }
    return null
  }
  row(n: Node, depth: number) {
    const open = this.open.has(n.path)
    const g = this.gitOf(n)
    const gcls = g ? 'g-' + (g === '•' ? 'M' : g) : ''
    const r = h('div', {
      class: 'trow' + (this.sel === n.path ? ' sel' : '') + (editors.active?.path === n.path ? ' active' : ''),
      style: { paddingLeft: 6 + depth * 12 + 'px' }, draggable: true, title: n.path, 'data-path': n.path,
      onclick: (e: MouseEvent) => this.click(n, e), ondblclick: () => { if (!n.dir) editors.open(n.path, { preview: false }) },
      oncontextmenu: (e: MouseEvent) => { e.preventDefault(); e.stopPropagation(); this.sel = n.path; this.render(); this.ctx(e, n) },
      ondragstart: (e: DragEvent) => { e.dataTransfer!.setData('text/wb-path', n.path); e.dataTransfer!.setData('text/plain', n.path) },
      // soltar sobre uma pasta = para dentro dela; sobre um arquivo = para a pasta desse arquivo
      ondragover: (e: DragEvent) => { e.preventDefault(); e.stopPropagation(); this.dropHint(n.dir ? n.path : dirname(n.path)) },
      ondrop: (e: DragEvent) => { e.stopPropagation(); this.drop(e, n.dir ? n.path : dirname(n.path)) },
    },
      h('span', { class: 'tw' }, n.dir ? icon(open ? 'chevD' : 'chevR', 'icon xs') : null),
      fileIcon(n.name, n.dir, open),
      h('span', { class: 'name ' + gcls }, n.name),
      g ? h('span', { class: 'git ' + gcls }, g === 'Q' ? 'U' : g === 'C' ? '!' : g) : null)
    return r
  }
  async click(n: Node, e: MouseEvent) {
    this.sel = n.path
    if (n.dir) { await this.toggle(n.path); return }
    editors.open(n.path, { preview: !(e.ctrlKey || e.metaKey) })
    this.render()
  }
  async toggle(p: string, on?: boolean) {
    const want = on ?? !this.open.has(p)
    if (want) { this.open.add(p); await this.load(p) } else this.open.delete(p)
    this.save(); this.render()
  }
  async reveal(p: string, scroll: boolean) {
    if (!p.startsWith(app.folder + '/')) return
    const parts = p.slice(app.folder.length + 1).split('/')
    let cur = app.folder
    let changed = false
    for (const s of parts.slice(0, -1)) { cur += '/' + s; if (!this.open.has(cur)) { this.open.add(cur); changed = true; await this.load(cur) } }
    if (changed) this.save()
    this.sel = p
    this.render()
    if (scroll) this.tree.querySelector('.trow.sel')?.scrollIntoView({ block: 'center' })
  }
  key(e: KeyboardEvent) {
    const rows = [...this.tree.querySelectorAll<HTMLElement>('.trow')]
    const i = rows.findIndex(r => r.classList.contains('sel'))
    const node = this.sel ? this.find(this.sel) : undefined
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const j = Math.max(0, Math.min(rows.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))
      this.sel = rows[j]?.title || null; this.render(); this.tree.querySelector('.trow.sel')?.scrollIntoView({ block: 'nearest' })
    } else if (e.key === 'ArrowRight' && node?.dir) this.toggle(node.path, true)
    else if (e.key === 'ArrowLeft' && node) { if (node.dir && this.open.has(node.path)) this.toggle(node.path, false); else { this.sel = dirname(node.path); this.render() } }
    else if (e.key === 'Enter' && node) { node.dir ? this.toggle(node.path) : editors.open(node.path, { preview: false }) }
    else if (e.key === 'F2' && node) this.rename(node)
    else if (e.key === 'Delete' && node) this.del(node)
  }
  ctx(e: MouseEvent, n: Node) {
    const dir = n.dir ? n.path : dirname(n.path)
    const isRoot = n.path === app.folder
    menu(e.clientX, e.clientY, [
      { label: t('Novo arquivo…'), action: () => this.newFile(dir) },
      { label: t('Nova pasta…'), action: () => this.newFolder(dir) },
      { label: t('Novo notebook Python'), action: () => this.newFile(dir, '.ipynb', 'python') },
      { label: t('Novo notebook Julia'), action: () => this.newFile(dir, '.ipynb', 'julia') },
      { sep: true, label: '' },
      !n.dir ? { label: t('Abrir'), action: () => editors.open(n.path, { preview: false }) } : null,
      !n.dir && /\.(py|jl)$/.test(n.path) ? { label: t('Executar no terminal'), action: async () => { const { terminals } = await import('./terminal'); terminals.runFile(n.path) } } : null,
      { label: t('Abrir terminal aqui'), action: async () => { const { terminals } = await import('./terminal'); terminals.create('shell', { cwd: dir }) } },
      !n.dir ? { label: '✻ ' + t('Anexar ao chat do Claude'), action: () => events.emit('chat-attach', { label: basename(n.path), text: 'Arquivo do projeto: ' + n.path }) } : null,
      { sep: true, label: '' },
      !isRoot ? { label: t('Renomear…'), key: 'F2', action: () => this.rename(n) } : null,
      !isRoot ? { label: t('Duplicar'), action: () => this.duplicate(n) } : null,
      !isRoot ? { label: t('Excluir (lixeira)'), key: 'Del', action: () => this.del(n) } : null,
      { sep: true, label: '' },
      { label: t('Copiar caminho'), action: () => navigator.clipboard.writeText(n.path) },
      { label: t('Copiar caminho relativo'), action: () => navigator.clipboard.writeText(n.path.slice(app.folder.length + 1)) },
      !n.dir ? { label: t('Histórico do git'), action: async () => { const { openHistory } = await import('./git'); openHistory(n.path) } } : null,
    ])
  }
  async fsop(body: any) {
    const r = await api('/api/fs', body)
    if (r.error) { toast(r.error, 'err'); return false }
    await this.refresh()
    events.emit('fs-changed')
    return true
  }
  async newFile(dir: string, ext = '', language = 'python') {
    const name = await prompt(ext === '.ipynb' ? t('Nome do notebook {lang}', { lang: language === 'julia' ? 'Julia' : 'Python' }) : t('Nome do novo arquivo (pode conter pastas/)'), ext === '.ipynb' ? 'Untitled.ipynb' : '', t('exemplo.py'))
    if (!name) return
    const p = dir + '/' + (ext && !name.endsWith(ext) ? name + ext : name)
    if (await this.fsop({ op: 'touch', path: p, language })) { await this.reveal(p, true); editors.open(p, { preview: false }) }
  }
  async newFolder(dir: string) {
    const name = await prompt(t('Nome da nova pasta'))
    if (!name) return
    const p = dir + '/' + name
    if (await this.fsop({ op: 'mkdir', path: p })) { this.open.add(dir); this.reveal(p + '/x', true) }
  }
  async rename(n: Node) {
    const name = await prompt(t('Novo nome'), n.name)
    if (!name || name === n.name) return
    const to = dirname(n.path) + '/' + name
    if (await this.fsop({ op: 'rename', path: n.path, to })) events.emit('renamed', n.path, to)
  }
  async duplicate(n: Node) {
    const m = /^(.*?)(\.[^.]*)?$/.exec(n.name)!
    await this.fsop({ op: 'copy', path: n.path, to: dirname(n.path) + '/' + m[1] + t(' (cópia)') + (m[2] || '') })
  }
  async del(n: Node) {
    // a confirmação abre onde você clicou ("Excluir" no menu); pela tecla Delete, ao lado do item
    let at: { x: number, y: number } | null = Date.now() - lastPointer.at < 1500 ? { x: lastPointer.x, y: lastPointer.y } : null
    if (!at) { const r = this.tree.querySelector(`.trow[data-path="${CSS.escape(n.path)}"]`)?.getBoundingClientRect(); if (r) at = { x: r.left + Math.min(r.width, 180), y: r.top + r.height / 2 } }
    if (!(await confirm(t('Excluir "{name}"?', { name: n.name }), n.dir ? t('A pasta e todo o conteúdo vão para a lixeira.') : t('O arquivo vai para a lixeira.'), t('Mover para a lixeira'), true, at))) return
    const tabs = editors.tabs.filter(x => x.path === n.path || x.path?.startsWith(n.path + '/'))
    for (const x of tabs) await editors.close(x, true)
    await this.fsop({ op: 'delete', path: n.path })
  }
  /** destaca a pasta de destino de um arraste (a linha dela, ou o explorador inteiro para a raiz) */
  private hinted: string | null = null
  dropHint(dir: string | null) {
    if (dir === this.hinted) return
    this.hinted = dir
    this.el.querySelectorAll('.drop-target').forEach(x => x.classList.remove('drop-target'))
    if (!dir) return
    if (dir === app.folder) { this.tree.classList.add('drop-target'); return }
    this.tree.querySelector(`.trow[data-path="${CSS.escape(dir)}"]`)?.classList.add('drop-target')
  }
  async drop(e: DragEvent, dir: string) {
    e.preventDefault()
    this.dropHint(null)
    const src = e.dataTransfer?.getData('text/wb-path')
    if (!src || dirname(src) === dir || dir.startsWith(src + '/') || dir === src) return
    const to = dir + '/' + basename(src)
    if (await this.fsop({ op: 'rename', path: src, to })) events.emit('renamed', src, to)
  }
}
export const explorer = new Explorer()
