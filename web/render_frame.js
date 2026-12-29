import {
  STRIDE, QUAD, QUAD_KIND, STROKE, STROKE_KIND, CAP_ROUND, CAP_DASH, RUN, CLIP, BINDING, FACE, ROLE,
  CTRL_OVERLAY, QUAD_OVERLAY, QUAD_CLIP_INDEX, QUAD_FIELD_MARK, QUAD_OVERLAY_BAND_SHIFT, QUAD_OVERLAY_BAND_MASK, RUN_BANDED, RUN_CLIP_INDEX, RUN_OVERLAY, NO_CLIP,
} from './abi.js'

import { FACES, FOCUS_BORDER, FOCUS_OUTSET, FOCUS_RING_ALLOWED_FLAGS, GEOM_EPS, HALF_PI, QUAD_SQUIRCLE, TAU, approxEq, bandCount, bucketRunsByBand, buildBandOffsets, clip, createQuadPainter, crossesLayer, decodeHalf, decodePremulColor, decoder, emptyClip, endExceeds, finiteNonNeg, flagBand, hasOverlayQuads, hasRunBand, hasRunBox, instClipOk, isHalf4Zero, isHalfZero, isSuppressedQuad, linToSrgbByte, load, needsInterleave, parseBandFilter, partitionQuads, readClipSlot, readQuadFlags, readStrokeCaps, reset2dPaintState, runBand, sanitizeRadii, scanBanded, scanQuads, scanRuns, scanStrokes, strokeClipOk, sumError, suppressionTargets, validCount } from './render_base.js'
import { buildQuadBuckets, buildStrokeBuckets, renderer, scatterQuadsByBand, scatterStrokesByBand } from './render_paint.js'
import { labels, paintRun, paintRunBand, readRuns, shapePass } from './render_web.js'

export function drawQuads2d(ctx, frame, width, height, scale, layer = 'all', clear = true, band = -1) {
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  if (clear) ctx.clearRect(0, 0, width, height)
  const wantBand = parseBandFilter(band)
  if (wantBand === -2) return
  const count = validCount(frame.quads, frame.count, STRIDE.quad)
  if (!count) return
  const fbClipCount = validCount(frame.clips, frame.clipCount, STRIDE.clip)
  const data = new DataView(frame.quads.buffer, frame.quads.byteOffset, count * STRIDE.quad)
  const [field, pointerFocus] = suppressionTargets(frame)
  const drawOne = createQuadPainter(ctx, frame, data, fbClipCount, field, pointerFocus, scale)
  const passes = layer === 'base' ? [false] : layer === 'overlay' ? [true] : [false, true]
  if (wantBand >= 0) {
    for (const wantOverlay of passes) {
      for (let i = 0; i < count; i++) {
        const p = STRIDE.quad * i
        const flags = data.getUint32(p + QUAD.flags, true)
        if (((flags & QUAD_OVERLAY) !== 0) !== wantOverlay) continue
        if (flagBand(flags) !== wantBand || !instClipOk(flags, fbClipCount)) continue
        drawOne(p, flags)
      }
    }
    return
  }
  const part = scanQuads(frame.quads, count, fbClipCount, field, pointerFocus)
  if (!part.baseCount && !part.overlayCount) return
  const order = part.direct ? null : buildQuadBuckets(data, count, fbClipCount, field, pointerFocus, part).order
  for (const wantOverlay of passes) {
    const layerCount = wantOverlay ? part.overlayCount : part.baseCount
    if (!layerCount) continue
    if (order) {
      const start = wantOverlay ? part.baseCount : 0
      for (let i = 0; i < layerCount; i++) {
        const p = order[start + i]
        drawOne(p, data.getUint32(p + QUAD.flags, true))
      }
    } else {
      for (let i = 0; i < count; i++) {
        const p = STRIDE.quad * i
        const flags = data.getUint32(p + QUAD.flags, true)
        if (((flags & QUAD_OVERLAY) !== 0) !== wantOverlay) continue
        if (!instClipOk(flags, fbClipCount) || ((field || pointerFocus) && isSuppressedQuad(data, p, field, pointerFocus))) continue
        drawOne(p, flags)
      }
    }
  }
}

// Canvas 2D quadratic Bezier arc-length helpers matching stroke_fs on the GPU.
export function bezierSpeedInt(x, d2, eps) {
  const r = Math.sqrt(x * x + d2)
  let lt = 0
  if (d2 > eps) {
    lt = d2 * Math.sign(x) * Math.log(Math.max((Math.abs(x) + r) / Math.sqrt(d2), 1))
  }
  return 0.5 * (x * r + lt)
}

export function bezierArcLen(ax, ay, bx, by, t) {
  const c2 = ax * ax + ay * ay
  const a2 = bx * bx + by * by
  if (a2 <= 1e-4 * c2) return t * Math.hypot(ax + 0.5 * t * bx, ay + 0.5 * t * by)
  const sa = Math.sqrt(a2)
  const u0 = (ax * bx + ay * by) / sa
  const u1 = u0 + sa * t
  const d2 = Math.max(c2 - u0 * u0, 0)
  const eps = 1e-10 * Math.max(c2, a2)
  return Math.max((bezierSpeedInt(u1, d2, eps) - bezierSpeedInt(u0, d2, eps)) / sa, 0)
}

export function bezierTForS(ax, ay, bx, by, total, sNorm) {
  if (sNorm <= 0 || sNorm >= 1 || total <= 1e-6) return sNorm
  const goal = sNorm * total
  let lo = 0
  let hi = 1
  let t = sNorm
  for (let i = 0; i < 6; i++) {
    const err = bezierArcLen(ax, ay, bx, by, t) - goal
    if (Math.abs(err) <= 1e-5 * total) return t
    if (err < 0) lo = t
    else hi = t
    const spd = Math.hypot(ax + t * bx, ay + t * by)
    const mid = 0.5 * (lo + hi)
    const cand = spd > 1e-5 ? t - err / spd : mid
    t = cand > lo && cand < hi ? cand : mid
  }
  return t
}

export function subdivideQuadBezier(x0, y0, cx, cy, x1, y1, t0, t1) {
  const lerp = (a, b, t) => a + (b - a) * t
  const ax = lerp(x0, cx, t0), ay = lerp(y0, cy, t0)
  const bx = lerp(cx, x1, t0), by = lerp(cy, y1, t0)
  const px = lerp(ax, bx, t0), py = lerp(ay, by, t0)
  const t = t0 >= 1 ? 0 : (t1 - t0) / (1 - t0)
  const c1x = lerp(px, bx, t), c1y = lerp(py, by, t)
  const r2x = lerp(bx, x1, t), r2y = lerp(by, y1, t)
  return [px, py, c1x, c1y, lerp(c1x, r2x, t), lerp(c1y, r2y, t)]
}

export function trimBezier2d(x0, y0, cx, cy, x1, y1, lo, hi) {
  if (lo === 0 && hi === 1) return [x0, y0, cx, cy, x1, y1]
  const ax = cx - x0, ay = cy - y0
  const bx = x0 - 2 * cx + x1, by = y0 - 2 * cy + y1
  let curved = false
  let total = 0
  if (bx * bx + by * by > 1e-4 * (ax * ax + ay * ay)) {
    total = bezierArcLen(ax, ay, bx, by, 1)
    curved = Number.isFinite(total) && total > 1e-6
  }
  const t0 = curved ? bezierTForS(ax, ay, bx, by, total, lo) : lo
  const t1 = curved ? Math.max(t0, bezierTForS(ax, ay, bx, by, total, hi)) : hi
  return subdivideQuadBezier(x0, y0, cx, cy, x1, y1, t0, t1)
}

export function bezierEndTangent(tx, ty, dx, dy) {
  const t2 = tx * tx + ty * ty
  return t2 < 1e-8 && dx * dx + dy * dy > t2 ? [dx, dy] : [tx, ty]
}

export function fillDisc(ctx, x, y, r) {
  ctx.beginPath()
  ctx.arc(x, y, r, 0, TAU)
  ctx.fill()
}

export function fillRoundCap(ctx, x, y, r, outAngle) {
  ctx.beginPath()
  ctx.arc(x, y, r, outAngle - HALF_PI, outAngle + HALF_PI)
  ctx.fill()
}

export function fillSector(ctx, x, y, r, a0, a1, ccw) {
  ctx.beginPath()
  ctx.moveTo(x, y)
  ctx.arc(x, y, r, a0, a1, ccw)
  ctx.fill()
}

// Canvas 2D stroke fallback approximating WebGPU's stroke_fs. Remaining approximations:
// - Per-pixel tail feather alpha (arc.z) and IGN dither are WebGPU-only.
// - [s0, s1] is clamped to [0, 1] (no extrapolated caps for s0 < 0 or s1 > 1), and s1 <= s0 is
//   skipped (including s0 === s1 with CAP_ROUND).
// - STROKE_KIND.line draws p0 -> p2 directly (Ctx.line sets ctrl to the midpoint).
// - STROKE_KIND.bezier with coincident endpoints and a distinct control point (p0 === p2 !== ctrl)
//   traces the folded curve via quadraticCurveTo, whereas WGSL bezier_t starts Newton iteration at
//   t = 0.5 where the derivative is zero and stays at t = 0.5.
// - STROKE_KIND.arc skips sweep === 0 (also rejected by Ctx.arc; raw stroke_fs uses t = 0) and
//   draws the trimmed [start, end] span clamped to one full turn, whereas stroke_fs wraps angles
//   into the first turn when |sweep| > 2*pi.
// - setLineDash advances along geometric path length rather than |end_w.w| when a caller supplies
//   a mismatched lenPt (including r === 0 arcs with lenPt !== 0, which gate on dash phase at lo);
//   non-finite lenPt is normalized to 0 (solid), whereas WGSL stroke_fs reads raw end_w.w.
// - CAP_ROUND | CAP_DASH strokes the dashed body with butt caps and fills outward endpoint
//   semicircles separately, which can leave a sub-pixel AA seam on translucent ink or overlap on
//   degenerate, tight-curvature (e.g. hw > r), or self-overlapping curves.
export function createStrokePainter(ctx, frame, data, fbClipCount) {
  return function drawOne(p) {
    const clipIx = data.getUint32(p + STROKE.meta, true)
    if (!strokeClipOk(clipIx, fbClipCount)) return
    const kind = data.getUint32(p + STROKE.meta + 12, true)
    if (kind !== STROKE_KIND.line && kind !== STROKE_KIND.bezier && kind !== STROKE_KIND.arc) return
    const x0 = data.getFloat32(p + STROKE.ctrl, true)
    const y0 = data.getFloat32(p + STROKE.ctrl + 4, true)
    const cx = data.getFloat32(p + STROKE.ctrl + 8, true)
    const cy = data.getFloat32(p + STROKE.ctrl + 12, true)
    const x1 = data.getFloat32(p + STROKE.endW, true)
    const y1 = data.getFloat32(p + STROKE.endW + 4, true)
    const hw = data.getFloat32(p + STROKE.endW + 8, true)
    const lenPt = data.getFloat32(p + STROKE.endW + 12, true)
    if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(hw) || !(hw > 0)) return
    const isArc = kind === STROKE_KIND.arc
    const sweep = isArc ? cy - cx : 0
    if (isArc) {
      if (!Number.isFinite(x1) || x1 < 0 || !Number.isFinite(sweep) || sweep === 0) return
    } else if (!Number.isFinite(x1) || !Number.isFinite(y1)) return
    const s0 = decodeHalf(data.getUint16(p + STROKE.arc, true))
    const s1 = decodeHalf(data.getUint16(p + STROKE.arc + 2, true))
    const period = decodeHalf(data.getUint16(p + STROKE.arc + 6, true))
    if (!Number.isFinite(s0) || !Number.isFinite(s1) || !(s1 > s0)) return
    const lo = Math.max(0, s0)
    const hi = Math.min(1, s1)
    if (!(hi > lo)) return
    const col = decodePremulColor(data, p + STROKE.ink)
    if (col === 'transparent') return
    const dutyQ8 = data.getUint32(p + STROKE.meta + 4, true)
    const caps = data.getUint32(p + STROKE.meta + 8, true)
    const roundCap = (caps & CAP_ROUND) !== 0
    const dashed = (caps & CAP_DASH) !== 0 && Number.isFinite(period) && period > 0.01
    const duty = dashed ? Math.min(255, dutyQ8) / 255 : 1
    // lenPt === 0 gives fract(0) = 0 <= duty in stroke_fs (solid); substituting 0 for non-finite
    // lenPt is defensive normalization matching pkg/ui/inspect/layout_lint.blood (WGSL stroke_fs
    // uses raw end_w.w).
    const useLen = Number.isFinite(lenPt) ? lenPt : 0
    const activeDash = dashed && useLen !== 0 && duty < 1
    const dashOn = s => {
      const raw = s * useLen / period
      return Number.isFinite(raw) && raw - Math.floor(raw) <= duty
    }

    // Resolve geometry and drop empty strokes before ctx.save().
    let disc = null
    let sector = null
    let bez = null
    let arcStart = 0, arcEnd = 0, fullCircle = false
    if (isArc) {
      arcStart = cx + sweep * lo
      arcEnd = cx + sweep * hi
      fullCircle = Math.abs(arcEnd - arcStart) >= TAU - 1e-6
      if (fullCircle) arcEnd = arcStart + (sweep > 0 ? TAU : -TAU)
      if (x1 === 0) {
        const onLo = !activeDash || dashOn(lo)
        const drawIn = !activeDash || (duty > 0 && onLo)
        const drawOut = roundCap && !fullCircle && onLo
        if (drawIn && (fullCircle || drawOut)) disc = [x0, y0]
        else if (drawIn) sector = [arcStart, arcEnd, sweep < 0]
        else if (drawOut) sector = [arcEnd, arcStart, sweep < 0]
        else return
      }
    } else {
      const zeroLen = kind === STROKE_KIND.line
        ? (x0 === x1 && y0 === y1)
        : (x0 === cx && y0 === cy && cx === x1 && cy === y1)
      if (zeroLen) {
        // stroke_fs leaves bezier_t at 0.5, covering a disc of radius hw when 0.5 lies in [lo, hi]
        // (even for butt caps); round caps outside that window fall back to t = lo (d0 <= d1).
        const hasMid = lo <= 0.5 && 0.5 <= hi
        if (!roundCap && !hasMid) return
        if (activeDash && !dashOn(hasMid ? 0.5 : lo)) return
        disc = [x0, y0]
      } else if (kind === STROKE_KIND.bezier) {
        bez = trimBezier2d(x0, y0, cx, cy, x1, y1, lo, hi)
        if (bez[0] === bez[2] && bez[1] === bez[3] && bez[2] === bez[4] && bez[3] === bez[5]) {
          if (!roundCap || (activeDash && !dashOn(lo))) return
          disc = [bez[0], bez[1]]
        }
      }
    }

    const drawBody = !disc && !sector && (!activeDash || duty > 0)
    const wantEndCaps = !disc && !sector && activeDash && roundCap && !(isArc && fullCircle)
    const cap0 = wantEndCaps && dashOn(lo)
    const cap1 = wantEndCaps && dashOn(hi)
    if (!disc && !sector && !drawBody && !cap0 && !cap1) return

    ctx.save()
    try {
      reset2dPaintState(ctx)
      if (clipIx !== NO_CLIP) {
        const c = readClipSlot(frame.clips, fbClipCount, clipIx)
        clip(ctx, c.rect, c.radii)
      }
      if (disc) {
        ctx.fillStyle = col
        fillDisc(ctx, disc[0], disc[1], hw)
        return
      }
      if (sector) {
        ctx.fillStyle = col
        fillSector(ctx, x0, y0, hw, sector[0], sector[1], sector[2])
        return
      }
      if (drawBody) {
        ctx.strokeStyle = col
        ctx.lineWidth = hw * 2
        ctx.lineCap = roundCap && !activeDash ? 'round' : 'butt'
        ctx.lineJoin = 'round'
        if (activeDash) {
          ctx.setLineDash?.([period * duty, period * (1 - duty)])
          // Negative lenPt runs fract(t * lenPt / period) backwards, shifting the on-interval by duty.
          ctx.lineDashOffset = useLen > 0
            ? (lo * useLen) % period
            : (lo * -useLen + period * duty) % period
        }
        ctx.beginPath()
        if (kind === STROKE_KIND.line) {
          ctx.moveTo(x0 + (x1 - x0) * lo, y0 + (y1 - y0) * lo)
          ctx.lineTo(x0 + (x1 - x0) * hi, y0 + (y1 - y0) * hi)
        } else if (kind === STROKE_KIND.bezier) {
          ctx.moveTo(bez[0], bez[1])
          ctx.quadraticCurveTo(bez[2], bez[3], bez[4], bez[5])
        } else {
          ctx.arc(x0, y0, x1, arcStart, arcEnd, sweep < 0)
        }
        ctx.stroke()
      }
      if (cap0 || cap1) {
        ctx.fillStyle = col
        if (kind === STROKE_KIND.line) {
          const dx = x1 - x0, dy = y1 - y0
          if (cap0) fillRoundCap(ctx, x0 + dx * lo, y0 + dy * lo, hw, Math.atan2(-dy, -dx))
          if (cap1) fillRoundCap(ctx, x0 + dx * hi, y0 + dy * hi, hw, Math.atan2(dy, dx))
        } else if (kind === STROKE_KIND.bezier) {
          const [sx0, sy0, scx, scy, sx1, sy1] = bez
          const dx = sx1 - sx0, dy = sy1 - sy0
          if (cap0) {
            const [tx, ty] = bezierEndTangent(scx - sx0, scy - sy0, dx, dy)
            fillRoundCap(ctx, sx0, sy0, hw, Math.atan2(-ty, -tx))
          }
          if (cap1) {
            const [tx, ty] = bezierEndTangent(sx1 - scx, sy1 - scy, dx, dy)
            fillRoundCap(ctx, sx1, sy1, hw, Math.atan2(ty, tx))
          }
        } else {
          const dir = sweep > 0 ? 1 : -1
          if (cap0) fillRoundCap(ctx, x0 + x1 * Math.cos(arcStart), y0 + x1 * Math.sin(arcStart), hw, arcStart - dir * HALF_PI)
          if (cap1) fillRoundCap(ctx, x0 + x1 * Math.cos(arcEnd), y0 + x1 * Math.sin(arcEnd), hw, arcEnd + dir * HALF_PI)
        }
      }
    } finally {
      ctx.restore()
    }
  }
}

export function buildLayerOffsets(part) {
  const baseFirst = part.baseCounts && part.baseMaxBand > 0
    ? buildBandOffsets(part.baseCounts, part.baseMaxBand, 0)
    : null
  const ovFirst = part.ovCounts && part.ovMaxBand > 0
    ? buildBandOffsets(part.ovCounts, part.ovMaxBand, part.baseCount)
    : null
  return { baseFirst, ovFirst }
}

export function scatterByBand(data, count, stride, readFlags, part, baseFirst, ovFirst, emit) {
  const baseCur = baseFirst ? baseFirst.slice() : null
  const ovCur = ovFirst ? ovFirst.slice() : null
  let baseSlot = 0
  let ovSlot = part.baseCount
  for (let i = 0; i < count; i++) {
    const off = i * stride
    const flags = readFlags(data, off)
    if (flags < 0) continue
    const b = flagBand(flags)
    const slot = (flags & QUAD_OVERLAY)
      ? (ovCur ? ovCur[b]++ : ovSlot++)
      : (baseCur ? baseCur[b]++ : baseSlot++)
    emit(slot, off)
  }
}

