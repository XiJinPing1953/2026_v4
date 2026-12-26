'use strict'

const path = require('path')
const {linkSales} = require('./fieldSales')
const { projectCargo, projectedTimeline } = require('./restoreCargo')
const crypto = require('crypto')
const {
  ALLOWED_PLATES,
  ALLOWED_PLATE_SET,
  FLEET_BY_PLATE,
  TRACK_THRESHOLDS,
  normalizePlate,
  normalizeBottleNo
} = require('./constants')
const { parseBjTimeToSec, secToBjIso, nowBjSec } = require('./clock')
const {
  normalizeBatch,
  classifyBackfillBatch,
  reconstructSnapshotAt,
  checkCrossVehicleDuplicates,
  matchBottleTrips
} = require('./cargoEngine')
const { clipTrackForBottleTrip } = require('./trackEngine')

const DEFAULT_SPACE_ID = 'env-00jxuffegf2n'

/**
 * 生产环境（ECS 等无 HBuilderX 机器）通过环境变量直连支付宝 uniCloud 只读客户端
 */
async function connectFromEnv({ spaceId = DEFAULT_SPACE_ID } = {}) {
  const accessKey = String(process.env.UNICLOUD_ACCESS_KEY || '').trim()
  const secretKey = String(process.env.UNICLOUD_SECRET_KEY || '').trim()
  const spaceAppId = String(process.env.UNICLOUD_SPACE_APP_ID || '').trim()
  const endpoint = String(process.env.UNICLOUD_ENDPOINT || `https://${spaceId}.api-hz.cloudbasefunction.cn`).trim()
  const username = String(process.env.CRM_USERNAME || '').trim()
  const password = String(process.env.CRM_PASSWORD || '').trim()

  if (!accessKey || !secretKey || !spaceAppId || !username || !password) {
    throw new Error('缺少 UNICLOUD_* 或 CRM_USERNAME/CRM_PASSWORD 环境变量')
  }

  const sha256Hex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex')
  const hmacHex = (s, k) => crypto.createHmac('sha256', k).update(String(s)).digest('hex')
  const reqId = () => `ft_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`

  async function invoke(functionName, body) {
    const timestamp = String(Date.now())
    const requestId = crypto.randomUUID()
    const headers = {
      'x-from-app-id': spaceAppId,
      'x-from-env-id': spaceId,
      'x-to-env-id': spaceId,
      'x-from-instance-id': timestamp,
      'x-from-function-name': functionName,
      'x-to-function-name': functionName,
      'x-client-timestamp': timestamp,
      'x-alipay-source': 'client',
      'x-request-id': requestId,
      'x-alipay-callid': requestId,
      'x-trace-id': requestId
    }
    const signed = [
      'x-client-timestamp',
      'x-from-app-id',
      'x-from-env-id',
      'x-from-function-name',
      'x-from-instance-id',
      'x-to-function-name',
      'x-to-env-id'
    ].sort()
    const bodyText = JSON.stringify(body || {})
    const canonical = `POST\n/functions/invokeFunction\n\n${signed.map((k) => `${k}:${headers[k] || ''}\n`).join('')}\n${signed.join(';')}\n${sha256Hex(bodyText)}\n`
    const signature = hmacHex(`HMAC-SHA256\n${timestamp}\n${sha256Hex(canonical)}\n`, secretKey)
    const res = await fetch(`${endpoint.replace(/\/+$/, '')}/functions/invokeFunction`, {
      method: 'POST',
      headers: {
        ...headers,
        Authorization: `HMAC-SHA256 Credential=${accessKey}, SignedHeaders=${signed.join(';')}, Signature=${signature}`,
        'content-type': 'application/json'
      },
      body: bodyText
    })
    const raw = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${raw.slice(0, 300)}`)
    return raw ? JSON.parse(raw) : {}
  }

  const login = await invoke('crm-auth', {
    action: 'login',
    data: { username, password },
    request_id: reqId()
  })
  if (!login || login.code !== 0) {
    throw new Error(`CRM 登录失败: ${JSON.stringify(login).slice(0, 200)}`)
  }
  const token = login.token || login.user?.token || login.data?.token || login.data?.user?.token || ''

  return {
    async call(name, action, data, { allowFail = false } = {}) {
      const res = await invoke(name, { action, token, data, request_id: reqId() })
      if (!res || res.code !== 0) {
        if (allowFail) return res
        throw new Error(`${name}.${action} 失败: ${JSON.stringify(res).slice(0, 300)}`)
      }
      return res
    }
  }
}

function createCrmAdapter(options = {}) {
  const spaceId = options.spaceId || process.env.UNICLOUD_SPACE_ID || DEFAULT_SPACE_ID
  const connectFn =
    options.connect ||
    (() => {
      if (process.env.UNICLOUD_ACCESS_KEY && process.env.UNICLOUD_SECRET_KEY && process.env.UNICLOUD_SPACE_APP_ID) {
        return connectFromEnv({ spaceId })
      }
      const clientPath = path.resolve(__dirname, '../../../scripts/lib/crmCloudClient.cjs')
      return require(clientPath).connect({ spaceId })
    })

  let clientPromise = null
  let clientGen = 0
  async function getClient({ forceReconnect = false, failedGen = null } = {}) {
    if (forceReconnect) {
      // 仅当尚未被其它并发请求推进到新代际时才重置，彻底避免并发 401 双重登录互踢 token
      if (failedGen == null || failedGen === clientGen) {
        clientGen += 1
        clientPromise = null
      }
    }
    if (!clientPromise) {
      const gen = clientGen
      clientPromise = Promise.resolve()
        .then(() => connectFn())
        .then((client) => ({ client, gen }))
        .catch((err) => {
          if (clientGen === gen) clientPromise = null
          throw err
        })
    }
    return clientPromise
  }

  // 自动识别 401 / 登录过期并单飞重连一次，避免长驻进程 1 小时后车存失效及并发重连互踢
  async function crmCall(name, action, data, opts = {}) {
    const { client: crm, gen } = await getClient()
    try {
      const res = await crm.call(name, action, data, opts)
      if (res && Number(res.code) === 401) {
        const { client: fresh } = await getClient({ forceReconnect: true, failedGen: gen })
        return await fresh.call(name, action, data, opts)
      }
      return res
    } catch (err) {
      if (/401|未登录|登录已过期/.test(String(err?.message || ''))) {
        const { client: fresh } = await getClient({ forceReconnect: true, failedGen: gen })
        return await fresh.call(name, action, data, opts)
      }
      throw err
    }
  }

  // 内存缓存 + 飞行中合并：降低对正式云函数的重复读量，并防止单车缓存并发写冲突
  let fleetMetaCache = { at: 0, data: null }
  let fleetMetaInFlight = null
  const vehicleCache = new Map() // plate -> { vehicleId, revision, bottles, historyMap: Map<rev, batch>, completeHistory, updatedAt }
  const plateLocks = new Map() // plate -> tail Promise，保证同车翻页/同步串行
  const saleCache = new Map() // saleId -> { id, date, customerName, createdAt, carNo, locationCapture }

  function withPlateLock(plate, fn) {
    const key = normalizePlate(plate)
    const prev = plateLocks.get(key) || Promise.resolve()
    const next = prev.then(fn, fn)
    const settled = next.then(() => {}, () => {})
    plateLocks.set(key, settled)
    return next.finally(() => {
      if (plateLocks.get(key) === settled) plateLocks.delete(key)
    })
  }

  async function getFleetMeta({ bypassCache = false } = {}) {
    if (!bypassCache && fleetMetaCache.data && Date.now() - fleetMetaCache.at < 30000) {
      return fleetMetaCache.data
    }
    if (!bypassCache && fleetMetaInFlight) {
      return fleetMetaInFlight
    }
    const run = (async () => {
      const [boardRes, listRes] = await Promise.all([
        crmCall('crm-user', 'fleetBoardV1', {}, { allowFail: true }),
        crmCall('crm-vehicle', 'listV1', { page: 1, pageSize: 50 })
      ])

      const dispatchByPlate = new Map()
      for (const row of boardRes?.data?.rows || []) {
        const plate = normalizePlate(row.plate)
        if (ALLOWED_PLATE_SET.has(plate)) dispatchByPlate.set(plate, row)
      }

      const vehicleByPlate = new Map()
      for (const row of listRes?.data || []) {
        const plate = normalizePlate(row.plate_no)
        if (ALLOWED_PLATE_SET.has(plate)) vehicleByPlate.set(plate, row)
      }

      const vehicles = ALLOWED_PLATES.map((plate) => {
        const disp = dispatchByPlate.get(plate)
        const veh = vehicleByPlate.get(plate)
        const wl = FLEET_BY_PLATE.get(plate)
        return {
          plate,
          vehicleId: disp?.vehicleId || veh?._id || '',
          color: wl.color,
          hualanTerminal: wl.hualanTerminal,
          jt808Id: wl.jt808Id,
          assignedNames: Array.isArray(disp?.assignedNames) ? disp.assignedNames : [],
          dispatchStatus: disp?.status || (veh?.is_active ? 'active' : 'unknown'),
          missingLoads: Array.isArray(disp?.missingLoads) ? disp.missingLoads : [],
          dispatchIssues: Array.isArray(disp?.issues) ? disp.issues : []
        }
      })

      const data = { fetchedAt: secToBjIso(nowBjSec()), vehicles }
      fleetMetaCache = { at: Date.now(), data }
      return data
    })()

    fleetMetaInFlight = run
    try {
      return await run
    } finally {
      if (fleetMetaInFlight === run) fleetMetaInFlight = null
    }
  }

  /**
   * 同步单车最新 cargoBoard 头信息；由于同一 revision 下历史批次不可变，增量复用已有缓存。
   */
  async function syncVehicleHead(plate, vehicleId, { forceRefresh = false, maxAgeMs = null } = {}) {
    const p = normalizePlate(plate)
    const effectiveMaxAge = maxAgeMs != null ? maxAgeMs : forceRefresh ? 0 : 12000
    return withPlateLock(p, async () => {
      const existing = vehicleCache.get(p)
      if (effectiveMaxAge > 0 && existing && Date.now() - existing.updatedAt < effectiveMaxAge) {
        return existing
      }
      const res = await crmCall('crm-vehicle', 'cargoBoard', { vehicleId, cargoProtocol: 2 })
      const data = res.data || {}
      const revision = Number(data.revision || 0)
      const bottles = Array.isArray(data.bottles) ? data.bottles : []
      const historyMap = existing ? new Map(existing.historyMap) : new Map()

      for (const raw of data.history || []) {
        const norm = normalizeBatch(raw)
        if (Number.isSafeInteger(norm.rev)) historyMap.set(norm.rev, norm)
      }

      const more = Boolean(data.more)
      const entry = {
        plate: p,
        vehicleId,
        revision,
        bottles,
        historyMap,
        completeHistory: !more || revision === 0,
        updatedAt: Date.now()
      }

      // 若缓存已有更早批次但中间因为新单插入出现版本号缝隙，精确补齐到缝隙下方已缓存版本即停止
      const revs = [...historyMap.keys()].sort((a, b) => b - a)
      if (revs.length && revs[0] === revision) {
        let gapTargetRev = null
        for (let i = 1; i < revs.length; i += 1) {
          if (revs[i - 1] !== revs[i] + 1) {
            gapTargetRev = revs[i]
            break
          }
        }
        if (gapTargetRev != null) {
          await loadOlderPagesUnlocked(entry, {
            maxPages: 10,
            stopWhen: (rows) => rows.length > 0 && rows[rows.length - 1].rev <= gapTargetRev
          })
        }
      }

      vehicleCache.set(p, entry)
      return entry
    })
  }

  function sortedContiguousHistoryDesc(entry) {
    const out = []
    for (let r = entry.revision; r >= 1; r -= 1) {
      const b = entry.historyMap.get(r)
      if (!b) break
      out.push(b)
    }
    return out
  }

  async function loadOlderPagesUnlocked(entry, { stopWhen, maxPages = 40 } = {}) {
    let pages = 0
    while (pages < maxPages) {
      const contiguous = sortedContiguousHistoryDesc(entry)
      const lowest = contiguous.length ? contiguous[contiguous.length - 1].rev : entry.revision + 1
      if (lowest <= 1) {
        entry.completeHistory = true
        break
      }
      if (typeof stopWhen === 'function' && stopWhen(contiguous, entry)) {
        break
      }
      const res = await crmCall('crm-vehicle', 'cargoBoard', {
        vehicleId: entry.vehicleId,
        before: lowest,
        cargoProtocol: 2
      })
      const data = res.data || {}
      pages += 1
      // 如果拉分页期间版本号更新，重新同步头部
      if (Number(data.revision || 0) !== entry.revision) {
        entry.revision = Number(data.revision || 0)
        entry.bottles = Array.isArray(data.bottles) ? data.bottles : entry.bottles
        const topRes = await crmCall('crm-vehicle', 'cargoBoard', { vehicleId: entry.vehicleId, cargoProtocol: 2 })
        for (const raw of topRes.data?.history || []) {
          const norm = normalizeBatch(raw)
          if (Number.isSafeInteger(norm.rev)) entry.historyMap.set(norm.rev, norm)
        }
      }
      const batchList = Array.isArray(data.history) ? data.history : []
      for (const raw of batchList) {
        const norm = normalizeBatch(raw)
        if (Number.isSafeInteger(norm.rev)) entry.historyMap.set(norm.rev, norm)
      }
      if (!data.more || !batchList.length) {
        entry.completeHistory = true
        break
      }
    }
    return sortedContiguousHistoryDesc(entry)
  }

  function loadOlderPages(entry, opts = {}) {
    return withPlateLock(entry.plate, () => loadOlderPagesUnlocked(entry, opts))
  }

  async function getSaleSummary(saleId, refresh = false) {
    const id = String(saleId || '').trim()
    if (!id) return null
    if (!refresh && Date.now() - saleCache.get(id)?.at < 300000) return saleCache.get(id).value
    const res = await crmCall('crm-sale', 'getV2', { id }, { allowFail: true })
    if (!res || res.code !== 0) return null
    const s = res.data?.record || res.data?.detail || res.data || null
    if (!s) return null
    const summary = {
      id: s._id || id,
      date: s.date || '',
      source: s.source || '',
      customerId: s.delivery_customer_id || s.customer_id || '',
      customerName: s.delivery_customer_name || s.customer_name || '',
      carNo: s.car_no || '',
      createdAt: s.created_at || null,
      createdAtIso: s.created_at ? secToBjIso(Math.floor(s.created_at / 1000)) : '',
      locationCapture: s.location_capture || null,
      outNos: (s.out_items || []).map((x) => normalizeBottleNo(x.bottle_no)).filter(Boolean),
      backNos: (s.back_items || []).map((x) => normalizeBottleNo(x.bottle_no)).filter(Boolean)
    }
    saleCache.set(id, {at:Date.now(),value:summary})
    return summary
  }

  async function enrichSaleMap(saleIds, maxCount = 30) {
    const unique = [...new Set(saleIds.filter(Boolean))].slice(0, maxCount)
    const map = new Map()
    for (let i = 0; i < unique.length; i += 6) {
      const slice = unique.slice(i, i + 6)
      const results = await Promise.all(slice.map((id) => getSaleSummary(id).catch(() => null)))
      for (let j = 0; j < slice.length; j += 1) {
        if (results[j]) map.set(slice[j], results[j])
      }
    }
    return map
  }

  /**
   * 获取五车当前实时车存与调度状态（只读）
   */
  async function getCurrentFleetCargo({ plates, bypassCache = false } = {}) {
    const meta = await getFleetMeta({ bypassCache })
    const targetPlates = plates?.length ? plates.map(normalizePlate) : ALLOWED_PLATES
    const selected = meta.vehicles.filter((v) => targetPlates.includes(v.plate))

    const rows = await Promise.all(
      selected.map(async (v) => {
        if (!v.vehicleId) {
          return {
            ...v,
            revision: 0,
            full: [],
            empty: [],
            warning: true,
            warnings: ['CRM 中未找到对应车辆档案']
          }
        }
        const entry = await syncVehicleHead(v.plate, v.vehicleId, { forceRefresh: bypassCache })
        const full = []
        const empty = []
        for (const b of entry.bottles) {
          const no = normalizeBottleNo(b.no ?? b.bottle_no)
          if (!no) continue
          if (b.kind === 'empty') empty.push(no)
          else full.push(no)
        }
        const sortNo = (a, b) => a.localeCompare(b, 'zh-CN', { numeric: true })
        full.sort(sortNo)
        empty.sort(sortNo)
        const latestBatch = sortedContiguousHistoryDesc(entry)[0] || null
        const warnings = []
        if (v.missingLoads.length) warnings.push(`调度存在 ${v.missingLoads.length} 笔漏扫补录提醒`)
        if (v.dispatchIssues.length) warnings.push(...v.dispatchIssues.map(String))
        return {
          ...v,
          revision: entry.revision,
          full,
          empty,
          totalCount: full.length + empty.length,
          latestBatch,
          warning: warnings.length > 0,
          warnings
        }
      })
    )

    return {
      fetchedAt: secToBjIso(nowBjSec()),
      vehicles: rows
    }
  }

  /**
   * 为指定时间段 [fromSec, toSec] 预取五车完整历史车存与流水索引，供同步回放零请求本地运行。
   */
  async function prefetchReplayCargo({ fromSec, toSec, plates, review, fieldScan = false } = {}) {
    const midnight = parseBjTimeToSec(secToBjIso(fromSec).slice(0,10) + 'T00:00:00')
    const meta = await getFleetMeta()
    const targetPlates = plates?.length ? plates.map(normalizePlate) : ALLOWED_PLATES
    const selected = meta.vehicles.filter((v) => targetPlates.includes(v.plate))
    const nowSec = nowBjSec()

    const results = await Promise.all(
      selected.map(async (v) => {
        if (!v.vehicleId) {
          return {
            plate: v.plate,
            color: v.color,
            assignedNames: v.assignedNames,
            reliable: false,
            states: [],
            events: [],
            warnings: [],
            issues: ['CRM 未找到该车辆档案']
          }
        }
        const entry = await syncVehicleHead(v.plate, v.vehicleId, { forceRefresh: Boolean(review) })
        const head = {
          plate: v.plate,
          revision: entry.revision,
          bottles: entry.bottles,
          missingLoads: v.missingLoads,
          warning: v.missingLoads.length > 0
        }

        // 先取日初车存，再按还原时刻向前播放至查询起点。
        const start = midnight
        let snapshot = null
        await loadOlderPages(entry, {
          maxPages: 45,
          stopWhen: (contiguous) => {
            const probe = reconstructSnapshotAt(head, contiguous, start, {
              completeHistory: entry.completeHistory,
              nowSec
            })
            if (probe.done) {
              snapshot = probe
              return true
            }
            return false
          }
        })

        const contiguous = sortedContiguousHistoryDesc(entry)
        if (!snapshot) {
          snapshot = reconstructSnapshotAt(head, contiguous, start, {
            completeHistory: entry.completeHistory,
            nowSec
          })
          if (!snapshot.done) {
            snapshot = reconstructSnapshotAt(head, contiguous, start, {
              completeHistory: true,
              nowSec
            })
            snapshot.issues.push('单次预取达到分页上限，更早历史未完全读完')
            snapshot.reliable = false
          }
        }

        const history = await projectCargo({ plate: v.plate, history: contiguous, getSale: id => getSaleSummary(id, Boolean(review)),
          profiles: options.profiles, review, locationStore: options.locationStore, fromSec, toSec })
        const timeline = projectedTimeline(snapshot, history, start, fromSec, toSec)
        return {
          ...timeline,
          vehicleId: v.vehicleId,
          headRevision: entry.revision,
          color: v.color,
          assignedNames: v.assignedNames,
          missingLoadsCount: v.missingLoads.length
        }
      })
    )

    // 收集时段内销售类批次的销售单 ID，补充客户名称供事件跳转菜单展示（卸车/装车不归属单个客户）
    const SALE_DIRS = new Set(['sale_out', 'sale_back', 'sale_reversal'])
    const saleIds = []
    for (const car of results) {
      for (const ev of car.events) {
        if (!SALE_DIRS.has(ev.direction)) continue
        if (ev.saleId) saleIds.push(ev.saleId)
        for (const b of ev.bottles) {
          if (b.saleId) saleIds.push(b.saleId)
        }
      }
    }
    const saleMap = await enrichSaleMap(saleIds, 150)
    if(fieldScan && saleIds.some(id=>!saleMap.has(id))) throw Error("销售详情未取全")
    for (const car of results) {
      for (const ev of car.events) {
        if (!SALE_DIRS.has(ev.direction)) continue
        const sId = ev.saleId || ev.bottles.find((b) => b.saleId)?.saleId || ''
        if (sId && saleMap.has(sId)) {
          const sale = saleMap.get(sId)
          ev.saleId = sId
          ev.customerName = sale.customerName
          ev.saleDate = sale.date || ''
          ev.saleSource = sale.source || ''
        }
      }
    }

    for (const car of results) {
      const pairs=linkSales(car,saleMap)
      if(fieldScan) car.fieldPairs=pairs
      for(const {back,out,sale} of pairs) {
        const status=options.profiles?.fieldStatus(car.plate,sale.date,back.rev)
        if(status) back.fieldNote=out.fieldNote=status.reason ? '位置待核 · '+status.reason : '位置已归档'
      }
    }
    const crossConflicts = checkCrossVehicleDuplicates(results, fromSec, toSec)
    return {
      fromSec,
      toSec,
      fromIso: secToBjIso(fromSec),
      toIso: secToBjIso(toSec),
      cargoAsOfBj: secToBjIso(nowBjSec()),
      cars: results,
      crossConflicts
    }
  }

  /**
   * 增量检查五车最新 CRM 车存与新增流水（供实时轮询调用，多标签页短 TTL 去重以控制云读开销）
   */
  async function fetchDeltaCargo({ plates, revMap = {}, force = false } = {}) {
    const meta = await getFleetMeta()
    const targetPlates = plates?.length ? plates.map(normalizePlate) : ALLOWED_PLATES
    const selected = meta.vehicles.filter((v) => targetPlates.includes(v.plate))
    const byPlate = {}
    const saleIds = []
    const maxAgeMs = force ? 0 : 8000

    await Promise.all(
      selected.map(async (v) => {
        if (!v.vehicleId) {
          byPlate[v.plate] = { plate: v.plate, revision: 0, changed: false, newBatches: [], full: [], empty: [] }
          return
        }
        const entry = await syncVehicleHead(v.plate, v.vehicleId, { maxAgeMs })
        const prevRev = Number(revMap[v.plate] ?? -1)
        const changed = prevRev >= 0 ? entry.revision !== prevRev : false
        let newBatches = []
        if (changed && entry.revision > prevRev) {
          // 若 15 秒内新增超过 10 单，补翻到 prevRev
          await loadOlderPages(entry, {
            maxPages: 5,
            stopWhen: (rows) => rows.length > 0 && rows[rows.length - 1].rev <= prevRev + 1
          })
          newBatches = sortedContiguousHistoryDesc(entry)
            .filter((b) => b.rev > prevRev)
            .sort((a, b) => a.rev - b.rev)
          for (const b of newBatches) {
            if (!['sale_out', 'sale_back', 'sale_reversal'].includes(b.direction)) continue
            if (b.saleId) saleIds.push(b.saleId)
            for (const item of b.bottles || []) {
              if (item.saleId) saleIds.push(item.saleId)
            }
          }
        }
        const full = []
        const empty = []
        for (const b of entry.bottles) {
          const no = normalizeBottleNo(b.no ?? b.bottle_no)
          if (!no) continue
          if (b.kind === 'empty') empty.push(no)
          else full.push(no)
        }
        const sortNo = (a, b) => a.localeCompare(b, 'zh-CN', { numeric: true })
        full.sort(sortNo)
        empty.sort(sortNo)
        byPlate[v.plate] = {
          plate: v.plate,
          revision: entry.revision,
          changed,
          needFullReload: prevRev >= 0 && entry.revision < prevRev,
          newBatches,
          full,
          empty,
          missingLoadsCount: v.missingLoads.length
        }
      })
    )

    if (saleIds.length) {
      const saleMap = await enrichSaleMap(saleIds, 20)
      for (const item of Object.values(byPlate)) {
        for (const b of item.newBatches) {
          if (!['sale_out', 'sale_back', 'sale_reversal'].includes(b.direction)) continue
          const sId = b.saleId || b.bottles.find((x) => x.saleId)?.saleId || ''
          if (sId && saleMap.has(sId)) {
            const sale = saleMap.get(sId)
            b.saleId = sId
            b.customerName = sale.customerName
            b.saleDate = sale.date || ''
            b.saleSource = sale.source || ''
          }
        }
      }
    }

    return {
      cargoAsOfBj: secToBjIso(nowBjSec()),
      byPlate
    }
  }

  /**
   * 瓶号反查：自动匹配历次装车、交付、回收、卸车与跨车随车区间，
   * 并按随车有效区间截取 808 定位（离车后绝不跟随车辆移动）。
   */
  async function traceBottle({ bottleNo, locationStore, lookbackDays = 14 } = {}) {
    const no = normalizeBottleNo(bottleNo)
    if (!no) {
      const err = new Error('请输入有效瓶号')
      err.statusCode = 400
      throw err
    }

    const nowSec = nowBjSec()
    const cutoffSec = nowSec - lookbackDays * 86400

    const [bottleRes, meta, locStatus] = await Promise.all([
      crmCall('crm-bottle', 'resolveBottleNoV1', { bottle_no: no }, { allowFail: true }),
      getFleetMeta(),
      locationStore ? locationStore.getStatus().catch(() => null) : Promise.resolve(null)
    ])

    const archive = bottleRes?.code === 0 && bottleRes?.data?.matched ? bottleRes.data.bottle : null

    // 拉取五车历史批次（覆盖至 cutoffSec 或至少 20 页，确保近期随车记录完整）
    const boards = await Promise.all(
      meta.vehicles.map(async (v) => {
        if (!v.vehicleId) {
          return { plate: v.plate, bottles: [], history: [], completeHistory: true }
        }
        const entry = await syncVehicleHead(v.plate, v.vehicleId, { forceRefresh: false })
        const contiguous = await loadOlderPages(entry, {
          maxPages: 30,
          stopWhen: (rows) => {
            if (!rows.length) return false
            const oldest = rows[rows.length - 1]
            // 若该瓶目前或最后一条匹配已闭合且已越过 cutoffSec 即可停
            if (oldest.atSec != null && oldest.atSec < cutoffSec) {
              // 确保如果此时处于未闭合的出车记录，再往前多找直到遇到对应的上车记录
              const hasHit = rows.some((r) => r.bottles.some((b) => b.no === no))
              if (!hasHit) return true
              const probe = matchBottleTrips(
                [{ plate: v.plate, bottles: entry.bottles, history: rows, completeHistory: false }],
                no,
                { nowSec }
              )
              const hasIncomplete = probe.trips.some((t) => t.incomplete)
              if (!hasIncomplete) return true
            }
            return false
          }
        })
        return {
          plate: v.plate,
          bottles: entry.bottles,
          history: await projectCargo({ plate: v.plate, history: contiguous, getSale: getSaleSummary,
            profiles: options.profiles, locationStore, fromSec: cutoffSec, toSec: nowSec, bottleNo: no }),
          completeHistory: entry.completeHistory
        }
      })
    )

    const matched = matchBottleTrips(boards, no, { nowSec })

    // 关联销售单详情（客户名、交付时间、PDA 定位）
    // 注：cargoBoard 的 sale_out 批次中瓶项常无 saleId，但同秒同车的 sale_back 批次携带同一销售单 ID，
    // 候选查单后通过 sale.outNos.includes(no) 严格核验归属后再绑定。
    const candidateSaleIdsByTrip = new Map()
    const boardByPlate = new Map(boards.map((b) => [b.plate, b]))
    const saleIds = []
    for (const trip of matched.trips) {
      if (trip.exitSaleId) saleIds.push(trip.exitSaleId)
      if (trip.entrySaleId) saleIds.push(trip.entrySaleId)
      if (trip.exitDirection === 'sale_out' && !trip.exitSaleId && trip.endSec != null) {
        const board = boardByPlate.get(trip.plate)
        const siblingIds = []
        for (const ev of board?.history || []) {
          if (ev.direction === 'sale_back' && ev.atSec === trip.endSec) {
            const sId = ev.saleId || ev.bottles?.find((b) => b.saleId)?.saleId || ''
            if (sId) {
              siblingIds.push(sId)
              saleIds.push(sId)
            }
          }
        }
        if (siblingIds.length) candidateSaleIdsByTrip.set(trip, siblingIds)
      }
    }
    const saleMap = await enrichSaleMap(saleIds, 30)
    for (const [trip, siblingIds] of candidateSaleIdsByTrip.entries()) {
      for (const sId of siblingIds) {
        const s = saleMap.get(sId)
        if (s && s.outNos.includes(no)) {
          trip.exitSaleId = sId
          break
        }
      }
    }

    const earliestGpsSec = locStatus?.jt808?.earliestTime ? parseBjTimeToSec(locStatus.jt808.earliestTime) : null
    const latestGpsSec = locStatus?.jt808?.latestTime ? parseBjTimeToSec(locStatus.jt808.latestTime) : null

    // 为每段随车区间匹配 808 有效轨迹（仅随车区间 [startSec, endSec)）
    const enrichedTrips = await Promise.all(
      matched.trips.map(async (trip) => {
        const entrySale = trip.entrySaleId ? saleMap.get(trip.entrySaleId) || null : null
        const exitSale = trip.exitSaleId ? saleMap.get(trip.exitSaleId) || null : null
        const entryBackfill = classifyBackfillBatch({
          operator: trip.entryOperator,
          atIso: trip.startIso,
          saleDate: entrySale?.date || ''
        })
        const exitBackfill = trip.endIso
          ? classifyBackfillBatch({
              operator: trip.exitOperator,
              atIso: trip.endIso,
              saleDate: exitSale?.date || ''
            })
          : { isBackfill: false, reason: '' }
        const isBackfillTrip = trip.projection ? !trip.projection.estimated
          : Boolean(entryBackfill.isBackfill && (exitBackfill.isBackfill || trip.instantaneous))

        let track = {
          available: false,
          reason: '无有效定位数据',
          points: [],
          priorAnchor: null,
          segments: [],
          lastInTripPoint: null
        }

        if (isBackfillTrip) {
          track.reason = trip.projection ? trip.projection.date + ' 业务 · 时间及地点待核，仅保留账面记录' : `该区间为历史/电脑补录账务（${entryBackfill.reason || exitBackfill.reason}），不关联当日 808 车辆轨迹`
        } else if (trip.incomplete || trip.startSec == null) {
          track.reason = '缺少上车时间，无法截取随车轨迹'
        } else if (trip.instantaneous) {
          track.reason = '同秒进出，无随车行驶区间'
        } else if (!locationStore) {
          track.reason = '未配置定位数据源'
        } else if (earliestGpsSec != null && trip.effectiveEndSec < earliestGpsSec) {
          track.reason = `该随车段结束于 ${trip.effectiveEndIso.replace('T', ' ')}，早于自建 808 定位库起始时间(${locStatus.jt808.earliestTime.replace('T', ' ')})`
        } else {
          // 仅查询随车段并附带前后最多 2 小时（同一日内）车辆底轨，严格钳制总跨度 <= 48h，避免压车超过 46h 触发上限报错
          const maxSpan = TRACK_THRESHOLDS.MAX_QUERY_SPAN_SEC
          const queryEndSec = Math.min(trip.effectiveEndSec, trip.startSec + maxSpan)
          const truncatedSpan = queryEndSec < trip.effectiveEndSec
          const coreSpan = Math.max(0, queryEndSec - trip.startSec)
          const extraBudget = Math.max(0, maxSpan - coreSpan)
          const beforePad = Math.min(2 * 3600, Math.floor(extraBudget / 2))
          const afterPad = Math.min(2 * 3600, extraBudget - beforePad)
          const dayFloor = parseBjTimeToSec(`${trip.startIso.slice(0, 10)}T00:00:00`) || trip.startSec
          const contextStartSec = Math.max(trip.startSec - beforePad, dayFloor)
          const contextEndSec = Math.min(
            Math.min(queryEndSec + afterPad, nowSec),
            contextStartSec + maxSpan
          )
          try {
            const hist = await locationStore.getHistory({
              plate: trip.plate,
              from: secToBjIso(contextStartSec),
              to: secToBjIso(Math.max(contextEndSec, contextStartSec + 1)),
              includePrior: true,
              limit: 8000
            })
            const combined = hist.prior ? [hist.prior, ...hist.points] : hist.points
            const clipped = clipTrackForBottleTrip(combined, trip.startSec, trip.endSec, trip.open)
            track = {
              available: clipped.points.length > 0 || Boolean(clipped.priorAnchor),
              reason:
                clipped.points.length > 0
                  ? truncatedSpan
                    ? '随车时长超过 48 小时，已截取前 48 小时有效轨迹'
                    : ''
                  : clipped.priorAnchor
                    ? '随车期间无新上报点，仅参考上车前 30 分钟内车辆最后定位'
                    : '该时段定位库暂无该车上报点',
              points: clipped.points,
              contextPoints: hist.points,
              priorAnchor: clipped.priorAnchor,
              segments: clipped.segments,
              lastInTripPoint: clipped.lastInTripPoint
            }
          } catch (err) {
            track.reason = `定位查询异常：${err.message}`
          }
        }

        return {
          ...trip,
          isBackfill: isBackfillTrip,
          estimated: Boolean(trip.projection?.estimated),
          backfillReason: entryBackfill.reason || exitBackfill.reason || '',
          entryCustomerName: entrySale?.customerName || '',
          exitCustomerName: exitSale?.customerName || '',
          exitSale,
          entrySale,
          track
        }
      })
    )

    // 标记已被销售撤销冲正 (sale_reversal) 抵消的 sale_out 区间，避免误报已交付客户
    const reversedBatchIds = new Set(
      enrichedTrips
        .filter((t) => t.entryDirection === 'sale_reversal' && t.entryReversalOfDirection === 'sale_out' && t.entryReversedBatchId)
        .map((t) => t.entryReversedBatchId)
    )
    const tripsByPlate = new Map()
    for (const t of enrichedTrips) {
      if (!tripsByPlate.has(t.plate)) tripsByPlate.set(t.plate, [])
      tripsByPlate.get(t.plate).push(t) // 已按最新在前排序
    }
    for (const list of tripsByPlate.values()) {
      for (let i = 0; i < list.length; i += 1) {
        const cur = list[i]
        if (cur.exitDirection !== 'sale_out') continue
        const byId = cur.exitBatchId && reversedBatchIds.has(cur.exitBatchId)
        const newer = i > 0 ? list[i - 1] : null
        const byAdjacentReversal =
          Boolean(
            newer &&
              newer.entryDirection === 'sale_reversal' &&
              newer.entryReversalOfDirection === 'sale_out' &&
              !newer.entryReversedBatchId &&
              cur.exitRev != null &&
              newer.entryRev != null &&
              newer.entryRev > cur.exitRev
          )
        if (byId || byAdjacentReversal) {
          cur.reversed = true
          cur.exitOp = `${cur.exitOp}（已冲正）`
        }
      }
    }

    // 提炼客户处最后有效交付记录与位置依据（离车后绝不继续跟随车辆移动；已冲正的出瓶不算有效交付）
    const lastSaleOut = enrichedTrips.find((t) => t.exitDirection === 'sale_out' && !t.reversed) || null
    let lastDelivery = null
    if (lastSaleOut || archive?.status === 'at_customer') {
      const pdaLoc = lastSaleOut?.exitSale?.locationCapture
      const hasPdaCoord =
        pdaLoc && Number.isFinite(Number(pdaLoc.longitude)) && Number.isFinite(Number(pdaLoc.latitude))
      const truckPoint = lastSaleOut?.track?.lastInTripPoint || null

      let locationBasis
      if (truckPoint) {
        const speedPart = Number.isFinite(truckPoint.speedKmh) ? ` · ${truckPoint.speedKmh.toFixed(1)} km/h` : ''
        locationBasis = {
          type: lastSaleOut.estimated ? 'estimated_stop' : 'truck_808_before_sale',
          label: `${Number(truckPoint.lon).toFixed(6)}, ${Number(truckPoint.lat).toFixed(6)}（${String(truckPoint.localTime || '').replace('T', ' ')}${speedPart}）`,
          lon: truckPoint.lon,
          lat: truckPoint.lat,
          coordFlag: truckPoint.coordFlag,
          speedKmh: truckPoint.speedKmh ?? null,
          atIso: truckPoint.localTime,
          plate: lastSaleOut.plate
        }
      } else if (hasPdaCoord) {
        locationBasis = {
          type: 'sale_pda_gps',
          label: `${Number(pdaLoc.longitude).toFixed(6)}, ${Number(pdaLoc.latitude).toFixed(6)}（${lastSaleOut.endIso.replace('T', ' ')}）`,
          lon: Number(pdaLoc.longitude),
          lat: Number(pdaLoc.latitude),
          coordFlag: pdaLoc.coordinate_type === 'gcj02' ? 1 : 0,
          atIso: lastSaleOut.endIso
        }
      } else {
        locationBasis = {
          type: 'crm_record_only',
          label:
            earliestGpsSec != null && lastSaleOut?.endSec && lastSaleOut.endSec < earliestGpsSec
              ? `无 GPS 定位（早于定位库起始时间 ${locStatus.jt808.earliestTime.replace('T', ' ')}）`
              : '无 GPS 定位数据',
          lon: null,
          lat: null
        }
      }

      lastDelivery = {
        customerName:
          lastSaleOut?.exitCustomerName || archive?.current_customer_name || '未知客户',
        customerId: lastSaleOut?.exitSale?.customerId || archive?.current_customer_id || '',
        plate: lastSaleOut?.plate || '',
        estimated: Boolean(lastSaleOut?.estimated),
        pendingDate: lastSaleOut?.isBackfill ? lastSaleOut.projection?.date || lastSaleOut.endIso?.slice(0,10) : '',
        deliveredAtIso: lastSaleOut?.isBackfill ? '' : lastSaleOut?.endIso || '',
        saleId: lastSaleOut?.exitSaleId || '',
        currentlyAtCustomer: archive?.status === 'at_customer',
        locationBasis
      }
    }

    return {
      bottleNo: no,
      queriedAt: secToBjIso(nowSec),
      gpsCoverage: {
        earliestTime: locStatus?.jt808?.earliestTime || null,
        latestTime: locStatus?.jt808?.latestTime || null
      },
      archive: archive
        ? {
            id: archive._id,
            bottleNo: archive.bottle_no,
            status: archive.status,
            currentCustomerId: archive.current_customer_id || '',
            currentCustomerName: archive.current_customer_name || '',
            tareWeight: archive.tare_weight ?? null,
            isActive: archive.is_active !== false
          }
        : null,
      lastDelivery,
      trips: enrichedTrips,
      overlaps: matched.overlaps,
      warnings: matched.warnings,
      issues: matched.issues
    }
  }

  return {
    getFleetMeta,
    getCurrentFleetCargo,
    prefetchReplayCargo,
    fetchDeltaCargo,
    traceBottle
  }
}

module.exports = {
  createCrmAdapter
}
