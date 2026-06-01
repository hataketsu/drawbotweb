// Web Worker: runs the heavy sketch pipeline off the main thread so the tab never freezes.
import { sketchTrace } from './sketch.js'

self.onmessage = (e) => {
  const { width, height, data, opts } = e.data
  try {
    const img = { width, height, data: new Uint8ClampedArray(data) }
    const polys = sketchTrace(img, opts)
    self.postMessage({ polys })
  } catch (err) {
    self.postMessage({ error: err.message })
  }
}
