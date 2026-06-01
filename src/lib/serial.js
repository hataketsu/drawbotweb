// Web Serial streaming to a GRBL controller.
// Line-by-line send; wait for "ok" / "error" ack before next line (GRBL simple protocol).

export class GrblSerial {
  constructor() {
    this.port = null
    this.reader = null
    this.writer = null
    this._buf = ''
    this._waiters = [] // queue of {resolve, reject}
    this._readLoop = null
    this.onLine = null // callback(line) for logging
  }

  get connected() {
    return !!this.port
  }

  async connect(baudRate = 115200) {
    if (!('serial' in navigator)) throw new Error('Web Serial unsupported. Use Chrome/Edge over https or localhost.')
    this.port = await navigator.serial.requestPort()
    await this.port.open({ baudRate })
    const enc = new TextEncoderStream()
    enc.readable.pipeTo(this.port.writable)
    this.writer = enc.writable.getWriter()
    this.reader = this.port.readable.pipeThrough(new TextDecoderStream()).getReader()
    this._readLoop = this._read()
  }

  async _read() {
    try {
      while (true) {
        const { value, done } = await this.reader.read()
        if (done) break
        this._buf += value
        let nl
        while ((nl = this._buf.indexOf('\n')) >= 0) {
          const line = this._buf.slice(0, nl).trim()
          this._buf = this._buf.slice(nl + 1)
          if (line) this._handleLine(line)
        }
      }
    } catch (e) {
      // reader cancelled on disconnect
    }
  }

  _handleLine(line) {
    if (this.onLine) this.onLine(line)
    const low = line.toLowerCase()
    if (low === 'ok' || low.startsWith('error') || low.startsWith('alarm')) {
      const w = this._waiters.shift()
      if (w) {
        if (low.startsWith('error') || low.startsWith('alarm')) w.reject(new Error(line))
        else w.resolve(line)
      }
    }
  }

  // send one line, resolve on ok / reject on error
  sendLine(line) {
    const clean = line.split(';')[0].trim() // strip comments
    if (!clean) return Promise.resolve('ok') // skip blank/comment lines, no ack expected
    return new Promise((resolve, reject) => {
      this._waiters.push({ resolve, reject })
      this.writer.write(clean + '\n').catch(reject)
    })
  }

  // realtime byte (no ack) — e.g. feed hold '!', resume '~', soft reset \x18
  async sendRealtime(byte) {
    await this.writer.write(byte)
  }

  // stream a full gcode program; onProgress(done,total,line)
  async stream(gcode, onProgress, shouldStop = () => false) {
    const lines = gcode.split('\n')
    let done = 0
    for (const ln of lines) {
      if (shouldStop()) break
      await this.sendLine(ln)
      done++
      if (onProgress) onProgress(done, lines.length, ln)
    }
  }

  async disconnect() {
    try { await this.reader?.cancel() } catch {}
    try { this.writer?.close() } catch {}
    try { await this.port?.close() } catch {}
    this.port = this.reader = this.writer = null
    this._waiters = []
  }
}
