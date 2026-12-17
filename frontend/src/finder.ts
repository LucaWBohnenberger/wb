// Busca global estilo Telescope: grep ao vivo em todos os arquivos (projeto, home ou computador inteiro)
// e busca de arquivos por nome, com pré-visualização. Resultados chegam em streaming do ripgrep.
import { t, lang } from './i18n'
import { monaco } from './monaco'
import { languageOf } from './monaco'
import { h, api, qs, wsUrl, basename, dirname, escapeHtml } from './ui'
import { app } from './state'
import { editors } from './editors'

type Mode = 'text' | 'files'
type Scope = 'project' | 'home' | 'root'
type Item = [string, number, number, number, string]  // caminho, linha, início, fim, texto

const SCOPES: [Scope, string][] = [['project', t('Projeto')], ['home', t('Home (~)')], ['root', t('Computador (/)')]]

class Finder {
  ws: WebSocket | null = null
  open = false
  mode: Mode = 'text'
  scope: Scope = 'project'
  opts = { case: false, regex: false, hidden: false }
  items: Item[] = []
  sel = 0
  reqId = 0
  rendered = 0
  ov!: HTMLElement
  input!: HTMLInputElement
  list!: HTMLElement
  prev!: HTMLElement
  prevHead!: HTMLElement
  info!: HTMLElement
  bar!: HTMLElement
  glob!: HTMLInputElement
  prevTimer: any
  prevKey = ''
  t0 = 0
  lastSig = ''
  queries: Record<Mode, string> = { text: '', files: '' }

  connect(): Promise<void> {
    if (this.ws && this.ws.readyState <= 1) return this.ws.readyState === 1 ? Promise.resolve() : new Promise(r => this.ws!.addEventListener('open', () => r(), { once: true }))
    this.ws = new WebSocket(wsUrl('/ws/grep'))
    this.ws.onmessage = e => this.onMsg(JSON.parse(e.data))
    this.ws.onclose = () => { this.ws = null }
    return new Promise(r => this.ws!.addEventListener('open', () => r(), { once: true }))
  }

  show(mode: Mode = 'text', initial?: string) {
    this.mode = mode
    if (!this.open) this.build()
    if (initial != null) this.input.value = initial
    else this.input.value = this.queries[mode]
    this.renderBar()
    this.input.focus(); this.input.select()
    this.query()
  }
  close() {
    if (!this.open) return
    this.queries[this.mode] = this.input.value
    this.ws?.readyState === 1 && this.ws.send(JSON.stringify({ op: 'cancel' }))
    this.ov.remove(); this.open = false
    editors.active?.focus?.()
  }

  build() {
    this.open = true
    this.input = h('input', { class: 'fd-input', spellcheck: false, oninput: () => this.query(), onkeydown: (e: KeyboardEvent) => this.key(e) }) as HTMLInputElement
    this.glob = h('input', { class: 'input fd-glob', placeholder: t('filtro de arquivos: *.py, !tests/**'), spellcheck: false, oninput: () => this.query(), onkeydown: (e: KeyboardEvent) => { if (e.key === 'Escape') this.close(); else if (e.key === 'Enter') this.input.focus() } }) as HTMLInputElement
    this.bar = h('div', { class: 'fd-bar' })
    this.info = h('div', { class: 'fd-info' })
    this.list = h('div', { class: 'fd-list', onscroll: () => { if (this.list.scrollTop + this.list.clientHeight > this.list.scrollHeight - 200) this.renderMore() } })
    this.prevHead = h('div', { class: 'fd-phead' })
    this.prev = h('div', { class: 'fd-prev' })
    this.ov = h('div', { class: 'overlay fd-ov', onmousedown: (e: MouseEvent) => { if (e.target === this.ov) this.close() } },
      h('div', { class: 'fd' },
        h('div', { class: 'fd-left' }, h('div', { class: 'fd-top' }, h('span', { class: 'fd-prompt' }, '❯'), this.input), this.bar, this.info, this.list),
        h('div', { class: 'fd-right' }, this.prevHead, this.prev)))
    document.body.append(this.ov)
  }
  renderBar() {
    const chip = (on: boolean, label: string, title: string, fn: () => void) => h('button', { class: 'fd-chip' + (on ? ' on' : ''), title, onmousedown: (e: MouseEvent) => { e.preventDefault(); fn(); this.renderBar(); this.query() } }, label)
    this.bar.replaceChildren(
      chip(this.mode === 'text', t('Texto'), t('Buscar dentro dos arquivos (Tab alterna)'), () => this.switchMode('text')),
      chip(this.mode === 'files', t('Arquivos'), t('Buscar arquivos pelo nome (Tab alterna)'), () => this.switchMode('files')),
      h('span', { class: 'fd-sep' }),
      ...SCOPES.map(([s, l], i) => chip(this.scope === s, l, t('Escopo (Alt+{n})', { n: i + 1 }), () => { this.scope = s })),
      h('span', { class: 'fd-sep' }),
      ...(this.mode === 'text' ? [
        chip(this.opts.case, 'Aa', t('Diferenciar maiúsculas (Alt+C) — por padrão é "smart case"'), () => { this.opts.case = !this.opts.case }),
        chip(this.opts.regex, '.*', t('Expressão regular (Alt+R)'), () => { this.opts.regex = !this.opts.regex }),
        chip(this.opts.hidden, t('.oculto'), t('Incluir arquivos ocultos (Alt+H)'), () => { this.opts.hidden = !this.opts.hidden }),
        this.glob] : []))
    this.input.placeholder = this.mode === 'text' ? t('Buscar texto em todos os arquivos…') : t('Buscar arquivo pelo nome… (termos separados por espaço)')
  }
  switchMode(m: Mode) {
    if (m === this.mode) return
    this.queries[this.mode] = this.input.value
    this.mode = m
    this.input.value = this.queries[m] || this.input.value
  }

  async query() {
    const id = ++this.reqId
    const sig = this.mode + this.scope
    if (sig !== this.lastSig) { this.list.replaceChildren(); this.preview(); this.lastSig = sig }
    this.items = []; this.sel = 0; this.rendered = 0
    this.t0 = performance.now()
    const q = this.input.value
    if (this.mode === 'text' && !q) { this.list.replaceChildren(h('div', { class: 'fd-empty' }, t('Digite para buscar. Tab: arquivos por nome · Alt+1/2/3: escopo · Enter: abrir · Esc: fechar'))); this.info.textContent = ''; this.preview(); return }
    this.info.textContent = t('buscando…')
    await this.connect()
    if (id !== this.reqId) return
    this.ws!.send(JSON.stringify({ id, q, mode: this.mode, scope: this.scope, folder: app.folder, ...this.opts, glob: this.glob.value.trim() || null }))
  }
  onMsg(m: any) {
    if (m.id !== this.reqId || !this.open) return
    if (m.type === 'indexing') this.info.textContent = t('indexando nomes de arquivos em {root}… (só na primeira vez)', { root: this.root() })
    else if (m.type === 'results') {
      const first = !this.items.length
      this.items.push(...m.items)
      this.prevKey = first ? '' : this.prevKey
      if (first) { this.list.replaceChildren(); this.rendered = 0 }
      if (this.rendered < 150) this.renderMore()
      if (first) this.preview()
      this.info.textContent = t('{n} resultado(s)', { n: this.items.length }) + '…'
    } else if (m.type === 'done') {
      const ms = Math.round(performance.now() - this.t0)
      if (!this.items.length) { this.list.replaceChildren(h('div', { class: 'fd-empty' }, t('Nenhum resultado'))); this.preview() }
      else if (this.rendered === 0) this.renderMore()
      this.info.textContent = `${t('{n} resultado(s)', { n: m.count + (m.capped ? '+' : '') })}${m.total ? ' ' + t('de {total} arquivos', { total: m.total.toLocaleString(lang === 'pt' ? 'pt-BR' : 'en-US') }) : ''} · ${ms} ms · ${this.root()}`
    }
  }
  root() { return this.scope === 'project' ? app.folder.replace(app.info.home, '~') : this.scope === 'home' ? '~' : '/' }

  renderMore() {
    const end = Math.min(this.items.length, this.rendered + 200)
    const frag = document.createDocumentFragment()
    for (let i = this.rendered; i < end; i++) frag.append(this.row(this.items[i], i))
    this.list.append(frag)
    this.rendered = end
  }
  disp(p: string) {
    if (p.startsWith(app.folder + '/')) return p.slice(app.folder.length + 1)
    return p.startsWith(app.info.home + '/') ? '~' + p.slice(app.info.home.length) : p
  }
  row(it: Item, i: number) {
    const [p, line, s, e, text] = it
    const d = this.disp(p)
    const el = h('div', { class: 'fd-row' + (i === this.sel ? ' on' : ''), onmousedown: (ev: MouseEvent) => { ev.preventDefault(); this.sel = i; this.accept() }, onmousemove: () => { if (this.sel !== i) this.select(i, false) } })
    if (this.mode === 'files') {
      const dir = dirname(d)
      el.innerHTML = `<span class="fd-name">${this.hl(basename(d))}</span><span class="fd-path">${dir === d ? '' : escapeHtml(dir)}</span>`
    } else {
      const lead = Math.max(0, s - 40)
      const pre = text.slice(lead, s).replace(/^\s+/, '')
      el.innerHTML = `<span class="fd-loc">${escapeHtml(basename(d))}<span class="fd-ln">:${line}</span></span><span class="fd-txt">${lead ? '…' : ''}${escapeHtml(pre)}<span class="match">${escapeHtml(text.slice(s, e))}</span>${escapeHtml(text.slice(e, e + 160))}</span>`
      el.title = d
    }
    return el
  }
  hl(name: string) {
    const toks = this.input.value.toLowerCase().split(/\s+/).filter(Boolean)
    const lower = name.toLowerCase()
    const mark = new Array(name.length).fill(false)
    for (const t of toks) { const k = lower.indexOf(t); if (k >= 0) for (let j = k; j < k + t.length; j++) mark[j] = true }
    let out = '', on = false
    for (let j = 0; j < name.length; j++) {
      if (mark[j] !== on) { out += mark[j] ? '<b>' : '</b>'; on = mark[j] }
      out += escapeHtml(name[j])
    }
    return out + (on ? '</b>' : '')
  }
  select(i: number, scroll = true) {
    if (!this.items.length) return
    this.sel = Math.max(0, Math.min(this.items.length - 1, i))
    while (this.sel >= this.rendered) this.renderMore()
    this.list.querySelector('.fd-row.on')?.classList.remove('on')
    const el = this.list.children[this.sel] as HTMLElement
    el?.classList.add('on')
    if (scroll) el?.scrollIntoView({ block: 'nearest' })
    clearTimeout(this.prevTimer)
    this.prevTimer = setTimeout(() => this.preview(), 40)
  }
  async preview() {
    const it = this.items[this.sel]
    if (!it) { this.prev.replaceChildren(); this.prevHead.textContent = ''; this.prevKey = ''; return }
    const [p, line, s, e] = it
    const key = p + ':' + line
    if (key === this.prevKey) return
    this.prevKey = key
    this.prevHead.textContent = this.disp(p) + (line ? ':' + line : '')
    const r = await api('/api/preview?' + qs({ path: p, line: line || 1, ctx: 60 }))
    if (this.prevKey !== key) return
    if (r.error) { this.prev.replaceChildren(h('div', { class: 'fd-empty' }, r.error)); return }
    const lang = languageOf(p)
    let html: string
    try { html = await monaco.editor.colorize(r.lines.join('\n'), lang, { tabSize: 4 }) } catch { html = r.lines.map(escapeHtml).join('<br>') }
    if (this.prevKey !== key) return
    const rows = html.split(/<br\/?>/)
    this.prev.replaceChildren(...r.lines.map((_: string, k: number) => {
      const n = r.start + k
      const row = h('div', { class: 'fd-pl' + (n === line ? ' hit' : '') }, h('span', { class: 'fd-pn' }, String(n)), h('span', { class: 'fd-pc', html: rows[k] ?? '' }))
      return row
    }))
    const hit = this.prev.querySelector('.hit') as HTMLElement
    if (hit) { this.prev.scrollTop = hit.offsetTop - this.prev.clientHeight / 3; void s; void e } else this.prev.scrollTop = 0
  }
  accept(split = false) {
    const it = this.items[this.sel]
    if (!it) return
    const [p, line, s, e] = it
    this.close()
    editors.open(p, line ? { line, col: s + 1, endLine: line, endCol: e + 1, preview: false } : { preview: false })
    void split
  }
  key(e: KeyboardEvent) {
    const k = e.key
    if (k === 'Escape') { e.preventDefault(); this.close() }
    else if (k === 'Enter') { e.preventDefault(); this.accept() }
    else if (k === 'ArrowDown' || (e.ctrlKey && (k === 'n' || k === 'j'))) { e.preventDefault(); this.select(this.sel + 1) }
    else if (k === 'ArrowUp' || (e.ctrlKey && (k === 'p' || k === 'k'))) { e.preventDefault(); this.select(this.sel - 1) }
    else if (k === 'PageDown' || (e.ctrlKey && k === 'd')) { e.preventDefault(); this.select(this.sel + 15) }
    else if (k === 'PageUp' || (e.ctrlKey && k === 'u')) { e.preventDefault(); this.select(this.sel - 15) }
    else if (k === 'Tab') { e.preventDefault(); this.switchMode(this.mode === 'text' ? 'files' : 'text'); this.renderBar(); this.query() }
    else if (e.altKey && /^[123]$/.test(k)) { e.preventDefault(); this.scope = SCOPES[+k - 1][0]; this.renderBar(); this.query() }
    else if (e.altKey && k === 'c') { e.preventDefault(); this.opts.case = !this.opts.case; this.renderBar(); this.query() }
    else if (e.altKey && k === 'r') { e.preventDefault(); this.opts.regex = !this.opts.regex; this.renderBar(); this.query() }
    else if (e.altKey && k === 'h') { e.preventDefault(); this.opts.hidden = !this.opts.hidden; this.renderBar(); this.query() }
    else if (e.altKey && k === 'g') { e.preventDefault(); this.glob.focus() }
  }
}
export const finder = new Finder()
