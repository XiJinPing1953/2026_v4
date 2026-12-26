'use strict'

const { parseBjTimeToSec, secToBjIso, binarySearchAtOrBefore } = require('./clock')
const { haversineMeters, toMapCoords } = require('./coords')
const { TRACK_THRESHOLDS, STATION_FENCE } = require('./constants')

/**
 * 标准化来自 SQLite fixes 表的一条定位记录
 */
function normalizeFixRow(row) {
  const t = parseBjTimeToSec(row.local_time ?? row.t)
  const lon = row.lon_e6 != null ? Number(row.lon_e6) / 1e6 : Number(row.lon)
  const lat = row.lat_e6 != null ? Number(row.lat_e6) / 1e6 : Number(row.lat)
  const speedKmh = row.speed != null ? Number(row.speed) / 10 : row.speedKmh != null ? Number(row.speedKmh) : null
  const coordFlag = Number(row.coord_flag ?? row.coordFlag ?? 0)
  return {
    plate: String(row.plate || ''),
    t,
    localTime: row.local_time || (t != null ? secToBjIso(t) : ''),
    lon,
    lat,
    speedKmh,
    coordFlag,
    source: String(row.source || '808'),
    // 当前 fixes 表不包含方向、ACC、接收时间，显式标记 null 以便界面展示“未知”
    heading: row.heading ?? null,
    acc: row.acc ?? null,
    receivedAt: row.received_at ?? null
  }
}

/**
 * 评估 808 数据新鲜度（严格独立于 809 联调状态）
 */
function freshnessStatus(lastSec, nowSec) {
  if (lastSec == null) {
    return { code: 'no_data', label: '无定位数据', ageSec: null }
  }
  const ageSec = Math.max(0, Math.floor(nowSec - lastSec))
  if (ageSec <= TRACK_THRESHOLDS.FRESH_LIVE_SEC) {
    return { code: 'live', label: '实时在线', ageSec }
  }
  if (ageSec <= TRACK_THRESHOLDS.FRESH_PARKED_SEC) {
    return { code: 'parked_ok', label: '停车心跳正常', ageSec }
  }
  if (ageSec <= TRACK_THRESHOLDS.FRESH_STALE_SEC) {
    return { code: 'stale', label: '上报滞后', ageSec }
  }
  return { code: 'interrupted', label: '上报中断', ageSec }
}

/**
 * 在按时间升序的定位点列上查找 tSec 时刻的车辆位置。
 * - 若 tSec 早于最早已知有效定位，返回 null（绝不借用未来位置）
 * - 短间隔（<=90s、合理速度 <=140 km/h、位移 >5m）线性插值，显式标记 mode='估算'
 * - 长缺口（age > 360s）标记 mode='定位中断'，停留最后有效点不伪造移动
 */
function locateAtTime(points, tSec, options = {}) {
  if (!Array.isArray(points) || !points.length || tSec == null) return null
  const idx = binarySearchAtOrBefore(points, tSec, (p) => p.t)
  if (idx < 0) return null

  const a = points[idx]
  const b = points[idx + 1]
  const age = tSec - a.t
  const maxInterpSpan = options.maxInterpSpanSec ?? TRACK_THRESHOLDS.MAX_INTERP_SPAN_SEC
  const maxSpeedKmh = options.maxInterpSpeedKmh ?? TRACK_THRESHOLDS.MAX_INTERP_SPEED_KMH
  const minMoveM = options.minInterpMoveM ?? TRACK_THRESHOLDS.MIN_INTERP_MOVE_M
  const gapSec = options.gapSec ?? TRACK_THRESHOLDS.GAP_SEC

  if (age === 0) {
    return {
      ...a,
      displayLon: a.lon,
      displayLat: a.lat,
      mode: '实测',
      modeCode: 'exact',
      estimated: false,
      ageSec: 0,
      index: idx
    }
  }

  if (b && b.t > a.t && b.t - a.t <= maxInterpSpan && a.coordFlag === b.coordFlag) {
    const span = b.t - a.t
    const distM = haversineMeters(a.lon, a.lat, b.lon, b.lat)
    const impliedKmh = (distM / 1000) * (3600 / span)
    if (distM > minMoveM && impliedKmh <= maxSpeedKmh) {
      const ratio = age / span
      return {
        ...a,
        displayLon: Number((a.lon + (b.lon - a.lon) * ratio).toFixed(6)),
        displayLat: Number((a.lat + (b.lat - a.lat) * ratio).toFixed(6)),
        mode: '估算',
        modeCode: 'interpolated',
        estimated: true,
        ageSec: age,
        spanSec: span,
        index: idx
      }
    }
  }

  const interrupted = age > gapSec
  return {
    ...a,
    displayLon: a.lon,
    displayLat: a.lat,
    mode: interrupted ? '定位中断' : '上次定位',
    modeCode: interrupted ? 'gap' : 'held',
    estimated: false,
    ageSec: age,
    index: idx
  }
}

/**
 * 将轨迹按时间缺口切分为多条连续线段，避免跨长缺口拉直线。
 */
function segmentTrack(points, maxGapSec = TRACK_THRESHOLDS.SEGMENT_BREAK_SEC) {
  const segments = []
  let current = []
  for (const p of points || []) {
    if (!current.length) {
      current.push(p)
      continue
    }
    const prev = current[current.length - 1]
    if (p.t - prev.t > maxGapSec) {
      segments.push(current)
      current = [p]
    } else {
      current.push(p)
    }
  }
  if (current.length) segments.push(current)
  return segments
}

/**
 * 截取气瓶随车期间的有效车辆定位：
 * - 上车秒包含（p.t >= startSec）
 * - 离车秒排除（若非仍在车上：p.t < endSec；仍在车上则截至最新有效点）
 * - 离车后绝不继续跟随车辆移动
 * - 若上车秒之前有合理回溯内的最近一次定位（<= 30 分钟），作为起点锚点单独返回（标明依据）
 */
function clipTrackForBottleTrip(points, tripStartSec, tripEndSec, isOpen = false) {
  if (!Array.isArray(points) || !points.length || tripStartSec == null) {
    return {
      points: [],
      priorAnchor: null,
      segments: [],
      lastInTripPoint: null
    }
  }
  const inTrip = points.filter((p) => {
    if (p.t < tripStartSec) return false
    if (!isOpen && tripEndSec != null && p.t >= tripEndSec) return false
    return true
  })

  const priorIdx = binarySearchAtOrBefore(points, tripStartSec - 1, (p) => p.t)
  let priorAnchor = null
  if (priorIdx >= 0) {
    const candidate = points[priorIdx]
    const gap = tripStartSec - candidate.t
    if (gap <= 1800) {
      priorAnchor = { ...candidate, anchorGapSec: gap }
    }
  }

  return {
    points: inTrip,
    priorAnchor,
    segments: segmentTrack(inTrip),
    lastInTripPoint: inTrip.length ? inTrip[inTrip.length - 1] : priorAnchor
  }
}

function attachMapCoords(fix, targetDatum = 'gcj02') {
  const lon = fix.displayLon ?? fix.lon
  const lat = fix.displayLat ?? fix.lat
  const mapped = toMapCoords(lon, lat, fix.coordFlag, targetDatum)
  return {
    ...fix,
    mapLon: mapped.lon,
    mapLat: mapped.lat,
    srcDatum: mapped.srcDatum,
    targetDatum: mapped.targetDatum,
    coordConverted: mapped.converted,
    shiftMeters: mapped.shiftMeters
  }
}

/**
 * 按“出站 → 回站”自动将单车当日定位点切分为多个独立趟次（第 1 趟、第 2 趟…）：
 * - 使用滞回围栏（出站 > 360m、回站 <= 260m、且单趟最远距站 >= 600m）防止站口挪车误切
 * - 起点自动回溯至离站前最后一个站内点，保证路线从气站口连贯出发
 * - 统计每趟起止时刻、状态（已回站 / 在途）、行驶里程（跳过长断点）及关联配送事件数
 */
function splitVehicleTrips(points, options = {}) {
  const pts = (points || []).filter((p) => p && Number.isFinite(p.lon) && Number.isFinite(p.lat) && p.t != null)
  if (pts.length < 2) return []

  const station = options.station || STATION_FENCE
  const enterR = station.enterRadiusM ?? 260
  const leaveR = station.leaveRadiusM ?? 360
  const minTripMaxDistM = station.minTripMaxDistM ?? 600
  const dayStartSec = options.dayStartSec ?? null
  const events = Array.isArray(options.events) ? options.events : []
  const maxGapSec = options.maxGapSec ?? TRACK_THRESHOLDS.GAP_SEC

  const dayPts = dayStartSec != null ? pts.filter((p) => p.t >= dayStartSec) : pts
  if (dayPts.length < 2) return []

  const trips = []
  let active = null
  let lastInStationIdx = -1

  function finalizeTrip(trip, endIdx, returned) {
    if (trip.maxDistM < minTripMaxDistM) return
    const slice = dayPts.slice(trip.startIdx, endIdx + 1)
    if (slice.length < 2) return
    let distM = 0
    for (let i = 1; i < slice.length; i += 1) {
      const a = slice[i - 1]
      const b = slice[i]
      if (b.t - a.t <= maxGapSec) {
        distM += haversineMeters(a.lon, a.lat, b.lon, b.lat)
      }
    }
    const startSec = slice[0].t
    const endSec = slice[slice.length - 1].t
    const tripEvents = events.filter(
      (ev) => ev && !ev.isBackfill && ev.atSec >= startSec && ev.atSec <= endSec
    )
    const saleKeys = new Set()
    for (const ev of tripEvents) {
      const batches = Array.isArray(ev.batches) && ev.batches.length ? ev.batches : [ev]
      for (const b of batches) {
        const isSale =
          ['sale_out', 'sale_back'].includes(b.direction) ||
          String(b.opLabel || b.opSummary || '').includes('销售')
        if (!isSale || b.direction === 'sale_reversal') continue
        saleKeys.add(b.saleId ? `sale:${b.saleId}` : `ev:${ev.atSec}:${b.rev || ''}`)
      }
    }
    const saleCount = saleKeys.size
    trips.push({
      index: trips.length + 1,
      label: `第${trips.length + 1}趟`,
      startSec,
      endSec,
      startIso: slice[0].localTime || secToBjIso(startSec),
      endIso: slice[slice.length - 1].localTime || secToBjIso(endSec),
      returned: Boolean(returned),
      distanceKm: Number((distM / 1000).toFixed(1)),
      maxDistKm: Number((trip.maxDistM / 1000).toFixed(1)),
      pointCount: slice.length,
      eventCount: tripEvents.length,
      saleCount
    })
  }

  for (let i = 0; i < dayPts.length; i += 1) {
    const p = dayPts[i]
    const d = haversineMeters(p.lon, p.lat, station.lon, station.lat)
    if (!active) {
      if (d <= enterR) {
        lastInStationIdx = i
      } else if (d > leaveR) {
        // 若起点本就在站外很远（如异地过夜），仅当真正移动或离开驻点时记录；站内出发则回溯到最后一个站内点
        const startIdx = lastInStationIdx >= 0 ? lastInStationIdx : i
        active = { startIdx, maxDistM: d }
      }
    } else {
      if (d > active.maxDistM) active.maxDistM = d
      if (d <= enterR) {
        finalizeTrip(active, i, true)
        active = null
        lastInStationIdx = i
      }
    }
  }

  if (active) {
    // 仍在站外：检查相对本趟起点的最大位移（过滤一直停在异地 22km 外的静止车，同时兼容出站期间偶发长间隔）
    const slice = dayPts.slice(active.startIdx)
    const origin = slice[0]
    let maxSpanFromOriginM = 0
    for (let i = 1; i < slice.length; i += 1) {
      const span = haversineMeters(origin.lon, origin.lat, slice[i].lon, slice[i].lat)
      if (span > maxSpanFromOriginM) maxSpanFromOriginM = span
    }
    if (maxSpanFromOriginM >= 400) {
      finalizeTrip(active, dayPts.length - 1, false)
    }
  }

  return trips
}

module.exports = {
  normalizeFixRow,
  freshnessStatus,
  locateAtTime,
  segmentTrack,
  clipTrackForBottleTrip,
  attachMapCoords,
  splitVehicleTrips
}
