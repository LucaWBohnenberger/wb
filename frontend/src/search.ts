// Busca no projeto (ripgrep) com substituição.
import { t } from './i18n'
import { h, icon, api, events, basename, debounce, escapeHtml, toast, confirm, rel } from './ui'
import { app } from './state'
import { editors } from './editors'

class Search {
  el: HTMLElement
  q: HTMLInputElement
  rep: HTMLInputElement
  glob: HTMLInputElement
  out: HTMLElement
  opts = { case: false, word: false, regex: false }
  last: any[] = []
  collapsed = new Set<string>()
  info: HTMLElement

  constructor() {
    const opt = (k: 'case' | 'word' | 'regex', label: string, title: string) => {
      const b = h('button', { class: 'ibtn', title, style: { fontFamily: 'var(--mono)', fontSize: '11px', width: 'auto', padding: '0 5px' }, onclick: () => { this.opts[k] = !this.opts[k]; b.classList.toggle('on', this.opts[k]); this.run() } }, label)
      return b
    }
    this.q = h('input', { class: 'input', placeholder: t('Buscar (Enter)'), oninput: debounce(() => this.run(), 250), onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') this.run() } }) as HTMLInputElement
    this.rep = h('input', { class: 'input', placeholder: t('Substituir') }) as HTMLInputElement
    this.glob = h('input', { class: 'input', placeholder: t('Arquivos a incluir (ex.: *.py, src/**)'), oninput: debounce(() => this.run(), 400) }) as HTMLInputElement
    this.info = h('div', { style: { color: 'var(--muted)', fontSize: '12px', padding: '0 12px 4px' } })
    this.out = h('div', { class: 'view-body' })
    this.el = h('div', { style: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 } },
      h('div', { class: 'search-box' },
        h('div', { class: 'row' }, this.q, h('div', { class: 'opts' }, opt('case', 'Aa', t('Diferenciar maiúsculas')), opt('word', 'ab', t('Palavra inteira')), opt('regex', '.*', t('Expressão regular')))),
        h('div', { class: 'row' }, this.rep, h('button', { class: 'btn sm ghost', title: t('Substituir tudo'), onclick: () => this.replaceAll() }, t('Substituir tudo'))),
        this.glob),
      this.info, this.out)
  }
  focus(text?: string) {
    if (text) this.q.value = text
    this.q.focus(); this.q.select()
    if (text) this.run()
  }
  async run() {
    const query = this.q.value
    if (!query) { this.out.replaceChildren(); this.info.textContent = ''; return }
    const r = await api('/api/search', { root: app.folder, query, ...this.opts, glob: this.glob.value.trim() || null })
    if (r.error) { this.info.textContent = r.error; return }
    this.last = r.results
    this.info.textContent = r.count ? t('{n} resultado(s) em {files} arquivo(s)', { n: r.count, files: r.results.length }) : t('Nenhum resultado')
    this.render()
  }
  render() {
    this.out.replaceChildren(...this.last.flatMap((f: any) => {
      const open = !this.collapsed.has(f.path)
      return [h('div', { class: 'list-group', title: f.path, onclick: () => { open ? this.collapsed.add(f.path) : this.collapsed.delete(f.path); this.render() } },
        icon(open ? 'chevD' : 'chevR', 'icon xs'), basename(f.path), h('span', { style: { color: 'var(--muted)', fontSize: '11px', fontWeight: 400, overflow: 'hidden', textOverflow: 'ellipsis' } }, rel(f.path, app.folder)), h('span', { class: 'cnt' }, f.matches.length)),
      ...(open ? f.matches.map((m: any) => {
        // offsets do rg são em bytes UTF-8; converte para índices JS
        const enc = new TextEncoder().encode(m.text)
        const dec = (a: number) => new TextDecoder().decode(enc.slice(0, a)).length
        const s = dec(m.start), e = dec(m.end)
        const lead = Math.max(0, s - 30)
        const html = (lead ? '…' : '') + escapeHtml(m.text.slice(lead, s).trimStart()) + '<span class="match">' + escapeHtml(m.text.slice(s, e)) + '</span>' + escapeHtml(m.text.slice(e, e + 200))
        return h('div', { class: 'list-item', title: m.text, onclick: () => editors.open(f.path, { line: m.line, col: s + 1, endLine: m.line, endCol: e + 1 }) },
          h('span', { class: 'd' }, String(m.line)), h('span', { class: 't', html }))
      }) : [])]
    }))
  }
  async replaceAll() {
    if (!this.last.length) return
    const n = this.last.reduce((a, f) => a + f.matches.length, 0)
    if (!(await confirm(t('Substituir tudo?'), t('{n} ocorrência(s) em {files} arquivo(s) por "{text}".', { n, files: this.last.length, text: this.rep.value }), t('Substituir')))) return
    const src = this.opts.regex ? this.q.value : this.q.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(this.opts.word ? `\\b(?:${src})\\b` : src, 'g' + (this.opts.case ? '' : 'i') + 'm')
    let files = 0
    for (const f of this.last) {
      const d = await editors.loadDoc(f.path)
      if (!d) continue
      const text = d.model.getValue()
      const nt = text.replace(re, this.rep.value)
      if (nt !== text) {
        d.model.pushEditOperations([], [{ range: d.model.getFullModelRange(), text: nt }], () => null)
        await editors.saveFile(f.path)
        files++
      }
    }
    toast(t('Substituído em {n} arquivo(s)', { n: files }), 'ok')
    events.emit('fs-changed')
    this.run()
  }
}
export const search = new Search()
