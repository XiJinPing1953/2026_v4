'use strict'

const { parseBjTimeToSec, secToBjIso } = require('./clock')
const { STATION_FENCE, normalizePlate, TRACK_THRESHOLDS } = require('./constants')
const { haversineMeters } = require('./coords')
const { splitVehicleTrips } = require('./trackEngine')
const { classifyBackfillBatch, buildTimelineStates, getStateAt } = require('./cargoEngine')

// 现场确认的是停靠区间，不是精确交接秒。只约束这一次回瓶单，不扩展到同客户其他订单。
const confirmedStops = [
  { plate: '冀A24036', date: '2026-12-26', backRev: 24, from: '11:08:00', to: '11:55:00' }
]

function sameSet(batch, nos) {
  const actual = new Set(batch.bottles.map(b => b.no))
  return nos?.length > 0 && actual.size === batch.bottles.length && actual.size === nos.length &&
    new Set(nos).size === nos.length && nos.every(no => no && actual.has(no))
}

function locateExchange(points, stop) {
  const from = parseBjTimeToSec(stop.date + 'T' + stop.from)
  const to = parseBjTimeToSec(stop.date + 'T' + stop.to)
  const distance = (a, b) => haversineMeters(a.lon, a.lat, b.lon, b.lat)
  const atStation = p => distance(p, STATION_FENCE) <= STATION_FENCE.enterRadiusM
  const trips = splitVehicleTrips(points).filter(t => t.returned && t.startSec < from && t.endSec > to)
  if (trips.length !== 1 || to <= from) return null
  const trip = trips[0]
  const path = points.filter(p => p.t >= trip.startSec && p.t <= trip.endSec)
  if (!atStation(path[0]) || !atStation(path.at(-1)) ||
      path.some((p, i) => i && p.t - path[i-1].t > TRACK_THRESHOLDS.GAP_SEC)) return null
  const parked = path.filter(p => p.t >= from && p.t <= to && Number.isFinite(p.speedKmh) && p.speedKmh <= 2)
  if (parked.length < 3 || parked[0].t - from > 120 || to - parked.at(-1).t > 120 ||
      parked.some((p, i) => atStation(p) || distance(parked[0], p) > 150 ||
        (i && p.t - parked[i-1].t > TRACK_THRESHOLDS.GAP_SEC))) return null
  const mid = (from + to) / 2
  const exchange = parked.reduce((a, b) => Math.abs(a.t - mid) <= Math.abs(b.t - mid) ? a : b)
  return { load: path[0], sale_back: exchange, sale_out: exchange, unload: path.at(-1) }
}

// 只对连续、唯一且逐瓶闭合的电脑补记做投影，不改缓存里的原始批次。
async function projectCargo({ plate, history, getSale, locationStore, fromSec, toSec, bottleNo }) {
  if (!confirmedStops.some(s => s.plate === plate)) return history
  const rows = [...history].sort((a, b) => a.rev - b.rev)
  const changes = new Map()
  for (let i = 0; i + 3 < rows.length; i++) {
    const four = rows.slice(i, i + 4)
    const [back] = four
    const { unload, load, sale_out: out } = Object.fromEntries(four.map(e => [e.direction, e]))
    if (back.direction !== 'sale_back' || !unload || !load || !out || four[3].rev !== back.rev + 3 ||
        load.rev + 1 !== out.rev || load.atSec !== out.atSec ||
        ![unload, load, out].every(e => classifyBackfillBatch(e).isBackfill)) continue
    const date = classifyBackfillBatch(out).businessDate
    const day = parseBjTimeToSec(date + 'T00:00:00')
    if (!day || day > toSec || (day + 86400 <= fromSec && four[3].atSec < fromSec)) continue
    const nos = new Set([...back.bottles, ...out.bottles].map(b => b.no))
    if (bottleNo && !nos.has(bottleNo)) continue
    const ids = [...new Set([back.saleId, ...back.bottles.map(b => b.saleId)].filter(Boolean))]
    if (ids.length !== 1 || (out.saleId && out.saleId !== ids[0])) continue
    const sale = await getSale(ids[0])
    if (!sale || sale.date !== date || normalizePlate(sale.carNo) !== plate || sale.locationCapture ||
        !sameSet(back, sale.backNos) || !sameSet(unload, sale.backNos) ||
        !sameSet(load, sale.outNos) || !sameSet(out, sale.outNos) ||
        nos.size !== sale.outNos.length + sale.backNos.length ||
        rows.some(e => e.direction === 'sale_reversal' &&
          (four.some(b => b.id === e.reversedBatchId) || e.bottles.some(b => nos.has(b.no)) && e.rev > out.rev))) continue
    const stop = confirmedStops.find(s => s.plate === plate && s.date === date && s.backRev === back.rev)
    let fixes = null
    if (stop && locationStore) {
      const hist = await locationStore.getHistory({ plate, from: secToBjIso(day), to: secToBjIso(day + 86399),
        includePrior: false, limit: 10000 }).catch(() => null)
      if (hist && !hist.hasMore) fixes = locateExchange(hist.points, stop)
    }
    if (fixes && (fixes.unload.t > back.atSec || rows.some(e => !four.includes(e) &&
      e.atSec >= fixes.load.t && e.atSec <= four[3].atSec && e.bottles.some(b => nos.has(b.no))))) fixes = null
    for (const row of four) {
      const fix = fixes?.[row.direction]
      const saleRow = row === out || row === back
      const basis = saleRow && stop ? '停靠 ' + stop.from.slice(0,5) + '–' + stop.to.slice(0,5) : row === load ? '出站' : '回站'
      const projection = { recordedIso: row.atIso, date, estimated: Boolean(fix),
        basis: fix ? basis : '缺少可核实的交接区间' }
      changes.set(row.rev, {
        ...row, projection, saleDate: date,
        ...(saleRow ? { saleId: sale.id, customerName: sale.customerName } : {}),
        ...(fix ? { atSec: fix.t, atIso: secToBjIso(fix.t), atMs: fix.t * 1000 } : {})
      })
    }
  }
  return history.map(e => changes.get(e.rev) || e)
}

function projectedTimeline(snapshot, history, start, from, to) {
  const timeline = buildTimelineStates(snapshot, history, start, to)
  if (start < from) {
    const base = getStateAt(timeline.states, from)
    timeline.states = [{ ...base, t: from, atIso: secToBjIso(from) }, ...timeline.states.filter(s => s.t > from)]
    timeline.events = timeline.events.filter(e => e.atSec >= from)
  }
  // 只有业务日、没有行车时间的补录保留账面库存，不在地图上伪造站内交付。
  const pending = e => e.projection && !e.projection.estimated
  timeline.pending = history.filter(e => pending(e) && e.projection.date >= secToBjIso(from).slice(0,10) &&
    e.projection.date <= secToBjIso(to).slice(0,10))
  if (timeline.events.some(pending) || timeline.pending.length)
    timeline.warnings.push('未核实的补录仅按原账面时间计入车存，不能确定当时实载。')
  timeline.events = timeline.events.filter(e => !pending(e))
  if (timeline.events.some(e => e.projection) || history.some(e => e.projection?.estimated && e.atSec <= from &&
    e.projection.date === secToBjIso(from).slice(0,10)))
    timeline.warnings.push('补录推算：出站装车，停靠区间中点换瓶，回站卸车。时间取附近实测点。')
  return timeline
}
module.exports = { locateExchange, projectCargo, projectedTimeline }
