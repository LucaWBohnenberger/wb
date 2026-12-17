// Limites de uso do plano (janela de 5 horas e semanal), como no app Claude Desktop.
// Os números vêm do próprio Claude Code CLI: cada resposta traz a utilização atual. Sem dados recentes, o backend faz um
// pedido mínimo ao Haiku para buscá-los (no máximo a cada 15 min, só com a janela visível).
import { h, api } from './ui'
import { t } from './i18n'

type Win = { pct: number, resets_at?: number, status?: string }
type Limits = { at?: number, now: number, five_hour?: Win, seven_day?: Win, seven_day_opus?: Win, seven_day_sonnet?: Win, error?: string | null, plan?: { type?: string, tier?: string } | null }

let data: Limits | null = null
const subs = new Set<() => void>()
const emit = () => subs.forEach(f => f())

export const limits = {
  get data() { return data },
  on(f: () => void) { subs.add(f); return () => subs.delete(f) },
  async load() { try { data = await api('/api/limits'); emit() } catch { } },
  async refresh() { try { data = await api('/api/limits/refresh', {}); emit() } catch { } },
}

const STALE = 15 * 60
function maybeRefresh() {
  if (document.hidden) return
  if (!data?.at || data.now - data.at > STALE) limits.refresh()
}

export function planName(p?: { type?: string, tier?: string } | null) {
  if (!p?.type) return ''
  const base = p.type.charAt(0).toUpperCase() + p.type.slice(1)
  const m = /_(\d+x)$/.exec(p.tier || '')
  return m ? `${base} ${m[1]}` : base
}
const color = (pct: number) => pct >= 90 ? 'var(--err, #f07178)' : pct >= 75 ? 'var(--warn, #f2c773)' : '#5b9cff'

function resetText(ts?: number) {
  if (!ts) return ''
  const d = new Date(ts * 1000), now = new Date()
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  const sameDay = d.toDateString() === now.toDateString()
  const day = sameDay ? '' : d.toLocaleDateString([], { weekday: 'short' }).replace('.', '') + ' '
  return t('Redefine {when}', { when: (sameDay ? t('às') + ' ' : day) + hm })
}
function ago(sec: number) {
  if (sec < 60) return t('agora')
  if (sec < 3600) return t('há {n} min', { n: Math.round(sec / 60) })
  return t('há {n} h', { n: Math.round(sec / 3600) })
}

/** Item da barra de status: anel com a maior utilização + popover com as duas janelas. */
export function limitsItem(): HTMLElement {
  const ring = h('span', { class: 'lim-ring' })
  const txt = h('span', { class: 'lim-txt' })
  const el = h('div', { class: 'item click lim-item' }, ring, txt)
  let pop: HTMLElement | null = null

  const render = () => {
    const a = data?.five_hour?.pct, b = data?.seven_day?.pct
    if (a == null && b == null) {
      ring.style.background = ''; txt.textContent = '—'
      el.title = data?.error ? t('Limites do plano indisponíveis: {e}', { e: data.error }) : t('Limites de uso do plano (clique para ver)')
    } else {
      const top = Math.max(a ?? 0, b ?? 0)
      ring.style.background = `conic-gradient(${color(top)} ${top * 3.6}deg, #ffffff40 0)`
      txt.textContent = `${top}%`
      el.title = t('Limites do plano — 5 horas: {a}% · semanal: {b}% (clique para detalhes)', { a: a ?? '—', b: b ?? '—' })
    }
    if (pop) fill()
  }
  const row = (label: string, w?: Win) => w ? h('div', { class: 'lim-row' },
    h('div', { class: 'lim-line' }, h('span', { class: 'lim-label' }, label), h('span', { class: 'lim-reset' }, resetText(w.resets_at)), h('span', { class: 'lim-pct' }, w.pct + '%')),
    h('div', { class: 'lim-bar' }, h('div', { style: { width: Math.min(100, w.pct) + '%', background: color(w.pct) } }))) : null
  const fill = () => {
    if (!pop) return
    const plan = planName(data?.plan)
    const refresh = h('button', { class: 'lim-refresh', onclick: async () => { refresh.textContent = t('Atualizando…'); refresh.setAttribute('disabled', ''); await limits.refresh() } }, t('Atualizar'))
    pop.replaceChildren(...[
      h('div', { class: 'lim-head' }, t('Limites de uso do plano') + (plan ? ' · ' + plan : '')),
      row(t('Limite de 5 horas'), data?.five_hour),
      row(t('Semanal · todos os modelos'), data?.seven_day),
      row(t('Semanal · Opus'), data?.seven_day_opus),
      row(t('Semanal · Sonnet'), data?.seven_day_sonnet),
      !data?.five_hour && !data?.seven_day ? h('div', { class: 'lim-empty' }, data?.error ? t('Não foi possível ler os limites: {e}', { e: data.error }) : t('Ainda sem dados — clique em Atualizar.')) : null,
      h('div', { class: 'lim-foot' }, h('span', null, data?.at ? t('Atualizado {ago}', { ago: ago(data.now - data.at) }) : ''), refresh),
      h('div', { class: 'lim-note' }, t('Os números chegam junto com as respostas do Claude (chat, autocompletar, commits). "Atualizar" faz um pedido mínimo ao Haiku.')),
    ].filter(Boolean) as HTMLElement[])
  }
  const close = () => { pop?.remove(); pop = null; removeEventListener('mousedown', outside, true) }
  const outside = (e: MouseEvent) => { if (pop && !pop.contains(e.target as Node) && !el.contains(e.target as Node)) close() }
  el.addEventListener('click', () => {
    if (pop) return close()
    pop = h('div', { class: 'lim-pop' })
    document.body.append(pop)
    fill()
    const r = el.getBoundingClientRect(), pr = pop.getBoundingClientRect()
    pop.style.left = Math.max(8, Math.min(r.right - pr.width, innerWidth - pr.width - 8)) + 'px'
    pop.style.top = (r.top - pr.height - 6) + 'px'
    setTimeout(() => addEventListener('mousedown', outside, true))
    limits.load().then(maybeRefresh)
  })
  limits.on(render)
  render()
  limits.load().then(maybeRefresh)
  setInterval(() => limits.load().then(maybeRefresh), 60_000)       // leitura local, não gasta nada
  document.addEventListener('visibilitychange', () => { if (!document.hidden) limits.load().then(maybeRefresh) })
  return el
}
