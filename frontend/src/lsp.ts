// Cliente LSP mínimo e rápido sobre WebSocket (o backend repassa ao servidor de linguagem via stdio).
import { monaco } from './monaco'
import { api, qs, wsUrl, events, toast, fileUri } from './ui'
import { app } from './state'

type Pending = { resolve: (v: any) => void, reject: (e: any) => void }
const K = monaco.languages.CompletionItemKind
const KIND: Record<number, monaco.languages.CompletionItemKind> = {
  1: K.Value, 2: K.Method, 3: K.Function, 4: K.Constructor, 5: K.Field, 6: K.Variable, 7: K.Class, 8: K.Interface, 9: K.Module,
  10: K.Property, 11: K.Unit, 12: K.Value, 13: K.Enum, 14: K.Keyword, 15: K.Snippet, 16: K.Color, 17: K.File, 18: K.Reference,
  19: K.Folder, 20: K.EnumMember, 21: K.Constant, 22: K.Struct, 23: K.Event, 24: K.Operator, 25: K.TypeParameter,
}
const SK = monaco.languages.SymbolKind

export const toRange = (r: any) => new monaco.Range(r.start.line + 1, r.start.character + 1, r.end.line + 1, r.end.character + 1)
const toPos = (p: monaco.IPosition) => ({ line: p.lineNumber - 1, character: p.column - 1 })
const md = (c: any): monaco.IMarkdownString[] => {
  if (!c) return []
  if (Array.isArray(c)) return c.flatMap(md)
  if (typeof c === 'string') return [{ value: c }]
  if (c.kind === 'markdown') return [{ value: c.value }]
  if (c.kind === 'plaintext') return [{ value: '```\n' + c.value + '\n```' }]
  if (c.language) return [{ value: '```' + c.language + '\n' + c.value + '\n```' }]
  return []
}
const uriPath = (u: string) => decodeURIComponent(u.replace(/^file:\/\//, '')).replace(/^\/([A-Za-z]:)/, (_, d) => d.toUpperCase())

export class LspClient {
  ws: WebSocket | null = null
  seq = 1
  pending = new Map<number, Pending>()
  ready: Promise<void>
  private readyResolve!: () => void
  caps: any = {}
  docs = new Map<string, { version: number, synced: number, model: monaco.editor.ITextModel }>()
  dead = false
  legend: any = null
  status = 'iniciando'

  constructor(public lang: string) {
    this.ready = new Promise(r => this.readyResolve = r)
    this.connect()
  }

  connect() {
    const ws = new WebSocket(wsUrl(`/ws/lsp/${this.lang}?` + qs({ cwd: app.folder })))
    this.ws = ws
    ws.onopen = () => this.initialize()
    ws.onmessage = e => this.onMessage(JSON.parse(e.data))
    ws.onclose = ev => {
      for (const p of this.pending.values()) p.reject(new Error('lsp closed'))
      this.pending.clear()
      if (ev.code === 4404) { this.dead = true; this.setStatus('indisponível'); return }
      if (!this.dead) {
        this.setStatus('reconectando')
        setTimeout(() => {
          this.ready = new Promise(r => this.readyResolve = r)
          for (const d of this.docs.values()) d.synced = -1
          this.connect()
        }, 1500)
      }
    }
  }

  setStatus(s: string) { this.status = s; events.emit('lsp-status', this.lang, s) }

  send(obj: any) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ jsonrpc: '2.0', ...obj })) }
  notify(method: string, params: any) { this.send({ method, params }) }
  request<T = any>(method: string, params: any, timeout = 15000): Promise<T> {
    const id = this.seq++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.send({ id, method, params })
      setTimeout(() => { if (this.pending.delete(id)) { this.send({ method: '$/cancelRequest', params: { id } }); reject(new Error('timeout')) } }, timeout)
    })
  }

  settings() {
    const analysis = {
      typeCheckingMode: 'basic', autoImportCompletions: true, diagnosticMode: 'openFilesOnly', useLibraryCodeForTypes: true,
      autoSearchPaths: true, inlayHints: { variableTypes: true, functionReturnTypes: true, callArgumentNames: true },
      diagnosticSeverityOverrides: { reportMissingModuleSource: 'none', reportAttributeAccessIssue: 'warning', reportOptionalMemberAccess: 'warning' },
    }
    return { python: { pythonPath: app.info.python, analysis }, basedpyright: { analysis } }
  }

  async initialize() {
    const root = app.folder
    try {
      const res = await this.request('initialize', {
        processId: null, rootUri: fileUri(root), rootPath: root,
        workspaceFolders: [{ uri: fileUri(root), name: root.split('/').pop() }],
        initializationOptions: {},
        capabilities: {
          workspace: { configuration: true, workspaceFolders: true, applyEdit: true, didChangeConfiguration: { dynamicRegistration: true } },
          textDocument: {
            synchronization: { didSave: true, dynamicRegistration: false },
            completion: {
              completionItem: { snippetSupport: true, documentationFormat: ['markdown', 'plaintext'], resolveSupport: { properties: ['documentation', 'detail', 'additionalTextEdits'] }, labelDetailsSupport: true, insertReplaceSupport: false },
              contextSupport: true,
            },
            hover: { contentFormat: ['markdown', 'plaintext'] },
            signatureHelp: { signatureInformation: { documentationFormat: ['markdown', 'plaintext'], parameterInformation: { labelOffsetSupport: true }, activeParameterSupport: true } },
            definition: { linkSupport: false }, typeDefinition: {}, references: {}, documentHighlight: {},
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            rename: { prepareSupport: true }, formatting: {}, rangeFormatting: {},
            codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ['quickfix', 'refactor', 'source', 'source.organizeImports'] } } },
            publishDiagnostics: { relatedInformation: true, tagSupport: { valueSet: [1, 2] } },
            semanticTokens: { requests: { full: true, range: false }, tokenTypes: [], tokenModifiers: [], formats: ['relative'] },
            inlayHint: {},
          },
          window: { workDoneProgress: true },
        },
      }, this.lang === 'julia' ? 600000 : 30000)
      this.caps = res.capabilities || {}
      this.notify('initialized', {})
      this.notify('workspace/didChangeConfiguration', { settings: this.settings() })
      this.setStatus('pronto')
      this.readyResolve()
      for (const [uri, d] of this.docs) this.open(d.model, true)
    } catch (e) {
      this.setStatus('falhou')
      console.warn('LSP', this.lang, e)
    }
  }

  onMessage(m: any) {
    if (m.id != null && (m.result !== undefined || m.error !== undefined) && !m.method) {
      const p = this.pending.get(m.id)
      if (p) { this.pending.delete(m.id); m.error ? p.reject(m.error) : p.resolve(m.result) }
      return
    }
    if (m.method && m.id != null) { this.onRequest(m); return }
    if (m.method === 'textDocument/publishDiagnostics') this.onDiagnostics(m.params)
    else if (m.method === '$/progress') {
      const v = m.params?.value
      if (v?.kind === 'begin') this.setStatus(v.title || 'trabalhando')
      else if (v?.kind === 'end') this.setStatus('pronto')
    } else if (m.method === 'window/showMessage' && m.params?.type <= 1 && !/redundant open text document/i.test(m.params.message || '')) toast(`[${this.lang}] ${m.params.message}`, 'err')
  }

  onRequest(m: any) {
    let result: any = null
    if (m.method === 'workspace/configuration') {
      const s: any = this.settings()
      result = (m.params.items || []).map((it: any) => {
        if (!it.section) return s
        return it.section.split('.').reduce((o: any, k: string) => o?.[k], s) ?? null
      })
    } else if (m.method === 'workspace/workspaceFolders') result = [{ uri: fileUri(app.folder), name: app.folder.split('/').pop() }]
    else if (m.method === 'workspace/applyEdit') { applyWorkspaceEdit(m.params.edit); result = { applied: true } }
    this.send({ id: m.id, result })
  }

  onDiagnostics(p: any) {
    const model = monaco.editor.getModel(monaco.Uri.parse(p.uri)) || monaco.editor.getModel(monaco.Uri.file(uriPath(p.uri)))
    if (!model) return
    const sev = [0, monaco.MarkerSeverity.Error, monaco.MarkerSeverity.Warning, monaco.MarkerSeverity.Info, monaco.MarkerSeverity.Hint]
    monaco.editor.setModelMarkers(model, 'lsp', p.diagnostics.map((d: any) => ({
      ...toRange(d.range).toJSON(), startLineNumber: d.range.start.line + 1, startColumn: d.range.start.character + 1,
      endLineNumber: d.range.end.line + 1, endColumn: d.range.end.character + 1,
      message: d.message, severity: sev[d.severity || 1], source: d.source || this.lang,
      code: typeof d.code === 'object' ? String(d.code.value) : d.code != null ? String(d.code) : undefined,
      tags: d.tags,
    })))
    events.emit('diagnostics')
  }

  // ── documentos ──
  open(model: monaco.editor.ITextModel, force = false) {
    const uri = model.uri.toString()
    if (this.docs.has(uri) && !force) return
    const d = { version: 1, synced: 1, model }
    this.docs.set(uri, d)
    if (this.ws?.readyState !== 1 || !this.caps) return
    this.notify('textDocument/didOpen', { textDocument: { uri, languageId: this.lang, version: d.version, text: model.getValue() } })
    d.synced = d.version
  }
  change(model: monaco.editor.ITextModel) {
    const d = this.docs.get(model.uri.toString())
    if (!d) return
    d.version++
    this.flushSoon(d)
  }
  private timer: any
  private flushSoon(_d: any) { clearTimeout(this.timer); this.timer = setTimeout(() => this.flushAll(), 120) }
  flushAll() {
    for (const [uri, d] of this.docs) {
      if (d.synced === d.version) continue
      if (d.synced === -1) { this.open(d.model, true); continue }
      this.notify('textDocument/didChange', { textDocument: { uri, version: d.version }, contentChanges: [{ text: d.model.getValue() }] })
      d.synced = d.version
    }
  }
  save(model: monaco.editor.ITextModel) { this.flushAll(); this.notify('textDocument/didSave', { textDocument: { uri: model.uri.toString() } }) }
  close(model: monaco.editor.ITextModel) {
    const uri = model.uri.toString()
    if (!this.docs.delete(uri)) return
    this.notify('textDocument/didClose', { textDocument: { uri } })
  }
  async req<T = any>(method: string, model: monaco.editor.ITextModel, extra: any = {}, timeout?: number): Promise<T | null> {
    if (this.dead || !this.docs.has(model.uri.toString())) return null
    await this.ready
    this.flushAll()
    try { return await this.request(method, { textDocument: { uri: model.uri.toString() }, ...extra }, timeout) } catch { return null }
  }
}

export const clients: Record<string, LspClient> = {}
export function client(lang: string): LspClient | null {
  if (lang !== 'python' && lang !== 'julia') return null
  if (!app.info.lsp?.[lang]) return null
  return clients[lang] ||= new LspClient(lang)
}
const isFile = (m: monaco.editor.ITextModel) => m.uri.scheme === 'file'

/** Garante que existe um modelo para o arquivo (necessário para peek/ir para definição em outros arquivos). */
export async function ensureModel(path: string): Promise<monaco.editor.ITextModel | null> {
  const uri = monaco.Uri.file(path)
  let m = monaco.editor.getModel(uri)
  if (m) return m
  try {
    const r = await api('/api/file?' + qs({ path }))
    if (r.error || r.binary) return null
    const { languageOf } = await import('./monaco')
    m = monaco.editor.getModel(uri) || monaco.editor.createModel(r.text, languageOf(path), uri)
    return m
  } catch { return null }
}

export async function applyWorkspaceEdit(edit: any) {
  const changes: Record<string, any[]> = { ...(edit.changes || {}) }
  for (const dc of edit.documentChanges || []) if (dc.textDocument) changes[dc.textDocument.uri] = (changes[dc.textDocument.uri] || []).concat(dc.edits)
  for (const [uri, edits] of Object.entries(changes)) {
    const model = await ensureModel(uriPath(uri))
    if (!model) continue
    model.pushEditOperations([], edits.map((e: any) => ({ range: toRange(e.range), text: e.newText })), () => null)
    events.emit('model-edited', model)
  }
}

async function toLocations(res: any): Promise<monaco.languages.Location[]> {
  if (!res) return []
  const arr = Array.isArray(res) ? res : [res]
  const out: monaco.languages.Location[] = []
  for (const l of arr) {
    const uri = l.uri || l.targetUri
    const range = l.range || l.targetSelectionRange || l.targetRange
    if (!uri || !range) continue
    await ensureModel(uriPath(uri))
    out.push({ uri: monaco.Uri.parse(uri.startsWith('file://') ? 'file://' + encodeURI(uriPath(uri)) : uri), range: toRange(range) })
  }
  return out
}

function symbols(list: any[]): monaco.languages.DocumentSymbol[] {
  return (list || []).map((s: any) => ({
    name: s.name, detail: s.detail || '', kind: (s.kind - 1) as any as monaco.languages.SymbolKind, tags: [],
    range: toRange(s.range || s.location.range), selectionRange: toRange(s.selectionRange || s.range || s.location.range),
    children: s.children ? symbols(s.children) : [],
  }))
}
void SK

/** Registra os provedores de linguagem (uma vez por linguagem). Só atendem modelos de arquivos (file://). */
export function registerProviders(lang: 'python' | 'julia') {
  const L = monaco.languages
  L.registerCompletionItemProvider(lang, {
    triggerCharacters: lang === 'python' ? ['.', '[', '"', "'"] : ['.', '@'],
    async provideCompletionItems(model, position, ctx) {
      const c = isFile(model) ? client(lang) : null
      if (!c) return { suggestions: [] }
      const res: any = await c.req('textDocument/completion', model, { position: toPos(position), context: { triggerKind: ctx.triggerKind + 1, triggerCharacter: ctx.triggerCharacter } })
      if (!res) return { suggestions: [] }
      const items = Array.isArray(res) ? res : res.items
      const word = model.getWordUntilPosition(position)
      const defRange = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, position.column)
      return {
        incomplete: !!res.isIncomplete,
        suggestions: items.map((it: any) => {
          const te = it.textEdit
          return {
            label: it.labelDetails ? { label: it.label, detail: it.labelDetails.detail, description: it.labelDetails.description } : it.label,
            kind: KIND[it.kind] ?? K.Value,
            detail: it.detail, documentation: md(it.documentation)[0],
            insertText: te ? te.newText : (it.insertText ?? it.label),
            insertTextRules: it.insertTextFormat === 2 ? L.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
            range: te ? toRange(te.range || te.insert) : defRange,
            sortText: it.sortText, filterText: it.filterText, preselect: it.preselect,
            additionalTextEdits: it.additionalTextEdits?.map((e: any) => ({ range: toRange(e.range), text: e.newText })),
            commitCharacters: it.commitCharacters,
            tags: it.deprecated ? [1] : it.tags,
            _lsp: it,
          } as any
        }),
      }
    },
    async resolveCompletionItem(item: any) {
      const c = clients[lang]
      if (!c || !item._lsp || !c.caps.completionProvider?.resolveProvider) return item
      try {
        const r = await c.request('completionItem/resolve', item._lsp, 3000)
        if (r) {
          item.documentation = md(r.documentation)[0] || item.documentation
          item.detail = r.detail || item.detail
          if (r.additionalTextEdits) item.additionalTextEdits = r.additionalTextEdits.map((e: any) => ({ range: toRange(e.range), text: e.newText }))
        }
      } catch { }
      return item
    },
  })
  L.registerHoverProvider(lang, {
    async provideHover(model, position) {
      const c = isFile(model) ? client(lang) : null
      const r: any = c && await c.req('textDocument/hover', model, { position: toPos(position) })
      if (!r?.contents) return null
      return { contents: md(r.contents), range: r.range ? toRange(r.range) : undefined }
    },
  })
  L.registerSignatureHelpProvider(lang, {
    signatureHelpTriggerCharacters: ['(', ','], signatureHelpRetriggerCharacters: [','],
    async provideSignatureHelp(model, position, _t, ctx) {
      const c = isFile(model) ? client(lang) : null
      const r: any = c && await c.req('textDocument/signatureHelp', model, { position: toPos(position), context: { triggerKind: ctx.triggerKind, isRetrigger: ctx.isRetrigger } })
      if (!r?.signatures?.length) return null
      return {
        value: {
          activeSignature: r.activeSignature || 0, activeParameter: r.activeParameter || 0,
          signatures: r.signatures.map((s: any) => ({
            label: s.label, documentation: md(s.documentation)[0], activeParameter: s.activeParameter,
            parameters: (s.parameters || []).map((p: any) => ({ label: p.label, documentation: md(p.documentation)[0] })),
          })),
        }, dispose() { },
      }
    },
  })
  L.registerDefinitionProvider(lang, {
    async provideDefinition(model, position) {
      const c = isFile(model) ? client(lang) : null
      return toLocations(c && await c.req('textDocument/definition', model, { position: toPos(position) }))
    },
  })
  L.registerTypeDefinitionProvider(lang, {
    async provideTypeDefinition(model, position) {
      const c = isFile(model) ? client(lang) : null
      return toLocations(c && await c.req('textDocument/typeDefinition', model, { position: toPos(position) }))
    },
  })
  L.registerReferenceProvider(lang, {
    async provideReferences(model, position, ctx) {
      const c = isFile(model) ? client(lang) : null
      return toLocations(c && await c.req('textDocument/references', model, { position: toPos(position), context: ctx }))
    },
  })
  L.registerDocumentHighlightProvider(lang, {
    async provideDocumentHighlights(model, position) {
      const c = isFile(model) ? client(lang) : null
      const r: any = c && await c.req('textDocument/documentHighlight', model, { position: toPos(position) }, 3000)
      return (r || []).map((x: any) => ({ range: toRange(x.range), kind: (x.kind || 1) - 1 }))
    },
  })
  L.registerDocumentSymbolProvider(lang, {
    async provideDocumentSymbols(model) {
      const c = isFile(model) ? client(lang) : null
      return symbols((c && await c.req('textDocument/documentSymbol', model)) || [])
    },
  })
  L.registerRenameProvider(lang, {
    async provideRenameEdits(model, position, newName) {
      const c = isFile(model) ? client(lang) : null
      const r: any = c && await c.req('textDocument/rename', model, { position: toPos(position), newName })
      if (!r) return { edits: [] }
      await applyWorkspaceEdit(r)
      return { edits: [] }
    },
  })
  if (lang !== 'python') L.registerDocumentFormattingEditProvider(lang, {  // Python formata com o Ruff (ruff.ts)
    async provideDocumentFormattingEdits(model, options) {
      const c = isFile(model) ? client(lang) : null
      if (!c?.caps.documentFormattingProvider) return []
      const r: any = await c.req('textDocument/formatting', model, { options: { tabSize: options.tabSize, insertSpaces: options.insertSpaces } }, 20000)
      return (r || []).map((e: any) => ({ range: toRange(e.range), text: e.newText }))
    },
  })
  L.registerCodeActionProvider(lang, {
    async provideCodeActions(model, range, ctx) {
      const c = isFile(model) ? client(lang) : null
      if (!c?.caps.codeActionProvider) return { actions: [], dispose() { } }
      const diagnostics = ctx.markers.map(m => ({ range: { start: { line: m.startLineNumber - 1, character: m.startColumn - 1 }, end: { line: m.endLineNumber - 1, character: m.endColumn - 1 } }, message: m.message, severity: m.severity === 8 ? 1 : m.severity === 4 ? 2 : 3, code: m.code, source: m.source }))
      const r: any = await c.req('textDocument/codeAction', model, { range: { start: { line: range.startLineNumber - 1, character: range.startColumn - 1 }, end: { line: range.endLineNumber - 1, character: range.endColumn - 1 } }, context: { diagnostics } }, 5000)
      const actions = (r || []).filter((a: any) => a.edit).map((a: any) => {
        const edits: any[] = []
        const ch = a.edit.changes || {}
        for (const [uri, es] of Object.entries(ch)) for (const e of es as any[]) edits.push({ resource: monaco.Uri.parse(uri), textEdit: { range: toRange(e.range), text: e.newText }, versionId: undefined })
        for (const dc of a.edit.documentChanges || []) for (const e of dc.edits || []) edits.push({ resource: monaco.Uri.parse(dc.textDocument.uri), textEdit: { range: toRange(e.range), text: e.newText }, versionId: undefined })
        return { title: a.title, kind: a.kind, isPreferred: a.isPreferred, edit: { edits } }
      })
      return { actions, dispose() { } }
    },
  })
  L.registerInlayHintsProvider(lang, {
    async provideInlayHints(model, range) {
      const c = isFile(model) ? client(lang) : null
      if (!c?.caps.inlayHintProvider) return { hints: [], dispose() { } }
      const r: any = await c.req('textDocument/inlayHint', model, { range: { start: { line: range.startLineNumber - 1, character: 0 }, end: { line: range.endLineNumber, character: 0 } } }, 4000)
      return {
        hints: (r || []).map((x: any) => ({
          position: { lineNumber: x.position.line + 1, column: x.position.character + 1 },
          label: typeof x.label === 'string' ? x.label : x.label.map((p: any) => p.value).join(''),
          kind: x.kind, paddingLeft: x.paddingLeft, paddingRight: x.paddingRight,
        })), dispose() { },
      }
    },
  })
  // realce semântico (cores diferentes para classes, funções, parâmetros…)
  const legend = { tokenTypes: ['namespace', 'type', 'class', 'enum', 'interface', 'struct', 'typeParameter', 'parameter', 'variable', 'property', 'enumMember', 'event', 'function', 'method', 'macro', 'keyword', 'modifier', 'comment', 'string', 'number', 'regexp', 'operator', 'decorator', 'selfParameter', 'clsParameter'], tokenModifiers: ['declaration', 'definition', 'readonly', 'static', 'deprecated', 'abstract', 'async', 'modification', 'documentation', 'defaultLibrary', 'builtin'] }
  L.registerDocumentSemanticTokensProvider(lang, {
    getLegend: () => clients[lang]?.caps.semanticTokensProvider?.legend || legend,
    async provideDocumentSemanticTokens(model) {
      const c = isFile(model) ? client(lang) : null
      if (!c?.caps.semanticTokensProvider) return null
      const r: any = await c.req('textDocument/semanticTokens/full', model, {}, 8000)
      return r ? { data: new Uint32Array(r.data), resultId: r.resultId } : null
    },
    releaseDocumentSemanticTokens() { },
  })
}

/** Liga um modelo de arquivo ao servidor de linguagem. */
export function attachModel(model: monaco.editor.ITextModel) {
  const lang = model.getLanguageId()
  const c = client(lang)
  if (!c) return
  c.open(model)
  const sub = model.onDidChangeContent(() => c.change(model))
  model.onWillDispose(() => { sub.dispose(); c.close(model) })
}
