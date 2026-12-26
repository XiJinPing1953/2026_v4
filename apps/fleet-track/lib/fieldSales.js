'use strict'

const {normalizePlate,STATION_FENCE,ALLOWED_PLATES} = require('./constants')
const {haversineMeters,toMapCoords} = require('./coords')
const {classifyBackfillBatch} = require('./cargoEngine')
const {secToBjIso,nowBjSec,parseBjTimeToSec} = require('./clock')

function same(batch,nos) {
  const actual = batch.bottles.map(b=>b.no)
  return actual.length > 0 && actual.length === nos.length && new Set(actual).size === nos.length &&
    new Set(nos).size === nos.length && actual.every(no=>no && nos.includes(no))
}

// 出瓶批次常没有销售 ID。只有同车同日、时间相邻且两侧瓶号均匹配才能借用回瓶单 ID。
function linkSales(car,sales) {
  const linked = []
  const claimed = new Set()
  const ids = e => [...new Set([e.saleId,...e.bottles.map(b=>b.saleId)].filter(Boolean))]
  const field = e => !e.projection && !classifyBackfillBatch(e).isBackfill
  for (const back of car.events) {
    if (back.direction !== 'sale_back' || !field(back) || ids(back).length!==1) continue
    const sale = sales.get(ids(back)[0])
    if (!sale || sale.id !== ids(back)[0] ||
        normalizePlate(sale.carNo)!==car.plate || sale.date!==back.atIso.slice(0,10) ||
        !same(back,sale.backNos) || !sale.outNos.length) continue
    const matches = car.events.filter(e=>e.direction==='sale_out' && field(e) &&
      e.atIso.slice(0,10)===sale.date && Math.abs(e.atSec-back.atSec)<=2 &&
      ids(e).every(id=>id===sale.id) && same(e,sale.outNos))
    if (matches.length!==1) continue
    const out=matches[0]
    if (claimed.has(out.rev) || claimed.has(sale.id) || car.events.some(e=>e.direction==='sale_reversal' &&
      (ids(e).includes(sale.id) || (e.reversedBatchId && [back.id,out.id].includes(e.reversedBatchId)) ||
      (!e.reversedBatchId && e.rev>out.rev && e.bottles.some(b=>sale.outNos.includes(b.no)||sale.backNos.includes(b.no)))))) continue
    claimed.add(out.rev)
    claimed.add(sale.id)
    for (const e of [out,back]) Object.assign(e,{saleId:sale.id,customerName:sale.customerName,
      saleDate:sale.date,saleSource:sale.source,pairedSale:true})
    linked.push({sale,back,out,plate:car.plate})
  }
  return linked
}

const distance = (a,b)=>haversineMeters(a.lon,a.lat,b.lon,b.lat)
function fieldStop(pair,points) {
  const {sale,back,out}=pair
  if (sale.source !== 'mobile-sale-v1' || !sale.customerId || !sale.customerName || !sale.createdAt ||
      Math.abs(sale.createdAt/1000-back.atSec)>120) return null
  const start=Math.min(back.atSec,out.atSec), end=Math.max(back.atSec,out.atSec)
  const i=points.findLastIndex(p=>p.t<=start), j=points.findIndex(p=>p.t>=end)
  if(i<0 || j<0) return null
  const anchor=points[i]
  const still=p=>p && Number.isFinite(p.speedKmh) && p.speedKmh<=2 &&
    p.coordFlag===anchor.coordFlag && distance(p,anchor)<=40
  if(distance(anchor,STATION_FENCE)<=360 || points[j].t-anchor.t>310 ||
    !points.slice(i,j+1).every(still)) return null
  let a=i,b=j
  while(still(points[a-1]) && points[a].t-points[a-1].t<=310) a--
  while(still(points[b+1]) && points[b+1].t-points[b].t<=310) b++
  if(points[b].t-points[a].t<60) return null
  const cap=sale.locationCapture
  if(cap && Number(cap.longitude)>0 && Number(cap.latitude)>0) {
    const p=toMapCoords(anchor.lon,anchor.lat,anchor.coordFlag,cap.coordinate_type==='gcj02'?'gcj02':'wgs84')
    if(haversineMeters(p.lon,p.lat,Number(cap.longitude),Number(cap.latitude))>120) return null
  }
  return {from:points[a].t,to:points[b].t,fix:anchor}
}

function assess(pairs,points) {
  const observations=pairs.map(p=>({...p,stop:fieldStop(p,points)}))
  return observations.map(p=>{
    const shared=p.stop && observations.some(o=>o.sale.customerId!==p.sale.customerId &&
      o.back.atSec>=p.stop.from && o.back.atSec<=p.stop.to)
    return {...p,reason:!p.stop?'定位或停靠证据不足':shared?'同次停车涉及多个客户':''}
  })
}

async function collectDay(date,adapter,store,profiles) {
  const fromSec=parseBjTimeToSec(date+'T00:00:00'),toSec=Math.min(nowBjSec(),fromSec+86399)
  if(toSec<=fromSec) return
  const cargo=await adapter.prefetchReplayCargo({fromSec,toSec,plates:ALLOWED_PLATES,fieldScan:true})
  const loc=await store.getRange({plates:ALLOWED_PLATES,from:secToBjIso(fromSec),to:secToBjIso(toSec),includePrior:false,limitPerPlate:10000})
  const observations=[]
  for(const car of cargo.cars) {
    const track=loc.byPlate[car.plate]
    if(!car.reliable || !track || track.truncated || cargo.crossConflicts.length) return
    observations.push(...assess(car.fieldPairs,track.points))
  }
  profiles.replaceDay(date,observations)
}
function startCollector(adapter,store,profiles) {
  let lastDay, busy=false
  const run=async()=>{
    if(busy) return
    busy=true
    try {
      const today=secToBjIso(nowBjSec()).slice(0,10)
      if(lastDay && lastDay!==today) await collectDay(lastDay,adapter,store,profiles)
      await collectDay(today,adapter,store,profiles)
      lastDay=today
    } catch { console.warn('配送档案采集失败，保留上次结果') }
    finally { busy=false }
  }
  run()
  setInterval(run,600000).unref()
}
module.exports={linkSales,assess,startCollector}
