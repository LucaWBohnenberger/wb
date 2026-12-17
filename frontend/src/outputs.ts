// Renderização das saídas do Jupyter (notebook e console).
import { t } from './i18n'
import { AnsiUp } from 'ansi_up'
import { h, icon, events, escapeHtml } from './ui'
import { renderMarkdown, renderLatex } from './markdown'

const ansi = new AnsiUp()
ansi.use_classes = false
ansi.escape_html = true
// paleta legível em fundo escuro (a padrão do ansi_up usa vermelho/azul escuros demais)
{
  const pal: [number, number, number][][] = [
    [[40, 38, 52], [255, 107, 107], [126, 214, 140], [255, 207, 107], [122, 162, 247], [195, 141, 240], [102, 217, 222], [220, 220, 230]],
    [[120, 116, 140], [255, 140, 140], [160, 232, 170], [255, 224, 150], [150, 186, 255], [215, 175, 250], [140, 232, 236], [255, 255, 255]],
  ]
  const a = ansi as any
  pal.forEach((row, i) => row.forEach((rgb, j) => { a.ansi_colors[i][j].rgb = rgb }))
  // palette_256 guarda os 16 primeiros como cópias: refaz
  for (let k = 0; k < 16; k++) a.palette_256[k] = a.ansi_colors[k >> 3][k & 7]
}
// remove hyperlinks de terminal (OSC 8, usados pelo Julia) e outras sequências OSC que o ansi_up não entende
const toHtml = (t: string) => ansi.ansi_to_html(t.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, ''))

export const join = (v: any) => Array.isArray(v) ? v.join('') : (v ?? '')

/** aplica \r (barras de progresso como tqdm) e \b */
function applyControl(text: string) {
  if (!/[\r\b]/.test(text)) return text
  return text.split('\n').map(line => {
    if (line.includes('\r')) {
      const parts = line.split('\r')
      // "abc\r" no fim de uma linha ainda não sobrescrita: mantém o último trecho não vazio
      let last = parts.pop()!
      while (!last && parts.length) last = parts.pop()!
      line = last
    }
    while (/[^\b]\b/.test(line)) line = line.replace(/[^\b]\b/, '')
    return line
  }).join('\n')
}

export class OutputArea {
  el: HTMLElement
  outputs: any[] = []
  private lastStream: { name: string, el: HTMLElement, idx: number } | null = null
  private pendingClear = false
  private displays = new Map<string, HTMLElement[]>()

  /** código que gerou a saída (para o "Explicar erro"); definido por quem usa a área de saídas */
  codeContext?: () => string
  constructor(cls = 'outputs') { this.el = h('div', { class: cls }) }

  clear() {
    this.outputs = []
    this.el.replaceChildren()
    this.lastStream = null
    this.displays.clear()
    this.pendingClear = false
  }

  load(outputs: any[]) { this.clear(); for (const o of outputs || []) this.add(o) }

  /** recebe uma mensagem iopub do kernel */
  handle(msg_type: string, c: any) {
    if (msg_type === 'clear_output') { if (c.wait) this.pendingClear = true; else this.clear(); return }
    if (this.pendingClear) this.clear()
    if (msg_type === 'stream') this.add({ output_type: 'stream', name: c.name, text: c.text })
    else if (msg_type === 'execute_result') this.add({ output_type: 'execute_result', data: c.data, metadata: c.metadata || {}, execution_count: c.execution_count })
    else if (msg_type === 'display_data') this.add({ output_type: 'display_data', data: c.data, metadata: c.metadata || {}, transient: c.transient })
    else if (msg_type === 'update_display_data') {
      const id = c.transient?.display_id
      for (const el of this.displays.get(id) || []) el.replaceChildren(renderData(c.data, c.metadata))
      for (const o of this.outputs) if (o.transient?.display_id === id) o.data = c.data
    } else if (msg_type === 'error') this.add({ output_type: 'error', ename: c.ename, evalue: c.evalue, traceback: c.traceback })
  }

  add(o: any) {
    if (o.output_type === 'stream') {
      const text = join(o.text)
      if (this.lastStream && this.lastStream.name === o.name && this.el.lastElementChild === this.lastStream.el) {
        const prev = this.outputs[this.lastStream.idx]
        let full = prev.text + text
        if (full.length > 2_000_000) full = '…(' + t('saída truncada') + ')…\n' + full.slice(-1_000_000)
        prev.text = full
        this.lastStream.el.innerHTML = toHtml(applyControl(full))
        return
      }
      const el = h('pre', { class: 'out-stream ' + o.name })
      el.innerHTML = toHtml(applyControl(text))
      this.outputs.push({ output_type: 'stream', name: o.name, text })
      this.lastStream = { name: o.name, el, idx: this.outputs.length - 1 }
      this.el.append(el)
      return
    }
    this.lastStream = null
    this.outputs.push(o)
    if (o.output_type === 'error') {
      const el = h('pre', { class: 'out-error' })
      const tb = (o.traceback || []).join('\n') || `${o.ename}: ${o.evalue}`
      el.innerHTML = toHtml(tb)
      const plain = tb.replace(/\x1b\[[0-9;]*m/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
      const bar = h('div', { class: 'err-actions' },
        h('button', { class: 'btn sm claude-explain', title: t('Envia o erro e o código da célula para o Claude explicar e sugerir a correção'),
          onclick: () => events.emit('explain-error', { traceback: plain, ename: o.ename, evalue: o.evalue, code: this.codeContext?.() }) },
          icon('sparkle', 'icon xs'), t('Explicar erro')),
        h('button', { class: 'btn sm ghost', title: t('Copiar o erro'), onclick: () => navigator.clipboard.writeText(plain) }, icon('copy', 'icon xs')))
      this.el.append(h('div', { class: 'out-error-wrap' }, el, bar))
      return
    }
    const wrap = h('div', { class: 'out-data' }, renderData(o.data || {}, o.metadata || {}))
    const id = o.transient?.display_id
    if (id) (this.displays.get(id) || this.displays.set(id, []).get(id)!).push(wrap)
    this.el.append(wrap)
  }

  /** saídas no formato nbformat (para salvar) */
  toJSON() {
    return this.outputs.map(o => {
      if (o.output_type === 'stream') return { output_type: 'stream', name: o.name, text: splitLines(o.text) }
      if (o.output_type === 'error') return { output_type: 'error', ename: o.ename, evalue: o.evalue, traceback: o.traceback || [] }
      const data: any = {}
      for (const [k, v] of Object.entries(o.data || {})) data[k] = typeof v === 'string' && !k.startsWith('image/png') && !k.startsWith('image/jpeg') && !k.includes('json') ? splitLines(v) : v
      const out: any = { output_type: o.output_type, data, metadata: o.metadata || {} }
      if (o.output_type === 'execute_result') out.execution_count = o.execution_count ?? null
      return out
    })
  }
  get text() {
    return this.outputs.map(o => o.output_type === 'stream' ? o.text : o.output_type === 'error' ? `${o.ename}: ${o.evalue}` : join(o.data?.['text/plain'] || '')).join('\n')
  }
}

export function splitLines(s: string): string[] {
  const parts = s.split('\n')
  return parts.map((p, i) => i < parts.length - 1 ? p + '\n' : p).filter(p => p !== '')
}

const ORDER = ['application/vnd.jupyter.widget-view+json', 'text/html', 'image/svg+xml', 'image/png', 'image/jpeg', 'image/gif', 'text/markdown', 'text/latex', 'application/json', 'text/plain']

export function renderData(data: any, metadata: any = {}): Node {
  const mime = ORDER.find(m => m in data) || Object.keys(data)[0]
  const v = join(data[mime])
  switch (mime) {
    case 'application/vnd.jupyter.widget-view+json':
      return h('pre', { class: 'out-stream' }, data['text/plain'] ? join(data['text/plain']) : '[' + t('widget interativo — não suportado; use display() com HTML/imagens') + ']')
    case 'text/html': {
      if (/<script[\s>]/i.test(v) || /require\.config|plotly|bokeh|vega/i.test(v)) return htmlFrame(v)
      const d = h('div', { class: 'out-html' })
      d.innerHTML = v
      return d
    }
    case 'image/svg+xml': { const d = h('div', { class: 'out-img svg' }); d.innerHTML = v; return d }
    case 'image/png': case 'image/jpeg': case 'image/gif': {
      const md = metadata?.[mime] || {}
      const img = h('img', { class: 'out-img', src: `data:${mime};base64,${v.replace(/\s/g, '')}` }) as HTMLImageElement
      if (md.width) img.style.width = md.width + 'px'
      if (metadata?.needs_background === 'light' || true) img.style.background = '#fff'
      return img
    }
    case 'text/markdown': { const d = h('div', { class: 'out-md md-cell' }); d.innerHTML = renderMarkdown(v); return d }
    case 'text/latex': { const d = h('div', { class: 'out-md' }); d.innerHTML = renderLatex(v); return d }
    case 'application/json': return h('pre', { class: 'out-stream' }, JSON.stringify(data[mime], null, 2))
    default: {
      const el = h('pre', { class: 'out-stream' })
      el.innerHTML = ansi.ansi_to_html(v)
      return el
    }
  }
}

function htmlFrame(html: string) {
  const f = h('iframe', { class: 'out-frame', sandbox: 'allow-scripts allow-popups allow-forms' }) as HTMLIFrameElement
  const id = Math.random().toString(36).slice(2)
  f.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font-family:sans-serif}</style></head><body>${html}
<script>(function(){function s(){parent.postMessage({wbFrame:'${id}',h:document.documentElement.scrollHeight},'*')}
new ResizeObserver(s).observe(document.body);addEventListener('load',s);setTimeout(s,300);setTimeout(s,1500)})()</script></body></html>`
  addEventListener('message', function on(e) {
    if (e.data?.wbFrame === id) f.style.height = Math.min(e.data.h + 4, 1400) + 'px'
    if (!f.isConnected) removeEventListener('message', on)
  })
  f.style.height = '360px'
  return f
}
export { escapeHtml }
