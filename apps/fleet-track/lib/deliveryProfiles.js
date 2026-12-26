'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { haversineMeters } = require('./coords')
const { splitVehicleTrips } = require('./trackEngine')
const { STATION_FENCE, TRACK_THRESHOLDS } = require('./constants')
const { secToBjIso } = require('./clock')

const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')
const distance = (a, b) => haversineMeters(a.lon, a.lat, b.lon, b.lat)
const inStation = p => distance(p, STATION_FENCE) <= STATION_FENCE.enterRadiusM

// 仅接受前后均有站内实测点的闭合趟次。停车至少三分钟；短距离挪车可合为一次停靠。
function deliveryStops(points) {
  const result = []
  for (const trip of splitVehicleTrips(points)) {
    if (!trip.returned) continue
    const route = points.filter(p => p.t >= trip.startSec && p.t <= trip.endSec)
    const load = route[0], unload = route.at(-1)
    if (!inStation(load) || !inStation(unload) ||
        route.some((p,i) => p.coordFlag !== load.coordFlag || (i && p.t - route[i-1].t > TRACK_THRESHOLDS.GAP_SEC))) continue
    let run = []
    function finish() {
      const first = run[0], last = run.at(-1)
      if (run.length >= 3 && last.t - first.t >= 180) {
        const mid = (first.t + last.t) / 2
        const fix = run.reduce((a,b) => Math.abs(a.t-mid) <= Math.abs(b.t-mid) ? a : b)
        result.push({load, unload, fix, trip: trip.index, from: first.t, to: last.t})
      }
      run = []
    }
    for (const p of route) {
      if (run.length && (distance(run[0],p) > 150 || p.t - run.at(-1).t > 360 || p.speedKmh > 15)) finish()
      if (Number.isFinite(p.speedKmh) && p.speedKmh <= 2 && distance(p, STATION_FENCE) > 360) run.push(p)
    }
    finish()
  }
  return result
}

function identities(sale, plate) {
  return {
    customer: hash(String(sale.customerId)),
    order: hash([plate, sale.id, sale.date, sale.customerId, [...sale.outNos].sort(), [...sale.backNos].sort()])
  }
}

function createProfiles(file) {
  const autoFile = file && file+'.field'
  let observed = autoFile && fs.existsSync(autoFile) ? JSON.parse(fs.readFileSync(autoFile,'utf8')) : []
  let entries = []
  if (file && fs.existsSync(file)) {
    entries = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!Array.isArray(entries) || entries.some(e => !e.customer || !e.order || !Number.isFinite(e.lon) ||
      !Number.isFinite(e.lat) || !Number.isSafeInteger(e.from) || !(e.to > e.from))) throw Error('配送档案格式错误')
  }
  const record = (sale, plate, stop) => ({
    ...identities(sale,plate), plate, date: sale.date, from: stop.from, to: stop.to,
    lon: stop.fix.lon, lat: stop.fix.lat, coordFlag: stop.fix.coordFlag, trip: stop.trip
  })
  const key = entry => hash([entries.length, entry])
  return {
    get enabled() { return Boolean(file) },
    get version() { return entries.length },
    replaceDay(date,observations) {
      if (!file) return
      const next=observed.filter(e=>e.date!==date)
      for (const {sale,back,out,plate,stop,reason} of observations) {
        next.push({...identities(sale,plate),plate,date,revs:[out.rev,back.rev],reason,
          ...(!reason ? {lon:stop.fix.lon,lat:stop.fix.lat,coordFlag:stop.fix.coordFlag,from:stop.from,to:stop.to} : {})})
      }
      if(JSON.stringify(next)===JSON.stringify(observed)) return
      const temp=autoFile+'.'+crypto.randomUUID()
      try {
        fs.writeFileSync(temp,JSON.stringify(next),{flag:'wx',mode:0o600,flush:true})
        fs.renameSync(temp,autoFile)
        observed=next
      } finally { fs.rmSync(temp,{force:true}) }
    },
    fieldStatus(plate,date,rev) {
      return observed.find(e=>e.plate===plate && e.date===date && e.revs.includes(rev))
    },
    lookup(sale, plate, stops) {
      const {customer,order} = identities(sale,plate)
      const exact = entries.find(e => e.order === order)
      if (exact) return {exact}
      const known = entries.concat(observed.filter(e=>!e.reason && e.order!==order)).filter(e=>e.customer===customer)
      const matches = stops.filter(s => known.some(e => e.coordFlag === s.fix.coordFlag && distance(s.fix,e) <= 120))
      return {matches, known: known.length > 0}
    },
    offer(sale,plate,stop) {
      const entry = record(sale,plate,stop)
      return {key:key(entry),trip:stop.trip,from:secToBjIso(stop.from),to:secToBjIso(stop.to),
        lon:entry.lon,lat:entry.lat,coordFlag:entry.coordFlag}
    },
    save(sale,plate,stop,choice,exchangeSec) {
      const entry = record(sale,plate,stop)
      if (!file || !sale.customerId || !sale.id || choice !== key(entry) || entries.some(e=>e.order === entry.order))
        throw Object.assign(Error('候选已更新，请重新载入'), {statusCode:409})
      if (exchangeSec !== undefined) {
        if (!Number.isSafeInteger(exchangeSec) || exchangeSec < stop.from || exchangeSec > stop.to)
          throw Object.assign(Error('交接时间超出停靠区间'), {statusCode:400})
        entry.exchangeSec = exchangeSec
      }
      const updated = [...entries,{...entry,confirmedAt:new Date().toISOString()}]
      const temp = path.join(path.dirname(file),'.delivery-'+crypto.randomUUID())
      try {
        fs.writeFileSync(temp,JSON.stringify(updated),{flag:'wx',mode:0o600,flush:true})
        fs.renameSync(temp,file)
      } finally { fs.rmSync(temp,{force:true}) }
      entries = updated
    }
  }
}
module.exports = { createProfiles, deliveryStops }
