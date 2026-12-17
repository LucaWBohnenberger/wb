// Variáveis de teste (por pasta de projeto): NOME = VALOR, do tipo "ambiente" (variável de ambiente) ou
// "Python/Julia" (expressão atribuída no namespace do kernel). Aplicadas sem mexer no código do usuário:
// o backend as coloca nos kernels ao iniciar/reiniciar, nos terminais novos e (ambiente) na hora em que mudam.
import './nbtools.css'
import { t } from './i18n'
import { h, icon, ibtn, api, events, debounce, toast } from './ui'

export type TestVar = { name: string, expr: string, kind: 'env' | 'var' }
let vars: TestVar[] = []
let loaded: Promise<void> | null = null

export function loadTestVars(): Promise<void> {
  loaded = api('/api/nbtools/state').then(r => { vars = r.testVars || []; events.emit('testvars-changed') }).catch(() => { })
  return loaded
}
loadTestVars()

/** variáveis de ambiente de teste do projeto (para execuções de script e terminais) */
export function testEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const v of vars) if (v.kind === 'env' && v.name) env[v.name] = v.expr
  return env
}
/** todas as variáveis de teste do projeto (cópia) */
export function testVars(): TestVar[] { return vars.filter(v => v.name).map(v => ({ ...v })) }
export function testVarsCount() { return vars.filter(v => v.name).length }

const save = debounce(async () => {
  try {
    const r = await api('/api/nbtools/testvars', { vars: vars.filter(v => v.name.trim()) })
    if (r.error) toast(r.error, 'err')
  } catch (e: any) { toast(t('Erro ao salvar: {msg}', { msg: e.message }), 'err') }
}, 400)

function changed() { events.emit('testvars-changed'); save() }

async function applyNow() {
  try {
    const r = await api('/api/nbtools/testvars/apply', {})
    const res = Object.entries(r.results || {}) as [string, any][]
    if (!res.length) { toast(t('Nenhum kernel em execução; as variáveis serão aplicadas quando um kernel iniciar.'), 'info'); return }
    const bad = res.filter(([, x]) => !x.ok)
    events.emit('testvars-applied')
    if (!bad.length) toast(t('Variáveis de teste aplicadas em {n} kernel(s).', { n: res.length }), 'ok')
    else toast(bad.map(([id, x]) => `${id.split('/').pop()}: ${x.error}`).join('\n'), 'warn', 9000)
  } catch (e: any) { toast(e.message, 'err') }
}

let open: HTMLElement | null = null

/** abre o painel de variáveis de teste (Ctrl+Alt+E) */
export async function openTestVars() {
  if (open) { (open.querySelector('input') as HTMLInputElement | null)?.focus(); return }
  await loaded
  const rows = h('div', { class: 'tv-rows' })
  const render = (focusLast = false) => {
    rows.replaceChildren(...vars.map((v, i) => {
      const name = h('input', { class: 'input tv-name', value: v.name, placeholder: t('NOME'), spellcheck: 'false' }) as HTMLInputElement
      const val = h('input', { class: 'input tv-val', value: v.expr, spellcheck: 'false', placeholder: v.kind === 'env' ? t('valor') : t('expressão, ex.: 10 ou "abc"') }) as HTMLInputElement
      name.addEventListener('input', () => { v.name = name.value.trim(); changed() })
      val.addEventListener('input', () => { v.expr = val.value; changed() })
      const seg = h('div', { class: 'seg-toggle' },
        h('button', { class: v.kind === 'env' ? 'on' : '', title: t('Variável de ambiente (os.environ / ENV)'), onclick: () => { v.kind = 'env'; changed(); render() } }, t('ambiente')),
        h('button', { class: v.kind === 'var' ? 'on' : '', title: t('Variável no namespace do programa (o valor é uma expressão)'), onclick: () => { v.kind = 'var'; changed(); render() } }, 'Python/Julia'))
      return h('div', { class: 'tv-row' }, seg, name, h('span', { class: 'tv-eq' }, '='), val,
        ibtn('trash', t('Remover'), () => { vars.splice(i, 1); changed(); render() }))
    }))
    if (!vars.length) rows.append(h('div', { class: 'vx-empty' }, t('Nenhuma variável de teste. Adicione uma abaixo.')))
    if (focusLast) (rows.querySelector('.tv-row:last-child .tv-name') as HTMLInputElement | null)?.focus()
  }
  const close = () => { open?.remove(); open = null; removeEventListener('keydown', key, true); save() }
  const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close() } }
  const ov = h('div', { class: 'overlay', onmousedown: (e: MouseEvent) => { if (e.target === ov) close() } },
    h('div', { class: 'modal tv-modal' },
      h('h3', { class: 'row', style: { gap: '8px' } }, icon('debug', 'icon sm'), t('Variáveis de teste')),
      h('div', { class: 'tv-note' }, t('Valem para este projeto sem alterar o código. "ambiente" define variáveis de ambiente nos kernels (na hora), em terminais novos e nas execuções de script. "Python/Julia" atribui a expressão no kernel ao clicar em "Aplicar agora" e sempre que o kernel (re)inicia — uma atribuição posterior no seu código substitui o valor.')),
      rows,
      h('div', { class: 'actions', style: { justifyContent: 'space-between' } },
        h('button', { class: 'btn ghost', onclick: () => { vars.push({ name: '', expr: '', kind: 'env' }); render(true) } }, icon('plus', 'icon xs'), t('Adicionar')),
        h('span', { class: 'row', style: { gap: '8px' } },
          h('button', { class: 'btn ghost', onclick: close }, t('Fechar')),
          h('button', { class: 'btn', onclick: () => { save(); setTimeout(applyNow, 450) } }, t('Aplicar agora'))))))
  open = ov
  addEventListener('keydown', key, true)
  document.body.append(ov)
  render()
  if (!vars.length) { vars.push({ name: '', expr: '', kind: 'env' }); render(true) }
  else (rows.querySelector('.tv-name') as HTMLInputElement | null)?.focus()
}

/** indicador para barras (notebook): ícone + quantidade; some quando não há variáveis de teste */
export function testVarsBadge(): HTMLElement {
  const n = h('span')
  const el = h('button', { class: 'tv-badge', onclick: (e: MouseEvent) => { e.stopPropagation(); openTestVars() } }, icon('debug', 'icon xs'), n)
  const upd = () => {
    if (!el.isConnected && off && seen) { off(); return }
    if (el.isConnected) seen = true
    const c = testVarsCount()
    el.style.display = c ? '' : 'none'
    n.textContent = String(c)
    el.title = t('Variáveis de teste ativas: {list}', { list: vars.filter(v => v.name).map(v => v.name).join(', ') }) + ' (Ctrl+Alt+E)'
  }
  let seen = false
  const off = events.on('testvars-changed', upd)
  upd()
  return el
}
