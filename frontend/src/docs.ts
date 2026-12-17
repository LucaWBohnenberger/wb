// Painel de documentação: F1 em cima de um nome. Mostra a docstring na hora (Jedi / índice Julia / kernel)
// e a página oficial (numpy, scikit-learn, pytorch, pandas, Julia, Flux…) dentro do WB, com cache offline.
import { t } from './i18n'
import { h, ibtn, api, events, toast, escapeHtml } from './ui'
import { renderMarkdown } from './markdown'
import { Kernel, cursorOffset } from './kernel'

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')

class DocsView {
  el: HTMLElement
  head: HTMLElement
  body: HTMLElement
  tabs: HTMLElement
  current: any = null
  mode: 'web' | 'text' = 'web'
  frame: HTMLIFrameElement | null = null
  history: any[] = []

  constructor() {
    this.head = h('div', { class: 'docs-head' })
    this.tabs = h('div', { class: 'docs-tabs' })
    this.body = h('div', { class: 'docs-body' })
    this.el = h('div', { class: 'docs' }, this.head, this.tabs, this.body)
    this.empty()
    addEventListener('message', e => {
      if (e.data?.wbDocs && this.frame && e.source === this.frame.contentWindow && this.current) this.current.shownUrl = e.data.url
    })
  }

  empty() {
    this.head.replaceChildren()
    this.tabs.replaceChildren()
    this.body.replaceChildren(h('div', { class: 'docs-empty' },
      h('div', { style: { fontSize: '30px' } }, '📖'),
      ...t('Coloque o cursor sobre uma função, classe ou método e aperte {key}.', { key: '\u0000' }).split('\u0000').flatMap((s, i) => i ? [h('kbd', null, 'F1'), s] : [s]), h('br'),
      t('Funciona com numpy, scikit-learn, pytorch, pandas, scipy, matplotlib, biblioteca padrão do Python, Julia (Base, stdlib, Flux, DataFrames, Plots…).'),
      h('br'), h('br'), h('span', { style: { fontSize: '12px' } }, t('As páginas ficam em cache e abrem offline depois da primeira vez.'))))
  }

  async lookup(req: { language: string, code: string, line: number, col: number, path: string | null, kernel?: Kernel | null, cellCode?: string, cellPos?: any }) {
    events.emit('show-docs')
    this.head.replaceChildren(h('div', { class: 'row' }, h('span', { class: 'spinner' }), h('span', { style: { color: 'var(--muted)' } }, t('Procurando…'))))
    const kernelP = this.fromKernel(req)
    const r = await api('/api/docs', { language: req.language, code: req.code, line: req.line, col: req.col, path: req.path }).catch(e => ({ error: String(e) }))
    const kdoc = await kernelP
    if (r.error && !kdoc) { this.head.replaceChildren(h('div', { style: { color: 'var(--muted)' } }, r.error)); return }
    const d = { ...r, kernelDoc: kdoc }
    this.history.push(d)
    this.show(d)
  }

  async fromKernel(req: any): Promise<string | null> {
    const k: Kernel | null | undefined = req.kernel
    if (!k || k.status !== 'idle' || !req.cellCode || !req.cellPos) return null
    const code: string = req.cellCode
    const line = code.split('\n')[req.cellPos.lineNumber - 1] || ''
    let e = req.cellPos.column - 1
    while (e < line.length && /[\w!]/.test(line[e])) e++
    const r = await k.request('inspect', code, cursorOffset(code, req.cellPos.lineNumber, e + 1), 2500)
    return r?.found ? stripAnsi(r.data?.['text/plain'] || '') : null
  }

  show(d: any) {
    this.current = d
    const url = d.url || d.search
    this.head.replaceChildren(...[
      h('div', { class: 'row' }, h('div', { class: 'name', style: { flex: 1 } }, d.name || d.expr),
        this.history.length > 1 ? ibtn('back', t('Anterior'), () => { this.history.pop(); this.show(this.history[this.history.length - 1]) }) : null,
        url ? ibtn('external', t('Abrir no navegador'), () => window.open(d.shownUrl || url, '_blank')) : null),
      d.signature ? h('div', { class: 'sig' }, d.signature) : null,
      d.lib ? h('div', { style: { fontSize: '11px', color: 'var(--muted)' } }, d.lib + (d.url ? '' : d.search ? ' · ' + t('página exata não encontrada, mostrando busca') : '')) : null].filter(Boolean) as HTMLElement[])
    const hasText = !!(d.doc || d.kernelDoc)
    if (!url) this.mode = 'text'
    else if (this.mode === 'text' && !hasText) this.mode = 'web'
    const tab = (m: 'web' | 'text', label: string, enabled: boolean) => h('div', {
      class: 'ptab' + (this.mode === m ? ' on' : ''), style: enabled ? null : { opacity: .4, pointerEvents: 'none' },
      onclick: () => { this.mode = m; this.show(d) },
    }, label)
    this.tabs.replaceChildren(tab('web', t('Documentação oficial'), !!url), tab('text', 'Docstring', hasText))
    if (this.mode === 'web' && url) {
      this.frame = h('iframe', { src: '/docproxy?url=' + encodeURIComponent(url), referrerpolicy: 'no-referrer' }) as HTMLIFrameElement
      this.body.replaceChildren(this.frame)
    } else {
      const box = h('div', { class: 'docs-text' })
      if (d.language === 'julia' && d.doc) box.innerHTML = renderMarkdown(d.doc, false)
      else if (d.kernelDoc) box.innerHTML = `<pre>${escapeHtml(d.kernelDoc)}</pre>`
      else if (d.doc) box.innerHTML = rstToHtml(d.doc)
      else box.textContent = t('Sem docstring.')
      this.body.replaceChildren(box)
    }
  }
}

/** docstrings numpydoc/rst → HTML legível (seções, blocos de código, `code`) */
function rstToHtml(s: string) {
  const lines = escapeHtml(s).split('\n')
  const out: string[] = []
  let inCode = false
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i], next = lines[i + 1] || ''
    if (/^-{3,}$/.test(next.trim()) && l.trim()) { if (inCode) { out.push('</pre>'); inCode = false } out.push(`<h4 style="margin:14px 0 4px;color:var(--accent-hi)">${l.trim()}</h4>`); i++; continue }
    if (/^\s*&gt;&gt;&gt;/.test(l) || (inCode && /^\s*(\.\.\.|\S)/.test(l) && l.trim())) {
      if (!inCode) { out.push('<pre>'); inCode = true }
      out.push(l); continue
    }
    if (inCode && !l.trim()) { out.push('</pre>'); inCode = false; continue }
    out.push(l.replace(/``([^`]+)``/g, '<code>$1</code>').replace(/`([^`]+)`/g, '<code>$1</code>') + '<br>')
  }
  if (inCode) out.push('</pre>')
  return out.join('\n')
}

export const docsView = new DocsView()
void toast
