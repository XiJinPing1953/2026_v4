// 独立高德/OSM/离线网格 Web Mercator 地图渲染器
// 功能：WGS84<->GCJ-02 单次防双重纠偏、今日轨迹与方向箭头、未来路段弱化、
// 起点标注、沿线业务事件标注、点击任意轨迹线段精确拾取时刻（支持多车重叠/重复经过/停留区间）

import { summarizeMapCluster } from '/ledger.js'

const PI = Math.PI
const A = 6378245.0
const EE = 0.00669342162296594323

function outOfChina(lon, lat) {
  return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271
}

function transformLat(x, y) {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x))
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0
  ret += ((20.0 * Math.sin(y * PI) + 40.0 * Math.sin((y / 3.0) * PI)) * 2.0) / 3.0
  ret += ((160.0 * Math.sin((y / 12.0) * PI) + 320.0 * Math.sin((y * PI) / 30.0)) * 2.0) / 3.0
  return ret
}

function transformLon(x, y) {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x))
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0
  ret += ((20.0 * Math.sin(x * PI) + 40.0 * Math.sin((x / 3.0) * PI)) * 2.0) / 3.0
  ret += ((150.0 * Math.sin((x / 12.0) * PI) + 300.0 * Math.sin((x / 30.0) * PI)) * 2.0) / 3.0
  return ret
}

export function wgs84ToGcj02(lon, lat) {
  if (outOfChina(lon, lat)) return { lon, lat }
  let dLat = transformLat(lon - 105.0, lat - 35.0)
  let dLon = transformLon(lon - 105.0, lat - 35.0)
  const radLat = (lat / 180.0) * PI
  let magic = Math.sin(radLat)
  magic = 1 - EE * magic * magic
  const sqrtMagic = Math.sqrt(magic)
  dLat = (dLat * 180.0) / (((A * (1 - EE)) / (magic * sqrtMagic)) * PI)
  dLon = (dLon * 180.0) / ((A / sqrtMagic) * Math.cos(radLat) * PI)
  return { lon: lon + dLon, lat: lat + dLat }
}

export function gcj02ToWgs84(lon, lat) {
  if (outOfChina(lon, lat)) return { lon, lat }
  let wLon = lon
  let wLat = lat
  for (let i = 0; i < 6; i += 1) {
    const g = wgs84ToGcj02(wLon, wLat)
    const dLon = g.lon - lon
    const dLat = g.lat - lat
    wLon -= dLon
    wLat -= dLat
    if (Math.abs(dLon) < 1e-9 && Math.abs(dLat) < 1e-9) break
  }
  return { lon: wLon, lat: wLat }
}

export function haversineMeters(lon1, lat1, lon2, lat2) {
  const R = 6371000
  const toRad = (deg) => (deg * PI) / 180
  const dLat = toRad(lat2 - lat1)
  const dLon = toRad(lon2 - lon1)
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

export function toMapCoords(lon, lat, coordFlag = 0, targetDatum = 'gcj02') {
  const srcDatum = Number(coordFlag) === 1 ? 'gcj02' : 'wgs84'
  if (srcDatum === targetDatum) {
    return { lon, lat, srcDatum, targetDatum, converted: false, shiftMeters: 0 }
  }
  const out = targetDatum === 'gcj02' ? wgs84ToGcj02(lon, lat) : gcj02ToWgs84(lon, lat)
  return {
    lon: Number(out.lon.toFixed(6)),
    lat: Number(out.lat.toFixed(6)),
    srcDatum,
    targetDatum,
    converted: true,
    shiftMeters: Number(haversineMeters(lon, lat, out.lon, out.lat).toFixed(1))
  }
}

export const MAP_LAYERS = {
  amap_road: {
    id: 'amap_road',
    name: '高德路网',
    datum: 'gcj02',
    tileUrl: (z, x, y) =>
      `https://webrd0${((x + y) & 3) + 1}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x=${x}&y=${y}&z=${z}`
  },
  amap_sat: {
    id: 'amap_sat',
    name: '高德卫星',
    datum: 'gcj02',
    tileUrl: (z, x, y) =>
      `https://webst0${((x + y) & 3) + 1}.is.autonavi.com/appmaptile?style=6&x=${x}&y=${y}&z=${z}`
  },
  osm: {
    id: 'osm',
    name: 'OSM',
    datum: 'wgs84',
    tileUrl: (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`
  },
  grid: {
    id: 'grid',
    name: '离线网格',
    datum: 'wgs84',
    tileUrl: null
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const BJ_OFFSET_SEC = 8 * 3600

function secToBjIso(sec) {
  return new Date((Math.floor(sec) + BJ_OFFSET_SEC) * 1000).toISOString().slice(0, 19)
}

function projectMercator(lon, lat) {
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat))
  const rad = (clampedLat * PI) / 180
  return [
    (lon + 180) / 360,
    (1 - Math.asinh(Math.tan(rad)) / PI) / 2
  ]
}

function measureVisualWidth(str, fontSize = 11.5) {
  let w = 0
  for (const ch of String(str || '')) {
    const code = ch.charCodeAt(0)
    if (code > 255) w += fontSize * 1.02
    else if (ch === ' ') w += fontSize * 0.36
    else w += fontSize * 0.65
  }
  return Math.ceil(w)
}

function clusterMarkers(projected, radiusPx = 28) {
  const selectable = []
  const pins = []
  for (const m of projected) {
    if (m.selectable === false) pins.push(m)
    else selectable.push(m)
  }

  const visited = new Set()
  const groups = []
  for (let i = 0; i < selectable.length; i += 1) {
    if (visited.has(i)) continue
    const cluster = [selectable[i]]
    visited.add(i)
    for (let j = i + 1; j < selectable.length; j += 1) {
      if (visited.has(j)) continue
      const hit = cluster.some((c) => Math.hypot(c.sx - selectable[j].sx, c.sy - selectable[j].sy) <= radiusPx)
      if (hit) {
        cluster.push(selectable[j])
        visited.add(j)
      }
    }
    const cx = cluster.reduce((s, x) => s + x.sx, 0) / cluster.length
    const cy = cluster.reduce((s, x) => s + x.sy, 0) / cluster.length
    groups.push({ items: cluster, sx: cx, sy: cy })
  }
  return { groups, pins }
}

/**
 * 与后端 liveDelta.pickTrajectoryCandidates 同口径的点击轨迹拾取逻辑
 */
function pickTrajectoryCandidates({ tracks, clickX, clickY, mapPoint, hitRadiusPx = 15, maxGapSec = 360 }) {
  const rawHits = []

  for (const tr of tracks || []) {
    if (tr.interactive === false || tr.isContextOnly) continue
    const pts = tr.points || []
    if (!pts.length) continue

    const screenPts = pts.map((p) => {
      const s = mapPoint(p.lon, p.lat, p.coordFlag)
      return { p, x: s.x, y: s.y }
    })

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
          lat: sp.p.lat
        })
      }
    }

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
      const canInterp = u > 0.05 && u < 0.95 && span <= 90 && distM > 5 && impliedKmh <= 140
      if (canInterp) {
        const estT = Math.round(a.p.t + span * u)
        rawHits.push({
          plate: tr.plate,
          color: tr.color,
          tSec: estT,
          tIso: secToBjIso(estT),
          distPx: dist,
          estimated: true,
          basis: `由 ${a.p.localTime.slice(11)} → ${b.p.localTime.slice(11)}（间隔 ${span}s）线性插值`,
          lon: Number((a.p.lon + (b.p.lon - a.p.lon) * u).toFixed(6)),
          lat: Number((a.p.lat + (b.p.lat - a.p.lat) * u).toFixed(6))
        })
      } else {
        const chosen = u < 0.5 ? a.p : b.p
        rawHits.push({
          plate: tr.plate,
          color: tr.color,
          tSec: chosen.t,
          tIso: chosen.localTime,
          distPx: dist,
          estimated: false,
          basis: `吸附至邻近实测点 ${chosen.localTime.slice(11)}（间隔 ${span}s 未插值）`,
          lon: chosen.lon,
          lat: chosen.lat
        })
      }
    }
  }

  if (!rawHits.length) return []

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

export function createFleetMap({
  stageEl,
  tilesEl,
  svgEl,
  pickerEl,
  onSelectPlate,
  onPickTrackCandidate,
  onPickEvent,
  getBadgeAtTime,
  onMetaChange
}) {
  let layerId = 'amap_road'
  let [cx, cy] = projectMercator(114.85, 38.09)
  let zoom = 11
  let width = 900
  let height = 640
  let ox = 0
  let oy = 0
  let scale = 256 * 2 ** zoom

  // 固定地图作业区域（石家庄及周边约 230km × 220km 作业圈，遇真实越界点自动适度外扩，防手滑飘出）
  const MIN_ZOOM = 9
  const MAX_ZOOM = 18
  const DRAG_DEADZONE_PX = 9
  const BASE_BOUNDS = { minLon: 113.5, maxLon: 116.2, minLat: 37.1, maxLat: 39.1 }
  let activeBounds = { ...BASE_BOUNDS }

  let dragState = null
  let movedDuringPointer = false
  let wheelAcc = 0
  let lastWheelZoomAt = 0
  let currentScene = { tracks: [], markers: [], eventMarkers: [], selectedPlate: null }
  let tileErrorCount = 0
  let tileLoadedCount = 0
  let tileWarnedForLayer = false
  const projCache = new WeakMap() // pointObj -> { gcj02?: [mx,my,conv], wgs84?: [mx,my,conv] }

  function clampCenter(nextCx, nextCy) {
    const [minMx, minMy] = projectMercator(activeBounds.minLon, activeBounds.maxLat)
    const [maxMx, maxMy] = projectMercator(activeBounds.maxLon, activeBounds.minLat)
    return [
      Math.max(minMx, Math.min(maxMx, nextCx)),
      Math.max(minMy, Math.min(maxMy, nextCy))
    ]
  }

  function expandBoundsForPoints(points) {
    let minLon = BASE_BOUNDS.minLon
    let maxLon = BASE_BOUNDS.maxLon
    let minLat = BASE_BOUNDS.minLat
    let maxLat = BASE_BOUNDS.maxLat
    for (const p of points || []) {
      if (!Number.isFinite(p?.lon) || !Number.isFinite(p?.lat)) continue
      if (p.lon - 0.25 < minLon) minLon = p.lon - 0.25
      if (p.lon + 0.25 > maxLon) maxLon = p.lon + 0.25
      if (p.lat - 0.25 < minLat) minLat = p.lat - 0.25
      if (p.lat + 0.25 > maxLat) maxLat = p.lat + 0.25
    }
    activeBounds = { minLon, maxLon, minLat, maxLat }
    ;[cx, cy] = clampCenter(cx, cy)
  }

  function layer() {
    return MAP_LAYERS[layerId] || MAP_LAYERS.amap_road
  }

  function mapPoint(lon, lat, coordFlag = 0) {
    const conv = toMapCoords(lon, lat, coordFlag, layer().datum)
    const [mx, my] = projectMercator(conv.lon, conv.lat)
    return { x: mx * scale - ox, y: my * scale - oy, mx, my, conv }
  }

  function mapPointCached(p) {
    const datum = layer().datum
    let byDatum = projCache.get(p)
    if (!byDatum) {
      byDatum = {}
      projCache.set(p, byDatum)
    }
    let cached = byDatum[datum]
    if (!cached) {
      const conv = toMapCoords(p.lon, p.lat, p.coordFlag, datum)
      const [mx, my] = projectMercator(conv.lon, conv.lat)
      cached = { mx, my, conv }
      byDatum[datum] = cached
    }
    return { x: cached.mx * scale - ox, y: cached.my * scale - oy, mx: cached.mx, my: cached.my, conv: cached.conv }
  }

  function createSvg(tag, attrs = {}, parent = svgEl) {
    const el = document.createElementNS(SVG_NS, tag)
    for (const [k, v] of Object.entries(attrs)) {
      if (v != null) el.setAttribute(k, String(v))
    }
    parent.appendChild(el)
    return el
  }

  function hideOverlapPicker() {
    pickerEl.classList.add('hidden')
    pickerEl.replaceChildren()
  }

  function showPickerPopover(screenX, screenY, titleText, options) {
    pickerEl.replaceChildren()
    const head = document.createElement('div')
    head.className = 'overlap-picker-head'
    const title = document.createElement('span')
    title.textContent = titleText
    const closeBtn = document.createElement('button')
    closeBtn.className = 'overlap-picker-close'
    closeBtn.innerHTML =
      '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>'
    closeBtn.onclick = hideOverlapPicker
    head.append(title, closeBtn)
    pickerEl.appendChild(head)

    for (const opt of options) {
      const btn = document.createElement('button')
      btn.className = 'overlap-option' + (opt.active ? ' active' : '')
      const left = document.createElement('div')
      left.className = 'overlap-option-left'
      const dot = document.createElement('span')
      dot.className = 'car-swatch'
      dot.style.setProperty('--car-ink', opt.color || '#1d6fd8')
      const txtWrap = document.createElement('div')
      const primary = document.createElement('div')
      primary.className = 'overlap-option-plate'
      primary.textContent = opt.primary
      const sub = document.createElement('div')
      sub.className = 'overlap-option-sub'
      sub.textContent = opt.sub || ''
      txtWrap.append(primary, sub)
      left.append(dot, txtWrap)

      const right = document.createElement('span')
      right.className = 'overlap-option-right'
      right.textContent = opt.badge || ''
      btn.append(left, right)
      btn.onclick = () => {
        hideOverlapPicker()
        opt.onPick()
      }
      pickerEl.appendChild(btn)
    }

    const estH = 44 + Math.min(options.length, 6) * 46
    const leftPos = Math.min(Math.max(12, screenX + 18), Math.max(12, width - 285))
    const topPos = Math.min(Math.max(58, screenY - 20), Math.max(58, height - estH - 16))
    pickerEl.style.left = `${leftPos}px`
    pickerEl.style.top = `${topPos}px`
    pickerEl.style.maxHeight = `${Math.max(180, height - 80)}px`
    pickerEl.style.overflowY = 'auto'
    pickerEl.classList.remove('hidden')
  }

  function showOverlapVehicles(screenX, screenY, candidates) {
    showPickerPopover(
      screenX,
      screenY,
      `同区域 ${candidates.length} 辆车 · 请选择`,
      candidates.map((m) => ({
        color: m.color,
        primary: m.plate,
        sub: m.subLabel || '',
        badge: m.badge || '',
        active: m.plate === currentScene.selectedPlate,
        onPick: () => onSelectPlate && onSelectPlate(m.plate)
      }))
    )
  }

  function handleTrackClick(screenX, screenY) {
    const candidates = pickTrajectoryCandidates({
      tracks: currentScene.tracks,
      clickX: screenX,
      clickY: screenY,
      mapPoint: (lon, lat, coordFlag) => mapPoint(lon, lat, coordFlag),
      hitRadiusPx: 15,
      maxGapSec: 360
    })
    if (!candidates.length) return false

    // 若唯一命中且非停留区间，直接切至该车该时刻；若是停留区间或有多个候选（多车重叠/重复经过），展开选择器
    if (candidates.length === 1 && candidates[0].kind === 'pass') {
      hideOverlapPicker()
      if (onPickTrackCandidate) onPickTrackCandidate(candidates[0])
      return true
    }

    // 单个停留区间也允许用户在“停留开始”与“停留结束”或直接选区间之间切换，明确可见
    const items = []
    for (const c of candidates) {
      if (c.kind === 'stay' && candidates.length === 1) {
        items.push({
          color: c.color,
          primary: `${c.plate} · 停留起点 ${c.startIso.slice(11)}`,
          sub: `停留约 ${Math.round(c.durationSec / 60)} 分钟（至 ${c.endIso.slice(11)}）`,
          badge: getBadgeAtTime ? getBadgeAtTime(c.plate, c.startSec) : '',
          active: false,
          onPick: () =>
            onPickTrackCandidate &&
            onPickTrackCandidate({ ...c, tSec: c.startSec, tIso: c.startIso, basis: `停留起点 ${c.startIso.slice(11)}（整段 ${c.startIso.slice(11)}–${c.endIso.slice(11)}）` })
        })
        items.push({
          color: c.color,
          primary: `${c.plate} · 停留终点 ${c.endIso.slice(11)}`,
          sub: `停留约 ${Math.round(c.durationSec / 60)} 分钟（自 ${c.startIso.slice(11)}）`,
          badge: getBadgeAtTime ? getBadgeAtTime(c.plate, c.endSec) : '',
          active: false,
          onPick: () =>
            onPickTrackCandidate &&
            onPickTrackCandidate({ ...c, tSec: c.endSec, tIso: c.endIso, basis: `停留终点 ${c.endIso.slice(11)}（整段 ${c.startIso.slice(11)}–${c.endIso.slice(11)}）` })
        })
      } else {
        items.push({
          color: c.color,
          primary:
            c.kind === 'stay'
              ? `${c.plate} · ${c.startIso.slice(11)}–${c.endIso.slice(11)}`
              : `${c.plate} · ${c.tIso.slice(11)}${c.estimated ? ' (估)' : ''}`,
          sub: c.basis,
          badge: getBadgeAtTime ? getBadgeAtTime(c.plate, c.tSec) : '',
          active: c.plate === currentScene.selectedPlate,
          onPick: () => onPickTrackCandidate && onPickTrackCandidate(c)
        })
      }
    }

    showPickerPopover(
      screenX,
      screenY,
      candidates.length > 1 ? `命中 ${candidates.length} 个经过/停留记录` : `${candidates[0].plate} 停留区间 · 选择查看时刻`,
      items
    )
    return true
  }

  function drawTiles() {
    const cfg = layer()
    if (!cfg.tileUrl) {
      tilesEl.replaceChildren()
      return
    }
    const maxTile = 2 ** zoom
    const keep = new Set()
    const xStart = Math.floor(ox / 256)
    const xEnd = Math.floor((ox + width) / 256)
    const yStart = Math.floor(oy / 256)
    const yEnd = Math.floor((oy + height) / 256)

    for (let tx = xStart; tx <= xEnd; tx += 1) {
      for (let ty = yStart; ty <= yEnd; ty += 1) {
        if (ty < 0 || ty >= maxTile) continue
        const wx = ((tx % maxTile) + maxTile) % maxTile
        const id = `tile_${layerId}_${zoom}_${tx}_${ty}`
        keep.add(id)
        let img = tilesEl.querySelector(`#${id}`)
        if (!img) {
          img = document.createElement('img')
          img.id = id
          img.alt = ''
          img.draggable = false
          img.referrerPolicy = 'no-referrer'
          img.onload = () => {
            tileLoadedCount += 1
          }
          img.onerror = () => {
            img.style.display = 'none'
            tileErrorCount += 1
            if (!tileWarnedForLayer && tileErrorCount >= 4 && tileLoadedCount === 0 && onMetaChange) {
              tileWarnedForLayer = true
              const cfgNow = layer()
              onMetaChange({
                zoom,
                coordDesc: `${cfgNow.name} (${cfgNow.datum.toUpperCase()})`,
                tileErrorCount,
                tileLoadedCount,
                layerId
              })
            }
          }
          img.src = cfg.tileUrl(zoom, wx, ty)
          tilesEl.appendChild(img)
        }
        img.style.cssText = `position:absolute;width:256px;height:256px;left:${tx * 256 - ox}px;top:${ty * 256 - oy}px;`
      }
    }
    for (const child of [...tilesEl.children]) {
      if (!keep.has(child.id)) child.remove()
    }
  }

  // 沿行驶方向右侧法向量施加屏幕空间车道偏移（中国靠右行驶：去程与返程自动形成平行双车道，彻底消除箭头重合）
  function offsetPolylineRight(rawSeg, offsetPx) {
    if (!Array.isArray(rawSeg) || rawSeg.length < 2) return rawSeg || []
    // 先过滤停放微抖点（< 2.2px），避免静止 GPS 漂移导致法向量旋转打结
    const pts = [rawSeg[0]]
    for (let i = 1; i < rawSeg.length - 1; i += 1) {
      const prev = pts[pts.length - 1]
      if (Math.hypot(rawSeg[i].x - prev.x, rawSeg[i].y - prev.y) >= 2.2) {
        pts.push(rawSeg[i])
      }
    }
    const last = rawSeg[rawSeg.length - 1]
    if (Math.hypot(last.x - pts[pts.length - 1].x, last.y - pts[pts.length - 1].y) >= 0.8) {
      pts.push(last)
    }
    if (pts.length < 2 || !offsetPx) return pts

    const normals = []
    for (let i = 0; i < pts.length - 1; i += 1) {
      const dx = pts[i + 1].x - pts[i].x
      const dy = pts[i + 1].y - pts[i].y
      const len = Math.hypot(dx, dy) || 1
      // 屏幕坐标（x 向右、y 向下）：前进向量 (dx, dy) 的右侧法向量为 (-dy, dx)
      normals.push({ x: -dy / len, y: dx / len, tx: dx / len, ty: dy / len })
    }

    const out = []
    out.push({ x: pts[0].x + normals[0].x * offsetPx, y: pts[0].y + normals[0].y * offsetPx })

    for (let i = 1; i < pts.length - 1; i += 1) {
      const n1 = normals[i - 1]
      const n2 = normals[i]
      const dot = n1.x * n2.x + n1.y * n2.y
      if (dot < -0.55) {
        // 厂区掉头（近 180° 折返）：插入平滑过渡弧，绝不产生尖刺
        out.push({ x: pts[i].x + n1.x * offsetPx, y: pts[i].y + n1.y * offsetPx })
        out.push({ x: pts[i].x + n1.tx * offsetPx * 0.75, y: pts[i].y + n1.ty * offsetPx * 0.75 })
        out.push({ x: pts[i].x + n2.x * offsetPx, y: pts[i].y + n2.y * offsetPx })
      } else {
        const bx = n1.x + n2.x
        const by = n1.y + n2.y
        const bLen = Math.hypot(bx, by) || 1
        const ux = bx / bLen
        const uy = by / bLen
        const cosHalf = ux * n1.x + uy * n1.y
        const miter = Math.min(1.6, 1 / Math.max(0.5, cosHalf))
        out.push({ x: pts[i].x + ux * offsetPx * miter, y: pts[i].y + uy * offsetPx * miter })
      }
    }

    const nLast = normals[normals.length - 1]
    const pLast = pts[pts.length - 1]
    out.push({ x: pLast.x + nLast.x * offsetPx, y: pLast.y + nLast.y * offsetPx })
    return out
  }

  function segmentsToSvgPath(segments) {
    const parts = []
    for (const seg of segments) {
      if (!seg || seg.length < 2) continue
      parts.push(`M${seg[0].x.toFixed(1)} ${seg[0].y.toFixed(1)}`)
      for (let i = 1; i < seg.length; i += 1) {
        parts.push(`L${seg[i].x.toFixed(1)} ${seg[i].y.toFixed(1)}`)
      }
    }
    return parts.join(' ')
  }

  // 在连续已行驶折线上按固定像素间距放置方向箭头（绘制在分道偏移后的折线上，去返程彻底分离）
  function drawDirectionArrows(screenSeg, color, opacity, arrowLayer, spacingPx = 96) {
    if (screenSeg.length < 2) return
    let acc = Math.round(spacingPx * 0.45)
    for (let i = 1; i < screenSeg.length; i += 1) {
      const a = screenSeg[i - 1]
      const b = screenSeg[i]
      const dx = b.x - a.x
      const dy = b.y - a.y
      const segLen = Math.hypot(dx, dy)
      if (segLen < 8) continue
      let walked = 0
      while (acc + (segLen - walked) >= spacingPx) {
        const step = spacingPx - acc
        walked += step
        const ratio = walked / segLen
        const ax = a.x + dx * ratio
        const ay = a.y + dy * ratio
        const angle = (Math.atan2(dy, dx) * 180) / PI
        createSvg('path', {
          d: 'M-3.5 -2.7 L3.2 0 L-3.5 2.7',
          fill: 'none',
          stroke: '#ffffff',
          'stroke-width': 2.5,
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          opacity,
          transform: `translate(${ax.toFixed(1)} ${ay.toFixed(1)}) rotate(${angle.toFixed(1)})`
        }, arrowLayer)
        createSvg('path', {
          d: 'M-3.5 -2.7 L3.2 0 L-3.5 2.7',
          fill: 'none',
          stroke: color,
          'stroke-width': 1.5,
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          opacity,
          transform: `translate(${ax.toFixed(1)} ${ay.toFixed(1)}) rotate(${angle.toFixed(1)})`
        }, arrowLayer)
        acc = 0
      }
      acc += segLen - walked
    }
  }

  function render() {
    width = stageEl.clientWidth || 900
    height = stageEl.clientHeight || 640
    scale = 256 * 2 ** zoom
    ox = Math.round(cx * scale - width / 2)
    oy = Math.round(cy * scale - height / 2)

    drawTiles()
    svgEl.replaceChildren()

    const defs = createSvg('defs')
    const filter = createSvg('filter', { id: 'tagShadow', x: '-15%', y: '-15%', width: '130%', height: '150%' }, defs)
    createSvg('feDropShadow', { dx: 0, dy: 2, stdDeviation: 2.5, 'flood-color': '#0f172a', 'flood-opacity': 0.14 }, filter)

    const contextLayer = createSvg('g', { class: 'layer-context' })
    const trackLayer = createSvg('g', { class: 'layer-tracks' })
    const arrowLayer = createSvg('g', { class: 'layer-arrows', 'pointer-events': 'none' })
    const startLayer = createSvg('g', { class: 'layer-starts' })
    const stationLayer = createSvg('g', { class: 'layer-station' })
    const eventLayer = createSvg('g', { class: 'layer-events' })
    const markerLayer = createSvg('g', { class: 'layer-markers' })
    const labelLayer = createSvg('g', { class: 'layer-labels' })

    let sampleConv = null

    // 先画淡灰底轨和未选中车/旧趟次，再画选中车最新或聚焦趟次（确保核心路线在最上层）
    const orderedTracks = [...(currentScene.tracks || [])].sort((a, b) => {
      const aRank = a.zRank ?? (a.isContextOnly ? 0 : a.plate === currentScene.selectedPlate ? 3 : 2)
      const bRank = b.zRank ?? (b.isContextOnly ? 0 : b.plate === currentScene.selectedPlate ? 3 : 2)
      return aRank - bRank
    })

    for (const tr of orderedTracks) {
      const pts = tr.points || []
      if (!pts.length) continue
      const isSelected = Boolean(tr.plate && tr.plate === currentScene.selectedPlate)
      const color = tr.isContextOnly ? '#98a2b3' : (tr.color || '#1d6fd8')
      const maxGap = tr.maxGapSec || 360
      const cutoff = tr.activeUntilSec
      const laneOffsetPx = tr.laneOffsetPx != null ? tr.laneOffsetPx : (tr.isContextOnly ? 0 : 3.2)

      const futureD = []
      const gapD = []
      const hitD = []
      const activeSegments = []
      let curActiveSeg = []
      let prev = null
      let lastDrawnActive = null
      let lastDrawnFuture = null
      let lastDrawnHit = null
      const minStepPx = pts.length > 400 ? 1.6 : 0

      for (let idx = 0; idx < pts.length; idx += 1) {
        const p = pts[idx]
        const isLastPt = idx === pts.length - 1
        const pt = mapPointCached(p)
        if (!sampleConv) sampleConv = pt.conv
        const isPast = cutoff == null || p.t <= cutoff
        const cmd = `${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`

        if (!prev) {
          if (isPast) {
            curActiveSeg = [{ x: pt.x, y: pt.y }]
            lastDrawnActive = pt
          } else {
            futureD.push(`M${cmd}`)
            lastDrawnFuture = pt
          }
          hitD.push(`M${cmd}`)
          lastDrawnHit = pt
        } else {
          const isGap = p.t - prev.t > maxGap
          if (isGap) {
            gapD.push(`M${prev.x.toFixed(1)} ${prev.y.toFixed(1)} L${cmd}`)
            if (curActiveSeg.length > 1) activeSegments.push(curActiveSeg)
            curActiveSeg = isPast ? [{ x: pt.x, y: pt.y }] : []
            if (isPast) {
              lastDrawnActive = pt
            } else {
              futureD.push(`M${cmd}`)
              lastDrawnFuture = pt
            }
            hitD.push(`M${cmd}`)
            lastDrawnHit = pt
          } else {
            const nextPt = !isLastPt ? pts[idx + 1] : null
            const nextIsGap = nextPt ? nextPt.t - p.t > maxGap : false
            const isBoundary = isLastPt || nextIsGap || (prev.isPast !== isPast)

            if (isBoundary || !lastDrawnHit || Math.hypot(pt.x - lastDrawnHit.x, pt.y - lastDrawnHit.y) >= minStepPx) {
              hitD.push(`L${cmd}`)
              lastDrawnHit = pt
            }
            if (isPast) {
              if (isBoundary || !lastDrawnActive || Math.hypot(pt.x - lastDrawnActive.x, pt.y - lastDrawnActive.y) >= minStepPx) {
                curActiveSeg.push({ x: pt.x, y: pt.y })
                lastDrawnActive = pt
              }
            } else {
              if (prev.isPast) {
                futureD.push(`M${prev.x.toFixed(1)} ${prev.y.toFixed(1)} L${cmd}`)
                lastDrawnFuture = pt
              } else if (isBoundary || !lastDrawnFuture || Math.hypot(pt.x - lastDrawnFuture.x, pt.y - lastDrawnFuture.y) >= minStepPx) {
                futureD.push(`L${cmd}`)
                lastDrawnFuture = pt
              }
            }
          }
        }
        prev = { x: pt.x, y: pt.y, t: p.t, isPast }
      }
      if (curActiveSeg.length > 1) activeSegments.push(curActiveSeg)

      // 如有当前估算插值点，延伸高亮轨迹到车标当前位置
      if (tr.headPoint && curActiveSeg.length) {
        const hp = mapPoint(tr.headPoint.lon, tr.headPoint.lat, tr.headPoint.coordFlag)
        curActiveSeg.push({ x: hp.x, y: hp.y })
      }

      // 应用右侧车道偏移，让同路段去程与返程自动形成清晰平行双轨
      const renderedSegments = activeSegments.map((seg) => offsetPolylineRight(seg, laneOffsetPx))
      const activePathD = segmentsToSvgPath(renderedSegments)

      const targetGroup = tr.isContextOnly ? contextLayer : trackLayer

      // 1. 未来路段（回看态极淡细虚线，避免误认已经驶过）
      if (futureD.length && !tr.isContextOnly) {
        createSvg('path', {
          d: futureD.join(' '),
          fill: 'none',
          stroke: color,
          'stroke-width': isSelected ? 1.8 : 1.3,
          'stroke-dasharray': '2 5',
          'stroke-linecap': 'round',
          opacity: isSelected ? 0.24 : 0.12,
          'pointer-events': 'none'
        }, targetGroup)
      }

      // 2. 长缺口虚线（仅指示 >6m 定位断点，不参与点击拾取）
      if (gapD.length) {
        createSvg('path', {
          d: gapD.join(' '),
          fill: 'none',
          stroke: color,
          'stroke-width': tr.isContextOnly ? 1.4 : (isSelected ? 2 : 1.6),
          'stroke-dasharray': '4 6',
          opacity: tr.isContextOnly ? 0.3 : (isSelected ? 0.62 : 0.45),
          'pointer-events': 'none'
        }, targetGroup)
      }

      // 3. 已行驶有效路线（全部车辆实线清晰呈现，支持趟次分层高亮）
      if (activePathD) {
        const strokeW = tr.strokeWidthOverride ?? (tr.isContextOnly ? 2.2 : (isSelected ? 3.5 : 2.7))
        const mainOp = tr.opacityOverride ?? (tr.isContextOnly ? 0.34 : (isSelected ? 0.98 : 0.92))
        if (!tr.isContextOnly && mainOp >= 0.7) {
          createSvg('path', {
            d: activePathD,
            fill: 'none',
            stroke: '#ffffff',
            'stroke-width': strokeW + 2.2,
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
            opacity: isSelected ? 0.9 : 0.72,
            'pointer-events': 'none'
          }, targetGroup)
        }
        createSvg('path', {
          d: activePathD,
          fill: 'none',
          stroke: color,
          'stroke-width': strokeW,
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          opacity: mainOp,
          'pointer-events': 'none'
        }, targetGroup)
      }

      // 4. 沿线方向箭头（绘制在右侧分道后的折线上，去返程箭头彻底分离）
      if (tr.showArrows !== false && !tr.isContextOnly) {
        const arrowOpacity = tr.arrowOpacityOverride ?? (isSelected || tr.forceHighlight ? 0.96 : 0.85)
        const arrowSpacing = tr.arrowSpacingPx || 96
        for (const seg of renderedSegments) {
          drawDirectionArrows(seg, color, arrowOpacity, arrowLayer, arrowSpacing)
        }
      }

      // 5. 15px 透明轨迹点击热区（视觉指针提示；点击统一由 pointerup 无漂移拾取，避免重复触发与微抖偏移）
      if (hitD.length && tr.interactive !== false && !tr.isContextOnly) {
        createSvg('path', {
          d: hitD.join(' '),
          fill: 'none',
          stroke: 'transparent',
          'stroke-width': 15,
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          style: 'cursor:pointer'
        }, targetGroup)
      }

      // 6. 已知起点小环标（明确：仅代表已知轨迹首点，不等同于实际出发地）
      if (tr.startPoint && !tr.isContextOnly) {
        const sp = mapPoint(tr.startPoint.lon, tr.startPoint.lat, tr.startPoint.coordFlag)
        const sg = createSvg('g', {
          transform: `translate(${sp.x.toFixed(1)} ${sp.y.toFixed(1)})`,
          style: 'cursor:pointer',
          opacity: isSelected ? 1 : 0.92
        }, startLayer)
        createSvg('title', {}, sg).textContent = `${tr.plate} 已知轨迹首点 ${tr.startPoint.localTime.replace('T', ' ')}（仅代表已知起点，之前可能无 GPS）`
        createSvg('circle', { r: isSelected ? 6.5 : 4.5, fill: '#ffffff', stroke: color, 'stroke-width': 2 }, sg)
        if (isSelected) {
          const st = createSvg('text', {
            x: 0,
            y: 3.3,
            'text-anchor': 'middle',
            fill: color,
            'font-size': 8.5,
            'font-weight': 700
          }, sg)
          st.textContent = '起'
        }
        sg.addEventListener('click', (ev) => {
          ev.stopPropagation()
          if (onPickTrackCandidate) {
            onPickTrackCandidate({
              plate: tr.plate,
              color,
              kind: 'pass',
              tSec: tr.startPoint.t,
              tIso: tr.startPoint.localTime,
              estimated: false,
              basis: `今日已知首个有效定位点 ${tr.startPoint.localTime.slice(11)}（不代表实际出发地）`
            })
          }
        })
      }
    }

    // 7. 沿线业务事件节点（聚合同坐标/极近的多笔事件，点击可查看时间、单号、客户、增减瓶号和前后数量）
    const projected = (currentScene.markers || []).map((m) => {
      const pt = mapPoint(m.lon, m.lat, m.coordFlag)
      if (!sampleConv) sampleConv = pt.conv
      return { ...m, sx: pt.x, sy: pt.y, conv: pt.conv }
    })

    const placedBoxes = []
    const evProjected = (currentScene.eventMarkers || []).map((em) => {
      const pt = mapPoint(em.lon, em.lat, em.coordFlag)
      return { ...em, sx: pt.x, sy: pt.y }
    })
    const evVisited = new Set()
    for (let i = 0; i < evProjected.length; i += 1) {
      if (evVisited.has(i)) continue
      const group = [evProjected[i]]
      evVisited.add(i)
      for (let j = i + 1; j < evProjected.length; j += 1) {
        if (evVisited.has(j)) continue
        if (Math.hypot(evProjected[i].sx - evProjected[j].sx, evProjected[i].sy - evProjected[j].sy) <= 18) {
          group.push(evProjected[j])
          evVisited.add(j)
        }
      }
      const gx = group.reduce((s, e) => s + e.sx, 0) / group.length
      const gy = group.reduce((s, e) => s + e.sy, 0) / group.length
      const primary = group.find(e => e.plate === currentScene.selectedPlate) || group[0]
      const isSelected = primary.plate === currentScene.selectedPlate
      const estimated = group.some(e => e.event.projection?.estimated)
      const hasBackfill = estimated || group.some(e => e.event.isBackfill)
      const ink = hasBackfill ? '#a45b08' : primary.color
      const { tag, title: popoverTitle } = summarizeMapCluster(
        group.length === 1 ? [primary] : group
      )
      const w = 12 + tag.length * 10
      // 为车辆图标留出点击空间，用引线指向实际点位。
      const blocked = (x, y) => projected.some(m => Math.abs(x - m.sx) < w / 2 + 18 && Math.abs(y - m.sy) < 28)
        || placedBoxes.some(b => Math.abs(x - b.x) < (w + b.w) / 2 + 2 && Math.abs(y - b.y) < 22)
      const dy = [0, 32, -32, 56, -56, 80, -80].find(d => gy + d > 10 && gy + d < height - 10 && !blocked(gx, gy + d)) || 0
      if (dy) createSvg('line', { x1: gx, y1: gy, x2: gx, y2: gy + dy, stroke: ink, 'pointer-events': 'none' }, eventLayer)
      placedBoxes.push({ x: gx, y: gy + dy, w, h: 20 })
      const eg = createSvg('g', {
        transform: `translate(${gx.toFixed(1)} ${(gy + dy).toFixed(1)})`,
        style: 'cursor:pointer',
        opacity: isSelected ? 1 : 0.92
      }, eventLayer)
      createSvg('title', {}, eg).textContent = group.map(e => e.tooltip).join('\n')
      createSvg('rect', {
        x: -w / 2, y: -10, width: w, height: 20, rx: 5,
        fill: hasBackfill ? '#fff7e6' : '#fff', stroke: ink,
        'stroke-width': isSelected ? 2 : 1.4, filter: 'url(#tagShadow)'
      }, eg)
      createSvg('text', {
        x: 0, y: 3.5, 'text-anchor': 'middle', fill: ink,
        'font-size': 10, 'font-weight': 700
      }, eg).textContent = tag

      eg.addEventListener('click', (ev) => {
        ev.stopPropagation()
        if (group.length === 1) {
          hideOverlapPicker()
          if (onPickEvent) onPickEvent(group[0].event)
          return
        }
        showPickerPopover(
          gx,
          gy,
          popoverTitle,
          group.map((item) => ({
            color: item.color,
            primary: `${item.plate} #${item.event.refs || item.event.rev} ${item.event.opSummary}`,
            sub: `${item.event.atIso.slice(5).replace('T', ' ')} · ${item.placeName} · ${item.event.detail || item.event.numbers.join('、')}`,
            badge: item.event.summary || `${item.event.numbers.length}瓶`,
            active: item.plate === currentScene.selectedPlate,
            onPick: () => onPickEvent && onPickEvent(item.event)
          }))
        )
      })
    }

    // 8. 车辆最新/当前位置节点与智能聚簇
    const { groups, pins } = clusterMarkers(projected, 28)

    groups.sort((a, b) => {
      const aHas = a.items.some((x) => x.plate === currentScene.selectedPlate) ? 1 : 0
      const bHas = b.items.some((x) => x.plate === currentScene.selectedPlate) ? 1 : 0
      return aHas - bHas
    })

    function placeLabelBox(anchorX, anchorY, boxW, boxH) {
      const preferRight = anchorX + boxW + 20 < width
      const dx = preferRight ? 15 : -boxW - 15
      let dy = -boxH / 2
      const candidates = [-boxH / 2, -boxH - 8, 12, -boxH * 2 - 12, boxH + 16]
      for (const off of candidates) {
        const lx = anchorX + dx
        const ly = anchorY + off
        if (ly < 54 || ly + boxH > height - 40) continue
        const hit = placedBoxes.some((b) => Math.abs(b.x - lx) < (b.w + boxW) / 2 + 4 && Math.abs(b.y - ly) < (b.h + boxH) / 2 + 4)
        if (!hit) {
          dy = off
          break
        }
      }
      placedBoxes.push({ x: anchorX + dx, y: anchorY + dy, w: boxW, h: boxH })
      return { x: anchorX + dx, y: anchorY + dy, isLeft: dx < 0 }
    }

    for (const grp of groups) {
      if (grp.items.length === 1) {
        const m = grp.items[0]
        const isSelected = m.plate === currentScene.selectedPlate
        const color = m.color || '#1d6fd8'
        const onClick = (ev) => {
          ev.stopPropagation()
          hideOverlapPicker()
          if (onSelectPlate && m.plate) onSelectPlate(m.plate)
        }

        const g = createSvg('g', {
          transform: `translate(${m.sx.toFixed(1)} ${m.sy.toFixed(1)})`,
          style: 'cursor:pointer',
          role: 'button',
          tabindex: 0,
          'aria-label': m.label || m.plate
        }, markerLayer)
        g.addEventListener('click', onClick)
        g.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault()
            onClick(ev)
          }
        })

        if (isSelected) {
          createSvg('circle', { r: 14, fill: color, opacity: 0.18 }, g)
        }
        createSvg('circle', {
          r: isSelected ? 8 : 6.5,
          fill: color,
          stroke: '#ffffff',
          'stroke-width': 2.5,
          opacity: m.interrupted ? 0.6 : 1
        }, g)

        const textStr = m.label || m.plate
        const subLine = m.timeTag || ''
        const hasSub = Boolean(subLine && isSelected)
        const mainW = measureVisualWidth(textStr, 11.5)
        const subW = hasSub ? measureVisualWidth(subLine, 10) : 0
        const boxW = Math.max(114, Math.max(mainW, subW) + 34)
        const boxH = hasSub ? 38 : 26
        const pos = placeLabelBox(m.sx, m.sy, boxW, boxH)

        const lg = createSvg('g', { style: 'cursor:pointer' }, labelLayer)
        lg.addEventListener('click', onClick)

        createSvg('line', {
          x1: m.sx.toFixed(1),
          y1: m.sy.toFixed(1),
          x2: (pos.isLeft ? pos.x + boxW : pos.x).toFixed(1),
          y2: (pos.y + boxH / 2).toFixed(1),
          stroke: isSelected ? '#182230' : '#94a3b8',
          'stroke-width': isSelected ? 1.5 : 1.1
        }, lg)

        createSvg('rect', {
          x: pos.x.toFixed(1),
          y: pos.y.toFixed(1),
          width: boxW,
          height: boxH,
          rx: 6,
          fill: isSelected ? '#182230' : '#ffffff',
          stroke: isSelected ? '#182230' : '#d0d5dd',
          'stroke-width': 1,
          filter: 'url(#tagShadow)'
        }, lg)

        createSvg('circle', {
          cx: (pos.x + 11).toFixed(1),
          cy: (pos.y + (hasSub ? 13 : boxH / 2)).toFixed(1),
          r: 3.5,
          fill: color
        }, lg)

        const tEl = createSvg('text', {
          x: (pos.x + 20).toFixed(1),
          y: (pos.y + 17).toFixed(1),
          fill: isSelected ? '#ffffff' : '#111827',
          'font-size': 11.5,
          'font-weight': 600,
          'font-family': 'var(--font-mono)'
        }, lg)
        tEl.textContent = textStr

        if (hasSub) {
          const sEl = createSvg('text', {
            x: (pos.x + 20).toFixed(1),
            y: (pos.y + 31).toFixed(1),
            fill: '#cbd5e1',
            'font-size': 10,
            'font-family': 'var(--font-mono)'
          }, lg)
          sEl.textContent = subLine
        }
      } else {
        const selectedItem = grp.items.find((x) => x.plate === currentScene.selectedPlate)
        const activeColor = selectedItem ? selectedItem.color : '#182230'
        const onClick = (ev) => {
          ev.stopPropagation()
          showOverlapVehicles(grp.sx, grp.sy, grp.items)
        }

        const g = createSvg('g', {
          transform: `translate(${grp.sx.toFixed(1)} ${grp.sy.toFixed(1)})`,
          style: 'cursor:pointer',
          role: 'button',
          tabindex: 0,
          'aria-label': `同区域 ${grp.items.length} 辆车，点击选择`
        }, markerLayer)
        g.addEventListener('click', onClick)
        g.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault()
            onClick(ev)
          }
        })

        createSvg('circle', { r: 17, fill: activeColor, opacity: 0.14 }, g)
        createSvg('circle', { r: 12, fill: '#182230', stroke: '#ffffff', 'stroke-width': 2.5 }, g)
        const cnt = createSvg('text', {
          x: 0,
          y: 4,
          'text-anchor': 'middle',
          fill: '#ffffff',
          'font-size': 11.5,
          'font-weight': 700,
          'font-family': 'var(--font-mono)'
        }, g)
        cnt.textContent = String(grp.items.length)

        const summaryLabel = selectedItem
          ? `${selectedItem.plate} ${selectedItem.badge || ''} · 等${grp.items.length}车`
          : `${grp.items.length} 辆车停靠 · 点击选车`
        const dotCount = Math.min(grp.items.length, 4)
        const textOffset = 14 + dotCount * 6 + 6
        const boxW = Math.max(156, textOffset + measureVisualWidth(summaryLabel, 11.5) + 14)
        const boxH = 28
        const pos = placeLabelBox(grp.sx, grp.sy, boxW, boxH)

        const lg = createSvg('g', { style: 'cursor:pointer' }, labelLayer)
        lg.addEventListener('click', onClick)

        createSvg('line', {
          x1: grp.sx.toFixed(1),
          y1: grp.sy.toFixed(1),
          x2: (pos.isLeft ? pos.x + boxW : pos.x).toFixed(1),
          y2: (pos.y + boxH / 2).toFixed(1),
          stroke: '#182230',
          'stroke-width': 1.3
        }, lg)

        createSvg('rect', {
          x: pos.x.toFixed(1),
          y: pos.y.toFixed(1),
          width: boxW,
          height: boxH,
          rx: 6,
          fill: selectedItem ? '#182230' : '#ffffff',
          stroke: selectedItem ? '#182230' : '#c5cdd8',
          'stroke-width': 1,
          filter: 'url(#tagShadow)'
        }, lg)

        grp.items.slice(0, 4).forEach((item, idx) => {
          createSvg('circle', {
            cx: (pos.x + 11 + idx * 6).toFixed(1),
            cy: (pos.y + boxH / 2).toFixed(1),
            r: 3,
            fill: item.color,
            stroke: selectedItem ? '#182230' : '#ffffff',
            'stroke-width': 1
          }, lg)
        })

        const tEl = createSvg('text', {
          x: (pos.x + textOffset).toFixed(1),
          y: (pos.y + 18).toFixed(1),
          fill: selectedItem ? '#ffffff' : '#111827',
          'font-size': 11.5,
          'font-weight': 600
        }, lg)
        tEl.textContent = summaryLabel
      }
    }

    // 9. 非车标参考点（瓶号上车/下车节点、交付参考点）
    for (const p of pins) {
      const color = p.color || '#0e6ba8'
      const g = createSvg('g', { transform: `translate(${p.sx.toFixed(1)} ${p.sy.toFixed(1)})` }, markerLayer)
      createSvg('circle', { r: 6.5, fill: color, stroke: '#ffffff', 'stroke-width': 2.2 }, g)

      const textStr = p.label || ''
      if (textStr) {
        const boxW = Math.max(96, measureVisualWidth(textStr, 11) + 20)
        const boxH = 24
        const pos = placeLabelBox(p.sx, p.sy, boxW, boxH)
        const lg = createSvg('g', {}, labelLayer)
        createSvg('line', {
          x1: p.sx.toFixed(1),
          y1: p.sy.toFixed(1),
          x2: (pos.isLeft ? pos.x + boxW : pos.x).toFixed(1),
          y2: (pos.y + boxH / 2).toFixed(1),
          stroke: color,
          'stroke-width': 1.2
        }, lg)
        createSvg('rect', {
          x: pos.x.toFixed(1),
          y: pos.y.toFixed(1),
          width: boxW,
          height: boxH,
          rx: 5,
          fill: '#ffffff',
          stroke: color,
          'stroke-width': 1,
          filter: 'url(#tagShadow)'
        }, lg)
        const tEl = createSvg('text', {
          x: (pos.x + 9).toFixed(1),
          y: (pos.y + 15.5).toFixed(1),
          fill: '#111827',
          'font-size': 11,
          'font-weight': 600
        }, lg)
        tEl.textContent = textStr
      }
    }

    // 9.5 厂站基准地标（无极县新拓能源开发有限公司东丰庄加气站）
    const stInfo = currentScene.station || {
      name: '无极县新拓能源开发有限公司东丰庄加气站',
      shortName: '东丰庄加气站',
      lon: 114.9075,
      lat: 38.1257,
      enterRadiusM: 260
    }
    if (stInfo && Number.isFinite(stInfo.lon) && Number.isFinite(stInfo.lat)) {
      const sp = mapPoint(stInfo.lon, stInfo.lat, 0)
      if (zoom >= 13) {
        const metersPerPx = (156543.03392 * Math.cos((stInfo.lat * PI) / 180)) / 2 ** zoom
        const ringR = Math.max(12, Math.min(240, (stInfo.enterRadiusM || 260) / metersPerPx))
        createSvg('circle', {
          cx: sp.x.toFixed(1),
          cy: sp.y.toFixed(1),
          r: ringR.toFixed(1),
          fill: '#0f172a',
          'fill-opacity': 0.035,
          stroke: '#0f172a',
          'stroke-width': 1.1,
          'stroke-dasharray': '4 4',
          opacity: 0.3,
          'pointer-events': 'none'
        }, stationLayer)
      }

      const stGroup = createSvg('g', {
        transform: `translate(${sp.x.toFixed(1)} ${sp.y.toFixed(1)})`,
        style: 'cursor:pointer',
        role: 'button',
        tabindex: 0,
        'aria-label': stInfo.name
      }, stationLayer)
      createSvg('title', {}, stGroup).textContent = stInfo.name
      createSvg('rect', {
        x: -9,
        y: -9,
        width: 18,
        height: 18,
        rx: 5,
        fill: '#0f172a',
        stroke: '#ffffff',
        'stroke-width': 2,
        filter: 'url(#tagShadow)'
      }, stGroup)
      const stChar = createSvg('text', {
        x: 0,
        y: 3.6,
        'text-anchor': 'middle',
        fill: '#ffffff',
        'font-size': 10,
        'font-weight': 700
      }, stGroup)
      stChar.textContent = '站'

      const onFocusStation = (ev) => {
        ev.stopPropagation()
        hideOverlapPicker()
        centerOn(stInfo.lon, stInfo.lat, 0, Math.max(zoom, 14))
      }
      stGroup.addEventListener('click', onFocusStation)
      stGroup.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault()
          onFocusStation(ev)
        }
      })

      // 缩放 >= 11 时展示厂站铭牌（宽屏 Z15+ 展示完整正式名称，窄屏或 Z11-14 展示精炼站名，悬停均显示全称）
      if (zoom >= 11) {
        const stLabel = zoom >= 15 && width >= 640 ? stInfo.name : (stInfo.shortName || stInfo.name)
        const boxW = Math.max(88, measureVisualWidth(stLabel, 11) + 22)
        const boxH = 22
        const pos = placeLabelBox(sp.x, sp.y, boxW, boxH)
        pos.x = Math.min(Math.max(8, pos.x), Math.max(8, width - boxW - 8))
        const slg = createSvg('g', { style: 'cursor:pointer' }, labelLayer)
        createSvg('title', {}, slg).textContent = stInfo.name
        slg.addEventListener('click', onFocusStation)
        createSvg('line', {
          x1: sp.x.toFixed(1),
          y1: sp.y.toFixed(1),
          x2: (pos.isLeft ? pos.x + boxW : pos.x).toFixed(1),
          y2: (pos.y + boxH / 2).toFixed(1),
          stroke: '#475569',
          'stroke-width': 1,
          'stroke-dasharray': '2 2'
        }, slg)
        createSvg('rect', {
          x: pos.x.toFixed(1),
          y: pos.y.toFixed(1),
          width: boxW,
          height: boxH,
          rx: 5,
          fill: 'rgba(255,255,255,0.94)',
          stroke: '#94a3b8',
          'stroke-width': 1,
          filter: 'url(#tagShadow)'
        }, slg)
        const slt = createSvg('text', {
          x: (pos.x + 10).toFixed(1),
          y: (pos.y + 14.8).toFixed(1),
          fill: '#0f172a',
          'font-size': 11,
          'font-weight': 600
        }, slg)
        slt.textContent = stLabel
      }
    }

    if (onMetaChange) {
      const cfg = layer()
      const coordDesc = sampleConv
        ? `${cfg.name} (${cfg.datum.toUpperCase()}) · 源 ${sampleConv.srcDatum.toUpperCase()} ${
            sampleConv.converted ? `单次纠偏 ${sampleConv.shiftMeters}m` : '原值直出'
          }`
        : `${cfg.name} (${cfg.datum.toUpperCase()})`
      onMetaChange({ zoom, coordDesc, tileErrorCount, tileLoadedCount, layerId })
    }
  }

  function setScene(scene) {
    currentScene = { eventMarkers: [], ...scene }
    const allPts = []
    for (const tr of currentScene.tracks || []) {
      if (tr.points?.length) {
        allPts.push(tr.points[0], tr.points[tr.points.length - 1])
      }
    }
    for (const m of currentScene.markers || []) allPts.push(m)
    if (allPts.length) expandBoundsForPoints(allPts)
    render()
  }

  function setLayer(nextLayerId) {
    if (!MAP_LAYERS[nextLayerId]) return
    layerId = nextLayerId
    tileErrorCount = 0
    tileLoadedCount = 0
    tileWarnedForLayer = false
    tilesEl.replaceChildren()
    tilesEl.classList.toggle('layer-amap-road', nextLayerId === 'amap_road')
    render()
  }

  function fitPoints(points, padding = 100) {
    const valid = (points || []).filter((p) => Number.isFinite(p.lon) && Number.isFinite(p.lat))
    if (!valid.length) return
    expandBoundsForPoints(valid)
    let minX = 1
    let minY = 1
    let maxX = 0
    let maxY = 0
    for (const p of valid) {
      const conv = toMapCoords(p.lon, p.lat, p.coordFlag, layer().datum)
      const [mx, my] = projectMercator(conv.lon, conv.lat)
      minX = Math.min(minX, mx)
      minY = Math.min(minY, my)
      maxX = Math.max(maxX, mx)
      maxY = Math.max(maxY, my)
    }
    cx = (minX + maxX) / 2
    // 为底部悬浮时间轴坞留出轻微视觉中心上移，避免底部车标被 Dock 遮挡
    cy = (minY + maxY) / 2
    const w = Math.max(140, (stageEl.clientWidth || 900) - padding * 2)
    const h = Math.max(140, (stageEl.clientHeight || 640) - padding * 2 - 80)
    const spanX = Math.max(maxX - minX, 1e-6)
    const spanY = Math.max(maxY - minY, 1e-6)
    const zFloat = Math.log2(Math.min(w / spanX, h / spanY) / 256)
    zoom = Math.max(MIN_ZOOM, Math.min(16, Math.floor(zFloat)))
    const sc = 256 * 2 ** zoom
    ;[cx, cy] = clampCenter(cx, cy + 40 / sc)
    render()
  }

  function resetDefaultView() {
    ;[cx, cy] = clampCenter(...projectMercator(114.85, 38.09))
    zoom = 11
    render()
  }

  function centerOn(lon, lat, coordFlag = 0, nextZoom = null) {
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return
    const conv = toMapCoords(lon, lat, coordFlag, layer().datum)
    ;[cx, cy] = clampCenter(...projectMercator(conv.lon, conv.lat))
    if (nextZoom != null) zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextZoom))
    render()
  }

  function zoomBy(delta, anchorX = null, anchorY = null) {
    const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom + delta))
    if (nextZoom === zoom) return
    if (anchorX != null && anchorY != null) {
      const oldScale = 256 * 2 ** zoom
      const newScale = 256 * 2 ** nextZoom
      const worldX = (anchorX + ox) / oldScale
      const worldY = (anchorY + oy) / oldScale
      zoom = nextZoom
      ;[cx, cy] = clampCenter(
        worldX - (anchorX - width / 2) / newScale,
        worldY - (anchorY - height / 2) / newScale
      )
    } else {
      zoom = nextZoom
      ;[cx, cy] = clampCenter(cx, cy)
    }
    hideOverlapPicker()
    render()
  }

  // 点击地图与拖拽严格分离：位移未超过 9px 死区绝不平移地图，彻底消除点选时地图微抖漂移
  svgEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    if (e.target.closest('g.layer-markers, g.layer-labels, g.layer-events, g.layer-starts, g.layer-station')) return
    hideOverlapPicker()
    movedDuringPointer = false
    dragState = { x: e.clientX, y: e.clientY, cx, cy, pointerId: e.pointerId }
    svgEl.setPointerCapture(e.pointerId)
  })

  svgEl.addEventListener('pointermove', (e) => {
    if (!dragState) return
    const dx = e.clientX - dragState.x
    const dy = e.clientY - dragState.y
    if (!movedDuringPointer) {
      if (Math.hypot(dx, dy) < DRAG_DEADZONE_PX) return
      movedDuringPointer = true
      svgEl.classList.add('dragging')
    }
    const [clampedCx, clampedCy] = clampCenter(dragState.cx - dx / scale, dragState.cy - dy / scale)
    const clampedDx = (dragState.cx - clampedCx) * scale
    const clampedDy = (dragState.cy - clampedCy) * scale
    svgEl.style.transform = `translate(${clampedDx}px, ${clampedDy}px)`
    tilesEl.style.transform = `translate(${clampedDx}px, ${clampedDy}px)`
  })

  const endDrag = (e) => {
    if (!dragState) return
    const dx = e.clientX - dragState.x
    const dy = e.clientY - dragState.y
    const wasDrag = movedDuringPointer
    const origCx = dragState.cx
    const origCy = dragState.cy
    dragState = null
    movedDuringPointer = false
    svgEl.classList.remove('dragging')
    svgEl.style.transform = ''
    tilesEl.style.transform = ''
    if (wasDrag) {
      ;[cx, cy] = clampCenter(origCx - dx / scale, origCy - dy / scale)
      render()
    } else if (e.type === 'pointerup') {
      const rect = stageEl.getBoundingClientRect()
      handleTrackClick(e.clientX - rect.left, e.clientY - rect.top)
    }
  }

  svgEl.addEventListener('pointerup', endDrag)
  svgEl.addEventListener('pointercancel', endDrag)

  // 触控板/滚轮缩放阻尼与节流，防止 Mac 触控板惯性滚动导致连续跳级与视野飘移
  stageEl.addEventListener('wheel', (e) => {
    e.preventDefault()
    const now = performance.now()
    if (now - lastWheelZoomAt < 180) return
    wheelAcc += e.deltaY
    if (Math.abs(wheelAcc) < 48) return
    const dir = wheelAcc < 0 ? 1 : -1
    wheelAcc = 0
    lastWheelZoomAt = now
    const rect = stageEl.getBoundingClientRect()
    zoomBy(dir, e.clientX - rect.left, e.clientY - rect.top)
  }, { passive: false })

  const ro = new ResizeObserver(() => render())
  ro.observe(stageEl)

  return {
    setScene,
    setLayer,
    fitPoints,
    resetDefaultView,
    centerOn,
    zoomBy,
    hideOverlapPicker,
    destroy: () => ro.disconnect()
  }
}
