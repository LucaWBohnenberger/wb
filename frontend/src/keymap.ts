// Atalhos globais do editor (Ctrl+D comenta) e modo Vim alternável.
import { t } from './i18n'
import { monaco } from './monaco'
import { initVimMode } from 'monaco-vim'
import { app } from './state'
import { api, events, toast } from './ui'

// Ctrl+D: comentar/descomentar linha(s) — no lugar de "adicionar próxima ocorrência" (que vai para Ctrl+Shift+L… já existe; mantemos Alt+J)
monaco.editor.addKeybindingRules([
  { keybinding: monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyD, command: '-editor.action.addSelectionToNextFindMatch' },
  { keybinding: monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyD, command: 'editor.action.commentLine', when: 'editorTextFocus && !editorReadonly' },
  { keybinding: monaco.KeyMod.Alt | monaco.KeyCode.KeyJ, command: 'editor.action.addSelectionToNextFindMatch', when: 'editorFocus' },
  // F1 é documentação; a paleta do editor vai para Ctrl+Shift+P (tratada globalmente)
  { keybinding: monaco.KeyCode.F1, command: '-editor.action.quickCommand' },
])

type Reg = { ed: monaco.editor.IStandaloneCodeEditor, status: HTMLElement, vim: any, key: monaco.editor.IContextKey<boolean> }
const regs = new Set<Reg>()
let statusHost: HTMLElement | null = null
let focused: Reg | null = null

export const keymap = {
  get vim() { return !!app.settings.vim },

  setStatusHost(el: HTMLElement) { statusHost = el; this.renderStatus() },

  /** todo editor criado passa por aqui (arquivos, células, console) */
  register(ed: monaco.editor.IStandaloneCodeEditor) {
    const r: Reg = { ed, status: document.createElement('span'), vim: null, key: ed.createContextKey<boolean>('wbVim', this.vim) }
    regs.add(r)
    if (this.vim) r.vim = initVimMode(ed, r.status)
    ed.onDidFocusEditorText(() => { focused = r; this.renderStatus() })
    ed.onDidDispose(() => { r.vim?.dispose(); regs.delete(r); if (focused === r) focused = null })
    return r
  },

  async toggle(on?: boolean) {
    const v = on ?? !this.vim
    app.settings = await api('/api/settings', { vim: v })
    for (const r of regs) {
      r.vim?.dispose(); r.vim = null
      r.key.set(v)
      if (v) r.vim = initVimMode(r.ed, r.status)
      if (!v) r.ed.updateOptions({ cursorStyle: 'line' })
    }
    this.renderStatus()
    events.emit('vim-changed', v)
    toast(v ? t('Modo Vim ativado (Ctrl+Alt+V alterna). Em notebooks, Ctrl+M volta ao modo de comando.') : t('Modo padrão (estilo VS Code) ativado'), 'info', 3000)
  },

  renderStatus() {
    if (!statusHost) return
    statusHost.replaceChildren()
    if (this.vim && focused) statusHost.append(focused.status)
  },
}
