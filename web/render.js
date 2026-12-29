// Bloodblocks: render.js is the entry for the vendored Blood v0.0.26 Canvas 2D renderer
// (pkg/ui/web/js/render.js). The code is split mechanically, in order, across render_base.js (frame
// decoding, clip and quad scanning), render_frame.js (quad painting, drawQuads2d), render_paint.js
// (strokes, band layering, the renderer() factory) and render_web.js (text labels, readRuns, the
// WebGPU entry). Local patches are marked "Bloodblocks patch".
export { load, decodeHalf, partitionQuads, hasOverlayQuads, isSuppressedQuad } from './render_base.js'
export { drawQuads2d } from './render_frame.js'
export { renderer } from './render_paint.js'
export { labels, readRuns } from './render_web.js'
