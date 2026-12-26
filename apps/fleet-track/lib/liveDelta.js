'use strict'

const { parseBjTimeToSec, secToBjIso } = require('./clock')
const { TRACK_THRESHOLDS } = require('./constants')
const { haversineMeters } = require('./coords')
const { locateAtTime } = require('./trackEngine')
const { normalizeBatch, classifyBackfillBatch, buildTimelineStates, getStateAt } = require('./cargoEngine')

/**
 * 合并已有定位点与增量/迟到定位点：
 * - 按 t (整型秒) 去重（同秒保留新字段或去重）
 * - 自动按时间升序重排，正确接纳迟到点/断线补传点
 * - 返回新增点数量与迟到点数量，便于前端提示
 */
function mergeFixPoints(existingPoints, incomingPoints) {
  const map = new Map()
  let prevMaxT = -Infinity
  for (const p of existingPoints || []) {
    if (!p || p.t == null) continue
    map.set(p.t, p)
    if (p.t > prevMaxT) prevMaxT = p.t
  }

  let addedCount = 0
  let lateCount = 0
  for (const p of incomingPoints || []) {
    if (!p || p.t == null) continue
    const existed = map.has(p.t)
    map.set(p.t, p)
    if (!existed) {
      addedCount += 1
      if (prevMaxT > -Infinity && p.t < prevMaxT) {
        lateCount += 1
      }
    }
  }

  const points = [...map.values()].sort((a, b) => a.t - b.t)
  const latestPoint = points.length ? points[points.length - 1] : null
  return {
    points,
    addedCount,
    lateCount,
    latestTimeIso: latestPoint ? latestPoint.localTime : null,
    latestTimeSec: latestPoint ? latestPoint.t : null
  }
}

/**
 * 为单车流水事件按“业务生效秒”分组，并附加：
 * - beforeCounts / afterCounts（变更前与变更后重空数量）
 * - addedFull / removedFull / addedEmpty / removedEmpty（增减瓶号明细）
 * - locationBasis（可靠定位依据：仅在 eventSec 处有有效定位且距今 <= GAP_SEC 时标出地图点，绝不虚构位置）
 */
function enrichEventsWithContext(car, points, options = {}) {
  const maxGapSec = options.maxGapSec ?? TRACK_THRESHOLDS.GAP_SEC
  const states = car.states || []
  const eventsAsc = (car.events || []).map(normalizeBatch).sort((a, b) => a.rev - b.rev)

  // 先按秒合并同一秒多条流水，便于前端同秒整单（出瓶+回瓶）一并展示
  const bySec = new Map()
  for (const ev of eventsAsc) {
    if (ev.atSec == null) continue
    if (!bySec.has(ev.atSec)) bySec.set(ev.atSec, [])
    bySec.get(ev.atSec).push(ev)
  }

  const enriched = []
  for (const [atSec, group] of [...bySec.entries()].sort((a, b) => a[0] - b[0])) {
    const beforeState = getStateAt(states, atSec - 1)
    const afterState = getStateAt(states, atSec)
    const backfillHits = group.map((ev) => classifyBackfillBatch(ev)).filter((x) => x.isBackfill)
    const isBackfill = backfillHits.length === group.length && backfillHits.length > 0
    const backfillReason = [...new Set(backfillHits.map((x) => x.reason).filter(Boolean))].join('；')
    const businessDate = backfillHits.find((x) => x.businessDate)?.businessDate || ''

    const pos = isBackfill ? null : locateAtTime(points || [], atSec, { gapSec: maxGapSec })
    const hasReliableLocation = Boolean(!isBackfill && pos && pos.modeCode !== 'gap' && pos.ageSec <= maxGapSec)

    const delta = {
      addedFull: [],
      removedFull: [],
      addedEmpty: [],
      removedEmpty: []
    }
    const customers = new Set()
    const opLabels = []
    for (const ev of group) {
      opLabels.push(ev.opLabel)
      if (ev.customerName) customers.add(ev.customerName)
      const nos = ev.bottles.map((b) => b.no).filter(Boolean)
      if (ev.direction === 'load' || (ev.direction === 'sale_reversal' && ev.reversalOfDirection === 'sale_out')) {
        delta.addedFull.push(...nos)
      } else if (ev.direction === 'sale_back') {
        delta.addedEmpty.push(...nos)
      } else if (ev.direction === 'sale_out') {
        delta.removedFull.push(...nos)
      } else if (ev.direction === 'sale_reversal' && ev.reversalOfDirection === 'sale_back') {
        delta.removedEmpty.push(...nos)
      } else if (ev.direction === 'unload' || ev.direction === 'claim_release') {
        for (const b of ev.bottles) {
          if (!b.no) continue
          const wasFull = beforeState ? beforeState.full.includes(b.no) : b.kind === 'full'
          if (wasFull) delta.removedFull.push(b.no)
          else delta.removedEmpty.push(b.no)
        }
      }
    }

    enriched.push({
      id: group.map((e) => e.id).join('+'),
      plate: car.plate,
      atSec,
      atIso: secToBjIso(atSec),
      revs: group.map((e) => e.rev),
      opSummary: [...new Set(opLabels)].join(' + '),
      customerName: [...customers].join('、'),
      isBackfill,
      businessDate,
      backfillReason,
      batches: group.map((e) => ({
        id: e.id,
        rev: e.rev,
        direction: e.direction,
        opLabel: e.opLabel,
        projection: e.projection, pairedSale:e.pairedSale, fieldNote:e.fieldNote,
        operator: e.operator || '',
        saleId: e.saleId || '',
        saleDate: e.saleDate || '',
        customerName: e.customerName || '',
        bottles: e.bottles
      })),
      delta,
      beforeCounts: beforeState
        ? { full: beforeState.full.length, empty: beforeState.empty.length, unknown: beforeState.unknown?.length || 0 }
        : null,
      afterCounts: afterState
        ? { full: afterState.full.length, empty: afterState.empty.length, unknown: afterState.unknown?.length || 0 }
        : null,
      location: hasReliableLocation
        ? {
            reliable: true,
            lon: pos.displayLon,
            lat: pos.displayLat,
            coordFlag: pos.coordFlag,
            mode: pos.mode,
            modeCode: pos.modeCode,
            ageSec: pos.ageSec,
            fixTimeIso: pos.localTime
          }
        : {
            reliable: false,
            isBackfill,
            reason: isBackfill
              ? `历史/电脑补录单据（${backfillReason || '非现场实时操作'}），不标地图定位点`
              : pos
                ? `距最近定位已隔 ${pos.ageSec} 秒（定位中断），未在地图标点`
                : '该时刻无车辆定位数据，未在地图标点'
          }
    })
  }

  return enriched
}

/**
 * 增量合并单车的新增 CRM 批次到已有时间轴（不重新回溯全天历史）：
 * - 当已有 startSnapshot 与原有 events，加入新增批次后重算 [fromSec, toSec] 时间轴
 * - 若发现版本号断档，返回 needFullReload: true 触发前端完整刷新
 */
function mergeCarCargoDelta(existingCar, freshBatchesAsc, fromSec, newToSec) {
  const existingEvents = (existingCar.events || []).map(normalizeBatch)
  const byRev = new Map(existingEvents.map((e) => [e.rev, e]))
  let addedEvents = 0
  for (const raw of freshBatchesAsc || []) {
    const ev = normalizeBatch(raw)
    if (!Number.isSafeInteger(ev.rev)) continue
    if (!byRev.has(ev.rev)) {
      byRev.set(ev.rev, ev)
      addedEvents += 1
    }
  }
  const mergedEvents = [...byRev.values()].sort((a, b) => a.rev - b.rev)
  for (let i = 1; i < mergedEvents.length; i += 1) {
    if (mergedEvents[i].rev !== mergedEvents[i - 1].rev + 1) {
      return { needFullReload: true, addedEvents }
    }
  }
  const baseState = (existingCar.states || [])[0]
  if (!baseState) {
    return { needFullReload: true, addedEvents }
  }
  const startSnapshot = {
    plate: existingCar.plate,
    reliable: existingCar.reliable,
    full: baseState.full,
    empty: baseState.empty,
    unknown: baseState.unknown || [],
    warnings: existingCar.warnings || [],
    issues: existingCar.issues || []
  }
  const rebuilt = buildTimelineStates(startSnapshot, mergedEvents, fromSec, newToSec)
  return {
    needFullReload: false,
    addedEvents,
    states: rebuilt.states,
    events: rebuilt.events,
    reliable: rebuilt.reliable,
    warnings: rebuilt.warnings,
    issues: rebuilt.issues
  }
}

/**
 * 点击地图轨迹线段几何拾取算法（纯函数，前后端共用同口径逻辑并可单元测试）：
 * - 仅在连续有效线段（相邻两点间隔 <= maxGapSec）上拾取，绝不在长断点虚构位置或时间
 * - 短间隔（<=90s 且移动 >5m 且速度合理）线性推算时间并标明 estimated=true 及依据
 * - 同一车连续多点停留或重复经过时，自动聚合为“停留区间”或“多个候选经过时刻”
 */
function pickTrajectoryCandidates({ tracks, clickX, clickY, projectPoint, hitRadiusPx = 14, maxGapSec = TRACK_THRESHOLDS.GAP_SEC }) {
  const rawHits = []

  for (const tr of tracks || []) {
    const pts = tr.points || []
    if (!pts.length) continue

    const screenPts = pts.map((p) => {
      const s = projectPoint(p)
      return { p, x: s.x, y: s.y }
    })

    // 1. 先检查单点命中（用于静止停车点或仅有一点的情况）
    for (let i = 0; i < screenPts.length; i += 1) {
      const sp = screenPts[i]
      const dist = Math.hypot(clickX - sp.x, clickY - sp.y)
      if (dist <= hitRadiusPx) {
        rawHits.push({
          plate: tr.plate,
          color: tr.color,
          tSec: sp.p.t,
          tIso: sp.p.localTime,
          distPx: dist,
          estimated: false,
          basis: `实测定位点 ${sp.p.localTime.slice(11)}`,
          lon: sp.p.lon,
          lat: sp.p.lat,
          pointIndex: i
        })
      }
    }

    // 2. 检查每一条连续有效线段（跳过 > maxGapSec 的长断点！）
    for (let i = 0; i < screenPts.length - 1; i += 1) {
      const a = screenPts[i]
      const b = screenPts[i + 1]
      const span = b.p.t - a.p.t
      if (span <= 0 || span > maxGapSec) continue

      const dx = b.x - a.x
      const dy = b.y - a.y
      const lenSq = dx * dx + dy * dy
      if (lenSq < 1) continue

      const u = Math.max(0, Math.min(1, ((clickX - a.x) * dx + (clickY - a.y) * dy) / lenSq))
      const projX = a.x + u * dx
      const projY = a.y + u * dy
      const dist = Math.hypot(clickX - projX, clickY - projY)
      if (dist > hitRadiusPx) continue

      const distM = haversineMeters(a.p.lon, a.p.lat, b.p.lon, b.p.lat)
      const impliedKmh = (distM / 1000) * (3600 / span)
      const canInterpolate =
        u > 0.05 &&
        u < 0.95 &&
        span <= TRACK_THRESHOLDS.MAX_INTERP_SPAN_SEC &&
        distM > TRACK_THRESHOLDS.MIN_INTERP_MOVE_M &&
        impliedKmh <= TRACK_THRESHOLDS.MAX_INTERP_SPEED_KMH

      if (canInterpolate) {
        const estT = Math.round(a.p.t + span * u)
        rawHits.push({
          plate: tr.plate,
          color: tr.color,
          tSec: estT,
          tIso: secToBjIso(estT),
          distPx: dist,
          estimated: true,
          basis: `由 ${a.p.localTime.slice(11)} → ${b.p.localTime.slice(11)}（间隔 ${span}s）线性推算`,
          lon: Number((a.p.lon + (b.p.lon - a.p.lon) * u).toFixed(6)),
          lat: Number((a.p.lat + (b.p.lat - a.p.lat) * u).toFixed(6)),
          pointIndex: i
        })
      } else {
        // 超过短间隔插值上限，仅吸附到更近的实测点，不虚构中间时刻
        const chosen = u < 0.5 ? a.p : b.p
        rawHits.push({
          plate: tr.plate,
          color: tr.color,
          tSec: chosen.t,
          tIso: chosen.localTime,
          distPx: dist,
          estimated: false,
          basis: `吸附至邻近实测点 ${chosen.localTime.slice(11)}（线段间隔 ${span}s 未插值）`,
          lon: chosen.lon,
          lat: chosen.lat,
          pointIndex: u < 0.5 ? i : i + 1
        })
      }
    }
  }

  if (!rawHits.length) return []

  // 按车牌分组，把同一辆车连续时间相近的命中合并为“停留区间”或独立的“多次经过”
  const byPlate = new Map()
  for (const h of rawHits) {
    if (!byPlate.has(h.plate)) byPlate.set(h.plate, [])
    byPlate.get(h.plate).push(h)
  }

  const candidates = []
  for (const [plate, list] of byPlate.entries()) {
    list.sort((a, b) => a.tSec - b.tSec)
    const clusters = []
    for (const h of list) {
      const prev = clusters[clusters.length - 1]
      // 若同车相邻命中间隔 <= 360s 且彼此物理距离 <= 80m，视为同一次停留或单次经过
      if (prev && h.tSec - prev.endSec <= maxGapSec && haversineMeters(prev.lastLon, prev.lastLat, h.lon, h.lat) <= 80) {
        prev.endSec = h.tSec
        prev.endIso = h.tIso
        prev.lastLon = h.lon
        prev.lastLat = h.lat
        prev.hitCount += 1
        if (h.distPx < prev.best.distPx) prev.best = h
      } else {
        clusters.push({
          plate,
          color: h.color,
          startSec: h.tSec,
          startIso: h.tIso,
          endSec: h.tSec,
          endIso: h.tIso,
          lastLon: h.lon,
          lastLat: h.lat,
          hitCount: 1,
          best: h
        })
      }
    }

    for (const c of clusters) {
      const durationSec = c.endSec - c.startSec
      const isStay = durationSec >= 120
      candidates.push({
        plate: c.plate,
        color: c.color,
        kind: isStay ? 'stay' : 'pass',
        tSec: isStay ? c.endSec : c.best.tSec,
        tIso: isStay ? c.endIso : c.best.tIso,
        startSec: c.startSec,
        startIso: c.startIso,
        endSec: c.endSec,
        endIso: c.endIso,
        durationSec,
        distPx: c.best.distPx,
        estimated: isStay ? false : c.best.estimated,
        basis: isStay
          ? `停留区间 ${c.startIso.slice(11)} – ${c.endIso.slice(11)}（约 ${Math.round(durationSec / 60)} 分钟）`
          : c.best.basis
      })
    }
  }

  candidates.sort((a, b) => a.distPx - b.distPx || b.tSec - a.tSec)
  return candidates
}

function partitionEnrichedEvents(enrichedList) {
  const fieldEvents = []
  const backfillEvents = []
  for (const ev of enrichedList || []) {
    if (ev.isBackfill) backfillEvents.push(ev)
    else fieldEvents.push(ev)
  }
  return { fieldEvents, backfillEvents }
}

module.exports = {
  mergeFixPoints,
  enrichEventsWithContext,
  partitionEnrichedEvents,
  mergeCarCargoDelta,
  pickTrajectoryCandidates
}
