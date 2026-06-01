import ImageTracer from 'imagetracerjs'
import { svgStringToPolylines } from './svgpath.js'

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
// opts.turdSize maps to ImageTracer `pathomit` (drop small paths).
// opts.colors: number of quantized colors (2 = black/white outline, default).
export async function traceImage(imageData, opts = {}, step = 1.2) {
  const options = {
    numberofcolors: opts.colors ?? 2,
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
  return svgStringToPolylines(svg, step)
}
