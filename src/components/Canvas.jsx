import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store.js'
import { buildShape } from '../lib/shapes.js'
import { bounds, translate, scaleAbout } from '../lib/geom.js'

const HANDLE_PX = 8 // half-size of corner handle in screen px

export default function Canvas() {
  const wrapRef = useRef(null)
  const canvasRef = useRef(null)
  const {
    bedW, bedH, objects, selectedId, tool, polySides,
    addObject, select, updateObject,
  } = useStore()
  const [size, setSize] = useState({ w: 800, h: 600 })
  const edit = useRef(null)        // active interaction state
  const spaceHeld = useRef(false)  // hold Space to pan
  const [hover, setHover] = useState(null) // {sx, sy, mx, my} cursor screen px + mm
  const [, force] = useState(0)
  const rerender = () => force((n) => n + 1)

  useEffect(() => {
    const ro = new ResizeObserver((e) => {
      const r = e[0].contentRect
      setSize({ w: Math.floor(r.width), h: Math.floor(r.height) })
    })
    if (wrapRef.current) ro.observe(wrapRef.current)
    return () => ro.disconnect()
  }, [])

  // view transform: world(mm) -> screen(px):  px = mm * scale + offset
  const [view, setView] = useState(null) // {scale, ox, oy}
  const zoomed = useRef(false)
  const fitView = () => {
    const margin = 24
    const sc = Math.min((size.w - margin * 2) / bedW, (size.h - margin * 2) / bedH)
    return { scale: sc, ox: (size.w - bedW * sc) / 2, oy: (size.h - bedH * sc) / 2 }
  }
  useEffect(() => { if (!zoomed.current) setView(fitView()) }, [size, bedW, bedH])

  const v = view || fitView()
  const scale = v.scale, ox = v.ox, oy = v.oy
  const toMM = (cx, cy) => {
    const r = canvasRef.current.getBoundingClientRect()
    return [(cx - r.left - ox) / scale, (cy - r.top - oy) / scale]
  }
  const toPx = (x, y) => [ox + x * scale, oy + y * scale]

  // mouse-wheel zoom toward cursor (native listener so preventDefault works)
  useEffect(() => {
    const cv = canvasRef.current
    const onWheel = (e) => {
      e.preventDefault()
      const r = cv.getBoundingClientRect()
      const cx = e.clientX - r.left, cy = e.clientY - r.top
      setView((prev) => {
        const base = prev || fitView()
        const f = e.deltaY < 0 ? 1.12 : 1 / 1.12
        const ns = Math.min(80, Math.max(0.1, base.scale * f))
        const k = ns / base.scale
        return { scale: ns, ox: cx - (cx - base.ox) * k, oy: cy - (cy - base.oy) * k }
      })
      zoomed.current = true
    }
    // block middle-mouse autoscroll
    const onMd = (e) => { if (e.button === 1) e.preventDefault() }
    cv.addEventListener('wheel', onWheel, { passive: false })
    cv.addEventListener('mousedown', onMd)
    return () => { cv.removeEventListener('wheel', onWheel); cv.removeEventListener('mousedown', onMd) }
  }, [size, bedW, bedH])

  // hold Space to pan
  useEffect(() => {
    const kd = (e) => {
      if (e.code !== 'Space') return
      const tag = document.activeElement?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      e.preventDefault()
      if (!spaceHeld.current) { spaceHeld.current = true; rerender() }
    }
    const ku = (e) => { if (e.code === 'Space') { spaceHeld.current = false; rerender() } }
    window.addEventListener('keydown', kd)
    window.addEventListener('keyup', ku)
    return () => { window.removeEventListener('keydown', kd); window.removeEventListener('keyup', ku) }
  }, [])

  const selected = objects.find((o) => o.id === selectedId) || null

  // polys to render for an object (apply live edit if it's the one being moved/scaled)
  const livePolys = (o) => {
    const e = edit.current
    if (!e || e.id !== o.id) return o.polys
    if (e.kind === 'move') return translate(e.orig, e.dx, e.dy)
    if (e.kind === 'scale') return scaleAbout(e.orig, e.anchor[0], e.anchor[1], e.sx, e.sy)
    return o.polys
  }

  // ---------- render ----------
  useEffect(() => {
    const cv = canvasRef.current
    const dpr = window.devicePixelRatio || 1
    cv.width = size.w * dpr; cv.height = size.h * dpr
    const ctx = cv.getContext('2d')
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, size.w, size.h)

    // bed + grid
    ctx.save(); ctx.translate(ox, oy); ctx.scale(scale, scale)
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, bedW, bedH)
    ctx.lineWidth = 0.5 / scale; ctx.strokeStyle = '#e5e7eb'; ctx.beginPath()
    for (let x = 0; x <= bedW; x += 10) { ctx.moveTo(x, 0); ctx.lineTo(x, bedH) }
    for (let y = 0; y <= bedH; y += 10) { ctx.moveTo(0, y); ctx.lineTo(bedW, y) }
    ctx.stroke()
    ctx.lineWidth = 1 / scale; ctx.strokeStyle = '#9ca3af'; ctx.strokeRect(0, 0, bedW, bedH)

    // objects
    for (const o of objects) {
      if (o.visible === false) continue
      ctx.lineWidth = 1.2 / scale; ctx.lineJoin = 'round'; ctx.lineCap = 'round'
      ctx.strokeStyle = o.id === selectedId ? '#2563eb' : '#111827'
      for (const pts of livePolys(o)) {
        if (!pts || pts.length < 2) continue
        ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1])
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1])
        ctx.stroke()
      }
    }

    // erase rectangle preview (red)
    const er = edit.current
    if (er && er.kind === 'erase') {
      const x0 = Math.min(er.a[0], er.b[0]), y0 = Math.min(er.a[1], er.b[1])
      ctx.fillStyle = 'rgba(220,38,38,.15)'; ctx.strokeStyle = '#dc2626'; ctx.lineWidth = 1 / scale
      ctx.fillRect(x0, y0, Math.abs(er.b[0] - er.a[0]), Math.abs(er.b[1] - er.a[1]))
      ctx.strokeRect(x0, y0, Math.abs(er.b[0] - er.a[0]), Math.abs(er.b[1] - er.a[1]))
    }

    // creation preview
    const e = edit.current
    if (e && (e.kind === 'draw' || e.kind === 'shape')) {
      ctx.strokeStyle = '#2563eb'; ctx.lineWidth = 1.2 / scale
      const preview = e.kind === 'draw' ? [e.pts] : (buildShape(tool, e.a, e.b, { sides: polySides }) || [])
      for (const pts of preview) {
        if (!pts || pts.length < 2) continue
        ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1])
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1])
        ctx.stroke()
      }
    }
    ctx.restore()

    // selection bbox + handles (screen space)
    if (selected) {
      const b = bounds(livePolys(selected))
      if (b) {
        const [px0, py0] = toPx(b.minX, b.minY)
        const [px1, py1] = toPx(b.maxX, b.maxY)
        ctx.strokeStyle = '#2563eb'; ctx.lineWidth = 1; ctx.setLineDash([4, 3])
        ctx.strokeRect(px0, py0, px1 - px0, py1 - py0)
        ctx.setLineDash([])
        ctx.fillStyle = '#fff'; ctx.strokeStyle = '#2563eb'
        for (const [hx, hy] of cornerPx(b)) {
          ctx.beginPath(); ctx.rect(hx - HANDLE_PX, hy - HANDLE_PX, HANDLE_PX * 2, HANDLE_PX * 2)
          ctx.fill(); ctx.stroke()
        }
      }
    }

    drawRulers(ctx)
    drawCrosshair(ctx)
  })

  const RULER = 18 // px band
  const niceStep = (raw) => {
    if (raw <= 0) return 1
    const p = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / p
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p
  }
  const drawRulers = (ctx) => {
    const step = niceStep(60 / scale) // ~60px between labels
    ctx.font = '10px ui-monospace, monospace'
    // bands
    ctx.fillStyle = '#f9fafb'
    ctx.fillRect(0, 0, size.w, RULER)
    ctx.fillRect(0, 0, RULER, size.h)
    ctx.strokeStyle = '#e5e7eb'; ctx.lineWidth = 1
    ctx.beginPath(); ctx.moveTo(0, RULER + 0.5); ctx.lineTo(size.w, RULER + 0.5); ctx.moveTo(RULER + 0.5, 0); ctx.lineTo(RULER + 0.5, size.h); ctx.stroke()
    ctx.fillStyle = '#6b7280'; ctx.strokeStyle = '#cbd5e1'
    // X (top)
    const x0 = Math.ceil(((RULER - ox) / scale) / step) * step
    const xMax = (size.w - ox) / scale
    ctx.beginPath()
    for (let mm = x0; mm <= xMax; mm += step) {
      const px = ox + mm * scale
      ctx.moveTo(px, RULER - 5); ctx.lineTo(px, RULER)
      ctx.fillText(String(Math.round(mm)), px + 2, 10)
    }
    // Y (left)
    const y0 = Math.ceil(((RULER - oy) / scale) / step) * step
    const yMax = (size.h - oy) / scale
    ctx.save(); ctx.translate(0, 0)
    for (let mm = y0; mm <= yMax; mm += step) {
      const py = oy + mm * scale
      ctx.moveTo(RULER - 5, py); ctx.lineTo(RULER, py)
      ctx.save(); ctx.translate(9, py + 2); ctx.rotate(-Math.PI / 2); ctx.fillText(String(Math.round(mm)), 0, 0); ctx.restore()
    }
    ctx.stroke(); ctx.restore()
  }
  const drawCrosshair = (ctx) => {
    if (!hover || edit.current?.kind === 'pan') return
    const { sx, sy, mx, my } = hover
    ctx.strokeStyle = 'rgba(37,99,235,.5)'; ctx.lineWidth = 1; ctx.setLineDash([3, 3])
    ctx.beginPath(); ctx.moveTo(sx, RULER); ctx.lineTo(sx, size.h); ctx.moveTo(RULER, sy); ctx.lineTo(size.w, sy); ctx.stroke()
    ctx.setLineDash([])
    // tick marker on rulers
    ctx.fillStyle = '#2563eb'
    ctx.fillRect(sx - 0.5, 0, 1, RULER); ctx.fillRect(0, sy - 0.5, RULER, 1)
    // readout box near cursor
    const label = `${mx.toFixed(1)}, ${my.toFixed(1)}`
    ctx.font = '11px ui-monospace, monospace'
    const tw = ctx.measureText(label).width + 10
    let bx = sx + 12, by = sy + 12
    if (bx + tw > size.w) bx = sx - 12 - tw
    if (by + 18 > size.h) by = sy - 12 - 18
    ctx.fillStyle = 'rgba(17,24,39,.9)'; ctx.fillRect(bx, by, tw, 18)
    ctx.fillStyle = '#fff'; ctx.fillText(label, bx + 5, by + 13)
  }

  const cornerPx = (b) => [
    toPx(b.minX, b.minY), toPx(b.maxX, b.minY), toPx(b.maxX, b.maxY), toPx(b.minX, b.maxY),
  ]
  const cornerMM = (b) => [
    [b.minX, b.minY], [b.maxX, b.minY], [b.maxX, b.maxY], [b.minX, b.maxY],
  ]

  // ---------- pointer ----------
  const onDown = (e) => {
    e.target.setPointerCapture(e.pointerId)

    if (spaceHeld.current || e.button === 1) { // pan: hold Space or middle mouse
      edit.current = { kind: 'pan', sx: e.clientX, sy: e.clientY, ox, oy }
      rerender(); return
    }
    const mm = toMM(e.clientX, e.clientY)

    if (tool === 'draw') { edit.current = { kind: 'draw', pts: [mm] }; rerender(); return }
    if (tool === 'erase') { edit.current = { kind: 'erase', a: mm, b: mm }; rerender(); return }
    if (tool !== 'select') { edit.current = { kind: 'shape', a: mm, b: mm }; rerender(); return }

    // SELECT: handle hit first
    if (selected) {
      const b = bounds(selected.polys)
      if (b) {
        const corners = cornerPx(b)
        for (let i = 0; i < 4; i++) {
          if (Math.abs(e.clientX - cornerRect(corners[i]).x) < HANDLE_PX + 2 &&
              Math.abs(e.clientY - cornerRect(corners[i]).y) < HANDLE_PX + 2) {
            const anchor = cornerMM(b)[(i + 2) % 4] // opposite corner
            edit.current = { kind: 'scale', id: selected.id, orig: selected.polys, anchor, b, handle: i, sx: 1, sy: 1 }
            rerender(); return
          }
        }
      }
    }
    // object hit (topmost)
    const hit = hitObject(mm)
    if (hit) {
      select(hit.id)
      edit.current = { kind: 'move', id: hit.id, orig: hit.polys, start: mm, dx: 0, dy: 0 }
    } else {
      select(null)
    }
    rerender()
  }

  // canvas rect helper for handle hit (corners are already in client-relative px+canvas offset)
  const cornerRect = ([hx, hy]) => {
    const r = canvasRef.current.getBoundingClientRect()
    return { x: r.left + hx, y: r.top + hy }
  }

  const hitObject = (mm) => {
    const tol = 4 / scale
    for (let i = objects.length - 1; i >= 0; i--) {
      const o = objects[i]
      if (o.visible === false) continue
      const b = bounds(o.polys)
      if (!b) continue
      if (mm[0] >= b.minX - tol && mm[0] <= b.maxX + tol &&
          mm[1] >= b.minY - tol && mm[1] <= b.maxY + tol) return o
    }
    return null
  }

  const onMove = (e) => {
    const r = canvasRef.current.getBoundingClientRect()
    const sx = e.clientX - r.left, sy = e.clientY - r.top
    setHover({ sx, sy, mx: (sx - ox) / scale, my: (sy - oy) / scale })
    const ed = edit.current
    if (!ed) return
    if (ed.kind === 'pan') {
      setView({ scale, ox: ed.ox + (e.clientX - ed.sx), oy: ed.oy + (e.clientY - ed.sy) })
      zoomed.current = true
      return
    }
    const mm = toMM(e.clientX, e.clientY)
    if (ed.kind === 'draw') {
      const last = ed.pts[ed.pts.length - 1]
      if (Math.hypot(mm[0] - last[0], mm[1] - last[1]) > 0.5) { ed.pts.push(mm); rerender() }
    } else if (ed.kind === 'shape' || ed.kind === 'erase') {
      ed.b = mm; rerender()
    } else if (ed.kind === 'move') {
      ed.dx = mm[0] - ed.start[0]; ed.dy = mm[1] - ed.start[1]; rerender()
    } else if (ed.kind === 'scale') {
      const [ax, ay] = ed.anchor
      const oc = cornerMM(ed.b)[ed.handle]
      const denomX = oc[0] - ax, denomY = oc[1] - ay
      ed.sx = denomX !== 0 ? (mm[0] - ax) / denomX : 1
      ed.sy = denomY !== 0 ? (mm[1] - ay) / denomY : 1
      if (Math.abs(ed.sx) < 0.02) ed.sx = 0.02
      if (Math.abs(ed.sy) < 0.02) ed.sy = 0.02
      if (e.shiftKey) { const s = Math.max(Math.abs(ed.sx), Math.abs(ed.sy)); ed.sx = Math.sign(ed.sx) * s; ed.sy = Math.sign(ed.sy) * s }
      rerender()
    }
  }

  const onUp = () => {
    const ed = edit.current
    edit.current = null
    if (!ed) return
    if (ed.kind === 'draw') {
      if (ed.pts.length > 1) addObject({ type: 'stroke', name: 'draw', polys: [ed.pts] })
    } else if (ed.kind === 'shape') {
      const polys = buildShape(tool, ed.a, ed.b, { sides: polySides })
      if (polys && Math.hypot(ed.b[0] - ed.a[0], ed.b[1] - ed.a[1]) > 1) {
        addObject({ type: tool, name: tool, polys, props: tool === 'polygon' ? { sides: polySides } : {} })
      }
    } else if (ed.kind === 'erase') {
      if (Math.hypot(ed.b[0] - ed.a[0], ed.b[1] - ed.a[1]) > 1) {
        useStore.getState().eraseRegion(ed.a[0], ed.a[1], ed.b[0], ed.b[1])
      }
    } else if (ed.kind === 'move') {
      updateObject(ed.id, { polys: translate(ed.orig, ed.dx, ed.dy) })
    } else if (ed.kind === 'scale') {
      updateObject(ed.id, { polys: scaleAbout(ed.orig, ed.anchor[0], ed.anchor[1], ed.sx, ed.sy) })
    }
    rerender()
  }

  // delete key
  useEffect(() => {
    const onKey = (e) => {
      const tag = document.activeElement?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      if (e.key === 'Escape') {
        if (edit.current) { edit.current = null; rerender() }   // cancel current action
        else useStore.getState().setTool('select')               // no action -> select tool
        return
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId != null) {
        useStore.getState().removeObject(selectedId)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selectedId])

  const panning = edit.current?.kind === 'pan'
  const cursor = (spaceHeld.current || panning)
    ? (panning ? 'grabbing' : 'grab')
    : (tool === 'select' ? (selected ? 'move' : 'default') : 'crosshair')
  return (
    <div ref={wrapRef} className="canvas-wrap">
      <canvas
        ref={canvasRef}
        style={{ width: size.w, height: size.h, cursor, touchAction: 'none' }}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerLeave={() => setHover(null)}
      />
    </div>
  )
}
