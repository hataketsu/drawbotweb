import { useRef, useState, useEffect, useMemo } from 'react'
import { useStore } from './store.js'
import Canvas from './components/Canvas.jsx'
import { generateGcode, downloadText, objectsToPolys } from './lib/gcode.js'
import { GrblSerial } from './lib/serial.js'
import { WsDriver } from './lib/wsdriver.js'
import { FONTS, HERSHEY_FONTS, loadFont, loadHershey, hersheyToPolylines, loadFontFromBuffer, textToPolylines } from './lib/text.js'
import { fileToImageData, traceImage } from './lib/trace.js'
import { fitInto, bounds, translate, scaleAbout } from './lib/geom.js'

const TOOLS = [
  ['select', '▷'], ['draw', '✎'], ['line', '╱'],
  ['rect', '▭'], ['ellipse', '◯'], ['polygon', '⬠'], ['erase', '⌫'],
]
const TOOL_NAMES = { select: 'Chọn', draw: 'Vẽ tay', line: 'Đường thẳng', rect: 'Chữ nhật', ellipse: 'Tròn', polygon: 'Đa giác', erase: 'Tẩy vùng' }

export default function App() {
  const s = useStore()
  const {
    bedW, bedH, setBed, objects, selectedId, select, removeObject, duplicateObject,
    updateObject, clear, settings, setSettings, tool, setTool, polySides, setPolySides,
    undo, redo, past, future,
    controllerMode, setControllerMode, serverUrl, setServerUrl,
  } = s
  const selected = objects.find((o) => o.id === selectedId) || null

  const [busy, setBusy] = useState('')
  const [log, setLog] = useState([])
  const [progress, setProgress] = useState(null)
  const [connected, setConnected] = useState(false)
  const [pos, setPos] = useState(null) // {state, x, y, kind}
  const [showSettings, setShowSettings] = useState(false)
  const [cmd, setCmd] = useState('')
  const serial = useRef(new GrblSerial())
  const stopFlag = useRef(false)
  const uiTickRef = useRef(0)
  const addLog = (m) => setLog((l) => [...l.slice(-200), m])
  const logRef = useRef(null)
  useEffect(() => { if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight }, [log])

  useEffect(() => {
    const onKey = (e) => {
      if (!(e.ctrlKey || e.metaKey)) return
      const k = e.key.toLowerCase()
      const tag = document.activeElement?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo() }
      else if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); redo() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [undo, redo])


  // ---------- text ----------
  const [text, setText] = useState('Hello')
  const [fontUrl, setFontUrl] = useState(FONTS[0].url)
  const customFont = useRef(null) // parsed uploaded font (overrides dropdown)
  const getFont = async () => {
    if (customFont.current) return customFont.current
    return loadFont(fontUrl)
  }
  const genTextPolys = async (str) => {
    if (fontUrl.startsWith('h:') && !customFont.current) {
      const data = await loadHershey()
      return hersheyToPolylines(data, fontUrl.slice(2), str || ' ', 100)
    }
    const font = await getFont()
    return textToPolylines(font, str || ' ', 100)
  }
  const addText = async () => {
    try {
      setBusy('loading font…')
      const polys = await genTextPolys(text)
      const fitted = fitInto(polys, bedW * 0.8, bedH * 0.4, 10, 10)
      s.addObject({ type: 'text', name: `text "${text}"`, polys: fitted, props: { text } })
    } catch (e) { addLog('text error: ' + e.message) } finally { setBusy('') }
  }
  const onFontFile = async (e) => {
    const f = e.target.files[0]; if (!f) return
    try { customFont.current = loadFontFromBuffer(await f.arrayBuffer()); addLog('font loaded: ' + f.name) }
    catch (err) { addLog('font error: ' + err.message) }
  }
  const editText = async (newText) => {
    if (!selected || selected.type !== 'text') return
    const b = bounds(selected.polys)
    const polys = await genTextPolys(newText)
    const fitted = b ? fitInto(polys, b.w, b.h, b.minX, b.minY, 0) : polys
    updateObject(selected.id, { polys: fitted, name: `text "${newText}"`, props: { ...selected.props, text: newText } })
  }

  // ---------- image trace (live-adjustable) ----------
  const DEFAULT_OPTS = { mode: 'outline', spacing: 8, connect: true, black: false, blackThr: 90, edges: false, invert: false, adaptive: false, block: 8, adaptiveC: 8, maxDim: 600, blur: 1, threshold: 128, simplify: 1.2, smooth: 2, minLen: 4, prune: 2, join: 2.5, dedupe: 0, turdSize: 4, colors: 2 }
  const [traceId, setTraceId] = useState(null)
  const [opts, setOpts] = useState(DEFAULT_OPTS)
  const srcFile = useRef(null)
  const srcDataURL = useRef(null)
  const decoded = useRef({ maxDim: 0, data: null }) // cache decoded ImageData by maxDim
  const workerRef = useRef(null)
  const setOpt = (patch) => setOpts((o) => ({ ...o, ...patch }))

  const getImageData = async (maxDim) => {
    if (decoded.current.maxDim === maxDim && decoded.current.data) return decoded.current.data
    const data = await fileToImageData(srcFile.current, maxDim)
    decoded.current = { maxDim, data }
    return data
  }

  // run sketch pipeline in a worker (off main thread). Terminating the old worker
  // cancels any in-flight trace so fast slider drags don't pile up / freeze.
  const traceInWorker = (img, o) =>
    new Promise((resolve, reject) => {
      if (workerRef.current) workerRef.current.terminate()
      const wk = new Worker(new URL('./lib/sketchWorker.js', import.meta.url), { type: 'module' })
      workerRef.current = wk
      wk.onmessage = (e) => {
        wk.terminate()
        if (workerRef.current === wk) workerRef.current = null
        if (e.data.error) reject(new Error(e.data.error))
        else resolve(e.data.polys)
      }
      wk.onerror = (err) => { wk.terminate(); reject(new Error(err.message || 'worker error')) }
      const buf = img.data.buffer.slice(0) // copy so the cached ImageData keeps its buffer
      wk.postMessage({ width: img.width, height: img.height, data: buf, opts: o }, [buf])
    })

  const runTrace = async (o) => {
    let polys
    const serverOK = controllerMode === 'server' && srvConnected && srcDataURL.current
    // ALL image processing runs on the Python host (no browser CPU / UI lag)
    if (serverOK) {
      polys = await ws.current.traceAsync(srcDataURL.current, o)
    } else if (o.mode === 'hatch') {
      addLog('hatch (shade) needs the Python server — connect it, or pick Sketch/Outline')
      return []
    } else {
      // offline fallback (browser) for sketch/outline only
      const img = await getImageData(o.maxDim)
      polys = o.mode === 'outline' ? await traceImage(img, o) : await traceInWorker(img, o)
    }
    if (!polys || !polys.length) return []
    const ff = fitInto(polys, bedW, bedH, 0, 0, 0)
    const b = bounds(ff)
    return b ? translate(ff, -b.minX, -b.minY) : ff   // place at origin (0,0)
  }

  useEffect(() => () => { if (workerRef.current) workerRef.current.terminate() }, [])

  const onImageFile = async (e) => {
    const f = e.target.files[0]; if (!f) return
    srcFile.current = f
    srcDataURL.current = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(f) })
    decoded.current = { maxDim: 0, data: null }
    const o = DEFAULT_OPTS
    setOpts(o)
    try {
      setBusy('tracing image…')
      const fitted = await runTrace(o)
      if (!fitted.length) { addLog('trace: nothing found — adjust threshold'); return }
      const id = s.addObject({ type: 'image', name: 'image: ' + f.name, polys: fitted })
      setTraceId(id)
      addLog(`traced ${fitted.length} strokes — adjust then Apply`)
    } catch (err) { addLog('trace error: ' + err.message) }
    finally { setBusy(''); e.target.value = '' }
  }

  // live re-trace while adjusting (debounced)
  useEffect(() => {
    if (traceId == null) return
    const t = setTimeout(async () => {
      try {
        setBusy('tracing…')
        const fitted = await runTrace(opts)
        s.updateObjectSilent(traceId, { polys: fitted })
      } catch (err) { addLog('trace error: ' + err.message) }
      finally { setBusy('') }
    }, 200)
    return () => clearTimeout(t)
  }, [opts]) // eslint-disable-line

  // ---- PCB (Gerber) ----
  const [pcbMirror, setPcbMirror] = useState(false)
  const onGerberFile = async (e) => {
    const f = e.target.files[0]; if (!f) return
    e.target.value = ''
    if (!srvConnected) return addLog('PCB cần server Python')
    try {
      setBusy('Gerber…')
      const text = await f.text()
      const res = await ws.current.gerberAsync(text, { penWidth: settings.penWidth, mirror: pcbMirror, fill: true, outline: true })
      if (res.error) return addLog('Gerber: ' + res.error)
      const b = bounds(res.polys)
      const placed = b ? translate(res.polys, -b.minX, -b.minY) : res.polys // real mm, at (0,0)
      s.addObject({ type: 'image', name: 'PCB ' + f.name, polys: placed })
      addLog(`PCB ${res.w}×${res.h}mm, ${res.polys.length} nét (kích thước thật)`)
    } catch (err) { addLog('Gerber lỗi: ' + err.message) } finally { setBusy('') }
  }

  const autoSet = async () => {
    if (!srvConnected || !srcDataURL.current) return addLog('AI cần server Python + ảnh đã chọn')
    try {
      setBusy('AI đang phân tích ảnh…')
      const o = await ws.current.autosetAsync(srcDataURL.current, opts.mode)
      if (o.error) return addLog('AI: ' + o.error)
      o.mode = opts.mode // tôn trọng kiểu vẽ user đã chọn
      setOpts((prev) => ({ ...prev, ...o }))
      addLog('AI đề xuất: ' + JSON.stringify(o))
    } catch (e) { addLog('AI lỗi: ' + e.message) } finally { setBusy('') }
  }
  const applyTrace = () => { setTraceId(null); addLog('image applied') }
  const cancelTrace = () => { if (traceId != null) removeObject(traceId); setTraceId(null) }

  // ---------- gcode / serial ----------
  const gcodeStr = useMemo(() => generateGcode(objects, bedW, bedH, settings), [objects, bedW, bedH, settings])
  const gcodeLines = useMemo(() => gcodeStr.split('\n').filter((l, i, a) => i < a.length - 1 || l !== ''), [gcodeStr])
  const gcode = () => gcodeStr
  const exportGcode = () => { if (!objects.length) return addLog('nothing to export'); downloadText(gcode(), 'drawing.gcode') }
  const doConnect = async (port = null) => {
    try {
      serial.current.onLine = (l) => addLog('« ' + l)
      serial.current.onStatus = (st) => setPos(st)
      await serial.current.connect(115200, port)
      setConnected(true)
      addLog(port ? 'auto-connected' : 'connected')
    } catch (e) { addLog('connect error: ' + e.message) }
  }

  // poll machine status while connected
  useEffect(() => {
    if (!connected) { setPos(null); return }
    const t = setInterval(() => { serial.current.sendRealtime('?').catch(() => {}) }, 250)
    return () => clearInterval(t)
  }, [connected])

  // drop pen once when machine transitions to Idle (job finished / went idle)
  const prevState = useRef(null)
  useEffect(() => {
    const st = pos?.state
    if (connected && settings.penDownIdle && st === 'Idle' && prevState.current && prevState.current !== 'Idle') {
      serial.current.sendLine(settings.penDownCmd).catch(() => {})
      addLog('idle → ' + settings.penDownCmd)
    }
    prevState.current = st
  }, [pos?.state]) // eslint-disable-line
  const connect = () => doConnect()

  // auto-connect to a previously-granted port on load (no picker)
  useEffect(() => {
    let done = false
    serial.current.listPorts().then((ports) => {
      if (!done && ports.length) doConnect(ports[0])
    }).catch(() => {})
    return () => { done = true }
  }, []) // eslint-disable-line
  const disconnect = async () => { await serial.current.disconnect(); setConnected(false); addLog('disconnected') }
  const sendNow = async () => {
    if (!connected) return addLog('not connected')
    if (!objects.length) return addLog('nothing to send')
    stopFlag.current = false
    const g = gcode(); const total = g.split('\n').length
    setProgress({ done: 0, total })
    uiTickRef.current = 0
    try {
      await serial.current.stream(g, (done) => {
        // throttle React updates so rendering can't starve the serial reader
        const now = Date.now()
        if (now - uiTickRef.current > 150 || done === total) {
          uiTickRef.current = now
          setProgress({ done, total })
        }
      }, () => stopFlag.current, settings.waitPenIdle)
      addLog(stopFlag.current ? 'stopped' : 'done')
    } catch (e) { addLog('stream error: ' + e.message) } finally { setProgress(null) }
  }
  const stop = async () => { stopFlag.current = true; try { await serial.current.sendRealtime('\x18') } catch {} addLog('STOP / soft reset') }

  // ---------- server (Python host) controller ----------
  const ws = useRef(new WsDriver())
  const [srvConnected, setSrvConnected] = useState(false)
  const [srvState, setSrvState] = useState(null) // {state,x,y,done,total}
  const srvConnect = async (quiet = false) => {
    if (ws.current.connected) return
    try {
      ws.current.onState = (m) => setSrvState(m)
      ws.current.onClose = () => setSrvConnected(false)
      ws.current.onError = (m) => addLog('server: ' + m.msg)
      ws.current.onHello = (m) => addLog(`server ready: bed ${m.bed.w}x${m.bed.h}, MCU q=${m.qsize}`)
      await ws.current.connect(serverUrl)
      setSrvConnected(true); addLog('server connected ' + serverUrl)
    } catch (e) { if (!quiet) addLog('server connect error: ' + e.message) }
  }
  const srvDisconnect = () => { ws.current.close(); setSrvConnected(false) }

  // auto-connect to the Python server in server mode; retry every 3s if down/lost
  useEffect(() => {
    if (controllerMode !== 'server') return
    let alive = true
    const tick = () => { if (alive && !ws.current.connected) srvConnect(true) }
    tick()
    const iv = setInterval(tick, 3000)
    return () => { alive = false; clearInterval(iv) }
  }, [controllerMode, serverUrl]) // eslint-disable-line
  const srvJobOpts = () => ({
    feed: settings.svVel, flipX: settings.flipX, flipY: settings.flipY, bedW, bedH,
    vmax: settings.svVel, accel: settings.svAccel, travel: settings.svTravel, settle: settings.svSettle,
    simplify: settings.svSimplify, join: settings.svJoin, passes: settings.svPasses,
  })
  const svJobStart = useRef(0)
  const srvSend = () => {
    if (!srvConnected) return addLog('server not connected')
    const polys = objectsToPolys(objects)
    if (!polys.length) return addLog('nothing to send')
    svJobStart.current = Date.now()
    ws.current.job(polys, srvJobOpts())
    addLog(`sent job: ${polys.length} polylines`)
  }
  const fmtDur = (ms) => {
    if (!isFinite(ms) || ms < 0) return '—'
    const s = Math.round(ms / 1000)
    return s < 60 ? s + 's' : Math.floor(s / 60) + 'm' + String(s % 60).padStart(2, '0') + 's'
  }
  const srvJog = (dx, dy) => ws.current.jog(dx * settings.jogStep, dy * settings.jogStep, settings.svTravel)
  const jog = async (cmd) => {
    if (!connected) return addLog('not connected')
    try { await serial.current.sendLine(cmd); addLog('» ' + cmd) } catch (e) { addLog('err: ' + e.message) }
  }
  // GRBL jog: relative move, cancelable, doesn't change modal state
  const jogXY = (dx, dy) => {
    const st = settings.jogStep, f = settings.jogFeed
    jog(`$J=G91 G21 X${(dx * st).toFixed(3)} Y${(dy * st).toFixed(3)} F${f}`)
  }

  return (
    <div className="app">
      {/* ---------- TOP BAR ---------- */}
      <header className="topbar">
        <div className="brand">DrawBot<span>Web</span></div>
        <div className="tools">
          {TOOLS.map(([t, icon]) => (
            <button key={t} className={'tool' + (tool === t ? ' on' : '')} title={TOOL_NAMES[t]} onClick={() => setTool(t)}>{icon}</button>
          ))}
        </div>
        <div className="tbgroup">
          <button className="tool" onClick={undo} disabled={!past.length} title="Undo (Ctrl+Z)">↶</button>
          <button className="tool" onClick={redo} disabled={!future.length} title="Redo (Ctrl+Shift+Z)">↷</button>
        </div>
        <div className="spacer" />
        <button className="tool" onClick={() => setShowSettings(true)}>⚙ Settings</button>
        <button className="primary" onClick={exportGcode}>⬇ Export .gcode</button>
      </header>

      {showSettings && (
        <div className="modal-backdrop">
          <div className="modal">
            <div className="modal-head">
              <h2>Settings</h2>
              <button className="mini" onClick={() => setShowSettings(false)}>✕</button>
            </div>
            <h3>Controller</h3>
            <Row>
              <label><input type="radio" name="ctrl" checked={controllerMode === 'grbl'} onChange={() => setControllerMode('grbl')} /> GRBL (Web Serial)</label>
            </Row>
            <Row>
              <label><input type="radio" name="ctrl" checked={controllerMode === 'server'} onChange={() => setControllerMode('server')} /> Server (Python host)</label>
            </Row>
            {controllerMode === 'server' && (
              <Row><label>url <input value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} /></label></Row>
            )}

            <h3>Bed (mm)</h3>
            <Row>
              <label>W <input type="number" value={bedW} onChange={(e) => setBed(+e.target.value, bedH)} /></label>
              <label>H <input type="number" value={bedH} onChange={(e) => setBed(bedW, +e.target.value)} /></label>
            </Row>
            {controllerMode === 'server' && (<>
              <h3>Tốc độ (Server)</h3>
              <Row>
                <label>vẽ mm/s <input type="number" value={settings.svVel} onChange={(e) => setSettings({ svVel: +e.target.value })} /></label>
                <label>di chuyển <input type="number" value={settings.svTravel} onChange={(e) => setSettings({ svTravel: +e.target.value })} /></label>
              </Row>
              <Row>
                <label>gia tốc mm/s² <input type="number" value={settings.svAccel} onChange={(e) => setSettings({ svAccel: +e.target.value })} /></label>
                <label>servo ms <input type="number" value={settings.svSettle} onChange={(e) => setSettings({ svSettle: +e.target.value })} /></label>
              </Row>
              <Row>
                <label>rút gọn mm <input type="number" step="0.01" value={settings.svSimplify} onChange={(e) => setSettings({ svSimplify: +e.target.value })} /></label>
                <label>gộp nét mm <input type="number" step="0.05" value={settings.svJoin} onChange={(e) => setSettings({ svJoin: +e.target.value })} /></label>
              </Row>
              <Row><label>tô lại (lần) <input type="number" min="1" max="10" value={settings.svPasses} onChange={(e) => setSettings({ svPasses: +e.target.value })} /></label></Row>
              <p className="hint">PCB chính xác: rút gọn 0–0.03, gộp nét 0.1–0.2. Tô lại 2–3 lần cho mực đậm/kín.</p>
            </>)}

            <h3>GCode</h3>
            <Row><label>feed <input type="number" value={settings.feed} onChange={(e) => setSettings({ feed: +e.target.value })} /></label>
              <label>travel <input type="number" value={settings.travelFeed} onChange={(e) => setSettings({ travelFeed: +e.target.value })} /></label></Row>
            <Row><label>pen down <input value={settings.penDownCmd} onChange={(e) => setSettings({ penDownCmd: e.target.value })} /></label></Row>
            <Row><label>pen up <input value={settings.penUpCmd} onChange={(e) => setSettings({ penUpCmd: e.target.value })} /></label></Row>
            <Row><label>nét bút mm <input type="number" step="0.05" value={settings.penWidth} onChange={(e) => setSettings({ penWidth: +e.target.value })} /></label></Row>
            <Row><label>delay s <input type="number" step="0.1" value={settings.penDelay} onChange={(e) => setSettings({ penDelay: +e.target.value })} /></label>
              <label><input type="checkbox" checked={settings.flipY} onChange={(e) => setSettings({ flipY: e.target.checked })} /> flip Y</label></Row>
            <Row><label><input type="checkbox" checked={settings.flipX} onChange={(e) => setSettings({ flipX: e.target.checked })} /> flip X (mirror)</label></Row>
            <Row><label><input type="checkbox" checked={settings.penDownIdle} onChange={(e) => setSettings({ penDownIdle: e.target.checked })} /> pen down when idle / finished</label></Row>
            <Row><label><input type="checkbox" checked={settings.returnHome} onChange={(e) => setSettings({ returnHome: e.target.checked })} /> return to 0,0 after job</label></Row>
            <Row><label><input type="checkbox" checked={settings.waitPenIdle} onChange={(e) => setSettings({ waitPenIdle: e.target.checked })} /> wait Idle before pen change (no drag, slower)</label></Row>
            <p className="hint">If pen drags a line between strokes, raise <b>delay s</b> — it must exceed your servo's lift time.</p>
            <p className="hint">Saved automatically to this browser.</p>
          </div>
        </div>
      )}

      {/* ---------- BODY ---------- */}
      <div className="body">
        {/* LEFT: insert / create */}
        <aside className="side left">
          <Section title="Text">
            <input value={text} onChange={(e) => setText(e.target.value)} placeholder="text…" />
            <Row>
              <select value={customFont.current ? '' : fontUrl}
                onChange={(e) => { customFont.current = null; setFontUrl(e.target.value) }}>
                {customFont.current && <option value="">(custom font)</option>}
                <optgroup label="1 nét (plotter)">
                  {HERSHEY_FONTS.map((f) => <option key={f.key} value={'h:' + f.key}>{f.name}</option>)}
                </optgroup>
                <optgroup label="Thường (nét đôi)">
                  {FONTS.map((f) => <option key={f.url} value={f.url}>{f.name}</option>)}
                </optgroup>
              </select>
            </Row>
            <Row>
              <button onClick={addText} disabled={!!busy}>Add text</button>
              <label className="filebtn">Font…<input type="file" accept=".ttf,.otf" onChange={onFontFile} hidden /></label>
            </Row>
          </Section>
          <Section title="Ảnh → nét vẽ">
            <Row><label className="filebtn">Chọn ảnh…<input type="file" accept="image/*" onChange={onImageFile} hidden /></label></Row>
            {traceId != null && (
              <>
                <Row>
                  <label>Kiểu vẽ
                    <select value={opts.mode} onChange={(e) => setOpt({ mode: e.target.value })}>
                      <option value="hatch">Đổ bóng (gạch theo độ đậm)</option>
                      <option value="sketch">Nét vẽ (đường giữa)</option>
                      <option value="outline">Viền (đường bao)</option>
                    </select>
                  </label>
                </Row>
                <Slider label="Chi tiết" min={200} max={1200} step={50} value={opts.maxDim} onChange={(v) => setOpt({ maxDim: v })} />
                <Row><label><input type="checkbox" checked={opts.black} onChange={(e) => setOpt({ black: e.target.checked })} /> Tách màu đen (đen trên nền màu)</label></Row>
                {opts.black && <Slider label="Ngưỡng đen" min={20} max={160} value={opts.blackThr} onChange={(v) => setOpt({ blackThr: v })} />}
                {opts.mode === 'hatch' ? (
                  <>
                    <Slider label="Khoảng nét" min={3} max={16} value={opts.spacing} onChange={(v) => setOpt({ spacing: v })} />
                    <Slider label="Làm mờ" min={0} max={5} value={opts.blur} onChange={(v) => setOpt({ blur: v })} />
                    <Row><label><input type="checkbox" checked={opts.connect} onChange={(e) => setOpt({ connect: e.target.checked })} /> Nối liền mạch (hết dấu phẩy, nhanh)</label></Row>
                    <p className="hint">Chỗ càng đậm → nét càng dày. Khoảng nét lớn = ít nét, vẽ nhanh. Cần server Python.</p>
                  </>
                ) : opts.mode === 'sketch' ? (
                  <>
                    <Row>
                      <label><input type="checkbox" checked={opts.edges} onChange={(e) => setOpt({ edges: e.target.checked, threshold: e.target.checked ? 40 : 128 })} /> Ảnh chụp</label>
                      <label><input type="checkbox" checked={opts.invert} onChange={(e) => setOpt({ invert: e.target.checked })} /> Đảo màu</label>
                    </Row>
                    {!opts.edges && (
                      <Row><label><input type="checkbox" checked={opts.adaptive} onChange={(e) => setOpt({ adaptive: e.target.checked })} /> Ngưỡng cục bộ</label></Row>
                    )}
                    {!opts.edges && opts.adaptive ? (
                      <>
                        <Slider label="Vùng" min={2} max={40} value={opts.block} onChange={(v) => setOpt({ block: v })} />
                        <Slider label="Độ lệch" min={-20} max={40} value={opts.adaptiveC} onChange={(v) => setOpt({ adaptiveC: v })} />
                      </>
                    ) : (
                      <Slider label="Ngưỡng" min={2} max={250} value={opts.threshold} onChange={(v) => setOpt({ threshold: v })} />
                    )}
                    <Slider label="Làm mờ" min={0} max={5} value={opts.blur} onChange={(v) => setOpt({ blur: v })} />
                    <Slider label="Rút gọn" min={0} max={5} step={0.2} value={opts.simplify} onChange={(v) => setOpt({ simplify: v })} />
                    <Slider label="Làm mượt" min={0} max={5} value={opts.smooth} onChange={(v) => setOpt({ smooth: v })} />
                    <Slider label="Nối nét" min={0} max={8} step={0.5} value={opts.join} onChange={(v) => setOpt({ join: v })} />
                    <Slider label="Bỏ trùng" min={0} max={12} step={0.5} value={opts.dedupe} onChange={(v) => setOpt({ dedupe: v })} />
                    <Slider label="Tỉa gai" min={0} max={6} value={opts.prune} onChange={(v) => setOpt({ prune: v })} />
                    <Slider label="Lọc nét ngắn" min={0} max={40} value={opts.minLen} onChange={(v) => setOpt({ minLen: v })} />
                  </>
                ) : (
                  <>
                    <Row>
                      <label><input type="checkbox" checked={opts.adaptive} onChange={(e) => setOpt({ adaptive: e.target.checked })} /> Ngưỡng cục bộ</label>
                      <label><input type="checkbox" checked={opts.invert} onChange={(e) => setOpt({ invert: e.target.checked })} /> Đảo màu</label>
                    </Row>
                    {opts.adaptive ? (
                      <>
                        <Slider label="Vùng" min={2} max={40} value={opts.block} onChange={(v) => setOpt({ block: v })} />
                        <Slider label="Độ lệch" min={-20} max={40} value={opts.adaptiveC} onChange={(v) => setOpt({ adaptiveC: v })} />
                      </>
                    ) : (
                      <Slider label="Ngưỡng" min={2} max={250} value={opts.threshold} onChange={(v) => setOpt({ threshold: v })} />
                    )}
                    <Slider label="Rút gọn" min={0} max={5} step={0.2} value={opts.simplify} onChange={(v) => setOpt({ simplify: v })} />
                    <Slider label="Làm mượt" min={0} max={5} value={opts.smooth} onChange={(v) => setOpt({ smooth: v })} />
                    <Slider label="Nối nét" min={0} max={8} step={0.5} value={opts.join} onChange={(v) => setOpt({ join: v })} />
                    <Slider label="Lọc nét ngắn" min={0} max={40} value={opts.minLen} onChange={(v) => setOpt({ minLen: v })} />
                  </>
                )}
                <Row>
                  <button onClick={autoSet} disabled={!srvConnected || !!busy} title="Claude phân tích ảnh, chọn setting">✨ Tự động (AI)</button>
                </Row>
                <Row>
                  <button className="primary" onClick={applyTrace}>Áp dụng</button>
                  <button className="danger" onClick={cancelTrace}>Huỷ</button>
                </Row>
                <p className="hint">Đổ bóng = gạch theo độ đậm. Nét vẽ = đường giữa (ít nhấc bút). Viền = đường bao vùng.</p>
              </>
            )}
          </Section>
          <Section title="PCB (Gerber)">
            <Row>
              <label className="filebtn">Mở Gerber…<input type="file" accept=".gbr,.gtl,.gbl,.ger,.art,.pho,text/plain" onChange={onGerberFile} hidden /></label>
            </Row>
            <Row><label><input type="checkbox" checked={pcbMirror} onChange={(e) => setPcbMirror(e.target.checked)} /> Lật (lớp dưới / bottom)</label></Row>
            <p className="hint">Tô đặc đồng theo nét bút ({settings.penWidth}mm) + viền, đúng kích thước thật. Cần server. Lớp bottom thì bật Lật.</p>
          </Section>
          {tool === 'polygon' && (
            <Section title="Polygon">
              <Row><label>sides <input type="number" min="3" value={polySides} onChange={(e) => setPolySides(+e.target.value)} /></label></Row>
            </Section>
          )}
          <Section title="Tip">
            <p className="hint">Select tool: drag = move, corner handles = resize (Shift uniform), Del = delete. Ctrl+Z / Ctrl+Shift+Z undo/redo.</p>
          </Section>
          <Section title={`GCode (${gcodeLines.length} lines)`} grow>
            <GcodeView lines={gcodeLines} />
          </Section>
        </aside>

        {/* CENTER: canvas */}
        <main className="stage">
          {busy && <div className="busy">{busy}</div>}
          <Canvas />
        </main>

        {/* RIGHT: objects / serial / log */}
        <aside className="side right">
          <Section title={`Objects (${objects.length})`} grow>
            <div className="objlist">
              {objects.map((o) => (
                <div key={o.id} className={'objrow' + (o.id === selectedId ? ' on' : '')} onClick={() => select(o.id)}>
                  <input type="checkbox" checked={o.visible !== false} onClick={(e) => e.stopPropagation()}
                    onChange={(e) => updateObject(o.id, { visible: e.target.checked })} />
                  <span className="objname">{o.name}</span>
                  <button className="mini" title="duplicate" onClick={(e) => { e.stopPropagation(); duplicateObject(o.id) }}>⎘</button>
                  <button className="mini danger" title="delete" onClick={(e) => { e.stopPropagation(); removeObject(o.id) }}>✕</button>
                </div>
              ))}
              {!objects.length && <p className="hint">empty — draw or insert</p>}
            </div>
            {selected?.type === 'text' && (
              <Row><label>edit <input value={selected.props.text ?? ''} onChange={(e) => editText(e.target.value)} /></label></Row>
            )}
            {selected && <SizeControls obj={selected} key={selected.id} />}
            {objects.length > 0 && <button className="danger" onClick={clear}>Clear all</button>}
          </Section>

          {controllerMode === 'server' && (
            <Section title="Server (Python host)">
              {!srvConnected ? <button onClick={srvConnect}>Connect server</button>
                : <>
                  <Row><button onClick={srvDisconnect}>Disconnect</button></Row>
                  <div className="posbox">
                    <span className={'state ' + (srvState?.state || '')}>{srvState?.state || '—'}</span>
                    <span className="coord">X {srvState ? srvState.x : '—'}</span>
                    <span className="coord">Y {srvState ? srvState.y : '—'}</span>
                  </div>
                  <Row><button className="primary" onClick={srvSend} disabled={srvState?.busy}>Send</button><button className="danger" onClick={() => ws.current.stop()}>STOP</button></Row>
                  <Row>
                    <button onClick={() => ws.current.pen(false)}>Pen↑</button>
                    <button onClick={() => ws.current.pen(true)}>Pen↓</button>
                    <button onClick={() => ws.current.zero()}>Set 0</button>
                  </Row>
                  <Row>
                    <button onClick={() => ws.current.motors(false)}>Motors off</button>
                    <button onClick={() => ws.current.motors(true)}>Motors on</button>
                  </Row>
                  <div className="jogpad">
                    <span /><button onClick={() => srvJog(0, 1)}>↑</button><span />
                    <button onClick={() => srvJog(-1, 0)}>←</button><button disabled>·</button><button onClick={() => srvJog(1, 0)}>→</button>
                    <span /><button onClick={() => srvJog(0, -1)}>↓</button><span />
                  </div>
                  <Row>
                    <label>step <input type="number" step="0.1" value={settings.jogStep} onChange={(e) => setSettings({ jogStep: +e.target.value })} /></label>
                  </Row>
                  {srvState?.total > 0 && (() => {
                    const { done, total, busy } = srvState
                    const pct = Math.min(100, Math.round(done / total * 100))
                    const el = Date.now() - svJobStart.current
                    const eta = done > 0 && busy ? el / done * (total - done) : 0
                    return (
                      <>
                        <div className="pbar"><div className="pbarfill" style={{ width: pct + '%' }} /></div>
                        <p className="hint">{pct}% · {done}/{total}{busy ? ` · còn ~${fmtDur(eta)}` : ' · xong'}</p>
                      </>
                    )
                  })()}
                </>}
            </Section>
          )}

          {controllerMode === 'grbl' && (
          <Section title="Serial (GRBL)">
            {!connected ? <button onClick={connect}>Connect</button>
              : <>
                <Row><button onClick={disconnect}>Disconnect</button></Row>
                <div className="posbox">
                  <span className={'state ' + (pos?.state || '').toLowerCase()}>{pos?.state || '—'}</span>
                  <span className="coord">X {pos?.x != null ? pos.x.toFixed(2) : '—'}</span>
                  <span className="coord">Y {pos?.y != null ? pos.y.toFixed(2) : '—'}</span>
                  <span className="kind">{pos?.kind || ''}</span>
                </div>
                <Row><button className="primary" onClick={sendNow} disabled={!!progress}>Send</button><button onClick={stop} className="danger">STOP</button></Row>
                <Row><button onClick={() => jog('$H')}>Home</button><button onClick={() => jog(settings.penUpCmd)}>Pen↑</button><button onClick={() => jog(settings.penDownCmd)}>Pen↓</button></Row>
                <Row>
                  <button onClick={() => jog('G10 L20 P1 X0 Y0')}>Set 0 XY</button>
                  <button onClick={() => jog('G10 L20 P1 X0')}>Zero X</button>
                  <button onClick={() => jog('G10 L20 P1 Y0')}>Zero Y</button>
                </Row>
                <Row>
                  <button onClick={() => jog('G90 G0 X0 Y0')}>Go to 0</button>
                  <button onClick={() => jog('$32=0')} title="disable laser mode — fixes pen dragging during travel">Pen-sync ($32=0)</button>
                </Row>
                <div className="jogpad">
                  <span />
                  <button onClick={() => jogXY(0, 1)}>↑</button>
                  <span />
                  <button onClick={() => jogXY(-1, 0)}>←</button>
                  <button onClick={() => jog('$J=G91 X0 Y0 F1')} title="(stop)" disabled>·</button>
                  <button onClick={() => jogXY(1, 0)}>→</button>
                  <span />
                  <button onClick={() => jogXY(0, -1)}>↓</button>
                  <span />
                </div>
                <Row>
                  <label>step <input type="number" step="0.1" value={settings.jogStep} onChange={(e) => setSettings({ jogStep: +e.target.value })} /></label>
                  <label>F <input type="number" value={settings.jogFeed} onChange={(e) => setSettings({ jogFeed: +e.target.value })} /></label>
                </Row>
                {progress && <p className="hint">sending {progress.done}/{progress.total}</p>}
                <form className="row" onSubmit={(e) => { e.preventDefault(); if (cmd.trim()) { jog(cmd.trim()); setCmd('') } }}>
                  <input value={cmd} onChange={(e) => setCmd(e.target.value)} placeholder="cmd e.g. $$  $32=0" />
                  <button type="submit" style={{ flex: '0 0 auto' }}>Send</button>
                </form>
              </>}
          </Section>
          )}

          <Section title="Log">
            <pre className="log" ref={logRef}>{log.join('\n')}</pre>
          </Section>
        </aside>
      </div>
    </div>
  )
}

function Section({ title, children, grow }) {
  return <section className={'sec' + (grow ? ' grow' : '')}><h2>{title}</h2><div className="seccontent">{children}</div></section>
}
function Row({ children }) { return <div className="row">{children}</div> }
// precise numeric position (X,Y = bbox top-left) + size (W,H) in mm for the selected object
function SizeControls({ obj }) {
  const updateObjectSilent = useStore((s) => s.updateObjectSilent)
  const pushHistory = useStore((s) => s.pushHistory)
  const lock = useStore((s) => s.lockAspect)
  const setLock = useStore((s) => s.setLockAspect)
  const b = bounds(obj.polys)
  if (!b) return null
  const r2 = (n) => Math.round(n * 100) / 100

  const setPos = (nx, ny) => updateObjectSilent(obj.id, { polys: translate(obj.polys, nx - b.minX, ny - b.minY) })
  const setW = (nw) => {
    if (b.w <= 0 || nw <= 0) return
    const sx = nw / b.w, sy = lock ? sx : 1
    updateObjectSilent(obj.id, { polys: scaleAbout(obj.polys, b.minX, b.minY, sx, sy) })
  }
  const setH = (nh) => {
    if (b.h <= 0 || nh <= 0) return
    const sy = nh / b.h, sx = lock ? sy : 1
    updateObjectSilent(obj.id, { polys: scaleAbout(obj.polys, b.minX, b.minY, sx, sy) })
  }
  const num = (val, apply) => (
    <input type="number" step="0.5" value={r2(val)} onFocus={pushHistory}
      onChange={(e) => { const v = parseFloat(e.target.value); if (isFinite(v)) apply(v) }} />
  )
  return (
    <div className="sizebox">
      <Row><label>X {num(b.minX, (v) => setPos(v, b.minY))}</label><label>Y {num(b.minY, (v) => setPos(b.minX, v))}</label></Row>
      <Row><label>W {num(b.w, setW)}</label><label>H {num(b.h, setH)}</label></Row>
      <Row><label><input type="checkbox" checked={lock} onChange={(e) => setLock(e.target.checked)} /> lock aspect</label></Row>
    </div>
  )
}
const LH = 18 // px per line (must match .gline height in CSS)
function GcodeView({ lines }) {
  const ref = useRef(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [h, setH] = useState(300)
  useEffect(() => {
    if (!ref.current) return
    const ro = new ResizeObserver(() => setH(ref.current.clientHeight))
    ro.observe(ref.current); setH(ref.current.clientHeight)
    return () => ro.disconnect()
  }, [])
  const total = lines.length
  const start = Math.max(0, Math.floor(scrollTop / LH) - 5)
  const end = Math.min(total, start + Math.ceil(h / LH) + 10)
  const rows = []
  for (let i = start; i < end; i++) {
    rows.push(
      <div key={i} className="gline" style={{ position: 'absolute', top: i * LH, left: 0, right: 0, height: LH }}>
        <span className="gln">{i + 1}</span>{lines[i]}
      </div>
    )
  }
  return (
    <div className="gcodeview" ref={ref} onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}>
      <div style={{ height: total * LH, position: 'relative' }}>{rows}</div>
    </div>
  )
}
function Slider({ label, min, max, step = 1, value, onChange }) {
  return (
    <div className="slider">
      <span className="slabel">{label}</span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
      <span className="sval">{value}</span>
    </div>
  )
}
