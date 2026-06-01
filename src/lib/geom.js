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
