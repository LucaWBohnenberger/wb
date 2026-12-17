// Barra de título no estilo do VS Code: menus (Arquivo, Editar, Ver…), central de comandos no meio,
// botões de layout e o seletor de idioma PT | EN sempre visível.
import { t, lang, setLang } from './i18n'
import { h, icon, basename } from './ui'
import { app } from './state'
import { commands, quickOpen } from './palette'
import { aiButton } from './aicomplete'

type Entry = string | '-'  // id de comando registrado, ou separador
const MENUS: [string, Entry[]][] = [
  [t('Arquivo'), ['newFile', 'newWindow', '-', 'openFile', 'openFolder', 'openFolderNewWindow', 'openRecent', '-', 'save', 'saveAll', 'autosave', '-', 'settings', '-', 'closeTab', 'closeFolder', 'reload']],
  [t('Editar'), ['undo', 'redo', '-', 'cut', 'copy', 'paste', '-', 'find', 'replace', '-', 'finder', 'search', '-', 'comment', 'format', 'ruffFix', 'formatOnSave']],
  [t('Ver'), ['palette', 'quickOpen', '-', 'toggleSide', 'searchView', 'git', 'toggleRight', 'toggleTerm', 'problems', '-', 'vim', 'minimap', 'wrap', 'fontUp', 'fontDown', '-', 'language']],
  [t('Executar'), ['runFile', 'traceFile', 'traceVar', '-', 'nbRunAll', 'nbInterrupt', 'nbRestart', 'nbRestartRun', 'nbKernel', '-', 'variables', 'testVars', 'kernels']],
  [t('Terminal'), ['newTerm', 'toggleTerm']],
  ['Git', ['git', 'gitCommit', 'gitAiMsg', '-', 'gitPull', 'gitPush', '-', 'gitBranch', 'gitNewBranch', 'gitMerge', '-', 'gitHistory', 'gitFileHistory', '-', 'clone']],
  ['Claude', ['chat', 'claudeCode', 'claudeContinue', '-', 'aiToggle', '-', 'claudeLogin']],
  [t('Ajuda'), ['shortcuts', 'docs', '-', 'welcome', 'about']],
]

let openMenu: { btn: HTMLElement, el: HTMLElement } | null = null
function closeMenu() {
  if (!openMenu) return
  openMenu.btn.classList.remove('on')
  openMenu.el.remove()
  openMenu = null
}
function showMenu(btn: HTMLElement, entries: Entry[]) {
  closeMenu()
  const el = h('div', { class: 'menu tb-menu' })
  let lastSep = true
  for (const e of entries) {
    if (e === '-') { if (!lastSep) el.append(h('div', { class: 'sep' })); lastSep = true; continue }
    const c = commands.find(x => x.id === e)
    if (!c) continue
    lastSep = false
    el.append(h('div', { class: 'mi', onclick: () => { closeMenu(); c.run() } },
      h('span', null, c.label.replace(/^(Git|Claude|Claude Code|Notebook|Editor|Kernels): /, '')), c.key ? h('span', { class: 'k' }, c.key) : null))
  }
  const r = btn.getBoundingClientRect()
  el.style.left = r.left + 'px'
  el.style.top = r.bottom + 2 + 'px'
  document.body.append(el)
  btn.classList.add('on')
  openMenu = { btn, el }
}
document.addEventListener('mousedown', e => {
  if (openMenu && !openMenu.el.contains(e.target as Node) && !openMenu.btn.contains(e.target as Node)) closeMenu()
}, true)
addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu() }, true)
addEventListener('blur', closeMenu)

export function buildTitlebar(layout: { toggleSide: () => void, togglePanel: () => void, toggleRight: () => void, state: () => { side: boolean, panel: boolean, right: boolean } }) {
  const menus = h('div', { class: 'tb-menus' })
  for (const [label, entries] of MENUS) {
    const b = h('button', { class: 'tb-mbtn' }, label)
    b.addEventListener('mousedown', e => { e.preventDefault(); openMenu?.btn === b ? closeMenu() : showMenu(b, entries) })
    b.addEventListener('mouseenter', () => { if (openMenu && openMenu.btn !== b) showMenu(b, entries) })
    menus.append(b)
  }
  const center = h('button', { class: 'tb-center', title: t('Buscar arquivos, comandos (>) e linhas (:) — Ctrl+P'), onclick: () => quickOpen() },
    icon('search', 'icon xs'), h('span', { class: 'tb-folder' }, basename(app.folder)), h('span', { class: 'tb-hint' }, 'Ctrl+P'))

  const lb = (ic: string, off: string, title: string, fn: () => void, key: 'side' | 'panel' | 'right') => {
    const b = h('button', { class: 'tb-ibtn', title, onclick: () => { fn(); sync() } })
    ;(b as any)._sync = () => { const on = layout.state()[key]; b.replaceChildren(icon(on ? ic : off, 'icon sm')); b.classList.toggle('on', on) }
    return b
  }
  const lbs = [
    lb('sidebarL', 'sidebarLOff', t('Alternar barra lateral (Ctrl+B)'), layout.toggleSide, 'side'),
    lb('layout', 'layoutOff', t('Alternar painel inferior (Ctrl+J)'), layout.togglePanel, 'panel'),
    lb('sidebarR', 'sidebarROff', t('Alternar painel do Claude (Ctrl+Alt+B)'), layout.toggleRight, 'right'),
  ]
  const sync = () => lbs.forEach(b => (b as any)._sync())

  const langBtn = h('div', { class: 'tb-lang', role: 'group', title: t('Idioma da interface') },
    h('button', { class: lang === 'pt' ? 'on' : '', onclick: () => setLang('pt') }, 'PT'),
    h('button', { class: lang === 'en' ? 'on' : '', onclick: () => setLang('en') }, 'EN'))

  const el = h('div', { class: 'titlebar' },
    h('img', { class: 'tb-logo', src: '/wb.svg', alt: 'WB', title: 'WB' }),
    menus, h('div', { class: 'tb-fill' }), center, h('div', { class: 'tb-fill' }),
    h('div', { class: 'tb-right' }, aiButton(), h('span', { class: 'tb-sep' }), ...lbs, h('span', { class: 'tb-sep' }), langBtn))
  sync()
  return { el, sync }
}
