import { useRef, useState, useEffect } from 'react'
import { useStore } from './store.js'
import Canvas from './components/Canvas.jsx'
import { generateGcode, downloadText } from './lib/gcode.js'
import { GrblSerial } from './lib/serial.js'
import { FONTS, loadFont, loadFontFromBuffer, textToPolylines } from './lib/text.js'
import { fileToImageData, traceImage } from './lib/trace.js'
import { fitInto, bounds, translate, scaleAbout } from './lib/geom.js'

const TOOLS = [
  ['select', '▷'], ['draw', '✎'], ['line', '╱'],
  ['rect', '▭'], ['ellipse', '◯'], ['polygon', '⬠'],
]
const TOOL_NAMES = { select: 'Select', draw: 'Draw', line: 'Line', rect: 'Rect', ellipse: 'Circle', polygon: 'Polygon' }

export default function App() {
  const s = useStore()
  const {
    bedW, bedH, setBed, objects, selectedId, select, removeObject, duplicateObject,
    updateObject, clear, settings, setSettings, tool, setTool, polySides, setPolySides,
    undo, redo, past, future,
  } = s
  const selected = objects.find((o) => o.id === selectedId) || null

  const [busy, setBusy] = useState('')
  const [log, setLog] = useState([])
  const [progress, setProgress] = useState(null)
  const [connected, setConnected] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const serial = useRef(new GrblSerial())
  const stopFlag = useRef(false)
  const addLog = (m) => setLog((l) => [...l.slice(-200), m])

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
  const addText = async () => {
    try {
      setBusy('loading font…')
      const font = await getFont()
      const polys = textToPolylines(font, text || ' ', 100)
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
    const font = await getFont()
    const b = bounds(selected.polys)
    const polys = textToPolylines(font, newText || ' ', 100)
    const fitted = b ? fitInto(polys, b.w, b.h, b.minX, b.minY, 0) : polys
    updateObject(selected.id, { polys: fitted, name: `text "${newText}"`, props: { ...selected.props, text: newText } })
  }

  // ---------- image trace (live-adjustable) ----------
  const DEFAULT_OPTS = { mode: 'sketch', edges: false, invert: false, adaptive: false, block: 8, adaptiveC: 8, maxDim: 500, blur: 1, threshold: 128, simplify: 1.2, smooth: 2, minLen: 4, prune: 2, join: 2.5, turdSize: 4, colors: 2 }
  const [traceId, setTraceId] = useState(null)
  const [opts, setOpts] = useState(DEFAULT_OPTS)
  const srcFile = useRef(null)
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
    const img = await getImageData(o.maxDim)
    let polys
    if (o.mode === 'outline') polys = await traceImage(img, { turdSize: o.turdSize, colors: o.colors })
    else polys = await traceInWorker(img, o)
    if (!polys.length) return []
    return fitInto(polys, bedW, bedH, 0, 0, 10)
  }

  useEffect(() => () => { if (workerRef.current) workerRef.current.terminate() }, [])

  const onImageFile = async (e) => {
    const f = e.target.files[0]; if (!f) return
    srcFile.current = f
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

  const applyTrace = () => { setTraceId(null); addLog('image applied') }
  const cancelTrace = () => { if (traceId != null) removeObject(traceId); setTraceId(null) }

  // ---------- gcode / serial ----------
  const gcode = () => generateGcode(objects, bedW, bedH, settings)
  const exportGcode = () => { if (!objects.length) return addLog('nothing to export'); downloadText(gcode(), 'drawing.gcode') }
  const connect = async () => {
    try { serial.current.onLine = (l) => addLog('« ' + l); await serial.current.connect(); setConnected(true); addLog('connected') }
    catch (e) { addLog('connect error: ' + e.message) }
  }
  const disconnect = async () => { await serial.current.disconnect(); setConnected(false); addLog('disconnected') }
  const sendNow = async () => {
    if (!connected) return addLog('not connected')
    if (!objects.length) return addLog('nothing to send')
    stopFlag.current = false
    const g = gcode(); const total = g.split('\n').length
    setProgress({ done: 0, total })
    try {
      await serial.current.stream(g, (done) => setProgress({ done, total }), () => stopFlag.current)
      addLog(stopFlag.current ? 'stopped' : 'done')
    } catch (e) { addLog('stream error: ' + e.message) } finally { setProgress(null) }
  }
  const stop = async () => { stopFlag.current = true; try { await serial.current.sendRealtime('\x18') } catch {} addLog('STOP / soft reset') }
  const jog = async (cmd) => {
    if (!connected) return addLog('not connected')
    try { await serial.current.sendLine(cmd); addLog('» ' + cmd) } catch (e) { addLog('err: ' + e.message) }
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
        <div className="menuwrap">
          <button className="tool" onClick={() => setShowSettings((v) => !v)}>⚙ Settings</button>
          {showSettings && (
            <div className="menu" onMouseLeave={() => setShowSettings(false)}>
              <h3>Bed (mm)</h3>
              <Row>
                <label>W <input type="number" value={bedW} onChange={(e) => setBed(+e.target.value, bedH)} /></label>
                <label>H <input type="number" value={bedH} onChange={(e) => setBed(bedW, +e.target.value)} /></label>
              </Row>
              <h3>GCode</h3>
              <Row><label>feed <input type="number" value={settings.feed} onChange={(e) => setSettings({ feed: +e.target.value })} /></label>
                <label>travel <input type="number" value={settings.travelFeed} onChange={(e) => setSettings({ travelFeed: +e.target.value })} /></label></Row>
              <Row><label>pen down <input value={settings.penDownCmd} onChange={(e) => setSettings({ penDownCmd: e.target.value })} /></label></Row>
              <Row><label>pen up <input value={settings.penUpCmd} onChange={(e) => setSettings({ penUpCmd: e.target.value })} /></label></Row>
              <Row><label>delay s <input type="number" step="0.1" value={settings.penDelay} onChange={(e) => setSettings({ penDelay: +e.target.value })} /></label>
                <label><input type="checkbox" checked={settings.flipY} onChange={(e) => setSettings({ flipY: e.target.checked })} /> flip Y</label></Row>
            </div>
          )}
        </div>
        <button className="primary" onClick={exportGcode}>⬇ Export .gcode</button>
      </header>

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
                {FONTS.map((f) => <option key={f.url} value={f.url}>{f.name}</option>)}
              </select>
            </Row>
            <Row>
              <button onClick={addText} disabled={!!busy}>Add text</button>
              <label className="filebtn">Font…<input type="file" accept=".ttf,.otf" onChange={onFontFile} hidden /></label>
            </Row>
          </Section>
          <Section title="Image → sketch">
            <Row><label className="filebtn">Import image…<input type="file" accept="image/*" onChange={onImageFile} hidden /></label></Row>
            {traceId != null && (
              <>
                <Row>
                  <label>mode
                    <select value={opts.mode} onChange={(e) => setOpt({ mode: e.target.value })}>
                      <option value="sketch">Sketch (centerline)</option>
                      <option value="outline">Outline (regions)</option>
                    </select>
                  </label>
                </Row>
                <Slider label="detail" min={200} max={1200} step={50} value={opts.maxDim} onChange={(v) => setOpt({ maxDim: v })} />
                {opts.mode === 'sketch' ? (
                  <>
                    <Row>
                      <label><input type="checkbox" checked={opts.edges} onChange={(e) => setOpt({ edges: e.target.checked, threshold: e.target.checked ? 40 : 128 })} /> edges (photo)</label>
                      <label><input type="checkbox" checked={opts.invert} onChange={(e) => setOpt({ invert: e.target.checked })} /> invert</label>
                    </Row>
                    {!opts.edges && (
                      <Row><label><input type="checkbox" checked={opts.adaptive} onChange={(e) => setOpt({ adaptive: e.target.checked })} /> adaptive threshold</label></Row>
                    )}
                    {!opts.edges && opts.adaptive ? (
                      <>
                        <Slider label="block" min={2} max={40} value={opts.block} onChange={(v) => setOpt({ block: v })} />
                        <Slider label="C" min={-20} max={40} value={opts.adaptiveC} onChange={(v) => setOpt({ adaptiveC: v })} />
                      </>
                    ) : (
                      <Slider label="threshold" min={2} max={250} value={opts.threshold} onChange={(v) => setOpt({ threshold: v })} />
                    )}
                    <Slider label="blur" min={0} max={5} value={opts.blur} onChange={(v) => setOpt({ blur: v })} />
                    <Slider label="simplify" min={0} max={5} step={0.2} value={opts.simplify} onChange={(v) => setOpt({ simplify: v })} />
                    <Slider label="smooth" min={0} max={5} value={opts.smooth} onChange={(v) => setOpt({ smooth: v })} />
                    <Slider label="join" min={0} max={8} step={0.5} value={opts.join} onChange={(v) => setOpt({ join: v })} />
                    <Slider label="prune" min={0} max={6} value={opts.prune} onChange={(v) => setOpt({ prune: v })} />
                    <Slider label="min len" min={0} max={40} value={opts.minLen} onChange={(v) => setOpt({ minLen: v })} />
                  </>
                ) : (
                  <>
                    <Slider label="turd" min={0} max={30} value={opts.turdSize} onChange={(v) => setOpt({ turdSize: v })} />
                    <Slider label="colors" min={2} max={8} value={opts.colors} onChange={(v) => setOpt({ colors: v })} />
                  </>
                )}
                <Row>
                  <button className="primary" onClick={applyTrace}>Apply</button>
                  <button className="danger" onClick={cancelTrace}>Cancel</button>
                </Row>
                <p className="hint">Sketch = single-stroke centerline (fewest pen moves). Higher threshold = fewer edges; more smooth/simplify = cleaner curves.</p>
              </>
            )}
          </Section>
          {tool === 'polygon' && (
            <Section title="Polygon">
              <Row><label>sides <input type="number" min="3" value={polySides} onChange={(e) => setPolySides(+e.target.value)} /></label></Row>
            </Section>
          )}
          <Section title="Tip">
            <p className="hint">Select tool: drag = move, corner handles = resize (Shift uniform), Del = delete. Ctrl+Z / Ctrl+Shift+Z undo/redo.</p>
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

          <Section title="Serial">
            {!connected ? <button onClick={connect}>Connect</button>
              : <>
                <Row><button onClick={disconnect}>Disconnect</button></Row>
                <Row><button className="primary" onClick={sendNow} disabled={!!progress}>Send</button><button onClick={stop} className="danger">STOP</button></Row>
                <Row><button onClick={() => jog('$H')}>Home</button><button onClick={() => jog(settings.penUpCmd)}>Up</button><button onClick={() => jog(settings.penDownCmd)}>Down</button></Row>
                {progress && <p className="hint">sending {progress.done}/{progress.total}</p>}
              </>}
          </Section>

          <Section title="Log" grow>
            <pre className="log">{log.join('\n')}</pre>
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
  const [lock, setLock] = useState(true)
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
function Slider({ label, min, max, step = 1, value, onChange }) {
  return (
    <div className="slider">
      <span className="slabel">{label}</span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
      <span className="sval">{value}</span>
    </div>
  )
}
