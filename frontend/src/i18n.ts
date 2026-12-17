// Internacionalização: o texto-fonte da interface é pt-BR; t() devolve a tradução em inglês quando o idioma é 'en'.
// Trocar de idioma recarrega a janela (abas, notebooks e kernels são restaurados).
import EN_MODULES from './locales/en'
import EN_CORE from './locales/en-core'
import EN_NBDIFF from './locales/en-nbdiff'
import EN_TRACER from './locales/en-tracer'
import EN_NB from './locales/en-nb'

export type Lang = 'pt' | 'en'
const EN: Record<string, string> = { ...EN_NB, ...EN_TRACER, ...EN_NBDIFF, ...EN_MODULES, ...EN_CORE }

function initial(): Lang {
  try { const s = localStorage.getItem('wb.lang'); if (s === 'pt' || s === 'en') return s } catch { }
  return 'pt'  // padrão: português; o botão PT | EN na barra de título troca
}
export const lang: Lang = initial()
document.documentElement.lang = lang === 'pt' ? 'pt-BR' : 'en'

/** Traduz um texto da interface. `vars` substitui marcadores {nome}. */
export function t(s: string, vars?: Record<string, any>): string {
  let r = lang === 'en' ? (EN[s] ?? s) : s
  if (vars) r = r.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m))
  return r
}

export function setLang(l: Lang) {
  if (l === lang) return
  try { localStorage.setItem('wb.lang', l) } catch { }
  window.dispatchEvent(new Event('wb-before-reload'))
  setTimeout(() => location.reload(), 150)
}
