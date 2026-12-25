'use strict'
const { createTxDeadlineMs, assertTxWithinBudget } = require('./bottleCycleReplayLocal')
const { fillingPrintTime } = require('./fillingPrintTime')

// Permanent creation receipt, deliberately not a side-effect retry queue.
const crypto = require('crypto')
const { newToken, tokenHash } = require('./mobileSaleEffectsLocal')
const { updateSaleRefs } = require('./saleBottleIndexLocal')
const { guardSaleSource } = require('./saleSourceWrite')
const { applyPickupSale } = require('./pilotBillingReturns')
const { applySaleCycleInTx } = require('./saleBottleCycle')
const { createGuard } = require('./mobileSaleMasters')
const OPERATIONS = 'crm_mobile_sale_operations', SALES = 'crm_sale_records'
const SOURCE = 'mobile-sale-v1'
const BJT_OFFSET_MS = 8 * 3600000
const MIDNIGHT_GRACE_MS = 30 * 60 * 1000
const bjtDay = stamp => new Date(stamp + BJT_OFFSET_MS).toISOString().slice(0, 10)
const bjtClockMs = stamp => ((stamp + BJT_OFFSET_MS) % 86400000 + 86400000) % 86400000
const text = value => String(value == null ? '' : value).trim()
const first = res => Array.isArray(res?.data) ? res.data[0] || null : res?.data || null
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value
const digest = value => crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex')
function fail(message, code = 400, errorCode = 'MOBILE_SALE_INVALID') {
  throw Object.assign(new Error(message), { code, error_code: errorCode })
}
function operationId(value) {
  const id = text(value)
  if (!/^[a-zA-Z0-9_-]{8,100}$/.test(id)) fail('缺少有效的手机销售操作号')
  return id
}
const keyFor = (user, id) => digest(['mobile-sale-v1', text(user._id), id]).slice(0, 24)
function number(value, label, { zero = false, signed = false, tenths = false } = {}) {
  if (value === '' || value == null || typeof value === 'boolean') fail(`${label}无效`)
  const n = Number(value)
  if (!Number.isFinite(n) || (!signed && (zero ? n < 0 : n <= 0)) || (tenths && Math.abs(n * 10 - Math.round(n * 10)) > 1e-7)) fail(`${label}无效`)
  return tenths ? Math.round(n * 10) / 10 : n
}
function scanLocation(raw) {
  if (!raw) return null
  const status = raw.status === 'ok' ? 'ok' : 'failed'
  const result = { status, coordinate_type: text(raw.coordinate_type ?? raw.coordinateType) || 'wgs84',
    captured_at: number(raw.captured_at ?? raw.capturedAt, '扫码定位时间'), source: text(raw.source) || 'mobile_bottle_scan' }
  if (status === 'ok') {
    const latitude = Number(raw.latitude), longitude = Number(raw.longitude)
    if (raw.latitude == null || raw.longitude == null || !Number.isFinite(latitude) || Math.abs(latitude) > 90 || !Number.isFinite(longitude) || Math.abs(longitude) > 180) fail('扫码定位坐标无效')
    Object.assign(result, { latitude, longitude, accuracy: raw.accuracy == null ? null : number(raw.accuracy, '定位精度', { zero: true }) })
  } else Object.assign(result, { error_code: text(raw.error_code ?? raw.errorCode) || 'get_location_failed', error_message: text(raw.error_message ?? raw.errorMessage) || '定位失败' })
  return result
}
function rows(raw, direction) {
  if (!Array.isArray(raw) || raw.length > 200) fail(`${direction}明细无效或超过200行`)
  const seen = new Set()
  return raw.map(row => {
    const bottleNo = text(row.bottle_no ?? row.bottleNo).toUpperCase().replace(/\s+/g, '')
    const bottleId = text(row.bottle_id ?? row.bottleId)
    if (!bottleNo || !bottleId) fail(`${direction}须先匹配钢瓶档案`)
    if (seen.has(bottleNo)) fail(`${direction}瓶号 ${bottleNo} 重复`)
    seen.add(bottleNo)
    const gross = number(row.gross, '毛重', { tenths: true }), tare = number(row.tare, '皮重', { zero: true, tenths: true })
    const net = number(row.net, '净重', { signed: direction === '回瓶', tenths: true })
    if (Math.round(gross * 10) - Math.round(tare * 10) !== Math.round(net * 10)) fail(`${direction}瓶号 ${bottleNo} 毛重减皮重必须等于净重`)
    const result = { bottle_no: bottleNo, bottle_id: bottleId, gross, tare, net }
    if (text(row.weight_source ?? row.weightSource) === 'filling_reweigh') {
      if (direction !== '出瓶' || !/^[a-f0-9]{48}$/.test(row.filling_label_token || '')) fail('充装标签来源无效，请重新扫码')
      result.filling_label_token = row.filling_label_token
    }
    const location = scanLocation(row.scan_location ?? row.scanLocation)
    if (location) result.scan_location = location
    for (const [field, alias] of [['weight_source', 'weightSource'], ['scale_session_id', 'scaleSessionId'], ['scale_device_id', 'scaleDeviceId']]) {
      const value = text(row[field] ?? row[alias])
      if (value.length > 200) fail('称重采集标识过长')
      if (value) result[field] = value
    }
    for (const [field, alias] of [['weight_sampled_at', 'weightSampledAt'], ['scale_stable_seq', 'scaleStableSeq']]) {
      const value = row[field] ?? row[alias]
      // Old native label drafts carry a BLE sequence placeholder of zero.
      // Labels use their verified filling proof, never a fabricated BLE sample.
      if (field === 'scale_stable_seq' && ['filling_reweigh','deferred_back_scan'].includes(result.weight_source) && Number(value) === 0) continue
      if (value != null) result[field] = number(value, '称重采集时间或序号')
    }
    return result
  })
}
function normalizePayload(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('销售内容无效')
  const base = raw.base || {}
  const flow = base.priceUnit === 'm3' && base.settlementMode === 'customer_flow'
  const bottleUnit = base.priceUnit === 'bottle'
  if (base.bizMode !== 'bottle' || base.paymentMethod !== 'on_account' ||
      !(flow ? ['unpaid','paid'].includes(base.paymentStatus) : ['kg', 'bottle'].includes(base.priceUnit) && base.settlementMode === 'sale' && base.paymentStatus === 'unpaid')) fail('手机销售仅支持瓶装 kg/瓶 挂账或流量结算')
  for (const key of ['mobileBackWeightDeferred','mobileHidePriceOnReceipt']) {
    if (base[key] !== undefined && typeof base[key] !== 'boolean') fail('手机销售选项无效')
  }
  if (bottleUnit && base.mobileBackWeightDeferred !== true) fail('按瓶出售回瓶须启用回站补称模式')
  if (Number(base.amountReceived) !== 0 || Number(base.roundingAmount || 0) !== 0 || base.applyOffsetCredit || base.offsetEnabled || (raw.agentSaleRows || []).length) fail('手机销售不支持收款、抹零或抵扣设置')
  const date = text(base.date)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) fail('销售日期无效')
  if (!text(base.customerId)) fail('客户必选')
  const outRows = rows(raw.outRows, '出瓶'), backRows = rows(raw.backRows || [], '回瓶')
  if (!outRows.length && !backRows.length) fail('至少需要一行已称重出瓶或回瓶')
  if (!Array.isArray(raw.depositRows || []) || (raw.depositRows || []).length > 1000) fail('存瓶明细无效')
  const depositRows = (raw.depositRows || []).map(row => ({ bottle_no: text(row.bottle_no ?? row.bottleNo).toUpperCase().replace(/\s+/g, ''), bottle_id: text(row.bottle_id ?? row.bottleId) || null }))
  if (depositRows.some(row => !row.bottle_no) || new Set(depositRows.map(row => row.bottle_no)).size !== depositRows.length) fail('存瓶明细瓶号为空或重复')
  return { base: { date, customerId: text(base.customerId), customerName: text(base.customerName), delivery1: text(base.delivery1),
    ...(base.settlementCustomerId != null ? { settlementCustomerId: text(base.settlementCustomerId) } : {}),
    ...(base.vehicleTicket ? { vehicleTicket: operationId(base.vehicleTicket) } : {}),
    delivery2: text(base.delivery2), vehicleId: text(base.vehicleId), carNo: text(base.carNo), remark: text(base.remark),
    bizMode: 'bottle', priceUnit: base.priceUnit, settlementMode: base.settlementMode, unitPrice: number(base.unitPrice, '单价', { zero: flow }),
    ...(base.mobileBackWeightDeferred ? { mobileBackWeightDeferred: true } : {}),
    ...(base.mobileHidePriceOnReceipt ? { mobileHidePriceOnReceipt: true } : {}),
    paymentStatus: flow ? 'paid' : 'unpaid', paymentMethod: 'on_account', amountReceived: 0, roundingAmount: 0, applyOffsetCredit: false, offsetEnabled: false,
    paymentNote: '', ticketImage: '', ticketImages: [] }, outRows, backRows, depositRows, agentSaleRows: [],
    ignore_bottle_flow_warning: raw.ignore_bottle_flow_warning === true, source: SOURCE }
}
function warningsFrom(result) {
  return [...new Set([...(Array.isArray(result?.data?.warnings) ? result.data.warnings : []),
    ...text(result?.data?.warning).split('；')].map(text).filter(Boolean))]
}
// Alipay non-timer invocations stop after 180 s. Allow another full invocation
// for an already-started downstream call, plus one minute of margin.
const ACTIVE_CREATE_MS = 7 * 60 * 1000
function processingGuard(doc, now = Date.now()) {
  if (!doc?.mobile_create_operation_key || doc.mobile_create_state !== 'processing') return null
  const started = Number(doc.created_at)
  const remaining = Number.isFinite(started) && started > 0 ? Math.max(0, ACTIVE_CREATE_MS - (now - started)) : 0
  if (!remaining) return null
  return { code: 409, error_code: 'MOBILE_SALE_PROCESSING',
    msg: '手机销售正在保存关联内容，请稍后重试；可在销售单详情查看处理状态',
    data: { sale_id: doc._id, source_saved: true, processing_state: 'processing', retry_after_seconds: Math.ceil(remaining / 1000) } }
}
function createService({ db, createSale, verifyFillingLabel, resolveCustomerRefs, resolvePricing, isAdmin, now = () => Date.now() }) {
  const masters = createGuard({ db, resolveCustomerRefs, resolvePricing, isAdmin, checkTicketReceipt })
  function assertMobileBusinessDate(user, payload) {
    if (typeof isAdmin === 'function' && isAdmin(user)) return
    const currentMs = Number(now())
    if (!Number.isFinite(currentMs) || currentMs <= 0) return
    const today = bjtDay(currentMs)
    const saleDate = payload.base.date
    if (saleDate > today) {
      fail(`销售日期（${saleDate}）不能晚于今天（${today}），请核对手机日期`, 400, 'MOBILE_SALE_INVALID_DATE')
    }
    if (saleDate < today) {
      const yesterday = bjtDay(currentMs - 86400000)
      const sampledOnSaleDate = [...payload.outRows, ...payload.backRows].some(row => {
        const stamps = [row.weight_sampled_at, row.scan_location?.captured_at].filter(v => Number.isFinite(Number(v)) && Number(v) > 0)
        return stamps.some(v => bjtDay(Number(v)) === saleDate)
      })
      if (saleDate === yesterday && bjtClockMs(currentMs) <= MIDNIGHT_GRACE_MS && sampledOnSaleDate) return
      fail(`销售日期（${saleDate}）早于今天（${today}），请改为今天后再保存；确需补录历史日期请在网页端录入`, 400, 'MOBILE_SALE_STALE_DATE')
    }
  }
  // A released draft may still be open on an older PDA. Receipts survive source
  // deletion. Legacy saves with a rotated operation ID used a different sale ID,
  // but their digest includes the original vehicle ticket and both weighed rows.
  async function checkTicketReceipt(database, user, payload) {
    const operations = database.collection(OPERATIONS)
    const owner = text(user._id)
    const stableId = keyFor(user, payload.base.vehicleTicket)
    const fingerprint = digest(payload)
    const prior = first(await operations.where({ created_by: owner, sale_id: stableId }).limit(1).get())
      || first(await operations.where({ created_by: owner, payload_digest: fingerprint }).limit(1).get())
    if (prior?.sale_id) {
      if (prior.payload_digest !== fingerprint) fail('这份草稿已有销售记录，请在本车记录中查看', 409, 'MOBILE_SALE_TICKET_SAVED')
      throw Object.assign(new Error('Existing vehicle draft'), { mobileResult: await existingResult(prior, user) })
    }
  }
  const one = async (table, id) => first(await db.collection(table).where({ _id: id }).limit(1).get())
  async function writeState(operation, state, warnings, extra = {}) {
    let tx
    const patch = { ...extra, processing_state: state, warnings: [...new Set(warnings)], updated_at: Date.now() }
    try {
      const deadline = createTxDeadlineMs()
      tx = await db.startTransaction()
      const opUpdate = await tx.collection(OPERATIONS).where({ _id: operation._id, created_by: operation.created_by,
        payload_digest: operation.payload_digest, processing_state: 'processing',
        ...(operation.anomaly_refresh_job_id ? { anomaly_refresh_job_id: operation.anomaly_refresh_job_id } : {})
      }).update(patch)
      const source = first(await tx.collection(SALES).where({ _id: operation.sale_id, created_by: operation.created_by,
        mobile_create_operation_key: operation._id, mobile_create_state: 'processing' }).limit(1).get())
      if (!source) throw new Error('手机销售源单处理状态已变化，请核查原操作')
      if (Number(opUpdate.updated) !== 1) throw new Error('手机销售处理状态已变化，请核查原操作')
      // Queued work keeps the already-verified source in processing. Avoid relying on
      // whether the database counts an unchanged UPDATE as matched or modified.
      if (state !== 'processing') {
        const saleUpdate = await tx.collection(SALES).where({ _id: operation.sale_id, created_by: operation.created_by,
          mobile_create_operation_key: operation._id, mobile_create_state: 'processing' }).update({ mobile_create_state: state, updated_at: patch.updated_at })
        if (Number(saleUpdate.updated) !== 1) throw new Error('手机销售处理状态已变化，请核查原操作')
      }
      assertTxWithinBudget(deadline, '移动回执')
      await tx.commit()
      return { ...operation, ...patch }
    } catch (error) {
      if (tx) { try { await tx.rollback() } catch (_) { /* committed or uncertain: only re-read status */ } }
      throw error
    }
  }
  async function reconcileRefresh(operation, source) {
    // The job reference is recorded only after the winning create finished all synchronous work.
    // This query may settle that receipt, but never invokes or replays any business step.
    try {
      const job = await one('crm_anomaly_refresh_jobs', operation.anomaly_refresh_job_id)
      const expectedNos = Array.isArray(source.legacy_anomaly_bottle_nos)
        ? [...new Set(source.legacy_anomaly_bottle_nos.map(no => text(no).toUpperCase().replace(/\s+/g, '')).filter(Boolean))].sort()
        : [...new Set([...(source.out_items || []), ...(source.back_items || []), ...(source.deposit_rows || [])]
          .map(row => text(row.bottle_no).toUpperCase().replace(/\s+/g, '')).filter(Boolean))].sort()
      const targets = Array.isArray(job?.targets) ? job.targets.map(row => ({ kind: row.kind, no: row.no })) : []
      const actualNos = targets.map(row => row.no).sort()
      const validScope = job && job.created_by === operation.created_by && job.request_id === `mobile-sale-${operation._id}`
        && targets.every(row => row.kind === 'bottle' && typeof row.no === 'string')
        && JSON.stringify(actualNos) === JSON.stringify(expectedNos)
        && job.targets_hash === crypto.createHash('sha256').update(JSON.stringify(targets)).digest('hex')
      let warning = !job ? '关联异常刷新任务已不存在，请管理员核查'
        : !validScope ? '关联异常刷新任务与本销售单不一致，请管理员核查'
          : job.status === 'failed' ? `异常刷新失败，请管理员核查${text(job.last_error) ? `：${text(job.last_error)}` : ''}`
            : !['pending', 'processing', 'complete'].includes(job.status) ? '异常刷新任务状态无效，请管理员核查'
              : job.status === 'complete' && job.target_index !== targets.length ? '异常刷新完成凭据不完整，请管理员核查' : ''
      if (!warning && job.status !== 'complete') return operation
      return await writeState(operation, warning ? 'pending_review' : 'completed',
        [...(operation.warnings || []), ...(warning ? [warning] : [])],
        validScope && ['pending', 'processing', 'complete', 'failed'].includes(job.status) ? { anomaly_refresh_state: job.status } : {})
    } catch (_) {
      // A concurrent query may already have settled both rows. No write retry is needed.
      const current = await one(OPERATIONS, operation._id)
      if (current?.payload_digest === operation.payload_digest && current.created_by === operation.created_by
        && current.anomaly_refresh_job_id === operation.anomaly_refresh_job_id && current.processing_state !== 'processing') return current
      return { ...operation, warnings: [...(operation.warnings || []), '异常刷新结果暂未核实，请稍后查询原操作'] }
    }
  }
  const closedResult = operation => ({ code: 409, error_code: 'MOBILE_SALE_CLOSED_UNSAVED',
    msg: '原请求已确认未保存', data: { operation_id: operation.operation_id, source_saved: false } })

  // Reserve the same unique key used in the source transaction. Exactly one of
  // closing the missing attempt and committing the sale can win, even if a
  // create is delayed or its response was lost.
  async function closeMissing(user, data) {
    const id = operationId(data.operation_id), key = keyFor(user, id)
    const found = await one(OPERATIONS, key)
    if (found) return existingResult(found, user)
    const now = Date.now()
    const row = { _id: key, created_by: text(user._id), operation_id: id, sale_id: '', payload_digest: '',
      processing_state: 'closed_unsaved', warnings: [], created_at: now, updated_at: now }
    try { await db.collection(OPERATIONS).add(row); return closedResult(row) }
    catch (_) {
      const winner = await one(OPERATIONS, key)
      return winner ? existingResult(winner, user) : unknown(id)
    }
  }

  async function existingResult(operation, user, fingerprint, idempotent = true) {
    if (operation.created_by !== text(user._id)) fail('无权查询该手机销售操作', 403, 'MOBILE_SALE_FORBIDDEN')
    if (operation.processing_state === 'closed_unsaved') return closedResult(operation)
    if (fingerprint && fingerprint !== operation.payload_digest) fail('该操作号已用于不同内容，请查询原结果', 409, 'MOBILE_SALE_OPERATION_CONFLICT')
    const source = await one(SALES, operation.sale_id)
    if (operation.processing_state === 'processing' && operation.anomaly_refresh_job_id
      && source?.mobile_create_operation_key === operation._id && source.created_by === operation.created_by
      && source.mobile_create_state === 'processing') operation = await reconcileRefresh(operation, source)
    let state = operation.processing_state
    const warnings = [...(operation.warnings || [])]
    if (!source) { state = 'pending_review'; warnings.push('原销售单已不存在，操作凭据保留，禁止重新创建') }
    else if (source.mobile_create_operation_key !== operation._id || source.created_by !== operation.created_by) {
      state = 'pending_review'; warnings.push('原销售单与创建凭据不一致，请管理员核查')
    }
    if (state === 'processing') warnings.push('销售单已保存，关联处理尚未确认完成，请勿重复录入')
    return { code: 0, msg: state === 'completed' ? '销售单已保存' : state === 'processing' ? '销售单已保存，关联处理中' : '销售单已保存，关联处理待核', data: {
      operation_id: operation.operation_id, sale_id: operation.sale_id, _id: operation.sale_id, source_saved: true,
      source_exists: Boolean(source), processing_state: state, warnings: [...new Set(warnings)], idempotent,
      ...(operation.anomaly_refresh_job_id ? { anomaly_refresh_job_id: operation.anomaly_refresh_job_id,
        anomaly_refresh_state: operation.anomaly_refresh_state } : {})
    } }
  }
  // Called only after the ordinary sale action ACL and hidden-customer checks.
  // Expose an explicit public DTO: never return the receipt's capability token/hash.
  async function review(source) {
    if (!source?.mobile_create_operation_key) return null
    let operation
    try {
      operation = await one(OPERATIONS, source.mobile_create_operation_key)
      if (!operation || operation.sale_id !== source._id || operation.created_by !== source.created_by) {
        return { processing_state: 'pending_review', warnings: ['创建凭据缺失或与销售单不一致，请核对本单账务和瓶流转'], mutation_blocked: Boolean(processingGuard(source)) }
      }
      if (operation.processing_state === 'processing' && operation.anomaly_refresh_job_id && source.mobile_create_state === 'processing') {
        operation = await reconcileRefresh(operation, source)
      }
      const state = operation.processing_state
      const blocked = state === 'processing' && Boolean(processingGuard(source))
      const warnings = [...(operation.warnings || [])]
      if (state === 'processing' && !blocked) warnings.push('原创建请求已超过执行时限，结果未完整确认；可按普通销售单修改或删除，请核对账务和瓶流转')
      return { operation_id: operation.operation_id, processing_state: state === 'processing' && !blocked ? 'pending_review' : state,
        warnings: [...new Set(warnings)], mutation_blocked: blocked,
        anomaly_refresh_state: operation.anomaly_refresh_state || '' }
    } catch (_) {
      return { processing_state: 'pending_review', warnings: ['处理凭据暂时读取失败，请刷新详情重试'], mutation_blocked: Boolean(processingGuard(source)) }
    }
  }
  async function guardMutation(source) {
    if (!source?.mobile_create_operation_key || source.mobile_create_state !== 'processing') return null
    const status = await review(source)
    if (status.mutation_blocked) return processingGuard(source)
    // A verified terminal receipt has already closed its capabilities. An expired
    // orphan must also be closed before an ordinary edit; never replay old steps.
    const operation = await one(OPERATIONS, source.mobile_create_operation_key)
    if (operation?.sale_id === source._id && operation.created_by === source.created_by) {
      if (operation.processing_state === 'processing') {
        try { await writeState(operation, 'pending_review', status.warnings) }
        catch (_) { return { code: 409, msg: '销售处理状态已变化，请刷新后重试', error_code: 'MOBILE_SALE_STATE_CHANGED' } }
      }
    } else {
      await db.collection(SALES).where({ _id: source._id, mobile_create_operation_key: source.mobile_create_operation_key,
        mobile_create_state: 'processing', created_at: source.created_at }).update({ mobile_create_state: 'pending_review' })
    }
    return null
  }
  async function assertBottles(payload, database = db) {
    const checked = new Map()
    for (const row of [...payload.outRows, ...payload.backRows, ...payload.depositRows]) {
      const key = row.bottle_id || `no:${row.bottle_no}`
      if (!checked.has(key)) {
        const result = row.bottle_id ? await database.collection('crm_bottles').where({ _id: row.bottle_id }).limit(1).get()
          : await database.collection('crm_bottles').where({ bottle_no: row.bottle_no }).limit(2).get()
        const found = Array.isArray(result?.data) ? result.data : result?.data ? [result.data] : []
        if (found.length !== 1) fail(`钢瓶 ${row.bottle_no} 未唯一匹配已有档案`)
        checked.set(key, found[0])
      }
      const bottle = checked.get(key)
      if (text(bottle.bottle_no).toUpperCase().replace(/\s+/g, '') !== row.bottle_no || bottle.is_active === false) fail(`钢瓶 ${row.bottle_no} 档案已变化或停用，请重新扫码`)
      if (row.tare != null && (bottle.tare_weight == null || bottle.tare_weight === '' || !Number.isFinite(Number(bottle.tare_weight)) || Number(bottle.tare_weight) !== row.tare)) {
        fail(`钢瓶 ${row.bottle_no} 皮重已变化或无效，请重新扫码称重`, 409, 'MOBILE_SALE_MASTER_CHANGED')
      }
    }
  }
  const unknown = id => ({ code: 503, error_code: 'MOBILE_SALE_RESULT_UNKNOWN', msg: '销售提交结果尚未确认，请查询原操作，勿换号重建',
    data: { operation_id: id, source_saved: null, processing_state: 'unknown' } })
  async function getResult(user, data, statusOnly = false) {
    try {
      const id = operationId(data.operation_id), operation = await one(OPERATIONS, keyFor(user, id))
      if (!operation) return { code: 404, error_code: 'MOBILE_SALE_OPERATION_NOT_FOUND', msg: '尚未查询到原操作，请保留原内容与操作号', data: { operation_id: id, source_saved: null, processing_state: 'unknown' } }
      if (operation.processing_state === 'closed_unsaved' && operation.created_by === text(user._id)) return closedResult(operation)
      if (statusOnly) {
        if (operation.created_by !== text(user._id) || operation.operation_id !== id) return { code: 403, msg: '无权查看此回执' }
        return { code: 0, data: { operation_id: id, source_saved: true, processing_state: 'saved' } }
      }
      return await existingResult(operation, user)
    } catch (error) {
      return { code: typeof error.code === 'number' ? error.code : 503, error_code: error.error_code || 'MOBILE_SALE_RESULT_UNKNOWN', msg: error.message,
        data: { operation_id: text(data.operation_id), source_saved: null, processing_state: 'unknown' } }
    }
  }
  async function verifyRows(payload, token) {
    if (payload.base.priceUnit === 'm3' && payload.outRows.some(row => row.weight_source !== 'filling_reweigh')) fail('流量单出瓶须扫描灌装复秤码')
    if (payload.base.priceUnit === 'bottle' && payload.outRows.some(row => !['filling_reweigh', 'temporary_bottle_bypass'].includes(row.weight_source))) {
      fail('按瓶出售出瓶须具备本轮有效灌装复秤记录')
    }
    const bypassRows = payload.outRows.filter(row => row.weight_source === 'temporary_bottle_bypass')
    if (bypassRows.length) {
      if (payload.base.priceUnit !== 'bottle') fail('仅按瓶出售允许临时放行出瓶')
      const cycleStore = require('./bottleCycleStoreLocal')
      const policy = await cycleStore.readPolicy(db)
      for (const row of bypassRows) {
        if (!cycleStore.core.isTemporaryBypassBottle(policy, row.bottle_no)) {
          fail(`${row.bottle_no} 号瓶未在临时放行名单中，须先完成灌装复秤`, 409, 'BOTTLE_CYCLE_BLOCKED')
        }
      }
    }
    const deferred = payload.base?.mobileBackWeightDeferred === true
    for (const row of payload.backRows) {
      if (deferred !== (row.weight_source === 'deferred_back_scan')) fail('回瓶称重方式与原单或客户配置不符')
      if (deferred && (!(row.tare > 0) || row.tare !== row.gross || row.net !== 0)) fail('延期回瓶必须按皮重登记，结算净重为零')
    }
    for (const row of [...payload.outRows, ...payload.backRows]) {
      if (deferred && payload.backRows.includes(row)) continue
      if (row.weight_source === 'deferred_back_scan') fail('仅延期回瓶允许扫码免称')
      if (row.weight_source === 'filling_reweigh') continue
      if (row.weight_source === 'temporary_bottle_bypass' && payload.outRows.includes(row)) continue
      if (!['web_ble', 'ble_scale'].includes(row.weight_source) || !row.scale_session_id
        || !(row.weight_sampled_at > 0) || !Number.isSafeInteger(row.scale_stable_seq) || row.scale_stable_seq <= 0) {
        fail(`钢瓶 ${row.bottle_no} 缺少有效称重来源或采集依据，请重新称重`)
      }
    }
    await assertBottles(payload)
    const labelChecks = []
    for (const row of payload.outRows.filter(row => row.weight_source === 'filling_reweigh')) {
      if (!verifyFillingLabel) fail('充装标签核对服务不可用',503,'FILLING_LABEL_INVALID')
      const response = await verifyFillingLabel({ token:row.filling_label_token, bottle_no:row.bottle_no, tare_weight:row.tare, gross_weight:row.gross, net_weight:row.net }, token)
      if (response?.result?.code !== 0) fail(response?.result?.msg || '充装标签无法核对，请重新称重', 409, 'FILLING_LABEL_INVALID')
      const proof = response.result.data
      const fillingDay = String(proof?.filling_time || proof?.date || '').slice(0, 10)
      if (/^\d{4}-\d{2}-\d{2}$/.test(fillingDay) && payload.base.date < fillingDay) {
        fail(`钢瓶 ${row.bottle_no} 的销售日期（${payload.base.date}）早于灌装日期（${fillingDay}），请核对销售日期`, 400, 'MOBILE_SALE_STALE_DATE')
      }
      labelChecks.push(proof)
    }
    return labelChecks
  }
  async function lockLabelProofs(tx, labelChecks, saleDate = '') {
    for (const proof of labelChecks) {
      const source = first(await tx.collection('crm_fillings').doc(proof.filling_id).get())
      if (!source || source.operation_id !== proof.operation_id || Number(source.source_version || 0) !== proof.source_version) fail('充装记录已变化，请重新扫码或称重',409,'FILLING_LABEL_INVALID')
      const fillingDay = text(source.date)
      if (/^\d{4}-\d{2}-\d{2}$/.test(fillingDay) && /^\d{4}-\d{2}-\d{2}$/.test(saleDate) && saleDate < fillingDay) {
        fail(`钢瓶 ${proof.bottle_no} 的销售日期（${saleDate}）早于灌装日期（${fillingDay}），请核对销售日期`, 400, 'MOBILE_SALE_STALE_DATE')
      }
      const bottleFilter = /^\d+$/.test(String(proof.bottle_no || '')) ? db.command.in([String(proof.bottle_no), Number(proof.bottle_no)]) : proof.bottle_no
      const newer = first(await tx.collection('crm_fillings').where({ bottle_no: bottleFilter, created_at: db.command.gt(source.created_at) }).limit(1).get())
      if (newer) fail('这只瓶已有新的充装，请重新扫码或称重',409,'FILLING_LABEL_INVALID')
      proof.filling_time = fillingPrintTime(source)
    }
    return labelChecks.map(proof => ({ filling_time:proof.filling_time, filling_id:proof.filling_id, operation_id:proof.operation_id, source_version:proof.source_version, label_token:proof.label_token, bottle_no:proof.bottle_no, tare_weight:proof.tare_weight, gross_weight:proof.gross_weight, net_weight:proof.net_weight }))
  }
  async function create(user, data, requestId, token) {
    let id = text(data.operation_id), operation = null, saved = false, uncertain = true, capability = null
    try {
      id = operationId(id)
      const key = keyFor(user, id), existing = await one(OPERATIONS, key)
      let payload
      try { payload = normalizePayload(data.payload) } catch (error) {
        if (existing) fail('该操作号已有创建记录，请查询原结果', 409, 'MOBILE_SALE_OPERATION_CONFLICT')
        uncertain = false
        throw error
      }
      const fingerprint = digest(payload)
      if (existing) return await existingResult(existing, user, fingerprint)
      uncertain = false
      assertMobileBusinessDate(user, payload)
      // Pre-existing receipts must remain readable and idempotent under the new rule.
      const outgoing = new Set(payload.outRows.map(row => row.bottle_no))
      const repeated = payload.backRows.find(row => outgoing.has(row.bottle_no))
      if (repeated) fail(`${repeated.bottle_no} 号瓶不能在同一销售单既出又回`)
      const labelChecks = await verifyRows(payload, token)
      const masterSignature = await masters.capture(user, payload, id)
      const result = await createSale(user, payload, requestId, token, { mobile: true, getSideEffectCapability: () => capability, insertSource: async (doc, pickupPreview) => {
        if (typeof db.startTransaction !== 'function') fail('当前数据库不支持事务，销售尚未保存', 503, 'MOBILE_SALE_TRANSACTION_UNAVAILABLE')
        const deadlineMs = createTxDeadlineMs()
        const now = Date.now(), tx = await db.startTransaction()

        const saleId = payload.base.vehicleTicket ? keyFor(user, payload.base.vehicleTicket) : key
        const effectToken = newToken()
        operation = { _id: key, operation_id: id, payload_digest: fingerprint, sale_id: saleId, created_by: text(user._id),
          processing_state: 'processing', warnings: [], created_at: now, updated_at: now,
          side_effect_token_hash: tokenHash(effectToken), side_effect_claims: [] }
        Object.assign(doc, { _id: saleId, mobile_create_operation_key: key, mobile_create_state: 'processing' })
        try {
          await masters.lock(tx, user, payload, masterSignature, doc, id)
          await assertBottles(payload, tx)
          await guardSaleSource(tx, db.command, null, doc)
          const proofs = await lockLabelProofs(tx, labelChecks, doc.date)
          if (proofs.length) doc.mobile_filling_label_sources = proofs
          for (const row of [...doc.out_items, ...doc.back_items]) row.added_at = now
          if (payload.base.mobileHidePriceOnReceipt) doc.mobile_hide_price_on_receipt = true
          if (payload.base.mobileBackWeightDeferred) {
            doc.mobile_back_weight_deferred = true
            doc.deferred_back_revision = 0
            for (const row of doc.back_items) Object.assign(row, { deferred_back_weigh: true, station_back_weigh_status: 'pending', added_at: now })
          }
          await applyPickupSale(tx, db.command, null, doc, saleId, user, payload.backRows, resolveCustomerRefs, pickupPreview)
          assertTxWithinBudget(deadlineMs, '手机销售闭环写入前')
          const pdaRows = [...(doc.out_items || []), ...(doc.back_items || [])]
          const isNativePda = Boolean(pdaRows.length && pdaRows.every(r => ['ble_scale', 'filling_reweigh', 'deferred_back_scan', 'temporary_bottle_bypass'].includes(r.weight_source)))
          await applySaleCycleInTx(tx, db.command, null, doc, saleId, {
            fromPda: isNativePda,
            operatorId: user._id,
            operatorName: user.nickname || user.username || user._id,
            nowMs: now,
            deadlineMs
          })
          // R4-07: Persist authoritative server-computed cutover targets inside the source tx so mobileSaleEffects.matchesScope & reconcileRefresh verify the exact same scope!
          const cycleStore = require('./bottleCycleStoreLocal')
          const cutoverPolicy = await cycleStore.readPolicy(tx)
          if (cutoverPolicy.bypass_legacy_anomaly_after_cutoff && cutoverPolicy.cutoff_day && doc.date >= cutoverPolicy.cutoff_day) {
            const allBottleNos = [...new Set([...(doc.out_items || []), ...(doc.back_items || []), ...(doc.deposit_rows || [])]
              .map(row => text(row.bottle_no).toUpperCase().replace(/\s+/g, '')).filter(Boolean))].sort()
            const backBottleNos = [...new Set((doc.back_items || [])
              .map(row => text(row.bottle_no).toUpperCase().replace(/\s+/g, '')).filter(Boolean))].sort()
            const anomCutover = await cycleStore.filterLegacyBottleNosByCutover(tx, db.command, allBottleNos, doc.date, { policy: cutoverPolicy })
            const slCutover = await cycleStore.filterLegacyBottleNosByCutover(tx, db.command, backBottleNos, doc.date, { policy: cutoverPolicy })
            doc.legacy_anomaly_bottle_nos = anomCutover.legacyBottleNos.sort()
            doc.legacy_start_loss_bottle_nos = slCutover.legacyBottleNos.sort()
            doc.legacy_cutover_policy_rev = Number(cutoverPolicy.revision || 0)
          }
          await tx.collection(OPERATIONS).add(operation)
          await tx.collection(SALES).add(doc)
          await updateSaleRefs(tx, saleId, null, doc)
          assertTxWithinBudget(deadlineMs, '手机销售事务提交')
          await tx.commit()
          saved = true
          capability = { operation_key: key, token: effectToken }
          return { id: saleId }
        } catch (error) {
          try { await tx.rollback() } catch (_) { /* committed or unreachable */ }
          // Even a rolled-back loser can race a winner not visible to this read yet.
          // No failure after attempting an insert permits a new operation number.
          uncertain = true
          let raced
          try {
            raced = await one(OPERATIONS, key)
            if (!raced && (error.cargoCode || error.cycleCode) && !saved) uncertain = false
          } catch (_) { uncertain = true }
          if (raced) throw Object.assign(new Error('Existing mobile operation'), { mobileResult: await existingResult(raced, user, fingerprint) })
          throw error
        }
      } })
      if (!saved) return { ...result, data: { ...result.data, operation_id: id, source_saved: false } }
      const warnings = warningsFrom(result)
      if (result?.code !== 0) warnings.push(text(result?.msg) || '关联处理未完成')
      return await finish(operation, user, warnings, result?.data?.anomaly_refresh_job)
    } catch (error) {
      if (error.mobileResult) return error.mobileResult
      if (saved) return await finish(operation, user, [text(error.message) || '关联处理未完成'])
      if (error.error_code === 'MOBILE_SALE_OPERATION_CONFLICT' || error.error_code === 'MOBILE_SALE_FORBIDDEN') return {
        code: error.code, error_code: error.error_code, msg: error.message, data: { operation_id: id, source_saved: null } }
      if (uncertain) return unknown(id)
      return { code: typeof error.code === 'number' ? error.code : 500, error_code: error.error_code || error.code || 'MOBILE_SALE_NOT_SAVED', msg: error.message,
        data: { operation_id: id, source_saved: false } }
    }
  }
  async function finish(operation, user, warnings, job = null) {
    const validJob = job && text(job.id) && ['pending', 'processing', 'complete', 'failed'].includes(job.state)
    if (job && !validJob) warnings.push('异常刷新回执状态无效，请管理员核查')
    if (validJob && job.state === 'failed') warnings.push('异常刷新失败，请管理员核查')
    const state = warnings.length ? 'pending_review' : validJob && job.state !== 'complete' ? 'processing' : 'completed'
    try {
      const updated = await writeState(operation, state, warnings, validJob ? {
        anomaly_refresh_job_id: text(job.id), anomaly_refresh_state: job.state
      } : {})
      return await existingResult(updated, user, null, false)
    } catch (error) {
      return { code: 0, msg: '销售单已保存，关联处理结果待核', data: { operation_id: operation.operation_id, sale_id: operation.sale_id, _id: operation.sale_id,
        source_saved: true, source_exists: true, processing_state: 'pending_review', idempotent: false,
        warnings: [...new Set([...warnings, '处理回执未完整确认，请查询原操作，勿重复录入'])] } }
    }
  }
  return { create, getResult, closeMissing, review, guardMutation, verifyRows, assertBottles, lockLabelProofs }
}
module.exports = { createService, processingGuard, normalizePayload, normalizeRows: rows, keyFor, OPERATIONS, SOURCE }
