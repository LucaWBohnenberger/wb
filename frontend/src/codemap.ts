// Mapa do código compacto (substitui o minimapa do Monaco no editor de arquivos).
// O minimapa do Monaco usa no mínimo 1–2 px por linha e rola em arquivos grandes; este desenha o arquivo INTEIRO na
// altura do painel: até 3 px por linha em arquivos curtos e, em arquivos longos, várias linhas por pixel — 10 mil linhas
// cabem sem rolar. Cada linha vira uma barra (da indentação ao fim do texto); definições (def/function/class/…) e
// títulos ficam em destaque, comentários apagados; erros/avisos aparecem na borda direita; a faixa clara é a parte
// visível. Clique ou arraste para navegar, roda do mouse rola o editor.
import { monaco } from './monaco'
import { h } from './ui'
import { t } from './i18n'

const W = 72            // largura em px CSS
const MAX_COL = 120     // colunas representadas na largura
const MAX_ROW = 3       // px por linha em arquivos curtos

type Kind = 0 | 1 | 2   // 0 código, 1 comentário, 2 definição/título
type LineInfo = { ind: Uint16Array, len: Uint16Array, kind: Uint8Array, n: number }

const DEF: Record<string, RegExp> = {
  python: /^\s*(async\s+def|def|class)\s/,
  julia: /^\s*(function|macro|struct|mutable\s+struct|module|abstract\s+type)\s|^\s*@testset\b|^\s*\w[\w.!]*\(.*\)\s*=[^=]/,
  javascript: /^\s*(export\s+)?(async\s+)?(function|class)\s/, typescript: /^\s*(export\s+)?(async\s+)?(function|class|interface|type|enum)\s/,
  rust: /^\s*(pub\s+)?(fn|struct|enum|impl|trait|mod)\s/, cpp: /^\w.*\)\s*\{?\s*$/, c: /^\w.*\)\s*\{?\s*$/,
  markdown: /^#{1,6}\s/, latex: /^\s*\\(part|chapter|section|subsection|subsubsection)\*?\{/,
  r: /<-\s*function\b/, shell: /^\s*(function\s+\w+|\w+\s*\(\)\s*\{)/,
}
const COMMENT: Record<string, RegExp> = {
  python: /^\s*#/, julia: /^\s*#/, shell: /^\s*#/, r: /^\s*#/, yaml: /^\s*#/, toml: /^\s*#/, latex: /^\s*%/, sql: /^\s*--/,
  javascript: /^\s*(\/\/|\/\*|\*)/, typescript: /^\s*(\/\/|\/\*|\*)/, c: /^\s*(\/\/|\/\*|\*)/, cpp: /^\s*(\/\/|\/\*|\*)/, rust: /^\s*\/\//,
}

export class CodeMap {
  el: HTMLCanvasElement
  private info: LineInfo | null = null
  private raf = 0
  private dirtyLines = true
  private drag = false
  private subs: monaco.IDisposable[] = []
  enabled = true

  constructor(private ed: monaco.editor.IStandaloneCodeEditor, after: HTMLElement) {
    this.el = h('canvas', { class: 'codemap' }) as HTMLCanvasElement
    after.after(this.el)
    const redraw = (lines = false) => { if (lines) this.dirtyLines = true; this.schedule() }
    this.subs.push(
      ed.onDidChangeModel(() => redraw(true)),
      ed.onDidChangeModelContent(() => redraw(true)),
      ed.onDidChangeModelLanguage(() => redraw(true)),
      ed.onDidScrollChange(() => redraw()),
      ed.onDidChangeCursorPosition(() => redraw()),
      ed.onDidLayoutChange(() => redraw()),
      monaco.editor.onDidChangeMarkers(uris => { const m = ed.getModel(); if (m && uris.some(u => u.toString() === m.uri.toString())) redraw() }),
    )
    new ResizeObserver(() => redraw()).observe(this.el)
    const go = (e: MouseEvent) => {
      const line = this.lineAt(e.offsetY)
      const top = this.ed.getTopForLineNumber(line) - this.ed.getLayoutInfo().height / 2
      this.ed.setScrollTop(Math.max(0, top))
    }
    this.el.addEventListener('mousedown', e => {
      if (e.button !== 0) return
      e.preventDefault(); this.drag = true; go(e)
      const move = (ev: MouseEvent) => { if (this.drag) go({ offsetY: ev.clientY - this.el.getBoundingClientRect().top } as MouseEvent) }
      const up = () => { this.drag = false; removeEventListener('mousemove', move); removeEventListener('mouseup', up); this.ed.focus() }
      addEventListener('mousemove', move); addEventListener('mouseup', up)
    })
    this.el.addEventListener('wheel', e => { e.preventDefault(); this.ed.setScrollTop(this.ed.getScrollTop() + e.deltaY) }, { passive: false })
    this.el.addEventListener('mousemove', e => { if (this.info) this.el.title = t('Linha {n} de {total} — clique ou arraste para ir', { n: this.lineAt(e.offsetY), total: this.info.n }) })
  }

  setEnabled(on: boolean) { this.enabled = on; this.el.style.display = on ? '' : 'none'; if (on) { this.dirtyLines = true; this.schedule() } }

  /** px CSS por linha */
  private rowH() {
    const n = this.info?.n || 1
    return Math.min(MAX_ROW, this.el.clientHeight / n)
  }
  private lineAt(y: number) {
    const n = this.info?.n || 1
    return Math.max(1, Math.min(n, Math.floor(y / this.rowH()) + 1))
  }

  private schedule() {
    if (!this.enabled || this.raf) return
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.draw() })
  }

  private scan() {
    const m = this.ed.getModel()
    if (!m) { this.info = null; return }
    const n = m.getLineCount(), lang = m.getLanguageId()
    const ind = new Uint16Array(n), len = new Uint16Array(n), kind = new Uint8Array(n)
    const def = DEF[lang], com = COMMENT[lang], tab = m.getOptions().tabSize
    for (let i = 0; i < n; i++) {
      const s = m.getLineContent(i + 1)
      let col = 0, j = 0
      for (; j < s.length; j++) { const c = s.charCodeAt(j); if (c === 32) col++; else if (c === 9) col += tab; else break }
      if (j === s.length) continue    // linha vazia
      ind[i] = Math.min(col, MAX_COL)
      len[i] = Math.min(col + s.length - j, MAX_COL)
      kind[i] = (def && def.test(s) ? 2 : com && com.test(s) ? 1 : 0) as Kind
    }
    this.info = { ind, len, kind, n }
  }

  private draw() {
    if (this.dirtyLines) { this.scan(); this.dirtyLines = false }
    const cv = this.el, dpr = devicePixelRatio || 1
    const cssH = cv.clientHeight, cssW = cv.clientWidth || W
    if (!cssH) return
    if (cv.width !== Math.round(cssW * dpr) || cv.height !== Math.round(cssH * dpr)) { cv.width = Math.round(cssW * dpr); cv.height = Math.round(cssH * dpr) }
    const g = cv.getContext('2d')!
    g.setTransform(1, 0, 0, 1, 0, 0)
    g.clearRect(0, 0, cv.width, cv.height)
    const info = this.info
    if (!info) return
    const rowPx = this.rowH() * dpr                       // px de dispositivo por linha
    const colPx = (cv.width - 6 * dpr) / MAX_COL
    const COLORS = ['rgba(190,180,215,', 'rgba(120,130,140,', 'rgba(195,141,240,']

    if (rowPx >= 1) {
      // até ~3 px por linha: uma barra por linha (com 1 px de respiro quando dá)
      const bh = rowPx >= 2.5 ? rowPx - 1 : rowPx
      for (let i = 0; i < info.n; i++) {
        if (!info.len[i]) continue
        g.fillStyle = COLORS[info.kind[i]] + (info.kind[i] === 2 ? '0.95)' : info.kind[i] === 1 ? '0.45)' : '0.55)')
        g.fillRect(2 * dpr + info.ind[i] * colPx, i * rowPx, Math.max(dpr, (info.len[i] - info.ind[i]) * colPx), bh)
      }
    } else {
      // várias linhas por pixel: agrega cada faixa de pixel (menor indentação, maior comprimento, densidade)
      const rows = cv.height, per = info.n / rows
      for (let r = 0; r < rows; r++) {
        const a = Math.floor(r * per), b = Math.min(info.n, Math.floor((r + 1) * per) || a + 1)
        let mi = MAX_COL, ml = 0, filled = 0, k = 0
        for (let i = a; i < b; i++) {
          if (!info.len[i]) continue
          filled++
          if (info.ind[i] < mi) mi = info.ind[i]
          if (info.len[i] > ml) ml = info.len[i]
          if (info.kind[i] === 2) k = 2; else if (info.kind[i] === 1 && k === 0 && filled === 1) k = 1
        }
        if (!filled) continue
        const dens = filled / Math.max(1, b - a)
        const base = k === 1 ? 1 : 0
        g.fillStyle = COLORS[base] + (0.25 + 0.4 * dens).toFixed(2) + ')'
        g.fillRect(2 * dpr + mi * colPx, r, Math.max(dpr, (ml - mi) * colPx), 1)
        if (k === 2) { g.fillStyle = COLORS[2] + '0.9)'; g.fillRect(0, r, 2 * dpr, 1) }   // definição: marca na borda esquerda
      }
    }

    const yOf = (line: number) => (line - 1) * rowPx
    // parte visível
    const vr = this.ed.getVisibleRanges()
    if (vr.length) {
      const y0 = yOf(vr[0].startLineNumber), y1 = yOf(vr[vr.length - 1].endLineNumber + 1)
      const hh = Math.max(6 * dpr, y1 - y0)
      g.fillStyle = 'rgba(195,141,240,0.13)'; g.fillRect(0, y0, cv.width, hh)
      g.fillStyle = 'rgba(195,141,240,0.45)'; g.fillRect(0, y0, cv.width, dpr); g.fillRect(0, y0 + hh - dpr, cv.width, dpr)
    }
    // linha do cursor
    const pos = this.ed.getPosition()
    if (pos) { g.fillStyle = 'rgba(255,154,107,0.9)'; g.fillRect(0, yOf(pos.lineNumber), cv.width, Math.max(dpr, Math.min(2 * dpr, rowPx))) }
    // erros e avisos na borda direita
    const m = this.ed.getModel()
    if (m) {
      const S = monaco.MarkerSeverity
      for (const mk of monaco.editor.getModelMarkers({ resource: m.uri })) {
        if (mk.severity < S.Warning) continue
        g.fillStyle = mk.severity === S.Error ? '#f07178' : '#f2c773'
        g.fillRect(cv.width - 4 * dpr, yOf(mk.startLineNumber), 4 * dpr, Math.max(2 * dpr, (mk.endLineNumber - mk.startLineNumber + 1) * rowPx))
      }
    }
  }

  dispose() { this.subs.forEach(s => s.dispose()); this.el.remove() }
}
