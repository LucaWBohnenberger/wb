// Ferramentas de notebook/console: kernel padrão lembrado, explorador de variáveis (painel "Variáveis") e
// visualizador de tabelas (DataFrame / ndarray / Matrix) com rolagem virtual, ordenação e filtro feitos no kernel.
import './nbtools.css'
import { t } from './i18n'
import { h, icon, ibtn, api, events, debounce, toast, basename } from './ui'
import { panel } from './panel'
import { Kernel } from './kernel'

// ── kernel padrão (lembrado por linguagem, nesta pasta e global; o backend usa ao criar kernels sem spec) ──
export function rememberKernel(language: string, spec: string) {
  if (!language || !spec) return
  api('/api/nbtools/kernel-default', { language: language.toLowerCase(), spec }).catch(() => { })
}

// ── formatação ──
export function fmtBytes(b: number) {
  const a = Math.abs(b)
  if (a < 1024) return `${b} B`
  const u = ['KB', 'MB', 'GB', 'TB']
  let v = a / 1024, i = 0
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++ }
  return `${b < 0 ? '−' : ''}${v < 10 ? v.toFixed(1) : Math.round(v)} ${u[i]}`
}
/** variação de memória: "+120 MB" / "−4.2 MB"; vazio se for menos de 1 MB */
export function fmtDelta(b: number | null | undefined) {
  if (b == null || Math.abs(b) < 1024 * 1024) return ''
  return (b > 0 ? '+' : '') + fmtBytes(b)
}

// ── kernel ativo (notebook ativo ou console do script ativo) ──
async function activeKernel(): Promise<{ kernel: Kernel, label: string } | null> {
  const { editors } = await import('./editors')
  const { consoles } = await import('./console')
  const tab: any = editors.active
  if (tab?.kind === 'notebook' && tab.kernel) return { kernel: tab.kernel, label: tab.title }
  const c = (tab?.path && consoles.map.get(tab.path)) || consoles.current
  if (c) return { kernel: c.kernel, label: 'Console · ' + basename(c.path) }
  return null
}

async function inspect(kernel: Kernel, body: any) {
  return api('/api/nbtools/inspect', { id: kernel.id, ...body })
}

type Var = { name: string, type: string, shape: string, value: string, mem: number | null, kind: 'table' | 'repr' }

// ── painel "Variáveis" ──
class VariablesView {
  el: HTMLElement
  list: HTMLElement
  head: HTMLElement
  filter: HTMLInputElement
  kernel: Kernel | null = null
  vars: Var[] = []
  registered = false
  loading = false
  pending = false

  constructor() {
    this.head = h('span', { class: 'vx-src' })
    this.filter = h('input', { class: 'input vx-filter', placeholder: t('Filtrar variáveis'), oninput: () => this.render() }) as HTMLInputElement
    this.list = h('div', { class: 'vx-list' })
    this.el = h('div', { class: 'vx' },
      h('div', { class: 'vx-bar' }, icon('variable', 'icon xs'), this.head, h('span', { class: 'grow' }), this.filter,
        ibtn('refresh', t('Atualizar'), () => this.refresh())),
      this.list)
    const auto = debounce(() => { if (this.visible()) this.refresh(true) }, 250)
    events.on('kernel-done', (k: Kernel) => { if (k === this.kernel || !this.kernel) auto() })
    events.on('kernel-status', (k: Kernel) => { if (k === this.kernel && k.status === 'idle' && this.pending) auto() })
    events.on('active-tab', () => { if (this.visible()) auto() })
    events.on('testvars-applied', () => { if (this.visible()) auto() })
    events.on('console-kernel', () => { if (this.visible() && !this.kernel) auto() })
  }
  visible() { return this.registered && panel.visible && panel.active?.id === 'vars' }
  register() {
    if (this.registered) return
    panel.add('vars', t('Variáveis'), this.el, { icon: 'variable', closable: true, onShow: () => this.refresh(), onClose: () => { this.registered = false } })
    this.registered = true
  }

  async refresh(auto = false) {
    const a = await activeKernel()
    this.kernel = a?.kernel || null
    this.head.textContent = a ? a.label : t('Nenhum notebook ou console ativo')
    if (!a) { this.vars = []; this.render(); return }
    const k = a.kernel
    if (k.status !== 'idle' && k.status !== 'busy') { this.message(t('Kernel {st}', { st: k.status })); return }
    // depois de cada execução: só quando o kernel estiver ocioso (numa fila de células, atualiza no fim)
    if (auto && k.status === 'busy') { this.pending = true; return }
    if (this.loading) { this.pending = true; return }
    this.loading = true; this.pending = false
    this.el.classList.add('loading')
    try {
      const r = await inspect(k, { op: 'vars', timeout: auto ? 20 : 60 })
      if (k !== this.kernel) return
      if (r.error) { this.message(r.busy ? t('Kernel ocupado — atualize quando terminar.') : r.error); return }
      this.vars = r.vars || []
      this.render()
    } catch (e: any) { this.message(e.message) }
    finally {
      this.loading = false
      this.el.classList.remove('loading')
      if (this.pending && this.kernel?.status === 'idle') { this.pending = false; this.refresh(true) }
    }
  }
  message(s: string) { this.list.replaceChildren(h('div', { class: 'vx-empty' }, s)) }

  render() {
    const q = this.filter.value.trim().toLowerCase()
    const vs = q ? this.vars.filter(v => v.name.toLowerCase().includes(q) || v.type.toLowerCase().includes(q)) : this.vars
    if (!vs.length) { this.message(this.vars.length ? t('Nada encontrado') : t('Nenhuma variável definida')); return }
    const k = this.kernel!
    this.list.replaceChildren(h('table', { class: 'vx-table' },
      h('thead', null, h('tr', null, h('th', null, t('Nome')), h('th', null, t('Tipo')), h('th', null, t('Forma')), h('th', null, t('Valor')), h('th', { class: 'num' }, t('Memória')))),
      h('tbody', null, vs.map(v => h('tr', {
        class: v.kind === 'table' ? 'tbl' : '', title: v.kind === 'table' ? t('Abrir no visualizador de dados') : t('Ver valor completo'),
        onclick: () => v.kind === 'table' ? openDataViewer(k, v) : openRepr(k, v),
      }, h('td', { class: 'name' }, v.kind === 'table' ? icon('list', 'icon xs') : null, v.name), h('td', { class: 'type' }, v.type), h('td', null, v.shape),
        h('td', { class: 'val' }, v.value), h('td', { class: 'num' }, v.mem != null ? fmtBytes(v.mem) : ''))))))
  }
}
let view: VariablesView | null = null

/** mostra a aba "Variáveis" do painel inferior (variáveis do notebook ativo ou do console do script ativo) */
export function openVariables() {
  view ||= new VariablesView()
  view.register()
  panel.show('vars')
}

// ── valor completo ──
async function openRepr(k: Kernel, v: Var) {
  const pre = h('pre', { class: 'vx-repr' }, t('Carregando…'))
  const ov = modal(h('div', { class: 'vx-modal-h' }, h('b', null, v.name), h('span', { class: 'type' }, v.type), h('span', { class: 'grow' }), ibtn('x', t('Fechar'), () => ov.remove())), pre)
  const r = await inspect(k, { op: 'repr', name: v.name }).catch(e => ({ error: e.message }))
  pre.textContent = r.error ? r.error : r.repr + (r.truncated ? '\n…' : '')
}

function modal(...kids: any[]) {
  const box = h('div', { class: 'modal vx-modal' }, ...kids)
  const ov = h('div', { class: 'overlay vx-overlay', onmousedown: (e: MouseEvent) => { if (e.target === ov) close() } }, box)
  const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close() } }
  const close = () => { ov.remove(); removeEventListener('keydown', key, true) }
  addEventListener('keydown', key, true)
  document.body.append(ov)
  return { el: ov, remove: close }
}

// ── visualizador de dados com rolagem virtual ──
const ROW_H = 22, BLOCK = 200

function openDataViewer(k: Kernel, v: Var) {
  let cols: string[] = [], dtypes: string[] = [], widths: number[] = [], idxW = 70
  let total = 0, nrows = 0, ncols = 0
  let sort: number | null = null, asc = true, filterText = ''
  let gen = 0                                  // muda a cada nova ordenação/filtro: descarta respostas antigas
  const blocks = new Map<number, { index: string[], rows: string[][] }>()
  const inflight = new Set<number>()
  let first = true

  const info = h('span', { class: 'vx-dim' })
  const filter = h('input', { class: 'input', placeholder: t('Filtrar linhas (texto)'), style: { width: '220px' } }) as HTMLInputElement
  const headRow = h('div', { class: 'dv-row dv-head' })
  const body = h('div', { class: 'dv-body' })
  const sizer = h('div', { class: 'dv-sizer' }, headRow, body)
  const scroller = h('div', { class: 'dv-scroll', tabindex: '0' }, sizer)
  const ov = modal(
    h('div', { class: 'vx-modal-h' }, icon('list', 'icon xs'), h('b', null, v.name), h('span', { class: 'type' }, v.type), info,
      h('span', { class: 'grow' }), icon('filter', 'icon xs'), filter, ibtn('refresh', t('Recarregar'), () => reset(true)), ibtn('x', t('Fechar'), () => ov.remove())),
    scroller)
  ov.el.querySelector('.vx-modal')!.classList.add('dv')

  const fetchBlock = async (b: number) => {
    if (blocks.has(b) || inflight.has(b)) return
    inflight.add(b)
    const my = gen
    const fresh = first
    first = false
    const r = await inspect(k, { op: 'slice', name: v.name, start: b * BLOCK, count: BLOCK, sort, asc, filter: filterText, fresh }).catch(e => ({ error: e.message }))
    inflight.delete(b)
    if (my !== gen || !ov.el.isConnected) return
    if (r.error) { body.replaceChildren(h('div', { class: 'vx-empty' }, r.error)); return }
    if (!cols.length || fresh) setup(r)
    total = r.total; nrows = r.nrows
    blocks.set(b, { index: r.index, rows: r.rows })
    updateInfo()
    render()
  }
  const setup = (r: any) => {
    cols = r.columns; dtypes = r.dtypes; ncols = r.ncols
    const ch = 7.4
    widths = cols.map((c, j) => {
      let m = Math.max(c.length, (dtypes[j] || '').length * 0.8)
      for (const row of r.rows.slice(0, 60)) m = Math.max(m, (row[j] || '').length)
      return Math.round(Math.min(320, Math.max(56, m * ch + 18)))
    })
    idxW = Math.round(Math.min(160, Math.max(48, Math.max(...r.index.slice(0, 60).map((s: string) => s.length), 3) * ch + 18)))
    renderHead()
  }
  const renderHead = () => {
    const w = idxW + widths.reduce((a, b) => a + b, 0)
    sizer.style.width = w + 'px'
    headRow.replaceChildren(h('div', { class: 'dv-c dv-idx', style: { width: idxW + 'px' } }, ''),
      ...cols.map((c, j) => h('div', {
        class: 'dv-c' + (sort === j ? ' sorted' : ''), style: { width: widths[j] + 'px' }, title: `${c} · ${dtypes[j] || ''}\n` + t('Clique para ordenar'),
        onclick: () => { if (sort !== j) { sort = j; asc = true } else if (asc) asc = false; else sort = null; reset() },
      }, h('span', { class: 'n' }, c), sort === j ? icon(asc ? 'up' : 'down', 'icon xs') : null)))
  }
  const updateInfo = () => {
    const shape = ncols ? `${nrows.toLocaleString()} × ${ncols.toLocaleString()}` : ''
    info.textContent = (filterText && total !== nrows ? t('{n} de {m} linhas', { n: total.toLocaleString(), m: nrows.toLocaleString() }) + ` · ${ncols} ${t('colunas')}` : shape)
      + (ncols > cols.length ? ' · ' + t('mostrando {n} colunas', { n: cols.length }) : '')
  }
  const render = () => {
    sizer.style.height = (ROW_H * (total + 1)) + 'px'
    const top = scroller.scrollTop, hgt = scroller.clientHeight || 600
    const a = Math.max(0, Math.floor(top / ROW_H) - 10), z = Math.min(total, Math.ceil((top + hgt) / ROW_H) + 10)
    for (let b = Math.floor(a / BLOCK); b <= Math.floor(Math.max(a, z - 1) / BLOCK); b++) if (b * BLOCK < total) fetchBlock(b)
    const frag = document.createDocumentFragment()
    for (let i = a; i < z; i++) {
      const blk = blocks.get(Math.floor(i / BLOCK)), o = i % BLOCK
      const row = blk?.rows[o]
      frag.append(h('div', { class: 'dv-row' + (i % 2 ? ' odd' : ''), style: { top: (ROW_H * (i + 1)) + 'px' } },
        h('div', { class: 'dv-c dv-idx', style: { width: idxW + 'px' } }, blk ? blk.index[o] : ''),
        ...widths.map((w, j) => h('div', { class: 'dv-c', style: { width: w + 'px' } }, row ? row[j] : (j === 0 ? '…' : '')))))
    }
    body.replaceChildren(frag)
  }
  const reset = (fresh = false) => {
    gen++; blocks.clear(); inflight.clear()
    if (fresh) { first = true }
    renderHead()
    scroller.scrollTop = 0
    fetchBlock(0)
  }
  let raf = 0
  scroller.addEventListener('scroll', () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(render) })
  filter.addEventListener('input', debounce(() => { filterText = filter.value; reset() }, 300))
  filter.addEventListener('keydown', e => e.stopPropagation())
  body.replaceChildren(h('div', { class: 'vx-empty' }, t('Carregando…')))
  fetchBlock(0)
  requestAnimationFrame(() => scroller.focus())
  if (k.status === 'busy') toast(t('O kernel está ocupado; os dados chegam quando a execução terminar.'), 'info')
}
