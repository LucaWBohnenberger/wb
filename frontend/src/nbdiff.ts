// Diff de notebooks célula a célula (.ipynb): alinha as células das duas versões e mostra cada uma como num notebook,
// com diff Monaco inline nas células modificadas e comparação renderizada das saídas.
import './nbdiff.css'
import DOMPurify from 'dompurify'
import { monaco, baseOptions, scopedCommand } from './monaco'
import { h, icon, ibtn, api, qs, toast, events, basename, rel, confirm } from './ui'
import { t } from './i18n'
import { app } from './state'
import { editors, openGitDiff, Tab } from './editors'
import { renderMarkdown } from './markdown'
import { parseNotebook, notebookLanguage, alignNotebooks, isChanged, metadataEqual, CellEntry, NbCell, Notebook } from './nbdiff-align'

export type NbSide = { text: string, label: string, editable?: boolean }

const stripAnsi = (s: string) => s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
const joinv = (v: any): string => Array.isArray(v) ? v.join('') : (v ?? '')
const splitLines = (s: string) => { const p = s.split('\n'); return p.map((x, i) => i < p.length - 1 ? x + '\n' : x).filter(x => x !== '') }

function cellLang(c: NbCell | undefined, nbLang: string) {
  if (!c) return nbLang
  return c.cell_type === 'markdown' ? 'markdown' : c.cell_type === 'raw' ? 'plaintext' : nbLang
}

/** renderização simples (e segura) de uma saída do Jupyter */
function renderOutput(o: any): Node {
  const tp = o.output_type
  if (tp === 'stream') return h('pre', { class: 'nbd-out-text' + (o.name === 'stderr' ? ' err' : '') }, stripAnsi(joinv(o.text)))
  if (tp === 'error') return h('pre', { class: 'nbd-out-text err' }, stripAnsi((o.traceback || []).join('\n') || `${o.ename}: ${o.evalue}`))
  const d = o.data || {}
  for (const m of ['image/png', 'image/jpeg', 'image/gif']) if (d[m]) return h('img', { class: 'nbd-out-img', src: `data:${m};base64,${joinv(d[m]).replace(/\s/g, '')}` })
  if (d['image/svg+xml']) return h('img', { class: 'nbd-out-img', src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(joinv(d['image/svg+xml'])) })
  if (d['text/html']) { const el = h('div', { class: 'nbd-out-html' }); el.innerHTML = DOMPurify.sanitize(joinv(d['text/html'])); return el }
  if (d['text/markdown']) { const el = h('div', { class: 'nbd-out-html md-cell' }); el.innerHTML = renderMarkdown(joinv(d['text/markdown']), false); return el }
  if (d['text/plain']) return h('pre', { class: 'nbd-out-text' }, stripAnsi(joinv(d['text/plain'])))
  if (d['application/json']) return h('pre', { class: 'nbd-out-text' }, JSON.stringify(d['application/json'], null, 2))
  const k = Object.keys(d)[0]
  return h('pre', { class: 'nbd-out-text muted' }, k ? `[${k}]` : `[${tp}]`)
}

function outputsCol(title: string, outs: any[] | undefined, cls: string) {
  return h('div', { class: 'nbd-out-col ' + cls }, h('div', { class: 'nbd-out-title' }, title),
    outs && outs.length ? outs.map(renderOutput) : h('div', { class: 'nbd-empty' }, t('(sem saídas)')))
}

function mdCol(title: string, src: string | undefined, cls: string) {
  const body = h('div', { class: 'nbd-md md-cell' })
  body.innerHTML = renderMarkdown(src || '', false)
  return h('div', { class: 'nbd-out-col ' + cls }, h('div', { class: 'nbd-out-title' }, title), body)
}

/** Abre a visualização de diff de notebook numa aba do editor. */
export async function openNotebookDiff(path: string, left: NbSide, right: NbSide, opts: { id?: string, desc?: string } = {}): Promise<Tab | null> {
  const id = opts.id || `nbdiff:${path}:${left.label}:${right.label}`
  const ex = editors.tabs.find(x => x.id === id)
  if (ex) { editors.activate(ex); return ex }
  let A: Notebook, B: Notebook
  try { A = parseNotebook(left.text); B = parseNotebook(right.text) }
  catch (e: any) { toast(t('Notebook inválido — não foi possível comparar célula a célula: {msg}', { msg: e.message }), 'err'); return null }
  const nbLang = notebookLanguage(B.cells.length ? B : A)
  const root = app.git?.root || app.folder
  const editable = !!right.editable && !!B.raw

  let showMeta = false
  const pending = new Set<string>() // ids de grupos expandidos
  let entries: CellEntry[] = []
  let alive: { dispose(): void }[] = []
  let navTargets: HTMLElement[] = []
  let cur = -1
  const editedModels = new Map<number, monaco.editor.ITextModel>() // ri → modelo editável (lado direito)
  let savedVersions = new Map<number, number>()

  const io = new IntersectionObserver(es => {
    for (const e of es) if (e.isIntersecting) { io.unobserve(e.target); (e.target as any)._nbdMount?.() }
  }, { rootMargin: '800px 0px' })

  const counts = h('span', { class: 'nbd-counts' })
  const posEl = h('span', { class: 'nbd-pos' })
  const metaToggle = h('input', { type: 'checkbox', onchange: () => { showMeta = metaToggle.checked; render() } }) as HTMLInputElement
  const head = h('div', { class: 'nbd-head' },
    icon('notebook', 'icon sm'),
    h('span', { class: 'nbd-path' }, rel(path, root)),
    h('span', { class: 'nbd-sides' }, left.label, ' ↔ ', right.label),
    counts,
    h('span', { class: 'grow' }),
    h('label', { class: 'nbd-check', title: t('Mostra também mudanças só de metadados ou de contagem de execução') }, metaToggle, t('mostrar mudanças de metadados/contagem')),
    posEl,
    ibtn('up', t('Mudança anterior') + ' (Alt+↑ / Shift+F7)', () => nav(-1)),
    ibtn('down', t('Próxima mudança') + ' (Alt+↓ / F7)', () => nav(1)),
    ibtn('list', t('Expandir células sem alterações'), () => { list.querySelectorAll<HTMLElement>('.nbd-fold[data-g]').forEach(f => pending.add(f.dataset.g!)); render() }),
    ibtn('compare', t('Ver diff de texto (JSON)'), () => openRawDiff()),
    ibtn('files', t('Abrir arquivo'), () => editors.open(path)))
  const list = h('div', { class: 'nbd-list', tabindex: '-1' })
  const pane = h('div', { class: 'pane nbd-pane' }, head, list)
  const nbMetaNote = h('div', { class: 'nbd-nbmeta' })

  function openRawDiff() {
    if (opts.id?.startsWith('nbdiff:git:')) { const [, , mode, ref] = opts.id.split(':'); openGitDiff(path, mode === 's', ref || undefined); return }
    const l = monaco.editor.createModel(left.text, 'json'), r = monaco.editor.createModel(right.text, 'json')
    const host = h('div', { class: 'monaco-host' })
    const p = h('div', { class: 'pane' }, h('div', { class: 'breadcrumbs' }, h('span', null, rel(path, root)), h('span', { class: 'sep' }, ' · '), h('span', null, `${left.label} ↔ ${right.label} (JSON)`)), host)
    const d = monaco.editor.createDiffEditor(host, { ...baseOptions(app.settings), readOnly: true, originalEditable: false } as any)
    d.setModel({ original: l, modified: r })
    editors.add({ id: id + ':json', kind: 'diff', title: basename(path), desc: 'JSON', pane: p, dispose: () => { d.dispose(); l.dispose(); r.dispose() } })
  }

  function updateDirty() {
    const dirty = [...editedModels].some(([ri, m]) => m.getAlternativeVersionId() !== savedVersions.get(ri))
    if (dirty !== !!tab.dirty) { tab.dirty = dirty; editors.renderTabs() }
  }

  function disposeAll() {
    for (const el of list.querySelectorAll('.nbd-editor, .nbd-src')) io.unobserve(el)
    for (const d of alive) { try { d.dispose() } catch { } }
    alive = []
  }

  /** editor de diff inline com altura automática, criado só quando a célula se aproxima da tela */
  function diffEditor(e: CellEntry): HTMLElement {
    const lang = cellLang(e.right, nbLang)
    const lines = Math.max(e.left!.source.split('\n').length, e.right!.source.split('\n').length)
    const lh = Math.round((app.settings?.fontSize || 14) * 1.5)
    const host = h('div', { class: 'nbd-editor', style: { height: Math.min(lines * 1.5, 40) * lh + 8 + 'px' } })
    ;(host as any)._nbdMount = () => {
      const canEdit = editable && e.ri != null && !e.typeChanged
      const orig = monaco.editor.createModel(e.left!.source, cellLang(e.left, nbLang))
      let mod = canEdit ? editedModels.get(e.ri!) : undefined
      const ownMod = !mod
      if (!mod) mod = monaco.editor.createModel(e.right!.source, lang)
      if (canEdit && ownMod) { editedModels.set(e.ri!, mod); savedVersions.set(e.ri!, mod.getAlternativeVersionId()) }
      const d = monaco.editor.createDiffEditor(host, {
        ...baseOptions(app.settings),
        renderSideBySide: false, useInlineViewWhenSpaceIsLimited: false, readOnly: !canEdit, originalEditable: false,
        automaticLayout: true, scrollBeyondLastLine: false, minimap: { enabled: false }, renderOverviewRuler: false,
        overviewRulerLanes: 0, glyphMargin: false, folding: false, lineNumbersMinChars: 3, stickyScroll: { enabled: false },
        renderMarginRevertIcon: false, ignoreTrimWhitespace: false, contextmenu: false, lineDecorationsWidth: 6,
        hideUnchangedRegions: { enabled: lines > 30, contextLineCount: 3, minimumLineCount: 6, revealLineCount: 10 },
        scrollbar: { vertical: 'hidden', horizontal: 'auto', alwaysConsumeMouseWheel: false, handleMouseWheel: true, horizontalScrollbarSize: 8 },
      } as any)
      d.setModel({ original: orig, modified: mod })
      const me = d.getModifiedEditor()
      const fit = () => { const hh = Math.max(me.getContentHeight(), lh) + 2; if (host.style.height !== hh + 'px') { host.style.height = hh + 'px'; d.layout() } }
      me.onDidContentSizeChange(fit)
      d.onDidUpdateDiff(fit)
      if (canEdit) {
        me.onDidChangeModelContent(updateDirty)
        scopedCommand(me as any, monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => { tab.save?.() })
      }
      requestAnimationFrame(fit)
      alive.push({ dispose: () => { d.dispose(); orig.dispose(); if (!canEdit) mod!.dispose() } })
    }
    io.observe(host)
    return host
  }

  /** fonte estática colorida (células sem diff: adicionadas, removidas, inalteradas) */
  function staticSource(c: NbCell): HTMLElement {
    const pre = h('pre', { class: 'nbd-src' }, c.source || ' ')
    if (c.source) {
      ;(pre as any)._nbdMount = () => monaco.editor.colorize(c.source, cellLang(c, nbLang), { tabSize: app.settings?.tabSize || 4 }).then(html => { pre.innerHTML = html }).catch(() => { })
      io.observe(pre)
    }
    return pre
  }

  function cellView(e: CellEntry, k: number): HTMLElement {
    const c = (e.right || e.left)!
    const tags: any[] = []
    const num = e.ri != null ? `[${e.ri + 1}]` : `[${e.li! + 1}]`
    const statusLabel: Record<string, string> = { modified: t('modificada'), added: t('adicionada'), removed: t('removida'), moved: t('movida'), unchanged: '' }
    if (statusLabel[e.status]) tags.push(h('span', { class: 'nbd-tag st-' + e.status }, statusLabel[e.status]))
    if (e.status === 'moved') tags.push(h('span', { class: 'nbd-note' }, t('da posição {a} para {b}', { a: e.li! + 1, b: e.ri! + 1 })))
    if (e.typeChanged) tags.push(h('span', { class: 'nbd-tag warn' }, t('tipo: {a} → {b}', { a: e.left!.cell_type, b: e.right!.cell_type })))
    if (showMeta && e.execCountChanged) tags.push(h('span', { class: 'nbd-tag meta' }, t('contagem: {a} → {b}', { a: e.left!.execution_count ?? '–', b: e.right!.execution_count ?? '–' })))
    if (showMeta && e.metaChanged) tags.push(h('span', { class: 'nbd-tag meta', title: JSON.stringify(e.left!.metadata) + '\n→\n' + JSON.stringify(e.right!.metadata) }, t('metadados alterados')))

    const extra = h('div', { class: 'nbd-extra' })
    const tools: any[] = []
    // saídas
    const hasOut = (e.left?.outputs.length || 0) + (e.right?.outputs.length || 0) > 0
    const outsOpen = { v: e.status === 'unchanged' && e.outputsChanged }
    const showOuts = () => {
      extra.querySelector('.nbd-outs')?.remove()
      if (!outsOpen.v) return
      const cols = e.left && e.right
        ? [outputsCol(t('Antes'), e.left.outputs, 'old'), outputsCol(t('Depois'), e.right.outputs, 'new')]
        : [outputsCol(e.left ? t('Antes') : t('Depois'), c.outputs, e.left ? 'old' : 'new')]
      extra.append(h('div', { class: 'nbd-outs' + (cols.length === 1 ? ' single' : '') }, cols))
    }
    if (e.outputsChanged) tools.push(h('button', { class: 'nbd-badge out', title: t('Comparar saídas antigas e novas'), onclick: () => { outsOpen.v = !outsOpen.v; showOuts() } }, icon('output', 'icon xs'), t('saídas alteradas')))
    else if (hasOut && c.cell_type === 'code' && (e.status === 'added' || e.status === 'removed')) tools.push(h('button', { class: 'nbd-badge', onclick: () => { outsOpen.v = !outsOpen.v; showOuts() } }, icon('output', 'icon xs'), t('saídas ({n})', { n: c.outputs.length })))
    // markdown renderizado
    if (c.cell_type === 'markdown' || e.left?.cell_type === 'markdown') {
      let open = false
      tools.push(h('button', { class: 'nbd-badge', title: t('Ver markdown renderizado'), onclick: () => {
        open = !open
        extra.querySelector('.nbd-mds')?.remove()
        if (!open) return
        const cols = e.left && e.right && e.sourceChanged
          ? [mdCol(t('Antes'), e.left.source, 'old'), mdCol(t('Depois'), e.right.source, 'new')]
          : [mdCol('', c.source, '')]
        extra.prepend(h('div', { class: 'nbd-outs nbd-mds' + (cols.length === 1 ? ' single' : '') }, cols))
      } }, icon('eye', 'icon xs'), t('renderizado')))
    }

    const body = (e.status === 'modified' || (e.status === 'moved' && e.sourceChanged)) ? diffEditor(e) : staticSource(c)
    const el = h('div', { class: `nbd-cell st-${e.status}` + (isChanged(e, showMeta) ? ' changed' : ''), 'data-k': String(k) },
      h('div', { class: 'nbd-cell-head' },
        h('span', { class: 'nbd-num' }, num),
        h('span', { class: 'nbd-type' }, c.cell_type),
        tags, h('span', { class: 'grow' }), tools),
      body, extra)
    showOuts()
    return el
  }

  function render() {
    const keepScroll = list.scrollTop
    disposeAll()
    list.replaceChildren()
    navTargets = []
    cur = -1
    let add = 0, del = 0, mod = 0, mv = 0, outs = 0
    for (const e of entries) {
      if (e.status === 'added') add++
      else if (e.status === 'removed') del++
      else if (e.status === 'moved') mv++
      else if (e.status === 'modified') mod++
      else if (isChanged(e, showMeta)) outs++
    }
    counts.replaceChildren(...[
      h('span', { class: 'c-add', title: t('células adicionadas') }, `+${add}`),
      h('span', { class: 'c-del', title: t('células removidas') }, `−${del}`),
      h('span', { class: 'c-mod', title: t('células modificadas') }, `~${mod}`),
      mv ? h('span', { class: 'c-mv', title: t('células movidas') }, `↕${mv}`) : null,
      outs ? h('span', { class: 'c-out', title: t('células só com saídas/metadados alterados') }, `◐${outs}`) : null].filter(Boolean) as HTMLElement[])
    if (showMeta && !metadataEqual(A.metadata, B.metadata)) {
      nbMetaNote.replaceChildren(icon('info', 'icon xs'), t('Metadados do notebook alterados'))
      nbMetaNote.title = JSON.stringify(A.metadata, null, 1) + '\n→\n' + JSON.stringify(B.metadata, null, 1)
      list.append(nbMetaNote)
    }
    if (!entries.length) list.append(h('div', { class: 'nbd-emptynb' }, t('Os dois notebooks estão vazios.')))
    let i = 0
    while (i < entries.length) {
      if (isChanged(entries[i], showMeta)) {
        const el = cellView(entries[i], i)
        navTargets.push(el); list.append(el); i++
        continue
      }
      let j = i
      while (j < entries.length && !isChanged(entries[j], showMeta)) j++
      const gid = `${i}-${j}`
      const n = j - i
      if (pending.has(gid)) {
        const wrap = h('div', { class: 'nbd-group' },
          h('div', { class: 'nbd-fold open', onclick: () => { pending.delete(gid); render() } }, icon('chevD', 'icon xs'), t('{n} células sem alterações', { n }), ' — ', t('recolher')))
        for (let k = i; k < j; k++) wrap.append(cellView(entries[k], k))
        list.append(wrap)
      } else {
        list.append(h('div', { class: 'nbd-fold', 'data-g': gid, onclick: () => { pending.add(gid); render() } },
          icon('chevR', 'icon xs'), n === 1 ? t('1 célula sem alterações') : t('{n} células sem alterações', { n })))
      }
      i = j
    }
    if (entries.length && !navTargets.length) list.prepend(h('div', { class: 'nbd-same' }, icon('check', 'icon xs'), t('Nenhuma mudança relevante nas células.')))
    updatePos()
    list.scrollTop = keepScroll
  }

  function updatePos() { posEl.textContent = navTargets.length ? `${cur < 0 ? '–' : cur + 1}/${navTargets.length}` : '' }

  function nav(dir: number) {
    if (!navTargets.length) return
    if (cur < 0) {
      // a partir da posição de rolagem atual
      const top = list.scrollTop + 4
      const idx = navTargets.findIndex(el => el.offsetTop - list.offsetTop >= top)
      cur = dir > 0 ? (idx < 0 ? 0 : idx) : (idx <= 0 ? navTargets.length - 1 : idx - 1)
    } else cur = (cur + dir + navTargets.length) % navTargets.length
    navTargets.forEach((el, k) => el.classList.toggle('cur', k === cur))
    navTargets[cur].scrollIntoView({ block: 'start', behavior: 'smooth' })
    updatePos()
  }

  // Alt+↑/↓ e F7/Shift+F7 — em fase de captura, para valer também com o foco dentro de um editor
  pane.addEventListener('keydown', (ev: KeyboardEvent) => {
    const down = (ev.altKey && ev.key === 'ArrowDown') || (ev.key === 'F7' && !ev.shiftKey)
    const up = (ev.altKey && ev.key === 'ArrowUp') || (ev.key === 'F7' && ev.shiftKey)
    if (!down && !up) return
    ev.preventDefault(); ev.stopPropagation()
    nav(down ? 1 : -1)
  }, true)

  const tab: Tab = {
    id, kind: 'nbdiff', title: basename(path), desc: opts.desc || 'nb diff', pane,
    focus: () => list.focus({ preventScroll: true }),
    dispose: () => { disposeAll(); io.disconnect(); for (const m of editedModels.values()) m.dispose(); editedModels.clear() },
    save: async () => {
      if (!editable || !editedModels.size) return true
      const open = editors.tabs.find(x => x.kind === 'notebook' && x.path === path)
      if (open?.dirty && !(await confirm(t('O notebook está aberto com alterações não salvas'), t('Salvar daqui sobrescreve o arquivo. Continuar?')))) return false
      try {
        const raw = JSON.parse(JSON.stringify(B.raw))
        for (const [ri, m] of editedModels) if (raw.cells?.[ri]) raw.cells[ri].source = splitLines(m.getValue())
        const text = JSON.stringify(raw, null, 1) + '\n'
        await api('/api/file', { path, text })
        for (const [ri, m] of editedModels) savedVersions.set(ri, m.getAlternativeVersionId())
        updateDirty()
        events.emit('saved', path)
        return true
      } catch (err: any) { toast(t('Erro ao salvar: {msg}', { msg: err.message }), 'err'); return false }
    },
  }

  entries = alignNotebooks(A, B)
  render()
  editors.add(tab)
  return tab
}

/** Diff de notebook do git: mesmos lados que openGitDiff (HEAD/índice/cópia de trabalho ou commit^ ↔ commit). */
export async function openNotebookGitDiff(path: string, staged: boolean, ref?: string): Promise<Tab | null> {
  const root = app.git?.root || app.folder
  const id = `nbdiff:git:${staged ? 's' : 'w'}:${ref || ''}:${path}`
  const ex = editors.tabs.find(x => x.id === id)
  if (ex) { editors.activate(ex); return ex }
  const show = (r: string) => api('/api/git/show?' + qs({ root, file: path, ref: r }))
  try {
    const l = await show(ref ? ref + '^' : staged ? 'HEAD' : ':0')
    let leftText: string = l.text
    if (!l.exists && !staged && !ref) leftText = (await show('HEAD')).text
    let rightText: string
    if (ref || staged) rightText = (await show(ref || ':0')).text
    else {
      const r = await api('/api/file?' + qs({ path }))
      if (r.error) throw new Error(r.error)
      rightText = r.text || ''
    }
    const leftLabel = ref ? `${ref.slice(0, 8)}^` : staged ? 'HEAD' : t('Índice')
    const rightLabel = ref ? ref.slice(0, 8) : staged ? t('Índice (staged)') : t('Cópia de trabalho')
    const tab = await openNotebookDiff(path, { text: leftText, label: leftLabel }, { text: rightText, label: rightLabel, editable: !ref && !staged },
      { id, desc: ref ? ref.slice(0, 7) : staged ? 'staged' : 'diff' })
    if (!tab) await openGitDiff(path, staged, ref) // JSON inválido: cai para o diff de texto
    return tab
  } catch (e: any) {
    toast(t('Erro ao abrir diff do notebook: {msg}', { msg: e.message }), 'err')
    return null
  }
}
