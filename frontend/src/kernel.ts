// Cliente de kernel Jupyter (via backend). Reconecta sozinho; o kernel continua vivo no backend.
import { qs, wsUrl, events } from './ui'

export type KMsg = { type: string, cell?: string | null, msg_type?: string, content?: any, status?: string, detail?: string,
  execution_count?: number, aborted?: boolean, rss?: number | null, rss_delta?: number | null, prompt?: string, password?: boolean, spec?: string, text?: string }

export class Kernel {
  ws: WebSocket | null = null
  status = 'connecting'
  detail = ''
  spec = ''
  language: string
  private rid = 1
  private waiting = new Map<number, (v: any) => void>()
  private queue: any[] = []
  handlers = new Set<(m: KMsg) => void>()
  closed = false

  constructor(public id: string, spec: string | null, language: string, public cwd?: string) {
    this.spec = spec || ''
    this.language = language
    this.connect()
  }

  connect() {
    const ws = new WebSocket(wsUrl('/ws/kernel?' + qs({ id: this.id, spec: this.spec || null, language: this.language, cwd: this.cwd })))
    this.ws = ws
    ws.onopen = () => { for (const m of this.queue.splice(0)) ws.send(JSON.stringify(m)) }
    ws.onmessage = e => {
      const m: KMsg = JSON.parse(e.data)
      if (m.type === 'status') {
        this.status = m.status!
        this.detail = m.detail || ''
        if (m.spec) this.spec = m.spec
        events.emit('kernel-status', this)
      }
      if (m.type === 'response') {
        const f = this.waiting.get((m as any).rid)
        if (f) { this.waiting.delete((m as any).rid); f((m as any).result) }
        return
      }
      for (const fn of this.handlers) fn(m)
      if (m.type === 'done') events.emit('kernel-done', this, m)
    }
    ws.onclose = () => {
      if (this.closed) return
      this.status = 'connecting'
      events.emit('kernel-status', this)
      for (const f of this.waiting.values()) f(null)
      this.waiting.clear()
      setTimeout(() => this.connect(), 800)
    }
  }

  send(m: any) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(m))
    else this.queue.push(m)
  }
  execute(code: string, cell: string) { this.send({ op: 'execute', code, cell }) }
  interrupt() { this.send({ op: 'interrupt' }) }
  restart() { this.send({ op: 'restart' }) }
  shutdown() { this.send({ op: 'shutdown' }) }
  changeSpec(spec: string) { this.spec = spec; this.send({ op: 'spec', spec }) }
  input(value: string) { this.send({ op: 'input', value }) }
  request(op: 'complete' | 'inspect', code: string, pos: number, timeout = 1500): Promise<any> {
    if (this.status !== 'idle' && this.status !== 'busy') return Promise.resolve(null)
    const rid = this.rid++
    return new Promise(resolve => {
      this.waiting.set(rid, resolve)
      this.send({ op, code, pos, rid })
      setTimeout(() => { if (this.waiting.delete(rid)) resolve(null) }, timeout)
    })
  }
  dispose() { this.closed = true; this.ws?.close() }
}

/** offset de caractere (code points, como o Jupyter espera) de uma posição do Monaco */
export function cursorOffset(text: string, line: number, col: number) {
  const lines = text.split('\n')
  let off = 0
  for (let i = 0; i < line - 1; i++) off += [...lines[i]].length + 1
  return off + [...lines[line - 1].slice(0, col - 1)].length
}
