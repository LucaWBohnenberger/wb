// Autocomplete para células de notebook / console (kernel vivo + reservas) e índice estático do Julia.
import { t } from './i18n'
import { monaco } from './monaco'
import { api, upath } from './ui'
import { Kernel, cursorOffset } from './kernel'
import { clients } from './lsp'

const K = monaco.languages.CompletionItemKind
export type CellCtx = { kernel: () => Kernel | null, path: string, before: () => string }
export const cellRegistry = new Map<string, CellCtx>()   // uri do modelo -> contexto

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
const KT: Record<string, monaco.languages.CompletionItemKind> = {
  function: K.Function, method: K.Method, class: K.Class, module: K.Module, instance: K.Variable, statement: K.Variable,
  keyword: K.Keyword, param: K.Variable, path: K.File, property: K.Property, variable: K.Variable, magic: K.Event, text: K.Value, file: K.File,
}

// ── índice do Julia ──
let jl: any = null
let jlLoading: Promise<any> | null = null
export function juliaIndex() {
  return jl ? Promise.resolve(jl) : (jlLoading ||= api('/api/julia-index').then(j => (jl = j && j.modules ? j : { modules: {}, latex: {}, keywords: [], packages: [] })))
}
const JIDENT = /[^\W\d][\w!]*/u
const DEFINES = [
  /\b(?:function|macro)\s+([^\W\d][\w!]*)/gu,
  /^\s*([^\W\d][\w!]*)\s*\([^()]*\)\s*(?:where\b[^=]*)?=(?!=)/gmu,
  /\b(?:struct|mutable\s+struct|abstract\s+type|primitive\s+type|module)\s+([^\W\d][\w!]*)/gu,
  /^\s*(?:const\s+|local\s+|global\s+)?([^\W\d][\w!]*(?:\s*,\s*[^\W\d][\w!]*)*)\s*(?:::[^=\n]+)?=(?!=)/gmu,
  /\bfor\s+\(?([^\W\d][\w!]*(?:\s*,\s*[^\W\d][\w!]*)*)\)?\s+(?:in|=|∈)/gu,
]
// pacotes do projeto que não estão no índice geral (ForwardDiff, Plots…): o backend indexa sob demanda, no ambiente
// do Project.toml do arquivo/notebook, e o resultado entra em jl.modules
const pkgLoads = new Map<string, Promise<void>>()
export function ensureJuliaPkgs(names: Iterable<string>, path: string) {
  const out: Promise<void>[] = []
  for (const n of names) {
    if (!/^[A-Z]\w*$/.test(n) || jl?.modules?.[n]) continue
    let p = pkgLoads.get(n)
    if (!p) {
      p = juliaIndex().then(() => api(`/api/julia-pkg?name=${encodeURIComponent(n)}&path=${encodeURIComponent(path)}`))
        .then(r => { const m = r?.modules?.[n]; if (m && Object.keys(m).length && jl) jl.modules[n] = m })
        .catch(() => { })
      pkgLoads.set(n, p)
    }
    out.push(p)
  }
  return Promise.all(out)
}
function juliaScope(src: string) {
  const using = ['Base', 'Core'], imported: Record<string, string | null> = {}, aliases: Record<string, string> = {}, mentioned = new Set<string>()
  for (const m of src.matchAll(/^\s*(using|import)\s+([^#\n;]+)/gm)) {
    const items = m[2]
    if (items.includes(':')) {
      const [mod, names] = items.split(':')
      const md = mod.trim().split('.').pop()!
      mentioned.add(md)
      for (const n of names.split(',')) {
        const [nm, al] = n.trim().split(/\s+as\s+/).map(x => x.trim())
        if (!nm) continue
        if (al) { aliases[al] = nm === md ? md : nm; if (nm !== md) imported[al] = md } else imported[nm] = md
      }
      continue
    }
    for (const it of items.split(',')) {
      const [path, al] = it.trim().split(/\s+as\s+/).map(x => x.trim())
      const mod = (path || '').split('.').pop()!
      if (!mod) continue
      mentioned.add(mod)
      if (al) aliases[al] = mod               // import ForwardDiff as FD
      if (m[1] === 'using' && !al) using.push(mod)
      else imported[al || mod] = null
    }
  }
  return { using, imported, aliases, mentioned }
}
function ownNames(src: string) {
  const out = new Set<string>()
  for (const rx of DEFINES) for (const m of src.matchAll(rx)) for (const n of m[1].split(',')) out.add(n.trim())
  for (const m of src.matchAll(/\bfunction\s+[\w!.]+\s*\(([^()]*)\)/g)) for (const p of m[1].matchAll(/(?:^|[,;(])\s*([^\W\d][\w!]*)/gu)) out.add(p[1])
  for (const k of ['end', 'function', 'if', 'for', 'while', 'begin', 'let', 'do']) out.delete(k)
  return out
}
const JK: Record<string, monaco.languages.CompletionItemKind> = { f: K.Function, t: K.Class, m: K.Module, c: K.Constant, x: K.Event, v: K.Variable, k: K.Keyword }

export async function juliaStatic(model: monaco.editor.ITextModel, position: monaco.Position, extraSrc = ''): Promise<monaco.languages.CompletionItem[]> {
  const idx = await juliaIndex()
  const line = model.getLineContent(position.lineNumber).slice(0, position.column - 1)
  // \alpha<Tab> → α (símbolos LaTeX e emoji, como no REPL do Julia)
  const lx = /\\[\w^_:+\-()=!<>\/|.~']*$/.exec(line)
  if (lx) {
    const pre = lx[0]
    const range = new monaco.Range(position.lineNumber, position.column - pre.length, position.lineNumber, position.column)
    const out: monaco.languages.CompletionItem[] = []
    for (const [k, v] of Object.entries<string>(idx.latex || {})) {
      if (!k.startsWith(pre)) continue
      out.push({ label: { label: k, description: v }, kind: K.Value, insertText: v, range, filterText: k, sortText: String(k.length).padStart(3, '0') + k, detail: v })
      if (out.length > 400) break
    }
    return out
  }
  const word = model.getWordUntilPosition(position)
  const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, position.column)
  const src = extraSrc + '\n' + model.getValue()
  const { using, imported, aliases, mentioned } = juliaScope(src)
  const path = cellRegistry.get(model.uri.toString())?.path || upath(model.uri)
  // pacotes do projeto ainda fora do índice: espera um pouco (a 1ª indexação leva ~2 s; depois fica em cache)
  const pending = ensureJuliaPkgs(mentioned, path)
  await Promise.race([pending, new Promise(r => setTimeout(r, 3500))])
  const items: monaco.languages.CompletionItem[] = []
  const seen = new Set<string>()
  const add = (name: string, kind: string, mod: string | null, rank: number, e?: any) => {
    if (seen.has(name)) return
    seen.add(name)
    items.push({ label: mod ? { label: name, description: mod } : name, kind: JK[kind] ?? K.Value, insertText: name, range,
      sortText: rank + name.toLowerCase(), detail: e?.[1]?.[0] || '', documentation: e?.[2] || undefined })
  }
  const member = /([^\W\d][\w!]*(?:\.[^\W\d][\w!]*)*)\.[\w!]*$/u.exec(line)
  const macro = line.slice(0, line.length - word.word.length).endsWith('@')
  if (/^\s*(using|import)\s+([\w.]+\s*,\s*)*\w*$/.test(line)) {
    for (const p of idx.packages || []) add(p, 'm', null, 0)
    for (const p of Object.keys(idx.modules || {})) add(p, 'm', null, 1)
  } else if (member) {
    const last = member[1].split('.').pop()!
    const mod = aliases[last] || last
    for (const [n, e] of Object.entries<any>(idx.modules[mod] || {})) add(n, e[0], mod, 0, e)
  } else {
    if (!macro) for (const n of ownNames(src)) add(n, 'v', null, 0)
    for (const [n, mod] of Object.entries(imported)) { const e = mod ? idx.modules[mod]?.[n] : null; add(n, e ? e[0] : 'm', mod, 0, e) }
    for (const mod of [...using].reverse()) for (const [n, e] of Object.entries<any>(idx.modules[mod] || {})) {
      if (macro !== n.startsWith('@')) continue
      add(macro ? n.slice(1) : n, e[0], mod, mod === 'Base' || mod === 'Core' ? 2 : 1, e)
    }
    if (!macro) for (const k of idx.keywords || []) add(k, 'k', null, 3)
  }
  void JIDENT
  return items
}

/** conversão: offset em code points -> posição do Monaco */
function posAt(model: monaco.editor.ITextModel, cp: number) {
  const text = model.getValue()
  let i = 0, n = 0
  while (n < cp && i < text.length) { const c = text.codePointAt(i)!; i += c > 0xffff ? 2 : 1; n++ }
  return model.getPositionAt(i)
}

async function kernelComplete(model: monaco.editor.ITextModel, position: monaco.Position, ctx: CellCtx) {
  const k = ctx.kernel()
  if (!k) return null
  const code = model.getValue()
  const r = await k.request('complete', code, cursorOffset(code, position.lineNumber, position.column), k.status === 'busy' ? 600 : 2500)
  if (!r || r.status !== 'ok' || !r.matches?.length) return null
  const start = posAt(model, r.cursor_start), end = posAt(model, r.cursor_end)
  const range = new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column)
  const types: any[] = r.metadata?._jupyter_types_experimental || []
  const tmap = new Map(types.map(t => [t.text, t]))
  const typed = model.getValueInRange(range)
  return r.matches.map((m: string, i: number) => {
    const t: any = tmap.get(m)
    const label = m.includes('.') && !m.endsWith('.') && !m.startsWith('%') ? m : m
    return {
      label: t?.signature ? { label, detail: t.signature } : label,
      kind: KT[t?.type] ?? (m.startsWith('%') ? K.Event : K.Variable), insertText: m, range,
      sortText: String(i).padStart(5, '0'), filterText: m.startsWith(typed) ? m : typed + m,
    } as monaco.languages.CompletionItem
  })
}

async function jediComplete(model: monaco.editor.ITextModel, position: monaco.Position, ctx: CellCtx) {
  const before = ctx.before()
  const offset = before ? before.split('\n').length : 0
  const code = (before ? before + '\n' : '') + model.getValue()
  const r = await api('/api/complete', { code, line: position.lineNumber + offset, col: position.column - 1, path: ctx.path }).catch(() => null)
  if (!r?.items?.length) return null
  const word = model.getWordUntilPosition(position)
  const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, position.column)
  return r.items.map((it: any, i: number) => ({ label: it.label, kind: KT[it.kind] ?? K.Value, insertText: it.label, range, sortText: String(i).padStart(5, '0') }))
}

/** Assim que um arquivo/célula Julia menciona um pacote (using/import), já indexa — pronto quando você digitar FD. */
function watchJuliaImports() {
  const scan = (m: monaco.editor.ITextModel) => {
    if (m.getLanguageId() !== 'julia') return
    const src = m.getValue()
    if (!/^\s*(using|import)\s/m.test(src)) return
    const path = cellRegistry.get(m.uri.toString())?.path || upath(m.uri)
    ensureJuliaPkgs(juliaScope(src).mentioned, path)
  }
  const watch = (m: monaco.editor.ITextModel) => {
    let tm = 0
    setTimeout(() => scan(m), 300)
    m.onDidChangeContent(() => { clearTimeout(tm); tm = window.setTimeout(() => scan(m), 1500) })
  }
  monaco.editor.getModels().forEach(watch)
  monaco.editor.onDidCreateModel(watch)
}

export function registerCellProviders() {
  watchJuliaImports()
  for (const lang of ['python', 'julia']) {
    monaco.languages.registerCompletionItemProvider(lang, {
      triggerCharacters: lang === 'python' ? ['.', '%', '/'] : ['.', '\\', '@'],
      async provideCompletionItems(model, position) {
        const ctx = cellRegistry.get(model.uri.toString())
        if (!ctx) {
          // arquivo .jl: índice estático enquanto o servidor de linguagem não está pronto (ou para \latex)
          if (lang === 'julia' && model.uri.scheme === 'file') {
            const line = model.getLineContent(position.lineNumber).slice(0, position.column - 1)
            const lspReady = clients.julia?.status === 'pronto'
            if (!lspReady || /\\[\w^_:+\-()=!<>]*$/.test(line)) return { suggestions: await juliaStatic(model, position), incomplete: /\\\S*$/.test(line) }
          }
          return { suggestions: [] }
        }
        const line = model.getLineContent(position.lineNumber).slice(0, position.column - 1)
        if (/^\s*(#|$)/.test(line) && !/\w/.test(line)) return { suggestions: [] }
        // \latex → unicode em Julia: índice local (instantâneo, não depende do kernel)
        if (lang === 'julia' && /\\[\w^_:+\-()=!<>]*$/.test(line)) return { suggestions: await juliaStatic(model, position, ctx.before()), incomplete: true }
        let items = await kernelComplete(model, position, ctx)
        if (!items) items = lang === 'python' ? await jediComplete(model, position, ctx) : await juliaStatic(model, position, ctx.before())
        return { suggestions: items || [], incomplete: false }
      },
    })
    monaco.languages.registerHoverProvider(lang, {
      async provideHover(model, position) {
        const ctx = cellRegistry.get(model.uri.toString())
        const k = ctx?.kernel()
        if (!k || k.status !== 'idle') return null
        const w = model.getWordAtPosition(position)
        if (!w) return null
        const code = model.getValue()
        const r = await k.request('inspect', code, cursorOffset(code, position.lineNumber, w.endColumn), 1500)
        const txt = r?.found && r.data?.['text/plain']
        if (!txt) return null
        const clean = stripAnsi(txt).trim().slice(0, 4000)
        return { contents: [{ value: '```text\n' + clean + '\n```' }, { value: '*' + t('F1 abre a documentação completa') + '*' }], range: new monaco.Range(position.lineNumber, w.startColumn, position.lineNumber, w.endColumn) }
      },
    })
  }
}
