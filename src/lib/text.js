import opentype from 'opentype.js'
import { chaikin } from './geom.js'

// Preset fonts — npm @expo-google-fonts packages ship .ttf (opentype.js can't parse woff2),
// served by jsDelivr with CORS. Mix of sans, mono, script/handwriting (nice for pen plotting).
const CDN = 'https://cdn.jsdelivr.net/npm/@expo-google-fonts'
export const FONTS = [
  { name: 'Roboto', url: `${CDN}/roboto/Roboto_400Regular.ttf` },
  { name: 'Open Sans', url: `${CDN}/open-sans/OpenSans_400Regular.ttf` },
  { name: 'Montserrat', url: `${CDN}/montserrat/Montserrat_400Regular.ttf` },
  { name: 'Lato', url: `${CDN}/lato/Lato_400Regular.ttf` },
  { name: 'Source Code Pro', url: `${CDN}/source-code-pro/SourceCodePro_400Regular.ttf` },
  { name: 'Pacifico', url: `${CDN}/pacifico/Pacifico_400Regular.ttf` },
  { name: 'Dancing Script', url: `${CDN}/dancing-script/DancingScript_400Regular.ttf` },
  { name: 'Caveat', url: `${CDN}/caveat/Caveat_400Regular.ttf` },
  { name: 'Satisfy', url: `${CDN}/satisfy/Satisfy_400Regular.ttf` },
  { name: 'Indie Flower', url: `${CDN}/indie-flower/IndieFlower_400Regular.ttf` },
  { name: 'Permanent Marker', url: `${CDN}/permanent-marker/PermanentMarker_400Regular.ttf` },
]

const _cache = new Map() // url -> parsed font

export async function loadFont(url) {
  if (_cache.has(url)) return _cache.get(url)
  const buf = await fetch(url).then((r) => {
    if (!r.ok) throw new Error('font fetch failed ' + r.status)
    return r.arrayBuffer()
  })
  const font = opentype.parse(buf)
  _cache.set(url, font)
  return font
}

export const loadDefaultFont = () => loadFont(FONTS[0].url)

// custom uploaded font (not cached by url)
export function loadFontFromBuffer(arrayBuffer) {
  return opentype.parse(arrayBuffer)
}

// ---- Hershey single-line (1-stroke) fonts — ideal for pen plotters (no double outlines) ----
const HERSHEY_URL = 'https://cdn.jsdelivr.net/gh/techninja/hersheytextjs/hersheytext.min.json'
export const HERSHEY_FONTS = [
  { name: '✍ Viết tay (1 nét)', key: 'scripts' },
  { name: '✍ Cursive (1 nét)', key: 'cursive' },
  { name: 'Sans (1 nét)', key: 'futural' },
]
let _hershey = null
export async function loadHershey() {
  if (_hershey) return _hershey
  _hershey = await fetch(HERSHEY_URL).then((r) => { if (!r.ok) throw new Error('hershey fetch ' + r.status); return r.json() })
  return _hershey
}

function parseHersheyPath(d) {
  const polys = []
  let cur = null
  for (const tok of d.split(' ')) {
    let t = tok, cmd = null
    if (t[0] === 'M') { cmd = 'M'; t = t.slice(1) }
    else if (t[0] === 'L') { cmd = 'L'; t = t.slice(1) }
    const c = t.indexOf(',')
    if (c < 0) continue
    const x = parseFloat(t.slice(0, c)), y = parseFloat(t.slice(c + 1))
    if (isNaN(x) || isNaN(y)) continue
    if (cmd === 'M') { if (cur && cur.length > 1) polys.push(cur); cur = [[x, y]] }
    else { if (!cur) cur = []; cur.push([x, y]) }
  }
  if (cur && cur.length > 1) polys.push(cur)
  return polys
}

// data = hershey json; key = font; returns polylines (canvas space, Y down)
export function hersheyToPolylines(data, key, text, fontSize) {
  const chars = (data[key] || data.scripts).chars
  const scale = fontSize / 21
  let x = 0
  const out = []
  for (const ch of text) {
    if (ch === ' ') { x += 16; continue }
    const code = ch.charCodeAt(0) - 33
    const g = chars[code]
    if (!g) { x += 16; continue }
    for (const p of parseHersheyPath(g.d)) {
      const sc = p.map(([px, py]) => [(px + x) * scale, py * scale])
      out.push(sc.length > 2 ? chaikin(sc, 2) : sc) // smooth the coarse Hershey strokes
    }
    x += Number(g.o) * 2 + 1   // Hershey 'o' is half-width; full advance = 2*o
  }
  return out
}

// text -> list of polylines (canvas space, Y down). fontSize in px units.
// curveStep: max segment length when flattening beziers (smaller = smoother).
export function textToPolylines(font, text, fontSize, curveStep = 1.5) {
  const path = font.getPath(text, 0, 0, fontSize)
  const polys = []
  let cur = null
  let px = 0, py = 0 // current point
  let sx = 0, sy = 0 // subpath start

  const push = (x, y) => cur.push([x, y])

  for (const c of path.commands) {
    if (c.type === 'M') {
      if (cur && cur.length > 1) polys.push(cur)
      cur = []
      px = sx = c.x; py = sy = c.y
      push(px, py)
    } else if (c.type === 'L') {
      px = c.x; py = c.y
      push(px, py)
    } else if (c.type === 'C') {
      flattenCubic(px, py, c.x1, c.y1, c.x2, c.y2, c.x, c.y, curveStep, push)
      px = c.x; py = c.y
    } else if (c.type === 'Q') {
      flattenQuad(px, py, c.x1, c.y1, c.x, c.y, curveStep, push)
      px = c.x; py = c.y
    } else if (c.type === 'Z') {
      if (cur) { push(sx, sy); polys.push(cur) }
      cur = null
    }
  }
  if (cur && cur.length > 1) polys.push(cur)
  return polys
}

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay) }

function flattenCubic(x0, y0, x1, y1, x2, y2, x3, y3, step, push) {
  const approx = dist(x0, y0, x1, y1) + dist(x1, y1, x2, y2) + dist(x2, y2, x3, y3)
  const n = Math.max(2, Math.ceil(approx / step))
  for (let i = 1; i <= n; i++) {
    const t = i / n, u = 1 - t
    const x = u*u*u*x0 + 3*u*u*t*x1 + 3*u*t*t*x2 + t*t*t*x3
    const y = u*u*u*y0 + 3*u*u*t*y1 + 3*u*t*t*y2 + t*t*t*y3
    push(x, y)
  }
}

function flattenQuad(x0, y0, x1, y1, x2, y2, step, push) {
  const approx = dist(x0, y0, x1, y1) + dist(x1, y1, x2, y2)
  const n = Math.max(2, Math.ceil(approx / step))
  for (let i = 1; i <= n; i++) {
    const t = i / n, u = 1 - t
    const x = u*u*x0 + 2*u*t*x1 + t*t*x2
    const y = u*u*y0 + 2*u*t*y1 + t*t*y2
    push(x, y)
  }
}
