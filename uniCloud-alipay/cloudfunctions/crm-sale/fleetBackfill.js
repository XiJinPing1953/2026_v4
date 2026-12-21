'use strict'

const crypto = require('crypto')

const CONTROL = 'crm_vehicle_cargo_pilot'
const HEADS = 'crm_vehicle_cargo_heads'
const CLAIMS = 'crm_vehicle_cargo_bottles'
const BATCHES = 'crm_vehicle_cargo_batches'
const LOGS = 'crm_operation_logs'

const no = value => String(value == null ? '' : value).trim().toUpperCase().replace(/\s+/g, '')
const first = res => (Array.isArray(res?.data) ? res.data[0] : res?.data) || null
const one = async (db, table, id) => first(await db.collection(table).where({ _id: id }).limit(1).get())
const sorted = x => Array.isArray(x) ? x.map(sorted) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map(k => [k, sorted(x[k])])) : x
const hash = x => crypto.createHash('sha256').update(JSON.stringify(sorted(x))).digest('hex')
const refuse = msg => { throw Object.assign(new Error(msg), { cargoCode: 422 }) }
const customerOf = sale => sale?.delivery_customer_id || sale?.customer_id || ''
const todayUtc8 = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)

async function resolveFleetTracking(db, sale) {
  const plateKey = no(sale?.car_no)
  const vehicleId = String(sale?.vehicle_id || '').trim()
  if (!vehicleId && !plateKey) return null
  if (vehicleId) {
    const cfg = await one(db, CONTROL, 'fleet-' + vehicleId)
    if (cfg && cfg.vehicleId === vehicleId && (!plateKey || no(cfg.plate) === plateKey)) return cfg
  }
  if (plateKey) {
    const vehicles = (await db.collection('crm_vehicles').where({ plate_no: plateKey }).limit(2).get()).data || []
    if (vehicles.length === 1) {
      const cfg = await one(db, CONTROL, 'fleet-' + vehicles[0]._id)
      if (cfg && cfg.vehicleId === vehicles[0]._id) return cfg
    }
  }
  return null
}

async function resolveUniqueBottle(db, command, bottleNo, bottleId) {
  const number = no(bottleNo)
  if (!number) return { ok: false, msg: '瓶号为空' }
  const nums = /^\d+$/.test(number) ? [number, Number(number)] : [number]
  const archives = (await db.collection('crm_bottles').where({ bottle_no: command.in(nums) }).limit(2).get()).data || []
  const bottle = archives[0]
  if (archives.length !== 1 || !bottle || no(bottle.bottle_no) !== number) {
    return { ok: false, msg: `${number} 瓶档不存在或不唯一` }
  }
  if (bottleId && bottle._id !== bottleId) {
    return { ok: false, msg: `${number} 瓶档标识不一致` }
  }
  return { ok: true, number, bottle }
}

const TYPE_RANK = { back: 1, fill: 2, out: 3, adjust: 4 }

function sortMovements(rows) {
  return [...rows].sort((a, b) => {
    const da = String(a.date || '')
    const db = String(b.date || '')
    if (da !== db) return da < db ? -1 : 1
    const ra = TYPE_RANK[a.type] || 9
    const rb = TYPE_RANK[b.type] || 9
    if (ra !== rb) return ra - rb
    const ea = Number(a.event_at || a.created_at || 0)
    const eb = Number(b.event_at || b.created_at || 0)
    if (ea !== eb) return ea - eb
    return Number(a.created_at || 0) - Number(b.created_at || 0)
  })
}

async function verifyBackBottleHistory(db, command, number, saleDate, deliveryCustomerId, bottle) {
  const nums = /^\d+$/.test(number) ? [number, Number(number)] : [number]
  const raw = (await db.collection('crm_bottle_movements')
    .where({ bottle_no: command.in(nums) })
    .orderBy('date', 'desc')
    .limit(50)
    .get()).data || []
  const mvs = sortMovements(raw.filter(m => no(m.bottle_no) === number))

  const beforeOrOn = mvs.filter(m => String(m.date || '') <= saleDate && ['out', 'back'].includes(m.type))
  const lastBeforeOrOn = beforeOrOn[beforeOrOn.length - 1] || null
  const afterEvents = mvs.filter(m => {
    const d = String(m.date || '')
    if (d > saleDate) return true
    return d === saleDate && (m.type === 'fill' || m.type === 'back')
  })
  const laterFill = afterEvents.find(m => m.type === 'fill') || null
  const laterOut = afterEvents.find(m => m.type === 'out') || null
  const alreadyBackedSameDay = beforeOrOn.some(m => m.date === saleDate && m.type === 'back' && (m.customer_id || '') === deliveryCustomerId)

  if (alreadyBackedSameDay) {
    return {
      ok: false,
      reason: `${number} 在 ${saleDate} 当天已有本客户回瓶记录，请勿重复补录`,
      laterFill,
      laterOut
    }
  }

  // 情形 A：此刻就在本客户名下
  const currentOwner = bottle.current_customer_id || ''
  if (currentOwner === deliveryCustomerId) {
    return {
      ok: true,
      mode: 'current_owner',
      detail: '当前在客户名下',
      laterFill,
      laterOut
    }
  }

  // 情形 B：截至销售日当天最后一次出/回流转是出给本客户（此后灌装或重出导致当前不在户）
  if (lastBeforeOrOn && lastBeforeOrOn.type === 'out' && (lastBeforeOrOn.customer_id || '') === deliveryCustomerId) {
    const notes = [`${lastBeforeOrOn.date} 出给本客户`]
    if (laterFill) notes.push(`${laterFill.date} 已站内灌装`)
    if (laterOut) notes.push(`${laterOut.date} 已重出给${laterOut.customer_name || '其他客户'}`)
    return {
      ok: true,
      mode: 'historical_owner',
      detail: notes.join(' → '),
      laterFill,
      laterOut
    }
  }

  const hint = lastBeforeOrOn
    ? `截至 ${saleDate} 最近流转为 ${lastBeforeOrOn.date} ${lastBeforeOrOn.type === 'out' ? '出给 ' + (lastBeforeOrOn.customer_name || '其他客户') : '已回瓶'}`
    : `截至 ${saleDate} 无出给本客户的记录`
  return {
    ok: false,
    reason: `${number} 在 ${saleDate} 当天不在本单送达客户名下（${hint}）`,
    laterFill,
    laterOut
  }
}

async function previewFleetBackfill({ db, command, payload, deliveryCustomer, customer, outRows, backRows, amounts, settlementMode }) {
  const base = payload?.base || {}
  const saleDate = String(base.date || '').trim()
  const blockReasons = []
  const warnings = []

  if (!saleDate || !/^\d{4}-\d{2}-\d{2}$/.test(saleDate)) {
    return { code: 400, msg: '销售日期格式无效' }
  }
  const today = todayUtc8()
  if (saleDate > today) {
    return { code: 400, msg: `销售日期 ${saleDate} 不能晚于今天（${today}）` }
  }
  if (!outRows.length && !backRows.length) {
    return { code: 400, msg: '请至少填写一条出瓶或回瓶明细' }
  }

  const tracking = await resolveFleetTracking(db, { vehicle_id: base.vehicleId, car_no: base.carNo })
  if (!tracking) {
    return { code: 400, msg: '未匹配到已启用车上清单联动的五车车牌，请先填写正确的五车车牌' }
  }
  const startDay = new Date(tracking.changedAt + 8 * 3600000).toISOString().slice(0, 10)
  if (saleDate < startDay) {
    blockReasons.push(`销售日期 ${saleDate} 早于车辆联动启用日（${startDay}）`)
  }

  const vehicle = await one(db, 'crm_vehicles', tracking.vehicleId)
  if (!vehicle || vehicle.is_active === false || vehicle.plate_no !== tracking.plate) {
    return { code: 400, msg: '车辆档案不存在或已停用，请核对车牌' }
  }

  const head = await one(db, HEADS, vehicle._id)
  const aboard = new Map((head?.bottles || []).map(row => [row.id, row]))
  const deliveryCustomerId = deliveryCustomer._id

  // 查重复单警告（同日、同客户、同车牌）
  const sameDaySales = (await db.collection('crm_sale_records')
    .where({ date: saleDate, customer_id: customer._id })
    .limit(10)
    .get()).data || []
  const dupSale = sameDaySales.find(s => no(s.car_no) === no(tracking.plate))
  if (dupSale) {
    warnings.push(`系统已存在 ${saleDate}「${customer.name}」${tracking.plate} 的销售单（出 ${(dupSale.out_items || []).length} / 回 ${(dupSale.back_items || []).length}），请确认不是重复补录`)
  }

  const seen = new Set()
  const outChecks = []
  const backChecks = []
  const needLoadNos = []
  const onboardOutIds = new Set()

  for (const row of outRows) {
    const resolved = await resolveUniqueBottle(db, command, row.bottle_no, row.bottle_id)
    if (!resolved.ok) {
      blockReasons.push(resolved.msg)
      outChecks.push({ bottle_no: no(row.bottle_no), ok: false, status: 'invalid', detail: resolved.msg })
      continue
    }
    if (seen.has(resolved.bottle._id)) {
      const msg = `${resolved.number} 在本单中重复出现`
      blockReasons.push(msg)
      outChecks.push({ bottle_no: resolved.number, ok: false, status: 'duplicate', detail: msg })
      continue
    }
    seen.add(resolved.bottle._id)
    const claim = await one(db, CLAIMS, resolved.bottle._id)
    const aboardRow = aboard.get(resolved.bottle._id)
    if (aboardRow && claim?.vehicleId === vehicle._id && (aboardRow.kind ?? 'full') === 'full') {
      onboardOutIds.add(resolved.bottle._id)
      outChecks.push({ bottle_no: resolved.number, bottle_id: resolved.bottle._id, ok: true, source: 'onboard', detail: '已在车上，直接记销售出库' })
    } else if (claim && claim.vehicleId !== vehicle._id) {
      const msg = `${resolved.number} 当前占用在其他车辆车上，不能补录本车出库`
      blockReasons.push(msg)
      outChecks.push({ bottle_no: resolved.number, bottle_id: resolved.bottle._id, ok: false, source: 'other_vehicle', detail: msg })
    } else {
      needLoadNos.push(resolved.number)
      outChecks.push({ bottle_no: resolved.number, bottle_id: resolved.bottle._id, ok: true, source: 'need_load', detail: '未在车上，勾选后同趟补记装车并出库' })
    }
  }

  const backNosForAnom = []
  for (const row of backRows) {
    const resolved = await resolveUniqueBottle(db, command, row.bottle_no, row.bottle_id)
    if (!resolved.ok) {
      blockReasons.push(resolved.msg)
      backChecks.push({ bottle_no: no(row.bottle_no), ok: false, detail: resolved.msg })
      continue
    }
    if (seen.has(resolved.bottle._id)) {
      const msg = `${resolved.number} 在本单中重复出现`
      blockReasons.push(msg)
      backChecks.push({ bottle_no: resolved.number, ok: false, detail: msg })
      continue
    }
    seen.add(resolved.bottle._id)
    const hist = await verifyBackBottleHistory(db, command, resolved.number, saleDate, deliveryCustomerId, resolved.bottle)
    if (!hist.ok) {
      blockReasons.push(hist.reason)
      backChecks.push({ bottle_no: resolved.number, bottle_id: resolved.bottle._id, ok: false, detail: hist.reason })
    } else {
      backNosForAnom.push(resolved.number)
      backChecks.push({
        bottle_no: resolved.number,
        bottle_id: resolved.bottle._id,
        ok: true,
        mode: hist.mode,
        hasLaterFill: Boolean(hist.laterFill),
        hasLaterOut: Boolean(hist.laterOut),
        detail: hist.detail
      })
    }
  }

  // 查预计自动消除的 missing_back 异常
  let expectedClosedAnomalies = []
  if (backNosForAnom.length) {
    const anomRows = (await db.collection('crm_bottle_anomalies')
      .where({ status: 'open', bottle_no: command.in(backNosForAnom) })
      .limit(50)
      .get()).data || []
    expectedClosedAnomalies = anomRows
      .filter(a => (a.anomaly_type || a.type) === 'missing_back')
      .map(a => ({ id: a._id, bottle_no: a.bottle_no, date: a.date, note: a.note || '' }))
  }

  const currentOnboard = (head?.bottles || []).map(b => ({ no: b.no, kind: b.kind || 'full' }))
  const projectedWithUnload = (head?.bottles || [])
    .filter(b => !onboardOutIds.has(b.id))
    .map(b => ({ no: b.no, kind: b.kind || 'full' }))

  return {
    code: 0,
    data: {
      canCommit: blockReasons.length === 0,
      blockReasons,
      warnings,
      date: saleDate,
      vehicle: { id: vehicle._id, plate: tracking.plate, revision: head?.revision || 0 },
      customer: { id: customer._id, name: customer.name, deliveryName: deliveryCustomer.name },
      settlementMode,
      amounts: {
        outNetTotal: amounts.outNetTotal,
        backNetTotal: amounts.backNetTotal,
        totalNetWeight: amounts.totalNetWeight,
        outAmount: amounts.outAmount,
        backAmount: amounts.backAmount,
        shouldReceive: amounts.shouldReceive
      },
      outChecks,
      backChecks,
      needLoadNos,
      expectedClosedAnomalies,
      currentOnboard,
      projectedOnboard: projectedWithUnload,
      defaultOptions: {
        backfillLoad: true,
        autoUnloadBack: true
      }
    }
  }
}

async function applyFleetBackfill(tx, command, after, saleId, options = {}) {
  if (!after || after.biz_mode !== 'bottle') refuse('历史补录仅支持瓶装销售单')
  const outRows = Array.isArray(after.out_items) ? after.out_items : []
  const backRows = Array.isArray(after.back_items) ? after.back_items : []
  if (!outRows.length && !backRows.length) refuse('历史补录需至少包含一条出瓶或回瓶明细')

  const saleDate = String(after.date || '').trim()
  const today = todayUtc8()
  if (!saleDate || !/^\d{4}-\d{2}-\d{2}$/.test(saleDate) || saleDate > today) {
    refuse('销售日期无效或晚于今天')
  }

  const tracking = await resolveFleetTracking(tx, after)
  if (!tracking) refuse('未匹配到已启用车上清单联动的五车车牌')
  const startDay = new Date(tracking.changedAt + 8 * 3600000).toISOString().slice(0, 10)
  if (saleDate < startDay) refuse(`销售日期早于车辆联动启用日（${startDay}）`)

  const vehicle = await one(tx, 'crm_vehicles', tracking.vehicleId)
  if (!vehicle || vehicle.is_active === false || vehicle.plate_no !== tracking.plate) {
    refuse('请核对销售单的车辆档案')
  }
  const cfgId = 'fleet-' + vehicle._id
  const cfg = await one(tx, CONTROL, cfgId)
  if (!cfg || cfg.vehicleId !== vehicle._id) refuse('五车配置缺失')
  if (await one(tx, CONTROL, 'sale-' + saleId)) refuse('该销售单已产生车辆流水，请勿重复补录')

  const backfillLoad = options.backfillLoad !== false
  const autoUnloadBack = options.autoUnloadBack !== false
  const deliveryCustomerId = customerOf(after)
  if (!deliveryCustomerId) refuse('缺少送达客户信息')

  const head = await one(tx, HEADS, vehicle._id)
  const aboard = new Map((head?.bottles || []).map(row => [row.id, row]))
  const seen = new Set()

  const loadList = []
  const outList = []
  const onboardOutClaimsToDelete = []
  const loadFillConsumeKeys = []

  for (const entry of outRows) {
    const resolved = await resolveUniqueBottle(tx, command, entry.bottle_no, entry.bottle_id)
    if (!resolved.ok) refuse(resolved.msg)
    if (seen.has(resolved.bottle._id)) refuse(`${resolved.number} 在本单中重复`)
    seen.add(resolved.bottle._id)

    const claim = await one(tx, CLAIMS, resolved.bottle._id)
    const aboardRow = aboard.get(resolved.bottle._id)
    if (aboardRow && claim?.vehicleId === vehicle._id && (aboardRow.kind ?? 'full') === 'full') {
      onboardOutClaimsToDelete.push(resolved.bottle._id)
      outList.push({ id: resolved.bottle._id, no: resolved.number, kind: 'full' })
    } else if (claim && claim.vehicleId !== vehicle._id) {
      refuse(`${resolved.number} 当前在其他车辆车上，不能补录本车出库`)
    } else if (backfillLoad) {
      const row = { id: resolved.bottle._id, no: resolved.number, kind: 'full' }
      loadList.push(row)
      outList.push(row)
      const nums = /^\d+$/.test(resolved.number) ? [resolved.number, Number(resolved.number)] : [resolved.number]
      const fills = (await tx.collection('crm_fillings')
        .where({ bottle_no: command.in(nums) })
        .orderBy('created_at', 'desc')
        .limit(10)
        .get()).data || []
      const fill = fills.find(f => f.record_type !== 'return_reweigh' && (!f.date || String(f.date) <= saleDate))
      if (fill && fill._id) {
        const consumedKey = 'fill-' + fill._id
        const existingConsumed = await one(tx, CONTROL, consumedKey)
        if (!existingConsumed) {
          loadFillConsumeKeys.push({ key: consumedKey, bottleId: resolved.bottle._id })
        }
      }
    }
  }

  const backList = []
  const backClaimsToAdd = []
  for (const entry of backRows) {
    const resolved = await resolveUniqueBottle(tx, command, entry.bottle_no, entry.bottle_id)
    if (!resolved.ok) refuse(resolved.msg)
    if (seen.has(resolved.bottle._id)) refuse(`${resolved.number} 在本单中重复`)
    seen.add(resolved.bottle._id)

    const hist = await verifyBackBottleHistory(tx, command, resolved.number, saleDate, deliveryCustomerId, resolved.bottle)
    if (!hist.ok) refuse(hist.reason)

    const row = { id: resolved.bottle._id, no: resolved.number, kind: 'empty', saleId }
    backList.push(row)
    if (!autoUnloadBack) {
      const claim = await one(tx, CLAIMS, resolved.bottle._id)
      if (!claim && !aboard.has(resolved.bottle._id)) {
        backClaimsToAdd.push(row)
      }
    }
  }

  // 规范源单上的车辆字段
  if (after.vehicle_id !== vehicle._id || after.car_no !== tracking.plate) {
    await tx.collection('crm_sale_records').doc(saleId).update({
      vehicle_id: vehicle._id,
      car_no: tracking.plate
    })
    after.vehicle_id = vehicle._id
    after.car_no = tracking.plate
  }

  const at = Date.now()
  const key = hash(['web-fleet-backfill', vehicle._id, saleId]).slice(0, 32)
  const operator = `${saleDate}历史补录（${options.operatorName || after.created_by || '操作员'}）`
  let revision = head?.revision || 0
  const addedBatches = []
  let outBatch = null
  let backBatch = null

  if (loadList.length) {
    revision++
    const onboardAfterLoad = [...aboard.values(), ...loadList]
    const row = {
      _id: hash([key, 'load', revision]).slice(0, 32),
      vehicleId: vehicle._id,
      plate: tracking.plate,
      businessDate: saleDate,
      revision,
      at,
      direction: 'load',
      operator,
      actorId: 'approved-station-backfill',
      receiptCorrection: 'confirmed_station_backfill',
      correctionId: key,
      sourceSaleId: saleId,
      fingerprint: hash([key, 'load', loadList]),
      bottles: loadList,
      onboardBottles: onboardAfterLoad
    }
    await tx.collection(BATCHES).add(row)
    addedBatches.push(row)
    for (const item of loadFillConsumeKeys) {
      await tx.collection(CONTROL).add({ _id: item.key, bottleId: item.bottleId, vehicleId: vehicle._id, at })
    }
  }

  if (outList.length) {
    revision++
    for (const bid of onboardOutClaimsToDelete) {
      if ((await tx.collection(CLAIMS).doc(bid).remove()).deleted !== 1) refuse('钢瓶车上归属已变化，请重新核查')
      aboard.delete(bid)
    }
    outBatch = {
      _id: hash([key, 'sale_out', revision]).slice(0, 32),
      vehicleId: vehicle._id,
      plate: tracking.plate,
      businessDate: saleDate,
      revision,
      at,
      direction: 'sale_out',
      saleId,
      saleChannel: 'web',
      operator,
      actorId: 'approved-station-backfill',
      receiptCorrection: 'confirmed_station_backfill',
      correctionId: key,
      sourceSaleId: saleId,
      fingerprint: hash([key, 'sale_out', outList]),
      bottles: outList
    }
    await tx.collection(BATCHES).add(outBatch)
    addedBatches.push(outBatch)
  }

  if (backList.length) {
    revision++
    backBatch = {
      _id: hash([key, 'sale_back', revision]).slice(0, 32),
      vehicleId: vehicle._id,
      plate: tracking.plate,
      businessDate: saleDate,
      revision,
      at,
      direction: 'sale_back',
      saleId,
      saleChannel: 'web',
      operator,
      actorId: 'approved-station-backfill',
      receiptCorrection: 'confirmed_station_backfill',
      correctionId: key,
      sourceSaleId: saleId,
      fingerprint: hash([key, 'sale_back', backList]),
      bottles: backList
    }
    await tx.collection(BATCHES).add(backBatch)
    addedBatches.push(backBatch)

    if (autoUnloadBack) {
      revision++
      const unloadBatch = {
        _id: hash([key, 'unload', revision]).slice(0, 32),
        vehicleId: vehicle._id,
        plate: tracking.plate,
        businessDate: saleDate,
        revision,
        at,
        direction: 'unload',
        operator,
        actorId: 'approved-station-backfill',
        receiptCorrection: 'confirmed_station_backfill',
        correctionId: key,
        sourceSaleId: saleId,
        fingerprint: hash([key, 'unload', backList]),
        bottles: backList
      }
      await tx.collection(BATCHES).add(unloadBatch)
      addedBatches.push(unloadBatch)
    } else {
      for (const row of backClaimsToAdd) {
        await tx.collection(CLAIMS).add({ _id: row.id, no: row.no, vehicleId: vehicle._id, kind: 'empty' })
        aboard.set(row.id, row)
      }
    }
  }

  await tx.collection('crm_vehicles').doc(vehicle._id).update({
    updated_at: Math.max(at, Number(vehicle.updated_at || 0) + 1)
  })

  const posted = revision !== (head?.revision || 0)
  if (posted) {
    const snapshot = { revision, pilotHistory: true, bottles: [...aboard.values()] }
    if (head) await tx.collection(HEADS).doc(vehicle._id).update(snapshot)
    else await tx.collection(HEADS).add({ _id: vehicle._id, ...snapshot })
  }

  const approval = row => ({
    batchId: row._id,
    saleId,
    revision: row.revision,
    bottleIds: row.bottles.map(b => b.id)
  })
  const cfgPatch = {}
  if (outBatch) cfgPatch.confirmedReceiptOuts = [...(cfg.confirmedReceiptOuts || []), approval(outBatch)]
  if (backBatch) cfgPatch.confirmedReceiptBacks = [...(cfg.confirmedReceiptBacks || []), approval(backBatch)]
  if (Object.keys(cfgPatch).length) {
    await tx.collection(CONTROL).doc(cfgId).update(cfgPatch)
  }

  await tx.collection(CONTROL).add({
    _id: 'sale-' + saleId,
    vehicleId: vehicle._id,
    revision: cfg.revision,
    sharedFleetSale: true,
    posted
  })

  await tx.collection(LOGS).add({
    _id: key,
    created_at: at,
    action: 'vehicle_cargo_web_backfill',
    username: operator,
    detail: {
      vehicleId: vehicle._id,
      plate: tracking.plate,
      saleId,
      businessDate: saleDate,
      backfillLoad,
      autoUnloadBack,
      steps: addedBatches.map(r => ({ id: r._id, direction: r.direction, revision: r.revision, count: r.bottles.length }))
    }
  })

  return {
    vehicleId: vehicle._id,
    plate: tracking.plate,
    backfillLoad,
    autoUnloadBack,
    addedBatches
  }
}

module.exports = { previewFleetBackfill, applyFleetBackfill, resolveFleetTracking }
