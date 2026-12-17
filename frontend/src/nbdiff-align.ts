// Alinhamento de células entre duas versões de um notebook (lógica pura, sem DOM — testável com `node`).

export interface NbCell {
  cell_type: string
  source: string
  id?: string
  outputs: any[]
  execution_count: number | null
  metadata: any
  attachments?: any
}

export interface Notebook { cells: NbCell[], metadata: any, nbformat?: number, nbformat_minor?: number, raw: any }

export type CellStatus = 'unchanged' | 'modified' | 'added' | 'removed' | 'moved'

export interface CellEntry {
  status: CellStatus
  left?: NbCell
  right?: NbCell
  li?: number            // índice no notebook antigo
  ri?: number            // índice no notebook novo
  sourceChanged: boolean
  typeChanged: boolean
  outputsChanged: boolean
  execCountChanged: boolean
  metaChanged: boolean
}

const joinSrc = (v: any): string => Array.isArray(v) ? v.join('') : (v ?? '')

/** Lê o JSON de um .ipynb. Texto vazio → notebook vazio (arquivo novo/apagado). Lança erro se inválido. */
export function parseNotebook(text: string): Notebook {
  if (!text.trim()) return { cells: [], metadata: {}, raw: null }
  const raw = JSON.parse(text)
  const cells: NbCell[] = (raw.cells || []).map((c: any) => ({
    cell_type: c.cell_type || 'code',
    source: joinSrc(c.source),
    id: typeof c.id === 'string' ? c.id : undefined,
    outputs: Array.isArray(c.outputs) ? c.outputs : [],
    execution_count: c.execution_count ?? null,
    metadata: c.metadata || {},
    attachments: c.attachments,
  }))
  return { cells, metadata: raw.metadata || {}, nbformat: raw.nbformat, nbformat_minor: raw.nbformat_minor, raw }
}

/** linguagem do notebook (para o Monaco): language_info.name ou kernelspec.language */
export function notebookLanguage(nb: Notebook): string {
  const l = String(nb.metadata?.language_info?.name || nb.metadata?.kernelspec?.language || 'python').toLowerCase()
  return l === 'julia' ? 'julia' : l === 'r' ? 'r' : l === 'python' || l.startsWith('python') ? 'python' : l
}

export function normalizeSource(s: string): string {
  return s.replace(/\r\n?/g, '\n').split('\n').map(l => l.replace(/\s+$/, '')).join('\n').trim()
}

/** similaridade 0..1 entre dois textos: coeficiente de Dice sobre bigramas de caracteres (multiconjunto) */
export function similarity(a: string, b: string): number {
  a = normalizeSource(a); b = normalizeSource(b)
  if (a === b) return 1
  if (a.length < 2 || b.length < 2) return 0
  const grams = new Map<string, number>()
  for (let i = 0; i < a.length - 1; i++) { const g = a.slice(i, i + 2); grams.set(g, (grams.get(g) || 0) + 1) }
  let inter = 0
  for (let i = 0; i < b.length - 1; i++) {
    const g = b.slice(i, i + 2), n = grams.get(g) || 0
    if (n > 0) { inter++; grams.set(g, n - 1) }
  }
  return (2 * inter) / (a.length - 1 + b.length - 1)
}

/** saídas reduzidas ao que importa: sem execution_count, metadados nem transient */
function outputsKey(outs: any[]): string {
  return JSON.stringify((outs || []).map(o => {
    const t = o.output_type
    if (t === 'stream') return { t, name: o.name, text: joinSrc(o.text) }
    if (t === 'error') return { t, ename: o.ename, evalue: o.evalue, tb: (o.traceback || []).join('\n') }
    const data: Record<string, string> = {}
    for (const k of Object.keys(o.data || {}).sort()) data[k] = typeof o.data[k] === 'string' || Array.isArray(o.data[k]) ? joinSrc(o.data[k]) : JSON.stringify(o.data[k])
    return { t: t === 'execute_result' ? 'display_data' : t, data }
  }))
}

function stableStringify(v: any): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']'
  return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}'
}

export const metadataEqual = (a: any, b: any) => stableStringify(a ?? {}) === stableStringify(b ?? {})

function execCounts(c: NbCell): string {
  return JSON.stringify([c.execution_count, ...(c.outputs || []).filter(o => o.output_type === 'execute_result').map(o => o.execution_count ?? null)])
}

/** LCS genérico com igualdade exata; devolve pares (i, j) em ordem crescente */
function lcsPairs<T>(a: T[], b: T[], eq: (x: T, y: T) => boolean): [number, number][] {
  const n = a.length, m = b.length
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    dp[i][j] = eq(a[i], b[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
  const out: [number, number][] = []
  let i = 0, j = 0
  while (i < n && j < m) {
    if (eq(a[i], b[j])) { out.push([i, j]); i++; j++ }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++
    else j++
  }
  return out
}

/** emparelhamento em ordem que maximiza a soma das similaridades (apenas pares ≥ limiar) */
function weightedAlign(L: number[], R: number[], sim: (l: number, r: number) => number, threshold: number): [number, number][] {
  const n = L.length, m = R.length
  if (!n || !m) return []
  const S = L.map(l => R.map(r => sim(l, r)))
  const dp: Float64Array[] = Array.from({ length: n + 1 }, () => new Float64Array(m + 1))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    const take = S[i][j] >= threshold ? dp[i + 1][j + 1] + S[i][j] : -1
    dp[i][j] = Math.max(take, dp[i + 1][j], dp[i][j + 1])
  }
  const out: [number, number][] = []
  let i = 0, j = 0
  while (i < n && j < m) {
    if (S[i][j] >= threshold && dp[i][j] === dp[i + 1][j + 1] + S[i][j]) { out.push([L[i], R[j]]); i++; j++ }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++
    else j++
  }
  return out
}

/** maior subsequência crescente (pelos índices da direita) — os pares fora dela foram movidos */
function lisMask(rs: number[]): boolean[] {
  const n = rs.length, tails: number[] = [], prev = new Array(n).fill(-1)
  for (let i = 0; i < n; i++) {
    let lo = 0, hi = tails.length
    while (lo < hi) { const mid = (lo + hi) >> 1; if (rs[tails[mid]] < rs[i]) lo = mid + 1; else hi = mid }
    if (lo > 0) prev[i] = tails[lo - 1]
    tails[lo] = i
  }
  const keep = new Array(n).fill(false)
  for (let k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = prev[k]) keep[k] = true
  return keep
}

export interface AlignOptions { threshold?: number, moveThreshold?: number }

/** Casa as células: por id quando ambos os lados têm ids; senão LCS da fonte normalizada + similaridade nas lacunas. */
export function matchCells(A: NbCell[], B: NbCell[], opts: AlignOptions = {}): [number, number][] {
  const threshold = opts.threshold ?? 0.5, moveThreshold = opts.moveThreshold ?? 0.9
  const haveIds = A.length > 0 && B.length > 0 && A.every(c => c.id) && B.every(c => c.id)
  if (haveIds) {
    const byId = new Map<string, number>()
    B.forEach((c, j) => byId.set(c.id!, j))
    const pairs: [number, number][] = []
    A.forEach((c, i) => { const j = byId.get(c.id!); if (j != null) { pairs.push([i, j]); byId.delete(c.id!) } })
    // ids completamente diferentes (notebook recriado/ids regenerados): cai para a comparação por conteúdo
    if (pairs.length > 0 || Math.min(A.length, B.length) === 0) return pairs
  }
  const nA = A.map(c => c.cell_type + '\u0000' + normalizeSource(c.source))
  const nB = B.map(c => c.cell_type + '\u0000' + normalizeSource(c.source))
  const anchors = lcsPairs(nA.map((_, i) => i), nB.map((_, j) => j), (i, j) => nA[i] === nB[j])
  const pairs: [number, number][] = []
  const sim = (l: number, r: number) => similarity(A[l].source, B[r].source) * (A[l].cell_type === B[r].cell_type ? 1 : 0.9)
  let pl = -1, pr = -1
  for (const [l, r] of [...anchors, [A.length, B.length] as [number, number]]) {
    const L: number[] = [], R: number[] = []
    for (let i = pl + 1; i < l; i++) L.push(i)
    for (let j = pr + 1; j < r; j++) R.push(j)
    pairs.push(...weightedAlign(L, R, sim, threshold))
    if (l < A.length) pairs.push([l, r])
    pl = l; pr = r
  }
  // movimentos: células sobrando com conteúdo (quase) idêntico em outra posição
  const usedL = new Set(pairs.map(p => p[0])), usedR = new Set(pairs.map(p => p[1]))
  const restR = B.map((_, j) => j).filter(j => !usedR.has(j))
  for (let i = 0; i < A.length; i++) {
    if (usedL.has(i) || !normalizeSource(A[i].source)) continue
    let best = -1, bs = moveThreshold
    for (const j of restR) { if (usedR.has(j)) continue; const s = sim(i, j); if (s >= bs) { bs = s; best = j } }
    if (best >= 0) { pairs.push([i, best]); usedL.add(i); usedR.add(best) }
  }
  return pairs.sort((x, y) => x[0] - y[0])
}

/** Lista unificada na ordem do notebook novo, com as células removidas intercaladas onde estavam. */
export function alignNotebooks(a: Notebook, b: Notebook, opts: AlignOptions = {}): CellEntry[] {
  const A = a.cells, B = b.cells
  const pairs = matchCells(A, B, opts)
  const keep = lisMask(pairs.map(p => p[1]))
  const anchors = pairs.filter((_, k) => keep[k])
  const movedByR = new Map<number, number>()
  pairs.forEach((p, k) => { if (!keep[k]) movedByR.set(p[1], p[0]) })
  const matchedL = new Set(pairs.map(p => p[0]))
  const entry = (status: CellStatus, li?: number, ri?: number): CellEntry => {
    const L = li != null ? A[li] : undefined, R = ri != null ? B[ri] : undefined
    const both = !!(L && R)
    const e: CellEntry = {
      status, left: L, right: R, li, ri,
      sourceChanged: both && L!.source !== R!.source,
      typeChanged: both && L!.cell_type !== R!.cell_type,
      outputsChanged: both && outputsKey(L!.outputs) !== outputsKey(R!.outputs),
      execCountChanged: both && execCounts(L!) !== execCounts(R!),
      metaChanged: both && (!metadataEqual(L!.metadata, R!.metadata) || !metadataEqual(L!.attachments, R!.attachments)),
    }
    if (status === 'unchanged' && (e.sourceChanged || e.typeChanged)) e.status = 'modified'
    return e
  }
  const out: CellEntry[] = []
  let pl = -1, pr = -1
  for (const [l, r] of [...anchors, [A.length, B.length] as [number, number]]) {
    for (let i = pl + 1; i < l; i++) if (!matchedL.has(i)) out.push(entry('removed', i))
    for (let j = pr + 1; j < r; j++) {
      const ml = movedByR.get(j)
      out.push(ml != null ? entry('moved', ml, j) : entry('added', undefined, j))
    }
    if (l < A.length) out.push(entry('unchanged', l, r))
    pl = l; pr = r
  }
  return out
}

/** a entrada tem alguma mudança visível dadas as opções de exibição? */
export function isChanged(e: CellEntry, showMeta: boolean): boolean {
  if (e.status !== 'unchanged') return true
  return e.outputsChanged || (showMeta && (e.execCountChanged || e.metaChanged))
}
