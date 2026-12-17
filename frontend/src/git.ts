// Git: painel de controle de versão, histórico em grafo, marcações na margem, blame e editor de merge com IA.
import { t } from './i18n'
import { monaco, baseOptions, languageOf } from './monaco'
import { h, icon, ibtn, api, qs, toast, events, basename, rel, quickPick, prompt, confirm, menu, debounce, timeAgo, choose, upath } from './ui'
import { app } from './state'
import { openNotebookGitDiff } from './nbdiff'
/** .ipynb abre o diff por célula; o resto, o diff de texto. */
const smartDiff = (path: string, staged: boolean, ref?: string) => path.endsWith('.ipynb') ? openNotebookGitDiff(path, staged, ref) : openGitDiff(path, staged, ref)
import { editors, docs, openGitDiff, openClaudeDiff, Tab } from './editors'

const LETTER: Record<string, string> = { M: 'M', A: 'A', D: 'D', R: 'R', C: 'C', U: 'U', '?': 'U', T: 'M' }
const gitRun = (action: string, extra: any = {}) => api('/api/git/action', { root: app.git?.root || app.folder, action, ...extra })

class Scm {
  el: HTMLElement
  body: HTMLElement
  msg!: HTMLTextAreaElement
  amend = false
  status: any = null
  collapsed = new Set<string>()
  branchEl!: HTMLElement
  busy = false

  constructor() {
    this.body = h('div', { class: 'view-body' })
    this.el = h('div', { style: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 } }, this.body)
    events.on('saved', () => this.refreshSoon())
    events.on('fs-changed', () => this.refreshSoon())
    addEventListener('focus', () => this.refreshSoon())
    setInterval(() => { if (!document.hidden) this.refresh() }, 8000)
  }
  head() {
    return [
      ibtn('check', 'Commit (Ctrl+Enter)', () => this.commit()),
      ibtn('refresh', t('Atualizar'), () => this.refresh()),
      ibtn('history', t('Histórico (grafo)'), () => openHistory()),
      ibtn('more', t('Mais ações'), e => this.moreMenu(e)),
    ]
  }
  moreMenu(e: MouseEvent) {
    const s = this.status
    menu(e.clientX, e.clientY, [
      { label: 'Pull', action: () => this.act('pull', {}, t('Pull concluído')) },
      { label: 'Pull (rebase)', action: () => this.act('pull', { rebase: true }, t('Pull concluído')) },
      { label: 'Push', action: () => this.act('push', {}, t('Push concluído')) },
      { label: 'Fetch', action: () => this.act('fetch', {}, t('Fetch concluído')) },
      { sep: true, label: '' },
      { label: t('Trocar de branch…'), action: () => this.branches() },
      { label: t('Criar branch…'), action: () => this.createBranch() },
      { label: t('Fazer merge de uma branch na atual…'), action: () => this.mergeBranch() },
      { sep: true, label: '' },
      { label: t('Stash (guardar alterações)'), action: () => this.act('stash', {}, t('Alterações guardadas no stash')) },
      { label: t('Stash pop (recuperar)'), action: () => this.act('stashPop', {}, t('Stash aplicado')) },
      { sep: true, label: '' },
      { label: t('Stage de tudo'), action: () => this.act('stageAll') },
      { label: t('Unstage de tudo'), action: () => this.act('unstageAll') },
      s?.state === 'merge' ? { label: t('Abortar merge'), action: () => this.act('mergeAbort', {}, t('Merge abortado')) } : null,
      s?.state === 'rebase' ? { label: t('Abortar rebase'), action: () => this.act('rebaseAbort', {}, t('Rebase abortado')) } : null,
    ])
  }

  refreshSoon = debounce(() => this.refresh(), 400)
  async refresh() {
    let s: any
    try { s = await api('/api/git/status?' + qs({ path: app.folder })) } catch { return }
    this.status = s
    app.git = s.repo ? s : null
    app.gitFiles.clear()
    if (s.repo) for (const f of s.files) app.gitFiles.set(s.root + '/' + f.path, f.conflict ? 'C' : f.untracked ? 'Q' : LETTER[f.y !== '.' ? f.y : f.x] || 'M')
    events.emit('git-status', s)
    this.render()
  }

  render() {
    const s = this.status
    if (!s) return
    if (!s.repo) {
      this.body.replaceChildren(h('div', { class: 'empty-hint' }, t('Esta pasta não é um repositório Git.'), h('br'), h('br'),
        h('button', { class: 'btn', onclick: () => this.act('init', {}, t('Repositório criado')) }, t('Inicializar repositório'))))
      return
    }
    const conflicts = s.files.filter((f: any) => f.conflict)
    const staged = s.files.filter((f: any) => !f.conflict && !f.untracked && f.x !== '.')
    const changes = s.files.filter((f: any) => !f.conflict && (f.untracked || f.y !== '.'))
    const b = s.branch
    const keep = this.msg?.value ?? ''
    this.msg = h('textarea', { class: 'input', placeholder: t('Mensagem (Ctrl+Enter para commit em "{branch}")', { branch: b.head }), value: keep }) as HTMLTextAreaElement
    if (s.state === 'merge' && !keep && s.mergeMsg) this.msg.value = s.mergeMsg.split('\n').filter((l: string) => !l.startsWith('#')).join('\n').trim()
    this.msg.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); this.commit() } })
    const commitBtn = h('button', { class: 'btn', style: { flex: 1 }, onclick: () => this.commit() }, icon('check', 'icon xs'), s.state === 'merge' ? t('Concluir merge') : staged.length ? 'Commit' : t('Commit de tudo'))
    const sync = b.ahead || b.behind ? h('button', { class: 'btn ghost', title: t('Sincronizar (pull + push)'), onclick: () => this.sync() }, icon('sync', 'icon xs'), `${b.behind}↓ ${b.ahead}↑`) : null
    const section = (key: string, title: string, files: any[], kind: 'conflict' | 'staged' | 'changes') => {
      if (!files.length) return null
      const open = !this.collapsed.has(key)
      const acts = h('span', { class: 'row', style: { gap: '0' } },
        kind === 'staged' ? ibtn('minus', t('Unstage de tudo'), () => this.act('unstageAll')) : null,
        kind === 'changes' ? ibtn('undo', t('Descartar todas as alterações'), () => this.discard(files)) : null,
        kind === 'changes' ? ibtn('plus', t('Stage de tudo'), () => this.act('stageAll')) : null)
      return [h('div', { class: 'scm-sec', onclick: () => { open ? this.collapsed.add(key) : this.collapsed.delete(key); this.render() } },
        icon(open ? 'chevD' : 'chevR', 'icon xs'), title, acts, h('span', { class: 'cnt' }, files.length)),
      ...(open ? files.map(f => this.fileRow(f, kind)) : [])]
    }
    const banner = s.state ? h('div', { class: 'scm-banner' },
      h('div', null, h('b', null, { merge: t('Merge em andamento'), rebase: t('Rebase em andamento'), 'cherry-pick': t('Cherry-pick em andamento'), revert: t('Revert em andamento') }[s.state as string] || s.state),
        conflicts.length ? ' — ' + t('{n} arquivo(s) com conflito', { n: conflicts.length }) : ' — ' + t('sem conflitos pendentes')),
      h('div', { class: 'row' },
        conflicts.length ? h('button', { class: 'btn sm', onclick: () => openMerge(s.root + '/' + conflicts[0].path) }, t('Resolver conflitos')) : null,
        conflicts.length ? h('button', { class: 'btn sm claude', onclick: () => this.aiResolveAll(conflicts) }, '✻ ' + t('Resolver todos com IA')) : null,
        !conflicts.length && s.state === 'merge' ? h('button', { class: 'btn sm', onclick: () => this.commit() }, t('Concluir merge')) : null,
        !conflicts.length && s.state === 'rebase' ? h('button', { class: 'btn sm', onclick: () => this.act('rebaseContinue', {}, t('Rebase continuado')) }, t('Continuar rebase')) : null,
        h('button', { class: 'btn sm ghost', onclick: () => this.act(s.state === 'rebase' ? 'rebaseAbort' : 'mergeAbort', {}, t('Abortado')) }, t('Abortar')))) : null
    this.body.replaceChildren(...[
      h('div', { class: 'scm-commit' },
        h('div', { class: 'row', style: { fontSize: '12px', color: 'var(--fg-dim)' } },
          h('span', { class: 'row', style: { gap: '4px', cursor: 'pointer' }, title: t('Trocar de branch'), onclick: () => this.branches() }, icon('branch', 'icon xs'), b.head || t('(desanexado)')),
          b.upstream ? h('span', { style: { color: 'var(--muted)' } }, '→ ' + b.upstream) : null),
        this.msg,
        h('div', { class: 'row' }, commitBtn, sync,
          h('button', { class: 'btn ghost claude', title: t('Gerar mensagem de commit com o Claude'), onclick: () => this.aiMessage() }, '✻'),
          h('button', { class: 'btn ghost', title: t('Revisar as alterações com o Claude antes do commit (bugs, erros, coisas esquecidas)'), onclick: () => this.aiReview() }, icon('eye', 'icon xs'), t('Revisar')),
          ibtn('more', t('Opções'), e => menu(e.clientX, e.clientY, [
            { label: (this.amend ? '☑ ' : '☐ ') + t('Amend (alterar último commit)'), action: () => { this.amend = !this.amend; this.render() } },
            { label: t('Commit e push'), action: async () => { if (await this.commit()) this.act('push', {}, t('Push concluído')) } },
          ])))),
      banner,
      ...(section('conflicts', t('Conflitos de merge'), conflicts, 'conflict') || []),
      ...(section('staged', 'Staged', staged, 'staged') || []),
      ...(section('changes', t('Alterações'), changes, 'changes') || []),
      !s.files.length ? h('div', { class: 'empty-hint' }, t('Nenhuma alteração.') + ' ', h('a', { href: '#', onclick: (e: Event) => { e.preventDefault(); openHistory() } }, t('Ver histórico'))) : null,
    ].filter(Boolean) as Node[])
  }

  fileRow(f: any, kind: 'conflict' | 'staged' | 'changes') {
    const root = this.status.root
    const abs = root + '/' + f.path
    const letter = f.conflict ? '!' : f.untracked ? 'U' : LETTER[kind === 'staged' ? f.x : f.y] || f.y
    const cls = f.conflict ? 'g-C' : f.untracked ? 'g-Q' : 'g-' + (LETTER[kind === 'staged' ? f.x : f.y] || 'M')
    const dir = f.path.includes('/') ? f.path.replace(/\/[^/]*$/, '') : ''
    const deleted = (kind === 'staged' ? f.x : f.y) === 'D'
    return h('div', {
      class: 'scm-file', title: f.path,
      onclick: () => kind === 'conflict' ? openMerge(abs) : f.untracked ? editors.open(abs) : deleted ? smartDiff(abs, kind === 'staged') : smartDiff(abs, kind === 'staged'),
      oncontextmenu: (e: MouseEvent) => { e.preventDefault(); menu(e.clientX, e.clientY, [
        { label: t('Abrir arquivo'), action: () => editors.open(abs) },
        { label: t('Abrir diff'), action: () => smartDiff(abs, kind === 'staged') },
        kind === 'conflict' ? { label: t('Aceitar a versão atual (ours) inteira'), action: () => this.act('resolve', { paths: [f.path], side: 'ours' }) } : null,
        kind === 'conflict' ? { label: t('Aceitar a versão entrante (theirs) inteira'), action: () => this.act('resolve', { paths: [f.path], side: 'theirs' }) } : null,
        { label: t('Histórico do arquivo'), action: () => openHistory(f.path) },
        { label: t('Copiar caminho'), action: () => navigator.clipboard.writeText(abs) },
      ]) },
    }, h('span', { class: 'fi ' + cls }, ''), h('span', { class: 'n' }, basename(f.path)), h('span', { class: 'p' }, dir),
      h('span', { class: 'acts' },
        kind !== 'staged' && !f.untracked && kind !== 'conflict' ? ibtn('undo', t('Descartar alterações'), () => this.discard([f])) : null,
        f.untracked ? ibtn('trash', t('Excluir arquivo não rastreado'), () => this.discard([f])) : null,
        ibtn('files', t('Abrir arquivo'), () => editors.open(abs)),
        kind === 'staged' ? ibtn('minus', 'Unstage', () => this.act('unstage', { paths: [f.path] })) : ibtn('plus', kind === 'conflict' ? t('Marcar como resolvido') : 'Stage', () => this.act('stage', { paths: [f.path] }))),
      h('span', { class: 's ' + cls }, letter))
  }

  async act(action: string, extra: any = {}, okMsg = '') {
    if (this.busy) return
    this.busy = true
    const tt = ['push', 'pull', 'fetch'].includes(action) ? toast(`git ${action}…`, 'info', 0) : null
    try {
      const r = await gitRun(action, extra)
      if (!r.ok) {
        const conflict = /CONFLICT|conflict/.test((r.out || '') + (r.error || ''))
        toast((conflict ? t('Conflitos encontrados — resolva no painel do Git.') + '\n' : '') + (r.error || r.out || t('falhou')), conflict ? 'warn' : 'err', 10000)
      } else if (okMsg) toast(okMsg, 'ok', 2500)
      return r.ok
    } finally {
      tt?.remove()
      this.busy = false
      await this.refresh()
      editors.checkExternal()
      events.emit('fs-changed')
    }
  }
  async discard(files: any[]) {
    const names = files.map(f => f.path).join('\n')
    if (!(await confirm(t('Descartar alterações?'), t('Isto não pode ser desfeito:') + '\n' + names.slice(0, 800), t('Descartar'), true))) return
    await this.act('discard', { paths: files.map(f => f.path), untracked: files.filter(f => f.untracked).map(f => f.path) })
  }
  async commit(): Promise<boolean> {
    const s = this.status
    if (!s?.repo) return false
    const msg = this.msg.value.trim()
    if (!msg) { toast(t('Escreva uma mensagem de commit (ou use ✻ para gerar)'), 'warn'); this.msg.focus(); return false }
    if (s.files.some((f: any) => f.conflict)) { toast(t('Ainda há conflitos não resolvidos'), 'warn'); return false }
    await editors.saveAll()
    const staged = s.files.some((f: any) => !f.untracked && f.x !== '.')
    if (!staged && s.state !== 'merge') {
      const c = await choose(t('Nada em stage'), t('Fazer commit de todas as alterações (incluindo arquivos novos)?'), [t('Stage de tudo e commit')])
      if (c !== 0) return false
      await gitRun('stageAll')
    }
    const ok = await this.act('commit', { message: msg, amend: this.amend }, t('Commit criado'))
    if (ok) { this.msg.value = ''; this.amend = false; this.render() }
    return !!ok
  }
  async sync() {
    if (await this.act('pull', {}, '')) await this.act('push', {}, t('Sincronizado'))
  }
  /** Revisão opcional com IA: manda o diff (staged, ou tudo) para o chat do Claude. */
  async aiReview() {
    const root = this.status?.root
    if (!root) return
    let staged = 1
    let d = await api('/api/git/diff?' + qs({ root, staged: 1 }))
    if (!d.diff.trim()) { staged = 0; d = await api('/api/git/diff?' + qs({ root, staged: 0 })) }
    if (!d.diff.trim()) { toast(t('Nenhuma alteração para revisar'), 'warn'); return }
    const diff = d.diff.length > 60000 ? d.diff.slice(0, 60000) + '\n[… diff truncado …]' : d.diff
    const what = staged ? t('as alterações preparadas (staged) para o próximo commit') : t('as alterações ainda não commitadas')
    events.emit('chat-send', t('Revise {what} antes do commit. Aponte bugs, erros de lógica, casos de borda, código de depuração ou segredos esquecidos e problemas de desempenho, citando arquivo e linha; diga também o que está bom. Seja direto e priorize o que é importante. Não altere arquivos.', { what }) + '\n\n```diff\n' + diff + '\n```')
  }
  async aiMessage() {
    const root = this.status?.root
    if (!root) return
    let d = await api('/api/git/diff?' + qs({ root, staged: 1 }))
    if (!d.diff.trim()) d = await api('/api/git/diff?' + qs({ root, staged: 0 }))
    if (!d.diff.trim()) { toast(t('Nenhuma alteração para descrever'), 'warn'); return }
    const log = await api('/api/git/log?' + qs({ root, n: 10, all: 0 }))
    const tt = toast('✻ ' + t('Claude está escrevendo a mensagem…'), 'info', 0)
    const r = await api('/api/ai/commit-message', { root, diff: d.diff, recent: log.commits.map((c: any) => c.subject).join('\n') }).catch(e => ({ ok: false, message: String(e) }))
    tt.remove()
    if (!r.ok) { toast(r.message, 'err'); return }
    this.msg.value = r.message
    this.msg.focus()
  }
  async branches() {
    const r = await api('/api/git/branches?' + qs({ root: this.status.root }))
    const items = [{ label: '+ ' + t('Criar nova branch…'), detail: '', value: '__new' },
      ...r.branches.map((b: any) => ({ label: (b.current ? '● ' : '') + b.name, detail: `${b.remote ? t('remota') + ' · ' : ''}${b.date} · ${b.subject}`, value: b.name }))]
    const v = await quickPick<string>(items, { placeholder: t('Trocar para a branch…') })
    if (!v) return
    if (v === '__new') return this.createBranch()
    const local = v.replace(/^[^/]+\//, '')
    const isRemote = r.branches.find((b: any) => b.name === v)?.remote
    await this.act('checkout', { branch: isRemote && !r.branches.some((b: any) => !b.remote && b.name === local) ? local : v }, t('Agora em {branch}', { branch: v }))
  }
  async createBranch() {
    const n = await prompt(t('Nome da nova branch'), '', t('feature/minha-mudanca'))
    if (n) await this.act('createBranch', { branch: n.trim() }, t('Branch {name} criada', { name: n }))
  }
  async mergeBranch() {
    const r = await api('/api/git/branches?' + qs({ root: this.status.root }))
    const v = await quickPick(r.branches.filter((b: any) => !b.current).map((b: any) => ({ label: b.name, detail: b.subject, value: b.name })), { placeholder: t('Merge em {branch} de…', { branch: this.status.branch.head }) })
    if (v) await this.act('merge', { branch: v }, t('Merge de {branch} concluído', { branch: v }))
  }
  async aiResolveAll(conflicts: any[]) {
    if (!(await confirm(t('Resolver todos os conflitos com o Claude?'), t('{n} arquivo(s). Cada proposta abre como diff para você revisar antes de aceitar.', { n: conflicts.length }), t('Resolver')))) return
    for (const f of conflicts) await aiResolveFile(this.status.root + '/' + f.path, this.status.root)
  }
}
export const scm = new Scm()

// ── histórico em grafo ──
const LANE_COLORS = ['#b47fe0', '#4ec98b', '#6cb6ff', '#e2c06b', '#f0707a', '#4fc1ff', '#f08d49', '#c586c0']
export async function openHistory(file?: string) {
  const root = app.git?.root || app.folder
  const id = 'history:' + (file || '')
  const ex = editors.tabs.find(t => t.id === id)
  if (ex) { editors.activate(ex); return }
  const list = h('div', { class: 'graph', style: { flex: 1, overflow: 'auto' } })
  const detail = h('div', { class: 'commit-detail', style: { display: 'none' } })
  const pane = h('div', { class: 'pane' }, h('div', { class: 'breadcrumbs' }, icon('history', 'icon xs'), file ? t('Histórico de {file}', { file: rel(file, root) }) : t('Histórico do repositório'),
    h('div', { class: 'actions' }, ibtn('refresh', t('Atualizar'), () => load()))), list, detail)
  const tab: Tab = { id, kind: 'diff', title: file ? t('Histórico: {name}', { name: basename(file) }) : t('Histórico Git'), pane }
  editors.add(tab)
  async function load() {
    const r = await api('/api/git/log?' + qs({ root, n: 600, file: file ? rel(file, root) : null, all: file ? 0 : 1 }))
    const rows = layout(r.commits)
    const maxLanes = Math.max(1, ...rows.map(x => x.width))
    const W = 14, H = 26
    list.replaceChildren(...rows.map(row => {
      const c = row.c
      const svgW = maxLanes * W + 8
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      svg.setAttribute('width', String(svgW)); svg.setAttribute('height', String(H))
      let inner = ''
      for (const e of row.edges) {
        const x1 = e.from * W + W / 2 + 4, x2 = e.to * W + W / 2 + 4
        const y1 = e.half === 'bottom' ? H / 2 : 0, y2 = e.half === 'top' ? H / 2 : H
        inner += `<path d="M${x1} ${y1} C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}" stroke="${LANE_COLORS[e.color % LANE_COLORS.length]}" stroke-width="2" fill="none"/>`
      }
      const cx = row.lane * W + W / 2 + 4
      inner += `<circle cx="${cx}" cy="${H / 2}" r="${c.parents.length > 1 ? 3.5 : 4.5}" fill="${c.parents.length > 1 ? '#1e1e1e' : LANE_COLORS[row.color % LANE_COLORS.length]}" stroke="${LANE_COLORS[row.color % LANE_COLORS.length]}" stroke-width="2"/>`
      svg.innerHTML = inner
      const refs = c.refs.map((r: string) => {
        const head = r.startsWith('HEAD -> ')
        const name = r.replace('HEAD -> ', '').replace('tag: ', '')
        const cls = head ? 'head' : r.startsWith('tag: ') ? 'tag' : name.includes('/') ? 'remote' : 'branch'
        return h('span', { class: 'ref ' + cls }, name)
      })
      return h('div', {
        class: 'gr', onclick: (e: MouseEvent) => { list.querySelectorAll('.gr.on').forEach(x => x.classList.remove('on')); (e.currentTarget as HTMLElement).classList.add('on'); showCommit(c.hash) },
        oncontextmenu: (e: MouseEvent) => { e.preventDefault(); commitMenu(e, c) },
      }, svg, ...refs, h('span', { class: 's' }, c.subject), h('span', { class: 'a' }, c.author), h('span', { class: 'a' }, timeAgo(c.time)), h('span', { class: 'a', style: { fontFamily: 'var(--mono)' } }, c.hash.slice(0, 7)))
    }))
  }
  async function showCommit(hash: string) {
    const c = await api('/api/git/commit?' + qs({ root, hash }))
    detail.style.display = ''
    detail.replaceChildren(
      h('div', { class: 'row' }, h('b', { style: { fontFamily: 'var(--mono)' } }, c.hash.slice(0, 10)), h('span', { style: { color: 'var(--muted)' } }, c.author + ' · ' + c.date),
        h('span', { style: { flex: 1 } }), ibtn('x', t('Fechar'), () => { detail.style.display = 'none' })),
      h('div', { class: 'msgx' }, c.message),
      ...c.files.map((f: any) => h('div', { class: 'scm-file', onclick: () => smartDiff(root + '/' + f.path, false, c.hash) },
        h('span', { class: 's g-' + f.status }, f.status), h('span', { class: 'n' }, basename(f.path)), h('span', { class: 'p' }, f.path))))
  }
  function commitMenu(e: MouseEvent, c: any) {
    menu(e.clientX, e.clientY, [
      { label: t('Copiar hash'), action: () => navigator.clipboard.writeText(c.hash) },
      { label: t('Checkout deste commit (detached)'), action: () => scm.act('checkoutCommit', { hash: c.hash }, t('Checkout feito')) },
      { label: t('Criar branch aqui…'), action: async () => { const n = await prompt(t('Nome da branch')); if (n) scm.act('createBranch', { branch: n, from: c.hash }, t('Branch criada')) } },
      { label: t('Cherry-pick na branch atual'), action: () => scm.act('cherryPick', { hash: c.hash }, t('Cherry-pick feito')) },
      { label: t('Reverter commit (novo commit)'), action: () => scm.act('revertCommit', { hash: c.hash }, t('Commit revertido')) },
      { sep: true, label: '' },
      { label: t('Reset (mixed) até aqui'), action: async () => { if (await confirm('Reset --mixed?', t('Os commits depois deste viram alterações não commitadas.'), 'Reset')) scm.act('resetTo', { hash: c.hash, mode: 'mixed' }, t('Reset feito')) } },
      { label: t('Reset (hard) até aqui'), action: async () => { if (await confirm('Reset --hard?', t('Descarta commits e alterações depois deste. Não dá para desfazer facilmente.'), 'Reset --hard', true)) scm.act('resetTo', { hash: c.hash, mode: 'hard' }, t('Reset feito')) } },
      { sep: true, label: '' },
      { label: '✻ ' + t('Pedir ao Claude para explicar este commit'), action: () => events.emit('chat-send', `Explique o commit ${c.hash} ("${c.subject}"): o que muda e por quê. Use git show.`) },
    ])
  }
  load()
}

/** distribui commits em faixas (lanes) para desenhar o grafo */
function layout(commits: any[]) {
  const lanes: (string | null)[] = []
  const colors: number[] = []
  let nextColor = 0
  const rows: any[] = []
  for (const c of commits) {
    let lane = lanes.indexOf(c.hash)
    if (lane < 0) { lane = lanes.indexOf(null); if (lane < 0) lane = lanes.length; lanes[lane] = c.hash; colors[lane] = nextColor++ }
    const edges: any[] = []
    // linhas que passam por esta linha (outras faixas) e que chegam neste commit
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i] == null) continue
      if (lanes[i] === c.hash) edges.push({ from: i, to: lane, half: 'top', color: colors[i] })
      else edges.push({ from: i, to: i, color: colors[i] })
    }
    for (let i = 0; i < lanes.length; i++) if (i !== lane && lanes[i] === c.hash) lanes[i] = null
    const color = colors[lane]
    const parents: string[] = c.parents
    if (!parents.length) lanes[lane] = null
    else {
      lanes[lane] = parents[0]
      edges.push({ from: lane, to: lane, half: 'bottom', color })
      for (const p of parents.slice(1)) {
        let pl = lanes.indexOf(p)
        if (pl < 0) { pl = lanes.indexOf(null); if (pl < 0) pl = lanes.length; lanes[pl] = p; colors[pl] = nextColor++ }
        edges.push({ from: lane, to: pl, half: 'bottom', color: colors[pl] })
      }
    }
    // remove arestas "passando" duplicadas da faixa do próprio commit
    const filtered = edges.filter(e => !(e.from === lane && e.to === lane && !e.half))
    while (lanes.length && lanes[lanes.length - 1] == null) lanes.pop()
    rows.push({ c, lane, color, edges: filtered, width: Math.max(lanes.length, lane + 1) })
  }
  return rows
}

// ── editor de merge ──
type Conflict = { start: number, mid: number, base?: number, end: number, ours: string, theirs: string, baseText?: string, oursLabel: string, theirsLabel: string }
function parseConflicts(model: monaco.editor.ITextModel): Conflict[] {
  const out: Conflict[] = []
  const n = model.getLineCount()
  let cur: any = null
  for (let i = 1; i <= n; i++) {
    const l = model.getLineContent(i)
    if (l.startsWith('<<<<<<<')) cur = { start: i, oursLabel: l.slice(8).trim() }
    else if (cur && l.startsWith('|||||||')) cur.base = i
    else if (cur && l.startsWith('=======')) cur.mid = i
    else if (cur && cur.mid && l.startsWith('>>>>>>>')) {
      cur.end = i; cur.theirsLabel = l.slice(8).trim()
      const get = (a: number, b: number) => a > b ? '' : model.getValueInRange(new monaco.Range(a, 1, b, model.getLineMaxColumn(b))) + '\n'
      cur.ours = get(cur.start + 1, (cur.base || cur.mid) - 1)
      cur.baseText = cur.base ? get(cur.base + 1, cur.mid - 1) : undefined
      cur.theirs = get(cur.mid + 1, cur.end - 1)
      out.push(cur); cur = null
    }
  }
  return out
}

const mergeModels = new Set<string>()
let lensRegistered = false
function registerLens() {
  if (lensRegistered) return
  lensRegistered = true
  const resolveCmd = monaco.editor.registerCommand('wb.resolveConflict', (_a, uri: string, idx: number, how: string) => {
    const model = monaco.editor.getModel(monaco.Uri.parse(uri))
    if (!model) return
    const c = parseConflicts(model)[idx]
    if (!c) return
    if (how === 'ai') { aiResolveBlock(model, c); return }
    const text = how === 'ours' ? c.ours : how === 'theirs' ? c.theirs : how === 'both' ? c.ours + c.theirs : how === 'base' ? (c.baseText || '') : ''
    model.pushEditOperations([], [{ range: new monaco.Range(c.start, 1, c.end + 1, 1), text }], () => null)
  })
  void resolveCmd
  for (const lang of ['python', 'julia', 'plaintext', 'markdown', 'json', 'javascript', 'typescript', 'yaml', 'ini', 'shell', 'cpp', 'html', 'css', 'rust', 'r', 'sql', 'xml', 'latex']) {
    monaco.languages.registerCodeLensProvider(lang, {
      provideCodeLenses(model) {
        if (!mergeModels.has(model.uri.toString())) return { lenses: [], dispose() { } }
        const cs = parseConflicts(model)
        const lenses = cs.flatMap((c, i) => {
          const range = new monaco.Range(c.start, 1, c.start, 1)
          const cmd = (title: string, how: string) => ({ range, command: { id: 'wb.resolveConflict', title, arguments: [model.uri.toString(), i, how] } })
          return [cmd('✓ ' + t('Aceitar atual'), 'ours'), cmd('✓ ' + t('Aceitar entrante'), 'theirs'), cmd('✓ ' + t('Aceitar ambos'), 'both'), ...(c.baseText != null ? [cmd('Base', 'base')] : []), cmd('✻ ' + t('Resolver com IA'), 'ai')]
        })
        return { lenses, dispose() { } }
      },
      resolveCodeLens: (_m, l) => l,
    })
  }
}

async function aiResolveBlock(model: monaco.editor.ITextModel, c: Conflict) {
  const ctxStart = Math.max(1, c.start - 30), ctxEnd = Math.min(model.getLineCount(), c.end + 30)
  const context = model.getValueInRange(new monaco.Range(ctxStart, 1, ctxEnd, model.getLineMaxColumn(ctxEnd)))
  const tt = toast('✻ ' + t('Claude está resolvendo o conflito…'), 'info', 0)
  const prompt_ = `Resolva este conflito de merge do git (arquivo ${upath(model.uri)}). Combine as intenções dos dois lados.\n` +
    `Contexto ao redor:\n\`\`\`\n${context}\n\`\`\`\n\nLado atual (${c.oursLabel}):\n\`\`\`\n${c.ours}\`\`\`\n` + (c.baseText != null ? `Base comum:\n\`\`\`\n${c.baseText}\`\`\`\n` : '') +
    `Lado entrante (${c.theirsLabel}):\n\`\`\`\n${c.theirs}\`\`\`\n\nResponda com uma frase curta explicando a decisão e depois SÓ o trecho resolvido (sem marcadores) num único bloco de código.`
  const r = await api('/api/ai/ask', { prompt: prompt_, cwd: app.folder }).catch(e => ({ ok: false, text: String(e) }))
  tt.remove()
  if (!r.ok) { toast('Claude: ' + r.text, 'err'); return }
  const m = /```[\w+-]*\n([\s\S]*?)\n?```/.exec(r.text)
  if (!m) { toast(t('Resposta inesperada do Claude'), 'err'); return }
  const why = r.text.split('```')[0].trim()
  // revalida a posição do conflito (pode ter mudado enquanto esperava)
  const cur = parseConflicts(model).find(x => x.ours === c.ours && x.theirs === c.theirs)
  if (!cur) return
  model.pushEditOperations([], [{ range: new monaco.Range(cur.start, 1, cur.end + 1, 1), text: m[1] + '\n' }], () => null)
  toast('✻ ' + (why || t('Conflito resolvido')) + '\n' + t('(Ctrl+Z desfaz)'), 'ok', 8000)
}

export async function aiResolveFile(path: string, root = app.git?.root || app.folder) {
  const relp = rel(path, root)
  const [base, ours, theirs] = await Promise.all([':1', ':2', ':3'].map(ref => api('/api/git/show?' + qs({ root, file: relp, ref })).then(r => r.text)))
  const d = await editors.loadDoc(path)
  if (!d) return
  const tt = toast('✻ ' + t('Claude está resolvendo {name}…', { name: basename(path) }), 'info', 0)
  const r = await api('/api/ai/resolve', { root, path: relp, base, ours, theirs, merged: d.model.getValue() }).catch(e => ({ ok: false, error: String(e) }))
  tt.remove()
  if (!r.ok) { toast('Claude: ' + r.error, 'err', 10000); return }
  if (r.explanation) toast('✻ ' + r.explanation, 'info', 12000)
  const res = await openClaudeDiff({ old_file_path: path, new_file_path: path, new_file_contents: r.content.endsWith('\n') ? r.content : r.content + '\n', tab_name: `✻ merge ${basename(path)}` })
  if (res.accepted && !/^(<<<<<<<|>>>>>>>)/m.test(res.content || '')) {
    if (await confirm(t('Marcar como resolvido?'), t('{file} não tem mais marcadores de conflito. Fazer stage (git add)?', { file: relp }), t('Marcar como resolvido'))) await scm.act('stage', { paths: [relp] }, t('Conflito resolvido'))
  }
}

export async function openMerge(path: string) {
  const root = app.git?.root || app.folder
  const relp = rel(path, root)
  const id = 'merge:' + path
  const ex = editors.tabs.find(t => t.id === id)
  if (ex) { editors.activate(ex); return }
  registerLens()
  const d = await editors.loadDoc(path)
  if (!d) return
  const [ours, theirs] = await Promise.all([':2', ':3'].map(ref => api('/api/git/show?' + qs({ root, file: relp, ref })).then(r => r.text)))
  const lang = languageOf(path)
  const mOurs = monaco.editor.createModel(ours, lang), mTheirs = monaco.editor.createModel(theirs, lang)
  const ro = { ...baseOptions(app.settings), readOnly: true, minimap: { enabled: false }, stickyScroll: { enabled: false } } as any
  const hOurs = h('div', { class: 'monaco-host' }), hTheirs = h('div', { class: 'monaco-host' }), hRes = h('div', { class: 'monaco-host' })
  const count = h('span', { style: { color: 'var(--fg-dim)' } })
  const resModel = d.model
  mergeModels.add(resModel.uri.toString())
  const bar = h('div', { class: 'merge-bar' }, icon('merge', 'icon sm'), h('b', null, relp), count, h('span', { class: 'grow' }),
    h('button', { class: 'btn ghost sm', onclick: () => next() }, t('Próximo conflito')),
    h('button', { class: 'btn ghost sm', onclick: () => all('ours') }, t('Tudo atual')),
    h('button', { class: 'btn ghost sm', onclick: () => all('theirs') }, t('Tudo entrante')),
    h('button', { class: 'btn sm claude', onclick: () => aiResolveFile(path, root) }, '✻ ' + t('Resolver arquivo com IA')),
    h('button', { class: 'btn sm', onclick: () => done() }, icon('check', 'icon xs'), t('Salvar e marcar resolvido')))
  const pane = h('div', { class: 'pane' }, h('div', { class: 'merge' }, bar,
    h('div', { class: 'merge-top' },
      h('div', null, h('div', { class: 'merge-label' }, h('span', { style: { color: '#6cb6ff' } }, '●'), t('Atual (ours / HEAD)'), h('span', { class: 'grow' })), hOurs),
      h('div', null, h('div', { class: 'merge-label' }, h('span', { style: { color: '#4ec98b' } }, '●'), t('Entrante (theirs)'), h('span', { class: 'grow' })), hTheirs)),
    h('div', { class: 'merge-bottom' }, h('div', { class: 'merge-label' }, t('Resultado (editável) — use as ações acima de cada conflito')), hRes)))
  const eo = monaco.editor.create(hOurs, { ...ro, model: mOurs }), et = monaco.editor.create(hTheirs, { ...ro, model: mTheirs })
  const er = monaco.editor.create(hRes, { ...baseOptions(app.settings), model: resModel, minimap: { enabled: true } } as any)
  let decos: string[] = []
  const paint = () => {
    const cs = parseConflicts(resModel)
    count.textContent = cs.length ? t('{n} conflito(s)', { n: cs.length }) : '✓ ' + t('sem conflitos')
    count.style.color = cs.length ? 'var(--warn)' : 'var(--ok)'
    decos = er.deltaDecorations(decos, cs.flatMap(c => [
      { range: new monaco.Range(c.start, 1, (c.base || c.mid) - 1 || c.start, 1), options: { isWholeLine: true, className: 'mc-ours', linesDecorationsClassName: 'mc-glyph-ours' } },
      { range: new monaco.Range(c.mid, 1, c.end, 1), options: { isWholeLine: true, className: 'mc-theirs', linesDecorationsClassName: 'mc-glyph-theirs' } },
    ]))
  }
  const sub = resModel.onDidChangeContent(debounce(paint, 100))
  paint()
  const next = () => {
    const cs = parseConflicts(resModel)
    if (!cs.length) return
    const ln = er.getPosition()?.lineNumber || 0
    const c = cs.find(x => x.start > ln) || cs[0]
    er.revealLineInCenter(c.start); er.setPosition({ lineNumber: c.start, column: 1 }); er.focus()
  }
  const all = (how: 'ours' | 'theirs') => {
    const cs = parseConflicts(resModel).reverse()
    resModel.pushEditOperations([], cs.map(c => ({ range: new monaco.Range(c.start, 1, c.end + 1, 1), text: how === 'ours' ? c.ours : c.theirs })), () => null)
  }
  const done = async () => {
    if (parseConflicts(resModel).length && !(await confirm(t('Ainda há marcadores de conflito'), t('Marcar como resolvido mesmo assim?'), t('Marcar')))) return
    await editors.saveFile(path)
    await scm.act('stage', { paths: [relp] }, t('{name} resolvido', { name: basename(path) }))
    editors.close(tab, true)
    const left = (scm.status?.files || []).filter((f: any) => f.conflict)
    if (left.length) openMerge(root + '/' + left[0].path)
  }
  const tab: Tab = {
    id, kind: 'merge', title: basename(path), desc: 'merge', pane, editor: () => er, focus: () => er.focus(),
    save: () => editors.saveFile(path),
    dispose: () => { sub.dispose(); mergeModels.delete(resModel.uri.toString()); eo.dispose(); et.dispose(); er.dispose(); mOurs.dispose(); mTheirs.dispose() },
  }
  editors.add(tab)
  setTimeout(next, 50)
}

// ── marcações de alteração na margem do editor (vs HEAD) ──
const headCache = new Map<string, { text: string, at: number }>()
let gutterDecos: string[] = []
export function setupGutter() {
  const ed = editors.editor
  const update = debounce(async () => {
    const model = ed.getModel()
    if (!model || model.uri.scheme !== 'file' || !app.git) { gutterDecos = ed.deltaDecorations(gutterDecos, []); return }
    const path = upath(model.uri)
    const status = app.gitFiles.get(path)
    let head = headCache.get(path)
    if (!head || Date.now() - head.at > 15000) {
      const r = await api('/api/git/show?' + qs({ root: app.git.root, file: rel(path, app.git.root), ref: 'HEAD' })).catch(() => null)
      head = { text: r?.exists ? r.text : status === 'Q' ? '' : model.getValue(), at: Date.now() }
      headCache.set(path, head)
    }
    if (ed.getModel() !== model) return
    const changes = lineDiff(head.text.split('\n'), model.getValue().split('\n'))
    gutterDecos = ed.deltaDecorations(gutterDecos, changes.map(c => ({
      range: new monaco.Range(c.line, 1, c.end, 1),
      options: { isWholeLine: false, linesDecorationsClassName: 'gitgutter-' + c.kind, overviewRuler: { color: c.kind === 'add' ? '#4ec98b88' : c.kind === 'mod' ? '#6cb6ff88' : '#f0707a88', position: monaco.editor.OverviewRulerLane.Left } },
    })))
  }, 300)
  ed.onDidChangeModel(update)
  ed.onDidChangeModelContent(update)
  events.on('git-status', () => { headCache.clear(); update() })
  events.on('git-blame-line', async (e: monaco.editor.ICodeEditor) => {
    const model = e.getModel(), pos = e.getPosition()
    if (!model || !pos || !app.git) return
    const r = await api('/api/git/blame?' + qs({ root: app.git.root, file: rel(upath(model.uri), app.git.root) }))
    const b = r.lines[pos.lineNumber - 1]
    if (!b) { toast(t('Linha ainda não commitada'), 'info'); return }
    toast(`${b.hash} · ${b.author} · ${timeAgo(b.time)}\n${b.summary}`, 'info', 8000)
  })
}

/** diff de linhas (LCS com poda de prefixo/sufixo) → blocos add/mod/del na nova versão */
function lineDiff(a: string[], b: string[]) {
  let s = 0
  while (s < a.length && s < b.length && a[s] === b[s]) s++
  let ea = a.length, eb = b.length
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb-- }
  const A = a.slice(s, ea), B = b.slice(s, eb)
  const out: { line: number, end: number, kind: 'add' | 'mod' | 'del' }[] = []
  if (A.length * B.length > 4_000_000) { if (B.length) out.push({ line: s + 1, end: eb, kind: 'mod' }); return out }
  const n = A.length, m = B.length
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
  let i = 0, j = 0
  let del = 0, addStart = -1
  const flush = (jj: number) => {
    if (addStart >= 0) out.push({ line: s + addStart + 1, end: s + jj, kind: del ? 'mod' : 'add' })
    else if (del) out.push({ line: Math.max(1, s + jj), end: Math.max(1, s + jj), kind: 'del' })
    del = 0; addStart = -1
  }
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) { flush(j); i++; j++ }
    else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) { if (addStart < 0) addStart = j; j++ }
    else { del++; i++ }
  }
  flush(j)
  return out
}
void docs
