// Abrir pasta / arquivo / recentes / nova janela / clonar — no estilo do VS Code.
// Usa o diálogo nativo do sistema (zenity, via backend); sem ele, cai num navegador de pastas embutido.
import { t } from './i18n'
import { h, api, qs, icon, fileIcon, toast, prompt, quickPick, basename, dirname, events } from './ui'
import { app } from './state'
import { editors } from './editors'

const tilde = (p: string) => (app.info?.home && p.startsWith(app.info.home) ? '~' + p.slice(app.info.home.length) : p)

async function nativePick(mode: 'folder' | 'files', title: string, start?: string): Promise<string[] | null> {
  try {
    const r = await api('/api/pick', { mode, title, start: start || app.folder })
    if (r.error === 'nodialog') return null  // sem diálogo nativo
    return r.paths || []
  } catch { return null }
}

/** Navegador de pastas embutido (quando não há diálogo nativo). */
function browseFolder(start: string): Promise<string | null> {
  return new Promise(resolve => {
    let cur = start
    const pathInput = h('input', { class: 'input', style: { flex: '1', fontFamily: 'var(--mono)', fontSize: '12px' } }) as HTMLInputElement
    const list = h('div', { class: 'fb-list' })
    const done = (v: string | null) => { ov.remove(); resolve(v) }
    async function go(p: string) {
      const r = await api('/api/tree?' + qs({ path: p }))
      if (r.error) { toast(r.error, 'err'); return }
      cur = p
      pathInput.value = p
      const dirs = r.items.filter((x: any) => x.dir)
      list.replaceChildren(
        ...(p !== '/' ? [h('div', { class: 'fb-it', ondblclick: () => go(dirname(p)), onclick: () => go(dirname(p)) }, icon('up', 'icon xs'), '..')] : []),
        ...dirs.map((d: any) => h('div', { class: 'fb-it', onclick: () => go(d.path) }, fileIcon(d.name, true), d.name)),
        ...(dirs.length ? [] : [h('div', { class: 'hint' }, t('Pasta vazia'))]))
    }
    pathInput.addEventListener('keydown', e => { if (e.key === 'Enter') go(pathInput.value.replace(/^~/, app.info.home)) })
    const ov = h('div', { class: 'overlay', onmousedown: (e: MouseEvent) => { if (e.target === ov) done(null) } },
      h('div', { class: 'modal fb' },
        h('h3', null, t('Abrir Pasta')),
        h('div', { class: 'row' }, ibtnLike('home', t('Pasta pessoal'), () => go(app.info.home)), pathInput),
        list,
        h('div', { class: 'actions' },
          h('button', { class: 'btn ghost', onclick: () => done(null) }, t('Cancelar')),
          h('button', { class: 'btn', onclick: () => done(cur) }, t('Abrir')))))
    document.body.append(ov)
    addEventListener('keydown', function esc(e) { if (e.key === 'Escape') { done(null); removeEventListener('keydown', esc) } })
    go(start)
  })
}
const ibtnLike = (ic: string, title: string, onclick: () => void) => h('button', { class: 'ibtn', title, onclick }, icon(ic))

export async function switchFolder(p: string) {
  if (!p || p === app.folder) return
  if (editors.tabs.some(x => x.dirty)) await editors.saveAll()
  const r = await api('/api/open-folder', { path: p })
  if (r.error) { toast(r.error, 'err'); return }
  location.reload()
}

/** Arquivo → Abrir Pasta… (Ctrl+K Ctrl+O) */
export async function openFolderDialog() {
  let paths = await nativePick('folder', t('Abrir Pasta'), dirname(app.folder))
  if (paths === null) { const p = await browseFolder(dirname(app.folder)); paths = p ? [p] : [] }
  if (paths[0]) await switchFolder(paths[0])
}

/** Arquivo → Abrir Arquivo… (Ctrl+O) */
export async function openFileDialog() {
  const paths = await nativePick('files', t('Abrir Arquivo'), app.folder)
  if (paths === null) {
    const p = await prompt(t('Caminho do arquivo'), app.folder + '/', t('~/projeto/arquivo.py'))
    if (p) editors.open(p.replace(/^~/, app.info.home), { preview: false })
    return
  }
  for (const p of paths) await editors.open(p, { preview: false })
}

/** Arquivo → Abrir Recente (Ctrl+R): Enter abre aqui, botão abre em nova janela, × remove da lista. */
export async function openRecent() {
  const recent: string[] = (app.info.recent || []).filter((r: string) => r !== app.folder)
  const v = await quickPick<string>([
    ...recent.map(r => ({ label: basename(r), detail: tilde(dirname(r)), value: r })),
    { label: t('Abrir Pasta…'), detail: 'Ctrl+K Ctrl+O', value: '__open' },
    { label: t('Nova Janela'), detail: 'Ctrl+Shift+N', value: '__new' },
  ], { placeholder: t('Abrir recente (digite para filtrar)') })
  if (!v) return
  if (v === '__open') return openFolderDialog()
  if (v === '__new') return newWindow()
  await switchFolder(v)
}

export async function removeRecent(p: string) {
  const r = await api('/api/recent/remove', { path: p })
  app.info.recent = r.recent
  events.emit('recent-changed')
}

export async function newWindow(path?: string) {
  await api('/api/new-window', { path: path || app.info.home })
  toast(t('Abrindo nova janela…'), 'info', 2500)
}

export async function openFolderInNewWindow() {
  let paths = await nativePick('folder', t('Abrir Pasta em Nova Janela'), dirname(app.folder))
  if (paths === null) { const p = await browseFolder(dirname(app.folder)); paths = p ? [p] : [] }
  if (paths[0]) await newWindow(paths[0])
}

/** Git: Clonar Repositório… */
export async function cloneRepo() {
  const url = await prompt(t('URL do repositório'), '', t('https://github.com/usuario/projeto.git'))
  if (!url) return
  let dest = await nativePick('folder', t('Escolha onde clonar'), app.info.home)
  if (dest === null) { const p = await browseFolder(app.info.home); dest = p ? [p] : [] }
  if (!dest[0]) return
  const tt = toast(t('Clonando {url}…', { url }), 'info', 0)
  const r = await api('/api/git/clone', { url, dest: dest[0] }).catch(e => ({ error: String(e) }))
  tt.remove()
  if (r.error) { toast(r.error, 'err', 10000); return }
  toast(t('Repositório clonado em {path}', { path: tilde(r.path) }), 'ok', 8000, [
    [t('Abrir'), () => switchFolder(r.path)], [t('Abrir em nova janela'), () => newWindow(r.path)]])
}

export async function closeFolder() { await switchFolder(app.info.home) }
