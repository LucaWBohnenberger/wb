// Visualizações interativas geradas pelo Claude (HTML: gráficos, diagramas, animações, mini-experiências).
// Sempre num iframe em sandbox SEM allow-same-origin: o HTML roda isolado e não acessa a API do WB.
import { t } from './i18n'
import { h, ibtn, api, qs, toast, basename, events } from './ui'
import { editors, type Tab } from './editors'
import { app } from './state'

const BASE = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{color-scheme:dark}html,body{margin:0;background:#1d1b26;color:#e2dff0;font:14px/1.5 Inter,'Segoe UI',Ubuntu,system-ui,sans-serif}
body{padding:12px}a{color:#c38df0}button,input,select{font:inherit}</style>`
// informa a altura do documento ao WB (para o iframe do chat crescer junto com o conteúdo)
const SIZER = `<script>(()=>{const s=()=>parent.postMessage({wbVisualHeight:Math.ceil(document.documentElement.scrollHeight)},'*');
addEventListener('load',s);new ResizeObserver(s).observe(document.documentElement);setTimeout(s,50)})()</script>`

function wrap(html: string) {
  const doc = /<html[\s>]/i.test(html) ? html : `<!doctype html><html><head>${BASE}</head><body>${html}</body></html>`
  return doc.replace(/<head([^>]*)>/i, `<head$1>${BASE}`).replace(/<\/body>/i, SIZER + '</body>') + (/<\/body>/i.test(doc) ? '' : SIZER)
}

export function visualFrame(html: string, autoHeight = false): HTMLIFrameElement {
  const f = h('iframe', { class: 'visual-frame', sandbox: 'allow-scripts allow-popups allow-modals allow-forms allow-pointer-lock allow-downloads' }) as HTMLIFrameElement
  f.srcdoc = wrap(html)
  if (autoHeight) {
    const on = (e: MessageEvent) => {
      if (!f.isConnected) { removeEventListener('message', on); return }
      if (e.source === f.contentWindow && typeof e.data?.wbVisualHeight === 'number') f.style.height = Math.min(Math.max(e.data.wbVisualHeight, 80), 640) + 'px'
    }
    addEventListener('message', on)
  }
  return f
}

const titleOf = (html: string, fallback: string) => (html.match(/<title>([^<]{1,80})<\/title>/i)?.[1] || fallback).trim()

/** Abre (ou atualiza) uma aba com a visualização. `path` = arquivo .html; `html` = conteúdo em memória. */
export async function openVisual(o: { path?: string, html?: string, title?: string }) {
  let html = o.html
  if (o.path && html == null) {
    const r = await api('/api/file?' + qs({ path: o.path }))
    if (r.error) { toast(r.error, 'err'); return }
    html = r.text as string
  }
  const id = 'visual:' + (o.path || Math.random().toString(36).slice(2))
  const title = '◈ ' + (o.title || titleOf(html!, o.path ? basename(o.path).replace(/\.html?$/, '') : t('Visualização')))
  const old = editors.tabs.find(x => x.id === id)
  const frameHost = h('div', { class: 'visual-host' })
  const render = (src: string) => frameHost.replaceChildren(visualFrame(src))
  render(html!)
  const bar = h('div', { class: 'breadcrumbs' }, h('span', null, title.slice(2)),
    h('div', { class: 'actions' },
      ibtn('refresh', t('Recarregar'), () => (o.path ? openVisual({ path: o.path }) : render(html!))),
      o.path ? ibtn('code', t('Ver código-fonte'), () => editors.open(o.path!, { preview: false })) : null,
      ibtn('save', t('Salvar no projeto…'), () => saveToProject(html!, title.slice(2)))))
  if (old) {
    old.pane.replaceChildren(bar, frameHost)
    old.title = title
    editors.activate(old)
    editors.renderTabs()
    return
  }
  const tab: Tab = { id, kind: 'visual', title, path: undefined, pane: h('div', { class: 'pane' }, bar, frameHost) }
  editors.add(tab)
}

async function saveToProject(html: string, name: string) {
  const { prompt } = await import('./ui')
  const p = await prompt(t('Salvar visualização como'), `${app.folder}/visuals/${name.replace(/[^\w\-]+/g, '_').toLowerCase() || 'visual'}.html`)
  if (!p) return
  await api('/api/file', { path: p, text: html })
  events.emit('fs-changed')
  toast(t('Salvo em {path}', { path: p }), 'ok')
}
