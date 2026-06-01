import { simplifyRDP, chaikin, polylineLength } from './geom.js'

// Centerline "sketch" tracer for pen plotters.
// gray -> blur -> Sobel edges -> threshold -> Zhang-Suen thinning (1px skeleton)
// -> trace skeleton into single-stroke polylines -> simplify -> smooth -> drop short.
// Produces few, smooth, single-pass strokes (no double outlines).

function imageToGray(img) {
  const { width: w, height: h, data } = img
  const gray = new Float32Array(w * h)
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]
  }
  return { gray, w, h }
}

// separable-ish 3x3 gaussian, repeated `passes` times
function gaussianBlur(gray, w, h, passes) {
  const tmp = new Float32Array(w * h)
  const idx = (x, y) => y * w + x
  const clampX = (x) => (x < 0 ? 0 : x >= w ? w - 1 : x)
  const clampY = (y) => (y < 0 ? 0 : y >= h ? h - 1 : y)
  for (let k = 0; k < passes; k++) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const wgt = (dx === 0 ? 2 : 1) * (dy === 0 ? 2 : 1)
        s += wgt * gray[idx(clampX(x + dx), clampY(y + dy))]
      }
      tmp[idx(x, y)] = s / 16
    }
    gray.set(tmp)
  }
}

// local mean over a (2r+1) box, via summed-area table (O(n))
function localMean(gray, w, h, r) {
  const W = w + 1
  const ii = new Float64Array(W * (h + 1))
  for (let y = 1; y <= h; y++) {
    let rowSum = 0
    for (let x = 1; x <= w; x++) {
      rowSum += gray[(y - 1) * w + (x - 1)]
      ii[y * W + x] = ii[(y - 1) * W + x] + rowSum
    }
  }
  const mean = new Float32Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const x0 = Math.max(0, x - r), y0 = Math.max(0, y - r)
    const x1 = Math.min(w - 1, x + r), y1 = Math.min(h - 1, y + r)
    const area = (x1 - x0 + 1) * (y1 - y0 + 1)
    const sum = ii[(y1 + 1) * W + (x1 + 1)] - ii[y0 * W + (x1 + 1)] - ii[(y1 + 1) * W + x0] + ii[y0 * W + x0]
    mean[y * w + x] = sum / area
  }
  return mean
}

function sobel(gray, w, h) {
  const mag = new Float32Array(w * h)
  const idx = (x, y) => y * w + x
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const tl = gray[idx(x - 1, y - 1)], t = gray[idx(x, y - 1)], tr = gray[idx(x + 1, y - 1)]
    const l = gray[idx(x - 1, y)], r = gray[idx(x + 1, y)]
    const bl = gray[idx(x - 1, y + 1)], b = gray[idx(x, y + 1)], br = gray[idx(x + 1, y + 1)]
    const gx = (tr + 2 * r + br) - (tl + 2 * l + bl)
    const gy = (bl + 2 * b + br) - (tl + 2 * t + tr)
    mag[idx(x, y)] = Math.hypot(gx, gy)
  }
  return mag
}

// Zhang-Suen thinning, in place on a 0/1 Uint8Array
function zhangSuen(bin, w, h) {
  const idx = (x, y) => y * w + x
  const P = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : bin[idx(x, y)])
  let changed = true, guard = 0
  const toClear = []
  while (changed && guard++ < 100) {
    changed = false
    for (let step = 0; step < 2; step++) {
      toClear.length = 0
      for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
        if (!bin[idx(x, y)]) continue
        const p2 = P(x, y - 1), p3 = P(x + 1, y - 1), p4 = P(x + 1, y), p5 = P(x + 1, y + 1)
        const p6 = P(x, y + 1), p7 = P(x - 1, y + 1), p8 = P(x - 1, y), p9 = P(x - 1, y - 1)
        const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9
        if (B < 2 || B > 6) continue
        const seq = [p2, p3, p4, p5, p6, p7, p8, p9, p2]
        let A = 0
        for (let i = 0; i < 8; i++) if (seq[i] === 0 && seq[i + 1] === 1) A++
        if (A !== 1) continue
        if (step === 0) {
          if (p2 * p4 * p6 !== 0) continue
          if (p4 * p6 * p8 !== 0) continue
        } else {
          if (p2 * p4 * p8 !== 0) continue
          if (p2 * p6 * p8 !== 0) continue
        }
        toClear.push(idx(x, y))
      }
      for (const i of toClear) bin[i] = 0
      if (toClear.length) changed = true
    }
  }
}

// Prune short spurs: erode endpoint pixels `passes` times. Kills 1-2px thinning hairs
// that would otherwise split a clean line into many fragments. Closed loops unaffected.
function pruneSpurs(bin, w, h, passes) {
  const idx = (x, y) => y * w + x
  const N8 = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]]
  const inb = (x, y) => x >= 0 && y >= 0 && x < w && y < h
  for (let k = 0; k < passes; k++) {
    const rm = []
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (!bin[idx(x, y)]) continue
      let c = 0
      for (const [dx, dy] of N8) if (inb(x + dx, y + dy) && bin[idx(x + dx, y + dy)]) c++
      if (c <= 1) rm.push(idx(x, y))
    }
    if (!rm.length) break
    for (const i of rm) bin[i] = 0
  }
}

// trace 1px skeleton -> polylines (image px coords)
function traceSkeleton(fg, w, h) {
  const idx = (x, y) => y * w + x
  const inb = (x, y) => x >= 0 && y >= 0 && x < w && y < h
  const N8 = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]]
  const deg = new Int32Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!fg[idx(x, y)]) continue
    let c = 0
    for (const [dx, dy] of N8) if (inb(x + dx, y + dy) && fg[idx(x + dx, y + dy)]) c++
    deg[idx(x, y)] = c
  }
  const neighbors = (x, y) => {
    const r = []
    for (const [dx, dy] of N8) { const nx = x + dx, ny = y + dy; if (inb(nx, ny) && fg[idx(nx, ny)]) r.push([nx, ny]) }
    return r
  }
  const used = new Set()
  const ek = (a, b) => (a < b ? a * w * h + b : b * w * h + a)
  const visited = new Uint8Array(w * h)
  const polys = []

  const walk = (sx, sy, nx, ny) => {
    const poly = [[sx, sy]]
    let px = sx, py = sy, cx = nx, cy = ny
    used.add(ek(idx(px, py), idx(cx, cy)))
    while (true) {
      poly.push([cx, cy]); visited[idx(cx, cy)] = 1
      if (deg[idx(cx, cy)] !== 2) break
      let moved = false
      for (const [ax, ay] of neighbors(cx, cy)) {
        if (ax === px && ay === py) continue
        const k = ek(idx(cx, cy), idx(ax, ay))
        if (used.has(k)) continue
        used.add(k); px = cx; py = cy; cx = ax; cy = ay; moved = true; break
      }
      if (!moved) break
    }
    return poly
  }

  // from nodes (endpoints / junctions)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = idx(x, y)
    if (!fg[i] || deg[i] === 2) continue
    for (const [ax, ay] of neighbors(x, y)) {
      if (used.has(ek(i, idx(ax, ay)))) continue
      const p = walk(x, y, ax, ay)
      if (p.length >= 2) polys.push(p)
    }
  }
  // remaining pure loops
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = idx(x, y)
    if (!fg[i] || visited[i] || deg[i] !== 2) continue
    const nb = neighbors(x, y)
    if (!nb.length) continue
    const p = walk(x, y, nb[0][0], nb[0][1])
    if (p.length >= 2) polys.push(p)
  }
  return polys
}

// Greedily chain polylines whose endpoints are within `tol` — merges arcs split at
// junctions and bridges small gaps, cutting the number of separate pen strokes.
function joinPolylines(polys, tol) {
  if (polys.length > 2500) return polys // O(n^2) guard: too noisy, skip joining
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
        if (near(tail, sh)) { cur = cur.concat(sg.slice(1)) }
        else if (near(tail, st)) { cur = cur.concat(sg.slice(0, -1).reverse()) }
        else if (near(head, st)) { cur = sg.concat(cur.slice(1)) }
        else if (near(head, sh)) { cur = sg.slice().reverse().concat(cur.slice(1)) }
        else continue
        used[j] = true; extended = true; break
      }
    }
    out.push(cur)
  }
  return out
}

// opts: { blur, threshold, invert, edges, simplify, smooth, minLen, prune, join }
//   edges=false (default): threshold the INK (dark pixels) then thin -> traces the drawn
//     lines themselves as single strokes. Best for line art / logos / sketches.
//   edges=true: Sobel edge magnitude -> threshold -> thin. For photos (outlines of shapes).
//   invert: flip which side is ink (for white-on-black art).
export function sketchTrace(img, opts = {}) {
  const blur = opts.blur ?? 1
  const edges = !!opts.edges
  const threshold = opts.threshold ?? (edges ? 40 : 128)
  const invert = !!opts.invert
  const simplify = opts.simplify ?? 1.2
  const smooth = opts.smooth ?? 2
  const minLen = opts.minLen ?? 4

  const { gray, w, h } = imageToGray(img)
  if (blur > 0) gaussianBlur(gray, w, h, blur)
  const bin = new Uint8Array(w * h)
  if (edges) {
    const mag = sobel(gray, w, h)
    for (let i = 0; i < bin.length; i++) bin[i] = mag[i] >= threshold ? 1 : 0
  } else if (opts.adaptive) {
    // ink = pixel darker than its local neighborhood mean by C (robust to uneven lighting)
    const r = Math.max(1, opts.block ?? 8)
    const C = opts.adaptiveC ?? 8
    const mean = localMean(gray, w, h, r)
    for (let i = 0; i < bin.length; i++) {
      const ink = invert ? gray[i] > mean[i] + C : gray[i] < mean[i] - C
      bin[i] = ink ? 1 : 0
    }
  } else {
    for (let i = 0; i < bin.length; i++) bin[i] = (invert ? gray[i] > threshold : gray[i] < threshold) ? 1 : 0
  }
  zhangSuen(bin, w, h)
  pruneSpurs(bin, w, h, opts.prune ?? 2)
  let polys = traceSkeleton(bin, w, h)
  const join = opts.join ?? 2.5
  if (join > 0) polys = joinPolylines(polys, join)
  polys = polys.map((p) => simplifyRDP(p, simplify)).filter((p) => p.length >= 2)
  if (smooth > 0) polys = polys.map((p) => chaikin(p, smooth))
  polys = polys.filter((p) => polylineLength(p) >= minLen)
  return polys
}
