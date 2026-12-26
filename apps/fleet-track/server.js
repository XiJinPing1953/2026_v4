'use strict'

const http = require('http')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { URL } = require('url')
const {
  FLEET_WHITELIST,
  ALLOWED_PLATES,
  ALLOWED_PLATE_SET,
  HUALAN_VIDEO_URL,
  STATION_FENCE,
  normalizePlate,
  normalizeBottleNo
} = require('./lib/constants')
const { parseBjTimeToSec, secToBjIso, nowBjSec } = require('./lib/clock')
const { freshnessStatus, splitVehicleTrips } = require('./lib/trackEngine')
const { enrichEventsWithContext, partitionEnrichedEvents } = require('./lib/liveDelta')
const { createLocationStore, validatePlateList, validateTimeRange } = require('./lib/locationStore')
const { createCrmAdapter } = require('./lib/crmAdapter')

const {createProfiles} = require('./lib/deliveryProfiles')
const PUBLIC_DIR = path.join(__dirname, 'public')
const DEFAULT_VIDEO_LINKS_FILE = path.join(__dirname, '.local', 'video-links.json')
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN'
  })
  res.end(body)
}

function createAppServer(options = {}) {
  const host = options.host || process.env.FLEET_TRACK_HOST || '127.0.0.1'
  const port = options.port ?? Number(process.env.FLEET_TRACK_PORT || 18765)
  const authToken = options.authToken ?? (process.env.FLEET_TRACK_TOKEN || '')
  const maxConcurrent = options.maxConcurrent || 12
  const locationStore =
    options.locationStore ||
    createLocationStore({
      mode: process.env.FLEET_TRACK_DB_MODE || (process.env.FLEET_TRACK_DB_PATH ? 'sqlite' : 'ssh-ro'),
      dbPath: process.env.FLEET_TRACK_DB_PATH || undefined,
      sshHost: process.env.FLEET_TRACK_SSH_HOST || undefined
    })
  const profiles = createProfiles(options.profileFile || process.env.FLEET_PROFILE_FILE)
  const origin = options.profileOrigin || 'https://track.xintuonengyuan.com'
  const crmAdapter = options.crmAdapter || createCrmAdapter({ locationStore, profiles, connect: options.connect })

  if (profiles.enabled && require.main === module) require('./lib/fieldSales').startCollector(crmAdapter,locationStore,profiles)
  const videoLinksFile = options.videoLinksFile || process.env.FLEET_TRACK_VIDEO_LINKS_FILE || DEFAULT_VIDEO_LINKS_FILE
  let videoLinksCache = { mtimeMs: -1, map: {} }

  // 从本机私有配置文件（.local/video-links.json，已 gitignore）按需读取各车专属华兰视频分享链接
  function loadVehicleVideoLinks() {
    try {
      const st = fs.statSync(videoLinksFile)
      if (st.mtimeMs === videoLinksCache.mtimeMs) return videoLinksCache.map
      const raw = JSON.parse(fs.readFileSync(videoLinksFile, 'utf8'))
      const out = {}
      if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw)) {
          const plate = normalizePlate(k)
          const urlStr = String(v || '').trim()
          if (!ALLOWED_PLATE_SET.has(plate) || !/^https?:\/\//i.test(urlStr)) continue
          out[plate] = urlStr
        }
      }
      videoLinksCache = { mtimeMs: st.mtimeMs, map: out }
      return out
    } catch (_) {
      return {}
    }
  }

  let activeRequests = 0

  function checkAuth(req) {
    if (!authToken) return true
    const header = String(req.headers['x-fleet-token'] || req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim()
    if (!header) return false
    const a = Buffer.from(header)
    const b = Buffer.from(authToken)
    return a.length === b.length && crypto.timingSafeEqual(a, b)
  }

  function parsePlatesParam(raw) {
    if (!raw) return [...ALLOWED_PLATES]
    const list = String(raw)
      .split(',')
      .map((s) => normalizePlate(s))
      .filter(Boolean)
    return validatePlateList(list)
  }

  async function handleApi(req, res, urlObj) {
    if (req.method === 'POST' && urlObj.pathname === '/api/delivery/confirm' && profiles.enabled && authToken) {
      if (!checkAuth(req)) return sendJson(res,401,{code:401,msg:'未授权'})
      if (req.headers.origin !== origin || req.headers['x-fleet-review'] !== '1' ||
          req.headers['content-type'] !== 'application/json')
        return sendJson(res,403,{code:403,msg:'请在轨迹站内确认'})
      let raw = ''
      req.setEncoding('utf8')
      for await (const chunk of req) {
        raw += chunk
        if (raw.length > 1024) return sendJson(res,413,{code:413,msg:'请求过长'})
      }
      let body
      try { body = JSON.parse(raw) } catch {}
      if (!ALLOWED_PLATE_SET.has(body?.plate) || !/^\d{4}-\d{2}-\d{2}$/.test(body.date) ||
          !/^[a-f0-9]{64}$/.test(body.key) || Object.keys(body).some(k=>!['plate','date','key','exchangeSec'].includes(k)) ||
          ('exchangeSec' in body && !Number.isSafeInteger(body.exchangeSec)))
        return sendJson(res,400,{code:400,msg:'请重新选择停靠点'})
      const fromSec = parseBjTimeToSec(body.date + 'T00:00:00')
      if (!fromSec || secToBjIso(fromSec).slice(0,10) !== body.date || fromSec > nowBjSec())
        return sendJson(res,400,{code:400,msg:'业务日期无效'})
      // 不接受客户端传入坐标或客户。重新读单和 GPS，只有仍可选的候选才能保存。
      const review = {key:body.key,date:body.date,exchangeSec:body.exchangeSec}
      const result = await crmAdapter.prefetchReplayCargo({fromSec,toSec:fromSec+86399,plates:[body.plate],review})
      if (!review.commit || !result.cars[0]?.reliable)
        return sendJson(res,409,{code:409,msg:'数据已变动或车存待核，请重新查询'})
      review.commit()
      return sendJson(res,200,{code:0,data:{saved:true}})
    }
    if (req.method !== 'GET') {
      return sendJson(res, 405, { code: 405, msg: '此接口仅允许 GET 请求' })
    }
    if (!checkAuth(req)) {
      return sendJson(res, 401, { code: 401, msg: '未授权访问' })
    }

    const pathname = urlObj.pathname
    const q = urlObj.searchParams

    if (pathname === '/api/meta') {
      const videoLinks = loadVehicleVideoLinks()
      return sendJson(res, 200, {
        code: 0,
        data: {
          station: STATION_FENCE,
          fleet: FLEET_WHITELIST.map((v) => ({
            ...v,
            videoUrl: videoLinks[v.plate] || ''
          })),
          videoUrl: HUALAN_VIDEO_URL,
          locationMode: locationStore.mode,
          readOnly: true
        }
      })
    }

    if (pathname === '/api/status') {
      const bypassCache = q.get('fresh') === '1'
      const status = await locationStore.getStatus({ bypassCache })
      return sendJson(res, 200, { code: 0, data: status })
    }

    if (pathname === '/api/locations/latest') {
      const plates = parsePlatesParam(q.get('plates'))
      const bypassCache = q.get('fresh') === '1'
      const includeCargo = q.get('includeCargo') !== '0'
      const [loc, cargo] = await Promise.all([
        locationStore.getLatest({ plates, bypassCache }),
        includeCargo
          ? crmAdapter.getCurrentFleetCargo({ plates, bypassCache }).catch((err) => ({
              error: err.message,
              vehicles: []
            }))
          : Promise.resolve(null)
      ])
      const cargoByPlate = new Map((cargo?.vehicles || []).map((v) => [v.plate, v]))
      const merged = loc.vehicles.map((v) => ({
        ...v,
        cargo: cargoByPlate.get(v.plate) || null
      }))
      return sendJson(res, 200, {
        code: 0,
        data: {
          queriedAt: loc.queriedAt,
          jt809: loc.jt809,
          crmError: cargo?.error || null,
          vehicles: merged
        }
      })
    }

    if (pathname === '/api/locations/history') {
      const plate = normalizePlate(q.get('plate'))
      const from = q.get('from')
      const to = q.get('to')
      const includePrior = q.get('includePrior') !== '0'
      const limit = Number(q.get('limit') || 5000)
      const offset = Number(q.get('offset') || 0)
      const data = await locationStore.getHistory({ plate, from, to, includePrior, limit, offset })
      return sendJson(res, 200, { code: 0, data })
    }

    if (pathname === '/api/locations/range') {
      const plates = parsePlatesParam(q.get('plates'))
      const from = q.get('from')
      const to = q.get('to')
      const includePrior = q.get('includePrior') !== '0'
      const limitPerPlate = Number(q.get('limit') || 5000)
      const data = await locationStore.getRange({ plates, from, to, includePrior, limitPerPlate })
      return sendJson(res, 200, { code: 0, data })
    }

    if (pathname === '/api/live/day-bundle') {
      const plates = parsePlatesParam(q.get('plates'))
      const nowSec = nowBjSec()
      const nowIso = secToBjIso(nowSec)
      const requestedDay = /^\d{4}-\d{2}-\d{2}$/.test(String(q.get('date') || ''))
        ? String(q.get('date'))
        : nowIso.slice(0, 10)
      const isToday = requestedDay === nowIso.slice(0, 10)
      const dayStartIso = `${requestedDay}T00:00:00`
      const dayEndIso = isToday ? nowIso : `${requestedDay}T23:59:59`
      const dayStartSec = parseBjTimeToSec(dayStartIso)
      const dayEndSec = Math.max(parseBjTimeToSec(dayEndIso), dayStartSec + 1)

      const [locRange, locStatus, cargoReplay] = await Promise.all([
        locationStore.getRange({ plates, from: dayStartIso, to: dayEndIso, includePrior: true }),
        locationStore.getStatus({ bypassCache: q.get('fresh') === '1' }).catch(() => null),
        crmAdapter.prefetchReplayCargo({ fromSec: dayStartSec, toSec: dayEndSec, plates }).catch((err) => ({
          error: err.message,
          cargoAsOfBj: null,
          crossConflicts: [],
          cars: []
        }))
      ])

      const cars = plates.map((plate) => {
        const track = locRange.byPlate[plate] || { total: 0, truncated: false, prior: null, points: [] }
        const cargo = (cargoReplay.cars || []).find((c) => c.plate === plate) || {
          plate,
          reliable: false,
          headRevision: 0,
          states: [],
          events: [],
          warnings: [],
          issues: [cargoReplay.error ? `CRM 车存读取异常：${cargoReplay.error}` : '未获取到车存数据']
        }
        const dayPoints = track.points || []
        const combinedPoints = track.prior ? [track.prior, ...dayPoints] : dayPoints
        const latestFix = dayPoints.length ? dayPoints[dayPoints.length - 1] : track.prior
        const freshness = freshnessStatus(latestFix ? latestFix.t : null, nowSec)
        const { fieldEvents, backfillEvents } = partitionEnrichedEvents(enrichEventsWithContext(cargo, combinedPoints))
        const trips = splitVehicleTrips(combinedPoints, { dayStartSec, events: fieldEvents })

        return {
          plate,
          color: cargo.color,
          assignedNames: cargo.assignedNames || [],
          headRevision: cargo.headRevision ?? 0,
          reliable: Boolean(cargo.reliable),
          missingLoadsCount: cargo.missingLoadsCount || 0,
          warnings: cargo.warnings || [],
          issues: cargo.issues || [],
          states: cargo.states || [],
          events: cargo.events || [],
          pending: cargo.pending || [],
          enrichedEvents: fieldEvents,
          backfillEvents,
          trips,
          freshness,
          track: {
            totalInRange: track.total,
            truncated: track.truncated,
            hasPriorFix: Boolean(track.prior),
            firstTodayFix: dayPoints.length ? dayPoints[0] : null,
            latestFix,
            startOriginNote: dayPoints.length
              ? '仅代表今日已知首个有效定位点（之前可能无 GPS 数据，不代表实际出发地）'
              : '今日暂无有效 808 定位点',
            points: combinedPoints
          }
        }
      })

      // 确定时间轴展示起点：取今日首个有效 GPS 点与今日首笔现场业务事件中的较早者（排除历史补录）
      const allDayFixSecs = cars.map((c) => c.track.firstTodayFix?.t).filter(Number.isFinite)
      const allEventSecs = cars.flatMap((c) => (c.enrichedEvents || []).map((e) => e.atSec)).filter(Number.isFinite)
      const timelineStartSec = allDayFixSecs.length || allEventSecs.length
        ? Math.max(dayStartSec, Math.min(...allDayFixSecs, ...allEventSecs))
        : dayStartSec

      const allEnrichedEvents = cars
        .flatMap((c) =>
          (c.enrichedEvents || []).map((ev) => ({
            ...ev,
            color: c.color
          }))
        )
        .sort((a, b) => a.atSec - b.atSec || a.plate.localeCompare(b.plate))

      const allBackfillEvents = cars
        .flatMap((c) =>
          (c.backfillEvents || []).map((ev) => ({
            ...ev,
            color: c.color
          }))
        )
        .sort((a, b) => a.atSec - b.atSec || a.plate.localeCompare(b.plate))

      return sendJson(res, 200, {
        code: 0,
        data: {
          day: requestedDay,
          isToday,
          nowBj: nowIso,
          nowSec,
          cargoAsOfBj: cargoReplay.cargoAsOfBj || null,
          crmError: cargoReplay.error || null,
          dayStartSec,
          dayStartIso,
          timelineStartSec,
          timelineStartIso: secToBjIso(timelineStartSec),
          toSec: dayEndSec,
          toIso: dayEndIso,
          status: locStatus,
          crossConflicts: cargoReplay.crossConflicts || [],
          enrichedEvents: allEnrichedEvents,
          backfillEvents: allBackfillEvents,
          cars
        }
      })
    }

    if (pathname === '/api/live/delta') {
      const plates = parsePlatesParam(q.get('plates'))
      const nowSec = nowBjSec()
      const nowIso = secToBjIso(nowSec)
      const serverDay = nowIso.slice(0, 10)
      const requestedDay = /^\d{4}-\d{2}-\d{2}$/.test(String(q.get('day') || ''))
        ? String(q.get('day'))
        : serverDay
      const dayRolledOver = requestedDay !== serverDay

      let rawSince = {}
      let rawRev = {}
      try { if (q.get('sinceMap')) rawSince = JSON.parse(q.get('sinceMap')) } catch (_) {}
      try { if (q.get('revMap')) rawRev = JSON.parse(q.get('revMap')) } catch (_) {}

      // 对每车已知最后时间回溯 120 秒，可靠捕获迟到点与乱序补传点
      const sinceMap = {}
      const dayStartIso = `${requestedDay}T00:00:00`
      const dayEndIso = `${requestedDay}T23:59:59`
      const dayStartSec = parseBjTimeToSec(dayStartIso)
      for (const plate of plates) {
        const sSec = parseBjTimeToSec(rawSince[plate])
        if (sSec != null) {
          sinceMap[plate] = secToBjIso(Math.max(dayStartSec, sSec - 120))
        } else {
          sinceMap[plate] = dayStartIso
        }
      }

      const skipCargo = q.get('skipCargo') === '1'
      const forceCargo = q.get('forceCargo') === '1'

      const [locDelta, cargoDelta] = await Promise.all([
        locationStore.getDelta({ plates, dayStartIso, dayEndIso, sinceMap }),
        skipCargo
          ? Promise.resolve({ skipped: true, cargoAsOfBj: null, byPlate: {} })
          : crmAdapter.fetchDeltaCargo({ plates, revMap: rawRev, force: forceCargo }).catch((err) => ({
              error: err.message,
              cargoAsOfBj: null,
              byPlate: {}
            }))
      ])

      return sendJson(res, 200, {
        code: 0,
        data: {
          requestedDay,
          serverDay,
          dayRolledOver,
          nowBj: locDelta.nowBj || nowIso,
          nowSec: locDelta.nowSec || nowSec,
          cargoSkipped: Boolean(cargoDelta.skipped),
          cargoAsOfBj: cargoDelta.cargoAsOfBj || null,
          crmError: cargoDelta.error || null,
          jt808: {
            status:
              locDelta.activeVehicles === locDelta.totalVehicles
                ? 'healthy'
                : locDelta.activeVehicles > 0
                  ? 'partial'
                  : 'interrupted',
            activeVehicles: locDelta.activeVehicles,
            totalVehicles: locDelta.totalVehicles,
            totalRows: locDelta.totalRows
          },
          jt809: locDelta.jt809,
          locationsByPlate: locDelta.byPlate,
          cargoByPlate: cargoDelta.byPlate
        }
      })
    }

    if (pathname === '/api/replay/bundle') {
      const plates = parsePlatesParam(q.get('plates'))
      const from = q.get('from')
      const to = q.get('to')
      const range = validateTimeRange(from, to)
      const [locRange, locStatus, cargoReplay] = await Promise.all([
        locationStore.getRange({ plates, from: range.fromIso, to: range.toIso, includePrior: true }),
        locationStore.getStatus().catch(() => null),
        crmAdapter.prefetchReplayCargo({ fromSec: range.fromSec, toSec: range.toSec, plates }).catch((err) => ({
          error: err.message,
          cargoAsOfBj: null,
          crossConflicts: [],
          cars: plates.map((plate) => ({
            plate,
            color: (FLEET_WHITELIST.find((f) => f.plate === plate) || {}).color || '#1d6fd8',
            assignedNames: [],
            headRevision: 0,
            reliable: false,
            missingLoadsCount: 0,
            warnings: [],
            issues: [`CRM 车存读取异常：${err.message}`],
            states: [],
            events: []
          }))
        }))
      ])

      const cars = plates.map((plate) => {
        const track = locRange.byPlate[plate] || { total: 0, truncated: false, prior: null, points: [] }
        const cargo = cargoReplay.cars.find((c) => c.plate === plate) || {
          plate,
          reliable: false,
          states: [],
          events: [],
          warnings: [],
          issues: ['未获取到车存数据']
        }
        const combinedPoints = track.prior ? [track.prior, ...track.points] : track.points
        const { fieldEvents, backfillEvents } = partitionEnrichedEvents(enrichEventsWithContext(cargo, combinedPoints))
        const trips = splitVehicleTrips(combinedPoints, { dayStartSec: range.fromSec, events: fieldEvents })
        return {
          plate,
          color: cargo.color,
          assignedNames: cargo.assignedNames || [],
          headRevision: cargo.headRevision ?? 0,
          reliable: cargo.reliable,
          missingLoadsCount: cargo.missingLoadsCount || 0,
          warnings: cargo.warnings || [],
          issues: cargo.issues || [],
          states: cargo.states || [],
          events: cargo.events || [],
          pending: cargo.pending || [],
          enrichedEvents: fieldEvents,
          backfillEvents,
          trips,
          track: {
            totalInRange: track.total,
            truncated: track.truncated,
            hasPriorFix: Boolean(track.prior),
            firstTodayFix: track.points?.length ? track.points[0] : null,
            points: combinedPoints
          }
        }
      })

      const allEvents = cars
        .flatMap((c) =>
          (c.events || []).map((ev) => ({
            ...ev,
            plate: c.plate,
            color: c.color
          }))
        )
        .sort((a, b) => a.atSec - b.atSec || a.plate.localeCompare(b.plate) || a.rev - b.rev)

      const allEnrichedEvents = cars
        .flatMap((c) =>
          (c.enrichedEvents || []).map((ev) => ({
            ...ev,
            color: c.color
          }))
        )
        .sort((a, b) => a.atSec - b.atSec || a.plate.localeCompare(b.plate))

      const allBackfillEvents = cars
        .flatMap((c) =>
          (c.backfillEvents || []).map((ev) => ({
            ...ev,
            color: c.color
          }))
        )
        .sort((a, b) => a.atSec - b.atSec || a.plate.localeCompare(b.plate))

      return sendJson(res, 200, {
        code: 0,
        data: {
          fromSec: range.fromSec,
          toSec: range.toSec,
          fromIso: range.fromIso,
          toIso: range.toIso,
          cargoAsOfBj: cargoReplay.cargoAsOfBj || null,
          crmError: cargoReplay.error || null,
          gpsCoverage: {
            earliestTime: locStatus?.jt808?.earliestTime || null,
            latestTime: locStatus?.jt808?.latestTime || null,
            jt808Status: locStatus?.jt808?.status || 'unknown',
            jt809: locStatus?.jt809 || null
          },
          crossConflicts: cargoReplay.crossConflicts || [],
          events: allEvents,
          enrichedEvents: allEnrichedEvents,
          backfillEvents: allBackfillEvents,
          cars
        }
      })
    }

    if (pathname === '/api/bottle/trace') {
      const no = normalizeBottleNo(q.get('no'))
      const lookbackDays = Math.min(Math.max(Number(q.get('days') || 14), 1), 60)
      const data = await crmAdapter.traceBottle({ bottleNo: no, locationStore, lookbackDays })
      return sendJson(res, 200, { code: 0, data })
    }

    return sendJson(res, 404, { code: 404, msg: '未找到接口' })
  }

  function handleStatic(req, res, urlObj) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405)
      return res.end()
    }
    let rel
    try {
      rel = decodeURIComponent(urlObj.pathname)
    } catch (_) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      return res.end('Bad Request')
    }
    if (rel === '/') rel = '/index.html'
    const fullPath = path.resolve(PUBLIC_DIR, '.' + rel)
    if (!fullPath.startsWith(PUBLIC_DIR + path.sep) && fullPath !== PUBLIC_DIR) {
      res.writeHead(403)
      return res.end('Forbidden')
    }
    fs.stat(fullPath, (err, stat) => {
      if (err || !stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        return res.end('Not Found')
      }
      const ext = path.extname(fullPath).toLowerCase()
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      })
      if (req.method === 'HEAD') return res.end()
      fs.createReadStream(fullPath).pipe(res)
    })
  }

  const server = http.createServer(async (req, res) => {
    let urlObj
    try {
      urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    } catch (_) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      return res.end('Bad Request')
    }
    if (!urlObj.pathname.startsWith('/api/')) {
      try {
        return handleStatic(req, res, urlObj)
      } catch (_) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('Internal Server Error')
        }
        return
      }
    }
    if (activeRequests >= maxConcurrent) {
      return sendJson(res, 429, { code: 429, msg: '并发查询过多，请稍后重试' })
    }
    activeRequests += 1
    try {
      await handleApi(req, res, urlObj)
    } catch (err) {
      const code = err.statusCode || 500
      sendJson(res, code, { code, msg: err.message || '只读查询失败' })
    } finally {
      activeRequests -= 1
    }
  })

  return {
    server,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          const addr = server.address()
          resolve({ host: addr.address, port: addr.port })
        })
      }),
    close: () => new Promise((resolve) => server.close(() => resolve()))
  }
}

if (require.main === module) {
  const app = createAppServer()
  app
    .listen()
    .then(({ host, port }) => {
      console.log(`[fleet-track] 只读定位查询与独立地图原型已启动: http://${host}:${port}/`)
    })
    .catch((err) => {
      console.error('[fleet-track] 启动失败:', err.message)
      process.exit(1)
    })
}

module.exports = { createAppServer }
