// Rastreador: execução passo a passo de Python e Julia, estilo Python Tutor. Mostra cada linha executada, o que ela mudou
// (antes → depois), a pilha de chamadas e a "história" de uma variável: onde nasceu, por quais funções passou,
// o que cada operação fez com ela. O código roda num processo Python separado (POST /api/trace), não no kernel.
import './tracer.css'
import { t } from './i18n'
import { monaco, baseOptions } from './monaco'
import { h, icon, ibtn, api, toast, basename } from './ui'
import { editors, type Tab } from './editors'
import { app } from './state'

type Val = { repr?: string, type?: string, shape?: (number | string)[], dtype?: string, len?: number, device?: string }
type Kind = 'arg' | 'pre' | 'new' | 'set' | 'mut' | 'del'
type Change = Val & { name: string, kind: Kind, before?: string }
type Step = {
  i: number, event: 'call' | 'line' | 'return' | 'exception', file: string, line: number, fn: string, depth: number, fid: number,
  src: string, changes?: Change[], parent?: number, caller_line?: number, caller_file?: string, passed?: Record<string, string>,
  ret?: Val, ret_from?: string, exc?: string, unwound?: boolean, resume?: boolean, yielded?: boolean, stdout?: string, stderr?: string,
}
type Result = {
  steps: Step[], files: Record<string, string>, truncated?: false | 'passos' | 'tempo', error?: string, stdout?: string, stderr?: string,
  target?: string, python?: string, julia?: string, language?: 'python' | 'julia', cwd?: string, prelude_failed?: boolean
}
type Req = { path?: string, code?: string, prelude?: string, cwd?: string, notebook_path?: string, root?: string, language?: 'python' | 'julia' }
type FrameInfo = { fid: number, fn: string, file: string, parent?: number, callerLine?: number, callerFile?: string, callStep: number }
type StoryEntry = { step: number, kind: string, label: string, val?: Val, before?: string, sub?: string }

const KIND_LABEL = (): Record<string, string> => ({
  new: t('criada'), set: t('alterada'), mut: t('modificada'), del: t('apagada'), arg: t('argumento'), pre: t('já existia'),
  pass: t('passada para'), ret: t('devolvida'), recv: t('recebeu'), call: t('chamada'), exc: t('erro'), yield: t('entregou'),
})

/** Abre o rastreador para um script .py (executado inteiro, cwd = pasta do script). */
export function traceFile(path: string, follow?: string) {
  return openTrace({ path, root: app.folder || undefined, language: path.endsWith('.jl') ? 'julia' : 'python' }, basename(path), follow)
}

/** Rastreia um trecho de código (ex.: célula de notebook). `prelude` = código das células anteriores, executado antes
 *  sem rastreamento, para que as dependências existam. Roda num processo separado (não no kernel). */
export function traceCode(code: string, opts: { prelude?: string, title?: string, follow?: string, cwd?: string, language?: 'python' | 'julia' } = {}) {
  return openTrace({ code, prelude: opts.prelude || undefined, cwd: opts.cwd, root: app.folder || undefined, language: opts.language || 'python' }, opts.title || t('Célula'), opts.follow)
}

let seq = 0
async function openTrace(req: Req, title: string, follow?: string) {
  const id = 'trace:' + (req.path || 'code-' + (++seq))
  const old = editors.tabs.find(x => x.id === id)
  if (old) await editors.close(old, true)
  const pane = h('div', { class: 'pane tr-pane', tabindex: '0' })
  let view: TraceView | null = null
  const tab: Tab = {
    id, kind: 'trace', title: '⟳ ' + title, desc: t('Rastreador'), pane,
    focus: () => view ? view.focus() : pane.focus(),
    dispose: () => view?.dispose(),
  }
  const run = async () => {
    view?.dispose(); view = null
    pane.replaceChildren(h('div', { class: 'tr-state' },
      h('div', { class: 'tr-spin' }, icon('loading', 'icon spin')),
      h('div', { class: 'tr-state-title' }, t('Executando passo a passo…')),
      h('div', { class: 'tr-state-sub' }, req.language === 'julia'
        ? t('O código roda num processo Julia separado, com o interpretador do depurador (JuliaInterpreter) — o kernel e os seus dados não são alterados. A primeira vez pode levar alguns segundos a mais.')
        : t('O código roda num processo Python separado — o kernel e os seus dados não são alterados.'))))
    let r: Result
    try { r = await api('/api/trace', req) }
    catch (e: any) { r = { steps: [], files: {}, error: String(e?.message || e) } }
    if (!editors.tabs.includes(tab)) return  // aba fechada enquanto rodava
    if (!r.steps?.length) { pane.replaceChildren(emptyState(r, run)); return }
    view = new TraceView(pane, r, req, title, follow, run)
    view.focus()
  }
  editors.add(tab)
  await run()
}

function emptyState(r: Result, rerun: () => void) {
  const title = r.prelude_failed ? t('As células anteriores falharam')
    : r.error ? t('Não foi possível rastrear') : t('Nada foi executado')
  const sub = r.prelude_failed ? t('O rastreador re-executa as células anteriores num processo separado antes desta; uma delas deu erro.')
    : r.error ? t('O código terminou antes de executar qualquer linha.') : t('O código não tem linhas executáveis.')
  return h('div', { class: 'tr-state' },
    h('div', { class: 'tr-state-icon' }, icon(r.error ? 'error' : 'info', 'icon')),
    h('div', { class: 'tr-state-title' }, title),
    h('div', { class: 'tr-state-sub' }, sub),
    r.error ? h('pre', { class: 'tr-errbox' }, r.error) : null,
    r.stdout ? h('pre', { class: 'tr-outbox' }, r.stdout.slice(-3000)) : null,
    h('button', { class: 'btn', onclick: rerun }, icon('refresh'), ' ', t('Rastrear de novo')))
}

// ── formatação ──
const shapeStr = (s: (number | string)[]) => `(${s.join(', ')}${s.length === 1 ? ',' : ''})`
function meta(v: Val): string {
  const p: string[] = []
  if (v.shape) p.push('shape ' + shapeStr(v.shape))
  if (v.dtype) p.push(v.dtype)
  if (v.device && v.device !== 'cpu') p.push(v.device)
  if (v.len != null && !v.shape && v.type !== 'int') p.push(`len ${v.len}`)
  return p.join(' · ')
}
const oneLine = (s = '', n = 90) => { const x = s.replace(/\s+/g, ' ').trim(); return x.length > n ? x.slice(0, n - 1) + '…' : x }
const fnLabel = (fn: string) => fn === '<module>' ? t('programa principal') : fn
const fileLabel = (f: string) => f === '<cell>' ? t('célula') : f === '<prelude>' ? t('células anteriores') : basename(f)

function valueEl(v: Val, cls = 'tr-val') {
  const m = meta(v)
  return h('span', { class: cls },
    h('code', { class: 'tr-repr' }, v.repr ?? ''),
    v.type || m ? h('span', { class: 'tr-meta' }, [v.type, m].filter(Boolean).join(' · ')) : null)
}

class TraceView {
  steps: Step[]
  frames = new Map<number, FrameInfo>()
  byFid = new Map<number, number[]>()
  names: string[] = []
  i = 0
  follow = ''
  story: StoryEntry[] = []
  timer = 0
  models = new Map<string, monaco.editor.ITextModel>()
  editor!: monaco.editor.IStandaloneCodeEditor
  decos!: monaco.editor.IEditorDecorationsCollection
  shownFile = ''
  // elementos
  slider!: HTMLInputElement
  counter!: HTMLElement
  playBtn!: HTMLButtonElement
  followIn!: HTMLInputElement
  fileLbl!: HTMLElement
  explain!: HTMLElement
  stackEl!: HTMLElement
  varsEl!: HTMLElement
  outEl!: HTMLElement
  storyHead!: HTMLElement
  storyList!: HTMLElement
  disposers: (() => void)[] = []

  constructor(public pane: HTMLElement, public r: Result, public req: Req, public title: string, follow: string | undefined, public rerun: () => void) {
    this.steps = r.steps
    for (const s of this.steps) {
      if (s.event === 'call' && !s.resume && !this.frames.has(s.fid))
        this.frames.set(s.fid, { fid: s.fid, fn: s.fn, file: s.file, parent: s.parent, callerLine: s.caller_line, callerFile: s.caller_file, callStep: s.i })
      let l = this.byFid.get(s.fid); if (!l) this.byFid.set(s.fid, l = []); l.push(s.i)
    }
    const names = new Set<string>()
    for (const s of this.steps) for (const c of s.changes || []) names.add(c.name)
    this.names = [...names].sort((a, b) => a.localeCompare(b))
    this.build()
    this.setFollow(follow || '', false)
    // começa no primeiro passo "de verdade" (o 0 é a entrada no programa)
    this.go(Math.min(1, this.steps.length - 1))
  }

  // ── montagem ──
  build() {
    const n = this.steps.length
    this.slider = h('input', { type: 'range', class: 'tr-slider', min: '0', max: String(n - 1), value: '0', oninput: () => this.go(+this.slider.value) }) as HTMLInputElement
    this.counter = h('span', { class: 'tr-counter' })
    this.playBtn = ibtn('play', t('Reproduzir automaticamente (Espaço)'), () => this.togglePlay(), 'ibtn tr-play')
    const dl = h('datalist', { id: 'tr-names-' + Math.random().toString(36).slice(2) }, this.names.map(x => h('option', { value: x })))
    this.followIn = h('input', { class: 'tr-follow-in', placeholder: t('nome da variável…'), list: dl.id, spellcheck: false,
      onchange: () => this.setFollow(this.followIn.value.trim()),
      onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') this.setFollow(this.followIn.value.trim()); if (e.key === 'Escape') { this.setFollow(''); this.pane.focus() } },
    }) as HTMLInputElement
    const btn = (label: string, title: string, fn: () => void) => h('button', { class: 'tr-btn', title, onclick: fn }, label)
    const bar = h('div', { class: 'tr-bar' },
      btn('⏮', t('Início (Home)'), () => this.go(0)),
      btn('◀', t('Passo anterior (←)'), () => this.go(this.i - 1)),
      this.playBtn,
      btn('▶', t('Próximo passo (→)'), () => this.go(this.i + 1)),
      btn('⏭', t('Fim (End)'), () => this.go(n - 1)),
      this.slider, this.counter,
      h('label', { class: 'tr-follow', title: t('Mostra toda a história de uma variável: onde nasceu, por quais funções passou e cada mudança') },
        icon('eye'), h('span', null, t('Seguir variável')), this.followIn, dl,
        ibtn('x', t('Parar de seguir'), () => this.setFollow(''))),
      h('span', { class: 'tr-sep' }),
      h('span', { class: 'tr-chip', title: this.r.language === 'julia'
        ? t('O código roda num processo Julia separado, com o JuliaInterpreter (o motor do depurador do Julia) — o kernel não é usado nem alterado. Só funções do seu código são abertas passo a passo; bibliotecas rodam compiladas.')
        : t('O código roda num processo Python separado — o kernel do notebook não é usado nem alterado. As células anteriores são re-executadas antes, sem rastreamento.') },
        icon('info'), t('processo separado')),
      ibtn('refresh', t('Rastrear de novo'), () => this.rerun()))

    const banners: HTMLElement[] = []
    if (this.r.truncated) banners.push(h('div', { class: 'tr-banner warn' }, icon('warning'),
      this.r.truncated === 'tempo' ? t('O rastreamento foi interrompido por tempo (limite de alguns segundos). Os passos abaixo mostram só o começo da execução.')
        : t('O rastreamento parou após {n} passos (limite). Os passos abaixo mostram só o começo da execução.', { n: this.steps.length })))
    if (this.r.error) {
      const det = h('details', { class: 'tr-banner err' }, h('summary', null, icon('error'), t('O programa terminou com erro — veja o último passo.')), h('pre', null, this.r.error))
      banners.push(det)
    }

    const edHost = h('div', { class: 'tr-editor' })
    this.fileLbl = h('span', { class: 'tr-file' })
    const center = h('div', { class: 'tr-center' },
      h('div', { class: 'tr-ed-head' }, icon('fileCode'), this.fileLbl, h('span', { class: 'tr-hint' }, t('clique numa linha para ir até ela'))),
      edHost)
    this.explain = h('div', { class: 'tr-explain' })
    this.stackEl = h('div', { class: 'tr-stack' })
    this.varsEl = h('div', { class: 'tr-vars' })
    this.outEl = h('pre', { class: 'tr-out' })
    const side = h('div', { class: 'tr-side' },
      this.explain,
      h('div', { class: 'tr-sec' }, t('Onde estamos (pilha de chamadas)')), this.stackEl,
      h('div', { class: 'tr-sec' }, t('Variáveis desta função')), this.varsEl,
      h('div', { class: 'tr-sec' }, t('Saída do programa até aqui')), this.outEl)
    this.storyHead = h('div', { class: 'tr-story-head' })
    this.storyList = h('div', { class: 'tr-story-list' })
    const story = h('div', { class: 'tr-story' }, this.storyHead, this.storyList)
    this.pane.replaceChildren(bar, ...banners, h('div', { class: 'tr-main' }, center, side), story)

    this.editor = monaco.editor.create(edHost, {
      ...baseOptions(app.settings), readOnly: true, domReadOnly: true, minimap: { enabled: false }, glyphMargin: false, folding: false,
      stickyScroll: { enabled: false }, renderLineHighlight: 'none', occurrencesHighlight: 'off', selectionHighlight: false,
      contextmenu: false, quickSuggestions: false, parameterHints: { enabled: false }, hover: { enabled: false }, wordWrap: 'off',
      lineNumbersMinChars: 3, scrollBeyondLastLine: false,
    } as any)
    this.decos = this.editor.createDecorationsCollection()
    this.disposers.push(() => this.editor.dispose())
    const md = this.editor.onMouseDown(e => {
      const ln = e.target.position?.lineNumber
      if (ln) this.runTo(this.shownFile, ln)
    })
    this.disposers.push(() => md.dispose())
    // teclado: ←/→ Home/End Espaço, mesmo com o foco no editor (fase de captura, antes do Monaco)
    const key = (e: KeyboardEvent) => {
      if (e.target === this.followIn || e.ctrlKey || e.metaKey || e.altKey) return
      const k = e.key
      let used = true
      if (k === 'ArrowRight') e.shiftKey ? this.jumpStory(1) : this.go(this.i + 1)
      else if (k === 'ArrowLeft') e.shiftKey ? this.jumpStory(-1) : this.go(this.i - 1)
      else if (k === 'Home') this.go(0)
      else if (k === 'End') this.go(this.steps.length - 1)
      else if (k === ' ') this.togglePlay()
      else used = false
      if (used) { e.preventDefault(); e.stopPropagation() }
    }
    this.pane.addEventListener('keydown', key, true)
    this.disposers.push(() => this.pane.removeEventListener('keydown', key, true))
  }

  focus() { this.editor?.focus() }

  dispose() {
    this.stop()
    for (const d of this.disposers.splice(0)) try { d() } catch { }
    for (const m of this.models.values()) m.dispose()
    this.models.clear()
  }

  model(file: string) {
    let m = this.models.get(file)
    if (!m) { m = monaco.editor.createModel(this.r.files[file] ?? '', this.r.language || 'python'); this.models.set(file, m) }
    return m
  }

  // ── navegação ──
  go(i: number) {
    i = Math.max(0, Math.min(this.steps.length - 1, i))
    this.i = i
    if (i === this.steps.length - 1) this.stop()
    this.slider.value = String(i)
    this.counter.textContent = t('passo {n} de {m}', { n: i + 1, m: this.steps.length })
    this.renderEditor()
    this.renderExplain()
    this.renderStack()
    this.renderVars()
    this.renderOut()
    this.markStory()
  }

  runTo(file: string, line: number) {
    const after = this.steps.find(s => s.i > this.i && s.file === file && s.line === line && s.event !== 'call')
    const any = after || this.steps.find(s => s.file === file && s.line === line && s.event !== 'call')
    if (any) this.go(any.i)
    else toast(t('Essa linha não foi executada.'), 'info', 2000)
  }

  togglePlay() { this.timer ? this.stop() : this.play() }
  play() {
    if (this.i >= this.steps.length - 1) this.go(0)
    this.timer = window.setInterval(() => this.go(this.i + 1), 650)
    this.playBtn.replaceChildren(icon('stop'))
    this.playBtn.title = t('Pausar (Espaço)')
  }
  stop() {
    if (!this.timer) return
    clearInterval(this.timer); this.timer = 0
    this.playBtn.replaceChildren(icon('play'))
    this.playBtn.title = t('Reproduzir automaticamente (Espaço)')
  }

  // ── editor: linha atual, linhas já executadas, texto "fantasma" com os valores ──
  renderEditor() {
    const s = this.steps[this.i]
    if (this.shownFile !== s.file) {
      this.shownFile = s.file
      this.editor.setModel(this.model(s.file))
      this.fileLbl.textContent = fileLabel(s.file)
      this.fileLbl.title = s.file
    }
    const m = this.editor.getModel()!
    const nLines = m.getLineCount()
    const L = Math.max(1, Math.min(nLines, s.line || 1))
    const done = new Set<number>()
    for (let k = 0; k < this.i; k++) { const x = this.steps[k]; if (x.file === s.file && x.event === 'line') done.add(x.line) }
    const d: monaco.editor.IModelDeltaDecoration[] = []
    for (const ln of done) if (ln !== L && ln <= nLines)
      d.push({ range: new monaco.Range(ln, 1, ln, 1), options: { isWholeLine: true, className: 'tr-done-line', linesDecorationsClassName: 'tr-done-gutter' } })
    const fr = this.frames.get(s.fid)
    if (fr?.callerLine && fr.callerFile === s.file && fr.callerLine !== L && fr.callerLine <= nLines)
      d.push({ range: new monaco.Range(fr.callerLine, 1, fr.callerLine, 1), options: { isWholeLine: true, className: 'tr-caller-line', linesDecorationsClassName: 'tr-caller-gutter' } })
    const bad = s.event === 'exception' || s.unwound
    d.push({ range: new monaco.Range(L, 1, L, 1), options: { isWholeLine: true, className: bad ? 'tr-exc-line' : 'tr-cur-line', linesDecorationsClassName: bad ? 'tr-exc-gutter' : 'tr-cur-gutter' } })
    const ghost = this.ghost(s)
    if (ghost) {
      const end = m.getLineMaxColumn(L)
      d.push({ range: new monaco.Range(L, end, L, end), options: { after: { content: '   ' + ghost, inlineClassName: bad ? 'tr-ghost err' : 'tr-ghost' } } })
    }
    if (fr?.callerLine && fr.callerFile === s.file && fr.callerLine !== L && fr.callerLine <= nLines) {
      const end = m.getLineMaxColumn(fr.callerLine)
      d.push({ range: new monaco.Range(fr.callerLine, end, fr.callerLine, end), options: { after: { content: '   ⤷ ' + t('chamou {fn} daqui', { fn: fnLabel(fr.fn) }), inlineClassName: 'tr-ghost dim' } } })
    }
    this.decos.set(d)
    this.editor.revealLineInCenterIfOutsideViewport(L, monaco.editor.ScrollType.Smooth)
  }

  ghost(s: Step): string {
    const part = (c: Change) => {
      const mt = meta(c)
      return c.kind === 'del' ? `del ${c.name}` : `${c.name} = ${oneLine(c.repr, 60)}${mt ? '  ' + mt : ''}`
    }
    let g = ''
    if (s.event === 'call') {
      if (s.resume) g = '↻ ' + t('continua de onde parou')
      else {
        const args = (s.changes || []).filter(c => c.kind === 'arg').map(c => `${c.name}=${oneLine(c.repr, 30)}`)
        g = s.fn === '<module>' ? '▶ ' + t('início') : `→ ${t('chamada')}: ${s.fn}(${args.join(', ')})`
      }
    } else if (s.event === 'return') {
      if (s.unwound) g = '✖ ' + t('interrompida pelo erro')
      else if (s.fn === '<module>') g = '■ ' + t('fim')
      else g = `↩ ${s.yielded ? t('entrega') : t('devolve')} ${oneLine(s.ret?.repr, 60)}${s.ret && meta(s.ret) ? '  ' + meta(s.ret) : ''}`
    } else if (s.event === 'exception') g = '⚠ ' + oneLine(s.exc, 100)
    else {
      const ch = (s.changes || []).filter(c => c.kind !== 'pre')
      if (ch.length) g = '→ ' + ch.map(part).join('   ·   ')
      else if (s.stdout) g = '→ ' + t('imprimiu') + ' ' + JSON.stringify(oneLine(s.stdout, 50))
    }
    return g.length > 220 ? g.slice(0, 219) + '…' : g
  }

  // ── painel direito ──
  renderExplain() {
    const s = this.steps[this.i]
    const fn = fnLabel(s.fn)
    const kids: any[] = []
    const line = h('span', { class: 'tr-ln' }, t('linha {n}', { n: s.line }))
    if (s.event === 'call') {
      if (s.fn === '<module>') kids.push(h('div', { class: 'tr-ex-title' }, '▶ ', t('Início da execução')))
      else if (s.resume) kids.push(h('div', { class: 'tr-ex-title' }, '↻ ', t('O gerador {fn} continua de onde parou', { fn })))
      else {
        kids.push(h('div', { class: 'tr-ex-title' }, '→ ', t('Entrou na função {fn}', { fn })))
        const args = (s.changes || []).filter(c => c.kind === 'arg')
        if (args.length) kids.push(h('div', { class: 'tr-ex-sub' }, t('recebendo:')),
          h('div', { class: 'tr-ex-list' }, args.map(c => h('div', { class: 'tr-ex-item' },
            h('b', { class: 'tr-name', onclick: () => this.setFollow(c.name) }, c.name),
            s.passed?.[c.name] ? h('span', { class: 'tr-from' }, t('(era “{v}” em quem chamou)', { v: s.passed[c.name] })) : null,
            ' = ', valueEl(c)))))
      }
    } else if (s.event === 'return') {
      if (s.unwound) kids.push(h('div', { class: 'tr-ex-title err' }, '✖ ', t('{fn} foi interrompida pelo erro', { fn })))
      else if (s.fn === '<module>') kids.push(h('div', { class: 'tr-ex-title' }, '■ ', t('Fim da execução')))
      else {
        kids.push(h('div', { class: 'tr-ex-title' }, '↩ ', s.yielded ? t('O gerador {fn} entregou um valor e pausou', { fn }) : t('A função {fn} terminou e devolveu:', { fn })))
        if (s.ret) kids.push(h('div', { class: 'tr-ex-list' }, h('div', { class: 'tr-ex-item' },
          s.ret_from ? h('span', { class: 'tr-from' }, t('(o valor de “{v}”)', { v: s.ret_from })) : null, valueEl(s.ret))))
      }
    } else {
      if (s.event === 'exception') kids.push(h('div', { class: 'tr-ex-title err' }, '⚠ ', t('Erro na {line}', { line: t('linha {n}', { n: s.line }) })),
        h('div', { class: 'tr-ex-err' }, s.exc || ''))
      else kids.push(h('div', { class: 'tr-ex-title' }, t('Executou a'), ' ', line, ' ', t('em'), ' ', h('b', null, fn)))
      kids.push(h('pre', { class: 'tr-ex-code' }, s.src))
      const ch = (s.changes || []).filter(c => c.kind !== 'pre')
      if (ch.length) kids.push(h('div', { class: 'tr-ex-sub' }, t('o que mudou:')),
        h('div', { class: 'tr-ex-list' }, ch.map(c => this.changeEl(c))))
      else if (s.event === 'line') kids.push(h('div', { class: 'tr-ex-sub dim' }, t('nenhuma variável mudou nesta linha')))
    }
    if (s.stdout) kids.push(h('div', { class: 'tr-ex-sub' }, t('imprimiu:')), h('pre', { class: 'tr-ex-out' }, s.stdout))
    if (s.stderr) kids.push(h('pre', { class: 'tr-ex-out err' }, s.stderr))
    this.explain.replaceChildren(...kids)
  }

  changeEl(c: Change) {
    const kl = KIND_LABEL()
    return h('div', { class: 'tr-ex-item' },
      h('span', { class: 'tr-badge k-' + c.kind }, kl[c.kind] || c.kind),
      h('b', { class: 'tr-name', onclick: () => this.setFollow(c.name), title: t('Seguir esta variável') }, c.name),
      c.kind === 'del' ? null : [' = ', valueEl(c)],
      c.before != null && c.kind !== 'del' ? h('div', { class: 'tr-before' }, t('antes:'), ' ', h('code', null, oneLine(c.before, 120))) : null)
  }

  stackAt(i: number): FrameInfo[] {
    const out: FrameInfo[] = []
    let f = this.frames.get(this.steps[i].fid)
    while (f) { out.unshift(f); f = f.parent != null ? this.frames.get(f.parent) : undefined }
    return out
  }

  renderStack() {
    const s = this.steps[this.i]
    const st = this.stackAt(this.i)
    const crumbs: any[] = []
    st.forEach((f, k) => {
      const next = st[k + 1]
      const ln = next ? next.callerLine : s.line
      if (k) crumbs.push(h('span', { class: 'tr-crumb-sep' }, '›'))
      crumbs.push(h('span', { class: 'tr-crumb' + (k === st.length - 1 ? ' on' : ''), title: t('Ir para a chamada de {fn}', { fn: fnLabel(f.fn) }), onclick: () => this.go(f.callStep) },
        fnLabel(f.fn), h('span', { class: 'tr-ln' }, ':' + (ln ?? '?'))))
    })
    this.stackEl.replaceChildren(...crumbs)
  }

  frameState(fid: number, upto: number) {
    const st = new Map<string, { c: Change, at: number }>()
    for (const k of this.byFid.get(fid) || []) {
      if (k > upto) break
      for (const c of this.steps[k].changes || []) c.kind === 'del' ? st.delete(c.name) : st.set(c.name, { c, at: k })
    }
    return st
  }

  renderVars() {
    const s = this.steps[this.i]
    const st = this.frameState(s.fid, this.i)
    if (!st.size) { this.varsEl.replaceChildren(h('div', { class: 'tr-empty' }, t('Nenhuma variável ainda.'))); return }
    const kl = KIND_LABEL()
    const rows = [...st.entries()].map(([name, { c, at }]) => {
      const now = at === this.i && c.kind !== 'pre'
      return h('div', { class: 'tr-var' + (now ? ' chg' : '') + (name === this.follow ? ' fol' : '') },
        h('div', { class: 'tr-var-head' },
          h('b', { class: 'tr-name', onclick: () => this.setFollow(name), title: t('Seguir esta variável') }, name),
          h('span', { class: 'tr-meta' }, [c.type, meta(c)].filter(Boolean).join(' · ')),
          now ? h('span', { class: 'tr-badge k-' + c.kind }, kl[c.kind]) : null),
        now && c.before != null
          ? h('div', { class: 'tr-var-ba' }, h('code', { class: 'old' }, oneLine(c.before, 80)), h('span', { class: 'arrow' }, '→'), h('code', null, c.repr))
          : h('code', { class: 'tr-repr' }, c.repr))
    })
    this.varsEl.replaceChildren(...rows)
  }

  renderOut() {
    let out = ''
    for (let k = 0; k <= this.i; k++) { const s = this.steps[k]; if (s.stdout) out += s.stdout; if (s.stderr) out += s.stderr }
    this.outEl.textContent = out ? out.slice(-4000) : ''
    this.outEl.classList.toggle('empty', !out)
    if (!out) this.outEl.textContent = t('(nada impresso ainda)')
    this.outEl.scrollTop = this.outEl.scrollHeight
  }

  // ── história da variável / linha do tempo das chamadas ──
  setFollow(name: string, render = true) {
    this.follow = name
    if (this.followIn && this.followIn.value !== name) this.followIn.value = name
    this.story = name ? this.buildStory(name) : this.buildCalls()
    this.renderStory()
    if (render) { this.renderVars(); this.markStory() }
  }

  buildStory(name: string): StoryEntry[] {
    const kl = KIND_LABEL()
    const tracked = new Set<string>()        // `${fid}:${nome}` — apelidos dentro de outras funções
    const awaiting = new Set<number>()       // frames que vão receber um valor devolvido que seguimos
    const out: StoryEntry[] = []
    const isT = (fid: number | undefined, n: string) => n === name || tracked.has(`${fid}:${n}`)
    for (const s of this.steps) {
      if (s.event === 'call' && !s.resume) {
        for (const [param, src] of Object.entries(s.passed || {})) {
          if (!isT(s.parent, src)) continue
          tracked.add(`${s.fid}:${param}`)
          const c = s.changes?.find(x => x.name === param)
          out.push({ step: s.i, kind: 'pass', label: `${kl.pass} ${fnLabel(s.fn)}()`, sub: param !== src ? t('dentro dela se chama “{p}”', { p: param }) : '', val: c })
        }
        for (const c of s.changes || []) if (c.kind === 'pre' && c.name === name) out.push({ step: s.i, kind: 'pre', label: kl.pre, val: c })
        continue
      }
      if (s.event === 'return' && !s.unwound && s.ret_from && isT(s.fid, s.ret_from)) {
        out.push({ step: s.i, kind: 'ret', label: `${kl.ret} ${t('por')} ${fnLabel(s.fn)}()`, val: s.ret })
        if (s.parent != null) awaiting.add(s.parent)
        continue
      }
      if (s.event === 'line' || s.event === 'exception') {
        const recv = awaiting.has(s.fid)
        if (recv) awaiting.delete(s.fid)
        for (const c of s.changes || []) {
          if (isT(s.fid, c.name)) out.push({ step: s.i, kind: c.kind, label: kl[c.kind] + (c.name !== name ? ` (${c.name})` : ''), val: c.kind === 'del' ? undefined : c, before: c.before })
          else if (recv && (c.kind === 'new' || c.kind === 'set')) {
            tracked.add(`${s.fid}:${c.name}`)
            out.push({ step: s.i, kind: 'recv', label: t('guardada em “{v}”', { v: c.name }), val: c })
          }
        }
        if (s.event === 'exception' && out.length && out[out.length - 1].step !== s.i && this.stepTouches(s, name, tracked))
          out.push({ step: s.i, kind: 'exc', label: kl.exc, sub: s.exc })
      }
    }
    return out
  }

  stepTouches(s: Step, name: string, tracked: Set<string>) {
    const ids = s.src.match(/[A-Za-z_]\w*/g) || []
    return ids.some(x => x === name || tracked.has(`${s.fid}:${x}`))
  }

  buildCalls(): StoryEntry[] {
    const out: StoryEntry[] = []
    for (const s of this.steps) {
      if (s.fn === '<module>' && s.event !== 'exception') continue
      if (s.event === 'call') {
        const args = (s.changes || []).filter(c => c.kind === 'arg').map(c => `${c.name}=${oneLine(c.repr, 24)}`).join(', ')
        out.push({ step: s.i, kind: 'call', label: s.resume ? `↻ ${s.fn}` : `→ ${s.fn}(${args})` })
      } else if (s.event === 'return') {
        out.push({ step: s.i, kind: s.unwound ? 'exc' : 'ret', label: s.unwound ? `✖ ${s.fn}` : `↩ ${s.fn}`, val: s.unwound ? undefined : s.ret })
      } else if (s.event === 'exception') out.push({ step: s.i, kind: 'exc', label: '⚠ ' + fnLabel(s.fn), sub: s.exc })
      if (out.length >= 3000) break
    }
    return out
  }

  renderStory() {
    const kl = KIND_LABEL()
    if (this.follow) {
      const fns = new Set(this.story.map(e => this.steps[e.step].fn).map(fnLabel))
      this.storyHead.replaceChildren(icon('eye'), h('b', null, t('História de “{v}”', { v: this.follow })),
        h('span', { class: 'tr-dim' }, this.story.length
          ? t('{n} eventos · passou por: {fns}', { n: this.story.length, fns: [...fns].join(' → ') })
          : ''),
        h('span', { class: 'tr-hint' }, t('Shift+← / Shift+→ pulam entre os eventos')))
    } else {
      this.storyHead.replaceChildren(icon('tree'), h('b', null, t('Chamadas de função')),
        h('span', { class: 'tr-dim' }, t('Digite um nome em “Seguir variável” (ou clique numa variável) para ver a história dela.')))
    }
    if (!this.story.length) {
      this.storyList.replaceChildren(h('div', { class: 'tr-empty' }, this.follow
        ? (this.names.includes(this.follow) ? t('A variável “{v}” não aparece em nenhum passo.', { v: this.follow }) : t('Nenhuma variável chamada “{v}” foi vista na execução.', { v: this.follow }))
        : t('Nenhuma função foi chamada — só o programa principal rodou.')))
      return
    }
    const rows = this.story.map(e => {
      const s = this.steps[e.step]
      const depth = this.follow ? 0 : Math.max(0, s.depth - 1)
      return h('div', { class: 'tr-entry k-' + e.kind, style: { paddingLeft: 10 + depth * 18 + 'px' }, 'data-step': String(e.step), onclick: () => this.go(e.step) },
        h('span', { class: 'tr-entry-step' }, '#' + (e.step + 1)),
        h('span', { class: 'tr-badge k-' + e.kind }, this.follow ? e.label : (e.kind === 'call' ? kl.call : e.kind === 'ret' ? kl.ret : kl.exc)),
        h('span', { class: 'tr-entry-where' }, fnLabel(s.fn), h('span', { class: 'tr-ln' }, ' · ' + t('linha {n}', { n: s.line }))),
        this.follow ? h('code', { class: 'tr-entry-src' }, s.src) : h('code', { class: 'tr-entry-src' }, e.label.replace(/^[→↩↻✖⚠] /, '')),
        e.val ? h('span', { class: 'tr-entry-val' }, '⇒ ', valueEl(e.val, 'tr-val inline')) : null,
        e.before != null && this.follow ? h('span', { class: 'tr-entry-before' }, t('antes:'), ' ', oneLine(e.before, 60)) : null,
        e.sub ? h('span', { class: 'tr-entry-sub' }, e.sub) : null)
    })
    this.storyList.replaceChildren(...rows)
    this.markStory()
  }

  markStory() {
    if (!this.storyList) return
    let cur: HTMLElement | null = null
    for (const el of this.storyList.children as any as HTMLElement[]) {
      const st = +(el.dataset.step ?? -1)
      el.classList.toggle('past', st <= this.i)
      el.classList.remove('on')
      if (st <= this.i) cur = el
    }
    if (cur) { cur.classList.add('on'); cur.scrollIntoView({ block: 'nearest' }) }
  }

  jumpStory(dir: 1 | -1) {
    const e = dir > 0 ? this.story.find(x => x.step > this.i) : [...this.story].reverse().find(x => x.step < this.i)
    if (e) this.go(e.step)
  }
}
