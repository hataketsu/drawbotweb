// Build shape polylines from two drag points a=[x,y], b=[x,y] (bed mm space).
// Each returns an array of polylines (so it plugs straight into an object's `polys`).

export function makeLine(a, b) {
  return [[a, b]]
}

export function makeRect(a, b) {
  const x0 = Math.min(a[0], b[0]), y0 = Math.min(a[1], b[1])
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1])
  return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]
}

// ellipse inscribed in the drag bbox
export function makeEllipse(a, b, segments = 72) {
  const cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2
  const rx = Math.abs(b[0] - a[0]) / 2, ry = Math.abs(b[1] - a[1]) / 2
  const poly = []
  for (let i = 0; i <= segments; i++) {
    const t = (i / segments) * Math.PI * 2
    poly.push([cx + rx * Math.cos(t), cy + ry * Math.sin(t)])
  }
  return [poly]
}

// regular n-gon inscribed in the drag bbox circle, top vertex up
export function makePolygon(a, b, sides = 5) {
  const cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2
  const rx = Math.abs(b[0] - a[0]) / 2, ry = Math.abs(b[1] - a[1]) / 2
  const poly = []
  for (let i = 0; i <= sides; i++) {
    const t = -Math.PI / 2 + (i / sides) * Math.PI * 2
    poly.push([cx + rx * Math.cos(t), cy + ry * Math.sin(t)])
  }
  return [poly]
}

export function buildShape(tool, a, b, opts = {}) {
  switch (tool) {
    case 'line': return makeLine(a, b)
    case 'rect': return makeRect(a, b)
    case 'ellipse': return makeEllipse(a, b)
    case 'polygon': return makePolygon(a, b, opts.sides)
    default: return null
  }
}
