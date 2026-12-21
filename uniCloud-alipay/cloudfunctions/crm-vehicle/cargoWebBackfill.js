'use strict'

const { createHash } = require('crypto')
const pilot = require('./vehicleCargoPilotLocal')
const bottleCycleStore = require('./bottleCycleStoreLocal')
const bottleCycleReplay = require('./bottleCycleReplayLocal')
const { EVENTS: CYCLE_EVENTS, CHANNELS: CYCLE_CHANNELS } = bottleCycleStore.core

const HEADS = 'crm_vehicle_cargo_heads'
const CLAIMS = 'crm_vehicle_cargo_bottles'
const BATCHES = 'crm_vehicle_cargo_batches'
const CONTROL = 'crm_vehicle_cargo_pilot'
const LOGS = 'crm_operation_logs'
const DISPATCH = '/pages/vehicle/dispatch'
const SALE_EDIT = '/pages/sale/edit'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const problem = (code, message) => Object.assign(new Error(message), { cargoCode: code })
const normNo = value => String(value ?? '').trim().toUpperCase().replace(/\s+/g, '')
const first = res => (Array.isArray(res?.data) ? res.data[0] : res?.data) || null
const one = async (db, table, id) => first(await db.collection(table).where({ _id: id }).limit(1).get())

function parseBottleNos(raw) {
  const tokens = Array.isArray(raw)
    ? raw.flatMap(item => String(item ?? '').split(/[\s,，、;；\n\r]+/))
    : String(raw ?? '').split(/[\s,，、;；\n\r]+/)
  const out = []
  const seen = new Set()
  for (const tok of tokens) {
    const no = normNo(tok)
    if (!no || seen.has(no)) continue
    seen.add(no)
    out.push(no)
  }
  return out
}

function canWebBackfill(user, acl) {
  if (!user || user.is_active === false || acl.isSafetyInspector(user)) return false
  if (user.role === 'pda_operator' || user.role_template === 'pda_operator') return false
  if (acl.isSuperAdmin(user)) return true
  return acl.hasPagePermission(user, DISPATCH, 'update') || acl.hasPagePermission(user, SALE_EDIT, 'create')
}

async function resolveBottleArchive(db, command, no) {
  const nums = /^\d+$/.test(no) ? [no, Number(no)] : [no]
  const list = (await db.collection('crm_bottles').where({ bottle_no: command.in(nums) }).limit(2).get()).data || []
  const archive = list[0]
  if (list.length !== 1 || !archive || normNo(archive.bottle_no) !== no) {
    return { ok: false, msg: `${no} 瓶档不存在或不唯一` }
  }
  if (archive.is_active === false) {
    return { ok: false, msg: `${no} 瓶档已停用` }
  }
  return { ok: true, archive }
}

async function inspectLoadBottle(db, command, vehicleId, aboard, archive, no) {
  const claim = await one(db, CLAIMS, archive._id)
  if (aboard.has(archive._id) || claim?.vehicleId === vehicleId) {
    return { ok: false, msg: `${no} 已在本车车上清单中` }
  }
  if (claim && claim.vehicleId !== vehicleId) {
    return { ok: false, msg: `${no} 当前占用在其他车辆车上` }
  }
  if (archive.current_customer_id || archive.status === 'at_customer') {
    return { ok: false, msg: `${no} 仍在客户处（${archive.current_customer_name || '客户'}），请先走销售回瓶` }
  }
  const nums = /^\d+$/.test(no) ? [no, Number(no)] : [no]
  const fills = (await db.collection('crm_fillings')
    .where({ bottle_no: command.in(nums) })
    .orderBy('created_at', 'desc')
    .limit(20)
    .get()).data || []
  const fill = fills.find(r => r.record_type !== 'return_reweigh')
  const unloaded = await one(db, CONTROL, 'unload-' + archive._id)
  if (!fill || !Number.isFinite(fill.created_at) || (unloaded && !(fill.created_at > unloaded.at))) {
    return { ok: false, msg: `${no} 没有可用于本次装车的站内灌装记录` }
  }
  const consumedKey = 'fill-' + fill._id
  if (await one(db, CONTROL, consumedKey)) {
    return { ok: false, msg: `${no} 的最近一次灌装（${fill.date || ''}）已经装过车` }
  }
  return {
    ok: true,
    detail: `在站已灌装（${fill.date || '近期'}），可补录装车`,
    fillId: fill._id,
    consumedKey
  }
}

async function inspectUnloadBottle(db, vehicleId, aboard, archive, no, direction, plate = '') {
  const onboard = aboard.get(archive._id)
  const claim = await one(db, CLAIMS, archive._id)
  if (!onboard || claim?.vehicleId !== vehicleId) {
    return { ok: false, msg: `${no} 当前不在本车车上清单中` }
  }
  const kind = onboard.kind || 'full'
  if (direction === 'unload_full') {
    if (kind !== 'full') {
      return { ok: false, msg: `${no} 当前在车上是空瓶，请走空瓶卸车` }
    }
    if (archive.current_customer_id || archive.status === 'at_customer') {
      return { ok: false, msg: `${no} 瓶档已在客户处（${archive.current_customer_name || '客户'}），不能按未售原重瓶退站` }
    }
    return { ok: true, detail: '本车未售原重瓶，可确认退回站内' }
  }
  const cycleHead = await bottleCycleStore.readBottleHead(db, archive._id)
  const missedUnload = bottleCycleStore.core.resolvePendingMissedUnload(cycleHead, vehicleId, plate)
  const cycleEmptyOnThisTruck = cycleHead?.bootstrap_complete === true
    && cycleHead.state === bottleCycleStore.core.STATES.ON_TRUCK_EMPTY
    && cycleHead.vehicle_id === vehicleId
  if (kind !== 'empty') {
    if (missedUnload) {
      return { ok: true, detail: '站内复秤台已直接收到该漏扫空瓶，可补录卸车并释放本车占用', missedUnload }
    }
    if (cycleEmptyOnThisTruck) {
      return { ok: true, detail: '本车已回收空瓶（闭环确认），可补录卸车', missedUnload: null }
    }
    return { ok: false, msg: `${no} 当前在车上是重瓶，请使用「原重瓶退站」通道` }
  }
  return { ok: true, detail: missedUnload ? '站内复秤台已收到该漏扫空瓶，补录卸车将归并历史证据' : '本车在途空瓶，可补录卸车', missedUnload }
}

async function inspectSaleMissingLoadBottle(db, command, vehicleId, sale, archive, no) {
  const claim = await one(db, CLAIMS, archive._id)
  if (claim && claim.vehicleId !== vehicleId && (claim.kind || 'full') === 'full') {
    return { ok: false, msg: `${no} 当前在其他车辆车上，无法补记本车装车出库` }
  }
  const nums = /^\d+$/.test(no) ? [no, Number(no)] : [no]
  const fills = (await db.collection('crm_fillings')
    .where({ bottle_no: command.in(nums) })
    .orderBy('created_at', 'desc')
    .limit(20)
    .get()).data || []
  const saleDate = String(sale.date || '')
  const saleCreatedAt = Number(sale.created_at || 0)
  // 匹配销售单创建前（或业务日期不晚于销售日）的最近一次有效站内灌装
  const fill = fills.find(r => {
    if (r.record_type === 'return_reweigh') return false
    if (saleCreatedAt && Number.isFinite(r.created_at) && r.created_at > saleCreatedAt) return false
    if (saleDate && r.date && String(r.date) > saleDate) return false
    return true
  })
  if (!fill) {
    return { ok: false, msg: `${no} 在 ${saleDate || '销售'} 前未找到站内灌装记录` }
  }
  const consumedKey = 'fill-' + fill._id
  const consumed = await one(db, CONTROL, consumedKey)
  if (consumed) {
    return { ok: false, msg: `${no} 的灌装记录（${fill.date || ''}）已被装车消费，请核对是否串车` }
  }
  return {
    ok: true,
    detail: `匹配到 ${fill.date || '站内'} 灌装记录，将原子补记装车 + 销售出库`,
    fillId: fill._id,
    consumedKey
  }
}

function createWebCargoBackfillService(db, acl) {
  const command = db.command

  async function preview(user, data = {}) {
    if (!canWebBackfill(user, acl)) throw problem(403, '没有电脑端补录车辆装卸的权限')
    const vehicleId = String(data.vehicleId || '').trim()
    const direction = data.direction
    if (!vehicleId) throw problem(400, '缺少车辆档案')
    if (!['load', 'unload', 'unload_full'].includes(direction)) throw problem(400, '装卸方向无效')
    const nos = parseBottleNos(data.bottleNos ?? data.bottlesText)
    if (!nos.length) throw problem(400, '请至少输入或勾选一只瓶号')
    if (nos.length > 60) throw problem(400, '单次最多补录 60 只气瓶')

    const vehicle = await one(db, 'crm_vehicles', vehicleId)
    if (!vehicle || vehicle.is_active === false || !vehicle.plate_no) throw problem(404, '车辆档案不存在或已停用')
    const head = await one(db, HEADS, vehicleId)
    const aboard = new Map((head?.bottles || []).map(row => [row.id, row]))

    const checks = []
    const blockReasons = []
    const projected = new Map(aboard)

    for (const no of nos) {
      const resolved = await resolveBottleArchive(db, command, no)
      if (!resolved.ok) {
        blockReasons.push(resolved.msg)
        checks.push({ no, ok: false, detail: resolved.msg })
        continue
      }
      const { archive } = resolved
      const res = direction === 'load'
        ? await inspectLoadBottle(db, command, vehicleId, aboard, archive, no)
        : await inspectUnloadBottle(db, vehicleId, aboard, archive, no, direction, vehicle.plate_no)
      if (!res.ok) {
        blockReasons.push(res.msg)
        checks.push({ id: archive._id, no, ok: false, detail: res.msg })
      } else {
        checks.push({ id: archive._id, no, ok: true, detail: res.detail })
        if (direction === 'load') projected.set(archive._id, { id: archive._id, no, kind: 'full' })
        else projected.delete(archive._id)
      }
    }

    const toSummary = map => {
      const list = [...map.values()]
      const full = list.filter(b => (b.kind || 'full') === 'full').length
      return { total: list.length, full, empty: list.length - full, bottles: list.map(b => ({ id: b.id, no: b.no, kind: b.kind || 'full' })) }
    }

    return {
      code: 0,
      data: {
        canCommit: blockReasons.length === 0,
        blockReasons,
        direction,
        vehicle: { id: vehicle._id, plate: vehicle.plate_no, revision: Number(head?.revision || 0) },
        checks,
        currentOnboard: toSummary(aboard),
        projectedOnboard: toSummary(projected)
      }
    }
  }

  async function submit(user, data = {}) {
    if (!canWebBackfill(user, acl)) throw problem(403, '没有电脑端补录车辆装卸的权限')
    const vehicleId = String(data.vehicleId || '').trim()
    const direction = data.direction
    const batchId = String(data.batchId || '').trim()
    const expectedRevision = data.revision
    if (!vehicleId || !['load', 'unload', 'unload_full'].includes(direction)) throw problem(400, '缺少车辆或装卸方向')
    if (!/^[a-zA-Z0-9_-]{12,96}$/.test(batchId)) throw problem(400, '缺少有效的操作批次号')
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw problem(400, '缺少车上清单版本号')
    const nos = parseBottleNos(data.bottleNos ?? data.bottlesText)
    if (!nos.length) throw problem(400, '请至少输入或勾选一只瓶号')
    if (nos.length > 60) throw problem(400, '单次最多补录 60 只气瓶')

    const key = digest(['web-cargo-backfill', user._id, batchId]).slice(0, 32)
    const fingerprint = digest(['web-cargo-backfill', vehicleId, direction, expectedRevision, nos])
    const existing = await one(db, BATCHES, key)
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw problem(409, '该批次号已用于另一份补录清单')
      return {
        code: 0,
        data: {
          id: existing._id,
          vehicleId: existing.vehicleId,
          plate: existing.plate,
          direction: existing.direction,
          revision: existing.revision,
          bottles: existing.bottles,
          replayed: true
        }
      }
    }

    const deadlineMs = bottleCycleReplay.createTxDeadlineMs()
    const tx = await db.startTransaction()
    try {
      const dup = await one(tx, BATCHES, key)
      if (dup) {
        await tx.rollback().catch(() => {})
        if (dup.fingerprint !== fingerprint) throw problem(409, '该批次号已用于另一份补录清单')
        return {
          code: 0,
          data: {
            id: dup._id,
            vehicleId: dup.vehicleId,
            plate: dup.plate,
            direction: dup.direction,
            revision: dup.revision,
            bottles: dup.bottles,
            replayed: true
          }
        }
      }

      const vehicle = await one(tx, 'crm_vehicles', vehicleId)
      if (!vehicle || vehicle.is_active === false || !vehicle.plate_no) throw problem(404, '车辆档案不存在或已停用')
      const head = await one(tx, HEADS, vehicleId)
      const currentRevision = Number(head?.revision || 0)
      if (currentRevision !== expectedRevision) {
        throw problem(409, '车上清单刚刚发生变化，请刷新后重新核查')
      }

      const aboard = new Map((head?.bottles || []).map(row => [row.id, row]))
      const rows = []
      const missedByBottleId = new Map()
      const consumedKeys = []
      const at = Date.now()

      for (const no of nos) {
        bottleCycleReplay.assertTxWithinBudget(deadlineMs, '电脑端车辆补录事务')
        const resolved = await resolveBottleArchive(tx, command, no)
        if (!resolved.ok) throw problem(422, resolved.msg)
        const { archive } = resolved
        if (direction === 'load') {
          const check = await inspectLoadBottle(tx, command, vehicleId, aboard, archive, no)
          if (!check.ok) throw problem(422, check.msg)
          const row = { id: archive._id, no, kind: 'full' }
          await tx.collection(CLAIMS).add({ _id: archive._id, no, vehicleId, kind: 'full' })
          await tx.collection(CONTROL).add({ _id: check.consumedKey, bottleId: archive._id, vehicleId, at })
          aboard.set(archive._id, row)
          rows.push(row)
          consumedKeys.push(check.consumedKey)
        } else {
          const check = await inspectUnloadBottle(tx, vehicleId, aboard, archive, no, direction, vehicle.plate_no)
          if (!check.ok) throw problem(422, check.msg)
          const del = await tx.collection(CLAIMS).doc(archive._id).remove()
          if (del.deleted !== 1) throw problem(409, `${no} 车上归属已变化，请刷新重试`)
          if (direction === 'unload_full') {
            // 原重瓶退回站内：释放本车近期灌装消费键（若有），不写 unload-<id> 以允许下次直接再装车
            const nums = /^\d+$/.test(no) ? [no, Number(no)] : [no]
            const fills = (await tx.collection('crm_fillings').where({ bottle_no: command.in(nums) }).orderBy('created_at', 'desc').limit(5).get()).data || []
            const fill = fills.find(r => r.record_type !== 'return_reweigh')
            if (fill) {
              const consumedKey = 'fill-' + fill._id
              const consumed = await one(tx, CONTROL, consumedKey)
              if (consumed && consumed.vehicleId === vehicleId) {
                await tx.collection(CONTROL).doc(consumedKey).remove().catch(() => {})
              }
            }
            aboard.delete(archive._id)
            rows.push({ id: archive._id, no, kind: 'full' })
          } else {
            // R5-02: For retroactive backfill of a missed unload already received by floor scale,
            // anchor unload gate at physical_arrived_at so subsequent fillings are NOT blocked on reload!
            const gateAt = Number(check.missedUnload?.physical_arrived_at) > 0
              ? Number(check.missedUnload.physical_arrived_at)
              : at
            const unloadKey = 'unload-' + archive._id
            const prevUnload = await one(tx, CONTROL, unloadKey)
            const unloadMark = { at: gateAt, recordedAt: at, vehicleId }
            if (prevUnload) await tx.collection(CONTROL).doc(unloadKey).update(unloadMark)
            else await tx.collection(CONTROL).add({ _id: unloadKey, ...unloadMark })
            if (check.missedUnload) missedByBottleId.set(archive._id, check.missedUnload)
            aboard.delete(archive._id)
            rows.push({ id: archive._id, no, kind: 'empty', ...(check.missedUnload ? { physicalAt: gateAt } : {}) })
          }
        }
      }

      const nextRevision = currentRevision + 1
      const actorName = user.nickname || user.username || user._id
      const operator = direction === 'unload_full' ? `电脑端原重瓶退站（${actorName}）` : `电脑端补录（${actorName}）`
      const onboardList = [...aboard.values()]
      const batchDoc = {
        _id: key,
        vehicleId,
        plate: vehicle.plate_no,
        direction: direction === 'unload_full' ? 'unload' : direction,
        revision: nextRevision,
        at,
        operator,
        actorId: 'approved-station-backfill',
        receiptCorrection: 'confirmed_station_backfill',
        correctionId: key,
        fingerprint,
        bottles: rows,
        ...(direction === 'load' ? { onboardBottles: onboardList } : {})
      }

      await tx.collection(BATCHES).add(batchDoc)
      const cycleEvents = rows.map(row => {
        const missed = missedByBottleId.get(row.id) || null
        return {
          type: direction === 'load'
            ? CYCLE_EVENTS.TRUCK_LOAD
            : direction === 'unload_full'
              ? CYCLE_EVENTS.TRUCK_UNLOAD_FULL
              : CYCLE_EVENTS.TRUCK_UNLOAD_EMPTY,
          bottle_id: row.id,
          bottle_no: row.no,
          vehicle_id: vehicleId,
          plate: vehicle.plate_no,
          source_type: 'vehicle_cargo',
          source_id: key,
          channel: CYCLE_CHANNELS.WEB_MANUAL,
          operator_id: user._id,
          operator_name: operator,
          at,
          ...(missed ? {
            retroactive_target_cycle_id: missed.cycle_id,
            physical_arrived_at: missed.physical_arrived_at
          } : {})
        }
      })
      await bottleCycleStore.applyEventsInTx(tx, cycleEvents, { command })
      const snapshot = { revision: nextRevision, pilotHistory: true, bottles: onboardList }
      if (head) await tx.collection(HEADS).doc(vehicleId).update(snapshot)
      else await tx.collection(HEADS).add({ _id: vehicleId, ...snapshot })
      await tx.collection('crm_vehicles').doc(vehicleId).update({
        updated_at: Math.max(at, Number(vehicle.updated_at || 0) + 1)
      })
      await tx.collection(LOGS).add({
        _id: key,
        created_at: at,
        user_id: user._id,
        username: user.username || '',
        role: user.role || '',
        action: direction === 'load' ? 'vehicle_cargo_web_load_backfill' : direction === 'unload_full' ? 'vehicle_cargo_web_unload_full_backfill' : 'vehicle_cargo_web_unload_backfill',
        detail: {
          vehicleId,
          plate: vehicle.plate_no,
          direction,
          revision: nextRevision,
          bottles: rows.map(r => r.no),
          consumedKeys,
          onboardCount: onboardList.length
        }
      })

      bottleCycleReplay.assertTxWithinBudget(deadlineMs, '电脑端车辆补录提交')
      await tx.commit()
      return {
        code: 0,
        data: {
          id: key,
          vehicleId,
          plate: vehicle.plate_no,
          direction,
          revision: nextRevision,
          bottles: rows,
          onboardBottles: onboardList
        }
      }
    } catch (error) {
      await tx.rollback().catch(() => {})
      throw error
    }
  }

  async function previewSaleLoadBackfill(user, data = {}) {
    if (!canWebBackfill(user, acl)) throw problem(403, '没有电脑端补录车辆装卸的权限')
    const vehicleId = String(data.vehicleId || '').trim()
    const saleId = String(data.saleId || '').trim()
    if (!vehicleId || !saleId) throw problem(400, '缺少车辆或销售单号')

    const vehicle = await one(db, 'crm_vehicles', vehicleId)
    if (!vehicle || vehicle.is_active === false || !vehicle.plate_no) throw problem(404, '车辆档案不存在或已停用')
    const sale = await one(db, 'crm_sale_records', saleId)
    if (!sale || sale.biz_mode !== 'bottle') throw problem(404, '未找到对应瓶装销售单')
    const matchesVehicle = sale.vehicle_id === vehicleId || normNo(sale.car_no) === normNo(vehicle.plate_no)
    if (!matchesVehicle) throw problem(400, '该销售单车辆与当前车辆不一致')

    const outNos = (sale.out_items || []).map(item => normNo(item.bottle_no)).filter(Boolean)
    if (!outNos.length) throw problem(400, '该销售单没有出瓶记录')

    const existingSaleBatches = await pilot.activeSaleBatches(db, command, saleId)
    const posted = new Set()
    for (const b of existingSaleBatches) {
      if (b.direction !== 'sale_out') continue
      for (const item of b.bottles || []) posted.add(normNo(item.no))
    }
    const missingNos = outNos.filter(no => !posted.has(no))
    const head = await one(db, HEADS, vehicleId)
    const aboardList = Array.isArray(head?.bottles) ? head.bottles : []
    const fullCount = aboardList.filter(b => (b.kind || 'full') === 'full').length
    const onboardSummary = { total: aboardList.length, full: fullCount, empty: aboardList.length - fullCount }

    if (!missingNos.length) {
      return {
        code: 0,
        data: {
          canCommit: false,
          blockReasons: ['该销售单的全部出瓶已匹配装车出库，无需重复补记'],
          direction: 'sale_load_out',
          sale: { id: sale._id, date: sale.date, customerName: sale.customer_name || '' },
          vehicle: { id: vehicle._id, plate: vehicle.plate_no, revision: Number(head?.revision || 0) },
          checks: [],
          currentOnboard: onboardSummary,
          projectedOnboard: onboardSummary
        }
      }
    }

    const checks = []
    const blockReasons = []
    for (const no of missingNos) {
      const resolved = await resolveBottleArchive(db, command, no)
      if (!resolved.ok) {
        blockReasons.push(resolved.msg)
        checks.push({ no, ok: false, detail: resolved.msg })
        continue
      }
      const res = await inspectSaleMissingLoadBottle(db, command, vehicleId, sale, resolved.archive, no)
      if (!res.ok) {
        blockReasons.push(res.msg)
        checks.push({ id: resolved.archive._id, no, ok: false, detail: res.msg })
      } else {
        checks.push({ id: resolved.archive._id, no, ok: true, detail: res.detail })
      }
    }

    return {
      code: 0,
      data: {
        canCommit: blockReasons.length === 0,
        blockReasons,
        direction: 'sale_load_out',
        sale: { id: sale._id, date: sale.date, customerName: sale.customer_name || '' },
        vehicle: { id: vehicle._id, plate: vehicle.plate_no, revision: Number(head?.revision || 0) },
        checks,
        currentOnboard: onboardSummary,
        projectedOnboard: onboardSummary
      }
    }
  }

  async function submitSaleLoadBackfill(user, data = {}) {
    if (!canWebBackfill(user, acl)) throw problem(403, '没有电脑端补录车辆装卸的权限')
    const vehicleId = String(data.vehicleId || '').trim()
    const saleId = String(data.saleId || '').trim()
    const batchId = String(data.batchId || '').trim()
    const expectedRevision = data.revision
    if (!vehicleId || !saleId) throw problem(400, '缺少车辆或销售单号')
    if (!/^[a-zA-Z0-9_-]{12,96}$/.test(batchId)) throw problem(400, '缺少有效的操作批次号')
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw problem(400, '缺少车上清单版本号')

    const batchKey = digest(['web-sale-load-backfill-batch', vehicleId, saleId, batchId]).slice(0, 32)
    const existingBatchLog = await one(db, LOGS, batchKey)
    if (existingBatchLog) {
      return {
        code: 0,
        data: {
          id: existingBatchLog.detail?.key || batchKey,
          loadId: existingBatchLog.detail?.loadId || '',
          outId: existingBatchLog.detail?.outId || '',
          vehicleId,
          saleId,
          replayed: true
        }
      }
    }

    const deadlineMs = bottleCycleReplay.createTxDeadlineMs()
    const tx = await db.startTransaction()
    try {
      const dupBatchLog = await one(tx, LOGS, batchKey)
      if (dupBatchLog) {
        await tx.rollback().catch(() => {})
        return {
          code: 0,
          data: {
            id: dupBatchLog.detail?.key || batchKey,
            loadId: dupBatchLog.detail?.loadId || '',
            outId: dupBatchLog.detail?.outId || '',
            vehicleId,
            saleId,
            replayed: true
          }
        }
      }

      const vehicle = await one(tx, 'crm_vehicles', vehicleId)
      if (!vehicle || vehicle.is_active === false || !vehicle.plate_no) throw problem(404, '车辆档案不存在或已停用')
      const cfgId = 'fleet-' + vehicleId
      const cfg = await one(tx, CONTROL, cfgId)
      if (!cfg || cfg.vehicleId !== vehicleId) throw problem(400, '未找到该车的五车配置')

      const sale = await one(tx, 'crm_sale_records', saleId)
      if (!sale || sale.biz_mode !== 'bottle') throw problem(404, '未找到对应瓶装销售单')
      const matchesVehicle = sale.vehicle_id === vehicleId || normNo(sale.car_no) === normNo(vehicle.plate_no)
      if (!matchesVehicle) throw problem(400, '该销售单车辆与当前车辆不一致')

      const head = await one(tx, HEADS, vehicleId)
      const currentRevision = Number(head?.revision || 0)
      if (currentRevision !== expectedRevision) throw problem(409, '车上清单刚刚发生变化，请刷新后重新核查')

      const existingSaleBatches = await pilot.activeSaleBatches(tx, command, saleId, deadlineMs)
      const posted = new Set()
      for (const b of existingSaleBatches) {
        if (b.direction !== 'sale_out') continue
        for (const item of b.bottles || []) posted.add(normNo(item.no))
      }
      const outNos = (sale.out_items || []).map(item => normNo(item.bottle_no)).filter(Boolean)
      const missingNos = outNos.filter(no => !posted.has(no))
      if (!missingNos.length) throw problem(409, '该销售单的全部出瓶已匹配装车出库，无需重复补记')

      const key = digest(['web-sale-load-backfill', vehicleId, saleId, [...missingNos].sort()]).slice(0, 32)
      const loadId = digest([key, 'load']).slice(0, 32)
      const outId = digest([key, 'sale_out']).slice(0, 32)
      const dupLoadBatch = await one(tx, BATCHES, loadId)
      if (dupLoadBatch) {
        await tx.rollback().catch(() => {})
        return { code: 0, data: { id: key, loadId, outId, vehicleId, saleId, replayed: true } }
      }

      const rows = []
      const consumedKeys = []
      const at = Date.now()
      for (const no of missingNos) {
        const resolved = await resolveBottleArchive(tx, command, no)
        if (!resolved.ok) throw problem(422, resolved.msg)
        const check = await inspectSaleMissingLoadBottle(tx, command, vehicleId, sale, resolved.archive, no)
        if (!check.ok) throw problem(422, check.msg)
        await tx.collection(CONTROL).add({ _id: check.consumedKey, bottleId: resolved.archive._id, vehicleId, at })
        rows.push({ id: resolved.archive._id, no, kind: 'full' })
        consumedKeys.push(check.consumedKey)
      }

      const aboardList = Array.isArray(head?.bottles) ? head.bottles : []
      const actorName = user.nickname || user.username || user._id
      const operator = `${sale.date || ''}补记装车出库（${actorName}）`
      const loadRev = currentRevision + 1
      const outRev = currentRevision + 2

      const loadBatch = {
        _id: loadId,
        vehicleId,
        plate: vehicle.plate_no,
        businessDate: sale.date || '',
        direction: 'load',
        revision: loadRev,
        at,
        operator,
        actorId: 'approved-station-backfill',
        receiptCorrection: 'confirmed_station_backfill',
        correctionId: key,
        sourceSaleId: saleId,
        fingerprint: digest([key, 'load', rows]),
        bottles: rows,
        onboardBottles: [...aboardList, ...rows]
      }
      const outBatch = {
        _id: outId,
        vehicleId,
        plate: vehicle.plate_no,
        businessDate: sale.date || '',
        direction: 'sale_out',
        saleId,
        saleChannel: 'web',
        revision: outRev,
        at,
        operator,
        actorId: 'approved-station-backfill',
        receiptCorrection: 'confirmed_station_backfill',
        correctionId: key,
        sourceSaleId: saleId,
        fingerprint: digest([key, 'sale_out', rows]),
        bottles: rows
      }

      await tx.collection(BATCHES).add(loadBatch)
      await tx.collection(BATCHES).add(outBatch)
      // Reconcile affected bottles cleanly so backfilled load + sale_out stay aligned with bottle cycle heads (R5-08: shared deadlineMs)
      for (const row of rows) {
        bottleCycleReplay.assertTxWithinBudget(deadlineMs, '补记装车出库闭环重放')
        const bDoc = await one(tx, 'crm_bottles', row.id)
        if (bDoc) await bottleCycleReplay.rebuildBottleCycleInTx(tx, command, bDoc, { nowMs: at, deadlineMs })
      }

      // 装车 + 出库相抵，车上当前余瓶保持不变
      const snapshot = { revision: outRev, pilotHistory: true, bottles: aboardList }
      if (head) await tx.collection(HEADS).doc(vehicleId).update(snapshot)
      else await tx.collection(HEADS).add({ _id: vehicleId, ...snapshot })

      await tx.collection(CONTROL).doc(cfgId).update({
        confirmedReceiptOuts: [
          ...(cfg.confirmedReceiptOuts || []),
          { batchId: outId, saleId, revision: outRev, bottleIds: rows.map(r => r.id) }
        ]
      })

      const saleLinkKey = 'sale-' + saleId
      const existingSaleLink = await one(tx, CONTROL, saleLinkKey)
      if (!existingSaleLink) {
        await tx.collection(CONTROL).add({
          _id: saleLinkKey,
          vehicleId,
          revision: cfg.revision,
          sharedFleetSale: true,
          posted: true
        })
      } else if (existingSaleLink.posted === false) {
        await tx.collection(CONTROL).doc(saleLinkKey).update({ posted: true })
      }

      await tx.collection('crm_vehicles').doc(vehicleId).update({
        updated_at: Math.max(at, Number(vehicle.updated_at || 0) + 1)
      })
      await tx.collection(LOGS).add({
        _id: batchKey,
        created_at: at,
        user_id: user._id,
        username: user.username || '',
        role: user.role || '',
        action: 'vehicle_cargo_web_sale_load_backfill',
        detail: {
          key,
          loadId,
          outId,
          vehicleId,
          plate: vehicle.plate_no,
          saleId,
          businessDate: sale.date || '',
          loadRevision: loadRev,
          outRevision: outRev,
          bottles: rows.map(r => r.no),
          consumedKeys
        }
      })

      bottleCycleReplay.assertTxWithinBudget(deadlineMs, '补记装车出库提交')
      await tx.commit()
      return {
        code: 0,
        data: {
          id: key,
          loadId,
          outId,
          vehicleId,
          plate: vehicle.plate_no,
          saleId,
          revision: outRev,
          bottles: rows
        }
      }
    } catch (error) {
      await tx.rollback().catch(() => {})
      throw error
    }
  }

  return async (user, action, data = {}) => {
    try {
      if (action === 'cargoWebBackfillPreview') return await preview(user, data)
      if (action === 'cargoWebBackfillSubmit') return await submit(user, data)
      if (action === 'cargoWebSaleLoadBackfillPreview') return await previewSaleLoadBackfill(user, data)
      if (action === 'cargoWebSaleLoadBackfillSubmit') return await submitSaleLoadBackfill(user, data)
      return { code: 400, msg: '未知电脑端装卸补录操作' }
    } catch (error) {
      if (error.cargoCode || error.cycleCode) return { code: error.cargoCode || error.cycleCode, msg: error.message }
      console.error('[vehicle-cargo-web-backfill]', action, error.code || error.name)
      return { code: 503, msg: '补录操作暂未确认，请刷新车上清单核实' }
    }
  }
}

module.exports = { createWebCargoBackfillService, parseBottleNos }
