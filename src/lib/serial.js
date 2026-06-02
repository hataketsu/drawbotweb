// Web Serial streaming to a GRBL controller.
// Line-by-line send; wait for "ok" / "error" ack before next line (GRBL simple protocol).

// parse "<Idle|MPos:1.000,2.000,0.000|FS:0,0|WCO:0,0,0>" -> {state, x, y, kind}
function parseStatus(line) {
  const body = line.slice(1, -1)
  const parts = body.split('|')
  const state = parts[0]
  let x = null, y = null, kind = null
  for (const p of parts) {
    const m = p.match(/^(MPos|WPos):(-?\d+\.?\d*),(-?\d+\.?\d*)/)
    if (m) { kind = m[1]; x = parseFloat(m[2]); y = parseFloat(m[3]); break }
  }
  return { state, x, y, kind }
}

export class GrblSerial {
  constructor() {
    this.port = null
    this.reader = null
    this.writer = null
    this._buf = ''
    this._waiters = [] // queue of {resolve, reject}
    this._readLoop = null
    this.onLine = null   // callback(line) for logging
    this.onStatus = null // callback({state, x, y}) for '?' status reports
    this.lastState = null
  }

  get connected() {
    return !!this.port
  }

  // previously-granted ports (no picker). Web Serial hides the OS path (/dev/ttyUSB0);
  // getInfo() exposes only usbVendorId/usbProductId.
  async listPorts() {
    return 'serial' in navigator ? navigator.serial.getPorts() : []
  }

  async connect(baudRate = 115200, port = null) {
    if (!('serial' in navigator)) throw new Error('Web Serial unsupported. Use Chrome/Edge over https or localhost.')
    this.port = port || await navigator.serial.requestPort()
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
    // GRBL status report: <State|MPos:x,y,z|...> — intercept, don't log/ack
    if (line.startsWith('<') && line.endsWith('>')) {
      const st = parseStatus(line)
      this.lastState = st.state
      if (this.onStatus) this.onStatus(st)
      return
    }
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

  // poll '?' until motion is done (Idle). Waits for motion to actually START first
  // (or a short grace) so a not-yet-started move isn't mistaken for "done".
  async waitIdle(timeout = 30000) {
    const start = Date.now()
    let sawMotion = false
    while (Date.now() - start < timeout) {
      try { await this.sendRealtime('?') } catch {}
      await new Promise((r) => setTimeout(r, 60))
      const s = this.lastState
      if (s === 'Run' || s === 'Jog') sawMotion = true
      else if (s === 'Idle' && (sawMotion || Date.now() - start > 250)) return
      else if (s === 'Alarm' || s === 'Door') return
    }
  }

  // stream a gcode program. Before each pen command (M3/M5) wait until the machine is
  // Idle, so the pen never changes mid-move — fixes drag on firmwares that apply M3 S
  // at parse time and ignore dwell-sync.
  async stream(gcode, onProgress, shouldStop = () => false, gatePen = true) {
    const lines = gcode.split('\n')
    let done = 0
    for (const ln of lines) {
      if (shouldStop()) break
      const c = ln.split(';')[0].trim().toUpperCase()
      if (gatePen && (c.startsWith('M3') || c.startsWith('M5'))) await this.waitIdle()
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
