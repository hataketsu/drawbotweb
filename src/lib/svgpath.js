// Sample an SVG path "d" string into polylines using the browser's native SVG geometry engine.
// Splits into subpaths at M/m so disconnected contours don't get joined by a stray line.

const NS = 'http://www.w3.org/2000/svg'

export function svgPathToPolylines(d, step = 1.2) {
  const subs = splitSubpaths(d)
  const polys = []
  for (const sub of subs) {
    const el = document.createElementNS(NS, 'path')
    el.setAttribute('d', sub)
    let total = 0
    try { total = el.getTotalLength() } catch { continue }
    if (!total || total < 0.001) continue
    const n = Math.max(2, Math.ceil(total / step))
    const poly = []
    for (let i = 0; i <= n; i++) {
      const pt = el.getPointAtLength((i / n) * total)
      poly.push([pt.x, pt.y])
    }
    if (poly.length >= 2) polys.push(poly)
  }
  return polys
}

function splitSubpaths(d) {
  // split before each M or m, keep the command
  return d
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?=[Mm])/)
    .map((s) => s.trim())
    .filter(Boolean)
}

// Parse a full SVG document string, return all path polylines (potrace output).
export function svgStringToPolylines(svg, step = 1.2) {
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml')
  const paths = doc.querySelectorAll('path')
  const out = []
  paths.forEach((p) => {
    const d = p.getAttribute('d')
    if (d) out.push(...svgPathToPolylines(d, step))
  })
  return out
}
