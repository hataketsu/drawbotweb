import ImageTracer from 'imagetracerjs'
import { svgStringToPolylines } from './svgpath.js'
import { cleanupPolylines } from './geom.js'
import { imageToGray, localMean } from './sketch.js'

// Binarize an ImageData in place to pure black/white using a global or adaptive threshold.
function binarize(imageData, { adaptive, threshold = 128, block = 8, adaptiveC = 8, invert = false }) {
  const { width: w, height: h, data } = imageData
  const { gray } = imageToGray(imageData)
  const mean = adaptive ? localMean(gray, w, h, Math.max(1, block)) : null
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    const t = adaptive ? mean[i] - adaptiveC : threshold
    let ink = gray[i] < t
    if (invert) ink = !ink
    const v = ink ? 0 : 255
    data[p] = data[p + 1] = data[p + 2] = v
    data[p + 3] = 255
  }
}

// Pure-JS raster -> vector tracer (no wasm stack limit, handles any size).
// We removed esm-potrace-wasm: its build has a ~64KB wasm stack, so ccall copying the
// image RGBA onto the stack threw "offset is out of bounds" for anything above ~128px.

// Load an image File -> ImageData, downscaled for tracing speed.
export async function fileToImageData(file, maxDim = 800) {
  const bmp = await createImageBitmap(file)
  let { width, height } = bmp
  const scale = Math.min(1, maxDim / Math.max(width, height))
  width = Math.max(1, Math.round(width * scale))
  height = Math.max(1, Math.round(height * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width; canvas.height = height
  const ctx = canvas.getContext('2d')
  ctx.drawImage(bmp, 0, 0, width, height)
  return ctx.getImageData(0, 0, width, height)
}

// Trace image -> polylines (image pixel space).
// opts.turdSize -> ImageTracer `pathomit` (drop small paths).
// opts.colors   -> quantized colors (2 = black/white outline). Forced to 2 when adaptive.
// opts.adaptive -> pre-binarize with local-mean threshold before tracing (uneven lighting).
// opts.{simplify,smooth,join,minLen} -> pen-friendly cleanup of the resulting polylines.
export async function traceImage(imageData, opts = {}, step = 1.2) {
  if (opts.adaptive) {
    binarize(imageData, { adaptive: true, block: opts.block, adaptiveC: opts.adaptiveC, invert: opts.invert })
  }
  const options = {
    numberofcolors: opts.adaptive ? 2 : (opts.colors ?? 2),
    pathomit: opts.turdSize ?? 8,
    ltres: 1,           // line threshold
    qtres: 1,           // quadratic spline threshold
    rightangleenhance: false,
    strokewidth: 1,
    linefilter: true,
    scale: 1,
    roundcoords: 2,
    blurradius: 0,
    desc: false,
  }
  const svg = ImageTracer.imagedataToSVG(imageData, options)
  let polys = svgStringToPolylines(svg, step)
  return cleanupPolylines(polys, {
    join: opts.join ?? 0,
    simplify: opts.simplify ?? 0,
    smooth: opts.smooth ?? 0,
    minLen: opts.minLen ?? 0,
    dedupe: opts.dedupe ?? 0,
  })
}
