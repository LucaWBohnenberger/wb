// Configuração do Monaco: workers, tema roxo, linguagens (Python/Julia) e qualidade de vida ao digitar.
import * as monaco from 'monaco-editor/editor/editor.main'
import EditorWorker from 'monaco-editor/editor/editor.worker?worker'
import JsonWorker from 'monaco-editor/language/json/json.worker?worker'
import CssWorker from 'monaco-editor/language/css/css.worker?worker'
import HtmlWorker from 'monaco-editor/language/html/html.worker?worker'
import TsWorker from 'monaco-editor/language/typescript/ts.worker?worker'

export { monaco }

;(self as any).MonacoEnvironment = {
  getWorker(_: string, label: string) {
    if (label === 'json') return new JsonWorker()
    if (label === 'css' || label === 'scss' || label === 'less') return new CssWorker()
    if (label === 'html' || label === 'handlebars' || label === 'razor') return new HtmlWorker()
    if (label === 'typescript' || label === 'javascript') return new TsWorker()
    return new EditorWorker()
  },
}

monaco.editor.defineTheme('wb-dark', {
  base: 'vs-dark', inherit: true,
  // tema "WB Night": fundo grafite-arroxeado, sintaxe em tons suaves (inspirado no Palenight)
  rules: [
    { token: '', foreground: 'dcd8ec' },
    { token: 'keyword', foreground: 'c792ea' },
    { token: 'keyword.flow', foreground: 'c792ea', fontStyle: 'italic' },
    { token: 'comment', foreground: '6f6a88', fontStyle: 'italic' },
    { token: 'string', foreground: 'b5e08a' },
    { token: 'string.escape', foreground: '89ddff' },
    { token: 'number', foreground: 'f78c6c' },
    { token: 'type', foreground: 'ffcb6b' },
    { token: 'type.identifier', foreground: 'ffcb6b' },
    { token: 'identifier', foreground: 'dcd8ec' },
    { token: 'delimiter', foreground: '89ddff' },
    { token: 'delimiter.bracket', foreground: 'a9a4c4' },
    { token: 'operator', foreground: '89ddff' },
    { token: 'tag', foreground: 'f07178' },
    { token: 'attribute.name', foreground: 'c792ea' },
    { token: 'annotation', foreground: 'ffcb6b' },
    { token: 'metatag', foreground: 'c792ea' },
    { token: 'variable', foreground: 'dcd8ec' },
    { token: 'constant', foreground: 'f78c6c' },
    { token: 'strong', fontStyle: 'bold', foreground: 'f2c38f' },
    { token: 'emphasis', fontStyle: 'italic', foreground: 'c792ea' },
    { token: 'keyword.md', foreground: '82aaff' },
    // tokens semânticos do servidor de linguagem
    { token: 'function', foreground: '82aaff' }, { token: 'method', foreground: '82aaff' },
    { token: 'class', foreground: 'ffcb6b' }, { token: 'namespace', foreground: 'ffcb6b' }, { token: 'struct', foreground: 'ffcb6b' },
    { token: 'enum', foreground: 'ffcb6b' }, { token: 'typeParameter', foreground: 'ffcb6b' },
    { token: 'parameter', foreground: 'f2c38f' }, { token: 'property', foreground: 'a8c7fa' },
    { token: 'variable.readonly', foreground: 'f78c6c' }, { token: 'enumMember', foreground: 'f78c6c' },
    { token: 'selfParameter', foreground: 'f07178', fontStyle: 'italic' }, { token: 'clsParameter', foreground: 'f07178', fontStyle: 'italic' },
    { token: 'decorator', foreground: 'c792ea' }, { token: 'macro', foreground: 'c792ea' },
    { token: 'function.defaultLibrary', foreground: '82aaff' }, { token: 'class.defaultLibrary', foreground: 'ffcb6b' },
  ],
  colors: {
    'editor.background': '#1d1b26',
    'editor.foreground': '#dcd8ec',
    'editorCursor.foreground': '#ff9a6b',
    'editor.selectionBackground': '#5c2d9180',
    'editor.inactiveSelectionBackground': '#5c2d9140',
    'editor.selectionHighlightBackground': '#8a3fa833',
    'editor.wordHighlightBackground': '#8a3fa82a',
    'editor.wordHighlightStrongBackground': '#8a3fa844',
    'editor.findMatchBackground': '#b47fe066',
    'editor.findMatchHighlightBackground': '#b47fe033',
    'editor.lineHighlightBackground': '#ffffff06',
    'editor.lineHighlightBorder': '#00000000',
    'editorLineNumber.foreground': '#4c4862',
    'editorLineNumber.activeForeground': '#ffb38a',
    'editorIndentGuide.background1': '#ffffff10',
    'editorIndentGuide.activeBackground1': '#b47fe055',
    'editorBracketMatch.background': '#8a3fa833',
    'editorBracketMatch.border': '#b47fe0aa',
    'focusBorder': '#9a5bd0',
    'editorWidget.background': '#24212f',
    'editorWidget.border': '#3a3649',
    'editorSuggestWidget.background': '#24212f',
    'editorSuggestWidget.border': '#3a3649',
    'editorSuggestWidget.selectedBackground': '#4a2c6a',
    'editorSuggestWidget.highlightForeground': '#c79bf2',
    'editorSuggestWidget.focusHighlightForeground': '#e0c4ff',
    'editorHoverWidget.background': '#24212f',
    'editorHoverWidget.border': '#3a3649',
    'list.hoverBackground': '#2b2838',
    'list.activeSelectionBackground': '#4a2c6a',
    'list.focusBackground': '#4a2c6a',
    'list.highlightForeground': '#c79bf2',
    'scrollbarSlider.background': '#4a4a5055',
    'scrollbarSlider.hoverBackground': '#6a5a7a88',
    'minimap.background': '#1a1823',
    'minimap.errorHighlight': '#f07178e6',
    'minimap.warningHighlight': '#f2c773c0',
    'minimap.infoHighlight': '#82aaff80',
    'minimap.findMatchHighlight': '#ffcf6bb0',
    'minimap.selectionHighlight': '#ff9a6b90',
    'minimapSlider.background': '#c38df022',
    'minimapSlider.hoverBackground': '#c38df038',
    'minimapSlider.activeBackground': '#c38df050',
    'minimapGutter.addedBackground': '#7fd49a',
    'minimapGutter.modifiedBackground': '#82aaff',
    'minimapGutter.deletedBackground': '#f07178',
    'editorOverviewRuler.errorForeground': '#f07178',
    'editorOverviewRuler.warningForeground': '#f2c773',
    'diffEditor.insertedTextBackground': '#2ea04333',
    'diffEditor.removedTextBackground': '#f8514933',
    'diffEditor.insertedLineBackground': '#2ea0431c',
    'diffEditor.removedLineBackground': '#f851491c',
    'peekViewEditor.background': '#191722',
    'peekViewResult.background': '#24212f',
    'peekViewTitle.background': '#24212f',
    'peekView.border': '#8a3fa8',
    'input.background': '#15131c',
    'inputOption.activeBorder': '#9a5bd0',
    'editorGutter.background': '#1d1b26',
    'editorError.foreground': '#f0707a',
    'editorWarning.foreground': '#e2c06b',
    'editorInfo.foreground': '#6cb6ff',
    'editorCodeLens.foreground': '#8a7a9a',
    'editorStickyScroll.background': '#1d1b26',
    'editorStickyScrollHover.background': '#24212f',
  },
})

// ── Python ──
const PY_BLOCK = /^\s*(?:async\s+)?(?:def|class|for|if|elif|else|while|try|with|finally|except|match|case)\b.*:\s*(#.*)?$/
const PY_DEDENT = /^\s*(?:return\b.*|pass|break|continue|raise\b.*)\s*(#.*)?$/
function pythonConf(base: any): monaco.languages.LanguageConfiguration {
  return {
    ...base,
    onEnterRules: [
      { beforeText: PY_BLOCK, action: { indentAction: monaco.languages.IndentAction.Indent } },
      { beforeText: /^.*[\(\[\{]\s*(#.*)?$/, afterText: /^\s*[\)\]\}]/, action: { indentAction: monaco.languages.IndentAction.IndentOutdent } },
      { beforeText: /^.*[\(\[\{]\s*(#.*)?$/, action: { indentAction: monaco.languages.IndentAction.Indent } },
      { beforeText: PY_DEDENT, action: { indentAction: monaco.languages.IndentAction.Outdent } },
      { beforeText: /^\s*#.*$/, afterText: /.+$/, action: { indentAction: monaco.languages.IndentAction.None, appendText: '# ' } },
    ],
    autoClosingPairs: [
      { open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' },
      { open: '"', close: '"', notIn: ['string'] }, { open: "'", close: "'", notIn: ['string', 'comment'] },
      { open: 'f"', close: '"', notIn: ['string'] }, { open: "f'", close: "'", notIn: ['string', 'comment'] },
      { open: 'r"', close: '"', notIn: ['string'] }, { open: 'b"', close: '"', notIn: ['string'] },
      { open: '"""', close: '"""', notIn: ['string'] }, { open: "'''", close: "'''", notIn: ['string', 'comment'] },
    ],
    surroundingPairs: [{ open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' }, { open: '"', close: '"' }, { open: "'", close: "'" }, { open: '`', close: '`' }],
    autoCloseBefore: ';:.,=}])> \n\t',
    indentationRules: {
      increaseIndentPattern: PY_BLOCK,
      decreaseIndentPattern: /^\s*(?:elif|else|except|finally|case)\b.*:\s*$/,
    },
  }
}

// ── Julia ──
export const JL_OPENERS = /^(\s*)(?:(?:@\w+\s+)*(?:function|macro|if|for|while|begin|let|struct|mutable\s+struct|abstract\s+type|primitive\s+type|module|baremodule|try|quote)\b(?!.*\bend\s*$)|.*\bdo\b(?:\s+[\w,\s()]*)?\s*$)/
function juliaConf(base: any): monaco.languages.LanguageConfiguration {
  return {
    ...base,
    comments: { lineComment: '#', blockComment: ['#=', '=#'] },
    brackets: [['(', ')'], ['[', ']'], ['{', '}']],
    // ' depois de palavra/)/] é transposta (A'), não abre caractere: fechar só no começo ou depois de espaço/operador
    autoClosingPairs: [
      { open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' },
      { open: '"', close: '"', notIn: ['string', 'comment'] }, { open: '"""', close: '"""', notIn: ['string'] },
      { open: '`', close: '`', notIn: ['string', 'comment'] },
    ],
    surroundingPairs: [{ open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' }, { open: '"', close: '"' }, { open: '`', close: '`' }],
    autoCloseBefore: ';:.,=}])> \n\t',
    indentationRules: {
      increaseIndentPattern: /^\s*(?:(?:@\w+\s+)*(?:function|macro|if|elseif|else|for|while|begin|let|struct|mutable\s+struct|module|try|catch|finally|quote)\b(?!.*\bend\b\s*$)|.*\bdo\b(?:\s+[\w,\s()]*)?\s*$|.*[\(\[\{]\s*$)/,
      decreaseIndentPattern: /^\s*(?:end\b|elseif\b|else\b|catch\b|finally\b|[\)\]\}])/,
    },
    onEnterRules: [
      { beforeText: /^\s*(?:elseif|else|catch|finally)\b.*$/, action: { indentAction: monaco.languages.IndentAction.Indent } },
      { beforeText: /^.*[\(\[\{]\s*(#.*)?$/, afterText: /^\s*[\)\]\}]/, action: { indentAction: monaco.languages.IndentAction.IndentOutdent } },
      { beforeText: /^\s*#.*$/, afterText: /.+$/, action: { indentAction: monaco.languages.IndentAction.None, appendText: '# ' } },
    ],
    wordPattern: /(-?\d*\.\d\w*)|([^\`\~\#\$\%\^\&\*\(\)\-\=\+\[\{\]\}\\\|\;\:\'\"\,\.\<\>\/\?\s]+!?)/g,
  }
}

const done = new Set<string>()
async function configure(lang: string) {
  if (done.has(lang)) return
  done.add(lang)
  if (lang === 'python') {
    const m: any = await import('monaco-editor/languages/definitions/python/python')
    setTimeout(() => monaco.languages.setLanguageConfiguration('python', pythonConf(m.conf)), 0)
  } else if (lang === 'julia') {
    const m: any = await import('monaco-editor/languages/definitions/julia/julia')
    setTimeout(() => monaco.languages.setLanguageConfiguration('julia', juliaConf(m.conf)), 0)
  }
}
monaco.languages.onLanguageEncountered('python', () => configure('python'))
monaco.languages.onLanguageEncountered('julia', () => configure('julia'))

/** Julia: Enter depois de `function f(x)` / `for` / `if`… insere o `end` correspondente (se ainda não existe). */
export function juliaSmartEnd(editor: monaco.editor.ICodeEditor) {
  editor.onKeyDown(e => {
    if (e.keyCode !== monaco.KeyCode.Enter || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return
    const model = editor.getModel()
    if (!model || model.getLanguageId() !== 'julia') return
    if (editor.getContribution<any>('editor.contrib.suggestController')?.widget?.value?._isVisible) return
    const sel = editor.getSelection()
    if (!sel || !sel.isEmpty()) return
    const ln = sel.startLineNumber
    const line = model.getLineContent(ln)
    if (sel.startColumn !== line.length + 1) return
    const code = line.replace(/#.*$/, '')
    const m = JL_OPENERS.exec(code)
    if (!m) return
    if (/\bend\b\s*$/.test(code) || /^\s*(?:function|macro)\s+[\w.!]+\s*\([^)]*\)\s*=/.test(code)) return
    if (/^\s*(?:abstract|primitive)\s+type\b.*\bend\b/.test(code)) return
    const indent = m[1] ?? line.match(/^\s*/)![0]
    // já existe um `end`/`else` no mesmo recuo logo abaixo? então não duplica
    for (let i = ln + 1; i <= model.getLineCount(); i++) {
      const t = model.getLineContent(i)
      if (!t.trim()) continue
      const ind = t.match(/^\s*/)![0]
      if (ind.length < indent.length) break
      if (ind.length === indent.length) {
        if (/^\s*(end|else|elseif|catch|finally)\b/.test(t)) return
        break
      }
      if (ind.length > indent.length) return
    }
    e.preventDefault(); e.stopPropagation()
    const unit = model.getOptions().insertSpaces ? ' '.repeat(model.getOptions().tabSize) : '\t'
    const text = `\n${indent}${unit}\n${indent}end`
    editor.executeEdits('wb-julia-end', [{ range: sel, text, forceMoveMarkers: true }])
    editor.setPosition({ lineNumber: ln + 1, column: indent.length + unit.length + 1 })
  })
}

export function languageOf(path: string): string {
  const p = path.toLowerCase()
  const ext = p.split('.').pop() || ''
  const map: Record<string, string> = {
    py: 'python', pyw: 'python', pyi: 'python', jl: 'julia', md: 'markdown', markdown: 'markdown', json: 'json',
    ipynb: 'json', js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', tsx: 'typescript', jsx: 'javascript',
    html: 'html', htm: 'html', css: 'css', scss: 'scss', less: 'less', yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini', cfg: 'ini',
    sh: 'shell', bash: 'shell', zsh: 'shell', c: 'cpp', h: 'cpp', cpp: 'cpp', hpp: 'cpp', cc: 'cpp', rs: 'rust', go: 'go', r: 'r',
    sql: 'sql', xml: 'xml', svg: 'xml', tex: 'latex', java: 'java', kt: 'kotlin', lua: 'lua', rb: 'ruby', dockerfile: 'dockerfile',
    rst: 'restructuredtext', bat: 'bat', ps1: 'powershell', php: 'php', swift: 'swift', scala: 'scala', cs: 'csharp', txt: 'plaintext',
  }
  if (p.endsWith('dockerfile')) return 'dockerfile'
  if (p.endsWith('makefile')) return 'shell'
  return map[ext] || 'plaintext'
}

export const baseOptions = (s: any): monaco.editor.IStandaloneEditorConstructionOptions => ({
  theme: 'wb-dark',
  fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', 'DejaVu Sans Mono', 'Noto Sans Math', monospace",
  fontSize: s.fontSize || 14,
  fontLigatures: true,
  lineHeight: Math.round((s.fontSize || 14) * 1.5),
  minimap: { enabled: s.minimap !== false, renderCharacters: false, scale: 2, size: 'proportional', showSlider: 'always', maxColumn: 110, showMarkSectionHeaders: true, showRegionSectionHeaders: true },
  smoothScrolling: true,
  cursorSmoothCaretAnimation: 'on',
  cursorBlinking: 'smooth',
  renderWhitespace: 'selection',
  bracketPairColorization: { enabled: true },
  guides: { bracketPairs: 'active', indentation: true },
  autoClosingBrackets: 'languageDefined',
  autoClosingQuotes: 'languageDefined',
  autoClosingDelete: 'always',
  autoClosingOvertype: 'always',
  autoSurround: 'languageDefined',
  autoIndent: 'full',
  formatOnPaste: false,
  tabSize: s.tabSize || 4,
  insertSpaces: true,
  detectIndentation: true,
  wordWrap: s.wordWrap || 'off',
  scrollBeyondLastLine: false,
  stickyScroll: { enabled: true, maxLineCount: 4 },
  suggest: { showStatusBar: true, preview: true, localityBonus: true, snippetsPreventQuickSuggestions: false, showWords: false },
  quickSuggestions: { other: true, comments: false, strings: false },
  quickSuggestionsDelay: 0,
  suggestSelection: 'first',
  tabCompletion: 'off',
  acceptSuggestionOnEnter: 'smart',
  parameterHints: { enabled: true, cycle: true },
  hover: { enabled: true, delay: 350, sticky: true },
  inlayHints: { enabled: 'offUnlessPressed' },
  occurrencesHighlight: 'singleFile',
  matchBrackets: 'always',
  linkedEditing: true,
  mouseWheelZoom: true,
  padding: { top: 6 },
  fixedOverflowWidgets: true,
  automaticLayout: true,
  'semanticHighlighting.enabled': true,
} as any)

let scopedSeq = 0
const scopeKeys = new WeakMap<monaco.editor.IStandaloneCodeEditor, string>()
/** `editor.addCommand` do Monaco registra o atalho para TODOS os editores (o último registrado vence).
 *  Este helper prende o atalho ao editor: cria uma chave de contexto que só vale dentro dele. */
export function scopedCommand(ed: monaco.editor.IStandaloneCodeEditor, keybinding: number, run: () => void, when?: string) {
  let key = scopeKeys.get(ed)
  if (!key) {
    key = 'wbEd' + (++scopedSeq)
    ed.createContextKey<boolean>(key, true)
    scopeKeys.set(ed, key)
  }
  return ed.addCommand(keybinding, run, when ? `${key} && (${when})` : key)
}
