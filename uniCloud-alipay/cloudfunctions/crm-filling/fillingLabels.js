'use strict'
const crypto = require('crypto')
const { fillingPrintTime } = require('./fillingPrintTimeLocal')
const bottleCycleStore = require('./bottleCycleStoreLocal')
const HOST = 'https://xintuonengyuan.com'
const first = r => (r?.data || [])[0]
const fields = ['tare_weight', 'gross_weight', 'net_weight']
const bottleNoFilter = (db, bottleNo) => (/^\d+$/.test(bottleNo) ? db.command.in([bottleNo, Number(bottleNo)]) : bottleNo)
const returnStateKey = bottleNo => `ret_${crypto.createHash('sha256').update(`return-reweigh-state/1:${bottleNo}`).digest('hex').slice(0, 40)}`
const deterministicLabelId = (fillingId, operationId, version) =>
 crypto.createHash('sha256').update(`filling-label-v1:${fillingId}:${operationId}:${version}`).digest('hex').slice(0, 48)
const isTenth = value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value * 10 - Math.round(value * 10)) <= 1e-7
function minute(value) {
 if (typeof value === 'number' && Number.isFinite(value)) return new Date(value + 8*3600000).toISOString().slice(0,16).replace('T',' ')
 const text = String(value || '').replace('T',' ')
 return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(text) ? text.slice(0,16) : ''
}
function snapshot(row) {
 const l = row?.reweigh?.label
 if (row?.entry_source !== 'pda_reweigh' || !l || l.company !== '新拓能源' || !/^[A-Za-z0-9_-]{1,48}$/.test(l.bottle_no || '') || l.bottle_no !== row.bottle_no || fields.some(k => typeof l[k] !== 'number' || !Number.isFinite(l[k]) || l[k] <= 0) || Math.abs(l.gross_weight-l.tare_weight-l.net_weight) > 0.001) throw new Error('缺少原始标签资料，不能打印')
 return { company: l.company, bottle_no: l.bottle_no, ...Object.fromEntries(fields.map(k => [k, l[k]])), operator: String(row.operator || ''), weighed_at: minute(row.reweigh.measured_at || row.filling_time) }
}
function qrUrl(doc) {
 const s = doc.snapshot
 return `${HOST}/#/pages/public/filling-label?t=${doc._id}&c=${encodeURIComponent(s.company)}&b=${encodeURIComponent(s.bottle_no)}&p=${s.tare_weight.toFixed(1)}&g=${s.gross_weight.toFixed(1)}&n=${s.net_weight.toFixed(1)}`
}
function createFillingLabels({ db }) {
 const labels = db.collection('crm_filling_labels'), fillings = db.collection('crm_fillings')
 async function current(doc) {
  const row = first(await fillings.doc(doc.filling_id).get())
  if (!row || row.operation_id !== doc.operation_id || Number(row.source_version || 0) !== doc.source_version) return false
  try { if (['company','bottle_no',...fields,'operator','weighed_at'].some(key => snapshot(row)[key] !== doc.snapshot?.[key])) return false } catch (_) { return false }
  // A later filling invalidates this weight for sale, even when its old source still exists.
  const later = first(await fillings.where({ bottle_no: bottleNoFilter(db, doc.snapshot.bottle_no), created_at: db.command.gt(row.created_at) }).limit(1).get())
  return !later
 }
 async function inspectBottleCycle(bottleNo, bottleId = '') {
  const normalizedBottleId = String(bottleId || '').trim()
  if (!normalizedBottleId) return null
  const cycleHead = await bottleCycleStore.readBottleHead(db, normalizedBottleId)
  if (!cycleHead?.active_cycle_id) return null
  const activeCycle = await bottleCycleStore.readActiveCycle(db, cycleHead)
  if (!activeCycle) return null
  if (activeCycle.state === 'at_customer') {
   return { code: 409, error_code: 'BOTTLE_CYCLE_BLOCKED', msg: `${bottleNo} 号瓶当前仍在客户名下，不能直接出瓶，请核对是否漏登回瓶` }
  }
  if (['at_station_unloaded', 'at_station_weighed_empty', 'at_station_permitted'].includes(activeCycle.state)) {
   return { code: 409, error_code: 'BOTTLE_CYCLE_BLOCKED', msg: `${bottleNo} 号瓶尚未完成本轮灌装复秤和装车，请先在站内补做复秤，或联系办公室电脑端录单` }
  }
  if (activeCycle.state === 'on_truck_empty') {
   if (activeCycle.sale_back?.deferred === true && !activeCycle.deferred_back_weigh) {
    return { code: 409, error_code: 'BOTTLE_CYCLE_BLOCKED', msg: `${bottleNo} 号瓶为待回站补称回瓶，尚未称重，不能直接出瓶` }
   }
   return { code: 404, error_code: 'NO_FILLING_REWEIGH', msg: `${bottleNo} 号瓶上一轮复秤已使用，缺少本轮有效灌装复秤记录，请先在站内补做复秤或联系办公室电脑端补录` }
  }
  if (activeCycle.sale_out) {
   return { code: 404, error_code: 'NO_FILLING_REWEIGH', msg: `${bottleNo} 号瓶最新灌装复秤已使用，请先核对或联系办公室电脑端补录` }
  }
  return null
 }
 async function inspectFillingConsumed(row, bottleNo) {
  const filter = bottleNoFilter(db, bottleNo)
  const retHead = first(await db.collection('crm_return_reweigh_state').doc(returnStateKey(bottleNo)).get())
  if (retHead && retHead.record_id && retHead.consumed_filling_id !== row._id && Number(retHead.updated_at || retHead.measured_at || 0) >= Number(row.created_at || 0)) {
   return { code: 409, error_code: 'BOTTLE_CYCLE_BLOCKED', msg: `${bottleNo} 号瓶已完成本轮回瓶复秤，尚未做灌装复秤，请先在站内补做灌装复秤，或联系办公室电脑端录单` }
  }
  const laterOut = first(await db.collection('crm_bottle_movements').where({
   bottle_no: filter,
   type: 'out',
   created_at: db.command.gt(Number(row.created_at || 0))
  }).limit(1).get())
  if (laterOut) {
   return { code: 404, error_code: 'NO_FILLING_REWEIGH', msg: `${bottleNo} 号瓶上一轮复秤已售出，缺少本轮有效灌装复秤记录` }
  }
  return null
 }
 async function lookup(token) {
  if (!/^[a-f0-9]{48}$/.test(String(token || ''))) return null
  return first(await labels.doc(token).get())
 }
 return {
  async issue(user, data) {
   const row = first(await fillings.doc(String(data.filling_id || '')).get())
   if (!row || row.operation_id !== data.operation_id) return { code:409, msg:'记录已变化，请刷新后补打' }
   const s = snapshot(row), version = Number(row.source_version || 0)
   let doc = first(await labels.where({ filling_id:row._id, operation_id:row.operation_id, source_version:version }).limit(1).get())
   if (!doc) { doc = { _id:crypto.randomBytes(24).toString('hex'), filling_id:row._id, operation_id:row.operation_id, source_version:version, snapshot:s, created_at:Date.now(), created_by:user._id }; await labels.add(doc) }
   if (!await current(doc)) return { code:409, msg:'这笔充装信息已失效，请使用最新记录' }
   return { code:0, data:{ qr_url:qrUrl(doc), filling_time:fillingPrintTime(row) } }
  },
  async read(data, authenticated = false) {
   const doc = await lookup(data.token)
   if (!doc) return { code:404, msg:'没有找到这张充装标签' }
   const valid = await current(doc)
   if (authenticated && !valid) return { code:409, msg:'这张标签已有更正或新的充装，请重新称重' }
   if (authenticated && (String(data.bottle_no) !== doc.snapshot.bottle_no || fields.some(k => Number(data[k]) !== doc.snapshot[k]))) return { code:409, msg:'二维码内容与原记录不一致，请重新称重' }
   return { code:0, data:{ ...doc.snapshot, valid, ...(authenticated ? { filling_id:doc.filling_id, operation_id:doc.operation_id, source_version:doc.source_version, label_token:doc._id } : {}) } }
  },
  async resolveLatestByBottle(user, data = {}) {
   const bottleNo = String(data.bottle_no || '').trim().toUpperCase().replace(/\s+/g, '')
   if (!/^[A-Za-z0-9_-]{1,48}$/.test(bottleNo)) return { code: 400, msg: '瓶号无效' }
   const policy = await bottleCycleStore.readPolicy(db)
   const isTempBypass = bottleCycleStore.core.isTemporaryBypassBottle(policy, bottleNo)
   const tempBypassResult = () => ({ code: 0, data: { bottle_no: bottleNo, temporary_bypass: true, valid: true } })
   const cycleCheck = await inspectBottleCycle(bottleNo, data.bottle_id)
   if (cycleCheck) {
    if (isTempBypass && !String(cycleCheck.msg || '').includes('仍在客户名下')) return tempBypassResult()
    return cycleCheck
   }
   const row = first(await fillings.where({ bottle_no: bottleNoFilter(db, bottleNo) }).orderBy('created_at', 'desc').limit(1).get())
   if (!row) return isTempBypass ? tempBypassResult() : { code: 404, error_code: 'NO_FILLING_REWEIGH', msg: '该瓶缺少本轮有效灌装复秤记录，请先在站内完成灌装复秤，或联系办公室电脑端补录' }
   if (row.consistency_status && row.consistency_status !== 'complete') {
    return isTempBypass ? tempBypassResult() : { code: 409, error_code: 'FILLING_REWEIGH_PENDING', msg: '该瓶最新灌装复秤仍在处理中，请稍后重试' }
   }
   let s
   try { s = snapshot(row) } catch (_) {
    return isTempBypass ? tempBypassResult() : { code: 404, error_code: 'NO_FILLING_REWEIGH', msg: '该瓶最近充装无有效复秤记录，请先在站内完成灌装复秤，或联系办公室电脑端补录' }
   }
   if (fields.some(k => !isTenth(s[k])) || Math.round(s.gross_weight * 10) - Math.round(s.tare_weight * 10) !== Math.round(s.net_weight * 10)) {
    return isTempBypass ? tempBypassResult() : { code: 404, error_code: 'NO_FILLING_REWEIGH', msg: '该瓶复秤重量精度异常，请联系办公室核对' }
   }
   const consumedCheck = await inspectFillingConsumed(row, bottleNo)
   if (consumedCheck) return isTempBypass ? tempBypassResult() : consumedCheck
   const version = Number(row.source_version || 0)
   let doc = first(await labels.where({ filling_id: row._id, operation_id: row.operation_id, source_version: version }).limit(1).get())
   if (!doc) {
    const labelId = deterministicLabelId(row._id, row.operation_id, version)
    const candidate = { _id: labelId, filling_id: row._id, operation_id: row.operation_id, source_version: version, snapshot: s, created_at: Date.now(), created_by: user._id }
    try {
     await labels.add(candidate)
     doc = candidate
    } catch (_) {
     doc = await lookup(labelId)
     if (!doc) throw _
    }
   }
   if (!await current(doc)) return { code: 409, error_code: 'FILLING_LABEL_STALE', msg: '这笔充装复秤记录已有更新，请重新核对或现场称重' }
   return { code: 0, data: { ...doc.snapshot, valid: true, filling_id: doc.filling_id, operation_id: doc.operation_id, source_version: doc.source_version, label_token: doc._id } }
  }
 }
}
module.exports = { createFillingLabels, snapshot, qrUrl }
