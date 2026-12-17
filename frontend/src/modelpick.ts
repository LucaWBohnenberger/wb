// Seletor de modelo e esforço do chat, no estilo do app Claude Desktop: os modelos atuais no topo,
// "Esforço ›" e "Mais modelos ›" (versões anteriores) em submenus. A escolha é lembrada entre sessões.
import { h } from './ui'
import { t } from './i18n'
import { limits } from './limits'

type Model = { id: string, label: string }
// modelos mais novos de cada família (os mesmos do app desktop)
export const MAIN_MODELS: Model[] = [
  { id: 'claude-opus-5-5', label: 'Opus 5.5' },
  { id: 'claude-fable-5-2', label: 'Fable 5.2' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
]
// versões anteriores que o Claude Code ainda reconhece (algumas podem não estar disponíveis no seu plano)
export const MORE_MODELS: [string, Model[]][] = [
  ['Opus', [['5', 'claude-opus-5'], ['4.8', 'claude-opus-4-8'], ['4.7', 'claude-opus-4-7'], ['4.6', 'claude-opus-4-6'], ['4.5', 'claude-opus-4-5'], ['4.1', 'claude-opus-4-1']].map(([v, id]) => ({ id, label: 'Opus ' + v }))],
  ['Fable', [['5.1', 'claude-fable-5-1'], ['5', 'claude-fable-5']].map(([v, id]) => ({ id, label: 'Fable ' + v }))],
  ['Sonnet', [['5', 'claude-sonnet-5'], ['4.6', 'claude-sonnet-4-6'], ['4.5', 'claude-sonnet-4-5']].map(([v, id]) => ({ id, label: 'Sonnet ' + v }))],
  ['Haiku', [['4.5', 'claude-haiku-4-5']].map(([v, id]) => ({ id, label: 'Haiku ' + v }))],
]
// Custo relativo no limite do plano, estimado pelo preço por token de cada modelo (Sonnet 5.5 = 1×).
// A Anthropic não publica o peso exato de cada modelo nos limites da assinatura; o preço da API é a melhor referência.
// Esforço maior também gasta mais (mais tokens de raciocínio).
export const COST: Record<string, number> = {
  'claude-opus-5-5': 2, 'claude-fable-5-2': 4, 'claude-sonnet-5-5': 1, 'claude-haiku-5-5': 0.05,
  'claude-opus-5': 2.5, 'claude-opus-4-8': 2.5, 'claude-opus-4-7': 2.5, 'claude-opus-4-6': 2.5, 'claude-opus-4-5': 2.5, 'claude-opus-4-1': 7.5,
  'claude-fable-5-1': 5, 'claude-fable-5': 5,
  'claude-sonnet-5': 1, 'claude-sonnet-4-6': 1.5, 'claude-sonnet-4-5': 1.5,
  'claude-haiku-4-5': 0.5,
}
const costText = (id: string) => { const c = COST[id]; return c == null ? '' : (c < 1 ? c.toLocaleString(undefined, { maximumFractionDigits: 2 }) : String(c)) + '×' }
const costClass = (id: string) => { const c = COST[id] ?? 1; return c <= 0.5 ? 'low' : c <= 1.5 ? 'mid' : c <= 3 ? 'high' : 'top' }
const costTip = (id: string) => COST[id] == null ? '' : t('Gasta ~{x} do limite em relação ao Sonnet 5.5 (estimado pelo preço por token)', { x: costText(id) })

const ALL = [...MAIN_MODELS, ...MORE_MODELS.flatMap(([, ms]) => ms)]
const EFFORTS = (): [string, string][] => [['low', t('Baixo')], ['medium', t('Médio')], ['high', t('Alto')], ['max', t('Máximo')]]

const load = (k: string) => { try { return localStorage.getItem(k) || '' } catch { return '' } }
const save = (k: string, v: string) => { try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k) } catch { } }

export const modelLabel = (id: string) => ALL.find(m => m.id === id)?.label || id || t('Modelo padrão')

export class ModelPicker {
  model = load('wb.chatModel')
  effort = load('wb.chatEffort')
  el: HTMLButtonElement
  private pop: HTMLElement | null = null

  constructor(private onModel: (id: string) => void, private onEffort: (e: string) => void) {
    this.el = h('button', { class: 'model-pick', title: t('Modelo e esforço de raciocínio'), onclick: (e: MouseEvent) => { e.stopPropagation(); this.pop ? this.close() : this.open() } }) as HTMLButtonElement
    this.render()
  }
  /** reenvia a escolha salva (a cada conexão do chat) */
  restore() {
    if (this.model) this.onModel(this.model)
    if (this.effort) this.onEffort(this.effort)
  }
  render() {
    const eff = EFFORTS().find(x => x[0] === this.effort)?.[1]
    this.el.replaceChildren(...[h('span', { class: 'mp-model' }, modelLabel(this.model)), eff ? h('span', { class: 'mp-eff' }, eff) : null,
      h('span', { class: 'mp-caret' }, '▾')].filter(Boolean) as HTMLElement[])
  }
  private setModel(id: string) {
    this.model = id; save('wb.chatModel', id); this.render(); this.onModel(id); this.close()
  }
  private setEffort(e: string) {
    this.effort = e; save('wb.chatEffort', e); this.render(); this.onEffort(e); this.close()
  }
  close() {
    this.pop?.remove(); this.pop = null
    removeEventListener('mousedown', this.outside, true)
    removeEventListener('keydown', this.esc, true)
  }
  private outside = (e: MouseEvent) => { if (this.pop && !this.pop.contains(e.target as Node) && !this.el.contains(e.target as Node)) this.close() }
  private esc = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.stopPropagation(); this.close(); return }
    // 1–4 escolhem os modelos principais, como no app desktop
    const n = Number(e.key)
    if (this.pop && n >= 1 && n <= MAIN_MODELS.length && !e.ctrlKey && !e.altKey) { e.preventDefault(); this.setModel(MAIN_MODELS[n - 1].id) }
  }

  private item(label: string, on: () => void, right?: string | HTMLElement | null, checked = false, model?: string) {
    const cost = model && COST[model] != null ? h('span', { class: 'mp-cost ' + costClass(model), title: costTip(model) }, costText(model)) : null
    return h('div', { class: 'mp-it' + (checked ? ' on' : ''), onclick: on, title: model ? costTip(model) : null }, h('span', null, label), cost,
      checked ? h('span', { class: 'mp-check' }, '✓') : right ? h('span', { class: 'mp-k' }, right) : h('span', { class: 'mp-k' }))
  }
  private sub(label: string, right: string, build: () => HTMLElement[]) {
    const row = h('div', { class: 'mp-it mp-sub' }, h('span', null, label), h('span', { class: 'mp-k' }, right, ' ›'))
    let panel: HTMLElement | null = null
    const show = () => {
      this.pop?.querySelectorAll('.mp-panel').forEach(p => p.remove())
      panel = h('div', { class: 'mp-pop mp-panel' }, ...build())
      document.body.append(panel)
      const r = row.getBoundingClientRect(), pr = panel.getBoundingClientRect()
      const left = r.right + 4 + pr.width > innerWidth ? r.left - pr.width - 4 : r.right + 4
      panel.style.left = Math.max(4, left) + 'px'
      panel.style.top = Math.max(4, Math.min(r.top - 5, innerHeight - pr.height - 4)) + 'px'
      this.pop!.append(panel)   // fica "dentro" do popover para o clique fora fechar tudo junto
    }
    row.addEventListener('mouseenter', show)
    row.addEventListener('click', show)
    return row
  }

  open() {
    this.close()
    const effLabel = EFFORTS().find(x => x[0] === this.effort)?.[1] || t('Padrão')
    const more = MORE_MODELS.flatMap(([, ms]) => ms)
    const isMore = more.some(m => m.id === this.model)
    const lim = limits.data
    const limLine = (lim?.five_hour || lim?.seven_day) ? h('div', { class: 'mp-limits', title: t('Limites de uso do plano — clique no anel da barra de status para detalhes') },
      h('span', null, t('Limite: 5 h {a}% · semana {b}%', { a: lim.five_hour?.pct ?? '—', b: lim.seven_day?.pct ?? '—' }))) : null
    const pop = h('div', { class: 'mp-pop' },
      ...(limLine ? [limLine, h('div', { class: 'mp-sep' })] : []),
      ...MAIN_MODELS.map((m, i) => this.item(m.label, () => this.setModel(m.id), String(i + 1), this.model === m.id, m.id)),
      this.item(t('Modelo padrão da conta'), () => this.setModel(''), null, !this.model),
      h('div', { class: 'mp-note' }, t('×: quanto cada modelo gasta do seu limite em relação ao Sonnet 5.5 (estimativa pelo preço por token).')),
      h('div', { class: 'mp-sep' }),
      this.sub(t('Esforço'), effLabel, () => [
        ...EFFORTS().map(([v, l]) => this.item(l, () => this.setEffort(v), null, this.effort === v)),
        h('div', { class: 'mp-sep' }),
        this.item(t('Padrão'), () => this.setEffort(''), null, !this.effort),
        h('div', { class: 'mp-note' }, t('Mudar o esforço reinicia a conexão (a conversa continua).')),
      ]),
      h('div', { class: 'mp-sep' }),
      this.sub(t('Mais modelos'), isMore ? modelLabel(this.model) : '', () => MORE_MODELS.flatMap(([fam, ms], i) => [
        ...(i ? [h('div', { class: 'mp-sep' })] : []),
        h('div', { class: 'mp-group' }, fam),
        ...ms.map(m => this.item(m.label, () => this.setModel(m.id), null, this.model === m.id, m.id)),
      ]).concat([h('div', { class: 'mp-note' }, t('Versões anteriores podem não estar disponíveis no seu plano.'))])),
    )
    // os submenus abrem ao passar o mouse; itens comuns fecham o submenu aberto
    pop.addEventListener('mouseover', e => {
      const it = (e.target as HTMLElement).closest('.mp-it')
      if (it && it.parentElement === pop && !it.classList.contains('mp-sub')) pop.querySelectorAll('.mp-panel').forEach(p => p.remove())
    })
    document.body.append(pop)
    const r = this.el.getBoundingClientRect(), pr = pop.getBoundingClientRect()
    pop.style.left = Math.max(4, Math.min(r.left, innerWidth - pr.width - 4)) + 'px'
    pop.style.top = (r.top - pr.height - 6 > 4 ? r.top - pr.height - 6 : r.bottom + 6) + 'px'
    this.pop = pop
    setTimeout(() => { addEventListener('mousedown', this.outside, true); addEventListener('keydown', this.esc, true) })
  }
}
