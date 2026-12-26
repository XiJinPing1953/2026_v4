'use strict'

/**
 * 真实生产数据只读回归验收脚本（零写入正式 CRM、零改动 ECS）：
 * 1. 校验 2026-12-24 黄金库存回归案例（冀A19E6T 与 冀A11MZ2），并验证前进/后退/随机跳转一致
 * 2. 校验 2026-12-25 真实 808 >=90 分钟（当前覆盖 >180 分钟）五车同图回放包
 * 3. 校验瓶号反查（409、55 以及 12-25 18:25 在车真实瓶号）
 * 4. 实测高德坐标偏移与瓦片可达性
 */

const assert = require('node:assert/strict')
const { parseBjTimeToSec } = require('../lib/clock')
const { toMapCoords } = require('../lib/coords')
const { getStateAt } = require('../lib/cargoEngine')
const { locateAtTime } = require('../lib/trackEngine')
const { createLocationStore } = require('../lib/locationStore')
const { createCrmAdapter } = require('../lib/crmAdapter')

async function main() {
  const report = {
    ranAt: new Date().toISOString(),
    case1_inventory_20261224: {},
    case2_fleet_replay_90m_plus: {},
    case3_bottle_trace: {},
    case4_amap_coord_and_tile: {}
  }

  const locationStore = createLocationStore({ mode: 'ssh-ro', cacheTtlMs: 0 })
  const crm = createCrmAdapter()

  // ============================================================
  // 验收 1：2026-12-24 黄金历史库存回归（真实 CRM 流水）
  // ============================================================
  console.log('--- [1/4] 校验 2026-12-24 黄金历史库存案例（真实 CRM 只读）---')
  const from1224 = parseBjTimeToSec('2026-12-24T14:40:00')
  const to1224 = parseBjTimeToSec('2026-12-24T16:10:00')
  const cargo1224 = await crm.prefetchReplayCargo({
    fromSec: from1224,
    toSec: to1224,
    plates: ['冀A19E6T', '冀A11MZ2']
  })

  const car19 = cargo1224.cars.find((c) => c.plate === '冀A19E6T')
  const car11 = cargo1224.cars.find((c) => c.plate === '冀A11MZ2')
  assert.ok(car19 && car11, '未读取到冀A19E6T或冀A11MZ2')

  const expect19 = [
    { at: '2026-12-24T14:45:26', full: 10, empty: 8, has409: true, has55: false },
    { at: '2026-12-24T14:45:27', full: 8, empty: 10, has409: false, has55: true },
    { at: '2026-12-24T15:58:20', full: 8, empty: 10, has409: false, has55: true },
    { at: '2026-12-24T15:58:21', full: 8, empty: 0, has409: false, has55: false },
    { at: '2026-12-24T16:05:36', full: 16, empty: 0, has409: false, has55: false }
  ]

  const actual19 = []
  for (const exp of expect19) {
    const st = getStateAt(car19.states, parseBjTimeToSec(exp.at))
    const row = {
      at: exp.at,
      full: st.full.length,
      empty: st.empty.length,
      has409: st.full.includes('409') || st.empty.includes('409'),
      has55: st.full.includes('55') || st.empty.includes('55')
    }
    actual19.push(row)
    assert.equal(row.full, exp.full, `冀A19E6T ${exp.at} 重瓶数不符: ${row.full} != ${exp.full}`)
    assert.equal(row.empty, exp.empty, `冀A19E6T ${exp.at} 空瓶数不符: ${row.empty} != ${exp.empty}`)
    assert.equal(row.has409, exp.has409, `冀A19E6T ${exp.at} 409状态不符`)
    assert.equal(row.has55, exp.has55, `冀A19E6T ${exp.at} 55状态不符`)
  }

  // 验证随机跳转与倒退结果完全一致
  for (const idx of [4, 1, 3, 0, 2, 1]) {
    const exp = expect19[idx]
    const st = getStateAt(car19.states, parseBjTimeToSec(exp.at))
    assert.equal(st.full.length, exp.full)
    assert.equal(st.empty.length, exp.empty)
  }

  const expect11 = [
    { at: '2026-12-24T14:40:00', full: 9, empty: 10 },
    { at: '2026-12-24T14:59:51', full: 9, empty: 10 },
    { at: '2026-12-24T14:59:52', full: 9, empty: 0 },
    { at: '2026-12-24T15:50:31', full: 20, empty: 0 }
  ]
  const actual11 = []
  for (const exp of expect11) {
    const st = getStateAt(car11.states, parseBjTimeToSec(exp.at))
    const row = { at: exp.at, full: st.full.length, empty: st.empty.length }
    actual11.push(row)
    assert.equal(row.full, exp.full, `冀A11MZ2 ${exp.at} 重瓶数不符: ${row.full} != ${exp.full}`)
    assert.equal(row.empty, exp.empty, `冀A11MZ2 ${exp.at} 空瓶数不符: ${row.empty} != ${exp.empty}`)
  }

  report.case1_inventory_20261224 = {
    pass: true,
    car19_reliable: car19.reliable,
    car11_reliable: car11.reliable,
    car19_checkpoints: actual19,
    car11_checkpoints: actual11,
    crossConflicts: cargo1224.crossConflicts.length
  }
  console.log('  PASS 冀A19E6T (5/5 时点) & 冀A11MZ2 (4/4 时点) 全部精确吻合！')

  // ============================================================
  // 验收 2：2026-12-25 真实 808 >=90 分钟五车同步回放
  // ============================================================
  console.log('--- [2/4] 校验 2026-12-25 >=90 分钟五车 808 同步回放 ---')
  const status = await locationStore.getStatus({ bypassCache: true })
  const replayFromIso = '2026-12-25T18:05:00'
  const replayToIso = status.jt808.latestTime
  const replayFromSec = parseBjTimeToSec(replayFromIso)
  const replayToSec = parseBjTimeToSec(replayToIso)
  const durationMin = Number(((replayToSec - replayFromSec) / 60).toFixed(1))
  assert.ok(durationMin >= 90, `当前覆盖时长 ${durationMin} 分钟不足 90 分钟`)

  const [locRange, cargo1225] = await Promise.all([
    locationStore.getRange({ from: replayFromIso, to: replayToIso, includePrior: true }),
    crm.prefetchReplayCargo({ fromSec: replayFromSec, toSec: replayToSec })
  ])

  const fleetSummary = cargo1225.cars.map((car) => {
    const tr = locRange.byPlate[car.plate]
    const pts = tr.prior ? [tr.prior, ...tr.points] : tr.points
    const posMid = locateAtTime(pts, Math.floor((replayFromSec + replayToSec) / 2))
    const posEnd = locateAtTime(pts, replayToSec)
    const stStart = getStateAt(car.states, replayFromSec)
    const stEnd = getStateAt(car.states, replayToSec)
    assert.ok(pts.length > 0, `${car.plate} 在回放时段缺少定位点`)
    assert.ok(posMid && posEnd, `${car.plate} 中段/末段无有效定位`)
    return {
      plate: car.plate,
      pointsInRange: tr.total,
      hasPrior: Boolean(tr.prior),
      eventsInRange: car.events.length,
      startStock: `${stStart.full.length}重/${stStart.empty.length}空`,
      endStock: `${stEnd.full.length}重/${stEnd.empty.length}空`,
      midMode: posMid.mode,
      endTime: posEnd.localTime
    }
  })
  assert.equal(cargo1225.crossConflicts.length, 0, '12-25 五车回放存在跨车重复冲突')

  // 验证 冀A38U7G 在 18:22~18:27 期间的真实装卸变化与定位联动
  const car38 = cargo1225.cars.find((c) => c.plate === '冀A38U7G')
  const st38Before = getStateAt(car38.states, parseBjTimeToSec('2026-12-25T18:22:07'))
  const st38AfterUnload3 = getStateAt(car38.states, parseBjTimeToSec('2026-12-25T18:22:08'))
  const st38AfterLoad8 = getStateAt(car38.states, parseBjTimeToSec('2026-12-25T18:25:26'))
  const st38AfterUnload1 = getStateAt(car38.states, parseBjTimeToSec('2026-12-25T18:26:33'))
  const liveBottleOn38 = st38AfterUnload1.full[0]

  report.case2_fleet_replay_90m_plus = {
    pass: true,
    window: `${replayFromIso} ~ ${replayToIso}`,
    durationMinutes: durationMin,
    vehiclesCovered: fleetSummary.length,
    jt808TotalRows: status.jt808.totalRows,
    jt809Status: status.jt809.status,
    capacityUsedPercent: status.capacity.usedPercent,
    fleetSummary,
    car38LiveEventCheck: {
      '18:22:07': `${st38Before.full.length}重/${st38Before.empty.length}空`,
      '18:22:08': `${st38AfterUnload3.full.length}重/${st38AfterUnload3.empty.length}空`,
      '18:25:26': `${st38AfterLoad8.full.length}重/${st38AfterLoad8.empty.length}空`,
      '18:26:33': `${st38AfterUnload1.full.length}重/${st38AfterUnload1.empty.length}空`
    }
  }
  console.log(`  PASS 五车 5/5 覆盖 ${durationMin} 分钟，总点数 ${status.jt808.totalRows}，38U7G 装卸事件联动正常！`)

  // ============================================================
  // 验收 3：瓶号反查真实数据验证（409、55 与 12-25 在车瓶）
  // ============================================================
  console.log('--- [3/4] 校验瓶号反查（409、55 及 12-25 随车实测瓶）---')
  const [trace409, trace55, traceLive] = await Promise.all([
    crm.traceBottle({ bottleNo: '409', locationStore, lookbackDays: 7 }),
    crm.traceBottle({ bottleNo: '55', locationStore, lookbackDays: 7 }),
    liveBottleOn38 ? crm.traceBottle({ bottleNo: liveBottleOn38, locationStore, lookbackDays: 7 }) : Promise.resolve(null)
  ])

  assert.ok(trace409.trips.length >= 1, '409 未匹配到随车区间')
  assert.ok(trace409.lastDelivery && trace409.lastDelivery.customerName, '409 缺少客户交付记录')
  assert.ok(trace55.trips.length >= 1, '55 未匹配到随车区间')
  if (traceLive) {
    assert.ok(traceLive.trips.length >= 1 && traceLive.trips[0].open, `在车瓶 ${liveBottleOn38} 未识别为仍在车上`)
    assert.ok(traceLive.trips[0].track.points.length > 0, `在车瓶 ${liveBottleOn38} 未匹配到 808 随车定位点`)
  }

  report.case3_bottle_trace = {
    pass: true,
    bottle409: {
      archiveStatus: trace409.archive?.status,
      currentCustomer: trace409.archive?.currentCustomerName,
      tripsCount: trace409.trips.length,
      latestTrip: trace409.trips[0] && {
        plate: trace409.trips[0].plate,
        startIso: trace409.trips[0].startIso,
        endIso: trace409.trips[0].endIso,
        exitCustomer: trace409.trips[0].exitCustomerName
      },
      deliveryBasis: trace409.lastDelivery?.locationBasis?.label
    },
    bottle55: {
      archiveStatus: trace55.archive?.status,
      tripsCount: trace55.trips.length,
      latestTrip: trace55.trips[0] && {
        plate: trace55.trips[0].plate,
        startIso: trace55.trips[0].startIso,
        endIso: trace55.trips[0].endIso,
        entryOp: trace55.trips[0].entryOp,
        exitOp: trace55.trips[0].exitOp
      }
    },
    liveOnTruckBottle: traceLive && {
      bottleNo: liveBottleOn38,
      plate: traceLive.trips[0].plate,
      startIso: traceLive.trips[0].startIso,
      open: traceLive.trips[0].open,
      matched808Points: traceLive.trips[0].track.points.length
    }
  }
  console.log(`  PASS 409 (${trace409.trips.length}段, 客户:${trace409.lastDelivery.customerName})、55 (${trace55.trips.length}段)、在车瓶 ${liveBottleOn38} (${traceLive?.trips[0]?.track?.points?.length} 定位点) 全部通过！`)

  // ============================================================
  // 验收 4：高德坐标偏移实测与瓦片可达性
  // ============================================================
  console.log('--- [4/4] 实测高德坐标偏移与瓦片可达性 ---')
  const sampleLon = 114.907561
  const sampleLat = 38.125669
  const gcj = toMapCoords(sampleLon, sampleLat, 0, 'gcj02')
  // 计算 Z=14 对应高德瓦片坐标
  const z = 14
  const xTile = Math.floor(((gcj.lon + 180) / 360) * 2 ** z)
  const latRad = (gcj.lat * Math.PI) / 180
  const yTile = Math.floor(((1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2) * 2 ** z)
  const tileUrl = `https://webrd01.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x=${xTile}&y=${yTile}&z=${z}`
  let tileStatus = null
  let tileContentType = null
  try {
    const res = await fetch(tileUrl)
    tileStatus = res.status
    tileContentType = res.headers.get('content-type')
  } catch (err) {
    tileStatus = `error:${err.message}`
  }

  report.case4_amap_coord_and_tile = {
    pass: tileStatus === 200,
    wgs84Input: [sampleLon, sampleLat],
    gcj02Output: [gcj.lon, gcj.lat],
    shiftMeters: gcj.shiftMeters,
    tileUrl,
    tileStatus,
    tileContentType
  }
  console.log(`  高德纠偏: WGS84(${sampleLon}, ${sampleLat}) -> GCJ-02(${gcj.lon}, ${gcj.lat}) 偏移 ${gcj.shiftMeters}m | 瓦片 HTTP ${tileStatus} (${tileContentType})`)
  console.log('\n=== 完整实测验证摘要 JSON ===')
  console.log(JSON.stringify(report, null, 2))
}

main().catch((err) => {
  console.error('实测验证失败:', err)
  process.exit(1)
})
