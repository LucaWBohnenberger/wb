// Chat com o Claude (assinatura do usuário via Claude Code CLI em modo stream-json).
import { limits } from './limits'
import { t } from './i18n'
import { h, icon, ibtn, api, qs, wsUrl, events, toast, quickPick, rel, basename, timeAgo, escapeHtml, fuzzy } from './ui'
import { renderMarkdown } from './markdown'
import { visualFrame, openVisual } from './visual'
import { app } from './state'
import { editors } from './editors'
import { ModelPicker } from './modelpick'

type Chip = { id: string, label: string, text: string, on: boolean, auto?: boolean }

class Chat {
  el: HTMLElement
  log: HTMLElement
  ta!: HTMLTextAreaElement
  ws: WebSocket | null = null
  busy = false
  sendBtn!: HTMLButtonElement
  ctxEl!: HTMLElement
  chips: Chip[] = []
  images: { media_type: string, data: string }[] = []
  imgsEl!: HTMLElement
  streamEl: HTMLElement | null = null
  streamText = ''
  pendingText: HTMLElement[] = []
  streamedThinking = 0
  thinkingEl: HTMLElement | null = null
  tools = new Map<string, HTMLElement>()
  costEl!: HTMLElement
  includeFile = true
  selection: any = null
  files: string[] = []
  mention: { el: HTMLElement, items: string[], sel: number, start: number } | null = null
  mode = 'default'
  picker: ModelPicker | null = null
  sessionTitle = ''

  constructor() {
    this.log = h('div', { class: 'chat-log' })
    this.el = h('div', { class: 'chat' }, this.log, this.footer())
    this.emptyState()
    this.connect()
    events.on('selection', (s: any) => { this.selection = s; this.renderCtx() })
    events.on('active-tab', () => this.renderCtx())
    events.on('chat-add-selection', () => this.addSelection())
    events.on('chat-attach', (c: { label: string, text: string }) => { this.chips.push({ id: 'a' + Date.now(), label: c.label, text: c.text, on: true }); this.renderCtx(); this.focus() })
    events.on('chat-send', (text: string) => { events.emit('show-chat'); this.send(text) })
  }

  connect() {
    const ws = new WebSocket(wsUrl('/ws/chat?' + qs({ cwd: app.folder })))
    this.ws = ws
    ws.onopen = () => { this.wsSend({ op: 'mode', mode: this.mode }); this.picker?.restore() }
    ws.onmessage = e => this.onMsg(JSON.parse(e.data))
    ws.onclose = () => { this.setBusy(false); setTimeout(() => this.connect(), 1000) }
  }
  wsSend(o: any) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(o)) }

  footer() {
    this.ta = h('textarea', { rows: 2, placeholder: t('Pergunte ou peça algo ao Claude…  (@ para arquivos, Enter envia, Shift+Enter quebra linha)') }) as HTMLTextAreaElement
    this.ta.addEventListener('keydown', e => this.onKey(e))
    this.ta.addEventListener('input', () => { this.autoGrow(); this.updateMention() })
    this.ta.addEventListener('paste', e => this.onPaste(e))
    this.sendBtn = h('button', { class: 'btn sm', title: t('Enviar (Enter)'), onclick: () => this.busy ? this.interrupt() : this.send() }, icon('send', 'icon xs')) as HTMLButtonElement
    const sel = (opts: [string, string][], value: string, title: string, on: (v: string) => void) => {
      const s = h('select', { title, onchange: () => on(s.value) }, ...opts.map(([v, l]) => h('option', { value: v, selected: v === value }, l))) as HTMLSelectElement
      return s
    }
    const modeSel = sel([['default', t('🔒 Pedir permissão')], ['acceptEdits', t('✎ Aceitar edições')], ['plan', t('📋 Planejar')], ['bypassPermissions', t('⚡ Automático')]], this.mode, t('Modo de permissões'),
      v => { this.mode = v; this.wsSend({ op: 'mode', mode: v }) })
    this.picker = new ModelPicker(v => this.wsSend({ op: 'model', model: v }), v => this.wsSend({ op: 'effort', effort: v }))
    this.imgsEl = h('div', { class: 'imgs' })
    this.ctxEl = h('div', { class: 'chat-ctx' })
    this.costEl = h('span', { class: 'cost' })
    const input = h('div', { class: 'chat-input', style: { position: 'relative' } }, this.imgsEl, this.ta,
      h('div', { class: 'bar' }, modeSel, this.picker.el, h('span', { class: 'grow' }),
        ibtn('attach', t('Anexar a seleção atual (Ctrl+L)'), () => this.addSelection()), this.sendBtn))
    return h('div', { class: 'chat-foot' }, this.ctxEl, input, this.costEl)
  }

  head() {
    return [
      ibtn('plus', t('Nova conversa'), () => this.newChat()),
      ibtn('history', t('Conversas anteriores'), () => this.pickSession()),
    ]
  }

  emptyState() {
    this.log.replaceChildren(h('div', { class: 'chat-empty' },
      h('div', { class: 'big' }, '✻'), h('div', { style: { color: 'var(--fg)', fontSize: '15px', marginBottom: '6px' } }, t('Claude no WB')),
      t('Usa a sua assinatura do Claude (o mesmo login do Claude Code).'), h('br'),
      t('O arquivo aberto e a seleção vão junto como contexto.'), h('br'),
      h('span', { style: { fontSize: '12px' } }, h('kbd', null, 'Ctrl+L'), ' ' + t('anexa a seleção') + ' · ', h('kbd', null, 'Ctrl+I'), ' ' + t('edita a seleção') + ' · ', h('kbd', null, 'Ctrl+Shift+C'), ' ' + t('Claude Code no terminal'))))
  }

  newChat() {
    if (this.busy) this.interrupt()
    this.wsSend({ op: 'new' })
    this.tools.clear()
    this.emptyState()
    this.costEl.textContent = ''
    this.focus()
  }

  async pickSession() {
    const r = await api('/api/claude/sessions?' + qs({ cwd: app.folder }))
    if (!r.sessions.length) { toast(t('Nenhuma conversa anterior nesta pasta')); return }
    const id = await quickPick(r.sessions.map((s: any) => ({ label: s.title, detail: timeAgo(s.mtime), value: s.id })), { placeholder: t('Retomar conversa') })
    if (!id) return
    this.log.replaceChildren()
    this.tools.clear()
    this.wsSend({ op: 'resume', session_id: id })
  }

  focus() { requestAnimationFrame(() => this.ta.focus()) }
  autoGrow() { this.ta.style.height = 'auto'; this.ta.style.height = Math.min(this.ta.scrollHeight, 260) + 'px' }

  // ── contexto ──
  addSelection() {
    const s = this.selection
    events.emit('show-chat')
    if (!s || s.selection.isEmpty || !s.text.trim()) { this.focus(); return }
    const a = s.selection.start.line + 1, b = s.selection.end.line + 1 - (s.selection.end.character === 0 && s.selection.end.line > s.selection.start.line ? 1 : 0)
    const label = `${basename(s.filePath)}${s.cell != null ? ' · ' + t('célula {n}', { n: s.cell + 1 }) : ''}:${a}${b > a ? '-' + b : ''}`
    if (!this.chips.some(c => c.label === label))
      this.chips.push({ id: 's' + Date.now(), label, text: `Trecho de ${rel(s.filePath, app.folder)}${s.cell != null ? ` (célula ${s.cell + 1})` : ''}, linhas ${a}-${b}:\n\`\`\`\n${s.text}\n\`\`\``, on: true })
    this.renderCtx()
    this.focus()
  }
  activePath() { const t = editors.active; return t?.path || null }
  renderCtx() {
    const p = this.activePath()
    const chips: HTMLElement[] = []
    if (p) chips.push(h('span', { class: 'chip' + (this.includeFile ? '' : ' off'), title: t('Incluir arquivo ativo como contexto (clique para alternar)'), onclick: () => { this.includeFile = !this.includeFile; this.renderCtx() } },
      icon('files', 'icon xs'), rel(p, app.folder)))
    for (const c of this.chips) chips.push(h('span', { class: 'chip', title: c.text.slice(0, 500) }, icon('code', 'icon xs'), c.label,
      h('span', { class: 'x', onclick: (e: MouseEvent) => { e.stopPropagation(); this.chips = this.chips.filter(x => x !== c); this.renderCtx() } }, '×')))
    this.ctxEl.replaceChildren(...chips)
  }
  buildContext(): string {
    const parts: string[] = []
    const p = this.activePath()
    if (p && this.includeFile) {
      let line = `Arquivo ativo no editor: ${p}`
      const s = this.selection
      if (s && s.filePath === p && !s.selection.isEmpty) line += ` (seleção nas linhas ${s.selection.start.line + 1}-${s.selection.end.line + 1})`
      else if (s && s.filePath === p) line += ` (cursor na linha ${s.selection.start.line + 1})`
      parts.push(line)
    }
    for (const c of this.chips) if (c.on) parts.push(c.text)
    return parts.length ? `<ide_context>\n${parts.join('\n\n')}\n</ide_context>\n\n` : ''
  }

  // ── entrada ──
  onKey(e: KeyboardEvent) {
    if (this.mention) {
      if (e.key === 'ArrowDown') { this.mention.sel = Math.min(this.mention.sel + 1, this.mention.items.length - 1); this.renderMention(); e.preventDefault(); return }
      if (e.key === 'ArrowUp') { this.mention.sel = Math.max(this.mention.sel - 1, 0); this.renderMention(); e.preventDefault(); return }
      if (e.key === 'Enter' || e.key === 'Tab') { this.acceptMention(); e.preventDefault(); return }
      if (e.key === 'Escape') { this.closeMention(); e.preventDefault(); return }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!this.busy) this.send() }
    if (e.key === 'Escape' && this.busy) this.interrupt()
  }
  async updateMention() {
    const v = this.ta.value.slice(0, this.ta.selectionStart)
    const m = /(^|\s)@([\w./\-]*)$/.exec(v)
    if (!m) { this.closeMention(); return }
    if (!this.files.length) this.files = (await api('/api/list?' + qs({ root: app.folder }))).files
    const q = m[2]
    const items = this.files.map(f => [f, fuzzy(q, f)] as const).filter(x => x[1]).slice(0, 400)
      .sort((a, b) => (a[0].length - b[0].length)).slice(0, 12).map(x => x[0])
    if (!items.length) { this.closeMention(); return }
    const start = v.length - q.length - 1
    if (!this.mention) { const el = h('div', { class: 'mention-pop' }); this.ta.parentElement!.append(el); this.mention = { el, items, sel: 0, start } }
    else { this.mention.items = items; this.mention.start = start; this.mention.sel = Math.min(this.mention.sel, items.length - 1) }
    this.renderMention()
  }
  renderMention() {
    const m = this.mention!
    m.el.replaceChildren(...m.items.map((f, i) => h('div', { class: 'it' + (i === m.sel ? ' on' : ''), onmousedown: (e: MouseEvent) => { e.preventDefault(); m.sel = i; this.acceptMention() } }, f)))
  }
  acceptMention() {
    const m = this.mention!
    const f = m.items[m.sel]
    const v = this.ta.value, pos = this.ta.selectionStart
    this.ta.value = v.slice(0, m.start) + '@' + f + ' ' + v.slice(pos)
    this.ta.selectionStart = this.ta.selectionEnd = m.start + f.length + 2
    this.closeMention()
  }
  closeMention() { this.mention?.el.remove(); this.mention = null }
  onPaste(e: ClipboardEvent) {
    for (const it of e.clipboardData?.items || []) {
      if (!it.type.startsWith('image/')) continue
      e.preventDefault()
      const f = it.getAsFile()!
      const rd = new FileReader()
      rd.onload = () => {
        const data = String(rd.result).split(',')[1]
        this.images.push({ media_type: f.type, data })
        this.imgsEl.append(h('img', { src: String(rd.result), title: t('Clique para remover'), onclick: (ev: MouseEvent) => { const i = [...this.imgsEl.children].indexOf(ev.target as Element); this.images.splice(i, 1); (ev.target as Element).remove() } }))
      }
      rd.readAsDataURL(f)
    }
  }

  send(text?: string) {
    const raw = (text ?? this.ta.value).trim()
    if (!raw && !this.images.length) return
    if (raw === '/clear' || raw === '/new') { this.ta.value = ''; this.newChat(); return }
    if (this.log.querySelector('.chat-empty')) this.log.replaceChildren()
    const ctx = this.buildContext()
    const content: any[] = this.images.map(im => ({ type: 'image', source: { type: 'base64', media_type: im.media_type, data: im.data } }))
    content.push({ type: 'text', text: raw.startsWith('/') ? raw : ctx + raw })
    const labels = [this.includeFile && this.activePath() ? basename(this.activePath()!) : null, ...this.chips.filter(c => c.on).map(c => c.label)].filter(Boolean)
    this.log.append(h('div', { class: 'msg user' }, labels.length ? h('div', { class: 'ctx' }, ...labels.map(l => h('span', null, l))) : null,
      ...this.images.map(im => h('img', { src: `data:${im.media_type};base64,${im.data}`, style: { maxHeight: '80px', borderRadius: '4px', display: 'block', marginBottom: '4px' } })), raw))
    this.wsSend({ op: 'send', content })
    this.ta.value = ''
    this.autoGrow()
    this.chips = []
    this.images = []
    this.imgsEl.replaceChildren()
    this.renderCtx()
    this.setBusy(true)
    this.scroll(true)
  }
  interrupt() { this.wsSend({ op: 'interrupt' }) }
  setBusy(b: boolean) {
    this.busy = b
    this.sendBtn.replaceChildren(icon(b ? 'stop' : 'send', 'icon xs'))
    this.sendBtn.title = b ? t('Parar (Esc)') : t('Enviar (Enter)')
    this.sendBtn.classList.toggle('danger', b)
    events.emit('chat-busy', b)
  }
  scroll(force = false) {
    const nearBottom = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 160
    if (force || nearBottom) requestAnimationFrame(() => { this.log.scrollTop = this.log.scrollHeight })
  }

  // ── mensagens do Claude ──
  onMsg(m: any) {
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') this.log.append(h('div', { style: { fontSize: '11px', color: 'var(--muted)' } }, `${m.model || ''} · ${m.permissionMode || ''}${m.mcp_servers?.some((s: any) => s.name === 'ide' && s.status === 'connected') ? ' · ' + t('conectado ao WB') : ''}`))
        else if (m.subtype === 'compact_boundary') this.log.append(h('div', { style: { fontSize: '11px', color: 'var(--muted)', textAlign: 'center' } }, '— ' + t('conversa compactada') + ' —'))
        break
      case 'stream_event': this.onStream(m.event); break
      case 'assistant': this.onAssistant(m.message); break
      case 'user': this.onUser(m.message); break
      case 'result':
        limits.load()   // a resposta trouxe a utilização atualizada do plano
        this.endStream()
        this.setBusy(false)
        if (m.is_error && m.result) this.log.append(h('div', { class: 'toast err' }, String(m.result)))
        if (m.is_error && /Not logged in|\/login/i.test(String(m.result))) this.log.append(h('div', { class: 'perm' },
          h('div', { class: 'q' }, t('O Claude Code CLI ainda não está logado na sua conta (o login do app Claude Desktop é separado). Faça login uma vez — abre o navegador para você entrar com a sua assinatura:')),
          h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => events.emit('claude-login') }, t('Entrar com minha conta Claude')))))
        this.costEl.textContent = [m.num_turns ? t('{n} turnos', { n: m.num_turns }) : '', m.duration_ms ? `${(m.duration_ms / 1000).toFixed(1)} s` : '',
          m.usage ? `${((m.usage.input_tokens || 0) + (m.usage.cache_read_input_tokens || 0) + (m.usage.cache_creation_input_tokens || 0) + (m.usage.output_tokens || 0)).toLocaleString('pt-BR')} tokens` : ''].filter(Boolean).join(' · ')
        editors.checkExternal()
        this.scroll()
        break
      case 'wb_permission': this.permission(m); break
      case 'wb_error': this.setBusy(false); this.log.append(h('div', { class: 'toast err' }, h('div', { class: 'msg' }, m.text))); this.scroll(); break
      case 'wb_exit': this.endStream(); this.setBusy(false); if (m.interrupted) this.log.append(h('div', { style: { color: 'var(--muted)', fontSize: '12px' } }, '— ' + t('interrompido') + ' —')); break
      case 'wb_history':
        this.log.replaceChildren()
        for (const x of m.messages) { if (x.type === 'assistant') this.onAssistant(x.message, true); else this.onUser(x.message, true) }
        this.scroll(true)
        break
    }
  }

  onStream(ev: any) {
    if (ev.type === 'content_block_start' && ev.content_block?.type === 'text') { this.streamText = ''; this.streamEl = h('div', { class: 'msg assistant' }); this.pendingText.push(this.streamEl); this.log.append(this.streamEl) }
    else if (ev.type === 'content_block_start' && ev.content_block?.type === 'thinking') { this.thinkingEl = h('div', { class: 'msg thinking' }); this.streamedThinking++; this.log.append(this.thinkingEl) }
    else if (ev.type === 'content_block_delta') {
      if (ev.delta?.type === 'text_delta' && this.streamEl) { this.streamText += ev.delta.text; this.renderStreaming() }
      else if (ev.delta?.type === 'thinking_delta' && this.thinkingEl) { this.thinkingEl.textContent += ev.delta.thinking; this.thinkingEl.scrollTop = 1e9 }
    } else if (ev.type === 'content_block_stop') { /* mantém até a mensagem final */ }
    this.scroll()
  }
  private rt = 0
  renderStreaming() {
    if (this.rt) return
    this.rt = requestAnimationFrame(() => { this.rt = 0; if (this.streamEl) this.streamEl.innerHTML = renderMarkdown(this.streamText, false) })
  }
  endStream() { this.streamEl = null; this.streamText = ''; this.thinkingEl = null; this.pendingText = []; this.streamedThinking = 0 }

  onAssistant(msg: any, history = false) {
    // o texto final substitui o que foi transmitido parcialmente (na mesma ordem)
    for (const b of msg.content || []) {
      if (b.type === 'text' && b.text?.trim()) {
        const el = (!history && this.pendingText.shift()) || this.log.appendChild(h('div', { class: 'msg assistant' }))
        if (el === this.streamEl) { this.streamEl = null; this.streamText = '' }
        el.innerHTML = renderMarkdown(b.text, false); this.decorateCode(el)
      } else if (b.type === 'thinking' && b.thinking) {
        if (!history && this.streamedThinking > 0) { this.streamedThinking--; continue }
        this.log.append(h('div', { class: 'msg thinking' }, b.thinking))
      } else if (b.type === 'tool_use') this.toolUse(b)
    }
    this.thinkingEl = null
    this.scroll()
  }

  onUser(msg: any, history = false) {
    const c = msg.content
    if (typeof c === 'string') { if (history) this.log.append(h('div', { class: 'msg user' }, stripCtx(c))); return }
    for (const b of c || []) {
      if (b.type === 'tool_result') this.toolResult(b)
      else if (b.type === 'text' && history && !b.text.startsWith('<')) this.log.append(h('div', { class: 'msg user' }, stripCtx(b.text)))
      else if (b.type === 'text' && history && b.text.includes('</ide_context>')) this.log.append(h('div', { class: 'msg user' }, stripCtx(b.text)))
    }
  }

  toolUse(b: any) {
    const name = String(b.name).replace(/^mcp__ide__/, 'IDE · ').replace(/^mcp__/, '')
    const inp = b.input || {}
    const arg = inp.file_path ? rel(inp.file_path, app.folder) : inp.command || inp.pattern || inp.url || inp.description || inp.query || inp.notebook_path || inp.code?.split('\n')[0] || ''
    const body = h('div', { class: 'tb' })
    if (b.name === 'Edit' || b.name === 'MultiEdit') {
      const edits = b.name === 'Edit' ? [inp] : inp.edits || []
      for (const e of edits) {
        for (const l of String(e.old_string || '').split('\n')) body.append(h('span', { class: 'diff-del' }, '- ' + l))
        for (const l of String(e.new_string || '').split('\n')) body.append(h('span', { class: 'diff-add' }, '+ ' + l))
      }
    } else if (b.name === 'Write') body.textContent = String(inp.content || '').slice(0, 5000)
    else if (b.name === 'TodoWrite') body.textContent = (inp.todos || []).map((t: any) => `${t.status === 'completed' ? '☑' : t.status === 'in_progress' ? '◐' : '☐'} ${t.content}`).join('\n')
    else body.textContent = JSON.stringify(inp, null, 2).slice(0, 5000)
    const det = h('details', { class: 'tool' }, h('summary', null, h('span', { class: 'st' }), h('span', { class: 'n' }, name), h('span', { class: 'a' }, arg),
      inp.file_path ? h('span', { class: 'ibtn', title: t('Abrir arquivo'), onclick: (e: MouseEvent) => { e.preventDefault(); editors.open(inp.file_path) } }, icon('external', 'icon xs')) : null), body)
    if (b.name === 'TodoWrite') (det as HTMLDetailsElement).open = true
    this.tools.set(b.id, det)
    this.log.append(det)
  }
  toolResult(b: any) {
    const det = this.tools.get(b.tool_use_id)
    if (!det) return
    det.classList.add(b.is_error ? 'error' : 'done')
    const text = Array.isArray(b.content) ? b.content.map((x: any) => x.type === 'text' ? x.text : `[${x.type}]`).join('\n') : String(b.content ?? '')
    if (text.trim()) det.append(h('div', { class: 'tb', style: { color: b.is_error ? 'var(--err)' : '' } }, text.slice(0, 8000)))
    if (/Edit|Write|NotebookEdit/.test(det.querySelector('.n')?.textContent || '')) editors.checkExternal()
  }

  permission(m: any) {
    const inp = m.input || {}
    const detail = m.tool === 'Bash' ? inp.command : m.tool === 'Edit' ? `${inp.file_path}\n- ${String(inp.old_string).slice(0, 1500)}\n+ ${String(inp.new_string).slice(0, 1500)}` :
      m.tool === 'Write' ? `${inp.file_path}\n${String(inp.content).slice(0, 2000)}` : JSON.stringify(inp, null, 2).slice(0, 3000)
    const reply = (allow: boolean, always = false) => {
      this.wsSend({ op: 'permission', request_id: m.request_id, allow, input: inp, always, suggestions: m.suggestions })
      card.replaceWith(h('div', { style: { fontSize: '12px', color: allow ? 'var(--ok)' : 'var(--err)' } }, `${allow ? '✓ ' + t('Permitido') : '✕ ' + t('Negado')}: ${m.tool}${always ? ' (' + t('sempre') + ')' : ''}`))
    }
    const card = h('div', { class: 'perm' }, h('div', { class: 'q' }, t('Claude quer usar {tool}', { tool: String(m.tool).replace(/^mcp__ide__/, 'IDE · ') })), h('pre', null, detail),
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => reply(true) }, t('Permitir')),
        m.suggestions?.length ? h('button', { class: 'btn ghost', onclick: () => reply(true, true) }, t('Sempre permitir')) : null,
        h('span', { style: { flex: 1 } }), h('button', { class: 'btn ghost', onclick: () => reply(false) }, t('Negar'))))
    this.log.append(card)
    this.scroll(true)
    events.emit('show-chat')
  }

  decorateCode(el: HTMLElement) {
    // blocos ```wb-visual viram visualizações interativas (iframe isolado) dentro da conversa
    el.querySelectorAll('pre > code.language-wb-visual, pre > code.language-wn-visual, pre > code.language-html-visual').forEach(code => {
      const pre = code.parentElement!, src = code.textContent || ''
      const card = h('div', { class: 'visual-card' },
        h('div', { class: 'visual-head' }, icon('graph', 'icon xs'), h('span', { class: 'grow' }, t('Visualização interativa')),
          ibtn('screen', t('Abrir em uma aba'), () => openVisual({ html: src })),
          ibtn('code', t('Ver código'), () => { srcEl.hidden = !srcEl.hidden }),
          ibtn('copy', t('Copiar HTML'), () => { navigator.clipboard.writeText(src); toast(t('Copiado'), 'ok', 1200) })),
        visualFrame(src, true))
      const srcEl = h('pre', { hidden: true }, src)
      card.append(srcEl)
      pre.replaceWith(card)
    })
    el.querySelectorAll('pre:not(.visual-card pre)').forEach(pre => {
      const code = pre.textContent || ''
      pre.append(h('div', { class: 'codebar' },
        ibtn('copy', t('Copiar'), () => { navigator.clipboard.writeText(code); toast(t('Copiado'), 'ok', 1200) }),
        ibtn('insert', t('Inserir no cursor do editor'), () => this.insertCode(code))))
    })
    el.querySelectorAll('a').forEach(a => a.setAttribute('target', '_blank'))
  }
  insertCode(code: string) {
    const ed = editors.active?.editor?.()
    if (!ed) { toast(t('Nenhum editor ativo'), 'warn'); return }
    const sel = ed.getSelection()!
    ed.executeEdits('claude', [{ range: sel, text: code.replace(/\n$/, '') }])
    ed.focus()
  }
}

const stripCtx = (s: string) => s.replace(/<ide_context>[\s\S]*?<\/ide_context>\s*/g, '')
export const chat = new Chat()
void escapeHtml
