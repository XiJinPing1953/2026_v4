import { binarySearchAtOrBefore, classifyBackfillBatchLocal, ledgerRows, mapRows } from '/ledger.js'
import { createFleetMap, haversineMeters } from '/map.js'

const BJ_OFFSET_SEC = 8 * 3600
const GAP_SEC = 360
const CARGO_POLL_INTERVAL_MS = 45000
const PLAYBACK_RENDER_MIN_MS = 55 // 60× 回放时将重绘节流至 ~18 FPS，兼顾流畅与万级点位性能
const TOKEN_STORAGE_KEY = 'fleet_track_token'
const STATION_FENCE = {
  name: '无极县新拓能源开发有限公司东丰庄加气站',
  shortName: '东丰庄加气站',
  lon: 114.9075,
  lat: 38.1257,
  enterRadiusM: 260,
  leaveRadiusM: 360,
  minTripMaxDistM: 600
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function getSavedToken() {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) || ''
  } catch (_) {
    return ''
  }
}

function saveToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token)
    else localStorage.removeItem(TOKEN_STORAGE_KEY)
  } catch (_) {}
}

function absorbTokenFromUrl() {
  try {
    const url = new URL(window.location.href)
    const token = url.searchParams.get('token')
    if (token) {
      saveToken(token.trim())
      url.searchParams.delete('token')
      window.history.replaceState({}, '', url.pathname + (url.search ? url.search : '') + url.hash)
    }
  } catch (_) {}
}

const REFINED_COLORS = {
  '冀A11MZ2': '#1D6FD8',
  '冀A19E6T': '#0E8A63',
  '冀A24036': '#C4551A',
  '冀A38U7G': '#6E48C7',
  '冀AB57Y2': '#C42B55'
}

function secToBjIso(sec) {
  return new Date((Math.floor(sec) + BJ_OFFSET_SEC) * 1000).toISOString().slice(0, 19)
}
function secToBjDisplay(sec) {
  return secToBjIso(sec).replace('T', ' ')
}
function parseBjIsoToSec(str) {
  if (!str) return null
  const normalized = str.trim().replace(' ', 'T')
  const withSec = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(normalized) ? `${normalized}:00` : normalized
  const ms = Date.parse(`${withSec.slice(0, 19)}+08:00`)
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null
}
function locateAtTime(points, tSec) {
  if (!Array.isArray(points) || !points.length || tSec == null) return null
  const idx = binarySearchAtOrBefore(points, tSec, (p) => p.t)
  if (idx < 0) return null
  const a = points[idx]
  const b = points[idx + 1]
  const age = tSec - a.t
  if (age === 0) {
    return { ...a, displayLon: a.lon, displayLat: a.lat, mode: '实测', modeCode: 'exact', ageSec: 0, index: idx }
  }
  if (b && b.t > a.t && b.t - a.t <= 90 && a.coordFlag === b.coordFlag) {
    const span = b.t - a.t
    const distM = haversineMeters(a.lon, a.lat, b.lon, b.lat)
    const impliedKmh = (distM / 1000) * (3600 / span)
    if (distM > 5 && impliedKmh <= 140) {
      const ratio = age / span
      return {
        ...a,
        displayLon: Number((a.lon + (b.lon - a.lon) * ratio).toFixed(6)),
        displayLat: Number((a.lat + (b.lat - a.lat) * ratio).toFixed(6)),
        mode: '估算',
        modeCode: 'interpolated',
        ageSec: age,
        spanSec: span,
        basis: `由 ${a.localTime.slice(11)} → ${b.localTime.slice(11)}（间隔 ${span}s）线性插值`,
        index: idx
      }
    }
  }
  const interrupted = age > GAP_SEC
  return {
    ...a,
    displayLon: a.lon,
    displayLat: a.lat,
    mode: interrupted ? '定位中断' : '上次定位',
    modeCode: interrupted ? 'gap' : 'held',
    ageSec: age,
    index: idx
  }
}

function getStateAt(states, tSec) {
  if (!Array.isArray(states) || !states.length) return null
  const idx = binarySearchAtOrBefore(states, tSec, (s) => s.t)
  return idx >= 0 ? states[idx] : null
}

function formatAgeCompact(sec) {
  if (sec == null) return '未知'
  if (sec < 60) return `${sec}s 前`
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s 前`
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m 前`
}

function formatCrewNames(names) {
  return (Array.isArray(names) ? names : [])
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join(' / ')
}

function freshnessMeta(freshness) {
  if (!freshness) return { dot: 'dot-muted', tag: 'tag-muted', label: '未知', short: '未知' }
  if (freshness.code === 'live') {
    return { dot: 'dot-ok', tag: 'tag-ok', label: `实时 · ${formatAgeCompact(freshness.ageSec)}`, short: '实时' }
  }
  if (freshness.code === 'parked_ok') {
    return { dot: 'dot-info', tag: 'tag-info', label: `停放 · ${formatAgeCompact(freshness.ageSec)}`, short: '停放' }
  }
  if (freshness.code === 'stale') {
    return { dot: 'dot-warn', tag: 'tag-warn', label: `滞后 · ${formatAgeCompact(freshness.ageSec)}`, short: '滞后' }
  }
  return { dot: 'dot-err', tag: 'tag-err', label: freshness.label || '最后已知位置(中断)', short: '中断' }
}

function isEventAtStation(ev) {
  const loc = ev?.location
  if (!loc?.reliable || !Number.isFinite(loc.lon) || !Number.isFinite(loc.lat)) return false
  return haversineMeters(loc.lon, loc.lat, STATION_FENCE.lon, STATION_FENCE.lat) <= STATION_FENCE.enterRadiusM
}

function eventPlaceLabel(ev, { full = true } = {}) {
  if (ev?.customerName) return ev.customerName
  if (isEventAtStation(ev)) return full ? STATION_FENCE.name : STATION_FENCE.shortName
  return ''
}

function eventLocationTag(ev) {
  if (!ev?.location?.reliable) return '仅单据'
  return isEventAtStation(ev) ? '站内定位' : '有定位'
}

function ledgerPlace(ev) {
  if (ev.projection) {
    const who = ev.customerName ? ev.customerName + ' · ' : ''
    if (!ev.projection.estimated) return who + ev.projection.date + ' · ' + ev.projection.basis
    return who + ev.projection.basis + ' · 原录入 ' + ev.projection.recordedIso.slice(5).replace('T', ' ')
  }
  if (!ev.isBackfill) return eventPlaceLabel(ev) || eventLocationTag(ev)
  const date = ev.businessDate ? ev.businessDate + ' 业务 · ' : ''
  return date + (ev.location?.reliable
    ? '补录参考 · 录入前 GPS ' + secToBjIso(ev.location.fixSec).slice(11)
    : '补录 · 无近期定位')
}

function pickLedgerRow(ev) {
  state.selectedPlate = ev.plate
  state.pickBasisNote = null
  state.ledgerPick = ev
  const trip = state.selectedTripByPlate[ev.plate]
  const car = activeSession().bundle.cars.find(c => c.plate === ev.plate)
  if (!car?.trips?.some(t => t.index === trip && ev.atSec >= t.startSec && ev.atSec <= t.endSec)) {
    delete state.selectedTripByPlate[ev.plate]
  }
  switchSubtab('events')
  if (state.mode === 'live') enterLiveScrub(ev.atSec)
  else seekActive(ev.atSec)
  $('vehicleDetail').querySelector('.activity-row.active')?.scrollIntoView({ block: 'nearest' })
}

function eventShortTag(opSummary) {
  if (!opSummary) return '记'
  if (opSummary.includes('销售单') || opSummary.includes('销售出')) return '销'
  if (opSummary.includes('装车')) return '装'
  if (opSummary.includes('卸车')) return '卸'
  if (opSummary.includes('销售回瓶')) return '回'
  return '调'
}

function mergePointsLocal(existing, incoming) {
  const map = new Map()
  for (const p of existing || []) {
    if (!p || p.t == null) continue
    map.set(p.t, p)
  }
  let added = 0
  for (const p of incoming || []) {
    if (!p || p.t == null) continue
    if (!map.has(p.t)) added += 1
    map.set(p.t, p)
  }
  const points = [...map.values()].sort((a, b) => a.t - b.t)
  return { points, added }
}

function applyCargoDeltaLocal(car, newBatches, dayStartSec) {
  if (newBatches?.some(b=>b.direction.startsWith('sale_')) || car.pending?.length || car.events?.some(e => e.projection) || newBatches?.some(b => classifyBackfillBatchLocal(b).isBackfill)) return { needReload: true, added: 0 }
  if (!newBatches?.length) return { needReload: false, added: 0 }
  const existingEvents = car.events || []
  const byRev = new Map(existingEvents.map((e) => [e.rev, e]))
  let added = 0
  for (const b of newBatches) {
    if (!byRev.has(b.rev)) {
      byRev.set(b.rev, b)
      added += 1
    }
  }
  if (!added) return { needReload: false, added: 0 }

  const eventsAsc = [...byRev.values()].sort((a, b) => a.rev - b.rev)
  for (let i = 1; i < eventsAsc.length; i += 1) {
    if (eventsAsc[i].rev !== eventsAsc[i - 1].rev + 1) return { needReload: true, added }
  }
  const baseState = (car.states || [])[0]
  if (!baseState) return { needReload: true, added }

  const stock = new Map([
    ...(baseState.full || []).map((n) => [n, 'full']),
    ...(baseState.empty || []).map((n) => [n, 'empty']),
    ...(baseState.unknown || []).map((n) => [n, 'unknown'])
  ])
  const states = []
  const warnings = new Set(car.warnings || [])
  const issues = new Set(car.issues || [])
  const sortNo = (a, b) => a.localeCompare(b, 'zh-CN', { numeric: true })
  const save = (tSec, lastRev, batchIds) => {
    const full = []
    const empty = []
    const unknown = []
    for (const [no, k] of stock.entries()) {
      if (k === 'full') full.push(no)
      else if (k === 'empty') empty.push(no)
      else unknown.push(no)
    }
    full.sort(sortNo)
    empty.sort(sortNo)
    unknown.sort(sortNo)
    const entry = { t: tSec, atIso: secToBjIso(tSec), lastRev, full, empty, unknown, batchIds }
    if (states.length && states[states.length - 1].t === tSec) {
      entry.batchIds = [...states[states.length - 1].batchIds, ...batchIds]
      states[states.length - 1] = entry
    } else {
      states.push(entry)
    }
  }
  save(dayStartSec, null, [])

  for (const ev of eventsAsc) {
    let effect = 'unknown'
    let defKind = 'unknown'
    if (ev.direction === 'load') { effect = 'add'; defKind = 'full' }
    else if (ev.direction === 'sale_back') { effect = 'add'; defKind = 'empty' }
    else if (ev.direction === 'sale_out') { effect = 'remove'; defKind = 'full' }
    else if (ev.direction === 'unload') { effect = 'remove'; defKind = 'unknown' }
    else if (ev.direction === 'claim_release') {
      effect = 'remove'
      warnings.add(`${(ev.atIso || '').slice(11)} #${ev.rev} 为库存更正调整`)
    } else if (ev.direction === 'sale_reversal') {
      if (ev.reversalOfDirection === 'sale_out') {
        effect = 'add'
        defKind = 'full'
        warnings.add(`${(ev.atIso || '').slice(11)} #${ev.rev} 为销售出瓶撤销冲正`)
      } else if (ev.reversalOfDirection === 'sale_back') {
        effect = 'remove'
        defKind = 'empty'
        warnings.add(`${(ev.atIso || '').slice(11)} #${ev.rev} 为销售回瓶撤销冲正`)
      }
    }

    if (effect === 'unknown') {
      issues.add(`#${ev.rev} 未识别流水类型(${ev.direction})`)
      continue
    }

    const isAdd = effect === 'add'
    for (const b of ev.bottles || []) {
      if (!b.no) continue
      const itemKind = b.kind || defKind || 'unknown'
      if (isAdd) {
        if (stock.has(b.no)) issues.add(`#${ev.rev} ${ev.opLabel} 瓶号 ${b.no} 已在车存中`)
        stock.set(b.no, itemKind)
      } else {
        if (!stock.has(b.no)) {
          issues.add(`#${ev.rev} ${ev.opLabel} 瓶号 ${b.no} 不在当前车存中`)
        } else if (ev.direction === 'sale_out' && stock.get(b.no) === 'empty' && b.kind !== 'empty') {
          warnings.add(`#${ev.rev} 销售出瓶 ${b.no} 在车存中被记为空瓶`)
        }
        stock.delete(b.no)
      }
    }
    const effT = Math.max(ev.atSec, states[states.length - 1].t)
    save(effT, ev.rev, [ev.id])
  }

  car.events = eventsAsc
  car.states = states
  car.warnings = [...warnings]
  car.issues = [...issues]
  car.reliable = Boolean(car.reliable) && car.issues.length === 0
  return { needReload: false, added }
}

function checkCrossVehicleDuplicatesLocal(cars, tSec) {
  const owners = new Map()
  const conflicts = []
  for (const car of cars || []) {
    const st = getStateAt(car.states, tSec)
    if (!st) continue
    for (const no of [...(st.full || []), ...(st.empty || []), ...(st.unknown || [])]) {
      if (owners.has(no)) {
        conflicts.push({ bottleNo: no, plates: [owners.get(no), car.plate].sort() })
      } else {
        owners.set(no, car.plate)
      }
    }
  }
  return conflicts
}

function splitVehicleTripsLocal(points, dayStartSec, events = []) {
  const pts = (points || []).filter((p) => p && Number.isFinite(p.lon) && Number.isFinite(p.lat) && p.t != null)
  const dayPts = dayStartSec != null ? pts.filter((p) => p.t >= dayStartSec) : pts
  if (dayPts.length < 2) return []

  const trips = []
  let active = null
  let lastInStationIdx = -1

  function finalize(trip, endIdx, returned) {
    if (trip.maxDistM < STATION_FENCE.minTripMaxDistM) return
    const slice = dayPts.slice(trip.startIdx, endIdx + 1)
    if (slice.length < 2) return
    let distM = 0
    for (let i = 1; i < slice.length; i += 1) {
      if (slice[i].t - slice[i - 1].t <= GAP_SEC) {
        distM += haversineMeters(slice[i - 1].lon, slice[i - 1].lat, slice[i].lon, slice[i].lat)
      }
    }
    const startSec = slice[0].t
    const endSec = slice[slice.length - 1].t
    const tripEvents = (events || []).filter((ev) => ev && !ev.isBackfill && ev.atSec >= startSec && ev.atSec <= endSec)
    const saleKeys = new Set()
    for (const ev of tripEvents) {
      const batches = Array.isArray(ev.batches) && ev.batches.length ? ev.batches : [ev]
      for (const b of batches) {
        const isSale = ['sale_out', 'sale_back'].includes(b.direction) || String(b.opLabel || b.opSummary || '').includes('销售')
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
    const d = haversineMeters(p.lon, p.lat, STATION_FENCE.lon, STATION_FENCE.lat)
    if (!active) {
      if (d <= STATION_FENCE.enterRadiusM) lastInStationIdx = i
      else if (d > STATION_FENCE.leaveRadiusM) {
        active = { startIdx: lastInStationIdx >= 0 ? lastInStationIdx : i, maxDistM: d }
      }
    } else {
      if (d > active.maxDistM) active.maxDistM = d
      if (d <= STATION_FENCE.enterRadiusM) {
        finalize(active, i, true)
        active = null
        lastInStationIdx = i
      }
    }
  }

  if (active) {
    const slice = dayPts.slice(active.startIdx)
    const origin = slice[0]
    let maxSpanFromOriginM = 0
    for (let i = 1; i < slice.length; i += 1) {
      const span = haversineMeters(origin.lon, origin.lat, slice[i].lon, slice[i].lat)
      if (span > maxSpanFromOriginM) maxSpanFromOriginM = span
    }
    if (maxSpanFromOriginM >= 400) finalize(active, dayPts.length - 1, false)
  }

  return trips
}

function rebuildEnrichedEventsLocal(car) {
  const states = car.states || []
  const points = car.track?.points || []
  const bySec = new Map()
  for (const ev of car.events || []) {
    if (ev.atSec == null) continue
    if (!bySec.has(ev.atSec)) bySec.set(ev.atSec, [])
    bySec.get(ev.atSec).push(ev)
  }
  const fieldOut = []
  const backfillOut = []
  for (const [atSec, group] of [...bySec.entries()].sort((a, b) => a[0] - b[0])) {
    const beforeState = getStateAt(states, atSec - 1)
    const afterState = getStateAt(states, atSec)
    const backfillHits = group.map((ev) => classifyBackfillBatchLocal(ev)).filter((x) => x.isBackfill)
    const isBackfill = backfillHits.length === group.length && backfillHits.length > 0
    const backfillReason = [...new Set(backfillHits.map((x) => x.reason).filter(Boolean))].join('；')
    const businessDate = backfillHits.find((x) => x.businessDate)?.businessDate || ''

    const pos = isBackfill ? null : locateAtTime(points, atSec)
    const hasReliable = Boolean(!isBackfill && pos && pos.modeCode !== 'gap' && pos.ageSec <= GAP_SEC)
    const delta = { addedFull: [], removedFull: [], addedEmpty: [], removedEmpty: [] }
    const customers = new Set()
    const opLabels = []
    for (const ev of group) {
      opLabels.push(ev.opLabel)
      if (ev.customerName) customers.add(ev.customerName)
      const nos = (ev.bottles || []).map((b) => b.no).filter(Boolean)
      if (ev.direction === 'load' || (ev.direction === 'sale_reversal' && ev.reversalOfDirection === 'sale_out')) {
        delta.addedFull.push(...nos)
      } else if (ev.direction === 'sale_back') {
        delta.addedEmpty.push(...nos)
      } else if (ev.direction === 'sale_out') {
        delta.removedFull.push(...nos)
      } else if (ev.direction === 'sale_reversal' && ev.reversalOfDirection === 'sale_back') {
        delta.removedEmpty.push(...nos)
      } else {
        for (const b of ev.bottles || []) {
          const wasFull = beforeState ? beforeState.full.includes(b.no) : b.kind === 'full'
          if (wasFull) delta.removedFull.push(b.no)
          else delta.removedEmpty.push(b.no)
        }
      }
    }
    const item = {
      id: group.map((e) => e.id).join('+'),
      plate: car.plate,
      color: carColor(car.plate),
      atSec,
      atIso: secToBjIso(atSec),
      revs: group.map((e) => e.rev),
      opSummary: [...new Set(opLabels)].join(' + '),
      customerName: [...customers].join('、'),
      isBackfill,
      businessDate,
      backfillReason,
      batches: group,
      delta,
      beforeCounts: beforeState ? { full: beforeState.full.length, empty: beforeState.empty.length } : null,
      afterCounts: afterState ? { full: afterState.full.length, empty: afterState.empty.length } : null,
      location: hasReliable
        ? {
            reliable: true,
            lon: pos.displayLon,
            lat: pos.displayLat,
            coordFlag: pos.coordFlag,
            mode: pos.mode,
            ageSec: pos.ageSec,
            fixTimeIso: pos.localTime
          }
        : { reliable: false, isBackfill }
    }
    if (isBackfill) backfillOut.push(item)
    else fieldOut.push(item)
  }
  car.enrichedEvents = fieldOut
  car.backfillEvents = backfillOut
  return fieldOut
}

async function apiGet(path, { retriedAuth = false } = {}) {
  const headers = { Accept: 'application/json' }
  const token = getSavedToken()
  if (token) headers['X-Fleet-Token'] = token
  const res = await fetch(path, { headers })
  let json = {}
  try {
    json = await res.json()
  } catch (_) {}
  if (res.status === 401 && !retriedAuth) {
    const entered = window.prompt('当前服务已启用访问口令（FLEET_TRACK_TOKEN），请输入口令：', token)
    if (entered && entered.trim()) {
      saveToken(entered.trim())
      return apiGet(path, { retriedAuth: true })
    }
  }
  if (!res.ok || json.code !== 0) {
    throw new Error(json.msg || `请求失败(${res.status})`)
  }
  return json.data
}

const $ = (id) => document.getElementById(id)

const state = {
  mode: 'live',
  subtab: 'cargo', // 'cargo' (车上气瓶) | 'events' (业务流水)
  fleetMeta: [],
  fleetColor: new Map(),
  fleetVideoUrl: new Map(),
  defaultVideoUrl: 'http://4g.sjzhlkj.cn:9999/',
  status: null,
  selectedPlate: '冀A19E6T',
  selectedTripByPlate: {}, // plate -> trip.index | null（null = 全部趟次）
  pickBasisNote: null,

  live: {
    bundle: null,
    followingLive: true,
    curSec: 0,
    playing: false,
    rafId: null,
    posFloat: 0,
    lastPerf: 0,
    lastRenderPerf: 0,
    stops: [],
    timer: null,
    fitted: false,
    deltaInFlightPromise: null,
    deltaInFlightWithCargo: false,
    lastCargoPollMs: 0,
    pendingPoints: 0,
    pendingEvents: 0,
    dayRolledOver: false,
    latestServerDay: ''
  },

  replay: {
    bundle: null,
    curSec: 0,
    playing: false,
    rafId: null,
    posFloat: 0,
    lastPerf: 0,
    lastRenderPerf: 0,
    stops: [],
    loadTicket: 0
  },

  bottle: {
    data: null,
    selectedTripIndex: 0
  }
}

function carColor(plate) {
  return REFINED_COLORS[plate] || state.fleetColor.get(plate) || '#1D6FD8'
}

function carVideoUrl(plate) {
  return state.fleetVideoUrl.get(plate) || state.defaultVideoUrl
}

function syncTopbarVideoLink(plate) {
  const link = $('videoLink')
  if (!link) return
  const direct = plate ? state.fleetVideoUrl.get(plate) : ''
  link.href = direct || state.defaultVideoUrl
  const txt = link.querySelector('span')
  if (direct && plate) {
    if (txt) txt.textContent = `${plate} 视频`
    link.title = `打开 ${plate} 华兰实时视频`
  } else {
    if (txt) txt.textContent = '华兰视频'
    link.title = '打开华兰视频平台主页'
  }
}

function activeSession() {
  return state.mode === 'live' ? state.live : state.replay
}

const map = createFleetMap({
  stageEl: $('mapStage'),
  tilesEl: $('mapTiles'),
  svgEl: $('mapSvg'),
  pickerEl: $('overlapPicker'),
  onSelectPlate: (plate) => {
    state.selectedPlate = plate
    state.pickBasisNote = null
    if (state.mode === 'live' || state.mode === 'replay') {
      renderTimelineView(activeSession().curSec, { panIfFollow: true })
    }
  },
  onPickTrackCandidate: (candidate) => {
    if (!candidate) return
    state.selectedPlate = candidate.plate
    state.pickBasisNote = {
      plate: candidate.plate,
      tSec: candidate.tSec,
      estimated: Boolean(candidate.estimated),
      basis: candidate.basis
    }
    if (state.mode === 'live') enterLiveScrub(candidate.tSec)
    else if (state.mode === 'replay') seekActive(candidate.tSec)
  },
  onPickEvent: pickLedgerRow,
  getBadgeAtTime: (plate, tSec) => {
    const sess = activeSession()
    const car = sess.bundle?.cars?.find((c) => c.plate === plate)
    const st = car ? getStateAt(car.states, tSec) : null
    return st ? `${st.full.length}重 ${st.empty.length}空` : '待核'
  },
  onMetaChange: ({ zoom, coordDesc, tileErrorCount, tileLoadedCount, layerId }) => {
    $('mapZoomBadge').textContent = `Z${zoom}`
    $('mapCoordInfo').textContent = coordDesc
    if (tileErrorCount >= 4 && tileLoadedCount === 0 && layerId && layerId !== 'grid') {
      setBanner('在线底图瓦片加载受限，可在右上角切换为“离线网格 · WGS84”继续查看轨迹。', 'info')
    }
  }
})

function setMapEmptyOverlay(title, desc = '') {
  const el = $('mapEmptyOverlay')
  if (!title) {
    el.classList.add('hidden')
    return
  }
  $('mapEmptyTitle').textContent = title
  $('mapEmptyDesc').textContent = desc
  el.classList.remove('hidden')
}

function setBanner(text, kind = 'warn') {
  const el = $('alertBanner')
  const txt = $('alertBannerText')
  if (!text) {
    el.classList.add('hidden')
    txt.textContent = ''
    el.className = 'float-alert hidden'
    return
  }
  txt.textContent = text
  el.className = `float-alert ${kind}`
}

function updateTopStatus(statusData) {
  if (!statusData) return
  state.status = statusData
  const pill808 = $('pill808')
  const pill809 = $('pill809')

  const s808 = statusData.jt808
  const txt808 = pill808.querySelector('.proto-text')
  if (s808.status === 'healthy') {
    pill808.className = 'proto-badge proto-ok'
    txt808.textContent = `808 ${s808.activeVehicles}/${s808.totalVehicles} · ${s808.totalRows}点`
  } else if (s808.status === 'partial') {
    pill808.className = 'proto-badge proto-warn'
    txt808.textContent = `808 ${s808.activeVehicles}/${s808.totalVehicles}`
  } else {
    pill808.className = 'proto-badge proto-err'
    txt808.textContent = `808 中断 · ${s808.totalRows}点`
  }
  if (statusData.capacity) {
    pill808.title = `808 覆盖：${s808.earliestTime || '无'} 至 ${s808.latestTime || '无'}｜库占用 ${statusData.capacity.usedPercent}% (${Math.round(statusData.capacity.fileBytes / 1024)} KiB / ${statusData.capacity.limitBytes / 1048576} MiB)`
  }

  const s809 = statusData.jt809 || {}
  const txt809 = pill809.querySelector('.proto-text')
  if (s809.status === 'authenticated') {
    pill809.className = 'proto-badge proto-ok'
    txt809.textContent = '809 已认证'
  } else {
    pill809.className = 'proto-badge proto-muted'
    txt809.textContent = '809 暂缓'
  }
  pill809.title = '809 密码待华兰修正，暂缓联调；与 808 定位主线完全隔离，不影响 808 在线采集'
}

// ============================================================
// 今日 · 实时（统一时间轴坞）
// ============================================================
function updateDockChrome() {
  const isLiveMode = state.mode === 'live'
  const following = isLiveMode && state.live.followingLive
  const pulse = $('livePulse')
  const label = $('liveStateLabel')
  const btnReturn = $('btnBackToLive')

  pulse.classList.toggle('paused', !following)
  label.classList.toggle('paused', !following)
  if (isLiveMode) {
    label.textContent = following ? '实时' : (state.live.playing ? '回放' : '回看')
  } else {
    label.textContent = state.replay.playing ? '回放' : '历史'
  }

  const showReturn = isLiveMode && !state.live.followingLive
  const pendingParts = []
  if (state.live.pendingPoints > 0) pendingParts.push(`+${state.live.pendingPoints}点`)
  if (state.live.pendingEvents > 0) pendingParts.push(`+${state.live.pendingEvents}单`)
  if (state.live.dayRolledOver) pendingParts.push('跨日')
  btnReturn.textContent = pendingParts.length ? `回到实时 (${pendingParts.join(' ')})` : '回到实时'
  btnReturn.classList.toggle('hidden', !showReturn)

  $('btnLiveRefresh').classList.toggle('hidden', !isLiveMode)
  $('wrapAutoRefresh').classList.toggle('hidden', !isLiveMode)
}

async function loadLiveDayBundle({ forceFit = false, fresh = false } = {}) {
  pauseActivePlayback()
  try {
    const bundle = await apiGet(`/api/live/day-bundle${fresh ? '?fresh=1' : ''}`)
    bundle.fromSec = bundle.timelineStartSec
    bundle.fromIso = bundle.timelineStartIso
    state.live.bundle = bundle
    state.live.followingLive = true
    state.live.curSec = bundle.toSec
    state.live.posFloat = bundle.toSec
    state.live.pendingPoints = 0
    state.live.pendingEvents = 0
    state.live.dayRolledOver = false
    state.live.latestServerDay = bundle.day
    state.live.lastCargoPollMs = Date.now()
    state.pickBasisNote = null

    if (bundle.status) updateTopStatus(bundle.status)
    rebuildTimelineMeta(state.live)

    if (bundle.crmError) {
      setBanner(`CRM 车存读取异常（808 今日轨迹仍正常展示）：${bundle.crmError}`, 'warn')
    } else if (bundle.crossConflicts?.length) {
      setBanner(`检测到 ${bundle.crossConflicts.length} 处跨车瓶号冲突，请复核流水`, 'error')
    } else if (state.mode === 'live') {
      setBanner('')
    }

    updateDockChrome()
    if (state.mode === 'live') {
      syncTimelineControlsFromSession(state.live)
      renderTimelineView(bundle.toSec, { panIfFollow: false })
      if (forceFit || !state.live.fitted) {
        fitCurrentModePoints()
        state.live.fitted = true
      }
    }
  } catch (err) {
    setBanner(`今日轨迹加载失败：${err.message}`, 'error')
  }
}

async function backfillCarDayTrack(car, bundle) {
  try {
    const hist = await apiGet(
      `/api/locations/history?plate=${encodeURIComponent(car.plate)}&from=${encodeURIComponent(bundle.dayStartIso)}&to=${encodeURIComponent(`${bundle.day}T23:59:59`)}&includePrior=1&limit=10000`
    )
    const incoming = hist.prior ? [hist.prior, ...(hist.points || [])] : (hist.points || [])
    const merged = mergePointsLocal(car.track.points, incoming)
    car.track.points = merged.points
    car.track.totalInRange = hist.total ?? merged.points.length
    return merged.added
  } catch (_) {
    return 0
  }
}

async function pollLiveDelta({ includeCargo = false, forceCargo = false } = {}) {
  const bundle = state.live.bundle
  if (!bundle) return
  if (state.live.deltaInFlightPromise) {
    const needFollowUp = includeCargo && !state.live.deltaInFlightWithCargo
    await state.live.deltaInFlightPromise
    if (needFollowUp) return pollLiveDelta({ includeCargo: true, forceCargo })
    return
  }

  const shouldFetchCargo =
    includeCargo || forceCargo || Date.now() - state.live.lastCargoPollMs >= CARGO_POLL_INTERVAL_MS
  state.live.deltaInFlightWithCargo = shouldFetchCargo

  const run = (async () => {
    const sinceMap = {}
    const revMap = {}
    for (const car of bundle.cars) {
      const pts = car.track?.points || []
      sinceMap[car.plate] = pts.length ? pts[pts.length - 1].localTime : bundle.dayStartIso
      revMap[car.plate] = car.headRevision ?? 0
    }
    const qs = new URLSearchParams({
      day: bundle.day,
      sinceMap: JSON.stringify(sinceMap),
      revMap: JSON.stringify(revMap)
    })
    if (!shouldFetchCargo) qs.set('skipCargo', '1')
    if (forceCargo) qs.set('forceCargo', '1')

    const delta = await apiGet(`/api/live/delta?${qs.toString()}`)

    updateTopStatus({
      ...(state.status || {}),
      jt808: {
        ...(state.status?.jt808 || {}),
        ...delta.jt808,
        latestTime: delta.nowBj
      },
      jt809: delta.jt809
    })

    if (delta.dayRolledOver) {
      state.live.dayRolledOver = true
      state.live.latestServerDay = delta.serverDay
      if (state.live.followingLive) {
        return { reloadDay: true }
      }
      updateDockChrome()
      if (state.mode === 'live') {
        setBanner(`已跨至新的一天（${delta.serverDay}），当前保留昨日回看，点击“回到实时”切换至今日。`, 'info')
      }
      return { reloadDay: false }
    }

    if (!delta.cargoSkipped) {
      state.live.lastCargoPollMs = Date.now()
    }

    let totalNewPoints = 0
    let totalNewEvents = 0
    let needFullReload = false
    const backfillJobs = []

    for (const car of bundle.cars) {
      let carPointsChanged = false
      let carEventsChanged = false

      const locInfo = delta.locationsByPlate?.[car.plate]
      if (locInfo) {
        const merged = mergePointsLocal(car.track.points, locInfo.points)
        car.track.points = merged.points
        if (merged.added > 0) {
          totalNewPoints += merged.added
          carPointsChanged = true
        }
        const todayLoaded = merged.points.filter((p) => p.t >= bundle.dayStartSec).length
        car.track.totalInRange = Math.max(todayLoaded, locInfo.todayCount || 0)

        // 若存在超过 120s 回看窗的 0x0704 盲区补传点或被 2000 条截断，按单车补齐当日全轨
        if (locInfo.truncated || (locInfo.todayCount > 0 && locInfo.todayCount > todayLoaded)) {
          backfillJobs.push({ car })
        }

        if (!car.track.firstTodayFix && merged.points.length) {
          const todayFirst = merged.points.find((p) => p.t >= bundle.dayStartSec)
          if (todayFirst) car.track.firstTodayFix = todayFirst
        }
        car.track.latestFix = locInfo.latest || (merged.points.length ? merged.points[merged.points.length - 1] : car.track.latestFix)
        car.freshness = locInfo.freshness
      }

      const cargoInfo = delta.cargoByPlate?.[car.plate]
      if (cargoInfo) {
        if (cargoInfo.needFullReload) needFullReload = true
        else if (cargoInfo.changed) {
          const res = applyCargoDeltaLocal(car, cargoInfo.newBatches, bundle.dayStartSec)
          if (res.needReload) needFullReload = true
          else {
            car.headRevision = cargoInfo.revision
            totalNewEvents += res.added
            if (res.added > 0) carEventsChanged = true
          }
        }
      }
      if (carPointsChanged || carEventsChanged) {
        rebuildEnrichedEventsLocal(car)
        car.trips = splitVehicleTripsLocal(car.track.points, bundle.dayStartSec, car.enrichedEvents)
      }
    }

    if (backfillJobs.length) {
      const addedList = await Promise.all(backfillJobs.map(({ car }) => backfillCarDayTrack(car, bundle)))
      backfillJobs.forEach(({ car }, idx) => {
        if (addedList[idx] > 0) {
          totalNewPoints += addedList[idx]
          if (!car.track.firstTodayFix && car.track.points.length) {
            const todayFirst = car.track.points.find((p) => p.t >= bundle.dayStartSec)
            if (todayFirst) car.track.firstTodayFix = todayFirst
          }
          rebuildEnrichedEventsLocal(car)
          car.trips = splitVehicleTripsLocal(car.track.points, bundle.dayStartSec, car.enrichedEvents)
        }
      })
    }

    if (needFullReload && state.live.followingLive) {
      return { reloadDay: true }
    }

    bundle.nowBj = delta.nowBj
    bundle.nowSec = delta.nowSec
    bundle.toSec = Math.max(bundle.toSec, delta.nowSec)
    bundle.toIso = secToBjIso(bundle.toSec)
    if (delta.cargoAsOfBj) bundle.cargoAsOfBj = delta.cargoAsOfBj
    if (!delta.cargoSkipped) bundle.crmError = delta.crmError || null

    if (totalNewEvents > 0) {
      bundle.crossConflicts = checkCrossVehicleDuplicatesLocal(bundle.cars, bundle.toSec)
      if (bundle.crossConflicts.length && state.mode === 'live') {
        setBanner(`检测到 ${bundle.crossConflicts.length} 处跨车瓶号冲突，请复核流水`, 'error')
      }
    }

    bundle.enrichedEvents = bundle.cars
      .flatMap((c) => (c.enrichedEvents || []).map((ev) => ({ ...ev, color: carColor(c.plate) })))
      .sort((a, b) => a.atSec - b.atSec || a.plate.localeCompare(b.plate))

    const allDayFixSecs = bundle.cars.map((c) => c.track.firstTodayFix?.t).filter(Number.isFinite)
    const allEventSecs = bundle.cars.flatMap((c) => (c.enrichedEvents || []).map((e) => e.atSec)).filter(Number.isFinite)
    if (allDayFixSecs.length || allEventSecs.length) {
      bundle.fromSec = Math.max(bundle.dayStartSec, Math.min(...allDayFixSecs, ...allEventSecs))
      bundle.fromIso = secToBjIso(bundle.fromSec)
    }

    rebuildTimelineMeta(state.live)

    if (state.live.followingLive) {
      state.live.curSec = bundle.toSec
      state.live.posFloat = bundle.toSec
      if (state.mode === 'live') {
        syncTimelineControlsFromSession(state.live)
        renderTimelineView(bundle.toSec, { panIfFollow: true })
      }
    } else {
      state.live.pendingPoints += totalNewPoints
      state.live.pendingEvents += totalNewEvents
      if (state.mode === 'live') {
        syncTimelineControlsFromSession(state.live)
        updateDockChrome()
      }
    }

    if (state.mode === 'bottle' && state.bottle.data) {
      const activeTrip = state.bottle.data.trips[state.bottle.selectedTripIndex]
      if (activeTrip?.open && totalNewPoints > 0) {
        const car = bundle.cars.find((c) => c.plate === activeTrip.plate)
        if (car) {
          const pts = (car.track?.points || []).filter((p) => p.t >= activeTrip.startSec)
          if (pts.length > (activeTrip.track?.points?.length || 0)) {
            activeTrip.track.points = pts
            activeTrip.track.contextPoints = car.track.points
            activeTrip.track.lastInTripPoint = pts[pts.length - 1]
            renderBottleView({ keepViewport: true })
          }
        }
      }
    }
    return { reloadDay: false }
  })()

  state.live.deltaInFlightPromise = run
  try {
    const result = await run
    if (result?.reloadDay) {
      state.live.deltaInFlightPromise = null
      await loadLiveDayBundle({ forceFit: false, fresh: true })
    }
  } catch (err) {
    if (state.mode === 'live' && state.live.followingLive) {
      setBanner(`增量刷新异常（保留已有轨迹）：${err.message}`, 'warn')
    }
  } finally {
    if (state.live.deltaInFlightPromise === run) {
      state.live.deltaInFlightPromise = null
      state.live.deltaInFlightWithCargo = false
    }
  }
}

function enterLiveScrub(targetSec) {
  pauseActivePlayback()
  const bundle = state.live.bundle
  if (!bundle) return
  state.live.followingLive = false
  const clamped = Math.min(bundle.toSec, Math.max(bundle.fromSec, Math.floor(targetSec)))
  state.live.curSec = clamped
  state.live.posFloat = clamped
  updateDockChrome()
  renderTimelineView(clamped, { panIfFollow: true })
}

async function returnToLive() {
  pauseActivePlayback()
  state.pickBasisNote = null
  if (state.live.dayRolledOver) {
    await loadLiveDayBundle({ forceFit: false, fresh: true })
    return
  }
  state.live.followingLive = true
  state.live.pendingPoints = 0
  state.live.pendingEvents = 0
  updateDockChrome()
  await pollLiveDelta({ includeCargo: true, forceCargo: true })
  if (state.live.bundle) {
    state.live.curSec = state.live.bundle.toSec
    state.live.posFloat = state.live.bundle.toSec
    syncTimelineControlsFromSession(state.live)
    renderTimelineView(state.live.curSec, { panIfFollow: true })
  }
}

function shouldAutoPollNow() {
  if (!$('chkAutoRefresh').checked || document.hidden) return false
  if (state.mode === 'live') return true
  if (state.mode === 'bottle' && state.bottle.data) {
    const activeTrip = state.bottle.data.trips[state.bottle.selectedTripIndex]
    return Boolean(activeTrip?.open)
  }
  return false
}

function startLiveTimer() {
  stopLiveTimer()
  if (!$('chkAutoRefresh').checked) return
  state.live.timer = setInterval(() => {
    if (shouldAutoPollNow()) pollLiveDelta({ includeCargo: false })
  }, 15000)
}

function stopLiveTimer() {
  if (state.live.timer) clearInterval(state.live.timer)
  state.live.timer = null
}

// ============================================================
// 历史时段
// ============================================================
function setReplayLoadingState(loading) {
  for (const id of ['btnLoadReplay', 'btnPreset90m', 'btnPresetCoverage', 'btnPresetYesterday', 'btnPreset1224', 'eventJumpSelect']) {
    const el = $(id)
    if (el) el.disabled = loading
  }
}

function setReplayRangeInputs(fromIso, toIso) {
  $('replayFrom').value = fromIso.slice(0, 19)
  $('replayTo').value = toIso.slice(0, 19)
}

async function loadReplayBundle() {
  pauseActivePlayback()
  const fromSec = parseBjIsoToSec($('replayFrom').value)
  const toSec = parseBjIsoToSec($('replayTo').value)
  if (fromSec == null || toSec == null || toSec <= fromSec) {
    setBanner('请填写有效的北京时间起止范围（结束须晚于开始）', 'error')
    return
  }

  const ticket = ++state.replay.loadTicket
  setReplayLoadingState(true)
  setBanner('正在预取历史时段五车 808 轨迹与 CRM 车存索引…', 'info')
  try {
    const bundle = await apiGet(
      `/api/replay/bundle?from=${encodeURIComponent(secToBjIso(fromSec))}&to=${encodeURIComponent(secToBjIso(toSec))}`
    )
    if (ticket !== state.replay.loadTicket) return
    state.replay.bundle = bundle
    state.replay.curSec = bundle.fromSec
    state.replay.posFloat = bundle.fromSec
    state.pickBasisNote = null
    rebuildTimelineMeta(state.replay)

    const notices = []
    if (bundle.crmError) {
      notices.push(`CRM 车存读取异常（808 历史轨迹仍正常展示）：${bundle.crmError}`)
    }
    const gpsCount = bundle.cars.reduce((s, c) => s + (c.track?.points?.length || 0), 0)
    const carsWithGps = bundle.cars.filter((c) => (c.track?.points?.length || 0) > 0).length
    if (gpsCount === 0) {
      notices.push(
        `所选时段暂无 808 定位数据（定位库覆盖：${bundle.gpsCoverage?.earliestTime?.replace('T', ' ') || '无'} 至 ${bundle.gpsCoverage?.latestTime?.replace('T', ' ') || '无'}）。五车历史车存与事件回放仍完整可用。`
      )
    } else if (carsWithGps < bundle.cars.length) {
      notices.push(`当前时段 ${carsWithGps}/${bundle.cars.length} 辆车有 808 定位数据，无定位车辆仅展示历史车存，未借用未来位置。`)
    }
    if (bundle.crossConflicts?.length) {
      notices.push(`检测到 ${bundle.crossConflicts.length} 处跨车瓶号冲突，请复核流水。`)
    }
    const unreliable = bundle.cars.filter((c) => !c.reliable).map((c) => c.plate)
    if (unreliable.length) {
      notices.push(`${unreliable.join('、')} 历史流水存在待核项，未将未知车存视为零。`)
    }
    setBanner(notices.join('\n'), bundle.crossConflicts?.length ? 'error' : notices.length ? 'warn' : '')

    if (state.mode === 'replay') {
      syncTimelineControlsFromSession(state.replay)
      renderTimelineView(bundle.fromSec, { panIfFollow: false })
      if (gpsCount > 0) {
        setMapEmptyOverlay('')
        fitCurrentModePoints()
      } else {
        map.resetDefaultView()
        setMapEmptyOverlay(
          '该历史时段暂无 808 轨迹数据',
          `自建定位库始于 ${bundle.gpsCoverage?.earliestTime?.replace('T', ' ') || '未知'}。您仍可拖动下方时间轴或按事件回放五车完整历史车存。`
        )
      }
    }
  } catch (err) {
    if (ticket === state.replay.loadTicket) {
      setBanner(`加载历史时段失败：${err.message}`, 'error')
    }
  } finally {
    if (ticket === state.replay.loadTicket) setReplayLoadingState(false)
  }
}

// ============================================================
// 统一时间轴 + 地图 + 右侧检视器渲染
// ============================================================
function rebuildTimelineMeta(sess) {
  const bundle = sess.bundle
  if (!bundle) return
  const stopSet = new Set([bundle.fromSec, bundle.toSec])
  for (const ev of bundle.enrichedEvents || []) stopSet.add(ev.atSec)
  sess.stops = [...stopSet].sort((a, b) => a - b)
}

function updateRailProgress(curSec, fromSec, toSec) {
  const span = Math.max(1, toSec - fromSec)
  const pct = Math.min(100, Math.max(0, ((curSec - fromSec) / span) * 100))
  $('timelineRailFill').style.width = `${pct.toFixed(3)}%`
}

function syncTimelineControlsFromSession(sess) {
  const bundle = sess.bundle
  if (!bundle) return

  const rail = $('timelineRail')
  rail.min = String(bundle.fromSec)
  rail.max = String(bundle.toSec)
  rail.value = String(sess.curSec)
  updateRailProgress(sess.curSec, bundle.fromSec, bundle.toSec)

  $('railStartTime').textContent = bundle.fromIso.slice(5).replace('T', ' ')
  $('railEndTime').textContent = bundle.toIso.slice(5).replace('T', ' ')

  const sel = $('eventJumpSelect')
  sel.replaceChildren()
  const evList = bundle.enrichedEvents || []
  const defOpt = document.createElement('option')
  defOpt.value = ''
  defOpt.textContent = `事件跳转（${evList.length} 笔）`
  sel.appendChild(defOpt)
  for (const ev of evList) {
    const opt = document.createElement('option')
    opt.value = `${ev.atSec}|${ev.plate}`
    const place = eventPlaceLabel(ev, { full: false })
    const cust = place ? ` · ${place}` : ''
    const totalBottles = ev.batches.reduce((n, b) => n + (b.bottles?.length || 0), 0)
    opt.textContent = `${ev.atIso.slice(11)} ${ev.plate} #${ev.revs.join('/')} ${ev.opSummary} ${totalBottles}瓶${cust}`
    sel.appendChild(opt)
  }

  const host = $('timelineEventTicks')
  host.replaceChildren()
  const span = Math.max(1, bundle.toSec - bundle.fromSec)
  const buckets = []
  for (const ev of evList) {
    const pct = ((ev.atSec - bundle.fromSec) / span) * 100
    if (pct < 0 || pct > 100) continue
    const last = buckets[buckets.length - 1]
    if (last && Math.abs(pct - last.pct) < 0.7) last.events.push(ev)
    else buckets.push({ pct, events: [ev] })
  }
  for (const bucket of buckets) {
    const primary = bucket.events[0]
    const tick = document.createElement('span')
    tick.className = 'rail-tick'
    tick.style.left = `${bucket.pct.toFixed(3)}%`
    tick.style.setProperty('--tick-color', carColor(primary.plate))
    tick.title = bucket.events
      .map((ev) => {
        const place = eventPlaceLabel(ev, { full: true })
        return `${ev.atIso.slice(11)} ${ev.plate} #${ev.revs.join('/')} ${ev.opSummary}${place ? ` · ${place}` : ''}`
      })
      .join('\n')
    tick.onclick = () => {
      state.selectedPlate = primary.plate
      state.pickBasisNote = null
      if (state.mode === 'live') enterLiveScrub(primary.atSec)
      else seekActive(primary.atSec)
    }
    host.appendChild(tick)
  }
}

function renderTimelineView(tSec, { panIfFollow = false } = {}) {
  const sess = activeSession()
  const bundle = sess.bundle
  if (!bundle) return
  const clamped = Math.min(bundle.toSec, Math.max(bundle.fromSec, Math.floor(tSec)))
  sess.curSec = clamped
  $('timelineRail').value = String(clamped)
  updateRailProgress(clamped, bundle.fromSec, bundle.toSec)

  const displayStr = secToBjDisplay(clamped)
  $('timelineCurrentClock').textContent = displayStr
  $('cargoAsOfLabel').textContent = bundle.cargoAsOfBj ? `车存截至 ${bundle.cargoAsOfBj.slice(11)}` : '车存待核'

  const isLiveFollowing = state.mode === 'live' && state.live.followingLive
  if (state.mode === 'live') {
    $('fleetPanelTitle').textContent = isLiveFollowing ? '今日五车实时' : '今日轨迹回看'
    const onlineCnt = bundle.cars.filter((c) => ['live', 'parked_ok'].includes(c.freshness?.code)).length
    $('fleetOnlineBadge').textContent = isLiveFollowing ? `${onlineCnt}/${bundle.cars.length} 在线` : `${(bundle.enrichedEvents || []).length} 笔事件`
    updateDockChrome()
  } else {
    $('fleetPanelTitle').textContent = '历史时段回放'
    $('fleetOnlineBadge').textContent = `${(bundle.enrichedEvents || []).length} 笔事件`
    updateDockChrome()
  }

  const tracks = []
  const markers = []
  const eventMarkers = []
  const listEl = $('vehicleCards')
  listEl.replaceChildren()

  let selectedPos = null
  let selectedCar = null
  let selectedState = null

  for (const car of bundle.cars) {
    const color = carColor(car.plate)
    const st = getStateAt(car.states, clamped)
    const pts = car.track?.points || []
    const pos = locateAtTime(pts, clamped)
    const isSelCar = car.plate === state.selectedPlate
    const carTrips = Array.isArray(car.trips) ? car.trips : []
    const pickedTripIdx = isSelCar ? (state.selectedTripByPlate[car.plate] ?? null) : null
    const focusedTrip = pickedTripIdx != null ? carTrips.find((t) => t.index === pickedTripIdx) || null : null

    if (pts.length) {
      if (focusedTrip) {
        // 单趟聚焦模式：该车其余趟次退居极淡底轨，当前选中趟次高饱和实线 + 双向分道呈现
        tracks.push({
          plate: `${car.plate}-ctx`,
          isContextOnly: true,
          interactive: false,
          showArrows: false,
          laneOffsetPx: 0,
          zRank: 0,
          points: pts,
          activeUntilSec: clamped,
          maxGapSec: GAP_SEC
        })
        const tripPts = pts.filter((p) => p.t >= focusedTrip.startSec && p.t <= focusedTrip.endSec)
        if (tripPts.length) {
          tracks.push({
            plate: car.plate,
            color,
            points: tripPts,
            startPoint: tripPts[0],
            activeUntilSec: clamped,
            headPoint:
              pos && clamped >= focusedTrip.startSec && clamped <= focusedTrip.endSec
                ? { lon: pos.displayLon, lat: pos.displayLat, coordFlag: pos.coordFlag }
                : null,
            maxGapSec: GAP_SEC,
            laneOffsetPx: 3.4,
            strokeWidthOverride: 3.7,
            opacityOverride: 1,
            zRank: 4,
            showArrows: true,
            interactive: true
          })
        }
      } else if (carTrips.length >= 2) {
        // 多趟全览模式：较早已完成趟次略柔和细线居中、最新/当前趟次外扩分道高饱和，避免多趟糊成一团
        carTrips.forEach((trItem, idx) => {
          const isLatestTrip = idx === carTrips.length - 1
          const tripPts = pts.filter((p) => p.t >= trItem.startSec && p.t <= trItem.endSec)
          if (!tripPts.length) return
          tracks.push({
            plate: car.plate,
            color,
            points: tripPts,
            startPoint: idx === 0 ? (car.track?.firstTodayFix || tripPts[0]) : null,
            activeUntilSec: clamped,
            headPoint: isLatestTrip && pos ? { lon: pos.displayLon, lat: pos.displayLat, coordFlag: pos.coordFlag } : null,
            maxGapSec: GAP_SEC,
            laneOffsetPx: isLatestTrip ? 4.2 : 2.1,
            strokeWidthOverride: isLatestTrip ? (isSelCar ? 3.6 : 2.8) : 2.2,
            opacityOverride: isLatestTrip ? (isSelCar ? 1 : 0.94) : 0.46,
            arrowOpacityOverride: isLatestTrip ? (isSelCar ? 0.96 : 0.85) : 0.45,
            arrowSpacingPx: isLatestTrip ? 96 : 145,
            zRank: isLatestTrip ? (isSelCar ? 4 : 3) : (isSelCar ? 2 : 1),
            showArrows: true,
            interactive: true
          })
        })
      } else {
        // 单趟或常规全天模式：右侧车道偏移 3.2px 自动将同路段去程与返程拆成 6.4px 平行双轨
        tracks.push({
          plate: car.plate,
          color,
          points: pts,
          startPoint: car.track?.firstTodayFix || pts[0],
          activeUntilSec: clamped,
          headPoint: pos ? { lon: pos.displayLon, lat: pos.displayLat, coordFlag: pos.coordFlag } : null,
          maxGapSec: GAP_SEC,
          laneOffsetPx: 3.2,
          zRank: isSelCar ? 3 : 2,
          showArrows: true,
          interactive: true
        })
      }
    }

    for (const ev of mapRows(ledgerRows(car, GAP_SEC), clamped)) {
      if (!ev.location?.reliable || ev.atSec > clamped) continue
      if (focusedTrip && (ev.atSec < focusedTrip.startSec || ev.atSec > focusedTrip.endSec)) continue
      const placeName = ledgerPlace(ev)
      const kind = ev.detail || ev.direction === 'sale_out' || ev.direction === 'sale_back'
        ? 'sale'
        : ev.direction === 'load'
          ? 'load'
          : ev.direction === 'unload'
            ? 'unload'
            : 'other'
      eventMarkers.push({
        plate: car.plate,
        kind,
        color: ev.isBackfill || ev.projection ? '#a45b08' : color,
        lon: ev.location.lon, lat: ev.location.lat, coordFlag: ev.location.coordFlag,
        shortTag: ev.isBackfill ? '补' : ev.detail ? '销' : eventShortTag(ev.opSummary),
        placeName,
        tooltip: `${ev.plate} #${ev.refs || ev.rev} ${ev.opSummary} ${ev.summary || ev.numbers.length+'瓶'} · ${ev.atIso.replace('T', ' ')} · ${placeName} · ${ev.detail || ev.numbers.join('、')}`,
        event: ev
      })
    }

    if (pos) {
      const countText = st ? `${st.full.length}重 ${st.empty.length}空` : '待核'
      const totalBottles = st ? `${st.full.length + st.empty.length}瓶` : '待核'
      const suffix = pos.modeCode === 'interpolated' ? ' 估' : pos.modeCode === 'gap' ? ' 过期' : ''
      markers.push({
        plate: car.plate,
        color,
        lon: pos.displayLon,
        lat: pos.displayLat,
        coordFlag: pos.coordFlag,
        interrupted: pos.modeCode === 'gap',
        label: `${car.plate} · ${totalBottles}${suffix}`,
        timeTag: `${pos.localTime.slice(11)} · ${countText}`,
        subLabel: `${pos.localTime.slice(11)} · ${pos.mode}`,
        badge: countText
      })
    }

    if (car.plate === state.selectedPlate) {
      selectedPos = pos
      selectedCar = car
      selectedState = st
    }

    const fm = isLiveFollowing ? freshnessMeta(car.freshness) : null
    const dotCls = isLiveFollowing
      ? fm.dot
      : !pos
        ? 'dot-muted'
        : pos.modeCode === 'exact'
          ? 'dot-ok'
          : pos.modeCode === 'interpolated'
            ? 'dot-info'
            : pos.modeCode === 'gap'
              ? 'dot-err'
              : 'dot-muted'

    const row = document.createElement('div')
    row.className = 'car-row' + (car.plate === state.selectedPlate ? ' selected' : '')
    row.setAttribute('role', 'option')
    row.setAttribute('tabindex', '0')
    row.setAttribute('aria-selected', String(car.plate === state.selectedPlate))
    const vUrl = carVideoUrl(car.plate)
    row.innerHTML = `
      <span class="car-swatch" style="--car-ink:${escapeHtml(color)}"></span>
      <span class="car-row-plate">${escapeHtml(car.plate)}</span>
      <span class="car-row-meta">
        <span class="status-dot-inline ${dotCls}"></span>
        <span class="mono-num">${escapeHtml(pos ? pos.localTime.slice(11) : '无定位')}</span>
        <span>${escapeHtml(isLiveFollowing ? fm.short : (pos ? pos.mode : '无点'))}</span>
      </span>
      <span class="car-row-cargo">${
        st
          ? `${st.full.length}重 <span class="cargo-empty-num">${st.empty.length}空</span>`
          : '<span class="cargo-unknown">待核</span>'
      }</span>
      <a class="car-row-video" href="${escapeHtml(vUrl)}" target="_blank" rel="noopener noreferrer" title="打开 ${escapeHtml(car.plate)} 华兰实时视频" aria-label="打开 ${escapeHtml(car.plate)} 华兰实时视频">
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="1.8" y="4" width="8.6" height="8" rx="1.6"/>
          <path d="M10.4 6.8l3.8-2v6.4l-3.8-2"/>
        </svg>
      </a>
    `
    const vLink = row.querySelector('.car-row-video')
    if (vLink) vLink.addEventListener('click', (ev) => ev.stopPropagation())
    const selectThisCar = () => {
      state.selectedPlate = car.plate
      state.pickBasisNote = null
      renderTimelineView(sess.curSec, { panIfFollow: true })
    }
    row.onclick = selectThisCar
    row.onkeydown = (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault()
        selectThisCar()
      }
    }
    listEl.appendChild(row)
  }

  map.setScene({
    station: STATION_FENCE,
    tracks,
    markers,
    eventMarkers,
    selectedPlate: state.selectedPlate
  })

  if (panIfFollow && $('chkFollowCar').checked && selectedPos) {
    map.centerOn(selectedPos.displayLon, selectedPos.displayLat, selectedPos.coordFlag)
  }

  const activeCar = selectedCar || bundle.cars[0]
  syncTopbarVideoLink(activeCar?.plate)
  renderVehicleInspector(activeCar, selectedState, selectedPos, clamped)
}

function appendStopChoices(feed,ev) {
  const section = document.createElement('section')
  section.className = 'delivery-choices'
  const title = document.createElement('strong')
  title.textContent = (ev.customerName || '本单') + ' · 确认配送位置'
  section.append(title)
  for (const choice of ev.projection.offers) {
    const row = document.createElement('div')
    const time = '第' + choice.trip + '趟 · ' + choice.from.slice(11) + '–' + choice.to.slice(11)
    const preview = document.createElement('button')
    preview.textContent = time + '\n' + choice.lon.toFixed(5) + ', ' + choice.lat.toFixed(5)
    preview.title = '在地图查看'
    preview.onclick = () => {
      const t = parseBjIsoToSec(choice.from)
      const session = activeSession()
      if (t < session.bundle.fromSec || t > session.bundle.toSec) {
        setBanner('请查询该业务日全天，再查看此停靠点。','info')
        return
      }
      delete state.selectedTripByPlate[ev.plate]
      if (state.mode === 'live') enterLiveScrub(t)
      else seekActive(t)
      map.fitPoints([choice],100)
    }
    const confirm = document.createElement('button')
    confirm.textContent = '确认此处'
    confirm.onclick = async () => {
      if (!window.confirm([ev.plate + ' · ' + ev.projection.date + ' · ' + ev.customerName,time,
        preview.textContent.split('\n')[1], '保存此位置供五辆车共同匹配？仅更新轨迹档案。'].join('\n'))) return
      confirm.disabled = true
      try {
        const headers = {'Content-Type':'application/json','X-Fleet-Review':'1'}
        const token = getSavedToken()
        if (token) headers['X-Fleet-Token'] = token
        const res = await fetch('/api/delivery/confirm',{method:'POST',headers,
          body:JSON.stringify({plate:ev.plate,date:ev.projection.date,key:choice.key})})
        const data = await res.json()
        if (!res.ok || !data.data?.saved) throw Error(data.msg || '未能保存档案')
        state.bottle.data = null
        if (state.mode === 'live') await loadLiveDayBundle({fresh:true})
        else if (state.mode === 'replay') await loadReplayBundle()
        setBanner('配送位置已保存，五车共享。','info')
      } catch (err) { confirm.disabled = false; setBanner(err.message,'error') }
    }
    row.append(preview,confirm)
    section.append(row)
  }
  feed.append(section)
}

function renderVehicleInspector(car, st, pos, tSec) {
  const headHost = $('vehicleHeaderArea')
  const bodyHost = $('vehicleDetail')
  headHost.replaceChildren()
  bodyHost.replaceChildren()
  if (!car) return

  const isLiveFollowing = state.mode === 'live' && state.live.followingLive
  const crewText = formatCrewNames(car.assignedNames)
  const color = carColor(car.plate)
  const fm = isLiveFollowing ? freshnessMeta(car.freshness) : null
  const isStalePos = Boolean(pos && pos.modeCode === 'gap')

  const isInStation =
    Boolean(pos) &&
    haversineMeters(pos.displayLon, pos.displayLat, STATION_FENCE.lon, STATION_FENCE.lat) <= STATION_FENCE.enterRadiusM
  const plateVideoUrl = carVideoUrl(car.plate)

  // 1. 固定抬头 + 精炼 2×2 遥测条（彻底删除与底部时间轴重复的“当前视图时刻”）
  headHost.innerHTML = `
    <div class="inspector-head">
      <div>
        <div class="inspector-plate-line">
          <span class="car-swatch" style="--car-ink:${escapeHtml(color)}"></span>
          <h3 class="inspector-plate">${escapeHtml(car.plate)}</h3>
        </div>
        <div class="inspector-crew">${crewText ? `司乘：${escapeHtml(crewText)}` : `轨迹 ${car.track?.totalInRange ?? 0} 点 · 流水 ${car.events?.length ?? 0} 批`}</div>
      </div>
      <div class="inspector-head-actions">
        <a class="btn-video-inline" href="${escapeHtml(plateVideoUrl)}" target="_blank" rel="noopener noreferrer" title="打开 ${escapeHtml(car.plate)} 华兰实时视频">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="1.8" y="4" width="8.6" height="8" rx="1.6"/>
            <path d="M10.4 6.8l3.8-2v6.4l-3.8-2"/>
          </svg>
          <span>实时视频</span>
        </a>
        ${
          isLiveFollowing
            ? `<span class="state-tag ${fm.tag}"><span class="status-dot-inline ${fm.dot}"></span>${escapeHtml(fm.label)}</span>`
            : `<span class="state-tag ${car.reliable ? 'tag-ok' : 'tag-warn'}">${car.reliable ? '流水完整' : '存在待核项'}</span>`
        }
      </div>
    </div>
    <div class="telemetry-strip">
      <div class="telemetry-cell">
        <div class="telemetry-label">${isStalePos ? '最后已知定位（已过期）' : '定位时间与模式'}</div>
        <div class="telemetry-value mono">${escapeHtml(pos ? pos.localTime.slice(5).replace('T', ' ') : '无历史定位')}</div>
        <div class="telemetry-sub">${escapeHtml(pos ? `${pos.mode} · ${formatAgeCompact(pos.ageSec)}` : '未借用未来位置')}</div>
        ${isInStation ? `<div class="telemetry-sub" title="${escapeHtml(STATION_FENCE.name)}">位于：${escapeHtml(STATION_FENCE.shortName)}</div>` : ''}
      </div>
      <div class="telemetry-cell">
        <div class="telemetry-label">坐标 / 速度 / 首点</div>
        <div class="telemetry-value mono">${pos ? `${pos.displayLon.toFixed(5)}, ${pos.displayLat.toFixed(5)}` : '未知'}</div>
        <div class="telemetry-sub">${pos ? `${pos.speedKmh.toFixed(1)} km/h` : '速度未知'} · 首点 ${escapeHtml(car.track?.firstTodayFix ? car.track.firstTodayFix.localTime.slice(11) : '无')}</div>
        <div class="telemetry-sub">方向 / ACC：未知</div>
      </div>
    </div>
  `

  // 1.5 出站趟次极简胶囊条（解决多次出站回站重叠查看问题）
  const carTrips = Array.isArray(car.trips) ? car.trips : []
  if (carTrips.length > 0) {
    const pickedIdx = state.selectedTripByPlate[car.plate] ?? null
    const focused = pickedIdx != null ? carTrips.find((t) => t.index === pickedIdx) || null : null
    const strip = document.createElement('div')
    strip.className = 'trip-strip'

    const stripHead = document.createElement('div')
    stripHead.className = 'trip-strip-head'
    stripHead.title = `以${STATION_FENCE.name}为基准自动切分出站与回站趟次`
    stripHead.innerHTML = `<span class="trip-strip-title">出站趟次（${carTrips.length} 趟）</span><span>以${escapeHtml(STATION_FENCE.shortName)}为基准</span>`
    strip.appendChild(stripHead)

    const pills = document.createElement('div')
    pills.className = 'trip-pills'
    pills.setAttribute('role', 'group')
    pills.setAttribute('aria-label', '选择出站趟次')

    const allBtn = document.createElement('button')
    allBtn.className = 'trip-pill' + (focused == null ? ' active' : '')
    allBtn.textContent = `全部 (${carTrips.length}趟)`
    allBtn.onclick = () => {
      state.selectedTripByPlate[car.plate] = null
      renderTimelineView(activeSession().curSec, { panIfFollow: false })
    }
    pills.appendChild(allBtn)

    for (const tr of carTrips) {
      const btn = document.createElement('button')
      btn.className = 'trip-pill' + (focused?.index === tr.index ? ' active' : '')
      const timeRange = `${tr.startIso.slice(11, 16)}–${tr.returned ? tr.endIso.slice(11, 16) : '在途'}`
      btn.innerHTML = `
        <span class="trip-pill-dot${tr.returned ? '' : ' enroute'}"></span>
        <span>${escapeHtml(tr.label)}</span>
        <span class="trip-pill-time">${escapeHtml(timeRange)}</span>
      `
      btn.title = `${tr.label}：自${STATION_FENCE.name}出发 ${tr.startIso.slice(11)} → ${tr.returned ? tr.endIso.slice(11) + '（已回站）' : '在途'} · 约 ${tr.distanceKm} km${tr.saleCount ? ` · ${tr.saleCount} 笔销售` : ''}`
      btn.onclick = () => {
        state.selectedTripByPlate[car.plate] = tr.index
        renderTimelineView(activeSession().curSec, { panIfFollow: false })
        const tripPts = (car.track?.points || []).filter((p) => p.t >= tr.startSec && p.t <= tr.endSec)
        if (tripPts.length) map.fitPoints(tripPts, 90)
      }
      pills.appendChild(btn)
    }
    strip.appendChild(pills)

    if (focused) {
      const focusBar = document.createElement('div')
      focusBar.className = 'trip-focus-bar'
      const desc = document.createElement('span')
      desc.className = 'mono-num'
      desc.textContent = `${focused.label} · ${focused.returned ? '已回站' : '在途'} · ${focused.distanceKm}km${focused.saleCount ? ` · ${focused.saleCount}销` : ''}`
      const acts = document.createElement('span')
      acts.className = 'trip-focus-actions'

      const fitBtn = document.createElement('button')
      fitBtn.className = 'trip-mini-link'
      fitBtn.textContent = '适配本趟'
      fitBtn.onclick = () => {
        const tripPts = (car.track?.points || []).filter((p) => p.t >= focused.startSec && p.t <= focused.endSec)
        if (tripPts.length) map.fitPoints(tripPts, 90)
      }

      const replayBtn = document.createElement('button')
      replayBtn.className = 'trip-mini-link'
      replayBtn.textContent = '从出站回看'
      replayBtn.onclick = () => {
        state.pickBasisNote = null
        if (state.mode === 'live') enterLiveScrub(focused.startSec)
        else seekActive(focused.startSec)
      }

      acts.append(fitBtn, replayBtn)
      focusBar.append(desc, acts)
      strip.appendChild(focusBar)
    }

    headHost.appendChild(strip)
  }

  // 更新子页签计数徽标
  const totalBottles = st ? st.full.length + st.empty.length + (st.unknown?.length || 0) : '?'
  $('subtabCargoCount').textContent = String(totalBottles)
  const rows = ledgerRows(car, GAP_SEC)
  const reviews = rows.filter(ev => ev.projection?.offers?.length).length
  $('subtabEventsCount').textContent = reviews ? rows.length + ' · ' + reviews + '待确认' : String(rows.length)

  // 2. 顶部必要的单据/估算提示（两个子页签上方均可见，确保点击轨迹或事件立刻有反馈）
  if (state.pickBasisNote && state.pickBasisNote.plate === car.plate && state.pickBasisNote.tSec === tSec) {
    const note = document.createElement('div')
    note.className = 'inline-notice info'
    note.textContent = `${state.pickBasisNote.estimated ? '估算位置与时刻 · ' : '轨迹拾取 · '}${state.pickBasisNote.basis}`
    bodyHost.appendChild(note)
  } else if (pos?.modeCode === 'interpolated' && pos.basis) {
    const note = document.createElement('div')
    note.className = 'inline-notice info'
    note.textContent = `估算位置 · ${pos.basis}`
    bodyHost.appendChild(note)
  }

  if (car.issues?.length) {
    const box = document.createElement('div')
    box.className = 'inline-notice error'
    box.textContent = car.issues.join('\n')
    bodyHost.appendChild(box)
  }
  if (car.warnings?.length) {
    const box = document.createElement('div')
    box.className = 'inline-notice'
    box.textContent = car.warnings.join('\n')
    bodyHost.appendChild(box)
  }

  // 若当前秒正好发生业务事件，无论在哪个子页签都突出展示本秒变更对比卡
  const atEv = (car.enrichedEvents || []).find((e) => e.atSec === tSec)
  if (atEv) {
    const card = document.createElement('div')
    card.className = 'event-detail-card'
    const diffHtml =
      atEv.beforeCounts && atEv.afterCounts
        ? `${atEv.beforeCounts.full}重 ${atEv.beforeCounts.empty}空 → ${atEv.afterCounts.full}重 ${atEv.afterCounts.empty}空`
        : ''
    const deltaLines = []
    if (atEv.delta.addedFull.length) deltaLines.push(`<span class="delta-plus">+装入重瓶(${atEv.delta.addedFull.length})</span>：${escapeHtml(atEv.delta.addedFull.join('、'))}`)
    if (atEv.delta.removedFull.length) deltaLines.push(`<span class="delta-minus">-出/卸重瓶(${atEv.delta.removedFull.length})</span>：${escapeHtml(atEv.delta.removedFull.join('、'))}`)
    if (atEv.delta.addedEmpty.length) deltaLines.push(`<span class="delta-plus">+收回空瓶(${atEv.delta.addedEmpty.length})</span>：${escapeHtml(atEv.delta.addedEmpty.join('、'))}`)
    if (atEv.delta.removedEmpty.length) deltaLines.push(`<span class="delta-minus">-卸下空瓶(${atEv.delta.removedEmpty.length})</span>：${escapeHtml(atEv.delta.removedEmpty.join('、'))}`)

    const atPlace = eventPlaceLabel(atEv, { full: true })
    const singleSaleIds = [...new Set((atEv.batches || []).map((b) => b.saleId).filter(Boolean))]
    const isSingleSalePair =
      singleSaleIds.length === 1 &&
      (atEv.batches || []).length === 2 &&
      (atEv.batches || []).some((b) => b.direction === 'sale_out') &&
      (atEv.batches || []).some((b) => b.direction === 'sale_back')
    const atTitle = isSingleSalePair ? '销售单（出瓶+回瓶）' : atEv.opSummary
    card.innerHTML = `
      <div class="event-detail-head">
        <span class="event-detail-title">${escapeHtml(atTitle)}${atPlace ? ` · ${escapeHtml(atPlace)}` : ''}</span>
        <span class="section-qty">#${escapeHtml(atEv.revs.join(' / #'))}</span>
      </div>
      ${diffHtml ? `<div class="event-count-diff">本秒车存变化：${escapeHtml(diffHtml)}</div>` : ''}
      <div class="event-delta-line">${deltaLines.join('<br>')}</div>
    `
    bodyHost.appendChild(card)
  }

  // 3. 按子页签渲染主体
  if (state.subtab === 'cargo') {
    if (!st) {
      const box = document.createElement('div')
      box.className = 'inline-notice error'
      box.textContent = '无法还原此时刻车存，系统不会将未知车存显示为零。'
      bodyHost.appendChild(box)
      return
    }
    appendBottleChipsSection(bodyHost, '重瓶', st.full, 'full')
    appendBottleChipsSection(bodyHost, '空瓶', st.empty, 'empty')
    if (st.unknown?.length) {
      appendBottleChipsSection(bodyHost, '重空待核瓶', st.unknown, 'unknown')
    }
  } else {
    const feed = document.createElement('div')
    feed.className = 'activity-list'
    if (!rows.length) feed.textContent = '当前时段内该车暂无业务流水。'
    if (rows.some(ev => ev.isBackfill && !ev.projection)) {
      const hint = document.createElement('div')
      hint.className = 'inline-notice'
      hint.textContent = '补录按录入时间排列。地图橙色标记仅供参考，表示录入前车位，实际作业地点待核。'
      feed.appendChild(hint)
    }
    for (const ev of rows) {
      const btn = document.createElement('button')
      const pick = state.ledgerPick
      const samePickedSale = Boolean(pick?.detail && pick?.saleId && ev.saleId && pick.plate === car.plate && ev.saleId === pick.saleId)
      const active = samePickedSale || (ev.atSec === tSec && (pick?.plate !== car.plate || pick.atSec !== tSec || pick.rev === ev.rev))
      btn.className = 'activity-row' + (active ? ' active' : '')
      btn.style.setProperty('--act-dot', ev.isBackfill || ev.projection ? '#a45b08' : color)
      const before = ev.beforeCounts
      const after = ev.afterCounts
      const counts = before && after && !before.unknown && !after.unknown
        ? `${before.full}重${before.empty}空 → ${after.full}重${after.empty}空` : ''
      const label = ev.isBackfill || ev.projection ? ledgerPlace(ev) : [eventPlaceLabel(ev), ev.fieldNote || eventLocationTag(ev)].filter(Boolean).join(' · ')
      btn.innerHTML = `
        <div class="activity-top">
          <span class="activity-title">#${escapeHtml(ev.rev)} ${escapeHtml(ev.opSummary)} · ${ev.numbers.length}瓶</span>
          <span class="activity-time">${ev.isBackfill ? '录于 ' : ''}${escapeHtml(ev.atIso.slice(5).replace('T', ' '))}</span>
        </div>
        <div class="ledger-numbers">${escapeHtml(ev.numbers.join('、'))}</div>
        <div class="activity-sub">${escapeHtml(label)}</div>
        ${counts ? '<div class="activity-sub mono-num">' + escapeHtml(counts) + '</div>' : ''}
      `
      btn.disabled = Boolean(ev.projection && !ev.projection.estimated)
      btn.onclick = () => pickLedgerRow(ev)
      feed.appendChild(btn)
      if (ev.projection?.offers?.length) appendStopChoices(feed,ev)
    }
    bodyHost.appendChild(feed)
  }
}

function appendBottleChipsSection(container, label, list, kind) {
  const sec = document.createElement('div')
  sec.className = 'cargo-section'

  const bar = document.createElement('div')
  bar.className = 'section-bar'
  const left = document.createElement('span')
  left.className = 'section-heading'
  left.innerHTML = `${label} <span class="section-qty">${list.length}</span>`
  bar.appendChild(left)

  if (list.length) {
    const copyBtn = document.createElement('button')
    copyBtn.className = 'copy-mini-btn'
    copyBtn.textContent = '复制瓶号'
    copyBtn.onclick = () => {
      const txt = list.join('、')
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(txt).then(() => {
          copyBtn.textContent = '已复制'
          setTimeout(() => { copyBtn.textContent = '复制瓶号' }, 1400)
        }).catch(() => {})
      }
    }
    bar.appendChild(copyBtn)
  }
  sec.appendChild(bar)

  if (!list.length) {
    const empty = document.createElement('p')
    empty.className = 'empty-hint'
    empty.textContent = `当前无${label}`
    sec.appendChild(empty)
  } else {
    const grid = document.createElement('div')
    grid.className = 'bottle-grid'
    for (const no of list) {
      const btn = document.createElement('button')
      btn.className = `bottle-chip bottle-chip-${kind}`
      btn.textContent = no
      btn.title = `点击反查 ${no} 号瓶历次随车轨迹`
      btn.onclick = () => openBottleTrace(no)
      grid.appendChild(btn)
    }
    sec.appendChild(grid)
  }
  container.appendChild(sec)
}

// ============================================================
// 统一播放控制
// ============================================================
function updatePlayButton(playing) {
  const icon = $('playIcon')
  const label = $('playLabel')
  if (playing) {
    icon.innerHTML = '<rect x="3.5" y="3" width="3.2" height="10" rx="0.8"/><rect x="9.3" y="3" width="3.2" height="10" rx="0.8"/>'
    label.textContent = '暂停'
  } else {
    icon.innerHTML = '<path d="M4.2 3.1L12.6 8l-8.4 4.9V3.1z"/>'
    label.textContent = '播放'
  }
}

function pauseActivePlayback() {
  for (const sess of [state.live, state.replay]) {
    sess.playing = false
    if (sess.rafId) cancelAnimationFrame(sess.rafId)
    sess.rafId = null
  }
  updatePlayButton(false)
  updateDockChrome()
}

function playbackTick(perfNow) {
  const sess = activeSession()
  if (!sess.playing || !sess.bundle) return
  const speed = Number($('replaySpeed').value || 60)
  const dt = (perfNow - sess.lastPerf) / 1000
  sess.lastPerf = perfNow
  sess.posFloat += dt * speed
  const nextSec = Math.min(sess.bundle.toSec, Math.floor(sess.posFloat))
  const reachedEnd = nextSec >= sess.bundle.toSec
  if (nextSec !== sess.curSec && (reachedEnd || perfNow - sess.lastRenderPerf >= PLAYBACK_RENDER_MIN_MS)) {
    sess.lastRenderPerf = perfNow
    renderTimelineView(nextSec, { panIfFollow: true })
  }
  if (reachedEnd) pauseActivePlayback()
  else sess.rafId = requestAnimationFrame(playbackTick)
}

function seekActive(sec) {
  pauseActivePlayback()
  const sess = activeSession()
  if (!sess.bundle) return
  if (state.mode === 'live') state.live.followingLive = false
  const clamped = Math.min(sess.bundle.toSec, Math.max(sess.bundle.fromSec, Math.floor(sec)))
  sess.posFloat = clamped
  renderTimelineView(clamped, { panIfFollow: true })
}

function togglePlay() {
  const sess = activeSession()
  if (!sess.bundle) return
  if (sess.playing) return pauseActivePlayback()
  if (state.mode === 'live') {
    state.live.followingLive = false
    if (sess.curSec >= sess.bundle.toSec) sess.curSec = sess.bundle.fromSec
  } else if (sess.curSec >= sess.bundle.toSec) {
    sess.curSec = sess.bundle.fromSec
  }
  sess.playing = true
  sess.posFloat = sess.curSec
  sess.lastPerf = performance.now()
  sess.lastRenderPerf = 0
  updatePlayButton(true)
  updateDockChrome()
  sess.rafId = requestAnimationFrame(playbackTick)
}

// ============================================================
// 瓶号随车反查
// ============================================================
function openBottleTrace(bottleNo) {
  switchMode('bottle')
  $('bottleInput').value = bottleNo
  runBottleTrace(bottleNo)
}

async function runBottleTrace(bottleNo) {
  const no = String(bottleNo || '').trim().toUpperCase()
  if (!no) return
  const days = Number($('bottleDays').value || 14)
  $('btnTraceBottle').disabled = true
  $('bottleQueryBadge').textContent = '查询中…'
  setBanner(`正在检索 ${no} 号瓶近 ${days} 天在五车上的随车区间与 808 定位…`, 'info')
  try {
    const data = await apiGet(`/api/bottle/trace?no=${encodeURIComponent(no)}&days=${days}`)
    state.bottle.data = data
    state.bottle.selectedTripIndex = 0
    $('bottleQueryBadge').textContent = `${data.trips.length} 段随车`
    setBanner(data.issues?.length ? data.issues.join('\n') : '', data.issues?.length ? 'error' : '')
    renderBottleView()
  } catch (err) {
    $('bottleQueryBadge').textContent = '失败'
    setBanner(`瓶号反查失败：${err.message}`, 'error')
  } finally {
    $('btnTraceBottle').disabled = false
  }
}

function renderBottleView({ keepViewport = false } = {}) {
  const data = state.bottle.data
  const el = $('bottleResult')
  el.replaceChildren()
  if (!data) return

  const arch = data.archive
  const statusMap = { at_customer: '在客户处', in_station: '在站', on_truck: '在车上' }

  const head = document.createElement('div')
  head.className = 'inspector-head'
  head.innerHTML = `
    <div>
      <div class="inspector-plate-line">
        <h3 class="inspector-plate">瓶号 ${escapeHtml(data.bottleNo)}</h3>
      </div>
      <div class="inspector-crew">${arch?.currentCustomerName ? `当前客户：${escapeHtml(arch.currentCustomerName)}` : (arch?.status === 'in_station' ? `当前在站（${escapeHtml(STATION_FENCE.name)}）` : '状态以最新随车段为准')}</div>
    </div>
    <span class="state-tag ${arch ? 'tag-info' : 'tag-warn'}">${escapeHtml(arch ? (statusMap[arch.status] || arch.status) : '未找到档案')}</span>
  `
  el.appendChild(head)

  const strip = document.createElement('div')
  strip.className = 'telemetry-strip'
  strip.style.marginBottom = '12px'
  strip.innerHTML = `
    <div class="telemetry-cell">
      <div class="telemetry-label">档案皮重 / 状态</div>
      <div class="telemetry-value mono">${escapeHtml(arch?.tareWeight != null ? arch.tareWeight + ' kg' : '未知')} · ${arch?.isActive === false ? '停用' : '启用'}</div>
    </div>
    <div class="telemetry-cell">
      <div class="telemetry-label">808 定位库覆盖</div>
      <div class="telemetry-value mono">${escapeHtml(data.gpsCoverage?.earliestTime ? data.gpsCoverage.earliestTime.slice(5, 16).replace('T', ' ') : '无')}</div>
      <div class="telemetry-sub">至 ${escapeHtml(data.gpsCoverage?.latestTime ? data.gpsCoverage.latestTime.slice(5, 16).replace('T', ' ') : '无')}</div>
    </div>
  `
  el.appendChild(strip)

  if (data.lastDelivery) {
    const ld = data.lastDelivery
    const box = document.createElement('div')
    box.className = 'inline-notice info'
    box.innerHTML = `
      <strong>客户交付记录（离车后停止延长，不跟随车辆）</strong><br>
      客户：${escapeHtml(ld.customerName)}<br>
      交付：${escapeHtml(ld.plate || '未知车辆')} · ${escapeHtml(ld.pendingDate ? ld.pendingDate + ' 时间待核' : ld.deliveredAtIso ? ld.deliveredAtIso.replace('T', ' ') : '超出回溯窗口')}<br>
      位置：<span class="mono-num">${escapeHtml(ld.locationBasis?.label || '无 GPS 定位数据')}</span>
    `
    el.appendChild(box)
  }

  if (data.warnings?.length) {
    const wb = document.createElement('div')
    wb.className = 'inline-notice'
    wb.textContent = data.warnings.join('\n')
    el.appendChild(wb)
  }

  const tripsSec = document.createElement('div')
  tripsSec.className = 'cargo-section'
  tripsSec.innerHTML = `
    <div class="section-bar">
      <span class="section-heading">历次随车区间（只高亮随车段，其他淡灰）</span>
      <span class="section-qty">${data.trips.length} 段</span>
    </div>
  `

  if (!data.trips.length) {
    const empty = document.createElement('p')
    empty.className = 'empty-hint'
    empty.textContent = '在当前回溯天数内未查到五车装卸/销售随车记录，可调大回溯天数重试。'
    tripsSec.appendChild(empty)
  } else {
    const list = document.createElement('div')
    list.className = 'trip-list'
    data.trips.forEach((trip, idx) => {
      const color = carColor(trip.plate)
      const row = document.createElement('button')
      row.className = 'trip-row' + (idx === state.bottle.selectedTripIndex ? ' active' : '')
      const kindLabel = trip.kind === 'full' ? '重瓶' : trip.kind === 'empty' ? '空瓶' : '待核'
      const rangeStr = trip.projection && !trip.estimated ? trip.projection.date + ' · 随车时段待核' : `${trip.startIso ? trip.startIso.replace('T', ' ') : '未知上车'} → ${trip.open ? '仍在车上(延至最新)' : (trip.endIso || '').replace('T', ' ')}`
      const custStr = [
        trip.entryCustomerName ? `回收：${trip.entryCustomerName}` : '',
        trip.exitCustomerName ? `交付：${trip.exitCustomerName}` : ''
      ].filter(Boolean).join(' ｜ ')

      row.innerHTML = `
        <div class="trip-row-top">
          <span class="trip-row-title">
            <span class="car-swatch" style="--car-ink:${escapeHtml(color)}"></span>
            <span class="mono-num">${escapeHtml(trip.plate)}</span>
            <span>${escapeHtml(kindLabel)}</span>
          </span>
          <span class="state-tag ${trip.track?.points?.length ? 'tag-ok' : 'tag-muted'}">${trip.track?.points?.length ? trip.track.points.length + ' 定位点' : '无轨迹'}</span>
        </div>
        <div class="trip-row-body">
          <div>#${escapeHtml(trip.entryRev ?? '?')} ${escapeHtml(trip.entryOp)} → ${trip.exitRev ? '#' + escapeHtml(trip.exitRev) + ' ' : ''}${escapeHtml(trip.exitOp)}</div>
          <div class="mono-num">${escapeHtml(rangeStr)}</div>
          ${custStr ? `<div>${escapeHtml(custStr)}</div>` : ''}
          ${trip.track?.reason ? `<div>${escapeHtml(trip.track.reason)}</div>` : ''}
        </div>
      `
      row.onclick = () => {
        state.bottle.selectedTripIndex = idx
        renderBottleView()
      }
      list.appendChild(row)
    })
    tripsSec.appendChild(list)
  }
  el.appendChild(tripsSec)

  const activeTrip = data.trips[state.bottle.selectedTripIndex] || null
  syncTopbarVideoLink(activeTrip?.plate || '')
  const tracks = []
  const markers = []
  const fitList = []

  if (activeTrip && activeTrip.track) {
    const color = carColor(activeTrip.plate)
    const ctxPts = activeTrip.track.contextPoints || []
    if (ctxPts.length > 1) {
      tracks.push({
        plate: `${activeTrip.plate}-ctx`,
        isContextOnly: true,
        interactive: false,
        showArrows: false,
        points: ctxPts,
        maxGapSec: GAP_SEC
      })
    }

    const pts = activeTrip.track.points || []
    if (pts.length) {
      tracks.push({
        plate: activeTrip.plate,
        color,
        points: pts,
        maxGapSec: GAP_SEC,
        showArrows: true,
        forceHighlight: true,
        interactive: false
      })
      fitList.push(...pts)
      const firstPt = pts[0]
      const lastPt = pts[pts.length - 1]
      markers.push({
        plate: `${activeTrip.plate}-start`,
        color: '#059669',
        lon: firstPt.lon,
        lat: firstPt.lat,
        coordFlag: firstPt.coordFlag,
        selectable: false,
        label: `上车(${activeTrip.entryOp}) · ${firstPt.localTime.slice(11)}`
      })
      markers.push({
        plate: `${activeTrip.plate}-end`,
        color,
        lon: lastPt.lon,
        lat: lastPt.lat,
        coordFlag: lastPt.coordFlag,
        selectable: false,
        label: activeTrip.open
          ? `仍在车 · ${lastPt.localTime.slice(11)}`
          : `离车(${activeTrip.exitOp}) · ${lastPt.localTime.slice(11)}`
      })
    } else if (activeTrip.track.priorAnchor) {
      const a = activeTrip.track.priorAnchor
      fitList.push(a)
      markers.push({
        plate: `${activeTrip.plate}-anchor`,
        color,
        lon: a.lon,
        lat: a.lat,
        coordFlag: a.coordFlag,
        selectable: false,
        label: `上车参考点 · ${a.localTime.slice(11)}`
      })
    }
  }

  const basis = data.lastDelivery?.locationBasis
  if (basis && Number.isFinite(basis.lon) && Number.isFinite(basis.lat)) {
    fitList.push({ lon: basis.lon, lat: basis.lat, coordFlag: basis.coordFlag ?? 0 })
    markers.push({
      plate: 'delivery-basis',
      color: '#C4551A',
      lon: basis.lon,
      lat: basis.lat,
      coordFlag: basis.coordFlag ?? 0,
      selectable: false,
      label: `交付参考 · ${data.lastDelivery.customerName.slice(0, 8)}`
    })
  }

  map.setScene({ station: STATION_FENCE, tracks, markers, eventMarkers: [], selectedPlate: activeTrip?.plate || null })
  if (fitList.length) {
    setMapEmptyOverlay('')
    if (!keepViewport) map.fitPoints(fitList, 100)
  } else {
    map.resetDefaultView()
    setMapEmptyOverlay(
      `瓶号 ${data.bottleNo} 当前选中区间无 808 空间定位`,
      activeTrip?.track?.reason || '气瓶无独立 GPS，请查看右侧 CRM 随车记录与客户交付依据。'
    )
  }
}

// ============================================================
// 模式切换、视野控制与事件绑定
// ============================================================
function fitCurrentModePoints() {
  const pts = []
  if ((state.mode === 'live' || state.mode === 'replay') && activeSession().bundle) {
    for (const c of activeSession().bundle.cars) {
      for (const p of c.track?.points || []) pts.push({ lon: p.lon, lat: p.lat, coordFlag: p.coordFlag })
    }
  } else if (state.mode === 'bottle' && state.bottle.data) {
    const t = state.bottle.data.trips[state.bottle.selectedTripIndex]
    for (const p of t?.track?.points || []) pts.push({ lon: p.lon, lat: p.lat, coordFlag: p.coordFlag })
  }
  if (pts.length) map.fitPoints(pts, 100)
}

function centerSelectedVehicle() {
  if ((state.mode === 'live' || state.mode === 'replay') && activeSession().bundle) {
    const sess = activeSession()
    const c = sess.bundle.cars.find((x) => x.plate === state.selectedPlate)
    const pos = locateAtTime(c?.track?.points || [], sess.curSec)
    if (pos) map.centerOn(pos.displayLon, pos.displayLat, pos.coordFlag, 16)
  }
}

function switchSubtab(nextSubtab) {
  state.subtab = nextSubtab
  for (const btn of document.querySelectorAll('.subtab-btn')) {
    const active = btn.dataset.subtab === nextSubtab
    btn.classList.toggle('active', active)
    btn.setAttribute('aria-selected', String(active))
  }
  if ((state.mode === 'live' || state.mode === 'replay') && activeSession().bundle) {
    renderTimelineView(activeSession().curSec, { panIfFollow: false })
  }
}

function switchMode(nextMode) {
  pauseActivePlayback()
  map.hideOverlapPicker()
  state.mode = nextMode

  for (const btn of document.querySelectorAll('.tab-btn')) {
    const active = btn.dataset.mode === nextMode
    btn.classList.toggle('active', active)
    btn.setAttribute('aria-selected', String(active))
  }

  $('replayControls').classList.toggle('hidden', nextMode !== 'replay')
  $('bottleControls').classList.toggle('hidden', nextMode !== 'bottle')
  $('timelineBar').classList.toggle('hidden', nextMode === 'bottle')
  $('fleetPanel').classList.toggle('hidden', nextMode === 'bottle')
  $('bottlePanel').classList.toggle('hidden', nextMode !== 'bottle')

  if (nextMode === 'live') {
    setBanner('')
    setMapEmptyOverlay('')
    if (state.live.bundle) {
      syncTimelineControlsFromSession(state.live)
      renderTimelineView(state.live.curSec)
    }
    updateDockChrome()
  } else if (nextMode === 'replay') {
    updateDockChrome()
    if (!state.replay.bundle) {
      applyPresetCoverage()
      loadReplayBundle()
    } else {
      syncTimelineControlsFromSession(state.replay)
      const gpsCount = state.replay.bundle.cars.reduce((s, c) => s + (c.track?.points?.length || 0), 0)
      if (!gpsCount) {
        setMapEmptyOverlay(
          '该历史时段暂无 808 轨迹数据',
          `自建定位库始于 ${state.replay.bundle.gpsCoverage?.earliestTime?.replace('T', ' ') || '未知'}。`
        )
      } else {
        setMapEmptyOverlay('')
      }
      renderTimelineView(state.replay.curSec)
    }
  } else if (nextMode === 'bottle') {
    setBanner('')
    setMapEmptyOverlay('')
    if (state.bottle.data) renderBottleView()
    else {
      map.setScene({ tracks: [], markers: [], eventMarkers: [], selectedPlate: null })
      map.resetDefaultView()
    }
    setTimeout(() => $('bottleInput').focus(), 40)
  }
}

function applyPreset90m() {
  const latest = state.status?.jt808?.latestTime
  const endSec = latest ? parseBjIsoToSec(latest) : Math.floor(Date.now() / 1000)
  setReplayRangeInputs(secToBjIso(endSec - 90 * 60), secToBjIso(endSec))
}

function applyPresetCoverage() {
  const s = state.status?.jt808
  if (s?.earliestTime && s?.latestTime) setReplayRangeInputs(s.earliestTime, s.latestTime)
  else applyPreset90m()
}

function applyPresetYesterday() {
  const nowSec = Math.floor(Date.now() / 1000)
  const yDay = secToBjIso(nowSec - 86400).slice(0, 10)
  setReplayRangeInputs(`${yDay}T00:00:00`, `${yDay}T23:59:59`)
}

function applyPreset1224() {
  setReplayRangeInputs('2026-12-24T14:40:00', '2026-12-24T16:10:00')
}

async function init() {
  absorbTokenFromUrl()
  if (new URLSearchParams(window.location.search).get('debug') === '1') {
    $('btnPreset1224')?.classList.remove('hidden')
  }

  for (const btn of document.querySelectorAll('.tab-btn')) {
    btn.onclick = () => switchMode(btn.dataset.mode)
  }
  for (const btn of document.querySelectorAll('.subtab-btn')) {
    btn.onclick = () => switchSubtab(btn.dataset.subtab)
  }

  $('btnZoomIn').onclick = () => map.zoomBy(1)
  $('btnZoomOut').onclick = () => map.zoomBy(-1)
  $('btnFitAll').onclick = fitCurrentModePoints
  $('btnCenterSelected').onclick = centerSelectedVehicle
  $('mapLayerSelect').onchange = (e) => map.setLayer(e.target.value)
  $('btnCloseAlert').onclick = () => setBanner('')

  $('btnLiveRefresh').onclick = () => pollLiveDelta({ includeCargo: true, forceCargo: true })
  $('btnBackToLive').onclick = returnToLive
  $('chkAutoRefresh').onchange = () => {
    if ($('chkAutoRefresh').checked) startLiveTimer()
    else stopLiveTimer()
  }

  $('btnLoadReplay').onclick = loadReplayBundle
  $('btnPreset90m').onclick = () => { applyPreset90m(); loadReplayBundle() }
  $('btnPresetCoverage').onclick = () => { applyPresetCoverage(); loadReplayBundle() }
  $('btnPresetYesterday').onclick = () => { applyPresetYesterday(); loadReplayBundle() }
  $('btnPreset1224').onclick = () => { applyPreset1224(); loadReplayBundle() }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && shouldAutoPollNow()) {
      pollLiveDelta({ includeCargo: true })
    }
  })

  $('vehicleCards').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    const sess = activeSession()
    const cars = sess.bundle?.cars || []
    if (!cars.length) return
    e.preventDefault()
    const idx = cars.findIndex((c) => c.plate === state.selectedPlate)
    const nextIdx = e.key === 'ArrowDown' ? (idx + 1) % cars.length : (idx - 1 + cars.length) % cars.length
    state.selectedPlate = cars[nextIdx].plate
    state.pickBasisNote = null
    renderTimelineView(sess.curSec, { panIfFollow: true })
    const btn = $('vehicleCards').children[nextIdx]
    if (btn) btn.focus()
  })

  $('btnPlayPause').onclick = togglePlay
  $('timelineRail').oninput = (e) => {
    state.pickBasisNote = null
    seekActive(Number(e.target.value))
  }
  $('btnMinus1s').onclick = () => {
    state.pickBasisNote = null
    seekActive(activeSession().curSec - 1)
  }
  $('btnPlus1s').onclick = () => {
    state.pickBasisNote = null
    seekActive(activeSession().curSec + 1)
  }
  $('btnPrevEvent').onclick = () => {
    state.pickBasisNote = null
    const sess = activeSession()
    const prev = sess.stops.filter((t) => t < sess.curSec).slice(-1)[0]
    seekActive(prev ?? sess.bundle?.fromSec ?? 0)
  }
  $('btnNextEvent').onclick = () => {
    state.pickBasisNote = null
    const sess = activeSession()
    const next = sess.stops.find((t) => t > sess.curSec)
    seekActive(next ?? sess.bundle?.toSec ?? 0)
  }
  $('eventJumpSelect').onchange = (e) => {
    if (!e.target.value) return
    const [secStr, plate] = e.target.value.split('|')
    if (plate) state.selectedPlate = plate
    state.pickBasisNote = null
    seekActive(Number(secStr))
    e.target.value = ''
  }

  $('bottleControls').onsubmit = (e) => {
    e.preventDefault()
    runBottleTrace($('bottleInput').value)
  }

  document.addEventListener('keydown', (e) => {
    if (state.mode === 'bottle' || !activeSession().bundle) return
    const tag = (e.target?.tagName || '').toUpperCase()
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(tag)) return
    if (e.code === 'Space') {
      e.preventDefault()
      togglePlay()
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault()
      state.pickBasisNote = null
      seekActive(activeSession().curSec - 1)
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      state.pickBasisNote = null
      seekActive(activeSession().curSec + 1)
    }
  })

  try {
    const meta = await apiGet('/api/meta')
    if (meta.station && Number.isFinite(meta.station.lon) && Number.isFinite(meta.station.lat)) {
      Object.assign(STATION_FENCE, meta.station)
    }
    state.fleetMeta = meta.fleet || []
    if (meta.videoUrl) state.defaultVideoUrl = meta.videoUrl
    for (const f of state.fleetMeta) {
      state.fleetColor.set(f.plate, f.color)
      if (f.videoUrl) state.fleetVideoUrl.set(f.plate, f.videoUrl)
    }
    syncTopbarVideoLink(state.selectedPlate)
  } catch (err) {
    setBanner(`初始化元数据失败：${err.message}`, 'error')
  }

  await loadLiveDayBundle({ forceFit: true, fresh: true })
  applyPresetCoverage()
  startLiveTimer()
}

init()
