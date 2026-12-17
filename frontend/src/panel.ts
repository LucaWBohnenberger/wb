// Painel inferior com abas (terminais, console, problemas).
import { t } from './i18n'
import { h, ibtn, icon, events } from './ui'

type View = { id: string, title: string, el: HTMLElement, tab: HTMLElement, closable: boolean, onShow?: () => void, onClose?: () => void, icon?: string }

class Panel {
  el!: HTMLElement
  tabs!: HTMLElement
  body!: HTMLElement
  views: View[] = []
  active: View | null = null
  actions!: HTMLElement

  mount(parent: HTMLElement) {
    this.tabs = h('div', { class: 'ptabs' })
    this.actions = h('div', { class: 'row' })
    this.body = h('div', { class: 'pbody' })
    this.el = h('div', { class: 'bottom hidden' }, h('div', { class: 'ptabs' }, this.tabs, h('span', { class: 'grow' }), this.actions,
      ibtn('x', t('Fechar painel') + ' (Ctrl+J)', () => this.hide())), this.body)
    this.tabs.className = 'row'
    this.tabs.style.gap = '2px'
    parent.append(this.el)
  }

  add(id: string, title: string, el: HTMLElement, opts: { closable?: boolean, onShow?: () => void, onClose?: () => void, icon?: string, before?: string } = {}) {
    const ex = this.views.find(v => v.id === id)
    if (ex) return ex
    const tab = h('div', { class: 'ptab', onclick: () => this.show(id), onauxclick: (e: MouseEvent) => { if (e.button === 1 && opts.closable) this.close(id) } },
      opts.icon ? icon(opts.icon, 'icon xs') : null, h('span', null, title),
      opts.closable ? h('span', { class: 'x', onclick: (e: MouseEvent) => { e.stopPropagation(); this.close(id) } }, icon('x', 'icon xs')) : null)
    const pv = h('div', { class: 'pview' }, el)
    const v: View = { id, title, el: pv, tab, closable: !!opts.closable, onShow: opts.onShow, onClose: opts.onClose }
    const bi = opts.before ? this.views.findIndex(x => x.id === opts.before) : -1
    if (bi >= 0) { this.views.splice(bi, 0, v); this.views[bi + 1].tab.before(tab) } else { this.views.push(v); this.tabs.append(tab) }
    this.body.append(pv)
    return v
  }
  rename(id: string, title: string) { const v = this.views.find(x => x.id === id); if (v) (v.tab.querySelector('span:not(.x)') as HTMLElement).textContent = title }
  show(id: string) {
    const v = this.views.find(x => x.id === id)
    if (!v) return
    this.el.classList.remove('hidden')
    this.active = v
    for (const x of this.views) { x.tab.classList.toggle('on', x === v); x.el.classList.toggle('on', x === v) }
    v.onShow?.()
    events.emit('layout')
    events.emit('panel-show', id)
  }
  close(id: string) {
    const i = this.views.findIndex(x => x.id === id)
    if (i < 0) return
    const [v] = this.views.splice(i, 1)
    v.tab.remove(); v.el.remove(); v.onClose?.()
    if (this.active === v) {
      const n = this.views[Math.max(0, i - 1)]
      if (n) this.show(n.id); else this.hide()
    }
  }
  hide() { this.el.classList.add('hidden'); events.emit('layout') }
  get visible() { return !this.el.classList.contains('hidden') }
  toggle(id?: string) {
    if (this.visible && (!id || this.active?.id === id)) this.hide()
    else this.show(id || this.active?.id || this.views[0]?.id)
  }
}
export const panel = new Panel()
