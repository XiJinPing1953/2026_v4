export function binarySearchAtOrBefore(items, target, getT = (x) => x.t) {
  let low = 0
  let high = items.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (getT(items[mid]) <= target) low = mid + 1
    else high = mid
  }
  return low - 1
}

export function classifyBackfillBatchLocal(ev) {
  if (ev.projection?.estimated) return { isBackfill: false, businessDate: ev.projection.date }
  const op = String(ev?.operator || '').trim()
  const atDay = String(ev?.atIso || '').slice(0, 10)
  const saleDate = String(ev?.saleDate || '').slice(0, 10)
  if (saleDate && atDay && /^\d{4}-\d{2}-\d{2}$/.test(saleDate) && saleDate < atDay) {
    return { isBackfill: true, businessDate: saleDate, reason: `补录 ${saleDate} 业务单据` }
  }
  const dateInOp = (op.match(/(\d{4}-\d{2}-\d{2})/) || [])[1] || ''
  if (dateInOp && atDay && dateInOp < atDay) {
    return { isBackfill: true, businessDate: dateInOp, reason: op }
  }
  if (/补录|补记|电脑端/.test(op)) {
    return { isBackfill: true, businessDate: dateInOp || saleDate || '', reason: op }
  }
  return { isBackfill: false, businessDate: saleDate || atDay, reason: '' }
}

// 展示按流水拆行。库存快照仍以秒为单位，补录位置仅引用录入前的实测点。
export function ledgerRows(car, gapSec) {
  const points = car.track?.points || []
  const groups = [...(car.enrichedEvents || []), ...(car.backfillEvents || [])]
  for (const row of car.pending || []) {
    groups.push({ atSec: row.atSec, atIso: row.atIso, businessDate: row.projection.date, isBackfill: true, batches: [row] })
  }
  return groups.flatMap(group => group.batches.map(batch => {
    const info = classifyBackfillBatchLocal({ ...batch, atIso: group.atIso })
    const isBackfill = group.isBackfill || info.isBackfill
    const businessDate = info.isBackfill ? info.businessDate : group.businessDate
    let location = group.location
    if (isBackfill && !batch.projection) {
      const fix = points[binarySearchAtOrBefore(points, group.atSec)]
      const ageSec = fix && group.atSec - fix.t
      location = fix && ageSec <= gapSec && Number.isFinite(fix.lon) && Number.isFinite(fix.lat)
        ? { reliable: true, lon: fix.lon, lat: fix.lat, coordFlag: fix.coordFlag, ageSec, fixSec: fix.t }
        : null
    }
    return {
      plate: car.plate, atSec: group.atSec, atIso: group.atIso, rev: batch.rev,
      opSummary: batch.direction === 'sale_out' ? '销售出库' : batch.opLabel,
      numbers: (batch.bottles || []).map(b => b.no ?? '待核'),
      projection: batch.projection, customerName: batch.customerName, isBackfill, businessDate, location,
      beforeCounts: group.batches.length === 1 ? group.beforeCounts : null,
      afterCounts: group.batches.length === 1 ? group.afterCounts : null
    }
  })).sort((a, b) => b.atSec - a.atSec || b.rev - a.rev)
}
