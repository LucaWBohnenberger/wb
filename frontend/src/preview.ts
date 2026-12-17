// Pré-visualização de Markdown (com matemática KaTeX) e LaTeX (PDF compilado) ao lado do editor.
// Um seletor "Editar | Dividir | Visualizar" fica no canto superior direito de arquivos .md/.tex; Ctrl+Shift+V alterna.
import { monaco } from './monaco'
import { renderMarkdown } from './markdown'
import { h, icon, api, qs, events, debounce, dirname, extname, toast } from './ui'
import { t } from './i18n'

export type Mode = 'edit' | 'split' | 'preview'
const KINDS: Record<string, 'md' | 'tex'> = { md: 'md', markdown: 'md', mdx: 'md', tex: 'tex' }
export const previewKind = (path?: string) => (path ? KINDS[extname(path)] : undefined)

function loadModes(): Record<string, Mode> { try { return JSON.parse(localStorage.getItem('wb.previewMode') || '{}') } catch { return {} } }
const modes = loadModes()
const saveModes = () => { try { localStorage.setItem('wb.previewMode', JSON.stringify(modes)) } catch { } }

export class Preview {
  el = h('div', { class: 'md-preview' })
  path: string | null = null
  private sub: monaco.IDisposable | null = null
  private syncing = false
  private texPdf = ''

  constructor(private body: HTMLElement, private editor: monaco.editor.IStandaloneCodeEditor) {
    body.append(this.el)
    editor.onDidScrollChange(() => this.syncFromEditor())
    this.el.addEventListener('scroll', () => this.syncFromPreview())
    events.on('saved', (p: string) => { if (p === this.path && previewKind(p) === 'tex' && this.mode() !== 'edit') this.compileTex() })
    editor.addAction({ id: 'wb.preview', label: t('Alternar pré-visualização (Markdown/LaTeX)'), keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyV],
      precondition: undefined, run: () => this.cycle() })
    this.el.addEventListener('click', e => this.onLink(e))
  }

  mode(path = this.path): Mode {
    if (!path || !previewKind(path)) return 'edit'
    return modes[path] || 'edit'
  }
  setMode(m: Mode) {
    if (!this.path) return
    modes[this.path] = m
    saveModes()
    this.apply()
    events.emit('preview-mode', this.path)
  }
  cycle() { if (this.path && previewKind(this.path)) this.setMode(this.mode() === 'preview' ? 'edit' : 'preview') }

  /** Seletor segmentado para a barra superior do arquivo. */
  toggle(path: string): HTMLElement | null {
    if (!previewKind(path)) return null
    const cur = this.mode(path)
    const b = (m: Mode, ic: string, label: string, tip: string) =>
      h('button', { class: cur === m ? 'on' : '', title: tip, onclick: () => this.setMode(m) }, icon(ic, 'icon xs'), h('span', null, label))
    return h('div', { class: 'seg-toggle' },
      b('edit', 'code', t('Editar'), t('Somente o editor')),
      b('split', 'split', t('Dividir'), t('Editor e pré-visualização lado a lado')),
      b('preview', 'eye', t('Visualizar'), t('Somente a pré-visualização (Ctrl+Shift+V)')))
  }

  /** Chamado ao ativar uma aba de arquivo (ou null para outras abas). */
  show(path: string | null) {
    this.path = path
    this.sub?.dispose(); this.sub = null
    this.texPdf = ''
    const model = this.editor.getModel()
    if (path && previewKind(path) && model) {
      const rerender = debounce(() => this.render(), 120)
      this.sub = model.onDidChangeContent(() => { if (previewKind(path) === 'md') rerender() })
    }
    this.apply()
  }

  private apply() {
    const m = this.mode()
    this.body.dataset.mode = m
    if (m !== 'edit') this.render()
    requestAnimationFrame(() => this.editor.layout())
    if (m === 'preview') this.el.focus?.()
  }

  render() {
    const k = previewKind(this.path || undefined)
    if (k === 'md') this.renderMd()
    else if (k === 'tex') this.compileTex()
  }

  private renderMd() {
    const model = this.editor.getModel()
    if (!model || !this.path) return
    const top = this.el.scrollTop
    const base = dirname(this.path)
    const html = renderMarkdown(model.getValue(), false)
    const doc = h('div', { class: 'md-doc', html })
    // imagens e links relativos ao arquivo
    doc.querySelectorAll<HTMLImageElement>('img[src]').forEach(img => {
      const src = img.getAttribute('src')!
      if (!/^(https?:|data:)/.test(src)) img.src = '/api/raw?' + qs({ path: src.startsWith('/') ? src : `${base}/${src}` })
    })
    doc.querySelectorAll<HTMLElement>('pre > code').forEach(code => {
      const lang = (code.className.match(/language-([\w+-]+)/) || [])[1]
      const map: Record<string, string> = { py: 'python', python: 'python', jl: 'julia', julia: 'julia', js: 'javascript', ts: 'typescript', sh: 'shell', bash: 'shell', json: 'json', yaml: 'yaml', md: 'markdown' }
      if (lang && map[lang]) monaco.editor.colorize(code.textContent || '', map[lang], {}).then(c => { code.innerHTML = c })
    })
    this.el.replaceChildren(doc)
    this.el.scrollTop = top
  }

  private async compileTex() {
    if (!this.path) return
    const path = this.path
    const model = this.editor.getModel()
    if (model && !this.texPdf) this.el.replaceChildren(h('div', { class: 'md-empty' }, icon('loading', 'icon sm spin'), t('Compilando LaTeX…')))
    // compila a versão salva; avisa se há edições não salvas
    const r = await api('/api/latex', { path }).catch(e => ({ error: String(e) }))
    if (this.path !== path) return
    if (model) monaco.editor.setModelMarkers(model, 'latex', (r.errors || []).filter((e: any) => e.line).map((e: any) => ({
      severity: monaco.MarkerSeverity.Error, message: e.message, source: 'LaTeX',
      startLineNumber: e.line, startColumn: 1, endLineNumber: e.line, endColumn: 1000,
    })))
    if (r.error) { this.el.replaceChildren(h('div', { class: 'md-empty err' }, r.error)); return }
    const errs = r.errors?.length ? h('div', { class: 'tex-errs' }, ...r.errors.slice(0, 6).map((e: any) =>
      h('div', { onclick: () => e.line && this.reveal(e.line) }, e.line ? `${t('linha')} ${e.line}: ` : '', e.message))) : null
    if (!r.pdf) { this.el.replaceChildren(errs || h('div', { class: 'md-empty err' }, t('A compilação não gerou PDF.'))); return }
    this.texPdf = r.pdf
    this.el.replaceChildren(...[errs, h('iframe', { class: 'tex-pdf', src: '/api/raw?' + qs({ path: r.pdf, t: r.mtime }) + '#view=FitH' })].filter(Boolean) as HTMLElement[])
    if (r.errors?.length) toast(t('LaTeX compilou com {n} erro(s)', { n: r.errors.length }), 'warn', 3000)
  }

  private reveal(line: number) {
    this.editor.revealLineInCenter(line)
    this.editor.setPosition({ lineNumber: line, column: 1 })
    this.editor.focus()
  }

  private onLink(e: MouseEvent) {
    const a = (e.target as HTMLElement).closest('a')
    if (!a || !this.path) return
    const href = a.getAttribute('href') || ''
    if (/^https?:/.test(href)) { a.target = '_blank'; return }
    e.preventDefault()
    if (href.startsWith('#')) {
      const id = decodeURIComponent(href.slice(1))
      this.el.querySelector(`[id="${CSS.escape(id)}"]`)?.scrollIntoView({ behavior: 'smooth' })
      return
    }
    const target = href.startsWith('/') ? href : `${dirname(this.path)}/${href}`
    events.emit('open-path', target.split('#')[0])
  }

  // rolagem sincronizada (proporcional) no modo dividido
  private syncFromEditor() {
    if (this.syncing || this.body.dataset.mode !== 'split' || previewKind(this.path || undefined) !== 'md') return
    const max = this.editor.getScrollHeight() - this.editor.getLayoutInfo().height
    const r = max > 0 ? this.editor.getScrollTop() / max : 0
    this.syncing = true
    this.el.scrollTop = r * (this.el.scrollHeight - this.el.clientHeight)
    requestAnimationFrame(() => { this.syncing = false })
  }
  private syncFromPreview() {
    if (this.syncing || this.body.dataset.mode !== 'split' || previewKind(this.path || undefined) !== 'md') return
    const max = this.el.scrollHeight - this.el.clientHeight
    const r = max > 0 ? this.el.scrollTop / max : 0
    this.syncing = true
    this.editor.setScrollTop(r * (this.editor.getScrollHeight() - this.editor.getLayoutInfo().height))
    requestAnimationFrame(() => { this.syncing = false })
  }
}
