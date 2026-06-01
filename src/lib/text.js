import opentype from 'opentype.js'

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
