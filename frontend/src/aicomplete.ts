// Autocompletar com IA (texto cinza, Tab aceita) usando a assinatura do Claude via CLI — modelo barato (Haiku) por padrão.
// O botão "IA" da barra de título só liga/desliga. Ligado, a sugestão aparece sozinha quando você pausa a digitação,
// mas passa antes por heurísticas baratas (no navegador, sem gastar nada) que evitam pedidos com pouca chance de serem
// aceitos — as mesmas ideias usadas por Copilot, Continue e Tabby:
//   · espera uma pausa na digitação (e espera mais se você vem ignorando sugestões);
//   · só no fim da linha, com pelo menos alguns caracteres escritos (ou logo depois de abrir um bloco);
//   · nunca dentro de comentários/strings, logo depois de apagar texto ou de colar;
//   · reaproveita a última sugestão enquanto você digita o que ela previa, e guarda um cache por posição;
//   · teto de pedidos por minuto, para nunca disparar sem controle.
// Alt+\ pede uma sugestão na hora, ignorando as heurísticas.
import { monaco } from './monaco'
import { h, icon, api, toast, events, menu, basename, upath } from './ui'
import { t } from './i18n'
import { app } from './state'
import { cellRegistry } from './completion'

export type AiMode = 'off' | 'auto'
const LANGS = ['python', 'julia', 'markdown', 'javascript', 'typescript', 'shell', 'json', 'yaml', 'toml', 'r', 'cpp', 'c', 'rust', 'html', 'css', 'sql', 'latex']
const MODELS: [string, string][] = [['haiku', 'Haiku'], ['sonnet', 'Sonnet']]

// ── parâmetros das heurísticas ──
const H = {
  debounce: 700,         // ms de pausa antes de pedir
  maxDebounce: 2500,     // teto da pausa quando você vem ignorando sugestões
  minChars: 3,           // caracteres (sem espaços) já escritos na linha
  minCharsProse: 12,     // em Markdown/texto, só depois de uma frase começada
  maxPerMinute: 12,      // teto de pedidos automáticos por minuto
  cacheSize: 60,
}

export const ai = {
  get mode(): AiMode { const m = app.settings?.aiComplete; return !m || m === 'off' ? 'off' : 'auto' },
  get model(): string { return app.settings?.aiCompleteModel || 'haiku' },
  usage: { requests: 0, input_tokens: 0, output_tokens: 0, cost: 0 },
  saved: 0,        // pedidos evitados pelas heurísticas (nesta janela)
  cached: 0,       // sugestões servidas do cache / reaproveitadas
  accepted: 0,
  shown: 0,
  busy: false,
}

async function setSetting(k: string, v: any) {
  app.settings = await api('/api/settings', { [k]: v })
  events.emit('ai-mode')
}
export async function setAiMode(m: AiMode) {
  await setSetting('aiComplete', m)
  toast(m === 'off' ? t('Autocompletar com IA desativado') : t('Autocompletar com IA ativado ({model})', { model: ai.model }), 'info', 2500)
}

// ── estado das heurísticas ──
let manualUntil = 0
let lastReq = 0
let ignoredStreak = 0                       // sugestões mostradas e não aceitas seguidas
const reqTimes: number[] = []               // horários dos últimos pedidos (teto por minuto)
const lastEdit = new Map<string, { del: boolean, paste: boolean, at: number }>()
const cache = new Map<string, string>()      // contexto → sugestão (LRU simples)
let last: { uri: string, prefix: string, text: string } | null = null   // última sugestão, para reaproveitar ao digitar

const BLOCK_OPEN: Record<string, RegExp> = {
  python: /(:|[([{,=\\])\s*(#.*)?$/,
  julia: /(^\s*(function|for|while|if|elseif|else|let|begin|struct|mutable struct|module|macro|try|catch|quote)\b.*|\bdo(\s+[\w,() ]*)?|[([{,=])\s*(#.*)?$/,
}
const COMMENT: Record<string, RegExp> = {
  python: /^\s*#/, julia: /^\s*#/, shell: /^\s*#/, r: /^\s*#/, toml: /^\s*#/, yaml: /^\s*#/, sql: /^\s*--/, latex: /^\s*%/,
  javascript: /^\s*\/[/*]/, typescript: /^\s*\/[/*]/, c: /^\s*\/[/*]/, cpp: /^\s*\/[/*]/, rust: /^\s*\/[/*]/, css: /^\s*\/\*/,
}
const PROSE = new Set(['markdown', 'latex'])

/** `#` fora de string na linha antes do cursor = comentário no fim da linha */
function inTrailingComment(before: string, lang: string) {
  if (lang !== 'python' && lang !== 'julia' && lang !== 'shell' && lang !== 'r') return false
  let q = ''
  for (let i = 0; i < before.length; i++) {
    const c = before[i]
    if (q) { if (c === '\\') i++; else if (c === q) q = '' }
    else if (c === '"' || (c === "'" && lang !== 'julia')) q = c
    else if (c === '#') return true
  }
  return false
}
/** cursor dentro de uma string aberta nesta linha */
function inString(before: string, lang: string) {
  if (PROSE.has(lang)) return false
  let q = ''
  for (let i = 0; i < before.length; i++) {
    const c = before[i]
    if (q) { if (c === '\\') i++; else if (c === q) q = '' }
    else if (c === '"' || c === '`' || (c === "'" && lang !== 'julia' && lang !== 'rust')) q = c
  }
  return !!q
}

/** Decide, sem custo, se vale a pena pedir uma sugestão aqui. Devolve o motivo para *não* pedir, ou '' para seguir. */
function skipReason(model: monaco.editor.ITextModel, pos: monaco.Position): string {
  const lang = model.getLanguageId()
  const line = model.getLineContent(pos.lineNumber)
  const before = line.slice(0, pos.column - 1), after = line.slice(pos.column - 1)
  // 1. só no fim da linha (depois do cursor, no máximo fechamentos/espaços)
  if (after.trim() && !/^[)\]}"'`\s,:;]*$/.test(after)) return 'meio da linha'
  // 2. logo depois de apagar ou colar texto, quase nunca se quer sugestão
  const e = lastEdit.get(model.uri.toString())
  if (e && Date.now() - e.at < 3000) { if (e.del) return 'apagou texto'; if (e.paste) return 'colou texto' }
  // 3. comentários e strings: a IA completaria texto livre (caro e raramente útil)
  if (COMMENT[lang]?.test(before) || inTrailingComment(before, lang)) return 'comentário'
  if (inString(before, lang)) return 'string'
  // 4. pelo menos alguns caracteres escritos na linha…
  const typed = before.trim().length
  const need = PROSE.has(lang) ? H.minCharsProse : H.minChars + (ignoredStreak >= 6 ? 3 : 0)
  if (typed === 0) {
    // …exceto numa linha nova logo depois de abrir um bloco (def/function/for/if…:), onde a sugestão costuma acertar
    let p = pos.lineNumber - 1
    while (p >= 1 && !model.getLineContent(p).trim()) p--
    const prev = p >= 1 ? model.getLineContent(p) : ''
    if (pos.lineNumber - p > 1 || !BLOCK_OPEN[lang]?.test(prev)) return 'linha vazia'
  } else if (typed < need) return 'poucos caracteres'
  // 5. meio de um número ou de um identificador muito curto após um operador (ex.: "x = 1"), pouco previsível
  if (/\d$/.test(before) && !/[A-Za-z_]\d+$/.test(before)) return 'número'
  // 6. teto de pedidos por minuto
  const now = Date.now()
  while (reqTimes.length && now - reqTimes[0] > 60000) reqTimes.shift()
  if (reqTimes.length >= H.maxPerMinute) return 'limite por minuto'
  return ''
}

const cacheKey = (model: monaco.editor.ITextModel, prefix: string, suffix: string) =>
  model.uri.toString() + '\u0000' + prefix.slice(-400) + '\u0001' + suffix.slice(0, 80)
function remember(k: string, v: string) {
  cache.delete(k); cache.set(k, v)
  if (cache.size > H.cacheSize) cache.delete(cache.keys().next().value!)
}

/** Ajusta o texto vindo do modelo à posição do cursor. */
function fit(model: monaco.editor.ITextModel, pos: monaco.Position, text: string) {
  const before = model.getLineContent(pos.lineNumber).slice(0, pos.column - 1)
  if (/^\s+$/.test(before) && text.startsWith(before)) text = text.slice(before.length)
  else if (!before.trim()) text = text.replace(/^[ \t]+/, '')
  return text
}
const item = (pos: monaco.Position, text: string) => ({
  items: [{ insertText: text, range: new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column) }],
})
const EMPTY = { items: [] as monaco.languages.InlineCompletion[] }

/** Contexto extra de notebooks: linhas relevantes das células anteriores (imports, definições, atribuições). */
function notebookContext(model: monaco.editor.ITextModel) {
  const ctx = cellRegistry.get(model.uri.toString())
  if (!ctx) return ''
  const lines = ctx.before().split('\n').filter(l => l.trim() && !/^\s*#/.test(l))
  const key = lines.filter(l => /^(import|from|using|def |function |struct |class |const |[A-Za-z_]\w*(\[.*\])?\s*=)/.test(l))
  return key.slice(-25).join('\n')
}

const shownItems = new WeakSet<object>()
let bumpT = 0
function bump(k: 'saved' | 'cached') { ai[k]++; clearTimeout(bumpT); bumpT = window.setTimeout(() => events.emit('ai-mode'), 300) }
export let lastSkip = ''

const provider: monaco.languages.InlineCompletionsProvider = {
  async provideInlineCompletions(model, pos, ctx, token) {
    if (ai.mode === 'off') return EMPTY
    const explicit = ctx.triggerKind === monaco.languages.InlineCompletionTriggerKind.Explicit || Date.now() < manualUntil
    const full = model.getValue(), off = model.getOffsetAt(pos)
    const prefix = full.slice(Math.max(0, off - 6000), off), suffix = full.slice(off, off + 1500)
    const uri = model.uri.toString()

    // A. você está digitando exatamente o que a sugestão anterior previa → reaproveita o resto, sem novo pedido
    const head = full.slice(0, off)
    if (last && last.uri === uri && head.length > last.prefix.length && head.startsWith(last.prefix)) {
      const typed = head.slice(last.prefix.length)
      if (last.text.startsWith(typed) && last.text.length > typed.length) { bump('cached'); return item(pos, last.text.slice(typed.length)) }
    }
    // B. cache por posição (ex.: apagou e voltou a digitar o mesmo)
    const key = cacheKey(model, prefix, suffix)
    const hit = cache.get(key)
    if (hit !== undefined) { bump('cached'); if (!hit) return EMPTY; last = { uri, prefix: head, text: hit }; return item(pos, hit) }

    if (!explicit) {
      const why = skipReason(model, pos)
      if (why) { lastSkip = why; bump('saved'); return EMPTY }
      // C. pausa na digitação; mais longa quando você vem ignorando as sugestões
      await new Promise(r => setTimeout(r, Math.min(H.maxDebounce, H.debounce * (1 + 0.35 * ignoredStreak))))
      if (token.isCancellationRequested) { bump('saved'); return EMPTY }
    }
    const id = ++lastReq
    reqTimes.push(Date.now())
    ai.busy = true; events.emit('ai-mode')
    const r = await api('/api/ai/complete', {
      prefix, suffix, context: notebookContext(model),
      language: model.getLanguageId(), filename: basename(upath(model.uri)), model: ai.model,
    }).catch(() => null)
    if (id === lastReq) { ai.busy = false; events.emit('ai-mode') }
    if (!r || id !== lastReq) return EMPTY
    if (r.usage) { ai.usage = r.usage; events.emit('ai-mode') }
    if (r.error) {
      if (r.login) toast(t('Entre na sua conta Claude para usar o autocompletar com IA.'), 'warn', 6000, [[t('Entrar'), () => events.emit('claude-login')]])
      return EMPTY
    }
    const text = (r.text || '').trim() ? fit(model, pos, r.text) : ''
    remember(key, text)   // guarda mesmo vazia: não repete o pedido na mesma posição
    if (!text || token.isCancellationRequested) return EMPTY
    last = { uri, prefix: head, text }
    return item(pos, text)
  },
  handleItemDidShow(_c, it) {
    if (shownItems.has(it)) return
    shownItems.add(it); ai.shown++
  },
  handleEndOfLifetime(_c, it, reason) {
    if (!shownItems.has(it)) return
    const K = monaco.languages.InlineCompletionEndOfLifeReasonKind
    if (reason.kind === K.Accepted) { ignoredStreak = 0; ai.accepted++; last = null }
    else if (reason.kind === K.Rejected) ignoredStreak += 2          // Esc
    else if (!reason.supersededBy || reason.userTypingDisagreed) ignoredStreak++
    events.emit('ai-mode')
  },
  disposeInlineCompletions() { },
}

export function initAiComplete() {
  for (const l of LANGS) monaco.languages.registerInlineCompletionsProvider(l, provider)
  const opts = () => ({ inlineSuggest: { enabled: ai.mode !== 'off', mode: 'subword' } } as any)
  const apply = () => { for (const e of monaco.editor.getEditors()) e.updateOptions(opts()) }
  apply()
  monaco.editor.onDidCreateEditor(e => setTimeout(() => e.updateOptions(opts()), 0))
  events.on('ai-mode', apply)
  // lembra se a última edição de cada arquivo foi apagar ou colar (heurística 2)
  monaco.editor.onDidCreateModel(m => {
    m.onDidChangeContent(ev => {
      const del = ev.changes.every(c => !c.text && c.rangeLength > 0)
      // colar = muito texto de uma vez (o "end" que o editor fecha sozinho não conta)
      const paste = ev.changes.some(c => c.text.replace(/\s/g, '').length > 24)
      lastEdit.set(m.uri.toString(), { del, paste, at: Date.now() })
    })
    m.onWillDispose(() => lastEdit.delete(m.uri.toString()))
  })
  // Alt+\ pede uma sugestão agora, ignorando as heurísticas
  addEventListener('keydown', e => {
    if (e.altKey && !e.ctrlKey && (e.key === '\\' || e.code === 'Backslash')) {
      const ed = monaco.editor.getEditors().find(x => x.hasTextFocus())
      if (!ed) return
      e.preventDefault(); e.stopPropagation()
      if (ai.mode === 'off') { toast(t('Autocompletar com IA está desativado — clique no botão IA na barra de título.'), 'info', 3000); return }
      manualUntil = Date.now() + 1500
      ed.trigger('ai', 'editor.action.inlineSuggest.trigger', {})
    }
  }, true)
  api('/api/ai/usage').then(u => { ai.usage = u; events.emit('ai-mode') }).catch(() => { })
}

const usageLine = () => t('{n} pedidos, ~{tok} tokens · {a} de {s} aceitas · {saved} evitados pelas heurísticas, {c} do cache', {
  n: ai.usage.requests, tok: (ai.usage.input_tokens + ai.usage.output_tokens).toLocaleString(),
  a: ai.accepted, s: ai.shown, saved: ai.saved, c: ai.cached,
})

/** Botão "IA" da barra de título: liga/desliga e escolhe o modelo. */
export function aiButton(): HTMLElement {
  const b = h('button', { class: 'tb-ai' })
  const render = () => {
    const m = ai.mode
    b.className = 'tb-ai ' + m + (ai.busy ? ' busy' : '')
    b.replaceChildren(icon('sparkle', 'icon xs'), h('span', null, m === 'off' ? t('IA desativada') : t('IA ativada')))
    b.title = t('Autocompletar com IA ({model}) — {usage}. Clique para mudar.', { model: MODELS.find(x => x[0] === ai.model)?.[1] || ai.model, usage: usageLine() })
  }
  b.addEventListener('click', () => {
    const r = b.getBoundingClientRect()
    const mark = (on: boolean) => (on ? '● ' : '○ ')
    menu(r.left, r.bottom + 4, [
      { label: mark(ai.mode === 'off') + t('Desativado'), action: () => setAiMode('off') },
      { label: mark(ai.mode === 'auto') + t('Ativado (sugere ao pausar a digitação; Alt+\\ pede na hora)'), action: () => setAiMode('auto') },
      { label: '', sep: true },
      ...MODELS.map(([id, name]) => ({ label: mark(ai.model === id) + t('Modelo: {name}', { name }) + (id === 'haiku' ? ' — ' + t('mais barato') : ''), action: () => setSetting('aiCompleteModel', id) })),
      { label: '', sep: true },
      { label: t('Nesta sessão: {usage}', { usage: usageLine() }), disabled: true },
    ])
  })
  events.on('ai-mode', render)
  render()
  return b
}
