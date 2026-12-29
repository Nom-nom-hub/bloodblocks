import {
  STRIDE, QUAD, QUAD_KIND, STROKE, STROKE_KIND, CAP_ROUND, CAP_DASH, RUN, CLIP, BINDING, FACE, ROLE,
  CTRL_OVERLAY, QUAD_OVERLAY, QUAD_CLIP_INDEX, QUAD_FIELD_MARK, QUAD_OVERLAY_BAND_SHIFT, QUAD_OVERLAY_BAND_MASK, RUN_BANDED, RUN_CLIP_INDEX, RUN_OVERLAY, NO_CLIP,
} from './abi.js'

import { FACES, FOCUS_BORDER, FOCUS_OUTSET, FOCUS_RING_ALLOWED_FLAGS, GEOM_EPS, HALF_PI, QUAD_SQUIRCLE, TAU, approxEq, bandCount, bucketRunsByBand, buildBandOffsets, clip, createQuadPainter, crossesLayer, decodeHalf, decodePremulColor, decoder, emptyClip, endExceeds, finiteNonNeg, flagBand, hasOverlayQuads, hasRunBand, hasRunBox, instClipOk, isHalf4Zero, isHalfZero, isSuppressedQuad, linToSrgbByte, load, needsInterleave, parseBandFilter, partitionQuads, readClipSlot, readQuadFlags, readStrokeCaps, reset2dPaintState, runBand, sanitizeRadii, scanBanded, scanQuads, scanRuns, scanStrokes, strokeClipOk, sumError, suppressionTargets, validCount } from './render_base.js'
import { bezierArcLen, bezierEndTangent, bezierSpeedInt, bezierTForS, buildLayerOffsets, createStrokePainter, drawQuads2d, fillDisc, fillRoundCap, fillSector, scatterByBand, subdivideQuadBezier, trimBezier2d } from './render_frame.js'
import { labels, paintRun, paintRunBand, readRuns, shapePass } from './render_web.js'

export function scatterQuadsByBand(data, count, clipCount, field, pointerFocus, part, baseFirst, ovFirst, emit) {
  scatterByBand(data, count, STRIDE.quad, (d, off) => readQuadFlags(d, off, clipCount, field, pointerFocus), part, baseFirst, ovFirst, emit)
}

export function buildQuadBuckets(data, count, clipCount, field, pointerFocus, part) {
  const { baseFirst, ovFirst } = buildLayerOffsets(part)
  const order = new Uint32Array(part.baseCount + part.overlayCount)
  scatterQuadsByBand(data, count, clipCount, field, pointerFocus, part, baseFirst, ovFirst, (slot, off) => {
    order[slot] = off
  })
  return { order, baseFirst, ovFirst }
}

export function scatterStrokesByBand(data, count, clipCount, part, baseFirst, ovFirst, emit) {
  scatterByBand(data, count, STRIDE.stroke, (d, off) => readStrokeCaps(d, off, clipCount), part, baseFirst, ovFirst, emit)
}

export function buildStrokeBuckets(data, count, clipCount, part) {
  const { baseFirst, ovFirst } = buildLayerOffsets(part)
  const order = new Uint32Array(part.baseCount + part.overlayCount)
  scatterStrokesByBand(data, count, clipCount, part, baseFirst, ovFirst, (slot, off) => {
    order[slot] = off
  })
  return { order, baseFirst, ovFirst }
}

export async function renderer(back, fail, overlay = null) {
  // Bloodblocks patch: use the Canvas 2D renderer, which works on every browser and VM GPU.
  if (false && typeof navigator !== 'undefined' && navigator.gpu) {
    let device = null
    let destroyed = false
    try {
      const adapter = await navigator.gpu.requestAdapter()
      if (!adapter) throw Error('No WebGPU adapter')
      device = await adapter.requestDevice()
      if (!device) throw Error('No WebGPU device')
      const format = navigator.gpu.getPreferredCanvasFormat()
      const target = format + '-srgb'
      const passApi = await shapePass(device, await (await load(new URL('ui.wgsl', import.meta.url))).text(), target)
      const gpu = back.getContext('webgpu')
      if (!gpu) throw Error('No WebGPU context')
      gpu.configure({ device, format, viewFormats: [target], alphaMode: 'premultiplied' })
      let overlayGpu = null
      if (overlay) {
        overlayGpu = overlay.getContext('webgpu')
        if (!overlayGpu) throw Error('No WebGPU overlay context')
        overlayGpu.configure({ device, format, viewFormats: [target], alphaMode: 'premultiplied' })
      }
      device.lost?.then?.(() => {
        if (!destroyed) fail(Error('Graphics device lost. Reload to reconnect.'))
      })
      let overlayDirty = false
      const draw = (frame, w, h, scale, targets = null) => {
        if (destroyed) return false
        const baseInk = targets?.baseInk ?? null
        const overlayInk = targets?.overlayInk ?? null
        const showShapes = targets?.showShapes !== false
        const showLabels = targets?.showLabels !== false
        const prep = passApi.prepare(frame, w, h, scale, back.width, back.height)
        const { part, baseFirst, ovFirst, strokePart, strokeBaseFirst, strokeOvFirst } = prep
        const baseShapes = part.baseCount + strokePart.baseCount
        const ovShapes = part.overlayCount + strokePart.overlayCount
        const baseBandMax = Math.max(part.baseMaxBand, strokePart.baseMaxBand)
        const ovBandMax = Math.max(part.ovMaxBand, strokePart.ovMaxBand)
        const makeLayer = wantOverlay => ({
          qBase: wantOverlay ? part.baseCount : 0,
          qFirst: wantOverlay ? ovFirst : baseFirst,
          qCounts: wantOverlay ? part.ovCounts : part.baseCounts,
          qTotal: wantOverlay ? part.overlayCount : part.baseCount,
          qMax: wantOverlay ? part.ovMaxBand : part.baseMaxBand,
          sBase: wantOverlay ? strokePart.baseCount : 0,
          sFirst: wantOverlay ? strokeOvFirst : strokeBaseFirst,
          sCounts: wantOverlay ? strokePart.ovCounts : strokePart.baseCounts,
          sTotal: wantOverlay ? strokePart.overlayCount : strokePart.baseCount,
          sMax: wantOverlay ? strokePart.ovMaxBand : strokePart.baseMaxBand,
        })
        const baseLayer = makeLayer(false)
        const ovLayer = makeLayer(true)
        // When a shape in a higher band sits above an earlier text run in the same layer, each
        // active band is rendered to the layer's WebGPU canvas and composited onto the 2D labels
        // canvas (drawImage) before that band's text runs, then the WebGPU canvas is cleared so it
        // does not double-show behind #labels. This leaves surface.children and the 2-context limit
        // unchanged; WebGPU<->2D compositing occurs in sRGB matching the 2D text canvas.
        const compositeBands = (canvas, view, inkCtx, layer, runsInfo, runBuckets) => {
          const top = Math.max(layer.qMax, layer.sMax, runsInfo.maxBand)
          let pendingLo = -1
          let pendingHi = -1
          const submitRange = (lo, hi) => {
            passApi.submitLayers(view, [{ ...layer, loBand: lo, hiBand: hi }])
            if ((canvas.width ?? 1) > 0 && (canvas.height ?? 1) > 0) {
              inkCtx.save()
              try {
                inkCtx.setTransform(1, 0, 0, 1, 0, 0)
                reset2dPaintState(inkCtx)
                inkCtx.drawImage(canvas, 0, 0)
              } finally {
                inkCtx.restore()
              }
            }
          }
          const flush = () => {
            if (pendingLo < 0) return
            submitRange(pendingLo, pendingHi)
            pendingLo = -1
            pendingHi = -1
          }
          const include = b => {
            if (pendingLo < 0) pendingLo = b
            pendingHi = b
          }
          for (let b = 0; b <= top; b++) {
            const qn = bandCount(layer.qCounts, layer.qTotal, b)
            const sn = bandCount(layer.sCounts, layer.sTotal, b)
            const hasShapes = qn > 0 || sn > 0
            if (hasRunBand(runsInfo, b)) {
              if (hasShapes) include(b)
              flush()
              paintRunBand(inkCtx, runBuckets?.[b], scale)
            } else if (hasShapes) {
              include(b)
            }
          }
          flush()
        }
        const compositeLayer = (canvas, view, inkCtx, layer, runsInfo, runBuckets) => {
          inkCtx.setTransform(scale, 0, 0, scale, 0, 0)
          inkCtx.clearRect(0, 0, w, h)
          compositeBands(canvas, view, inkCtx, layer, runsInfo, runBuckets)
          passApi.submitLayers(view, [])
        }
        const baseRuns = baseInk ? scanRuns(frame.runs, false) : null
        const baseInterleave = needsInterleave(baseShapes, baseBandMax, baseRuns)
        if (overlayGpu) {
          const ovRuns = overlayInk ? scanRuns(frame.runs, true) : null
          const ovInterleave = needsInterleave(ovShapes, ovBandMax, ovRuns)
          const doBase = showShapes && showLabels && baseInterleave
          const doOv = showShapes && showLabels && ovInterleave
          if (!doBase && !doOv) {
            const baseView = gpu.getCurrentTexture().createView({ format: target })
            const hasOv = ovShapes > 0
            const command = device.createCommandEncoder()
            passApi.encodeLayers(command, baseView, [baseLayer])
            if (hasOv || overlayDirty) {
              const ovView = overlayGpu.getCurrentTexture().createView({ format: target })
              passApi.encodeLayers(command, ovView, [ovLayer])
            }
            device.queue.submit([command.finish()])
            overlayDirty = hasOv
            if (baseInk) labels(baseInk, frame.runs, w, h, scale, 'base', true)
            if (overlayInk) labels(overlayInk, frame.runs, w, h, scale, 'overlay', true)
          } else {
            const baseView = gpu.getCurrentTexture().createView({ format: target })
            if (doBase) {
              const baseRunBuckets = bucketRunsByBand(frame.runs, false, baseRuns)
              compositeLayer(back, baseView, baseInk, baseLayer, baseRuns, baseRunBuckets)
            } else {
              passApi.submitLayers(baseView, [baseLayer])
              if (baseInk) labels(baseInk, frame.runs, w, h, scale, 'base', true)
            }
            if (doOv) {
              const ovView = overlayGpu.getCurrentTexture().createView({ format: target })
              const ovRunBuckets = bucketRunsByBand(frame.runs, true, ovRuns)
              compositeLayer(overlay, ovView, overlayInk, ovLayer, ovRuns, ovRunBuckets)
              overlayDirty = false
            } else {
              const hasOv = ovShapes > 0
              if (hasOv || overlayDirty) {
                const ovView = overlayGpu.getCurrentTexture().createView({ format: target })
                passApi.submitLayers(ovView, [ovLayer])
                overlayDirty = hasOv
              }
              if (overlayInk) labels(overlayInk, frame.runs, w, h, scale, 'overlay', true)
            }
          }
          return baseInterleave || ovInterleave
        }
        const baseView = gpu.getCurrentTexture().createView({ format: target })
        const ovRuns = baseInk ? scanRuns(frame.runs, true) : null
        const ovInterleave = needsInterleave(ovShapes, ovBandMax, ovRuns)
        const crossLayer = crossesLayer(baseRuns, ovShapes)
        if (showShapes && showLabels && baseInk && (baseInterleave || ovInterleave || crossLayer)) {
          const baseRunBuckets = bucketRunsByBand(frame.runs, false, baseRuns)
          const ovRunBuckets = bucketRunsByBand(frame.runs, true, ovRuns)
          baseInk.setTransform(scale, 0, 0, scale, 0, 0)
          baseInk.clearRect(0, 0, w, h)
          compositeBands(back, baseView, baseInk, baseLayer, baseRuns, baseRunBuckets)
          compositeBands(back, baseView, baseInk, ovLayer, ovRuns, ovRunBuckets)
          passApi.submitLayers(baseView, [])
        } else {
          passApi.submitLayers(baseView, [baseLayer, ovLayer])
          if (baseInk) labels(baseInk, frame.runs, w, h, scale, 'all', true)
        }
        return baseInterleave || ovInterleave || crossLayer
      }
      const destroy = () => {
        if (destroyed) return
        destroyed = true
        try { overlayGpu?.unconfigure?.() } catch {}
        try { gpu.unconfigure?.() } catch {}
        try { passApi.destroy?.() } catch {}
        try { device?.destroy?.() } catch {}
        device = null
      }
      return ['WebGPU', draw, destroy]
    } catch (err) {
      destroyed = true
      try { device?.destroy?.() } catch {}
      console.warn('Using Canvas 2D:', err.message)
    }
  }
  const canvas = back.cloneNode()
  back.replaceWith(canvas)
  const ctx = canvas.getContext('2d')
  let ovCtx = null
  if (overlay) {
    const ovCanvas = overlay.cloneNode()
    overlay.replaceWith(ovCanvas)
    ovCtx = ovCanvas.getContext('2d')
  }
  let overlayDirty = false
  let baseDirty = false
  const draw = (frame, w, h, scale, targets = null) => {
    const baseInk = targets?.baseInk ?? null
    const overlayInk = targets?.overlayInk ?? null
    const showShapes = targets?.showShapes !== false
    const showLabels = targets?.showLabels !== false
    const count = validCount(frame.quads, frame.count, STRIDE.quad)
    const strokeCount = validCount(frame.strokes, frame.strokeCount, STRIDE.stroke)
    const fbClipCount = validCount(frame.clips, frame.clipCount, STRIDE.clip)
    const [field, pointerFocus] = suppressionTargets(frame)
    const part = scanQuads(frame.quads, count, fbClipCount, field, pointerFocus)
    const strokePart = scanStrokes(frame.strokes, strokeCount, fbClipCount)
    const data = count > 0 ? new DataView(frame.quads.buffer, frame.quads.byteOffset, count * STRIDE.quad) : null
    const strokeData = strokeCount > 0 ? new DataView(frame.strokes.buffer, frame.strokes.byteOffset, strokeCount * STRIDE.stroke) : null
    const baseShapeCount = part.baseCount + strokePart.baseCount
    const ovShapeCount = part.overlayCount + strokePart.overlayCount
    const baseBandMax = Math.max(part.baseMaxBand, strokePart.baseMaxBand)
    const ovBandMax = Math.max(part.ovMaxBand, strokePart.ovMaxBand)
    let quadBuckets = null
    const ensureQuadBuckets = () => {
      if (!quadBuckets && data) {
        quadBuckets = part.direct
          ? { order: null, ...buildLayerOffsets(part) }
          : buildQuadBuckets(data, count, fbClipCount, field, pointerFocus, part)
      }
      return quadBuckets
    }
    let strokeBuckets = null
    const ensureStrokeBuckets = () => {
      if (!strokeBuckets && strokeData) {
        strokeBuckets = strokePart.direct
          ? { order: null, ...buildLayerOffsets(strokePart) }
          : buildStrokeBuckets(strokeData, strokeCount, fbClipCount, strokePart)
      }
      return strokeBuckets
    }
    const composite2dLayer = (target, wantOverlay, runsInfo = null, runBuckets = null) => {
      const qTotal = wantOverlay ? part.overlayCount : part.baseCount
      const sTotal = wantOverlay ? strokePart.overlayCount : strokePart.baseCount
      const hasRuns = !!(runsInfo && runsInfo.count > 0)
      if (!qTotal && !sTotal && !hasRuns) return
      const qBase = wantOverlay ? part.baseCount : 0
      const sBase = wantOverlay ? strokePart.baseCount : 0
      const drawQuad = qTotal ? createQuadPainter(target, frame, data, fbClipCount, field, pointerFocus, scale) : null
      const drawStroke = sTotal ? createStrokePainter(target, frame, strokeData, fbClipCount) : null
      const emitQuads = (qOrder, start, n) => {
        for (let k = 0; k < n; k++) {
          const p = qOrder ? qOrder[start + k] : (start + k) * STRIDE.quad
          drawQuad(p, data.getUint32(p + QUAD.flags, true))
        }
      }
      const emitStrokes = (sOrder, start, n) => {
        for (let k = 0; k < n; k++) {
          drawStroke(sOrder ? sOrder[start + k] : (start + k) * STRIDE.stroke)
        }
      }
      if (!sTotal && !hasRuns) {
        emitQuads(part.direct ? null : ensureQuadBuckets().order, qBase, qTotal)
        return
      }
      if (!qTotal && !hasRuns) {
        emitStrokes(strokePart.direct ? null : ensureStrokeBuckets().order, sBase, sTotal)
        return
      }
      const qb = qTotal ? ensureQuadBuckets() : null
      const sb = sTotal ? ensureStrokeBuckets() : null
      const qCounts = wantOverlay ? part.ovCounts : part.baseCounts
      const sCounts = wantOverlay ? strokePart.ovCounts : strokePart.baseCounts
      const qFirst = qb ? (wantOverlay ? qb.ovFirst : qb.baseFirst) : null
      const sFirst = sb ? (wantOverlay ? sb.ovFirst : sb.baseFirst) : null
      const qOrder = qb?.order ?? null
      const sOrder = sb?.order ?? null
      const qMax = qTotal ? (wantOverlay ? part.ovMaxBand : part.baseMaxBand) : 0
      const sMax = sTotal ? (wantOverlay ? strokePart.ovMaxBand : strokePart.baseMaxBand) : 0
      const top = Math.max(qMax, sMax, hasRuns ? runsInfo.maxBand : 0)
      for (let b = 0; b <= top; b++) {
        const qn = bandCount(qCounts, qTotal, b)
        if (qn > 0) emitQuads(qOrder, qFirst ? qFirst[b] : qBase, qn)
        const sn = bandCount(sCounts, sTotal, b)
        if (sn > 0) emitStrokes(sOrder, sFirst ? sFirst[b] : sBase, sn)
        if (hasRuns && hasRunBand(runsInfo, b)) paintRunBand(target, runBuckets?.[b], scale)
      }
    }
    const drawShapes2dLayer = (target, layer, clear) => {
      target.setTransform(scale, 0, 0, scale, 0, 0)
      if (clear) target.clearRect(0, 0, w, h)
      if (layer !== 'overlay' && baseShapeCount > 0) composite2dLayer(target, false)
      if (layer !== 'base' && ovShapeCount > 0) composite2dLayer(target, true)
    }
    if (ovCtx) {
      const baseRuns = baseInk ? scanRuns(frame.runs, false) : null
      const ovRuns = overlayInk ? scanRuns(frame.runs, true) : null
      const baseInterleave = needsInterleave(baseShapeCount, baseBandMax, baseRuns)
      const ovInterleave = needsInterleave(ovShapeCount, ovBandMax, ovRuns)
      if (showShapes && showLabels && baseInterleave) {
        if (baseDirty) {
          ctx.setTransform(scale, 0, 0, scale, 0, 0)
          ctx.clearRect(0, 0, w, h)
          baseDirty = false
        }
        baseInk.setTransform(scale, 0, 0, scale, 0, 0)
        baseInk.clearRect(0, 0, w, h)
        const baseRunBuckets = bucketRunsByBand(frame.runs, false, baseRuns)
        composite2dLayer(baseInk, false, baseRuns, baseRunBuckets)
      } else {
        drawShapes2dLayer(ctx, 'base', true)
        baseDirty = baseShapeCount > 0
        if (baseInk) labels(baseInk, frame.runs, w, h, scale, 'base', true)
      }
      if (showShapes && showLabels && ovInterleave) {
        if (overlayDirty) {
          ovCtx.setTransform(scale, 0, 0, scale, 0, 0)
          ovCtx.clearRect(0, 0, w, h)
          overlayDirty = false
        }
        overlayInk.setTransform(scale, 0, 0, scale, 0, 0)
        overlayInk.clearRect(0, 0, w, h)
        const ovRunBuckets = bucketRunsByBand(frame.runs, true, ovRuns)
        composite2dLayer(overlayInk, true, ovRuns, ovRunBuckets)
      } else {
        const hasOv = ovShapeCount > 0
        if (hasOv || overlayDirty) {
          drawShapes2dLayer(ovCtx, 'overlay', true)
          overlayDirty = hasOv
        }
        if (overlayInk) labels(overlayInk, frame.runs, w, h, scale, 'overlay', true)
      }
      return baseInterleave || ovInterleave
    }
    const baseRuns = baseInk ? scanRuns(frame.runs, false) : null
    const ovRuns = baseInk ? scanRuns(frame.runs, true) : null
    const baseInterleave = needsInterleave(baseShapeCount, baseBandMax, baseRuns)
    const ovInterleave = needsInterleave(ovShapeCount, ovBandMax, ovRuns)
    const crossLayer = crossesLayer(baseRuns, ovShapeCount)
    if (!baseInk) {
      drawShapes2dLayer(ctx, 'all', true)
      baseDirty = (baseShapeCount + ovShapeCount) > 0
      return false
    }
    if (showShapes && showLabels && (baseInterleave || ovInterleave || crossLayer)) {
      if (baseDirty) {
        ctx.setTransform(scale, 0, 0, scale, 0, 0)
        ctx.clearRect(0, 0, w, h)
        baseDirty = false
      }
      baseInk.setTransform(scale, 0, 0, scale, 0, 0)
      baseInk.clearRect(0, 0, w, h)
      const baseRunBuckets = bucketRunsByBand(frame.runs, false, baseRuns)
      const ovRunBuckets = bucketRunsByBand(frame.runs, true, ovRuns)
      composite2dLayer(baseInk, false, baseRuns, baseRunBuckets)
      composite2dLayer(baseInk, true, ovRuns, ovRunBuckets)
    } else {
      drawShapes2dLayer(ctx, 'all', true)
      baseDirty = (baseShapeCount + ovShapeCount) > 0
      labels(baseInk, frame.runs, w, h, scale, 'all', true)
    }
    return baseInterleave || ovInterleave || crossLayer
  }
  return ['Canvas 2D', draw, () => {}]
}

