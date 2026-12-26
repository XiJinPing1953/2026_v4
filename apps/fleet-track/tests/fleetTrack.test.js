'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const { ALLOWED_PLATES, FLEET_BY_808_ID, HUALAN_VIDEO_URL } = require('../lib/constants')
const { parseBjTimeToSec, secToBjIso } = require('../lib/clock')
const { wgs84ToGcj02, gcj02ToWgs84, haversineMeters, toMapCoords } = require('../lib/coords')
const {
  reconstructSnapshotAt,
  buildTimelineStates,
  getStateAt,
  checkCrossVehicleDuplicates,
  matchBottleTrips
} = require('../lib/cargoEngine')
const {
  normalizeFixRow,
  freshnessStatus,
  locateAtTime,
  segmentTrack,
  clipTrackForBottleTrip,
  splitVehicleTrips
} = require('../lib/trackEngine')
const {
  mergeFixPoints,
  enrichEventsWithContext,
  partitionEnrichedEvents,
  mergeCarCargoDelta,
  pickTrajectoryCandidates
} = require('../lib/liveDelta')
const { createCrmAdapter } = require('../lib/crmAdapter')
const { createLocationStore } = require('../lib/locationStore')
const { createAppServer } = require('../server')

test('五车白名单保留前导零且仅允许完整 12 位 808 标识精确匹配', () => {
  assert.equal(ALLOWED_PLATES.length, 5)
  assert.equal(FLEET_BY_808_ID.get('040257584487').plate, '冀A11MZ2')
  assert.equal(FLEET_BY_808_ID.get('031064338926').plate, '冀A19E6T')
  assert.equal(FLEET_BY_808_ID.get('7584487'), undefined)
  assert.equal(HUALAN_VIDEO_URL, 'http://4g.sjzhlkj.cn:9999/')
  assert.ok(!HUALAN_VIDEO_URL.includes('password') && !HUALAN_VIDEO_URL.includes('token'))
})

test('坐标系转换精确且严格避免双重转换', () => {
  const lon = 114.907561
  const lat = 38.125669
  // coord_flag=0 (WGS84) -> GCJ-02 应做单次转换，石家庄区域约偏移 450~650 米
  const toAmap = toMapCoords(lon, lat, 0, 'gcj02')
  assert.equal(toAmap.converted, true)
  assert.equal(toAmap.srcDatum, 'wgs84')
  assert.ok(toAmap.shiftMeters > 300 && toAmap.shiftMeters < 800, `偏移异常: ${toAmap.shiftMeters}`)

  // coord_flag=1 (已加密 GCJ-02) -> GCJ-02 严禁二次转换
  const noDouble = toMapCoords(toAmap.lon, toAmap.lat, 1, 'gcj02')
  assert.equal(noDouble.converted, false)
  assert.equal(noDouble.shiftMeters, 0)
  assert.equal(noDouble.lon, toAmap.lon)
  assert.equal(noDouble.lat, toAmap.lat)

  // WGS84 -> GCJ-02 -> WGS84 往返精度 < 0.05 米
  const g = wgs84ToGcj02(lon, lat)
  const back = gcj02ToWgs84(g.lon, g.lat)
  assert.ok(haversineMeters(lon, lat, back.lon, back.lat) < 0.05)
})

test('轨迹引擎：不借用未来位置、短间隔标估算、长缺口标中断并断线', () => {
  const pts = [
    normalizeFixRow({ plate: '冀AB57Y2', local_time: '2026-12-25T18:05:00', lon_e6: 114906000, lat_e6: 38125000, speed: 300, coord_flag: 0, source: '808' }),
    normalizeFixRow({ plate: '冀AB57Y2', local_time: '2026-12-25T18:05:30', lon_e6: 114908000, lat_e6: 38125000, speed: 300, coord_flag: 0, source: '808' }),
    normalizeFixRow({ plate: '冀AB57Y2', local_time: '2026-12-25T18:15:00', lon_e6: 114910000, lat_e6: 38126000, speed: 0, coord_flag: 0, source: '808' })
  ]

  // 起点之前不得借用未来位置
  assert.equal(locateAtTime(pts, parseBjTimeToSec('2026-12-25T18:04:59')), null)

  // 同秒为实测
  const exact = locateAtTime(pts, parseBjTimeToSec('2026-12-25T18:05:00'))
  assert.equal(exact.mode, '实测')
  assert.equal(exact.heading, null)
  assert.equal(exact.acc, null)

  // 短间隔移动中为估算（线性插值中点）
  const est = locateAtTime(pts, parseBjTimeToSec('2026-12-25T18:05:15'))
  assert.equal(est.mode, '估算')
  assert.equal(est.estimated, true)
  assert.ok(Math.abs(est.displayLon - 114.907) < 0.0001)

  // 超过 360 秒缺口为定位中断
  const gap = locateAtTime(pts, parseBjTimeToSec('2026-12-25T18:12:00'))
  assert.equal(gap.mode, '定位中断')
  assert.equal(gap.displayLon, 114.908)

  // 轨迹按长缺口拆成两段
  const segs = segmentTrack(pts, 360)
  assert.equal(segs.length, 2)
  assert.equal(segs[0].length, 2)
  assert.equal(segs[1].length, 1)

  // 新鲜度独立评估
  assert.equal(freshnessStatus(1000, 1060).code, 'live')
  assert.equal(freshnessStatus(1000, 1300).code, 'parked_ok')
  assert.equal(freshnessStatus(1000, 1600).code, 'stale')
  assert.equal(freshnessStatus(1000, 2200).code, 'interrupted')
})

test('气瓶随车轨迹截取：上车秒包含、离车秒排除、离车后绝不跟随', () => {
  const pts = [
    normalizeFixRow({ plate: '冀A19E6T', local_time: '2026-12-25T18:09:50', lon_e6: 114900000, lat_e6: 38120000, speed: 0, coord_flag: 0, source: '808' }),
    normalizeFixRow({ plate: '冀A19E6T', local_time: '2026-12-25T18:10:00', lon_e6: 114901000, lat_e6: 38121000, speed: 100, coord_flag: 0, source: '808' }),
    normalizeFixRow({ plate: '冀A19E6T', local_time: '2026-12-25T18:15:00', lon_e6: 114905000, lat_e6: 38125000, speed: 200, coord_flag: 0, source: '808' }),
    normalizeFixRow({ plate: '冀A19E6T', local_time: '2026-12-25T18:20:00', lon_e6: 114909000, lat_e6: 38129000, speed: 0, coord_flag: 0, source: '808' }),
    normalizeFixRow({ plate: '冀A19E6T', local_time: '2026-12-25T18:25:00', lon_e6: 114920000, lat_e6: 38140000, speed: 400, coord_flag: 0, source: '808' })
  ]
  const startSec = parseBjTimeToSec('2026-12-25T18:10:00')
  const endSec = parseBjTimeToSec('2026-12-25T18:20:00')
  const clipped = clipTrackForBottleTrip(pts, startSec, endSec, false)
  assert.deepEqual(
    clipped.points.map((p) => p.localTime),
    ['2026-12-25T18:10:00', '2026-12-25T18:15:00']
  )
  assert.equal(clipped.priorAnchor.localTime, '2026-12-25T18:09:50')
})

test('库存倒推、同秒合并、卸车无 kind 回溯与前进/后退/随机跳转一致性', () => {
  // 模拟 12-24 冀A19E6T 关键变化（含同秒出瓶+回瓶，以及无 kind 字段的 PDA 卸车批次）
  const head = {
    plate: '冀A19E6T',
    revision: 5,
    bottles: [
      ...['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8'].map((no) => ({ no, kind: 'full' })),
      ...['N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7', 'N8'].map((no) => ({ no, kind: 'full' }))
    ]
  }
  const historyDesc = [
    { revision: 5, direction: 'load', at: '2026-12-24T16:05:36', bottles: ['N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7', 'N8'].map((no) => ({ no })) },
    { revision: 4, direction: 'unload', at: '2026-12-24T15:58:21', bottles: ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8', '55', '31'].map((no) => ({ no })) }, // 故意不传 kind
    { revision: 3, direction: 'sale_back', at: '2026-12-24T14:45:27', bottles: [{ no: '55', kind: 'empty', saleId: 'S1' }, { no: '31', kind: 'empty', saleId: 'S1' }] },
    { revision: 2, direction: 'sale_out', at: '2026-12-24T14:45:27', bottles: [{ no: '409', kind: 'full', saleId: 'S1' }, { no: '321', kind: 'full', saleId: 'S1' }] },
    { revision: 1, direction: 'sale_back', at: '2026-12-24T13:00:00', bottles: ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8'].map((no) => ({ no, kind: 'empty' })) }
  ]

  const startSec = parseBjTimeToSec('2026-12-24T14:45:00')
  const endSec = parseBjTimeToSec('2026-12-24T16:10:00')
  const snapStart = reconstructSnapshotAt(head, historyDesc, startSec, { completeHistory: true, nowSec: parseBjTimeToSec('2026-12-24T18:00:00') })
  assert.equal(snapStart.done, true)
  assert.equal(snapStart.reliable, true)
  assert.equal(snapStart.full.length, 10)
  assert.equal(snapStart.empty.length, 8)
  assert.ok(snapStart.full.includes('409'))
  assert.ok(!snapStart.empty.includes('55'))

  const tl = buildTimelineStates(snapStart, historyDesc, startSec, endSec)
  assert.equal(tl.reliable, true)

  const checkAt = (iso) => getStateAt(tl.states, parseBjTimeToSec(iso))
  // 校验前进、后退、随机跳转一致
  const seq = [
    '2026-12-24T14:45:26',
    '2026-12-24T14:45:27',
    '2026-12-24T15:58:20',
    '2026-12-24T15:58:21',
    '2026-12-24T16:05:36',
    '2026-12-24T14:45:27',
    '2026-12-24T14:45:26'
  ]
  const res = seq.map((iso) => {
    const s = checkAt(iso)
    return [s.full.length, s.empty.length, s.full.includes('409'), s.empty.includes('55')]
  })
  assert.deepEqual(res[0], [10, 8, true, false])
  assert.deepEqual(res[1], [8, 10, false, true]) // 同秒出2回2合并呈现
  assert.deepEqual(res[2], [8, 10, false, true])
  assert.deepEqual(res[3], [8, 0, false, false])
  assert.deepEqual(res[4], [16, 0, false, false])
  assert.deepEqual(res[5], res[1])
  assert.deepEqual(res[6], res[0])

  // 瓶号 55 随车区间：14:45:27 上车（销售回瓶） -> 15:58:21 离车（卸车）
  const matched = matchBottleTrips([{ ...head, history: historyDesc, completeHistory: true }], '55', { nowSec: parseBjTimeToSec('2026-12-24T18:00:00') })
  assert.equal(matched.trips.length, 1)
  assert.equal(matched.trips[0].startIso, '2026-12-24T14:45:27')
  assert.equal(matched.trips[0].endIso, '2026-12-24T15:58:21')
  assert.equal(matched.trips[0].kind, 'empty')
})

test('异常检测：跨车重复瓶号、流水断缺与销售撤销冲正', () => {
  const conflicts = checkCrossVehicleDuplicates(
    [
      { plate: '冀A11MZ2', states: [{ t: 100, full: ['409'], empty: [], unknown: [] }] },
      { plate: '冀A19E6T', states: [{ t: 100, full: ['409'], empty: [], unknown: [] }] }
    ],
    100,
    200
  )
  assert.equal(conflicts.length, 1)
  assert.equal(conflicts[0].bottleNo, '409')

  // 流水断缺时 reliable 必须为 false，绝不把未知当确定结论
  const broken = reconstructSnapshotAt(
    { plate: '冀A11MZ2', revision: 5, bottles: [] },
    [
      { revision: 5, direction: 'unload', at: '2026-12-24T15:00:00', bottles: [{ no: '99' }] },
      { revision: 3, direction: 'load', at: '2026-12-24T12:00:00', bottles: [{ no: '99', kind: 'full' }] }
    ],
    '2026-12-24T14:00:00',
    { completeHistory: true, nowSec: parseBjTimeToSec('2026-12-24T18:00:00') }
  )
  assert.equal(broken.reliable, false)
  assert.ok(broken.issues.some((m) => m.includes('断缺')))

  // 销售撤销冲正 (sale_reversal) 还原正确并附带提示
  const revSnap = reconstructSnapshotAt(
    { plate: '冀A11MZ2', revision: 3, bottles: [{ no: '100', kind: 'full' }] },
    [
      { revision: 3, direction: 'sale_reversal', reversalOfDirection: 'sale_out', at: '2026-12-24T15:00:00', bottles: [{ no: '100', kind: 'full' }] },
      { revision: 2, direction: 'sale_out', at: '2026-12-24T14:00:00', bottles: [{ no: '100', kind: 'full' }] },
      { revision: 1, direction: 'load', at: '2026-12-24T13:00:00', bottles: [{ no: '100', kind: 'full' }] }
    ],
    '2026-12-24T14:30:00',
    { completeHistory: true, nowSec: parseBjTimeToSec('2026-12-24T18:00:00') }
  )
  assert.equal(revSnap.full.length, 0)
  assert.ok(revSnap.warnings.some((w) => w.includes('冲正')))
})

test('只读 SQLite 定位查询与回环 HTTP 服务（权限、白名单、分页、时段上限、只读拦截）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-track-test-'))
  const dbPath = path.join(tmpDir, 'points.db')

  // 用 Python 创建与 ECS 线上结构完全一致的临时 SQLite 测试库
  execFileSync('python3', [
    '-IB',
    '-c',
    `
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("""
CREATE TABLE fixes(
  plate text check(plate in ('冀A11MZ2','冀A19E6T','冀A24036','冀A38U7G','冀AB57Y2')),
  local_time text, lon_e6 integer, lat_e6 integer, speed integer, coord_flag integer, source text,
  primary key(plate, local_time)
) without rowid
""")
rows = [
  ('冀A19E6T', '2026-12-25T17:58:00', 114906900, 38125500, 0, 0, '808'),
  ('冀A19E6T', '2026-12-25T18:05:00', 114907000, 38125600, 120, 0, '808'),
  ('冀A19E6T', '2026-12-25T18:10:00', 114907500, 38126000, 0, 0, '808'),
  ('冀A11MZ2', '2026-12-25T18:04:16', 114907561, 38125669, 0, 0, '808')
]
conn.executemany('INSERT INTO fixes VALUES (?,?,?,?,?,?,?)', rows)
conn.commit()
conn.close()
`,
    dbPath
  ])

  const store = createLocationStore({ mode: 'sqlite', dbPath, cacheTtlMs: 0 })
  const mockCrm = {
    async getCurrentFleetCargo() {
      return { fetchedAt: '2026-12-25T18:11:00', vehicles: [] }
    },
    async prefetchReplayCargo({ fromSec, toSec, plates }) {
      return {
        fromSec,
        toSec,
        fromIso: secToBjIso(fromSec),
        toIso: secToBjIso(toSec),
        crossConflicts: [],
        cars: plates.map((plate) => ({
          plate,
          color: '#006dbe',
          assignedNames: [],
          reliable: true,
          missingLoadsCount: 0,
          warnings: [],
          issues: [],
          states: [{ t: fromSec, full: [], empty: [], unknown: [] }],
          events: []
        }))
      }
    },
    async traceBottle() {
      return { bottleNo: '409', trips: [], warnings: [], issues: [] }
    },
    async fetchDeltaCargo({ plates, revMap }) {
      const byPlate = {}
      for (const p of plates) {
        const prev = Number(revMap?.[p] ?? 0)
        if (p === '冀A19E6T' && prev === 1) {
          byPlate[p] = {
            plate: p,
            revision: 2,
            changed: true,
            needFullReload: false,
            newBatches: [
              {
                id: 'b2',
                rev: 2,
                direction: 'load',
                opLabel: '装车',
                atSec: parseBjTimeToSec('2026-12-25T18:12:00'),
                atIso: '2026-12-25T18:12:00',
                bottles: [{ no: '777', kind: 'full' }]
              }
            ],
            full: ['777'],
            empty: []
          }
        } else {
          byPlate[p] = { plate: p, revision: prev, changed: false, needFullReload: false, newBatches: [], full: [], empty: [] }
        }
      }
      return { cargoAsOfBj: '2026-12-25T18:12:30', byPlate }
    }
  }

  const app = createAppServer({
    host: '127.0.0.1',
    port: 0,
    authToken: 'test-secret-token',
    locationStore: store,
    crmAdapter: mockCrm
  })

  try {
    const { host, port } = await app.listen()
    const base = `http://${host}:${port}`
    const authHeaders = { 'X-Fleet-Token': 'test-secret-token' }

    // 1. 无鉴权被拒绝
    const unauth = await fetch(`${base}/api/status`)
    assert.equal(unauth.status, 401)

    // 2. 写方法被拦截
    const postRes = await fetch(`${base}/api/status`, { method: 'POST', headers: authHeaders })
    assert.equal(postRes.status, 405)

    // 3. 状态接口正常返回
    const stRes = await fetch(`${base}/api/status`, { headers: authHeaders })
    assert.equal(stRes.status, 200)
    const stJson = await stRes.json()
    assert.equal(stJson.data.jt808.totalRows, 4)

    // 4. 名单外车牌拒绝 400
    const badPlate = await fetch(
      `${base}/api/locations/history?plate=${encodeURIComponent('冀A00000')}&from=2026-12-25T18:00:00&to=2026-12-25T19:00:00`,
      { headers: authHeaders }
    )
    assert.equal(badPlate.status, 400)

    // 5. 超 48 小时拒绝 400
    const badSpan = await fetch(
      `${base}/api/locations/history?plate=${encodeURIComponent('冀A19E6T')}&from=2026-12-20T00:00:00&to=2026-12-25T00:00:00`,
      { headers: authHeaders }
    )
    assert.equal(badSpan.status, 400)

    // 6. 单车历史含 prior 与分页
    const histRes = await fetch(
      `${base}/api/locations/history?plate=${encodeURIComponent('冀A19E6T')}&from=2026-12-25T18:00:00&to=2026-12-25T18:30:00&limit=1&offset=0`,
      { headers: authHeaders }
    )
    const hist = (await histRes.json()).data
    assert.equal(hist.total, 2)
    assert.equal(hist.hasMore, true)
    assert.equal(hist.points.length, 1)
    assert.equal(hist.prior.localTime, '2026-12-25T17:58:00')

    // 7. 静态页面可访问、防路径穿越，且畸形百分号编码返回 400 不崩溃
    const htmlRes = await fetch(`${base}/`)
    assert.equal(htmlRes.status, 200)
    const travRes = await fetch(`${base}/../server.js`)
    assert.ok(travRes.status === 403 || travRes.status === 404)
    const badUriRes = await fetch(`${base}/%E0%A4%A`)
    assert.equal(badUriRes.status, 400)

    // 8. /api/live/day-bundle 与 /api/live/delta（含迟到点回看、CRM 增量批次与跨日检测）
    const dayRes = await fetch(`${base}/api/live/day-bundle?date=2026-12-25`, { headers: authHeaders })
    assert.equal(dayRes.status, 200)
    const dayData = (await dayRes.json()).data
    assert.equal(dayData.day, '2026-12-25')
    assert.equal(dayData.cars.length, 5)
    const car19 = dayData.cars.find((c) => c.plate === '冀A19E6T')
    assert.equal(car19.track.firstTodayFix.localTime, '2026-12-25T17:58:00')
    assert.ok(car19.track.startOriginNote.includes('不代表实际出发地'))

    // 写入 1 个新点 + 1 个迟到点到临时 SQLite
    execFileSync('python3', [
      '-IB',
      '-c',
      `
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.executemany('INSERT OR IGNORE INTO fixes VALUES (?,?,?,?,?,?,?)', [
  ('冀A19E6T', '2026-12-25T18:09:30', 114907300, 38125800, 150, 0, '808'),
  ('冀A19E6T', '2026-12-25T18:12:00', 114908000, 38126200, 100, 0, '808')
])
conn.commit()
conn.close()
`,
      dbPath
    ])

    const sinceMap = encodeURIComponent(JSON.stringify({ '冀A19E6T': '2026-12-25T18:10:00' }))
    const revMap = encodeURIComponent(JSON.stringify({ '冀A19E6T': 1 }))
    const deltaRes = await fetch(`${base}/api/live/delta?day=2026-12-25&sinceMap=${sinceMap}&revMap=${revMap}`, {
      headers: authHeaders
    })
    assert.equal(deltaRes.status, 200)
    const delta = (await deltaRes.json()).data
    const incTimes = delta.locationsByPlate['冀A19E6T'].points.map((p) => p.localTime)
    assert.ok(incTimes.includes('2026-12-25T18:09:30'), '应捕获 120s 回看窗内的迟到点')
    assert.ok(incTimes.includes('2026-12-25T18:12:00'), '应捕获新增定位点')
    assert.equal(delta.locationsByPlate['冀A19E6T'].todayCount, 5)
    assert.equal(delta.locationsByPlate['冀A19E6T'].truncated, false)
    assert.equal(delta.cargoByPlate['冀A19E6T'].changed, true)
    assert.equal(delta.cargoByPlate['冀A19E6T'].newBatches[0].bottles[0].no, '777')

    // 支持 skipCargo=1 仅刷 GPS，不调用 CRM 云函数
    const gpsOnlyRes = await fetch(`${base}/api/live/delta?day=2026-12-25&skipCargo=1`, { headers: authHeaders })
    const gpsOnly = (await gpsOnlyRes.json()).data
    assert.equal(gpsOnly.cargoSkipped, true)
    assert.deepEqual(gpsOnly.cargoByPlate, {})

    // 跨日检测：传入前一日应返回 dayRolledOver=true
    const rollRes = await fetch(`${base}/api/live/delta?day=2026-12-20`, { headers: authHeaders })
    const rollData = (await rollRes.json()).data
    assert.equal(rollData.dayRolledOver, true)
  } finally {
    await app.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('增量合并、迟到点插入、停车无 GPS 更新车存与沿线事件定位依据', () => {
  const existing = [
    normalizeFixRow({ plate: '冀AB57Y2', local_time: '2026-12-25T18:00:00', lon_e6: 114900000, lat_e6: 38120000, speed: 100, coord_flag: 0, source: '808' }),
    normalizeFixRow({ plate: '冀AB57Y2', local_time: '2026-12-25T18:02:00', lon_e6: 114902000, lat_e6: 38120000, speed: 100, coord_flag: 0, source: '808' })
  ]
  const incoming = [
    normalizeFixRow({ plate: '冀AB57Y2', local_time: '2026-12-25T18:02:00', lon_e6: 114902000, lat_e6: 38120000, speed: 100, coord_flag: 0, source: '808' }), // 重复点
    normalizeFixRow({ plate: '冀AB57Y2', local_time: '2026-12-25T18:01:00', lon_e6: 114901000, lat_e6: 38120000, speed: 100, coord_flag: 0, source: '808' }), // 迟到点
    normalizeFixRow({ plate: '冀AB57Y2', local_time: '2026-12-25T18:03:00', lon_e6: 114903000, lat_e6: 38120000, speed: 0, coord_flag: 0, source: '808' }) // 新点
  ]
  const merged = mergeFixPoints(existing, incoming)
  assert.equal(merged.addedCount, 2)
  assert.equal(merged.lateCount, 1)
  assert.deepEqual(
    merged.points.map((p) => p.localTime),
    ['2026-12-25T18:00:00', '2026-12-25T18:01:00', '2026-12-25T18:02:00', '2026-12-25T18:03:00']
  )

  // 停车无新 GPS 时 CRM 发生装车与销售，增量合并立即更新车存
  const dayStartSec = parseBjTimeToSec('2026-12-25T00:00:00')
  const baseCar = {
    plate: '冀AB57Y2',
    reliable: true,
    states: [{ t: dayStartSec, full: ['101'], empty: [], unknown: [] }],
    events: []
  }
  const deltaCargo = mergeCarCargoDelta(
    baseCar,
    [
      { revision: 1, direction: 'load', at: '2026-12-25T18:03:00', bottles: [{ no: '102', kind: 'full' }] },
      { revision: 2, direction: 'sale_out', at: '2026-12-25T18:30:00', bottles: [{ no: '101', kind: 'full' }] },
      { revision: 3, direction: 'sale_back', at: '2026-12-25T18:30:00', bottles: [{ no: '201', kind: 'empty' }] }
    ],
    dayStartSec,
    parseBjTimeToSec('2026-12-25T19:00:00')
  )
  assert.equal(deltaCargo.needFullReload, false)
  assert.equal(deltaCargo.addedEvents, 3)

  // 验证同秒交付与回瓶合并生效 + 有定位事件标点、断线缺 GPS 事件不虚构地图标点
  const enriched = enrichEventsWithContext(
    { plate: '冀AB57Y2', states: deltaCargo.states, events: deltaCargo.events },
    merged.points
  )
  assert.equal(enriched.length, 2)
  // 18:03:00 有实测 GPS -> 可靠标点
  assert.equal(enriched[0].location.reliable, true)
  assert.deepEqual(enriched[0].beforeCounts, { full: 1, empty: 0, unknown: 0 })
  assert.deepEqual(enriched[0].afterCounts, { full: 2, empty: 0, unknown: 0 })
  // 18:30:00 距末点 18:03:00 已超 360s -> 不可靠不标地图点，但完整保留变更前后与增减瓶号
  assert.equal(enriched[1].location.reliable, false)
  assert.deepEqual(enriched[1].beforeCounts, { full: 2, empty: 0, unknown: 0 })
  assert.deepEqual(enriched[1].afterCounts, { full: 1, empty: 1, unknown: 0 })
  assert.deepEqual(enriched[1].delta.removedFull, ['101'])
  assert.deepEqual(enriched[1].delta.addedEmpty, ['201'])
})

test('点击任意轨迹线段：短间隔估算、长断点禁止虚构、重复经过与停留区间候选', () => {
  // 线性投影桩：经度每 0.001 度 = 100px
  const project = (p) => ({ x: (p.lon - 114.9) * 100000, y: (38.13 - p.lat) * 100000 })

  const tracks = [
    {
      plate: '冀A19E6T',
      color: '#0E8A63',
      points: [
        // 上午 09:00:00 -> 09:00:40 经过 (114.900 -> 114.902)，间隔 40s（可线性推算）
        normalizeFixRow({ plate: '冀A19E6T', local_time: '2026-12-25T09:00:00', lon_e6: 114900000, lat_e6: 38125000, speed: 200, coord_flag: 0, source: '808' }),
        normalizeFixRow({ plate: '冀A19E6T', local_time: '2026-12-25T09:00:40', lon_e6: 114902000, lat_e6: 38125000, speed: 200, coord_flag: 0, source: '808' }),
        // 09:00:40 -> 09:30:00 长时间断点（>360s），期间到 114.906
        normalizeFixRow({ plate: '冀A19E6T', local_time: '2026-12-25T09:30:00', lon_e6: 114906000, lat_e6: 38125000, speed: 0, coord_flag: 0, source: '808' }),
        // 下午 14:00:00 -> 14:00:40 再次经过同一路段 (114.902 -> 114.900)
        normalizeFixRow({ plate: '冀A19E6T', local_time: '2026-12-25T14:00:00', lon_e6: 114902000, lat_e6: 38125000, speed: 200, coord_flag: 0, source: '808' }),
        normalizeFixRow({ plate: '冀A19E6T', local_time: '2026-12-25T14:00:40', lon_e6: 114900000, lat_e6: 38125000, speed: 200, coord_flag: 0, source: '808' })
      ]
    },
    {
      plate: '冀A11MZ2',
      color: '#1D6FD8',
      points: [
        // 长时间原地停留于 (114.908, 38.125)
        normalizeFixRow({ plate: '冀A11MZ2', local_time: '2026-12-25T18:00:00', lon_e6: 114908000, lat_e6: 38125000, speed: 0, coord_flag: 0, source: '808' }),
        normalizeFixRow({ plate: '冀A11MZ2', local_time: '2026-12-25T18:05:00', lon_e6: 114908010, lat_e6: 38125000, speed: 0, coord_flag: 0, source: '808' }),
        normalizeFixRow({ plate: '冀A11MZ2', local_time: '2026-12-25T18:10:00', lon_e6: 114908005, lat_e6: 38125000, speed: 0, coord_flag: 0, source: '808' })
      ]
    }
  ]

  // 1. 点击重复经过的中点 (114.901, 38.125) -> 命中上午 09:00:20 与下午 14:00:20 两个估算候选！
  const midPt = project({ lon: 114.901, lat: 38.125 })
  const passHits = pickTrajectoryCandidates({ tracks, clickX: midPt.x, clickY: midPt.y, projectPoint: project })
  assert.equal(passHits.length, 2)
  assert.ok(passHits.every((h) => h.estimated === true && h.basis.includes('线性推算')))
  const hitTimes = passHits.map((h) => h.tIso).sort()
  assert.deepEqual(hitTimes, ['2026-12-25T09:00:20', '2026-12-25T14:00:20'])

  // 2. 点击长断点中点 (114.904, 38.125) -> 不得命中，绝不虚构位置与时间！
  const gapPt = project({ lon: 114.904, lat: 38.125 })
  const gapHits = pickTrajectoryCandidates({ tracks, clickX: gapPt.x, clickY: gapPt.y, projectPoint: project })
  assert.equal(gapHits.length, 0)

  // 3. 点击长时间停留点 (114.908, 38.125) -> 聚合为 1 个停留区间候选 18:00:00 - 18:10:00
  const stayPt = project({ lon: 114.908, lat: 38.125 })
  const stayHits = pickTrajectoryCandidates({ tracks, clickX: stayPt.x, clickY: stayPt.y, projectPoint: project })
  assert.equal(stayHits.length, 1)
  assert.equal(stayHits[0].kind, 'stay')
  assert.equal(stayHits[0].startIso, '2026-12-25T18:00:00')
  assert.equal(stayHits[0].endIso, '2026-12-25T18:10:00')
})

test('回归校验：customerName/saleId 全链路透传、46h+ 压车反查、401 单飞重连、冲正剔除与回放 CRM 降级', async () => {
  // 1. customerName 与 saleId 在 enrichEventsWithContext 与 mergeCarCargoDelta 中不得被丢弃
  const dayStartSec = parseBjTimeToSec('2026-12-25T00:00:00')
  const deltaCargo = mergeCarCargoDelta(
    {
      plate: '冀A19E6T',
      reliable: true,
      states: [{ t: dayStartSec, full: ['409'], empty: [], unknown: [] }],
      events: []
    },
    [
      {
        id: 'ev-sale-1',
        revision: 1,
        direction: 'sale_out',
        at: '2026-12-25T10:00:00',
        saleId: 'SALE_001',
        customerName: '石家庄宏达饭店',
        bottles: [{ no: '409', kind: 'full', saleId: 'SALE_001' }]
      }
    ],
    dayStartSec,
    parseBjTimeToSec('2026-12-25T12:00:00')
  )
  assert.equal(deltaCargo.events[0].customerName, '石家庄宏达饭店')
  assert.equal(deltaCargo.events[0].saleId, 'SALE_001')
  const enriched = enrichEventsWithContext(
    { plate: '冀A19E6T', states: deltaCargo.states, events: deltaCargo.events },
    []
  )
  assert.equal(enriched[0].customerName, '石家庄宏达饭店')
  assert.equal(enriched[0].batches[0].saleId, 'SALE_001')

  // 2. crmAdapter：并发 401 合并为一次重连 + 50 小时压车不超 48h 查询上限 + 已冲正 sale_out 不误判为客户交付
  let connectCount = 0
  let tokenVersion = 0
  const historyQueries = []
  const mockConnect = async () => {
    connectCount += 1
    const myVer = ++tokenVersion
    // 模拟异步网络登录延迟，验证并发 401 不会在重连飞行中互踢 token
    await new Promise((r) => setTimeout(r, 15))
    return {
      async call(name, action, payload) {
        // 首次客户端返回 401，模拟 5 车并发遇到登录过期
        if (myVer === 1 && action === 'cargoBoard') {
          return { code: 401, msg: '登录已过期' }
        }
        if (name === 'crm-user' && action === 'fleetBoardV1') {
          return {
            code: 0,
            data: {
              rows: [
                { plate: '冀A19E6T', vehicleId: 'v19', assignedNames: ['张三'], missingLoads: [] }
              ]
            }
          }
        }
        if (name === 'crm-vehicle' && action === 'listV1') {
          return { code: 0, data: [{ _id: 'v19', plate_no: '冀A19E6T', is_active: true }] }
        }
        if (name === 'crm-bottle' && action === 'resolveBottleNoV1') {
          return { code: 0, data: { matched: true, bottle: { _id: 'b409', bottle_no: '409', status: 'on_truck' } } }
        }
        if (name === 'crm-sale' && action === 'getV2') {
          return { code: 0, data: { _id: payload.id, customer_name: '被冲正客户', delivery_customer_name: '被冲正客户' } }
        }
        if (name === 'crm-vehicle' && action === 'cargoBoard') {
          if (payload.vehicleId !== 'v19') {
            return { code: 0, data: { revision: 0, bottles: [], history: [], more: false } }
          }
          // 瓶号 409：50 小时前装车 -> 2 小时前误出瓶 -> 1 小时前销售撤销冲正（现仍在车上）
          return {
            code: 0,
            data: {
              revision: 3,
              bottles: [{ no: '409', kind: 'full' }],
              more: false,
              history: [
                {
                  id: 'b3',
                  revision: 3,
                  direction: 'sale_reversal',
                  reversalOfDirection: 'sale_out',
                  reversedBatchId: 'b2',
                  at: '2026-12-25T20:00:00',
                  bottles: [{ no: '409', kind: 'full' }]
                },
                {
                  id: 'b2',
                  revision: 2,
                  direction: 'sale_out',
                  at: '2026-12-25T19:00:00',
                  bottles: [{ no: '409', kind: 'full', saleId: 'S_REV' }]
                },
                {
                  id: 'b1',
                  revision: 1,
                  direction: 'load',
                  at: '2026-12-23T17:00:00',
                  bottles: [{ no: '409', kind: 'full' }]
                }
              ]
            }
          }
        }
        return { code: 0, data: {} }
      }
    }
  }

  const adapter = createCrmAdapter({ connect: mockConnect })
  const fakeLocStore = {
    async getStatus() {
      return { jt808: { earliestTime: '2026-12-23T00:00:00', latestTime: '2026-12-25T22:00:00' } }
    },
    async getHistory({ from, to }) {
      const span = parseBjTimeToSec(to) - parseBjTimeToSec(from)
      historyQueries.push({ from, to, span })
      assert.ok(span <= 48 * 3600, `查询跨度超出 48h 上限: ${span}s`)
      return { prior: null, points: [] }
    }
  }

  // 同时触发 2 次并发 fetchDeltaCargo 以验证 401 单飞重连
  await Promise.all([
    adapter.fetchDeltaCargo({ plates: ['冀A19E6T'], force: true }),
    adapter.fetchDeltaCargo({ plates: ['冀A19E6T'], force: true })
  ])
  assert.equal(connectCount, 2, '初次连接 + 401 单飞重连应总共只连 2 次，不得触发登录风暴')

  // 反查 409：首段随车长达 50 小时，不能超 48h 上限报错；被冲正的 sale_out 不得生成 lastDelivery
  const trace = await adapter.traceBottle({ bottleNo: '409', locationStore: fakeLocStore, lookbackDays: 14 })
  assert.ok(historyQueries.length >= 1)
  assert.equal(trace.lastDelivery, null, '已被 sale_reversal 冲正的销售出瓶不应展示为客户交付记录')
  const reversedTrip = trace.trips.find((t) => t.exitDirection === 'sale_out')
  assert.equal(reversedTrip?.reversed, true)

  // 3. /api/replay/bundle 在 CRM 抛错时降级返回 200 并附带 crmError，而不是 500
  const failingStore = {
    async getRange({ plates, from, to }) {
      const byPlate = {}
      for (const p of plates) byPlate[p] = { plate: p, total: 0, truncated: false, prior: null, points: [] }
      return { from, to, fromSec: parseBjTimeToSec(from), toSec: parseBjTimeToSec(to), byPlate }
    },
    async getStatus() {
      return { jt808: { earliestTime: null, latestTime: null, status: 'healthy' }, jt809: { status: 'paused_password_mismatch' } }
    }
  }
  const failingCrm = {
    async prefetchReplayCargo() {
      throw new Error('CRM 临时维护')
    }
  }
  const app = createAppServer({ host: '127.0.0.1', port: 0, locationStore: failingStore, crmAdapter: failingCrm })
  try {
    const { host, port } = await app.listen()
    const res = await fetch(`http://${host}:${port}/api/replay/bundle?from=2026-12-25T10:00:00&to=2026-12-25T12:00:00`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.code, 0)
    assert.ok(body.data.crmError.includes('CRM 临时维护'))
    assert.equal(body.data.cars.length, 5)
  } finally {
    await app.close()
  }

  // 4. 跨日补录与电脑端补记（如 12-26 早上补录 12-25 销售单与补记装车出库）不混入当日行车事件与地图定位
  const pts26 = [
    normalizeFixRow({ plate: '冀AB57Y2', local_time: '2026-12-26T08:38:24', lon_e6: 114907000, lat_e6: 38125600, speed: 300, coord_flag: 0, source: '808' }),
    normalizeFixRow({ plate: '冀AB57Y2', local_time: '2026-12-26T08:38:54', lon_e6: 114909000, lat_e6: 38126000, speed: 300, coord_flag: 0, source: '808' }),
    normalizeFixRow({ plate: '冀AB57Y2', local_time: '2026-12-26T09:10:00', lon_e6: 114912000, lat_e6: 38128000, speed: 0, coord_flag: 0, source: '808' })
  ]
  const mixedEvents = [
    {
      id: 'bf1',
      revision: 51,
      direction: 'sale_back',
      at: '2026-12-26T07:59:31',
      operator: '69c92bdf',
      saleDate: '2026-12-25',
      customerName: '九门-赵兵峰',
      bottles: [{ no: '131', kind: 'empty', saleId: 'S51' }]
    },
    {
      id: 'bf2',
      revision: 52,
      direction: 'load',
      at: '2026-12-26T08:38:25',
      operator: '2026-12-25补记装车出库（superadmin）',
      bottles: [{ no: '347', kind: 'full' }]
    },
    {
      id: 'bf3',
      revision: 53,
      direction: 'sale_out',
      at: '2026-12-26T08:38:25',
      operator: '2026-12-25补记装车出库（superadmin）',
      bottles: [{ no: '347', kind: 'full' }]
    },
    {
      id: 'bf4',
      revision: 54,
      direction: 'unload',
      at: '2026-12-26T08:38:31',
      operator: '电脑端补录（superadmin）',
      bottles: [{ no: '131', kind: 'empty' }]
    },
    {
      id: 'real1',
      revision: 55,
      direction: 'sale_out',
      at: '2026-12-26T09:10:00',
      operator: '69c92bdf',
      saleDate: '2026-12-26',
      customerName: '今日正常客户',
      bottles: [{ no: '888', kind: 'full', saleId: 'S55' }]
    }
  ]
  const allEnriched = enrichEventsWithContext({ plate: '冀AB57Y2', states: [], events: mixedEvents }, pts26)
  const { fieldEvents, backfillEvents } = partitionEnrichedEvents(allEnriched)
  assert.equal(fieldEvents.length, 1, '仅当日现场正常单应进入行车事件')
  assert.equal(fieldEvents[0].customerName, '今日正常客户')
  assert.equal(fieldEvents[0].location.reliable, true)
  assert.equal(backfillEvents.length, 3, '昨日补录销售单与电脑补记应全部隔离到 backfillEvents')
  assert.ok(backfillEvents.every((ev) => ev.isBackfill === true && ev.location.reliable === false))
})

test('出站回站自动趟次切分：区分第1趟已回站、第2趟在途，并过滤站口挪车与异地静止停放', () => {
  // 模拟 冀A11MZ2：气站(114.9075, 38.1257) -> 第1趟出站送货并原路回站 -> 站口小范围挪车 -> 第2趟再次出站仍在途
  const mk = (t, lon, lat, spd = 250) =>
    normalizeFixRow({
      plate: '冀A11MZ2',
      local_time: t,
      lon_e6: Math.round(lon * 1e6),
      lat_e6: Math.round(lat * 1e6),
      speed: spd,
      coord_flag: 0,
      source: '808'
    })

  const pts = [
    mk('2026-12-26T07:50:00', 114.9075, 38.1257, 0),   // 站内
    mk('2026-12-26T07:54:00', 114.9125, 38.1257, 250), // 第1趟出站 (~440m)
    mk('2026-12-26T07:58:00', 114.9250, 38.1257, 300), // 去程途中
    mk('2026-12-26T08:02:00', 114.9350, 38.1257, 300), // 客户方向 (~2.4km)
    mk('2026-12-26T08:06:00', 114.9250, 38.1257, 280), // 原路返程
    mk('2026-12-26T08:10:00', 114.9125, 38.1257, 280), // 接近气站
    mk('2026-12-26T08:14:00', 114.9078, 38.1258, 0),   // 第1趟回站 (~30m)
    mk('2026-12-26T09:20:00', 114.9118, 38.1257, 50),  // 站口挪车 (~377m < 600m，不应误切成趟次)
    mk('2026-12-26T09:22:00', 114.9076, 38.1257, 0),   // 回到站内
    mk('2026-12-26T09:40:00', 114.9130, 38.1257, 260), // 第2趟出站
    mk('2026-12-26T09:44:00', 114.9300, 38.1257, 320)  // 第2趟在途
  ]

  const trips = splitVehicleTrips(pts, {
    dayStartSec: parseBjTimeToSec('2026-12-26T00:00:00'),
    events: [
      { atSec: parseBjTimeToSec('2026-12-26T08:02:00'), opSummary: '销售出瓶 + 销售回瓶', isBackfill: false }
    ]
  })
  assert.equal(trips.length, 2)
  assert.equal(trips[0].label, '第1趟')
  assert.equal(trips[0].returned, true)
  assert.equal(trips[0].startIso, '2026-12-26T07:50:00')
  assert.equal(trips[0].endIso, '2026-12-26T08:14:00')
  assert.equal(trips[0].saleCount, 1)
  assert.ok(trips[0].distanceKm > 4)

  assert.equal(trips[1].label, '第2趟')
  assert.equal(trips[1].returned, false)
  assert.equal(trips[1].startIso, '2026-12-26T09:22:00')
  assert.equal(trips[1].endIso, '2026-12-26T09:44:00')

  // 异地停放静止车辆（距站 22km 但未移动）不应误切出站趟次
  const parkedFar = [
    mk('2026-12-26T00:00:39', 114.6794, 38.0326, 0),
    mk('2026-12-26T09:30:52', 114.6795, 38.0327, 0)
  ]
  assert.equal(splitVehicleTrips(parkedFar).length, 0)
})

test('业务流水按批次倒序，同秒装销分别列瓶，补录仅引用录入前的 GPS', async () => {
  const { ledgerRows } = await import('../public/ledger.js')
  const group = (atSec, revs, isBackfill = true) => ({
    atSec, atIso: '2026-12-26T14:43:26', isBackfill, businessDate: '2026-12-25',
    batches: revs.map((rev, i) => ({ rev, direction: i ? 'sale_out' : 'load', bottles: [{ no: '012' }] })),
    location: isBackfill ? null : { reliable: true, lon: 115 }, beforeCounts: { full: 0 }
  })
  const car = {
    plate: '测试车', track: { points: [{ t: 100, lon: 114, lat: 38, coordFlag: 0 }, { t: 500, lon: 116, lat: 39 }] },
    enrichedEvents: [group(300, [24], false)],
    backfillEvents: [group(90, [21, 22]), group(120, [23]), group(400, [25]), group(480, [26, 27])]
  }
  const rows = ledgerRows(car, 360)
  assert.deepEqual(rows.map(r => r.rev), [27, 26, 25, 24, 23, 22, 21])
  assert.equal(rows[0].location, null)
  assert.equal(rows[0].beforeCounts, null)
  assert.deepEqual(rows[0].numbers, ['012'])
  assert.equal(rows[2].location.ageSec, 300)
  assert.equal(rows[2].location.lon, 114)
  assert.equal(rows[3].location.lon, 115)
  assert.equal(rows[5].businessDate, '2026-12-25')
  assert.equal(rows[5].location, null)
  assert.equal(car.backfillEvents[2].location, null)
})

test('确认停靠区间后按出站、交接、回站还原，切片与双向瓶迹一致，证据不足待核', async () => {
  const {projectCargo, projectedTimeline} = require('../lib/restoreCargo')
  const {ledgerRows} = await import('../public/ledger.js')
  const plate = '冀A24036'
  const date = '2026-12-26'
  const time = str => parseBjTimeToSec(date + 'T' + str)
  const sale = {id:'s', customerId:'customer-a', date, carNo:plate, customerName:'测试客户', outNos:['001'], backNos:['002']}
  const history = ['sale_back','unload','load','sale_out'].map((direction,i) => {
    const atSec = time(i < 2 ? '14:12:30' : '14:43:26')
    return {rev:24+i, direction, atSec, atIso:secToBjIso(atSec), operator:i ? date+'补录' : '',
      saleId:i ? '' : 's', bottles:[{no:i < 2 ? '002' : '001', kind:i < 2 ? 'empty' : 'full'}]}
  })
  const points = []
  const start = time('10:14:00'), end = time('12:56:00')
  for (let t=start; t<=end; t+=60) points.push({t, lon:t === start || t === end ? 114.9075 : 114.76, lat:38.1257, speedKmh:0})
  const fromSec = time('00:00:00'), toSec = time('23:59:59')
  const {createProfiles,deliveryStops} = require('../lib/deliveryProfiles')
  const folder = fs.mkdtempSync(path.join(os.tmpdir(),'fleet-stops-'))
  const file = path.join(folder,'delivery.json')
  const profiles = createProfiles(file)
  const opts = {plate, profiles, history, fromSec, toSec, getSale:async()=>sale, locationStore:{getHistory:async()=>({points})}}
  const first = await projectCargo(opts)
  assert.equal(first[0].projection.offers.length,1)
  const stop = {...deliveryStops(points)[0],from:time('11:08:00'),to:time('11:55:00')}
  profiles.save(sale,plate,stop,profiles.offer(sale,plate,stop).key)
  assert.equal(fs.statSync(file).mode & 0o777,0o600)
  const reopened = createProfiles(file)
  for (const other of ALLOWED_PLATES) {
    const second = {...sale,id:'new-sale',carNo:other}
    const batches = history.map((e,i)=>({...e,rev:80+i,saleId:i?'':'new-sale'}))
    const sample = {...opts,plate:other,history:batches,profiles:reopened,getSale:async()=>second}
    const result = await projectCargo(sample)
    assert.ok(result.every(e=>e.projection.estimated))
    assert.match(result[0].projection.basis,/配送档案/)
    const another = await projectCargo({...sample,getSale:async()=>({...second,customerId:'customer-b'})})
    assert.equal(another[0].projection.estimated,false)
    const twice = [...points,...points.map(p=>({...p,t:p.t+3*3600}))]
    const late = batches.map(e=>({...e,atSec:e.atSec+3*3600,atIso:secToBjIso(e.atSec+3*3600)}))
    const ambiguous = await projectCargo({...sample,history:late,locationStore:{getHistory:async()=>({points:twice})}})
    assert.equal(ambiguous[0].projection.offers.length,2)
    assert.equal(ambiguous[0].projection.estimated,false)
  }
  fs.rmSync(folder,{recursive:true,force:true})
  const adjusted = await projectCargo(opts)
  const swap = adjusted[0].atSec
  assert.equal(swap,time('11:31:00'))
  assert.equal(history[0].atSec,time('14:12:30'))
  const snapshot = {plate,full:[],empty:[],reliable:true}
  const car = projectedTimeline(snapshot,adjusted,fromSec,fromSec,toSec)
  assert.equal(car.reliable,true)
  assert.deepEqual(getStateAt(car.states,start).full,['001'])
  assert.deepEqual(getStateAt(car.states,swap-1).full,['001'])
  assert.deepEqual(getStateAt(car.states,swap).empty,['002'])
  assert.deepEqual(getStateAt(car.states,end).empty,[])
  const partial = projectedTimeline(snapshot,adjusted,fromSec,start+1,swap+1)
  assert.deepEqual(partial.states[0].full,['001'])
  assert.deepEqual(partial.states.at(-1).empty,['002'])
  for (const [no,a,b] of [['001',start,swap],['002',swap,end]]) {
    const trip = matchBottleTrips([{plate,bottles:[],history:adjusted}],no).trips[0]
    assert.deepEqual([trip.startSec,trip.endSec],[a,b])
    assert.ok(trip.projection.estimated)
  }
  const groups = partitionEnrichedEvents(enrichEventsWithContext(car,points))
  assert.equal(groups.fieldEvents.length,3)
  const rows = ledgerRows({...car,enrichedEvents:groups.fieldEvents},360)
  assert.equal(rows.length,4)
  assert.ok(rows.every(r=>r.location.reliable && r.projection.estimated))
  const pending = await projectCargo({...opts,locationStore:null})
  const missing = projectedTimeline(snapshot,pending,fromSec,fromSec,toSec)
  assert.equal(missing.pending.length,4)
  assert.ok(ledgerRows({...missing,track:{points}},360).every(r=>!r.location))
  const mismatch = await projectCargo({...opts,getSale:async()=>({...sale,outNos:['099']})})
  assert.deepEqual(mismatch,history)
  const reversed = [...history,{direction:'sale_reversal',rev:28,atSec:toSec,bottles:[{no:'001'}]}]
  assert.deepEqual(await projectCargo({...opts,history:reversed}),reversed)
})

test('确认接口只接受同源、已登录、重新核实的候选，持久化后重复提交失效', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(),'fleet-review-'))
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
  const profileFile = path.join(folder,'profile.json')
  const date = '2026-12-26', plate = ALLOWED_PLATES[0], day = parseBjTimeToSec(date+'T00:00:00')
  const points = Array.from({length:61},(_,i)=>({t:day+36000+i*60,lon:i===0||i===60?114.9075:114.76,lat:38.1257,speedKmh:0,coordFlag:0}))
  const history = ['sale_back','load','sale_out','unload'].map((direction,i)=>({
    revision:i+1,direction,at:(day+50000+(i===3?1:0))*1000,operator:i?date+'补记':'',
    bottles:[{no:i===1||i===2?'01':'02',kind:i===1||i===2?'full':'empty',saleId:i?'':'sale'}]
  }))
  const connect = async()=>({call:async(name,action)=>{
    const data = ({
      fleetBoardV1:{rows:[{plate,vehicleId:'car'}]},listV1:[{plate_no:plate,_id:'car'}],
      cargoBoard:{revision:4,bottles:[],history,more:false},
      getV2:{_id:'sale',date,customer_id:'c',car_no:plate,out_items:[{bottle_no:'01'}],back_items:[{bottle_no:'02'}]}
    })[action]
    assert.ok(data)
    return {code:0,data}
  }})
  const locationStore = {getHistory:async()=>({points}),getRange:async()=>({byPlate:{[plate]:{points}}}),getStatus:async()=>({})}
  const authToken = require('node:crypto').randomUUID()
  const app=createAppServer({port:0,host:'127.0.0.1',authToken,profileFile,connect,locationStore})
  const {port}=await app.listen()
  t.after(()=>app.close())
  const base='http://127.0.0.1:'+port+'/api/'
  const headers={'X-Fleet-Token':authToken,'X-Fleet-Review':'1',Origin:'https://track.xintuonengyuan.com','Content-Type':'application/json'}
  const load=async()=> (await (await fetch(base+'live/day-bundle?date='+date+'&plates='+encodeURIComponent(plate),{headers})).json()).data.cars[0]
  const car=await load()
  const key=car.pending.find(e=>e.projection.offers).projection.offers[0].key
  const post=async(extra={},h={})=>(await fetch(base+'delivery/confirm',{method:'POST',headers:{...headers,...h},body:JSON.stringify({date,plate,key,...extra})})).status
  assert.equal(await post({},{'X-Fleet-Token':''}),401)
  assert.equal(await post({},{Origin:'https://example.invalid'}),403)
  assert.equal(await post({lon:1}),400)
  assert.equal(await post({key:'0'.repeat(64)}),409)
  assert.ok(!fs.existsSync(profileFile))
  assert.equal(await post({exchangeSec:day+10}),400)
  const exchangeSec = day + 38021
  assert.equal(await post({exchangeSec}),200)
  assert.equal((await load()).enrichedEvents[1].atSec,exchangeSec)
  assert.equal(await post(),409)
  assert.equal(JSON.parse(fs.readFileSync(profileFile)).length,1)
  assert.equal((await load()).enrichedEvents.length,3)
})

test('配送单匹配、停车核验、跨车复用、多地址及隔离待核记录',async t=>{
  const {linkSales,assess}=require('../lib/fieldSales')
  const {createProfiles}=require('../lib/deliveryProfiles')
  const {mapRows,ledgerRows}=await import('../public/ledger.js')
  const date='2026-12-26', at=parseBjTimeToSec(date+'T10:00:00'),plate=ALLOWED_PLATES[1]
  const sale={id:'a',customerId:'c',customerName:'测试客户',carNo:plate,source:'mobile-sale-v1',date,createdAt:at*1000,outNos:['67','355'],backNos:['345','34']}
  const events=[sale.outNos,sale.backNos].map((ns,i)=>({direction:i?'sale_back':'sale_out',rev:484+i,atSec:at+i,atIso:secToBjIso(at+i),saleId:i?'a':'',bottles:ns.map(no=>({no}))}))
  const car={plate,events,states:[]}
  const run=s=>linkSales(car,new Map([['a',s]]))
  assert.equal(run({...sale,outNos:['67']}).length,0)
  assert.equal(run({...sale,carNo:ALLOWED_PLATES[0]}).length,0)
  const pairs=run(sale)
  assert.equal(pairs.length,1)
  const pts=[-60,-10,20,50].map(d=>({t:at+d,lon:114.96,lat:38.12,speedKmh:0,coordFlag:0}))
  const rows=ledgerRows({...car,enrichedEvents:enrichEventsWithContext(car,pts)},360)
  assert.equal(rows.length,2)
  assert.equal(mapRows(rows,at)[0].rev,484)
  assert.equal(mapRows(rows,at+1).length,1)
  assert.equal(mapRows(rows,at+1)[0].detail,'出瓶 67、355 · 回瓶 345、34')
  const observed=assess(pairs,pts)
  assert.equal(observed[0].reason,'')
  assert.ok(assess(pairs,[])[0].reason)
  assert.ok(assess(pairs,pts.map(p=>({...p,speedKmh:40})))[0].reason)
  assert.ok(assess([...pairs,{...pairs[0],sale:{...sale,customerId:'another'}}],pts).every(e=>e.reason))
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'field-test-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const file=path.join(dir,'profile')
  const profiles=createProfiles(file)
  const more={...observed[0],sale:{...sale,id:'b'},stop:{...observed[0].stop,fix:{...pts[0],lon:115}}}
  for(let n=0;n<2;n++) profiles.replaceDay(date,[...observed,more])
  assert.equal(JSON.parse(fs.readFileSync(file+'.field')).length,2)
  const lookup=()=>createProfiles(file).lookup({...sale,id:'new'},ALLOWED_PLATES[0],[observed[0].stop,more.stop]).matches.length
  assert.equal(lookup(),2)
  profiles.replaceDay(date,[...assess(pairs,[])])
  assert.equal(lookup(),0)
  events.push({direction:'sale_reversal',saleId:'a',bottles:[],rev:486})
  assert.equal(run(sale).length,0)
})

test('地图聚合角标与弹窗文案消除 2单 歧义，非移动端销售单配对但隔离学习样本', async () => {
  const { linkSales, assess } = require('../lib/fieldSales')
  const { mapRows, summarizeMapCluster } = await import('../public/ledger.js')
  const date = '2026-12-26'
  const at = parseBjTimeToSec(date + 'T09:17:40')
  const plate = ALLOWED_PLATES[1]

  // 1. 非 mobile-sale-v1 的常规销售单也能配对出/回瓶用于地图合并，但不进入现场配送学习档案
  const pcSale = {
    id: 'sale-pc-1',
    customerId: 'c1',
    customerName: '付佳皮厂',
    carNo: plate,
    source: 'manual-v4',
    date,
    createdAt: at * 1000,
    outNos: ['375', '7'],
    backNos: ['262', '95']
  }
  const car = {
    plate,
    events: [
      { direction: 'sale_out', rev: 486, atSec: at, atIso: secToBjIso(at), saleId: '', bottles: [{ no: '375' }, { no: '7' }] },
      { direction: 'sale_back', rev: 487, atSec: at, atIso: secToBjIso(at), saleId: 'sale-pc-1', bottles: [{ no: '262' }, { no: '95' }] }
    ],
    states: []
  }
  const pairs = linkSales(car, new Map([['sale-pc-1', pcSale]]))
  assert.equal(pairs.length, 1)
  assert.equal(car.events[0].customerName, '付佳皮厂')
  assert.equal(car.events[0].saleId, 'sale-pc-1')
  const pts = [-60, -10, 20, 50].map((d) => ({ t: at + d, lon: 114.96, lat: 38.12, speedKmh: 0, coordFlag: 0 }))
  assert.ok(assess(pairs, pts)[0].reason)

  // 2. mapRows 对同单出+回始终合为 1 条销售单，且 opSummary 为 销售单
  const merged = mapRows([
    { plate, atSec: at, atIso: secToBjIso(at), rev: 486, saleId: 'sale-pc-1', direction: 'sale_out', numbers: ['375', '7'], location: { reliable: true, lon: 114.96, lat: 38.12, coordFlag: 0 } },
    { plate, atSec: at, atIso: secToBjIso(at), rev: 487, saleId: 'sale-pc-1', direction: 'sale_back', customerName: '付佳皮厂', numbers: ['262', '95'], location: { reliable: true, lon: 114.96, lat: 38.12, coordFlag: 0 } }
  ], at)
  assert.equal(merged.length, 1)
  assert.equal(merged[0].opSummary, '销售单')
  assert.equal(merged[0].customerName, '付佳皮厂')
  assert.equal(merged[0].summary, '出2 回2')
  assert.equal(merged[0].detail, '出瓶 375、7 · 回瓶 262、95')

  // 3. 聚合角标与弹窗文案按真实业务类型区分，不再泛称 N单 / N笔业务事件
  assert.deepEqual(
    summarizeMapCluster([{ shortTag: '销', kind: 'sale', event: merged[0] }]),
    { tag: '销', title: '' }
  )
  assert.deepEqual(
    summarizeMapCluster([
      { kind: 'sale', event: { opSummary: '销售单', detail: '出瓶 1 · 回瓶 2' } },
      { kind: 'sale', event: { opSummary: '销售单', detail: '出瓶 3 · 回瓶 4' } }
    ]),
    { tag: '2销', title: '该位置有 2 张销售单' }
  )
  assert.deepEqual(
    summarizeMapCluster([
      { kind: 'unload', event: { direction: 'unload' } },
      { kind: 'load', event: { direction: 'load' } }
    ]),
    { tag: '2装卸', title: '该位置有 2 次装卸作业' }
  )
  assert.deepEqual(
    summarizeMapCluster([
      { kind: 'sale', event: { opSummary: '销售单', detail: '出瓶 1 · 回瓶 2' } },
      { kind: 'load', event: { direction: 'load' } }
    ]),
    { tag: '2项', title: '该位置有 2 项记录（1 张销售单、1 次作业）' }
  )

  // 4. 趟次 saleCount 对跨秒同单（如 13:14:41 出 + 13:14:42 回）按 saleId 去重计 1 销
  const dayStart = parseBjTimeToSec(date + 'T00:00:00')
  const tripPts = [
    { t: dayStart + 30000, lon: 114.9075, lat: 38.1257, localTime: secToBjIso(dayStart + 30000) },
    { t: dayStart + 31000, lon: 114.96, lat: 38.1257, localTime: secToBjIso(dayStart + 31000) },
    { t: dayStart + 32000, lon: 114.9075, lat: 38.1257, localTime: secToBjIso(dayStart + 32000) }
  ]
  const trips = splitVehicleTrips(tripPts, {
    dayStartSec: dayStart,
    events: [
      { atSec: dayStart + 31000, opSummary: '销售出瓶', batches: [{ direction: 'sale_out', saleId: 's-1', rev: 502 }] },
      { atSec: dayStart + 31001, opSummary: '销售回瓶', batches: [{ direction: 'sale_back', saleId: 's-1', rev: 503 }] }
    ]
  })
  assert.equal(trips.length, 1)
  assert.equal(trips[0].saleCount, 1)
})
