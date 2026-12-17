// Utilitários de UI: criação de DOM, ícones, avisos, menus, quick pick, modais e chamadas ao backend.
import { UI_ICONS, FILE_ICONS } from './icons.gen'
import { t, lang } from './i18n'

type Attrs = Record<string, any> | null
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Attrs, ...kids: any[]): HTMLElementTagNameMap[K]
export function h(tag: string, attrs?: Attrs, ...kids: any[]): HTMLElement
export function h(tag: string, attrs: Attrs = null, ...kids: any[]): HTMLElement {
  const el = document.createElement(tag)
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue
    if (k === 'class') el.className = v
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v)
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v)
    else if (k === 'html') el.innerHTML = v
    else if (k in el && typeof v !== 'string') (el as any)[k] = v
    else el.setAttribute(k, v === true ? '' : String(v))
  }
  for (const c of kids.flat(Infinity)) {
    if (c == null || c === false) continue
    el.append(c instanceof Node ? c : document.createTextNode(String(c)))
  }
  return el
}

// Ícones de interface: Codicons em SVG inline (gerados em icons.gen.ts). Clonados de um cache por nome.
const iconCache = new Map<string, SVGSVGElement>()
function svgFrom(markup: string): SVGSVGElement {
  const tpl = document.createElement('template')
  tpl.innerHTML = markup
  return tpl.content.firstElementChild as SVGSVGElement
}
export function icon(name: string, cls = 'icon sm'): SVGSVGElement {
  let base = iconCache.get(name)
  if (!base) {
    base = svgFrom(UI_ICONS[name] || UI_ICONS.circle)
    base.setAttribute('aria-hidden', 'true')
    iconCache.set(name, base)
  }
  const s = base.cloneNode(true) as SVGSVGElement
  s.setAttribute('class', cls)
  return s
}
export function ibtn(name: string, title: string, onclick: (e: MouseEvent) => void, cls = 'ibtn'): HTMLButtonElement {
  const b = h('button', { class: cls, title, onclick: (e: MouseEvent) => { e.stopPropagation(); onclick(e) } }, icon(name))
  return b
}

// ── backend ──
export async function api(path: string, body?: any): Promise<any> {
  const r = await fetch(path, body === undefined ? undefined : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!r.ok) throw new Error(`${path}: ${r.status}`)
  return r.json()
}
export const qs = (o: Record<string, any>) => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])).toString()
export const wsUrl = (path: string) => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`

// ── eventos globais ──
type Fn = (...a: any[]) => void
const handlers: Record<string, Fn[]> = {}
export const events = {
  on(name: string, fn: Fn) { (handlers[name] ||= []).push(fn); return () => { handlers[name] = handlers[name].filter(f => f !== fn) } },
  emit(name: string, ...a: any[]) { for (const f of handlers[name] || []) try { f(...a) } catch (e) { console.error(e) } },
}

// ── avisos ──
let toastHost: HTMLElement
export function toast(msg: string, kind: 'info' | 'ok' | 'err' | 'warn' = 'info', ms = 4500, actions: [string, () => void][] = []) {
  toastHost ||= document.body.appendChild(h('div', { class: 'toasts' }))
  const el = h('div', { class: `toast ${kind}` }, h('div', { class: 'msg' }, msg),
    ...actions.map(([l, f]) => h('button', { class: 'btn sm ghost', onclick: () => { f(); el.remove() } }, l)),
    ibtn('x', t('Fechar'), () => el.remove()))
  toastHost.append(el)
  if (ms) setTimeout(() => el.remove(), ms)
  return el
}

// ── menu de contexto ──
export type MenuItem = { label: string, key?: string, action?: () => void, sep?: boolean, disabled?: boolean } | null
export function menu(x: number, y: number, items: MenuItem[]) {
  document.querySelectorAll('.menu').forEach(m => m.remove())
  const m = h('div', { class: 'menu' })
  for (const it of items) {
    if (!it) continue
    if (it.sep) { m.append(h('div', { class: 'sep' })); continue }
    m.append(h('div', { class: 'mi', style: it.disabled ? { opacity: .45, pointerEvents: 'none' } : null, onclick: () => { m.remove(); it.action?.() } },
      h('span', null, it.label), it.key ? h('span', { class: 'k' }, it.key) : null))
  }
  document.body.append(m)
  const r = m.getBoundingClientRect()
  m.style.left = Math.min(x, innerWidth - r.width - 4) + 'px'
  m.style.top = Math.min(y, innerHeight - r.height - 4) + 'px'
  const close = (e: Event) => { if (!m.contains(e.target as Node)) { m.remove(); removeEventListener('mousedown', close, true) } }
  setTimeout(() => addEventListener('mousedown', close, true))
  addEventListener('keydown', function esc(e) { if (e.key === 'Escape') { m.remove(); removeEventListener('keydown', esc) } })
}

// ── quick pick (Ctrl+P, paleta de comandos, escolhas) ──
export type Pick<T> = { label: string, detail?: string, value: T, match?: number[] }
export function fuzzy(q: string, s: string): number[] | null {
  if (!q) return []
  const ql = q.toLowerCase(), sl = s.toLowerCase()
  const idx: number[] = []
  let j = 0
  for (let i = 0; i < sl.length && j < ql.length; i++) if (sl[i] === ql[j]) { idx.push(i); j++ }
  return j === ql.length ? idx : null
}
function score(q: string, s: string, idx: number[]) {
  let sc = 0
  const base = s.lastIndexOf('/') + 1
  for (let k = 0; k < idx.length; k++) {
    if (k && idx[k] === idx[k - 1] + 1) sc += 5
    if (idx[k] >= base) sc += 2
    if (idx[k] === base || /[\/_.\- ]/.test(s[idx[k] - 1] || '/')) sc += 4
  }
  if (s.toLowerCase().includes(q.toLowerCase())) sc += 10
  return sc - s.length * 0.05
}
function highlight(s: string, idx: number[]) {
  const frag = document.createDocumentFragment()
  const set = new Set(idx)
  let buf = '', on = false
  const flush = () => { if (buf) frag.append(on ? h('b', null, buf) : document.createTextNode(buf)); buf = '' }
  for (let i = 0; i < s.length; i++) { const m = set.has(i); if (m !== on) { flush(); on = m } buf += s[i] }
  flush()
  return frag
}
export function quickPick<T>(items: Pick<T>[] | ((q: string) => Pick<T>[]), opts: { placeholder?: string, value?: string, onType?: (q: string) => void, matchOn?: 'label' | 'both', filter?: (q: string) => string } = {}): Promise<T | null> {
  return new Promise(resolve => {
    const input = h('input', { placeholder: opts.placeholder || '', value: opts.value || '' }) as HTMLInputElement
    const list = h('div', { class: 'list' })
    const ov = h('div', { class: 'overlay', onmousedown: (e: MouseEvent) => { if (e.target === ov) done(null) } }, h('div', { class: 'qp' }, input, list))
    let shown: Pick<T>[] = [], sel = 0
    const done = (v: T | null) => { ov.remove(); resolve(v) }
    const render = () => {
      const raw = input.value
      const src = typeof items === 'function' ? items(raw) : items
      const q = opts.filter ? opts.filter(raw) : raw
      if (typeof items === 'function' && !opts.filter) shown = src.slice(0, 200)
      else {
        const scored: [number, Pick<T>][] = []
        for (const it of src) {
          const target = opts.matchOn === 'both' && it.detail ? it.detail + '/' + it.label : it.label
          const m = fuzzy(q, target)
          if (m) scored.push([q ? score(q, target, m) : 0, { ...it, match: opts.matchOn === 'both' && it.detail ? m.filter(i => i > it.detail!.length).map(i => i - it.detail!.length - 1) : m }])
          if (scored.length > 5000) break
        }
        if (q) scored.sort((a, b) => b[0] - a[0])
        shown = scored.slice(0, 120).map(x => x[1])
      }
      sel = Math.min(sel, Math.max(0, shown.length - 1))
      list.replaceChildren(...shown.map((it, i) => h('div', { class: 'it' + (i === sel ? ' on' : ''), onmousedown: (e: MouseEvent) => { e.preventDefault(); done(it.value) } },
        h('span', null, it.match ? highlight(it.label, it.match) : it.label), it.detail ? h('span', { class: 'd' }, it.detail) : null)))
      if (!shown.length) list.append(h('div', { class: 'hint' }, t('Nada encontrado')))
      list.children[sel]?.scrollIntoView({ block: 'nearest' })
    }
    input.addEventListener('input', () => { sel = 0; opts.onType?.(input.value); render() })
    input.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') { sel = Math.min(sel + 1, shown.length - 1); render(); e.preventDefault() }
      else if (e.key === 'ArrowUp') { sel = Math.max(sel - 1, 0); render(); e.preventDefault() }
      else if (e.key === 'Enter') { e.preventDefault(); done(shown[sel]?.value ?? null) }
      else if (e.key === 'Escape') done(null)
    })
    document.body.append(ov)
    render()
    input.focus()
    input.select()
  })
}

export function prompt(title: string, value = '', placeholder = ''): Promise<string | null> {
  return new Promise(resolve => {
    const input = h('input', { class: 'input', value, placeholder }) as HTMLInputElement
    const done = (v: string | null) => { ov.remove(); resolve(v) }
    input.addEventListener('keydown', e => { if (e.key === 'Enter') done(input.value); if (e.key === 'Escape') done(null) })
    const ov = h('div', { class: 'overlay', onmousedown: (e: MouseEvent) => { if (e.target === ov) done(null) } },
      h('div', { class: 'modal' }, h('h3', null, title), input,
        h('div', { class: 'actions' }, h('button', { class: 'btn ghost', onclick: () => done(null) }, t('Cancelar')), h('button', { class: 'btn', onclick: () => done(input.value) }, 'OK'))))
    document.body.append(ov)
    input.focus()
    const dot = value.lastIndexOf('.')
    input.setSelectionRange(0, dot > 0 ? dot : value.length)
  })
}

/** Última posição em que o usuário clicou (para abrir confirmações perto do mouse). */
export const lastPointer = { x: -1, y: -1, at: 0 }
addEventListener('pointerdown', e => { lastPointer.x = e.clientX; lastPointer.y = e.clientY; lastPointer.at = Date.now() }, true)

/** Caixa de confirmação. Com `at`, abre ao lado desse ponto (com o botão de confirmar logo abaixo do mouse) em vez de no topo da tela. */
export function confirm(title: string, body = '', ok = t('Confirmar'), danger = false, at?: { x: number, y: number } | null): Promise<boolean> {
  return new Promise(resolve => {
    const done = (v: boolean) => { ov.remove(); removeEventListener('keydown', key, true); resolve(v) }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); done(false) } if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); done(true) } }
    const okBtn = h('button', { class: 'btn' + (danger ? ' danger' : ''), onclick: () => done(true) }, ok)
    const modal = h('div', { class: 'modal' + (at ? ' anchored' : '') }, h('h3', null, title), body ? h('div', { style: { color: 'var(--fg-dim)', whiteSpace: 'pre-wrap' } }, body) : null,
      h('div', { class: 'actions' }, h('button', { class: 'btn ghost', onclick: () => done(false) }, t('Cancelar')), okBtn))
    const ov = h('div', { class: 'overlay' + (at ? ' anchored' : ''), onmousedown: (e: MouseEvent) => { if (e.target === ov) done(false) } }, modal)
    document.body.append(ov)
    if (at) {
      // o botão de confirmar fica a ~20 px do ponto clicado; a caixa nunca sai da tela
      const r = modal.getBoundingClientRect(), b = okBtn.getBoundingClientRect()
      let left = at.x - (b.left - r.left) - b.width / 2
      let top = at.y + 14 - (b.top - r.top)
      if (top < 8) top = at.y + 14                               // sem espaço acima: abre para baixo
      left = Math.max(8, Math.min(left, innerWidth - r.width - 8))
      top = Math.max(8, Math.min(top, innerHeight - r.height - 8))
      Object.assign(modal.style, { left: left + 'px', top: top + 'px' })
    }
    okBtn.focus()
    addEventListener('keydown', key, true)
  })
}

export function choose(title: string, body: string, options: string[]): Promise<number> {
  return new Promise(resolve => {
    const done = (v: number) => { ov.remove(); resolve(v) }
    const ov = h('div', { class: 'overlay' }, h('div', { class: 'modal' }, h('h3', null, title), body ? h('div', { style: { color: 'var(--fg-dim)', whiteSpace: 'pre-wrap' } }, body) : null,
      h('div', { class: 'actions' }, h('button', { class: 'btn ghost', onclick: () => done(-1) }, t('Cancelar')),
        ...options.map((o, i) => h('button', { class: 'btn' + (i ? ' ghost' : ''), onclick: () => done(i) }, o)))))
    document.body.append(ov)
  })
}

// ── divisores redimensionáveis ──
export function dragResize(handle: HTMLElement, axis: 'x' | 'y', get: () => number, set: (v: number) => void, invert = false) {
  handle.addEventListener('mousedown', e => {
    e.preventDefault()
    const start = axis === 'x' ? e.clientX : e.clientY, v0 = get()
    handle.classList.add('drag')
    document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize'
    const move = (ev: MouseEvent) => {
      const d = (axis === 'x' ? ev.clientX : ev.clientY) - start
      set(v0 + (invert ? -d : d))
    }
    const up = () => { handle.classList.remove('drag'); document.body.style.cursor = ''; removeEventListener('mousemove', move); removeEventListener('mouseup', up); events.emit('layout') }
    addEventListener('mousemove', move)
    addEventListener('mouseup', up)
  })
}

export const basename = (p: string) => p.split('/').filter(Boolean).pop() || p
export const dirname = (p: string) => { const d = p.replace(/\/[^/]*$/, '') || '/'; return /^[A-Za-z]:$/.test(d) ? d + '/' : d }
/** Windows: os caminhos chegam do backend como C:/pasta/arq (barras normais); a URI do Monaco tem /C:/… */
export const upath = (u: { path: string }) => u.path.replace(/^\/([A-Za-z]:)/, (_, d) => d.toUpperCase())
export const fileUri = (p: string) => 'file://' + (p.startsWith('/') ? '' : '/') + p
export const isAbs = (p: string) => /^(\/|[A-Za-z]:[\\/])/.test(p)
export const extname = (p: string) => { const b = basename(p); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(i + 1).toLowerCase() : '' }
export function rel(p: string, root: string) { return p.startsWith(root + '/') ? p.slice(root.length + 1) : p }
export function debounce<T extends (...a: any[]) => void>(fn: T, ms: number): T {
  let tm: any
  return ((...a: any[]) => { clearTimeout(tm); tm = setTimeout(() => fn(...a), ms) }) as T
}
export function escapeHtml(s: string) { return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!)) }
export function timeAgo(ts: number) {
  const s = Date.now() / 1000 - ts
  if (s < 60) return t('agora')
  if (s < 3600) return `${Math.floor(s / 60)} min`
  if (s < 86400) return `${Math.floor(s / 3600)} h`
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} d`
  return new Date(ts * 1000).toLocaleDateString(lang === 'pt' ? 'pt-BR' : 'en-US')
}

// ícone de arquivo/pasta: Material Icon Theme (SVG inline)
const BY_EXT: Record<string, string> = {
  py: 'python', pyi: 'python', pyx: 'python', jl: 'julia', ipynb: 'jupyter', md: 'markdown', markdown: 'markdown', mdx: 'markdown',
  json: 'json', jsonc: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml', ini: 'settings', cfg: 'settings', conf: 'settings',
  env: 'tune', txt: 'document', rst: 'document', csv: 'table', tsv: 'table', xlsx: 'table', parquet: 'database', sh: 'console',
  bash: 'console', zsh: 'console', fish: 'console', js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript',
  tsx: 'react_ts', jsx: 'react', html: 'html', htm: 'html', css: 'css', scss: 'sass', sass: 'sass', c: 'c', cpp: 'cpp', cc: 'cpp',
  cxx: 'cpp', h: 'h', hpp: 'hpp', rs: 'rust', r: 'r', go: 'go', java: 'java', kt: 'kotlin', lua: 'lua', rb: 'ruby', php: 'php',
  cs: 'csharp', swift: 'swift', zig: 'zig', hs: 'haskell', scala: 'scala', nim: 'nim', dart: 'dart', pl: 'perl', f90: 'fortran',
  f: 'fortran', m: 'matlab', cu: 'cuda', png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', bmp: 'image',
  ico: 'image', svg: 'svg', pdf: 'pdf', tex: 'tex', bib: 'tex', lock: 'lock', log: 'log', zip: 'zip', gz: 'zip', tar: 'zip',
  xz: 'zip', '7z': 'zip', xml: 'xml', db: 'database', sqlite: 'database', sql: 'database', h5: 'database', hdf5: 'database',
  npy: 'database', npz: 'database', pkl: 'database', pt: 'database', pth: 'database', ckpt: 'database', key: 'key', pem: 'certificate',
  crt: 'certificate', ttf: 'font', otf: 'font', woff: 'font', woff2: 'font', mp4: 'video', mkv: 'video', webm: 'video', mov: 'video',
  mp3: 'audio', wav: 'audio', flac: 'audio', ogg: 'audio', docx: 'word', doc: 'word', pptx: 'powerpoint', exe: 'exe', bin: 'exe',
  so: 'exe', diff: 'diff', patch: 'diff', j2: 'jinja', jinja: 'jinja', proto: 'proto', graphql: 'graphql', http: 'http', vue: 'vue',
  svelte: 'svelte', nix: 'nix', cmake: 'cmake',
}
const BY_NAME: Record<string, string> = {
  '.gitignore': 'git', '.gitattributes': 'git', '.gitmodules': 'git', 'dockerfile': 'docker', 'docker-compose.yml': 'docker',
  'makefile': 'makefile', 'readme.md': 'readme', 'readme': 'readme', 'license': 'certificate', 'license.md': 'certificate',
  'changelog.md': 'changelog', 'contributing.md': 'contributing', 'package.json': 'npm', 'package-lock.json': 'npm',
  'tsconfig.json': 'tsconfig', 'vite.config.ts': 'vite', 'vite.config.js': 'vite', '.editorconfig': 'editorconfig',
  '.prettierrc': 'prettier', 'requirements.txt': 'python-misc', 'pyproject.toml': 'python-misc', 'setup.py': 'python-misc',
  'uv.lock': 'uv', 'ruff.toml': 'ruff', 'poetry.lock': 'poetry', 'project.toml': 'julia', 'manifest.toml': 'julia', 'todo.md': 'todo',
  'cmakelists.txt': 'cmake', '.env': 'tune',
}
const BY_DIR: Record<string, string> = {
  src: 'src', source: 'src', test: 'test', tests: 'test', spec: 'test', docs: 'docs', doc: 'docs', '.git': 'git', '.github': 'github',
  '.vscode': 'vscode', node_modules: 'node', images: 'images', img: 'images', assets: 'images', figures: 'images', figs: 'images',
  scripts: 'scripts', bin: 'scripts', config: 'config', configs: 'config', '.config': 'config', data: 'database', datasets: 'database',
  db: 'database', lib: 'lib', libs: 'lib', dist: 'dist', build: 'dist', out: 'dist', public: 'public', app: 'app', components: 'components',
  utils: 'utils', util: 'utils', helpers: 'utils', tmp: 'temp', temp: 'temp', logs: 'log', log: 'log', docker: 'docker',
  '.venv': 'environment', venv: 'environment', env: 'environment', private: 'private', core: 'core', include: 'include',
  resources: 'resource', res: 'resource', target: 'target', notebooks: 'python', python: 'python', backend: 'core', frontend: 'app',
}
const fileCache = new Map<string, SVGSVGElement>()
export function fileIconName(name: string, dir = false, open = false): string {
  const n = name.toLowerCase()
  if (dir) {
    const d = BY_DIR[n]
    const k = d ? `folder-${d}` : 'folder'
    return open ? `${k}-open` : k
  }
  return BY_NAME[n] || BY_EXT[extname(n)] || (n.startsWith('.env') ? 'tune' : 'document')
}
export function fileIcon(name: string, dir = false, open = false) {
  const k = fileIconName(name, dir, open)
  let base = fileCache.get(k)
  if (!base) {
    base = svgFrom(FILE_ICONS[k] || FILE_ICONS[dir ? 'folder' : 'document'])
    base.setAttribute('aria-hidden', 'true')
    fileCache.set(k, base)
  }
  const s = base.cloneNode(true) as SVGSVGElement
  s.setAttribute('class', 'fi')
  return s
}

// ── tooltips: qualquer elemento com title (ou data-tip) mostra um pequeno pop-up estilizado ao passar o mouse ──
let tipEl: HTMLElement | null = null, tipTimer: any, tipFor: Element | null = null
function hideTip() { clearTimeout(tipTimer); tipEl?.classList.remove('show'); tipFor = null }
function showTip(el: Element) {
  const text = el.getAttribute('data-tip')
  if (!text || !document.contains(el)) return
  tipEl ||= document.body.appendChild(h('div', { class: 'tip', role: 'tooltip' }))
  tipEl.textContent = text
  tipEl.classList.add('show')
  const r = el.getBoundingClientRect(), tr = tipEl.getBoundingClientRect()
  let top = r.bottom + 6, left = r.left + r.width / 2 - tr.width / 2
  // na barra de status e na parte de baixo da tela, abre para cima; na barra lateral de atividades, à direita
  if (top + tr.height > innerHeight - 4) top = r.top - tr.height - 6
  if (el.closest('.activity')) { top = r.top + r.height / 2 - tr.height / 2; left = r.right + 8 }
  tipEl.style.top = `${Math.max(4, top)}px`
  tipEl.style.left = `${Math.max(4, Math.min(left, innerWidth - tr.width - 4))}px`
}
export function initTooltips() {
  document.addEventListener('mouseover', e => {
    let el = (e.target as Element).closest?.('[title],[data-tip]')
    if (!el || el.closest('.monaco-editor .view-lines')) return
    if (el.hasAttribute('title')) {  // troca o tooltip nativo pelo nosso
      const tt = el.getAttribute('title')!
      el.removeAttribute('title')
      if (tt) el.setAttribute('data-tip', tt)
    }
    if (el === tipFor) return
    hideTip()
    tipFor = el
    tipTimer = setTimeout(() => tipFor === el && showTip(el!), tipEl?.classList.contains('show') ? 0 : 450)
  }, true)
  document.addEventListener('mouseout', e => {
    if (tipFor && !(tipFor as Element).contains(e.relatedTarget as Node)) hideTip()
  }, true)
  for (const ev of ['mousedown', 'keydown', 'wheel', 'blur']) window.addEventListener(ev, hideTip, true)
}
