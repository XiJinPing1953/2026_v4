'use strict'

const { parseBjTimeToSec, secToBjIso } = require('./clock')
const { ALLOWED_PLATE_SET, STATION_FENCE, normalizePlate, TRACK_THRESHOLDS } = require('./constants')
const { haversineMeters, toMapCoords } = require('./coords')
const { splitVehicleTrips } = require('./trackEngine')
const { classifyBackfillBatch, buildTimelineStates, getStateAt } = require('./cargoEngine')

const { deliveryStops } = require('./deliveryProfiles')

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

const saleIds = e => [...new Set([e.saleId, ...e.bottles.map(b=>b.saleId)].filter(Boolean))]
const unique = list => list.length === 1 ? list[0] : null
const overlaps = (e,nos) => e.bottles.some(b=>nos.has(b.no))
const manual = e => classifyBackfillBatch(e).isBackfill
const businessDay = e => classifyBackfillBatch(e).businessDate

// 不依赖连续的四个版本号。按业务日期和瓶号集合关联，可穿插其他客户的单据。
async function collectOrders(rows, plate, getSale, fromSec, toSec) {
  const orders = []
  const pairs = rows.flatMap((load,i) => {
    const out = rows[i+1]
    return load.direction === 'load' && manual(load) && out?.direction === 'sale_out' &&
      out.rev === load.rev+1 && manual(out) && load.atSec === out.atSec &&
      sameSet(load,out.bottles.map(b=>b.no)) ? [{load,out}] : []
  })
  const seen = new Set()
  for (const event of rows) {
    if (event.direction !== 'sale_back' && !(event.direction === 'sale_out' && manual(event))) continue
    const id = unique(saleIds(event))
    if (!id || seen.has(id)) continue
    const unloads = rows.filter(e=>e.direction === 'unload' && manual(e) && e.rev > event.rev && sameSet(e,event.bottles.map(b=>b.no)))
    if (event.direction === 'sale_back' && !unloads.length) continue
    if (event.atSec < fromSec - 86400 && !unloads.some(e=>e.atSec >= fromSec) &&
        !pairs.some(p=>p.out.atSec >= fromSec && p.load.rev > event.rev &&
          businessDay(p.out) === event.atIso.slice(0,10))) continue
    seen.add(id)
    const sale = await getSale(id)
    if (!sale || sale.id !== id || normalizePlate(sale.carNo) !== plate || !sale.date ||
        !Array.isArray(sale.outNos) || !Array.isArray(sale.backNos)) continue
    const day = parseBjTimeToSec(sale.date + 'T00:00:00')
    if (!day || day > toSec) continue
    const nos = new Set([...sale.outNos,...sale.backNos])
    if (!nos.size || nos.size !== sale.outNos.length + sale.backNos.length) continue
    const back = unique(rows.filter(e=>e.direction === 'sale_back' && unique(saleIds(e)) === id && sameSet(e,sale.backNos)))
    const unload = back && unique(rows.filter(e=>e.direction === 'unload' && manual(e) && e.rev > back.rev &&
      sameSet(e,sale.backNos) && !rows.some(r=>r.rev>back.rev && r.rev<e.rev && overlaps(r,new Set(sale.backNos)))))
    const pair = unique(pairs.filter(({out})=>businessDay(out) === sale.date && sameSet(out,sale.outNos) &&
      saleIds(out).every(s=>s===id)))
    if ((sale.backNos.length && (!back || !unload)) || (sale.outNos.length && !pair)) continue
    if (back && !pair && !manual(back) && sale.source !== 'manual-v4') continue
    const events = [back,unload,pair?.load,pair?.out].filter(Boolean)
    const last = Math.max(...events.map(e=>e.atSec))
    if (last < fromSec && day+86400 <= fromSec) continue
    if (rows.some(e=>e.direction === 'sale_reversal' && (saleIds(e).includes(id) ||
      events.some(b=>b.id && b.id===e.reversedBatchId) || (e.rev > Math.min(...events.map(b=>b.rev)) &&
      !e.reversedBatchId && overlaps(e,nos))))) continue
    orders.push({sale,day,nos,events,last})
  }
  return orders.filter(o=>!orders.some(other=>other!==o && o.events.some(e=>other.events.includes(e))))
}

async function projectCargo({ plate, history, getSale, locationStore, fromSec, toSec, bottleNo, profiles, review }) {
  if (!ALLOWED_PLATE_SET.has(plate)) return history
  const rows = [...history].sort((a,b)=>a.rev-b.rev)
  const changes = new Map(), days = new Map()
  if (!rows.some(e=>manual(e) && (e.direction==='unload' || e.direction==='sale_out'))) return history
  const orders = await collectOrders(rows,plate,getSale,fromSec,toSec)
  for (const {sale,day,nos,events,last} of orders) {
    if (bottleNo && !nos.has(bottleNo)) continue
    if (!days.has(day)) {
      const hist = locationStore && await locationStore.getHistory({ plate, from:secToBjIso(day),
        to:secToBjIso(day+86399), includePrior:false, limit:10000 }).catch(()=>null)
      const points = hist && !hist.hasMore ? hist.points : []
      days.set(day,{points,stops:deliveryStops(points)})
    }
    const {points,stops} = days.get(day)
    const valid = s => s.unload.t <= last && !rows.some(e=>!events.includes(e) &&
      e.atSec >= s.load.t && e.atSec <= last && overlaps(e,nos))
    const choices = stops.filter(valid)
    let chosen, source = '', offers = []
    const identity = sale.customerId && profiles?.enabled
    const known = identity ? profiles.lookup(sale,plate,choices) : {}
    const capture = sale.locationCapture
    const hasFix = capture && Number(capture.longitude)>0 && Number(capture.latitude)>0
    if (known.exact) {
      const s = known.exact
      const fixes = locateExchange(points,{date:sale.date,from:secToBjIso(s.from).slice(11),to:secToBjIso(s.to).slice(11)})
      if (fixes && valid(fixes) && fixes.sale_out.coordFlag === s.coordFlag &&
          haversineMeters(fixes.sale_out.lon,fixes.sale_out.lat,s.lon,s.lat) <= 120)
        chosen = {...fixes,from:s.from,to:s.to,fix:fixes.sale_out}
      // 仅此笔单据使用核实秒，保留原始 GPS 时间和其他订单的停靠匹配规则。
      if (chosen && s.exchangeSec !== undefined) {
        chosen = Number.isSafeInteger(s.exchangeSec) && s.exchangeSec >= s.from && s.exchangeSec <= s.to
          ? {...chosen, exchangeSec:s.exchangeSec} : null
      }
      source = '已确认'
    } else {
      const matches = hasFix ? choices.filter(s=>{
        const p = toMapCoords(s.fix.lon,s.fix.lat,s.fix.coordFlag,capture.coordinate_type === 'gcj02' ? 'gcj02' : 'wgs84')
        return haversineMeters(p.lon,p.lat,Number(capture.longitude),Number(capture.latitude)) <= 120
      }) : known.matches || []
      const repeated = orders.filter(o=>o.day===day && o.sale.customerId===sale.customerId).length > 1
      if (!repeated) chosen = unique(matches)
      source = hasFix ? '单据定位' : '配送档案'
      if (!chosen && identity) {
        offers = choices.map(s=>profiles.offer(sale,plate,s))
        if (review) for (let i=0;i<offers.length;i++) {
          if (offers[i].key===review.key && sale.date===review.date)
            review.commit = () => profiles.save(sale,plate,choices[i],review.key,review.exchangeSec)
        }
      }
    }
    const basis = chosen ? source+' · 停靠 '+secToBjIso(chosen.from).slice(11,16)+'–'+secToBjIso(chosen.to).slice(11,16)
      : !identity ? '缺少客户档案标识或未启用确认' : !choices.length ? '没有完整趟次或有效停靠' : '请确认停靠点'
    const firstSale = events.find(e=>e.direction.startsWith('sale_'))
    for (const row of events) {
      const saleRow = row.direction.startsWith('sale_')
      const fix = chosen && (saleRow ? chosen.fix : chosen[row.direction])
      const effectiveSec = saleRow && chosen?.exchangeSec !== undefined ? chosen.exchangeSec : fix?.t
      const projection = {recordedIso:row.atIso,date:sale.date,estimated:Boolean(fix),
        basis:!fix || saleRow ? basis : row.direction==='load' ? '出站' : '回站',
        ...(row===firstSale && !bottleNo && offers.length ? {offers} : {})}
      changes.set(row.rev,{...row,projection,saleDate:sale.date,
        ...(saleRow ? {saleId:sale.id,customerName:sale.customerName} : {}),
        ...(fix ? {atSec:effectiveSec,atIso:secToBjIso(effectiveSec),atMs:effectiveSec*1000} : {})})
    }
  }
  return history.map(e=>changes.get(e.rev)||e)
}

function projectedTimeline(snapshot, history, start, from, to) {
  // 业务在前一天已闭合时，撤销日初账面上尚未补卸的回瓶，避免跨日重复。
  const closed = new Set(history.filter(e=>e.projection?.estimated && e.direction==='unload' &&
    e.atSec <= start && parseBjTimeToSec(e.projection.recordedIso)>start).flatMap(e=>e.bottles.map(b=>b.no)))
  const baseStock = closed.size ? {...snapshot,empty:snapshot.empty.filter(no=>!closed.has(no))} : snapshot
  const timeline = buildTimelineStates(baseStock, history, start, to)
  if (start < from) {
    const base = getStateAt(timeline.states, from)
    timeline.states = [{ ...base, t: from, atIso: secToBjIso(from) }, ...timeline.states.filter(s => s.t > from)]
    timeline.events = timeline.events.filter(e => e.atSec >= from)
  }
  // 只有业务日、没有行车时间的补录保留账面库存，不在地图上伪造站内交付。
  const pending = e => e.projection && !e.projection.estimated
  timeline.pending = history.filter(e => pending(e) && e.projection.date >= secToBjIso(from).slice(0,10) &&
    e.projection.date <= secToBjIso(to).slice(0,10))
  timeline.events = timeline.events.filter(e => !pending(e))
  return timeline
}
module.exports = { locateExchange, projectCargo, projectedTimeline }
