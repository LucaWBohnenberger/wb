// WB — ponto de entrada: monta o layout, atalhos globais, barra de status e liga os módulos.
import './migrate'
import './styles.css'
import 'katex/dist/katex.min.css'
import { monaco } from './monaco'
import { keymap } from './keymap'
import { h, icon, ibtn, api, events, toast, prompt, dragResize, basename, rel, quickPick, initTooltips } from './ui'
import { t, lang as uiLang, setLang } from './i18n'
import { buildTitlebar } from './titlebar'
import { openFolderDialog, openFileDialog, openRecent, newWindow, openFolderInNewWindow, cloneRepo, closeFolder, switchFolder, removeRecent } from './workspace'
import { langAt, recheckAll } from './spell'
import { initAiComplete, setAiMode, ai } from './aicomplete'
import { limitsItem } from './limits'
import { ruffFixAll, relintAll } from './ruff'
import { traceFile } from './tracer'
import { openVariables } from './nbtools'
import { openTestVars } from './testvars'
import { app } from './state'
import { registerProviders, clients } from './lsp'
import { registerCellProviders } from './completion'
import { editors } from './editors'
import { panel } from './panel'
import { terminals, openClaudeCode, setClaudeHost, claudeTerminal } from './terminal'
import { consoles } from './console'
import { chat } from './chat'
import { docsView } from './docs'
import { explorer } from './explorer'
import { search } from './search'
import { scm, openHistory, setupGutter } from './git'
import { quickOpen, commandPalette, command, commands } from './palette'
import { startIdeBus, ide } from './idebus'
import { finder } from './finder'
import type { NotebookTab } from './notebook'

import * as completion from './completion'
;(window as any).__wn = { monaco, completion, chat }
async function boot() {
  const info = await api('/api/info')
  app.info = info
  app.folder = info.folder
  app.settings = info.settings || {}
  document.title = 'WB — ' + basename(app.folder)

  registerProviders('python')
  registerProviders('julia')
  registerCellProviders()
  initTooltips()
  initAiComplete()

  buildLayout()
  startIdeBus()
  setupGutter()
  explorer.init()
  scm.refresh()
  restoreTabs()
  void consoles
}

// ── layout ──
const root = document.getElementById('app')!
type SideView = { id: string, title: string, tip: string, icon: string, el: HTMLElement, head: () => HTMLElement[], view?: HTMLElement, act?: HTMLElement, onShow?: () => void }
const sideViews: SideView[] = []
let sideActive: SideView | null = null
let rightTab: 'chat' | 'claude' | 'docs' = 'chat'
const rightBodies: Record<string, HTMLElement> = {}
const rightTabs: Record<string, HTMLElement> = {}
let sidebar: HTMLElement, rightbar: HTMLElement, rightHead: HTMLElement
const status: Record<string, HTMLElement> = {}
let titlebar: { el: HTMLElement, sync: () => void }

function manageMenu(anchor: HTMLElement) {
  const r = anchor.getBoundingClientRect()
  const run = (id: string) => () => events.emit('cmd', id)
  import('./ui').then(({ menu }) => menu(r.right + 4, r.top - 150, [
    { label: t('Paleta de comandos…'), key: 'Ctrl+Shift+P', action: () => commandPalette() },
    { label: t('Configurações'), key: 'Ctrl+,', action: run('settings') },
    { label: t('Atalhos de teclado'), action: run('shortcuts') }, { label: '', sep: true },
    { label: uiLang === 'pt' ? 'Switch to English' : 'Mudar para Português', action: () => setLang(uiLang === 'pt' ? 'en' : 'pt') },
    { label: t('Alternar modo Vim / padrão'), key: 'Ctrl+Alt+V', action: () => keymap.toggle() },
    { label: t('Alternar corretor ortográfico'), action: run('spell') },
  ]))
}

function buildLayout() {
  sideViews.push(
    { id: 'explorer', title: basename(app.folder), tip: t('Explorador (Ctrl+Shift+E)'), icon: 'files', el: explorer.el, head: () => explorer.head() },
    { id: 'search', title: t('Buscar'), tip: t('Buscar e substituir (Ctrl+Alt+F)'), icon: 'search', el: search.el, head: () => [], onShow: () => search.focus() },
    { id: 'git', title: t('Controle de versão'), tip: t('Controle de versão (Ctrl+Shift+G)'), icon: 'git', el: scm.el, head: () => scm.head(), onShow: () => scm.refresh() },
  )
  const activity = h('div', { class: 'activity' })
  sidebar = h('div', { class: 'sidebar' })
  for (const v of sideViews) {
    v.act = h('button', { class: 'act', title: v.tip, onclick: () => toggleSide(v.id) }, icon(v.icon, 'icon'))
    activity.append(v.act)
    v.view = h('div', { class: 'view' }, h('div', { class: 'view-head' }, h('span', { class: 'title' }, v.title), ...v.head()), v.el)
    sidebar.append(v.view)
  }
  const gitBadge = h('span', { class: 'badge', style: { display: 'none' } })
  sideViews[2].act!.append(gitBadge)
  events.on('git-status', (s: any) => { const n = s?.files?.length || 0; gitBadge.style.display = n ? '' : 'none'; gitBadge.textContent = n > 99 ? '99+' : String(n) })
  activity.append(
    h('button', { class: 'act', title: t('Chat com o Claude (Ctrl+Alt+B)'), onclick: () => toggleRight('chat') }, icon('claude', 'icon')),
    h('button', { class: 'act', title: t('Busca global (Ctrl+Shift+F)'), onclick: () => finder.show('text') }, icon('goFile', 'icon')),
    h('div', { class: 'spacer' }),
    h('button', { class: 'act', title: t('Gerenciar'), onclick: (e: MouseEvent) => manageMenu(e.currentTarget as HTMLElement) }, icon('gear', 'icon')))
  const sres = h('div', { class: 'resizer' })
  sidebar.append(sres)
  dragResize(sres, 'x', () => sidebar.offsetWidth, v => setVar('--side-w', Math.max(170, Math.min(700, v))))

  // centro: editores + painel inferior
  const main = h('div', { class: 'app-main' })
  const area = h('div', { class: 'editor-area' })
  main.append(area)
  editors.mount(area)
  const hres = h('div', { class: 'hresizer' })
  main.append(hres)
  panel.mount(main)
  dragResize(hres, 'y', () => panel.el.offsetHeight, v => setVar('--bottom-h', Math.max(90, Math.min(innerHeight - 160, v))), true)
  events.on('layout', () => { hres.style.display = panel.visible ? '' : 'none' })
  hres.style.display = 'none'
  panel.add('problems', t('Problemas'), problemsEl, { icon: 'bolt' })

  // direita: chat / Claude Code / documentação
  rightbar = h('div', { class: 'rightbar' })
  const tabBtn = (id: 'chat' | 'claude' | 'docs', label: string, ic: string) =>
    (rightTabs[id] = h('div', { class: 'ptab', onclick: () => showRight(id) }, icon(ic, 'icon xs'), h('span', null, label)))
  const rhActions = h('div', { class: 'row', style: { gap: '0' } })
  rightHead = h('div', { class: 'ptabs', style: { flexShrink: '0' } },
    h('div', { class: 'row', style: { gap: '2px' } }, tabBtn('chat', 'Chat', 'claude'), tabBtn('claude', 'Claude Code', 'terminal'), tabBtn('docs', t('Docs'), 'book')),
    h('span', { class: 'grow' }), rhActions, ibtn('x', t('Fechar (Ctrl+Alt+B)'), () => toggleRight()))
  rightBodies.chat = h('div', { style: { display: 'flex', flexDirection: 'column', flex: '1', minHeight: '0' } }, chat.el)
  const ccHost = h('div', { style: { display: 'flex', flexDirection: 'column', flex: '1', minHeight: '0' } })
  rightBodies.claude = h('div', { style: { display: 'flex', flexDirection: 'column', flex: '1', minHeight: '0', background: '#1e1e1e' } }, ccHost)
  ccHost.append(claudeIntro())
  setClaudeHost(ccHost)
  rightBodies.docs = h('div', { style: { display: 'flex', flexDirection: 'column', flex: '1', minHeight: '0' } }, docsView.el)
  const rres = h('div', { class: 'resizer' })
  rightbar.append(rightHead, rightBodies.chat, rightBodies.claude, rightBodies.docs, rres)
  dragResize(rres, 'x', () => rightbar.offsetWidth, v => setVar('--right-w', Math.max(280, Math.min(1100, v))), true)
  ;(rightbar as any)._actions = rhActions

  titlebar = buildTitlebar({
    toggleSide: () => toggleSide(), togglePanel: () => terminals.toggle(), toggleRight: () => toggleRight(),
    state: () => ({ side: !root.classList.contains('no-side'), panel: panel.visible, right: !root.classList.contains('no-right') }),
  })
  root.append(titlebar.el, activity, sidebar, main, rightbar, buildStatus())

  // estado salvo do layout
  const L = loadLayout()
  for (const k of ['--side-w', '--right-w', '--bottom-h']) if (L[k]) document.documentElement.style.setProperty(k, L[k])
  showSide(L.side || 'explorer')
  if (L.sideHidden) root.classList.add('no-side')
  showRight(L.right || 'chat')
  if (L.rightHidden ?? false) root.classList.add('no-right')
  syncActs()

  events.on('show-chat', () => { openRight(); showRight('chat') })
  events.on('show-docs', () => { openRight(); showRight('docs') })
  events.on('show-claude-terminal', () => { openRight(); showRight('claude') })
  events.on('open-folder', (p?: string) => p ? switchFolder(p) : openFolderDialog())
  events.on('recent-remove', (p: string) => removeRecent(p))
  events.on('explain-error', (e: { traceback: string, ename?: string, evalue?: string, code?: string }) => {
    const where = editors.active?.path ? rel(editors.active.path, app.folder) : ''
    const tb = e.traceback.length > 12000 ? e.traceback.slice(-12000) : e.traceback
    events.emit('chat-send', t('Explique este erro de forma clara (o que significa, por que aconteceu neste código) e sugira a correção. Se uma visualização ajudar a entender, use um bloco wb-visual.') +
      (where ? `\n\n${t('Arquivo')}: ${where}` : '') + (e.code ? `\n\n${t('Código que gerou o erro')}:\n\`\`\`\n${e.code}\n\`\`\`` : '') + `\n\n${t('Erro')}:\n\`\`\`\n${tb}\n\`\`\``)
  })
  events.on('cmd', (id: string) => commands.find(c => c.id === id)?.run())
  events.on('layout', () => titlebar.sync())
  events.on('spell-lang', () => updateCursor())
  events.on('claude-login', () => { claudeTerminal()?.dispose(); openClaudeCode(['auth', 'login']) })
  events.on('nb-run-all', () => { const t = editors.active as any; if (t?.kind === 'notebook') (t as NotebookTab).runCells((t as NotebookTab).cells) })
  events.on('diagnostics', () => renderProblemsSoon())
  monaco.editor.onDidChangeMarkers(() => renderProblemsSoon())
  events.on('active-tab', () => { saveTabs(); updateStatus() })
  events.on('cursor', () => updateCursor())
  events.on('kernel-status', () => updateStatus())
  events.on('lsp-status', () => updateStatus())
  events.on('git-status', () => updateStatus())
  events.on('ide-clients', () => updateStatus())
  events.on('vim-changed', () => updateStatus())
  events.on('layout', () => monacoLayout())
  addEventListener('resize', () => monacoLayout())
  registerCommands()
  addEventListener('keydown', globalKeys, true)
  updateStatus()
}

function claudeIntro() {
  return h('div', { class: 'chat-empty', style: { margin: 'auto' } },
    h('div', { class: 'big' }, '✻'),
    h('div', null, t('Claude Code no terminal, conectado ao WB:')),
    h('div', { style: { color: 'var(--muted)', fontSize: '12px', maxWidth: '300px', textAlign: 'center' } }, t('diffs de edição abrem no editor para você aceitar/rejeitar, ele vê sua seleção, abas abertas e erros, e pode rodar código no kernel do notebook.')),
    h('button', { class: 'btn', style: { marginTop: '10px' }, onclick: () => openClaudeCode() }, t('Iniciar Claude Code (Ctrl+Shift+C)')),
    h('button', { class: 'btn ghost sm', onclick: () => openClaudeCode(['--continue']) }, t('Continuar última conversa')))
}

const setVar = (k: string, px: number) => { document.documentElement.style.setProperty(k, px + 'px'); saveLayout({ [k]: px + 'px' }) }
function loadLayout(): any { try { return JSON.parse(localStorage.getItem('wb.layout') || '{}') } catch { return {} } }
function saveLayout(p: any) { try { localStorage.setItem('wb.layout', JSON.stringify({ ...loadLayout(), ...p })) } catch { } }
const monacoLayout = () => requestAnimationFrame(() => { for (const e of monaco.editor.getEditors()) e.layout() })

function showSide(id: string) {
  const v = sideViews.find(x => x.id === id) || sideViews[0]
  sideActive = v
  for (const x of sideViews) x.view!.classList.toggle('on', x === v)
  root.classList.remove('no-side')
  syncActs()
  saveLayout({ side: v.id, sideHidden: false })
  v.onShow?.()
  monacoLayout()
}
function toggleSide(id?: string) {
  const hidden = root.classList.contains('no-side')
  if (!hidden && (!id || sideActive?.id === id)) { root.classList.add('no-side'); saveLayout({ sideHidden: true }); syncActs(); monacoLayout(); editors.active?.focus?.() }
  else showSide(id || sideActive?.id || 'explorer')
}
function syncActs() { const hidden = root.classList.contains('no-side'); for (const v of sideViews) v.act!.classList.toggle('on', !hidden && v === sideActive); titlebar?.sync() }

function showRight(id: 'chat' | 'claude' | 'docs') {
  rightTab = id
  for (const k of Object.keys(rightBodies)) { rightBodies[k].style.display = k === id ? 'flex' : 'none'; rightTabs[k].classList.toggle('on', k === id) }
  const acts = (rightbar as any)._actions as HTMLElement
  acts.replaceChildren(...(id === 'chat' ? chat.head() : id === 'claude' ? [
    ibtn('restart', t('Novo Claude Code'), () => { claudeTerminal()?.dispose(); openClaudeCode() }),
    ibtn('history', t('Retomar conversa (--resume)'), () => { claudeTerminal()?.dispose(); openClaudeCode(['--resume']) }),
  ] : []))
  saveLayout({ right: id })
  if (id === 'claude') { const t = claudeTerminal(); if (t && !t.exited) setTimeout(() => { t.doFit(); t.focus() }, 0) }
  if (id === 'chat') setTimeout(() => chat.focus(), 0)
  monacoLayout()
}
function openRight() { if (root.classList.contains('no-right')) { root.classList.remove('no-right'); saveLayout({ rightHidden: false }); monacoLayout(); titlebar?.sync() } }
function toggleRight(id?: 'chat' | 'claude' | 'docs') {
  const hidden = root.classList.contains('no-right')
  if (!hidden && (!id || rightTab === id)) { root.classList.add('no-right'); saveLayout({ rightHidden: true }); monacoLayout(); editors.active?.focus?.() }
  else { openRight(); showRight(id || rightTab) }
  titlebar?.sync()
}

// ── problemas ──
const problemsEl = h('div', { style: { overflow: 'auto', height: '100%', paddingTop: '4px' } })
let probTimer: any
function renderProblemsSoon() { clearTimeout(probTimer); probTimer = setTimeout(renderProblems, 250) }
function renderProblems() {
  const byFile = new Map<string, monaco.editor.IMarker[]>()
  let errs = 0, warns = 0
  for (const m of monaco.editor.getModelMarkers({})) {
    if (m.severity < monaco.MarkerSeverity.Warning) continue
    if (m.resource.scheme !== 'file' && m.resource.scheme !== 'wncell') continue
    const p = m.resource.path
    if (!byFile.has(p)) byFile.set(p, [])
    byFile.get(p)!.push(m)
    m.severity === monaco.MarkerSeverity.Error ? errs++ : warns++
  }
  problemsEl.replaceChildren(...[...byFile].flatMap(([p, ms]) => [
    h('div', { class: 'list-group', onclick: () => editors.open(p) }, icon('chevD', 'icon xs'), basename(p), h('span', { style: { color: 'var(--muted)', fontSize: '11px', fontWeight: 400 } }, rel(p, app.folder)), h('span', { class: 'cnt' }, ms.length)),
    ...ms.sort((a, b) => b.severity - a.severity || a.startLineNumber - b.startLineNumber).map(m => h('div', {
      class: 'list-item', title: m.message,
      onclick: () => m.resource.scheme === 'file' ? editors.open(p, { line: m.startLineNumber, col: m.startColumn }) : editors.open(p),
    }, h('span', { style: { color: m.severity === monaco.MarkerSeverity.Error ? 'var(--err)' : 'var(--warn)' } }, m.severity === monaco.MarkerSeverity.Error ? '●' : '▲'),
      h('span', { class: 't' }, m.message.split('\n')[0]), h('span', { class: 'd' }, `${m.source || ''} [${m.startLineNumber}:${m.startColumn}]`))),
  ]))
  if (!byFile.size) problemsEl.append(h('div', { class: 'empty-hint' }, t('Nenhum problema detectado.')))
  panel.rename('problems', errs + warns ? `${t('Problemas')} (${errs + warns})` : t('Problemas'))
  status.problems.replaceChildren(h('span', null, `⊗ ${errs}`), h('span', null, `⚠ ${warns}`))
}

// ── barra de status ──
function buildStatus() {
  const item = (k: string, title: string, onclick?: () => void) => (status[k] = h('div', { class: 'item' + (onclick ? ' click' : ''), title, onclick }))
  const vimHost = h('span', { style: { fontFamily: 'var(--mono)' } })
  keymap.setStatusHost(vimHost)
  return h('div', { class: 'status' },
    item('branch', t('Branch atual (clique para trocar)'), () => { showSide('git'); scm.branches() }),
    item('sync', t('Sincronizar'), () => scm.sync()),
    item('problems', t('Problemas'), () => panel.toggle('problems')),
    h('div', { class: 'grow' }),
    item('kernel', t('Kernel do notebook / console')),
    item('lsp', t('Servidores de linguagem')),
    item('cursor', t('Ir para a linha (Ctrl+G)'), () => quickOpen(':')),
    item('spell', t('Idioma detectado pelo corretor (clique para ligar/desligar)'), () => events.emit('cmd', 'spell')),
    item('lang', t('Linguagem')),
    h('div', { class: 'item' }, vimHost),
    item('vim', t('Alternar modo Vim / padrão (Ctrl+Alt+V)'), () => keymap.toggle()),
    limitsItem(),
    item('ide', t('Claude Code (protocolo de IDE)'), () => showRight('claude')),
    item('term', 'Terminal (Ctrl+J)', () => terminals.toggle()),
  )
}
function updateCursor() {
  const ed = editors.active?.editor?.()
  const pos = ed?.getPosition(), sel = ed?.getSelection()
  const n = sel && !sel.isEmpty() ? ed!.getModel()?.getValueInRange(sel).length : 0
  status.cursor.textContent = pos ? `${t('Ln')} ${pos.lineNumber}, Col ${pos.column}${n ? ` (${t('{n} selecionados', { n })})` : ''}` : ''
  const model = ed?.getModel()
  if (model?.getLanguageId() === 'markdown' && pos) {
    const l = app.settings.spellcheck === false ? null : langAt(model, pos.lineNumber)
    status.spell.replaceChildren(icon('check', 'icon xs'), app.settings.spellcheck === false ? t('Ortografia: desligada') : l === 'en' ? 'EN' : l === 'pt' ? 'PT-BR' : 'PT/EN')
  } else status.spell.replaceChildren()
}
function updateStatus() {
  if (!status.branch) return
  const g = app.git
  status.branch.replaceChildren(...(g ? [icon('branch', 'icon xs'), g.branch.head || t('(desanexado)').replace(/[()]/g, ''), g.state ? ` (${g.state})` : ''] : []))
  status.sync.replaceChildren(...(g && (g.branch.ahead || g.branch.behind) ? [icon('sync', 'icon xs'), `${g.branch.behind}↓ ${g.branch.ahead}↑`] : []))
  const tab = editors.active as any
  const lang = tab?.kind === 'notebook' ? (tab.language || 'python') : tab?.path ? editors.editor.getModel()?.getLanguageId() : ''
  status.lang.textContent = lang ? ({ python: 'Python', julia: 'Julia', markdown: 'Markdown', plaintext: t('Texto simples') } as any)[lang] || lang : ''
  const k = tab?.kind === 'notebook' ? tab.kernel : (tab?.path && consoles.map.get(tab.path)?.kernel)
  if (k) {
    const spec = (app.info.kernelspecs || []).find((s: any) => s.name === k.spec)
    const label = ({ idle: t('ocioso'), busy: t('executando'), starting: t('iniciando'), restarting: t('reiniciando'), dead: t('morto'), connecting: t('conectando') } as any)[k.status] || k.status
    status.kernel.replaceChildren(h('span', { class: 'dot ' + k.status, style: { background: k.status === 'idle' ? '#73e0a6' : k.status === 'busy' ? '#f0d68a' : k.status === 'dead' ? '#ff8d95' : '#ffffff88' } }), `${spec?.display || k.spec || 'kernel'} · ${label}`)
  } else status.kernel.replaceChildren()
  const lspLang = lang === 'python' || lang === 'julia' ? lang : null
  const c = lspLang ? clients[lspLang] : null
  status.lsp.textContent = lspLang ? (c ? `{ } ${t(c.status)}` : '{ } —') : ''
  status.vim.textContent = keymap.vim ? 'VIM' : 'VS Code'
  status.ide.replaceChildren(icon('claude', 'icon xs'), ide.clients ? 'Claude Code ✓' : 'Claude Code')
  status.ide.title = ide.clients ? t('Claude Code conectado ao WB (porta {port})', { port: ide.port }) : t('Claude Code (protocolo de IDE) — nenhum cliente conectado')
  status.term.replaceChildren(icon('terminal', 'icon xs'))
  updateCursor()
}

// ── atalhos globais ──
function selectedWord() {
  const ed = focusedEditor(), s = ed?.getSelection()
  return s && !s.isEmpty() && s.startLineNumber === s.endLineNumber ? ed!.getModel()!.getValueInRange(s) : undefined
}
let kChord = 0
const chordK = () => { const ok = Date.now() - kChord < 1500; kChord = 0; return ok }
const focusedTerminal = () => !!document.activeElement?.closest('.xterm')
// Ctrl+K Ctrl+O também funciona com o foco no editor (o Monaco consome o Ctrl+K como início de acorde)
addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.code === 'KeyK' || e.key.toLowerCase() === 'k')) kChord = Date.now() }, true)
function focusedEditor() { return monaco.editor.getEditors().find(e => e.hasTextFocus()) || null }
/** F1 fora de um editor com cursor (célula só selecionada, explorador, saída…): documentação do nome
 *  sob o cursor da célula selecionada do notebook ou do editor ativo. Dentro de um editor, o próprio editor trata. */
function globalF1(e: KeyboardEvent) {
  if (e.key !== 'F1' || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || focusedEditor() || document.querySelector('.overlay')) return false
  e.preventDefault()   // não deixa o Chrome abrir a própria ajuda
  const tab = editors.active as any
  if (tab?.kind === 'notebook') {
    const nb = tab as NotebookTab, c = nb.cells[nb.sel]
    if (c && c.type === 'code') editors.docsAtCursor(c.ensureEditor(), { kernel: nb.kernel, before: nb.codeBefore(c), path: nb.path })
  } else if (editors.editor) editors.docsAtCursor(editors.editor)
  return true
}
function globalKeys(e: KeyboardEvent) {
  if (globalF1(e)) return
  const ctrl = e.ctrlKey || e.metaKey
  if (!ctrl || document.querySelector('.overlay')) return
  const k = e.key.toLowerCase()
  const code = e.code || (k.length === 1 && /[a-z]/.test(k) ? 'Key' + k.toUpperCase() : k === '`' ? 'Backquote' : k === ',' ? 'Comma' : e.key)
  let handled = true
  if (!e.shiftKey && !e.altKey && (code === 'KeyJ' || code === 'Backquote')) terminals.toggle()
  else if (!e.shiftKey && !e.altKey && code === 'KeyB') toggleSide('explorer')
  else if (e.altKey && !e.shiftKey && code === 'KeyB') toggleRight()
  else if (e.altKey && !e.shiftKey && code === 'KeyV') keymap.toggle()
  else if (e.altKey && !e.shiftKey && code === 'KeyE') openTestVars()
  else if (e.altKey && !e.shiftKey && code === 'KeyX') openVariables()
  else if (!e.shiftKey && !e.altKey && code === 'KeyD' && keymap.vim && focusedEditor()) focusedEditor()!.trigger('kbd', 'editor.action.commentLine', null)
  else if (!e.shiftKey && !e.altKey && code === 'KeyP') quickOpen()
  else if (e.shiftKey && !e.altKey && code === 'KeyP') commandPalette()
  else if (!e.shiftKey && !e.altKey && code === 'KeyG') quickOpen(':')
  else if (e.shiftKey && code === 'KeyE') toggleSide('explorer')
  else if (e.shiftKey && !e.altKey && code === 'KeyF') finder.show('text', selectedWord())
  else if (e.altKey && !e.shiftKey && code === 'KeyF') { showSide('search'); search.focus(selectedWord()) }
  else if (e.altKey && !e.shiftKey && code === 'KeyP') finder.show('files')
  else if (e.shiftKey && code === 'KeyG') showSide('git')
  else if (e.shiftKey && code === 'KeyC' && !e.altKey && !(document.activeElement?.closest('.xterm'))) openClaudeCode()
  else if (e.shiftKey && code === 'Enter') events.emit('nb-run-all')
  else if (!e.altKey && (code === 'F5' || e.key === 'F5')) events.emit('cmd', e.shiftKey ? 'traceVar' : 'traceFile')
  else if (!e.shiftKey && !e.altKey && code === 'KeyN') newFile()
  else if (e.shiftKey && !e.altKey && code === 'KeyN') newWindow()
  else if (!e.shiftKey && !e.altKey && code === 'KeyO') { if (chordK()) openFolderDialog(); else openFileDialog() }
  else if (!e.shiftKey && !e.altKey && code === 'KeyR' && !focusedTerminal()) openRecent()
  else if (!e.shiftKey && !e.altKey && code === 'KeyK' && !focusedEditor()) { kChord = Date.now() }
  else if (!e.shiftKey && !e.altKey && code === 'KeyW') { if (editors.active) editors.close(editors.active) }
  else if (code === 'Tab') cycleTabs(e.shiftKey ? -1 : 1)
  else if (!e.shiftKey && !e.altKey && code === 'Comma') openSettings()
  else if (e.shiftKey && code === 'KeyS' && !e.altKey) editors.saveAll()
  else if (!e.shiftKey && !e.altKey && code === 'KeyS' && !focusedEditor()) editors.active?.save?.()
  else handled = false
  void k
  if (handled) { e.preventDefault(); e.stopPropagation() }
}
function cycleTabs(d: number) {
  const ts = editors.tabs
  if (ts.length < 2) return
  const i = ts.indexOf(editors.active!)
  editors.activate(ts[(i + d + ts.length) % ts.length])
}
async function newFile() {
  const v = await quickPick([
    { label: t('Script Python (.py)'), value: '.py' }, { label: t('Script Julia (.jl)'), value: '.jl' },
    { label: t('Notebook Python (.ipynb)'), value: 'nb-python' }, { label: t('Notebook Julia (.ipynb)'), value: 'nb-julia' },
    { label: 'Markdown (.md)', value: '.md' }, { label: t('Outro arquivo…'), value: '' },
  ], { placeholder: t('Novo…') })
  if (v == null) return
  const nb = v.startsWith('nb-')
  const ext = nb ? '.ipynb' : v
  const name = await prompt(t('Nome do arquivo'), nb ? 'Untitled.ipynb' : ext ? 'untitled' + ext : '', t('pasta/arquivo') + (ext || '.txt'))
  if (!name) return
  const path = name.startsWith('/') ? name : app.folder + '/' + (ext && !name.endsWith(ext) ? name + ext : name)
  const r = await api('/api/fs', { op: 'touch', path, language: v === 'nb-julia' ? 'julia' : 'python' })
  if (r.error) { toast(r.error, 'err'); return }
  events.emit('fs-changed')
  editors.open(path, { preview: false })
}
function openSettings() { editors.open(app.info.home + '/.config/wb/settings.json', { preview: false }) }

// abas abertas sobrevivem a recarregar a janela
function saveTabs() {
  try { localStorage.setItem('wb.tabs:' + app.folder, JSON.stringify({ open: editors.tabs.filter(t => t.path && (t.kind === 'file' || t.kind === 'notebook')).map(t => t.path), active: editors.active?.path })) } catch { }
}
async function restoreTabs() {
  let s: any = {}
  try { s = JSON.parse(localStorage.getItem('wb.tabs:' + app.folder) || '{}') } catch { }
  for (const p of s.open || []) await editors.open(p, { background: p !== s.active, preview: false }).catch(() => null)
  const want = new URLSearchParams(location.search).get('open')
  if (want) { await editors.open(want, { preview: false }); history.replaceState(null, '', '/'); return }
  if (s.active) { const t = editors.tabs.find(x => x.path === s.active); if (t) editors.activate(t) }
}

// ── comandos ──
function registerCommands() {
  const setting = async (k: string, v: any) => {
    app.settings = await api('/api/settings', { [k]: v })
    for (const e of monaco.editor.getEditors()) e.updateOptions({ wordWrap: app.settings.wordWrap, fontSize: app.settings.fontSize, tabSize: app.settings.tabSize } as any)
  }
  command('quickOpen', t('Abrir arquivo…'), () => quickOpen(), 'Ctrl+P')
  command('newFile', t('Novo arquivo / notebook…'), () => newFile(), 'Ctrl+N')
  command('openFolder', t('Abrir pasta…'), () => openFolderDialog(), 'Ctrl+K Ctrl+O')
  command('openFile', t('Abrir arquivo…'), () => openFileDialog(), 'Ctrl+O')
  command('openRecent', t('Abrir recente…'), () => openRecent(), 'Ctrl+R')
  command('openFolderNewWindow', t('Abrir pasta em nova janela…'), () => openFolderInNewWindow())
  command('newWindow', t('Nova janela'), () => newWindow(), 'Ctrl+Shift+N')
  command('closeFolder', t('Fechar pasta'), () => closeFolder())
  command('clone', t('Git: clonar repositório…'), () => cloneRepo())
  const edAct = (a: string) => () => { const ed = focusedEditor() || editors.active?.editor?.() || editors.editor; ed?.focus(); ed?.trigger('menu', a, null) }
  command('undo', t('Desfazer'), edAct('undo'), 'Ctrl+Z')
  command('redo', t('Refazer'), edAct('redo'), 'Ctrl+Y')
  command('cut', t('Recortar'), edAct('editor.action.clipboardCutAction'), 'Ctrl+X')
  command('copy', t('Copiar'), edAct('editor.action.clipboardCopyAction'), 'Ctrl+C')
  command('paste', t('Colar'), edAct('editor.action.clipboardPasteAction'), 'Ctrl+V')
  command('find', t('Localizar'), edAct('actions.find'), 'Ctrl+F')
  command('replace', t('Substituir'), edAct('editor.action.startFindReplaceAction'), 'Ctrl+H')
  command('comment', t('Comentar/descomentar linha'), edAct('editor.action.commentLine'), 'Ctrl+D')
  command('palette', t('Paleta de comandos…'), () => commandPalette(), 'Ctrl+Shift+P')
  command('searchView', t('Buscar na barra lateral'), () => showSide('search'), 'Ctrl+Alt+F')
  command('language', uiLang === 'pt' ? 'Idioma: English' : 'Language: Português', () => setLang(uiLang === 'pt' ? 'en' : 'pt'))
  const wordAtCursor = () => { const ed = focusedEditor() || editors.editor; const m = ed?.getModel(), p = ed?.getPosition(); return m && p ? m.getWordAtPosition(p)?.word : undefined }
  const traceActive = async (follow?: string) => {
    const tab = editors.active
    if (!tab?.path || !/\.(py|jl)$/.test(tab.path)) { toast(t('Abra um arquivo Python ou Julia para rastrear (em notebooks, use o botão da célula).'), 'warn'); return }
    if (tab.dirty) await tab.save?.()
    traceFile(tab.path, follow)
  }
  command('traceFile', t('Rastrear: executar o arquivo passo a passo'), () => traceActive(), 'Ctrl+F5')
  command('traceVar', t('Rastrear: seguir a variável sob o cursor'), () => traceActive(wordAtCursor()), 'Ctrl+Shift+F5')
  command('variables', t('Notebook: explorador de variáveis'), () => openVariables(), 'Ctrl+Alt+X')
  command('testVars', t('Variáveis de teste (ambiente / valores sem mudar o código)…'), () => openTestVars(), 'Ctrl+Alt+E')
  command('ruffFix', t('Ruff: corrigir tudo o que for seguro no arquivo'), () => ruffFixAll())
  command('ruffFormat', t('Ruff: formatar arquivo Python'), () => (focusedEditor() || editors.editor).getAction('editor.action.formatDocument')?.run(), 'Shift+Alt+F')
  command('formatOnSave', t('Ruff: alternar formatar ao salvar'), async () => { await setting('formatOnSave', !app.settings.formatOnSave); toast(app.settings.formatOnSave ? t('Formatar ao salvar: ligado') : t('Formatar ao salvar: desligado')) })
  command('ruffToggle', t('Ruff: ligar/desligar avisos'), async () => { await setting('ruff', app.settings.ruff === false); relintAll(); toast(app.settings.ruff === false ? t('Avisos do Ruff desligados') : t('Avisos do Ruff ligados')) })
  command('aiOff', t('IA: desativar autocompletar'), () => setAiMode('off'))
  command('aiAuto', t('IA: ativar autocompletar'), () => setAiMode('auto'))
  command('aiToggle', t('IA: ativar/desativar autocompletar'), () => setAiMode(ai.mode === 'off' ? 'auto' : 'off'))
  command('spell', t('Alternar corretor ortográfico (Markdown)'), async () => { await setting('spellcheck', app.settings.spellcheck === false); recheckAll(); updateCursor(); toast(app.settings.spellcheck === false ? t('Corretor ortográfico desligado') : t('Corretor ortográfico ligado')) })
  command('welcome', t('Página inicial'), () => editors.showWelcome())
  command('shortcuts', t('Atalhos de teclado'), () => editors.showWelcome())
  command('about', t('Sobre o WB'), () => toast('WB — ' + t('editor para Python e Julia com Claude') + `\n${app.folder}`, 'info', 6000))
  command('save', t('Salvar'), () => editors.active?.save?.(), 'Ctrl+S')
  command('saveAll', t('Salvar tudo'), () => editors.saveAll(), 'Ctrl+Shift+S')
  command('closeTab', t('Fechar aba'), () => editors.active && editors.close(editors.active), 'Ctrl+W')
  command('toggleSide', t('Mostrar/ocultar explorador'), () => toggleSide('explorer'), 'Ctrl+B')
  command('toggleTerm', t('Mostrar/ocultar terminal'), () => terminals.toggle(), 'Ctrl+J')
  command('newTerm', t('Novo terminal'), () => terminals.create('shell'))
  command('toggleRight', t('Mostrar/ocultar painel do Claude'), () => toggleRight(), 'Ctrl+Alt+B')
  command('finder', t('Busca global: texto em todos os arquivos (projeto / ~ / computador)'), () => finder.show('text'), 'Ctrl+Shift+F')
  command('finderFiles', t('Busca global: arquivos por nome (projeto / ~ / computador)'), () => finder.show('files'), 'Ctrl+Alt+P')
  command('search', t('Buscar e substituir no projeto (barra lateral)'), () => showSide('search'), 'Ctrl+Alt+F')
  command('git', t('Git: controle de versão'), () => showSide('git'), 'Ctrl+Shift+G')
  command('gitHistory', t('Git: histórico (grafo)'), () => openHistory())
  command('gitCommit', t('Git: commit'), () => { showSide('git'); scm.commit() })
  command('gitAiMsg', t('Git: gerar mensagem de commit com Claude'), () => { showSide('git'); scm.aiMessage() })
  command('gitBranch', t('Git: trocar de branch'), () => scm.branches())
  command('gitNewBranch', t('Git: criar branch'), () => scm.createBranch())
  command('gitMerge', t('Git: merge de branch…'), () => scm.mergeBranch())
  command('gitPull', t('Git: pull'), () => scm.act('pull', {}, t('Pull concluído')))
  command('gitPush', t('Git: push'), () => scm.act('push', {}, t('Push concluído')))
  command('gitFileHistory', t('Git: histórico do arquivo atual'), () => editors.active?.path && openHistory(editors.active.path))
  command('vim', t('Alternar modo Vim / padrão'), () => keymap.toggle(), 'Ctrl+Alt+V')
  command('chat', t('Claude: abrir chat'), () => { openRight(); showRight('chat') })
  command('claudeCode', t('Claude Code: abrir no terminal'), () => openClaudeCode(), 'Ctrl+Shift+C')
  command('claudeLogin', t('Claude: entrar com minha conta (assinatura)'), () => events.emit('claude-login'))
  command('claudeContinue', t('Claude Code: continuar última conversa'), () => { claudeTerminal()?.dispose(); openClaudeCode(['--continue']) })
  command('docs', t('Documentação do símbolo sob o cursor'), () => { const ed = focusedEditor() || editors.editor; editors.docsAtCursor(ed) }, 'F1')
  command('runFile', t('Executar arquivo no terminal'), () => editors.runFile(), 'F5')
  command('nbRunAll', t('Notebook: executar tudo'), () => events.emit('nb-run-all'), 'Ctrl+Shift+Enter')
  command('nbRestart', t('Notebook: reiniciar kernel'), () => { const t = editors.active as any; if (t?.kind === 'notebook') t.restart() })
  command('nbRestartRun', t('Notebook: reiniciar kernel e executar tudo'), () => { const t = editors.active as any; if (t?.kind === 'notebook') t.restart(true) })
  command('nbInterrupt', t('Notebook: interromper'), () => { const t = editors.active as any; if (t?.kind === 'notebook') t.kernel.interrupt() })
  command('nbKernel', t('Notebook: trocar kernel'), () => { const t = editors.active as any; if (t?.kind === 'notebook') t.pickKernel() })
  command('kernels', t('Kernels: ver/desligar kernels em execução'), async () => {
    const r = await api('/api/kernels')
    const v = await quickPick<string>(r.kernels.map((k: any) => ({ label: basename(k.id.replace(/^console:/, '')) + (k.id.startsWith('console:') ? ' (' + t('console') + ')' : ''), detail: `${k.spec} · ${k.status}`, value: k.id })), { placeholder: t('Escolha um kernel para desligar') })
    if (v) { await api('/api/kernel/shutdown', { id: v }); toast(t('Kernel desligado'), 'ok') }
  })
  command('minimap', t('Editor: alternar minimapa'), async () => { await setting('minimap', app.settings.minimap === false); events.emit('minimap-changed') })
  command('wrap', t('Editor: alternar quebra de linha'), () => setting('wordWrap', app.settings.wordWrap === 'on' ? 'off' : 'on'), 'Alt+Z')
  command('fontUp', t('Editor: aumentar fonte'), () => setting('fontSize', (app.settings.fontSize || 14) + 1))
  command('fontDown', t('Editor: diminuir fonte'), () => setting('fontSize', Math.max(9, (app.settings.fontSize || 14) - 1)))
  command('autosave', t('Alternar salvamento automático'), () => { setting('autosave', !app.settings.autosave); toast(!app.settings.autosave ? t('Salvamento automático ligado') : t('Salvamento automático desligado')) })
  command('settings', t('Abrir configurações (JSON)'), () => openSettings(), 'Ctrl+,')
  command('reload', t('Recarregar janela'), () => location.reload())
  command('format', t('Formatar documento'), () => (focusedEditor() || editors.editor).getAction('editor.action.formatDocument')?.run())
  command('problems', t('Mostrar problemas'), () => panel.toggle('problems'))
}

boot().catch(e => {
  console.error(e)
  root.replaceChildren(h('div', { style: { padding: '40px', color: '#f0707a' } }, t('WB não conseguiu iniciar: {err}', { err: String(e) })))
})
