// Corretor ortográfico para Markdown (arquivos .md e células Markdown dos notebooks).
// O backend detecta o idioma de cada frase (pt-BR ou inglês) e só marca palavras desconhecidas nos dois dicionários,
// então termos em inglês no meio de um texto em português (e vice-versa) não viram falsos erros.
import { monaco } from './monaco'
import { api, debounce, events } from './ui'
import { t } from './i18n'
import { app } from './state'

const OWNER = 'wb-spell'
type Issue = { line: number, col: number, end: number, word: string, lang: 'pt' | 'en' }
const issues = new WeakMap<monaco.editor.ITextModel, Issue[]>()
const langs = new WeakMap<monaco.editor.ITextModel, [number, string][]>()
const attached = new WeakSet<monaco.editor.ITextModel>()
export const spellEnabled = () => app.settings?.spellcheck !== false

async function check(model: monaco.editor.ITextModel) {
  if (model.isDisposed() || model.getLanguageId() !== 'markdown' || !spellEnabled()) { monaco.editor.setModelMarkers(model, OWNER, []); return }
  const v = model.getVersionId()
  const r = await api('/api/spell', { text: model.getValue(), mode: 'markdown' }).catch(() => null)
  if (!r || r.error || model.isDisposed() || model.getVersionId() !== v) return
  issues.set(model, r.issues)
  langs.set(model, r.langs)
  monaco.editor.setModelMarkers(model, OWNER, r.issues.map((i: Issue) => ({
    severity: monaco.MarkerSeverity.Info, source: t('ortografia'),
    message: t('"{w}" não está no dicionário ({lang})', { w: i.word, lang: i.lang === 'pt' ? 'pt-BR' : 'English' }),
    startLineNumber: i.line, startColumn: i.col, endLineNumber: i.line, endColumn: i.end,
  })))
  events.emit('spell-lang')
}

function attach(model: monaco.editor.ITextModel) {
  if (attached.has(model)) return
  attached.add(model)
  const run = debounce(() => check(model), 450)
  model.onDidChangeContent(run)
  model.onDidChangeLanguage(() => check(model))
  check(model)
}

/** Idioma detectado na linha do cursor (para a barra de status). */
export function langAt(model: monaco.editor.ITextModel | null | undefined, line: number): string | null {
  const ls = model && langs.get(model)
  if (!ls?.length) return null
  let best: string | null = null
  for (const [l, g] of ls) { if (l <= line) best = g; else break }
  return best || ls[0][1]
}

export function recheckAll() { for (const m of monaco.editor.getModels()) if (m.getLanguageId() === 'markdown') check(m) }

monaco.editor.onDidCreateModel(m => {
  if (m.getLanguageId() === 'markdown') attach(m)
  else m.onDidChangeLanguage(() => { if (m.getLanguageId() === 'markdown') attach(m) })
})
for (const m of monaco.editor.getModels()) if (m.getLanguageId() === 'markdown') attach(m)

// adicionar palavra ao dicionário pessoal (~/.config/wb/dictionary.txt)
monaco.editor.registerCommand('wb.spell.add', async (_acc, word: string) => {
  await api('/api/spell/add', { word })
  recheckAll()
})

// sugestões como "ação rápida" (Ctrl+. ou lâmpada) sobre a palavra marcada
monaco.languages.registerCodeActionProvider('markdown', {
  async provideCodeActions(model, range, ctx) {
    const ms = ctx.markers.filter(m => m.owner === OWNER)
    if (!ms.length) return { actions: [], dispose() { } }
    const actions: monaco.languages.CodeAction[] = []
    for (const m of ms.slice(0, 2)) {
      const word = model.getValueInRange(m)
      const iss = (issues.get(model) || []).find(i => i.line === m.startLineNumber && i.col === m.startColumn)
      const r = await api('/api/spell/suggest', { word, lang: iss?.lang || 'pt' }).catch(() => ({ suggestions: [] }))
      r.suggestions.forEach((s: string, i: number) => actions.push({
        title: t('Trocar por "{s}"', { s }), kind: 'quickfix', diagnostics: [m], isPreferred: i === 0,
        edit: { edits: [{ resource: model.uri, versionId: model.getVersionId(), textEdit: { range: m, text: s } }] },
      }))
      actions.push({ title: t('Adicionar "{w}" ao dicionário', { w: word }), kind: 'quickfix', diagnostics: [m],
        command: { id: 'wb.spell.add', title: '', arguments: [word] } })
    }
    void range
    return { actions, dispose() { } }
  },
}, { providedCodeActionKinds: ['quickfix'] })
