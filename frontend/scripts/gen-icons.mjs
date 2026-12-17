// Gera src/icons.gen.ts com SVGs inline: Codicons (ícones de interface) e Material Icon Theme (ícones de arquivo).
// Só entram os ícones usados, para o bundle continuar pequeno. Rode com: npm run icons
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const CODI = join(root, 'node_modules/@vscode/codicons/src/icons')
const MAT = join(root, 'node_modules/material-icon-theme/icons')

// nome interno → codicon
const UI = {
  files: 'files', search: 'search', git: 'source-control', claude: 'sparkle-filled', book: 'book', gear: 'settings-gear',
  play: 'play', playAll: 'run-all', stop: 'debug-stop', restart: 'debug-restart', x: 'close', plus: 'add', minus: 'remove',
  chevR: 'chevron-right', chevD: 'chevron-down', chevU: 'chevron-up', chevL: 'chevron-left', folder: 'folder',
  folderOpened: 'folder-opened', newFile: 'new-file', newFolder: 'new-folder', refresh: 'refresh', collapse: 'collapse-all',
  check: 'check', undo: 'discard', branch: 'source-control', sync: 'sync', up: 'arrow-up', down: 'arrow-down', history: 'history',
  terminal: 'terminal', sparkle: 'sparkle', send: 'send', trash: 'trash', split: 'split-horizontal', more: 'ellipsis',
  eraser: 'clear-all', md: 'markdown', code: 'code', link: 'link', external: 'link-external', back: 'arrow-left',
  fwd: 'arrow-right', copy: 'copy', insert: 'insert', bolt: 'lightbulb-sparkle', merge: 'git-merge', stash: 'git-stash', eye: 'eye',
  wrap: 'word-wrap', layout: 'layout-panel', sidebarR: 'layout-sidebar-right', sidebarL: 'layout-sidebar-left',
  layoutOff: 'layout-panel-off', sidebarLOff: 'layout-sidebar-left-off', sidebarROff: 'layout-sidebar-right-off',
  clone: 'repo-clone', notebook: 'notebook', window: 'empty-window', home: 'home', filter: 'filter', caseSens: 'case-sensitive',
  regex: 'regex', wholeWord: 'whole-word', goFile: 'go-to-file', account: 'account', bell: 'bell', error: 'error',
  warning: 'warning', info: 'info', debug: 'debug-alt', kebab: 'kebab-vertical', loading: 'loading', dot: 'circle-filled',
  circle: 'circle-large', pin: 'pinned', comment: 'comment-discussion', lightbulb: 'lightbulb', key: 'key',
  rocket: 'rocket', remote: 'remote', vm: 'vm', ext: 'extensions', list: 'list-flat', tree: 'list-tree', save: 'save',
  saveAll: 'save-all', open: 'go-to-file', kernel: 'server-process', variable: 'symbol-variable', screen: 'screen-full',
  zoomIn: 'zoom-in', zoomOut: 'zoom-out', question: 'question', keyboard: 'record-keys', vim: 'symbol-key', clear: 'clear-all',
  output: 'output', console: 'debug-console', graph: 'graph', pass: 'pass', compare: 'diff', star: 'star-full',
  clock: 'watch', minimap: 'map-vertical', fileCode: 'file-code', fileMedia: 'file-media', fileBinary: 'file-binary', file: 'file',
}
// clipe de papel não existe nos codicons: SVG próprio no mesmo estilo (traço fino, currentColor)
const CUSTOM = {
  attach: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="m20.5 11.5-8.2 8.2a5 5 0 0 1-7-7L13.8 4a3.4 3.4 0 0 1 4.8 4.8l-8.4 8.4a1.7 1.7 0 0 1-2.4-2.4L15.5 7"/></svg>',
}

// arquivos: extensão/nome → ícone material
const FILES = [
  'python', 'julia', 'jupyter', 'markdown', 'json', 'yaml', 'toml', 'settings', 'document', 'table', 'console', 'javascript',
  'typescript', 'typescript-def', 'html', 'css', 'sass', 'c', 'cpp', 'h', 'hpp', 'rust', 'r', 'go', 'java', 'kotlin', 'lua',
  'ruby', 'php', 'csharp', 'swift', 'zig', 'haskell', 'scala', 'nim', 'dart', 'perl', 'fortran', 'matlab', 'cuda', 'image',
  'svg', 'pdf', 'tex', 'git', 'lock', 'log', 'docker', 'makefile', 'zip', 'readme', 'certificate', 'changelog', 'contributing',
  'xml', 'database', 'key', 'certificate', 'font', 'video', 'audio', 'word', 'powerpoint', 'exe', 'diff', 'tune', 'npm',
  'nodejs', 'vite', 'tsconfig', 'eslint', 'prettier', 'uv', 'ruff', 'poetry', 'editorconfig', 'jinja', 'proto', 'graphql',
  'http', 'todo', 'vue', 'svelte', 'react', 'react_ts', 'nix', 'cmake', 'python-misc', 'lib', 'folder', 'folder-open',
  ...['src', 'test', 'docs', 'git', 'github', 'vscode', 'node', 'images', 'scripts', 'config', 'python', 'database', 'lib',
    'dist', 'public', 'app', 'components', 'utils', 'temp', 'log', 'docker', 'environment', 'private', 'core', 'include',
    'resource', 'target'].flatMap(f => [`folder-${f}`, `folder-${f}-open`]),
]

const clean = s => s.replace(/<\?xml[^>]*>/, '').replace(/\s*(width|height)="[^"]*"/g, '').replace(/\n/g, '').trim()
const ui = {}, missing = []
for (const [k, n] of Object.entries(UI)) {
  const f = join(CODI, `${n}.svg`)
  if (existsSync(f)) ui[k] = clean(readFileSync(f, 'utf8')); else missing.push(n)
}
Object.assign(ui, CUSTOM)
const files = {}
for (const n of FILES) {
  const f = join(MAT, `${n}.svg`)
  if (existsSync(f)) files[n] = clean(readFileSync(f, 'utf8')); else missing.push('material:' + n)
}
if (missing.length) console.warn('faltando:', missing.join(' '))
writeFileSync(join(root, 'src/icons.gen.ts'),
  '// GERADO por scripts/gen-icons.mjs — não editar à mão.\n' +
  '// Codicons © Microsoft (CC BY 4.0); Material Icon Theme © Philipp Kief (MIT).\n' +
  `export const UI_ICONS: Record<string, string> = ${JSON.stringify(ui, null, 0)}\n` +
  `export const FILE_ICONS: Record<string, string> = ${JSON.stringify(files, null, 0)}\n`)
console.log(`ícones: ${Object.keys(ui).length} interface, ${Object.keys(files).length} arquivos`)
