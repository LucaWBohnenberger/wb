// Markdown com matemática (KaTeX) — usado em células de texto, docs e no chat.
import { marked } from 'marked'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import DOMPurify from 'dompurify'

marked.setOptions({ gfm: true, breaks: false })

function renderMath(tex: string, display: boolean) {
  try { return katex.renderToString(tex, { displayMode: display, throwOnError: false, output: 'html' }) }
  catch { return tex }
}

/** Renderiza markdown com $…$ e $$…$$. `trusted` = conteúdo do próprio usuário (notebooks); senão sanitiza. */
export function renderMarkdown(src: string, trusted = true): string {
  const math: string[] = []
  const hold = (html: string) => `\u0000M${math.push(html) - 1}\u0000`
  // protege blocos de código para não interpretar $ dentro deles
  const code: string[] = []
  let s = src.replace(/(```[\s\S]*?```|`[^`\n]+`)/g, m => `\u0000C${code.push(m) - 1}\u0000`)
  s = s.replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => hold(renderMath(t, true)))
    .replace(/\\\[([\s\S]+?)\\\]/g, (_, t) => hold(renderMath(t, true)))
    .replace(/\\\(([\s\S]+?)\\\)/g, (_, t) => hold(renderMath(t, false)))
    .replace(/(^|[^\\$])\$([^\s$](?:[^$\n]*?[^\s$])?)\$(?!\d)/g, (_, pre, t) => pre + hold(renderMath(t, false)))
  s = s.replace(/\u0000C(\d+)\u0000/g, (_, i) => code[+i])
  let html = marked.parse(s, { async: false }) as string
  html = html.replace(/\u0000M(\d+)\u0000/g, (_, i) => math[+i])
  return trusted ? html : DOMPurify.sanitize(html, { ADD_ATTR: ['target'] })
}

export function renderLatex(src: string) {
  const t = src.trim().replace(/^\$\$?|\$\$?$/g, '')
  return renderMath(t, true)
}
