// Polyline geometry helpers. A polyline = [[x,y], ...]; a set = array of polylines.

export function bounds(polys) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const poly of polys) for (const [x, y] of poly) {
    if (x < minX) minX = x; if (y < minY) minY = y
    if (x > maxX) maxX = x; if (y > maxY) maxY = y
  }
  if (!isFinite(minX)) return null
  return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY }
}

export function transform(polys, sx, sy, tx, ty) {
  return polys.map((poly) => poly.map(([x, y]) => [x * sx + tx, y * sy + ty]))
}

export function translate(polys, dx, dy) {
  return polys.map((poly) => poly.map(([x, y]) => [x + dx, y + dy]))
}

// scale polys about anchor point (ax,ay) by factors (sx,sy)
export function scaleAbout(polys, ax, ay, sx, sy) {
  return polys.map((poly) => poly.map(([x, y]) => [ax + (x - ax) * sx, ay + (y - ay) * sy]))
}

export function polylineLength(poly) {
  let d = 0
  for (let i = 1; i < poly.length; i++) d += Math.hypot(poly[i][0] - poly[i - 1][0], poly[i][1] - poly[i - 1][1])
  return d
}

// Ramer–Douglas–Peucker: drop points that stray < eps from the line — fewer points.
export function simplifyRDP(poly, eps) {
  if (poly.length < 3 || eps <= 0) return poly
  const keep = new Uint8Array(poly.length)
  keep[0] = keep[poly.length - 1] = 1
  const stack = [[0, poly.length - 1]]
  while (stack.length) {
    const [a, b] = stack.pop()
    let maxD = -1, idx = -1
    const [ax, ay] = poly[a], [bx, by] = poly[b]
    const dx = bx - ax, dy = by - ay
    const len2 = dx * dx + dy * dy || 1
    for (let i = a + 1; i < b; i++) {
      const [px, py] = poly[i]
      const t = ((px - ax) * dx + (py - ay) * dy) / len2
      const cx = ax + t * dx, cy = ay + t * dy
      const d = Math.hypot(px - cx, py - cy)
      if (d > maxD) { maxD = d; idx = i }
    }
    if (maxD > eps && idx > 0) { keep[idx] = 1; stack.push([a, idx], [idx, b]) }
  }
  const out = []
  for (let i = 0; i < poly.length; i++) if (keep[i]) out.push(poly[i])
  return out
}

// Greedily chain polylines whose endpoints are within `tol` — merges split arcs / gaps,
// cutting the number of separate pen strokes.
export function joinPolylines(polys, tol) {
  if (tol <= 0 || polys.length > 2500) return polys // O(n^2) guard
  const segs = polys.map((p) => p.slice())
  const used = new Array(segs.length).fill(false)
  const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= tol
  const out = []
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue
    used[i] = true
    let cur = segs[i]
    let extended = true
    while (extended) {
      extended = false
      const head = cur[0], tail = cur[cur.length - 1]
      for (let j = 0; j < segs.length; j++) {
        if (used[j]) continue
        const sg = segs[j], sh = sg[0], st = sg[sg.length - 1]
        if (near(tail, sh)) cur = cur.concat(sg.slice(1))
        else if (near(tail, st)) cur = cur.concat(sg.slice(0, -1).reverse())
        else if (near(head, st)) cur = sg.concat(cur.slice(1))
        else if (near(head, sh)) cur = sg.slice().reverse().concat(cur.slice(1))
        else continue
        used[j] = true; extended = true; break
      }
    }
    out.push(cur)
  }
  return out
}

// Drop near-duplicate / overlapping polylines (the two parallel edges of a stroke).
// Keeps the longest of an overlapping set; a polyline is dropped if >70% of its points
// lie within `tol` of an already-kept polyline. Uses a grid hash for speed.
export function dedupePolylines(polys, tol) {
  if (tol <= 0 || polys.length < 2) return polys
  const cell = tol
  const grid = new Map()
  const key = (x, y) => Math.floor(x / cell) + ',' + Math.floor(y / cell)
  const add = (x, y) => { const k = key(x, y); let a = grid.get(k); if (!a) { a = []; grid.set(k, a) } a.push([x, y]) }
  const near = (x, y) => {
    const cx = Math.floor(x / cell), cy = Math.floor(y / cell)
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const a = grid.get((cx + dx) + ',' + (cy + dy))
      if (a) for (const [px, py] of a) if (Math.hypot(x - px, y - py) <= tol) return true
    }
    return false
  }
  const order = [...polys].sort((a, b) => b.length - a.length) // keep longest first
  const kept = []
  for (const poly of order) {
    let inside = 0
    for (const [x, y] of poly) if (near(x, y)) inside++
    if (poly.length && inside / poly.length > 0.7) continue // overlaps a kept stroke
    kept.push(poly)
    for (const [x, y] of poly) add(x, y)
  }
  return kept
}

// Apply pen-friendly cleanup to a set of polylines: join → simplify → smooth → re-simplify → dedupe → drop short.
export function cleanupPolylines(polys, { join = 0, simplify = 0, smooth = 0, minLen = 0, dedupe = 0 } = {}) {
  let out = polys
  if (join > 0) out = joinPolylines(out, join)
  if (simplify > 0) out = out.map((p) => simplifyRDP(p, simplify)).filter((p) => p.length >= 2)
  if (smooth > 0) {
    out = out.map((p) => chaikin(p, smooth))
    out = out.map((p) => simplifyRDP(p, Math.max(simplify, 0.3)))
  }
  if (dedupe > 0) out = dedupePolylines(out, dedupe)
  if (minLen > 0) out = out.filter((p) => polylineLength(p) >= minLen)
  return out
}

// Chaikin corner-cutting: smooth a polyline. Closed loops handled.
export function chaikin(poly, iters = 1) {
  if (poly.length < 3) return poly
  let pts = poly
  const closed = Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 1e-6
  for (let k = 0; k < iters; k++) {
    const out = []
    if (!closed) out.push(pts[0])
    const n = pts.length
    const last = closed ? n - 1 : n - 1
    for (let i = 0; i < last; i++) {
      const [x0, y0] = pts[i], [x1, y1] = pts[i + 1]
      out.push([x0 * 0.75 + x1 * 0.25, y0 * 0.75 + y1 * 0.25])
      out.push([x0 * 0.25 + x1 * 0.75, y0 * 0.25 + y1 * 0.75])
    }
    if (!closed) out.push(pts[n - 1])
    else out.push(out[0])
    pts = out
  }
  return pts
}

// Scale a set to fit inside (boxW x boxH) keeping aspect, then place top-left at (ox,oy).
export function fitInto(polys, boxW, boxH, ox = 0, oy = 0, pad = 0) {
  const b = bounds(polys)
  if (!b || b.w === 0 || b.h === 0) return polys
  const availW = boxW - pad * 2, availH = boxH - pad * 2
  const s = Math.min(availW / b.w, availH / b.h)
  const tx = ox + pad - b.minX * s + (availW - b.w * s) / 2
  const ty = oy + pad - b.minY * s + (availH - b.h * s) / 2
  return transform(polys, s, s, tx, ty)
}
