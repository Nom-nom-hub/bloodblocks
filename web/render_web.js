import {
  STRIDE, QUAD, QUAD_KIND, STROKE, STROKE_KIND, CAP_ROUND, CAP_DASH, RUN, CLIP, BINDING, FACE, ROLE,
  CTRL_OVERLAY, QUAD_OVERLAY, QUAD_CLIP_INDEX, QUAD_FIELD_MARK, QUAD_OVERLAY_BAND_SHIFT, QUAD_OVERLAY_BAND_MASK, RUN_BANDED, RUN_CLIP_INDEX, RUN_OVERLAY, NO_CLIP,
} from './abi.js'

import { FACES, FOCUS_BORDER, FOCUS_OUTSET, FOCUS_RING_ALLOWED_FLAGS, GEOM_EPS, HALF_PI, QUAD_SQUIRCLE, TAU, approxEq, bandCount, bucketRunsByBand, buildBandOffsets, clip, createQuadPainter, crossesLayer, decodeHalf, decodePremulColor, decoder, emptyClip, endExceeds, finiteNonNeg, flagBand, hasOverlayQuads, hasRunBand, hasRunBox, instClipOk, isHalf4Zero, isHalfZero, isSuppressedQuad, linToSrgbByte, load, needsInterleave, parseBandFilter, partitionQuads, readClipSlot, readQuadFlags, readStrokeCaps, reset2dPaintState, runBand, sanitizeRadii, scanBanded, scanQuads, scanRuns, scanStrokes, strokeClipOk, sumError, suppressionTargets, validCount } from './render_base.js'
import { bezierArcLen, bezierEndTangent, bezierSpeedInt, bezierTForS, buildLayerOffsets, createStrokePainter, drawQuads2d, fillDisc, fillRoundCap, fillSector, scatterByBand, subdivideQuadBezier, trimBezier2d } from './render_frame.js'
import { buildQuadBuckets, buildStrokeBuckets, renderer, scatterQuadsByBand, scatterStrokesByBand } from './render_paint.js'

export function paintRun(ink, r, scale) {
  if (!hasRunBox(r)) return
  const { text, face, size, scaleY = 1, align, ink: fill, x, y, w, h, bounds, radii } = r
  ink.save()
  try {
    reset2dPaintState(ink)
    const clipState = clip(ink, bounds, radii)
    if (clipState === 'empty') return
    // Intersect with the shifted screen-space run box (before scaleY) instead of passing `w`
    // as fillText's maxWidth, which horizontally squeezes overflowing text.
    if (
      clipState === 'none' ||
      bounds[0] < x || bounds[1] < y ||
      endExceeds(bounds[0], bounds[2], x, w) || endExceeds(bounds[1], bounds[3], y, h)
    ) {
      ink.beginPath()
      ink.rect(x, y, w, h)
      ink.clip()
    }
    ink.font = (FACES[face] ?? FACES[0]).replace('{s}', String(size))
    ink.textAlign = ['left', 'center', 'right'][align] ?? 'left'
    ink.fillStyle = fill
    const tx = x + (align & 3) * w / 2
    const cy = Math.round((y + h / 2) * scale) / scale
    if (scaleY !== 1) {
      ink.translate(0, cy)
      ink.scale(1, scaleY)
      ink.fillText(text, tx, 0)
    } else {
      ink.fillText(text, tx, cy)
    }
  } finally {
    ink.restore()
  }
}

export function paintRunBand(ink, list, scale) {
  if (!list || !list.length) return
  ink.setTransform(scale, 0, 0, scale, 0, 0)
  ink.textBaseline = 'middle'
  for (const r of list) paintRun(ink, r, scale)
}

// Paints decoded text runs. `layer` selects `'all'` (base then overlay), `'base'`, or `'overlay'`.
// `band` defaults to `-1`: `null`/`undefined` or any finite negative integer draws all bands in
// stable ascending 8-bit band order per layer pass; integer `0..255` filters to that exact band;
// all other values (including `NaN`, `±Infinity`, non-integers, and values `> 255`) match none
// (still honoring `clear`).
export function labels(ink, runs, width, height, scale, layer = 'all', clear = true, band = -1) {
  ink.setTransform(scale, 0, 0, scale, 0, 0)
  if (clear) ink.clearRect(0, 0, width, height)
  const wantBand = parseBandFilter(band)
  if (wantBand === -2 || !runs || !runs.length) return
  ink.textBaseline = 'middle'
  const passes = layer === 'base' ? [false] : layer === 'overlay' ? [true] : [false, true]
  const paint = r => paintRun(ink, r, scale)
  for (const wantOverlay of passes) {
    if (wantBand >= 0) {
      for (const r of runs) {
        if (!!r.overlay !== wantOverlay || runBand(r) !== wantBand) continue
        paint(r)
      }
      continue
    }
    const info = scanRuns(runs, wantOverlay)
    if (!info.count) continue
    if (info.ordered) {
      for (const r of runs) {
        if (!!r.overlay !== wantOverlay) continue
        paint(r)
      }
    } else {
      const buckets = bucketRunsByBand(runs, wantOverlay, info)
      for (let b = info.minBand; b <= info.maxBand; b++) {
        const list = buckets[b]
        if (!list) continue
        for (const r of list) paint(r)
      }
    }
  }
}

export function readRuns(buffer, r, nr, text, nt, clips = null, clipCount = 0) {
  if (!nr || !r) return []
  const validClips = validCount(clips, clipCount, STRIDE.clip)
  const data = new DataView(buffer)
  const runs = []
  for (let i = 0; i < nr; i++) {
    const p = r + i * STRIDE.run
    const [x, y, w, h] = new Float32Array(buffer, p + RUN.rect, 4)
    const start = data.getUint32(p + RUN.byteOff, true), length = data.getUint32(p + RUN.byteLen, true)
    if (start + length > nt) throw Error('Invalid text range')
    const sizeMilli = data.getUint16(p + RUN.sizeMilli, true)
    if (sizeMilli === 0) continue
    const [red, green, blue, alpha] = new Uint8Array(buffer, p + RUN.rgba, 4)
    const rawAlign = data.getUint8(p + RUN.align)
    const banded = (rawAlign & (RUN_BANDED | RUN_CLIP_INDEX)) === (RUN_BANDED | RUN_CLIP_INDEX)
    let bounds, radii = null
    if (rawAlign & RUN_CLIP_INDEX) {
      const slot = data.getUint32(p + RUN.clip, true)
      if (banded && slot === NO_CLIP) {
        bounds = new Float32Array(4)
      } else {
        const c = readClipSlot(clips, validClips, slot)
        bounds = c.rect
        radii = c.radii
      }
    } else {
      bounds = new Float32Array(buffer, p + RUN.clip, 4).slice()
    }
    const band = banded ? (data.getUint32(p + RUN.clip + 4, true) & 0xff) : 0
    // Matches `ui_run_scale` / `ui_run_scale_y` in pkg/ui/ui_clips.h: lane 2 is X/uniform scale
    // (0 is 1:1), lane 3 is total Y scale (0 inherits lane 2).
    const rawScale = banded ? data.getFloat32(p + RUN.clip + 8, true) : 1
    const runScale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1
    const rawScaleY = banded ? data.getFloat32(p + RUN.clip + 12, true) : 0
    const runScaleY = Number.isFinite(rawScaleY) && rawScaleY > 0 ? rawScaleY : runScale
    const face = data.getUint8(p + RUN.face)
    runs.push({
      x: x + data.getFloat32(p + RUN.shift, true), y: y + data.getFloat32(p + RUN.shift + 4, true), w, h,
      bounds, radii, band,
      size: (sizeMilli / 64) * runScale,
      scaleY: runScaleY / runScale,
      face,
      weight: face === 1 ? 500 : face === 2 ? 600 : face === 3 ? 700 : face === 5 ? 300 : 400,
      align: rawAlign & 3,
      overlay: (rawAlign & RUN_OVERLAY) !== 0,
      ink: `rgba(${red},${green},${blue},${alpha / 255})`,
      text: decoder.decode(new Uint8Array(buffer, text + start, length)),
    })
  }
  return runs
}

// Identical shader, uniforms, instance stride and blend to pkg/ui/linux/wgpu_linux.c.
// Storage and clip buffers double on demand and upload directly from Wasm linear memory
// when quads and strokes are base-before-overlay in ascending draw bands and every indexed
// clip fits in the frame's clips (staging interleaved or band-decreasing frames in stable
// (overlay, band) order and dropping out-of-range indexed clips like inst_clip_ok/clip_ok).
export async function shapePass(device, code, format) {
  const module = device.createShaderModule({ code })
  const over = { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }
  const pipeline = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module, entryPoint: 'quad_vs' },
    fragment: { module, entryPoint: 'quad_fs', targets: [{ format, blend: { color: over, alpha: over } }] },
  })
  const strokePipeline = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module, entryPoint: 'stroke_vs' },
    fragment: { module, entryPoint: 'stroke_fs', targets: [{ format, blend: { color: over, alpha: over } }] },
  })
  const allocate = (size, usage) => device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST })
  const uniforms = allocate(STRIDE.uniforms, GPUBufferUsage.UNIFORM)
  const uniformBuf = new ArrayBuffer(STRIDE.uniforms)
  const uniformF32 = new Float32Array(uniformBuf)
  const uniformU32 = new Uint32Array(uniformBuf)
  let quadCap = 128, clipCap = 16, frameIx = 0
  let storage = allocate(quadCap * STRIDE.quad, GPUBufferUsage.STORAGE)
  let clips = allocate(clipCap * STRIDE.clip, GPUBufferUsage.STORAGE)
  const targetPx = allocate(STRIDE.targetPx, GPUBufferUsage.UNIFORM)
  const targetPxBuf = new ArrayBuffer(STRIDE.targetPx)
  const targetPxF32 = new Float32Array(targetPxBuf)
  let staging = new Uint8Array(0)
  const bind = () => device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: BINDING.uniforms, resource: { buffer: uniforms } },
      { binding: BINDING.quads, resource: { buffer: storage } },
      { binding: BINDING.clips, resource: { buffer: clips } },
      { binding: BINDING.targetPx, resource: { buffer: targetPx } },
    ],
  })
  let group = bind()
  let strokeCap = 0, strokeStorage = null, strokeStaging = new Uint8Array(0), strokeGroup = null
  const bindStrokes = () => device.createBindGroup({
    layout: strokePipeline.getBindGroupLayout(0),
    entries: [
      { binding: BINDING.uniforms, resource: { buffer: uniforms } },
      { binding: BINDING.clips, resource: { buffer: clips } },
      { binding: BINDING.strokes, resource: { buffer: strokeStorage } },
      { binding: BINDING.targetPx, resource: { buffer: targetPx } },
    ],
  })

  const prepare = (frame, width, height, scale, pxW, pxH) => {
    const quadCount = validCount(frame.quads, frame.count, STRIDE.quad)
    const strokeCount = validCount(frame.strokes, frame.strokeCount, STRIDE.stroke)
    const fbClipCount = validCount(frame.clips, frame.clipCount, STRIDE.clip)
    const [field, pointerFocus] = suppressionTargets(frame)
    const part = scanQuads(frame.quads, quadCount, fbClipCount, field, pointerFocus)
    const strokePart = scanStrokes(frame.strokes, strokeCount, fbClipCount)
    const validQuads = part.baseCount + part.overlayCount
    const validStrokes = strokePart.baseCount + strokePart.overlayCount

    let rebind = false
    if (validQuads > quadCap) {
      while (quadCap < validQuads) quadCap *= 2
      storage.destroy()
      storage = allocate(quadCap * STRIDE.quad, GPUBufferUsage.STORAGE)
      rebind = true
    }
    let clipsGrew = false
    if (fbClipCount > clipCap) {
      while (clipCap < fbClipCount) clipCap *= 2
      clips.destroy()
      clips = allocate(clipCap * STRIDE.clip, GPUBufferUsage.STORAGE)
      rebind = true
      clipsGrew = true
    }
    if (rebind) group = bind()

    let rebindStrokes = false
    if (validStrokes > strokeCap) {
      strokeCap = Math.max(64, strokeCap)
      while (strokeCap < validStrokes) strokeCap *= 2
      strokeStorage?.destroy?.()
      strokeStorage = allocate(strokeCap * STRIDE.stroke, GPUBufferUsage.STORAGE)
      rebindStrokes = true
    }
    if (strokeStorage && (rebindStrokes || clipsGrew)) strokeGroup = bindStrokes()

    uniformF32[0] = width
    uniformF32[1] = height
    uniformF32[2] = scale
    uniformU32[3] = frameIx++ >>> 0
    device.queue.writeBuffer(uniforms, 0, uniformBuf)
    targetPxF32[0] = pxW
    targetPxF32[1] = pxH
    device.queue.writeBuffer(targetPx, 0, targetPxBuf)

    const { baseFirst, ovFirst } = buildLayerOffsets(part)
    const { baseFirst: strokeBaseFirst, ovFirst: strokeOvFirst } = buildLayerOffsets(strokePart)

    if (validQuads > 0) {
      if (part.direct) {
        device.queue.writeBuffer(storage, 0, frame.quads.buffer, frame.quads.byteOffset, validQuads * STRIDE.quad)
      } else {
        const totalBytes = validQuads * STRIDE.quad
        if (staging.byteLength < totalBytes) {
          let cap = Math.max(128 * STRIDE.quad, staging.byteLength)
          while (cap < totalBytes) cap *= 2
          staging = new Uint8Array(cap)
        }
        const data = new DataView(frame.quads.buffer, frame.quads.byteOffset, quadCount * STRIDE.quad)
        const srcBytes = new Uint8Array(frame.quads.buffer, frame.quads.byteOffset, quadCount * STRIDE.quad)
        scatterQuadsByBand(data, quadCount, fbClipCount, field, pointerFocus, part, baseFirst, ovFirst, (slot, srcOff) => {
          staging.set(srcBytes.subarray(srcOff, srcOff + STRIDE.quad), slot * STRIDE.quad)
        })
        device.queue.writeBuffer(storage, 0, staging.buffer, 0, totalBytes)
      }
    }
    if (validStrokes > 0) {
      if (strokePart.direct) {
        device.queue.writeBuffer(strokeStorage, 0, frame.strokes.buffer, frame.strokes.byteOffset, validStrokes * STRIDE.stroke)
      } else {
        const totalBytes = validStrokes * STRIDE.stroke
        if (strokeStaging.byteLength < totalBytes) {
          let cap = Math.max(64 * STRIDE.stroke, strokeStaging.byteLength)
          while (cap < totalBytes) cap *= 2
          strokeStaging = new Uint8Array(cap)
        }
        const data = new DataView(frame.strokes.buffer, frame.strokes.byteOffset, strokeCount * STRIDE.stroke)
        const srcBytes = new Uint8Array(frame.strokes.buffer, frame.strokes.byteOffset, strokeCount * STRIDE.stroke)
        scatterStrokesByBand(data, strokeCount, fbClipCount, strokePart, strokeBaseFirst, strokeOvFirst, (slot, srcOff) => {
          strokeStaging.set(srcBytes.subarray(srcOff, srcOff + STRIDE.stroke), slot * STRIDE.stroke)
        })
        device.queue.writeBuffer(strokeStorage, 0, strokeStaging.buffer, 0, totalBytes)
      }
    }
    if (fbClipCount > 0) {
      device.queue.writeBuffer(clips, 0, frame.clips.buffer, frame.clips.byteOffset, fbClipCount * STRIDE.clip)
    }
    return { part, baseFirst, ovFirst, strokePart, strokeBaseFirst, strokeOvFirst }
  }

  const encodeLayers = (command, view, layers) => {
    const pass = command.beginRenderPass({ colorAttachments: [{
      view, loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store',
    }] })
    let activeKind = null
    let pending = null
    const flush = () => {
      if (!pending) return
      if (activeKind !== pending.kind) {
        pass.setPipeline(pending.kind === 'quad' ? pipeline : strokePipeline)
        pass.setBindGroup(0, pending.kind === 'quad' ? group : strokeGroup)
        activeKind = pending.kind
      }
      pass.draw(6, pending.count, 0, pending.first)
      pending = null
    }
    const queue = (kind, first, count) => {
      if (pending && pending.kind === kind && pending.first + pending.count === first) {
        pending.count += count
        return
      }
      flush()
      pending = { kind, first, count }
    }
    for (const layer of layers) {
      if (!layer.qTotal && !layer.sTotal) continue
      const max = Math.max(layer.qMax, layer.sMax)
      const lo = layer.loBand ?? 0
      const hi = Math.min(layer.hiBand ?? max, max)
      if (lo > hi) continue
      for (let b = lo; b <= hi; b++) {
        const qn = bandCount(layer.qCounts, layer.qTotal, b)
        if (qn > 0) queue('quad', layer.qFirst ? layer.qFirst[b] : layer.qBase, qn)
        const sn = bandCount(layer.sCounts, layer.sTotal, b)
        if (sn > 0) queue('stroke', layer.sFirst ? layer.sFirst[b] : layer.sBase, sn)
      }
    }
    flush()
    pass.end()
  }

  const submitLayers = (view, layers) => {
    const command = device.createCommandEncoder()
    encodeLayers(command, view, layers)
    device.queue.submit([command.finish()])
  }

  const destroy = () => {
    try { uniforms.destroy?.() } catch {}
    try { storage.destroy?.() } catch {}
    try { clips.destroy?.() } catch {}
    try { targetPx.destroy?.() } catch {}
    try { strokeStorage?.destroy?.() } catch {}
  }
  return { prepare, encodeLayers, submitLayers, destroy }
}

