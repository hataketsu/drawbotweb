// WebSocket driver for the Python DrawBot host (controller mode = "server").
// webapp <-> ws://host:port <-> Python planner <-> Uno (custom firmware).
export class WsDriver {
  constructor() {
    this.ws = null
    this.onState = null
    this.onHello = null
    this.onError = null
    this.onClose = null
    this._traceWaiters = {}
    this._tid = 0
  }
  get connected() { return this.ws && this.ws.readyState === 1 }

  connect(url) {
    return new Promise((resolve, reject) => {
      let ws
      try { ws = new WebSocket(url) } catch (e) { return reject(e) }
      this.ws = ws
      ws.onopen = () => resolve()
      ws.onerror = () => reject(new Error('cannot connect ' + url))
      ws.onclose = () => { if (this.onClose) this.onClose() }
      ws.onmessage = (ev) => {
        let m
        try { m = JSON.parse(ev.data) } catch { return }
        if (m.type === 'state') this.onState && this.onState(m)
        else if (m.type === 'hello') this.onHello && this.onHello(m)
        else if (m.type === 'error') this.onError && this.onError(m)
        else if (m.type === 'traced') {
          const w = this._traceWaiters[m.reqId]
          if (w) { delete this._traceWaiters[m.reqId]; w(m.polys) }
        } else if (m.type === 'autoset') {
          const w = this._traceWaiters[m.reqId]
          if (w) { delete this._traceWaiters[m.reqId]; w(m.opts) }
        } else if (m.type === 'gerber') {
          const w = this._traceWaiters[m.reqId]
          if (w) { delete this._traceWaiters[m.reqId]; w(m) }
        }
      }
    })
  }
  _send(o) { if (this.connected) this.ws.send(JSON.stringify(o)) }
  job(polys, opts) { this._send({ type: 'job', polys, opts }) }
  // server-side image trace -> resolves with polylines (image px space)
  traceAsync(image, opts) {
    const id = ++this._tid
    return new Promise((resolve, reject) => {
      this._traceWaiters[id] = resolve
      this._send({ type: 'trace', image, opts, reqId: id })
      setTimeout(() => { if (this._traceWaiters[id]) { delete this._traceWaiters[id]; reject(new Error('trace timeout')) } }, 30000)
    })
  }
  // Gerber -> real-size fill strokes; resolves with {polys,w,h} or {error}
  gerberAsync(text, opts) {
    const id = ++this._tid
    return new Promise((resolve, reject) => {
      this._traceWaiters[id] = resolve
      this._send({ type: 'gerber', text, opts, reqId: id })
      setTimeout(() => { if (this._traceWaiters[id]) { delete this._traceWaiters[id]; reject(new Error('gerber timeout')) } }, 60000)
    })
  }
  // ask the LLM to recommend trace settings -> resolves with an opts object
  autosetAsync(image, mode) {
    const id = ++this._tid
    return new Promise((resolve, reject) => {
      this._traceWaiters[id] = resolve
      this._send({ type: 'autoset', image, mode, reqId: id })
      setTimeout(() => { if (this._traceWaiters[id]) { delete this._traceWaiters[id]; reject(new Error('AI timeout')) } }, 60000)
    })
  }
  jog(dx, dy, feed) { this._send({ type: 'jog', dx, dy, feed }) }
  pen(down) { this._send({ type: 'pen', down }) }
  zero() { this._send({ type: 'zero' }) }
  motors(on) { this._send({ type: 'motors', on }) }
  stop() { this._send({ type: 'stop' }) }
  close() { if (this.ws) this.ws.close() }
}
