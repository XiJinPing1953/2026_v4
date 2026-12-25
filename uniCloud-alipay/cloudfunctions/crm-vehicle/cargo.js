'use strict'

const pilot = require('./vehicleCargoPilotLocal')
const bottleCycleStore = require('./bottleCycleStoreLocal')
const bottleCycleReplay = require('./bottleCycleReplayLocal')
const { EVENTS: CYCLE_EVENTS, CHANNELS: CYCLE_CHANNELS, STATES: CYCLE_STATES, STATE_LABELS: CYCLE_STATE_LABELS } = bottleCycleStore.core
const { createHash } = require('crypto')
const bottleNoFilter = (db, no) => (/^\d+$/.test(no) ? db.command.in([no, Number(no)]) : no)
const returnStateKey = no => `ret_${createHash('sha256').update(`return-reweigh-state/1:${no}`).digest('hex').slice(0, 40)}`
const HEADS = 'crm_vehicle_cargo_heads'
const CLAIMS = 'crm_vehicle_cargo_bottles'
const BATCHES = 'crm_vehicle_cargo_batches'
const SALE = '/pages/pda/sale-create'
const LIST = '/pages/vehicle/list'
const DISPATCH = '/pages/vehicle/dispatch'
const SALE_EDIT = '/pages/sale/edit'
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const problem = (code, message) => Object.assign(new Error(message), { cargoCode: code })
const number = value => String(value ?? '').toUpperCase().replace(/\s+/g, '')
function first(result) {
  if (result?.data === undefined) throw Error('查询结果不完整')
  return Array.isArray(result.data) ? result.data[0] : result.data
}
async function updateOne(tx, table, id, patch) {
  const result = await tx.collection(table).doc(id).update(patch)
  if (result.updated !== 1) throw Error('WriteConflict: record changed')
}
const one = async (db, table, id) => first(await db.collection(table).where({ _id: id }).limit(1).get())
const readDoc = async (tx, table, id) => first(await tx.collection(table).doc(id).get())
const publicBatch = ({ _id, vehicleId, plate, direction, revision, at, operator, bottles, reversalOfDirection, reversedBatchId }) =>
  ({ id: _id, vehicleId, plate, direction, revision, at, operator, bottles,
    ...(direction === 'sale_reversal' ? { reversalOfDirection, reversedBatchId } : {}) })

// Only the load-time bottle identity and its recorded state belong on a vehicle slip.
function inventoryRow({ id, no, kind }) {
  return kind ? { id, no, kind } : { id, no }
}

// Rebuild the phone list at the requested station revision. Old onboardBottles
// snapshots also contain office sales. They cannot serve as phone checkpoints.
async function phoneInventory(db, vehicleId, revision, asOf, fleet) {
  const cmd = db.command
  const incomplete = () => problem(409, '该时点的手机原单未核实，无法生成清单')
  async function pages(table, filter, fields) {
    const rows = []
    let cursor = ''
    for (;;) {
      const where = cursor ? cmd.and([filter, { _id: cmd.gt(cursor) }]) : filter
      const page = (await db.collection(table).where(where).field(fields).orderBy('_id', 'asc').limit(50).get()).data
      if (!Array.isArray(page)) throw incomplete()
      for (const row of page) {
        if (!row._id || row._id <= cursor) throw incomplete()
        cursor = row._id
        rows.push(row)
      }
      if (page.length < 50) return rows
    }
  }
  const station = [], drivers = new Map(), posted = new Map(), firstPosted = new Map(), active = new Map()
  const postingKey = (saleId, direction, bottleId) => JSON.stringify([saleId, direction, bottleId])
  function rememberPosting(row) {
    if (!row.saleId || !row.bottles?.length || !Array.isArray(row.bottles)) throw incomplete()
    if (row.direction === 'sale_reversal') {
      const original = active.get(row.reversedBatchId)
      if (!pilot.validReversal(original, row)) throw incomplete()
      for (const b of original.bottles) posted.delete(postingKey(row.saleId, original.direction, b.id))
      active.delete(original._id)
      return
    }
    if (!['sale_out','sale_back'].includes(row.direction)) return
    for (const bottle of row.bottles) {
      const key = postingKey(row.saleId, row.direction, bottle.id)
      if (posted.has(key)) throw incomplete()
      const info = { revision:row.revision, at:row.at }
      posted.set(key, info)
      if (!firstPosted.has(key)) firstPosted.set(key, info)
    }
    active.set(row._id, row)
  }
  // Replay only explicitly confirmed office lines at their original truck revision.
  const corrections = new Map()
  for (const [entries, direction] of [[fleet.confirmedReceiptOuts, 'sale_out'], [fleet.confirmedReceiptBacks, 'sale_back']]) {
    for (const entry of entries || []) {
      if (corrections.has(entry.revision)) throw incomplete()
      corrections.set(entry.revision, { entry, direction })
    }
  }
  // A slip issued before a vehicle reassignment retains the sale postings in force when it was printed.
  const transfers = new Map()
  async function originalTransferPosting(row) {
    if (!row.correctionId || !row.reassignedVehicleId || row.reassignedVehicleId === vehicleId) throw incomplete()
    if (!transfers.has(row.correctionId)) {
      const log = first(await db.collection('crm_operation_logs').where({ _id:row.correctionId })
        .field({ action:true, created_at:true, 'detail.key':true, 'detail.originalPostings':true,
          'detail.originalSaleVehicles':true, 'detail.newPostings':true }).limit(1).get())
      if (log?.action !== 'confirmed_sale_vehicle_reassignment_and_stocktake' ||
          log.detail?.key !== row.correctionId || !Number.isFinite(log.created_at)) throw incomplete()
      transfers.set(row.correctionId, log)
    }
    const log = transfers.get(row.correctionId)
    if (asOf >= log.created_at) return null
    const detail = log.detail
    const original = detail.originalPostings?.find(p => p._id === row._id)
    if (original?.vehicleId !== vehicleId || original.revision !== row.revision || original.at !== row.at ||
        !['sale_out','sale_back'].includes(original.direction) ||
        !detail.originalSaleVehicles?.some(s => s._id === original.saleId && s.vehicle_id === vehicleId) ||
        !detail.newPostings?.some(([source, copy]) => source === row._id && copy) ||
        !Array.isArray(original.bottles) || !original.bottles.length ||
        !Array.isArray(row.bottles) || row.bottles.length !== original.bottles.length ||
        original.bottles.some((b,i) => b.id !== row.bottles[i].id || b.no !== row.bottles[i].no ||
          b.kind !== row.bottles[i].kind || b.kind !== (original.direction === 'sale_out' ? 'full' : 'empty'))) throw incomplete()
    return original
  }
  let readRevision = 0
  while (readRevision < revision) {
    const count = Math.min(100, revision - readRevision)
    const rows = (await db.collection(BATCHES).where({ vehicleId, revision: cmd.gt(readRevision) })
      .field({ _id:true, vehicleId:true, revision:true, direction:true, reversalOfDirection:true, reversedBatchId:true, at:true, bottles:true, actorId:true, phoneStation:true, saleId:true, saleChannel:true, receiptCorrection:true, correctionId:true, reassignedVehicleId:true, receiptUnloadAdjustment:true })
      .orderBy('revision','asc').limit(count).get()).data
    if (rows?.length !== count) throw incomplete()
    for (const row of rows) {
      if (row.revision !== ++readRevision || !Number.isFinite(row.at)) throw incomplete()
      const correction = corrections.get(row.revision)
      if (correction) {
        const { entry, direction } = correction
        if (row._id !== entry.batchId || row.saleId !== entry.saleId || row.direction !== direction) throw incomplete()
        const kind = direction === 'sale_out' ? 'full' : 'empty'
        const ids = new Set(entry.bottleIds)
        const bottles = row.bottles.filter(b => ids.has(b.id) && b.kind === kind)
        if (!ids.size || bottles.length !== ids.size) throw incomplete()
        station.push({ ...row, bottles })
      }
      if (row.direction === 'sale_out' || row.direction === 'sale_back') {
        // New shared sales replay their committed truck movements from either channel.
        // Older office batches only replay when explicitly reconciled.
        if (['web', 'phone'].includes(row.saleChannel) && !correction) station.push(row)
        rememberPosting(row)
        continue
      }
      if (row.direction === 'sale_reversal') {
        rememberPosting(row)
        if (['web', 'phone'].includes(row.saleChannel)) station.push(row)
        continue
      }
      if (row.direction === 'claim_release') {
        // A confirmed stock correction applies from its own revision. Legacy claim cleanup has no receipt effect.
        if (row.receiptCorrection === 'sale_vehicle_reassigned') {
          const original = await originalTransferPosting(row)
          if (original) station.push(original)
        } else if (row.receiptCorrection === 'release_sold_full') {
          if (!Array.isArray(row.bottles) || !row.bottles.length || row.bottles.some(b => b.kind !== 'full')) throw incomplete()
          station.push(row)
        }
        continue
      }
      if (!['load','unload'].includes(row.direction) || !Array.isArray(row.bottles) || !row.bottles.length) throw incomplete()
      // Explicitly attested station backfills have their own operator and source on the slip.
      const confirmedBackfill = row.actorId === 'approved-station-backfill' && row.receiptCorrection === 'confirmed_station_backfill'
      if (!row.phoneStation && !confirmedBackfill) {
        if (row.direction === 'unload' && row.actorId === fleet.changedBy && row.at === fleet.changedAt) {
          station.push({ at:row.at, direction:'reset', bottles:[] })
          continue
        }
        if (row.actorId === 'codex-cargo-maintenance') continue // authorised office opening load
        if (!drivers.has(row.actorId)) drivers.set(row.actorId, await one(db, 'crm_users', row.actorId))
        if (drivers.get(row.actorId)?.role !== 'pda_operator') throw incomplete()
      }
      station.push(row)
    }
  }
  const switches = await pages('crm_vehicle_cargo_pilot', { vehicleId, changedAt:cmd.lt(fleet.changedAt) }, { changedAt:true })
  const start = Math.min(fleet.changedAt, ...switches.filter(r => r._id.startsWith('switch-')).map(r => r.changedAt))
  const events = [...station]
  const fields = { created_at:true, created_by:true, vehicle_id:true, source:true, mobile_create_operation_key:true,
    web_save_operation_key:true, pda_append_revision:true, out_items:true, back_items:true }
  const range = { vehicle_id:vehicleId, source:'mobile-sale-v1', created_at:cmd.gte(start) }
  const sales = start <= asOf ? await pages('crm_sale_records', cmd.and([range, { created_at:cmd.lte(asOf) }]), fields) : []
  // An authorised reassignment may attach an earlier posting to a later original sale.
  const seen = new Set(sales.map(r => r._id))
  const missing = [...new Set([...active.values()].map(b => b.saleId))].filter(id => !seen.has(id))
  for (let i = 0; i < missing.length; i += 8) {
    const records = await Promise.all(missing.slice(i,i+8).map(async id =>
      first(await db.collection('crm_sale_records').where({ _id:id }).field(fields).limit(1).get())))
    for (const [j, record] of records.entries()) {
      if (record) {
        if (record.source === 'mobile-sale-v1' && record.vehicle_id === vehicleId) sales.push(record)
        continue
      }
      // A later cancellation proves why the source vanished. Do not apply it to the earlier slip.
      const saleId = missing[i + j]
      const future = await pages(BATCHES, { vehicleId, saleId, direction:'sale_reversal', revision:cmd.gt(revision) },
        { vehicleId:true, saleId:true, revision:true, reversedBatchId:true, reversalOfDirection:true, bottles:true })
      for (const batch of active.values()) {
        if (batch.saleId !== saleId) continue
        const matches = future.filter(r => r.reversedBatchId === batch._id)
        if (matches.length !== 1 || !pilot.validReversal(batch, matches[0])) throw incomplete()
        // Legacy pre-shared mobile sale batches lack saleChannel so they were not added to station above.
        // Once the source sale is deleted, replay the verified historical batch directly at its original revision.
        if (!['web', 'phone'].includes(batch.saleChannel) && !corrections.has(batch.revision)) events.push(batch)
      }
    }
  }
  // A sale request can start before a load and commit after it. For posted bottles
  // the truck's committed revision determines which side of the load they belong on.
  for (let i = 0; i < sales.length; i += 25) {
    const later = await pages(BATCHES, { vehicleId, revision:cmd.gt(revision), saleId:cmd.in(sales.slice(i,i+25).map(r => r._id)) },
      { vehicleId:true, saleId:true, direction:true, revision:true, at:true, bottles:true, reversedBatchId:true, reversalOfDirection:true })
    for (const row of later.sort((a,b) => a.revision - b.revision)) rememberPosting(row)
  }
  function saleEvent(id, after, before, at) {
    for (const [field, direction] of [['out_items','sale_out'], ['back_items','sale_back']]) {
      const old = new Set((before?.[field] || []).map(b => b.bottle_id))
      const added = (after[field] || []).filter(b => !old.has(b.bottle_id))
      if (!added.length) continue
      if (added.some(b => !b.bottle_id || !b.bottle_no || (!['ble_scale','filling_reweigh'].includes(b.weight_source) &&
        !(direction === 'sale_back' && b.deferred_back_weigh === true && b.weight_source === 'deferred_back_scan')))) throw incomplete()
      for (const b of added) {
        const post = firstPosted.get(postingKey(id, direction, b.bottle_id))
        if (post ? post.revision > revision : at < start || at > asOf) continue
        events.push({ at:post?.at ?? at, revision:post?.revision ?? 0, direction, bottles:[{ id:b.bottle_id, no:number(b.bottle_no) }] })
      }
    }
  }
  // Limit concurrent point reads, including the sale receipt and any edits to the original.
  for (let offset = 0; offset < sales.length; offset += 8) {
    const groups = await Promise.all(sales.slice(offset, offset + 8).map(async sale => {
      if (!sale.mobile_create_operation_key) return []
      const link = await one(db, 'crm_vehicle_cargo_pilot', 'sale-' + sale._id)
      if (link?.sharedFleetSale) return []
      const op = await one(db, 'crm_mobile_sale_operations', sale.mobile_create_operation_key)
      if (!op || op.sale_id !== sale._id || op.created_by !== sale.created_by || !Number.isFinite(op.created_at)) throw incomplete()
      const changes = sale.web_save_operation_key || sale.pda_append_revision
        ? await pages('crm_web_sale_operations', { sale_id:sale._id }, { save_action:true, created_at:true, before:true, after:true }) : []
      if (sale.web_save_operation_key && !changes.some(r => r._id === sale.web_save_operation_key)) throw incomplete()
      changes.sort((a,b) => a.created_at - b.created_at || a._id.localeCompare(b._id))
      const original = changes.length ? changes[0].before : sale
      if (!original || original.mobile_create_operation_key !== op._id || original.vehicle_id !== vehicleId) throw incomplete()
      const originalRows = [...(original.out_items || []), ...(original.back_items || [])]
      if (originalRows.some(b => b.weight_source === 'web_ble')) return []
      const appends = changes.filter(r => r.save_action === 'appendMobileV1')
      if (appends.length !== (sale.pda_append_revision || 0)) throw incomplete()
      return [{ id:sale._id, after:original, at:op.created_at }, ...appends.map(r => ({ id:sale._id, before:r.before, after:r.after, at:r.created_at }))]
    }))
    for (const group of groups) for (const change of group) {
      saleEvent(change.id, change.after, change.before, change.at)
    }
  }
  const aboard = new Map()
  for (const event of events.sort((a,b) => a.at - b.at || (a.revision || 0) - (b.revision || 0))) {
    if (event.direction === 'reset') aboard.clear()
    const adjustment = event.receiptUnloadAdjustment
    if (adjustment) {
      if (event.direction !== 'load' || !Array.isArray(adjustment.beforeLoadIds)) throw incomplete()
      for (const id of adjustment.beforeLoadIds) {
        if (aboard.get(id)?.kind !== 'empty') throw incomplete()
        aboard.delete(id)
      }
    }
    for (const row of event.bottles) {
      if (!row.id || !row.no) throw incomplete()
      if (event.direction === 'load') {
        aboard.delete(row.id)
        aboard.set(row.id, inventoryRow(row))
      } else if (event.direction === 'unload') aboard.delete(row.id)
      else if (event.direction === 'sale_reversal') {
        if (event.reversalOfDirection === 'sale_out') {
          aboard.set(row.id, inventoryRow(row))
        } else if (event.reversalOfDirection === 'sale_back') {
          aboard.delete(row.id)
        }
      } else if (event.direction === 'sale_out' || event.direction === 'claim_release') {
        const curKind = aboard.get(row.id)?.kind || 'full'
        if (curKind === 'full' || (event.direction === 'sale_out' && row.kind === 'empty' && curKind === 'empty')) {
          aboard.delete(row.id)
        }
      } else if (!aboard.has(row.id)) aboard.set(row.id, { id:row.id, no:row.no, kind:'empty' })
    }
  }
  return [...aboard.values()]
}

function packet(data) {
  if (!['load', 'unload'].includes(data.direction) || !Number.isSafeInteger(data.revision) || data.revision < 0 ||
      !Array.isArray(data.bottles) || !data.bottles.length) throw problem(400, '请核对本批瓶号与车上清单')
  const byId = new Map()
  for (const row of data.bottles) {
    const no = number(row?.no)
    if (!row || typeof row.id !== 'string' || !row.id || !no) throw problem(400, '钢瓶档案不完整，请重新扫码')
    if (byId.has(row.id) && byId.get(row.id) !== no) throw problem(400, '同一档案匹配到不同瓶号，请重新扫码')
    byId.set(row.id, no)
  }
  return { vehicleId: data.vehicleId, direction: data.direction, revision: data.revision,
    ...(data.pilotRevision != null ? { pilotRevision: data.pilotRevision } : {}),
    bottles: [...byId].map(([id, no]) => ({ id, no })) }
}

function createCargoService(db, acl) {
  function isDriver(user) {
    return user?.role === 'pda_operator' && (!user.role_template || user.role_template === 'pda_operator') &&
      acl.hasPagePermission(user, SALE, 'view') && acl.hasPagePermission(user, SALE, 'create')
  }
  function bound(user, id) {
    if (!isDriver(user) || !id || user.mobile_sale_defaults?.vehicle_id !== id) throw problem(403, '请使用本车的车辆账号')
    const pending = user.mobile_sale_pending_vehicle
    if (pending?.apply_by > 0 && pending.apply_by <= Date.now()) throw problem(409, '车辆绑定待更新，请先同步账号车辆')
  }
  function replay(row, fingerprint) {
    if (row.fingerprint !== fingerprint) throw problem(409, '该操作号已用于另一份清单')
    if (row.rejection) return { code: 422, msg: row.rejection, rejected: true }
    return { code: 0, data: publicBatch(row) }
  }
  // Record a definitive business rejection under the same unique operation key.
  // A delayed copy of a rejected request cannot become a fresh load after a later unload.
  async function rejectOnce(base, error) {
    // Only committed movements participate in the unique (vehicleId, revision) index.
    const rejected = { _id: base._id, fingerprint: base.fingerprint, actorId: base.actorId, at: base.at, rejection: error.message }
    try { await db.collection(BATCHES).add(rejected) } catch (writeError) {
      const winner = await one(db, BATCHES, base._id)
      if (!winner) throw writeError
      return replay(winner, base.fingerprint)
    }
    return replay(rejected, base.fingerprint)
  }
  async function assertLoadableFilling(database, bottle) {
    const no = number(bottle.bottle_no)
    const policy = await bottleCycleStore.readPolicy(database)
    if (bottleCycleStore.core.isTemporaryBypassBottle(policy, no)) {
      return { fillingId: '', temporaryBypass: true }
    }
    const cycleHead = await bottleCycleStore.readBottleHead(database, bottle._id)
    const retHead = await one(database, 'crm_return_reweigh_state', returnStateKey(no))
    const cycleSupersedesReturn = cycleHead?.state === CYCLE_STATES.AT_STATION_FULL
      && Number(cycleHead.last_event_at || 0) > Number(retHead?.updated_at || retHead?.measured_at || 0)
    if (retHead && retHead.record_id && !retHead.consumed_filling_id && !cycleSupersedesReturn) {
      throw problem(422, `${no} 已完成回瓶复秤但尚未做灌装复秤，禁止装车`)
    }
    const enforceFull = policy.mode === 'enforced' || cycleHead?.bootstrap_complete === true
    if (!enforceFull) return { fillingId: '' }
    if (!cycleHead || cycleHead.state !== CYCLE_STATES.AT_STATION_FULL) {
      if (cycleHead?.state === CYCLE_STATES.ON_TRUCK_FULL) {
        throw problem(422, `${no} 已装在 ${cycleHead.plate || '其他车辆'} 车上，不能重复装车`)
      }
      const label = CYCLE_STATE_LABELS[cycleHead?.state] || '未完成灌装复秤'
      throw problem(422, `${no} 当前状态为「${label}」，未完成本轮灌装复秤，禁止装车`)
    }
    if (cycleHead.filling_id) {
      const fill = await one(database, 'crm_fillings', cycleHead.filling_id)
      if (fill && fill.consistency_status && fill.consistency_status !== 'complete') {
        throw problem(422, `${no} 最新灌装复秤仍在处理中，请稍后再装车`)
      }
      return { fillingId: cycleHead.filling_id }
    }
    return { fillingId: '' }
  }
  async function loadPrecheck(user, data) {
    bound(user, data.vehicleId)
    const bottleId = typeof data.bottleId === 'string' ? data.bottleId.trim() : ''
    const no = number(data.bottleNo)
    if (!bottleId || !no) throw problem(400, '钢瓶档案不完整，请重新扫码')
    const nums = /^\d+$/.test(no) ? [no, Number(no)] : [no]
    const archives = (await db.collection('crm_bottles').where(db.command.or([
      { _id: bottleId }, { bottle_no: db.command.in(nums) }
    ])).field({ bottle_no: true, is_active: true, tare_weight: true }).limit(2).get()).data
    if (!Array.isArray(archives) || archives.length !== 1 || archives[0]._id !== bottleId || number(archives[0].bottle_no) !== no) {
      throw problem(422, `${no} 档案已变化、重复或不可用，请核对后重扫`)
    }
    const bottle = archives[0]
    if (bottle.is_active === false || /^(?:0+$|TRUCK-|PDA-SCALE-)/.test(no)) {
      throw problem(422, `${no} 钢瓶已停用或不可装车`)
    }
    const claim = await one(db, CLAIMS, bottle._id)
    if (claim) {
      if (claim.vehicleId !== data.vehicleId) throw problem(422, `${no} 在其他车辆上，请先由原车卸车`)
      throw problem(422, `${no} 已在本车`)
    }
    const checked = await assertLoadableFilling(db, bottle)
    return { ok: true, id: bottle._id, no, fillingId: checked.fillingId || '' }
  }
  async function checkBottles(tx, input, aboard, trial, plate = '') {
    const rows = []
    const meta = new Map()
    const loading = input.direction === 'load'
    for (let offset = 0; offset < input.bottles.length; offset += 40) {
      const group = input.bottles.slice(offset, offset + 40)
      const ids = group.map(row => row.id)
      const numbers = group.flatMap(({ no }) => /^\d+$/.test(no) ? [no, Number(no)] : [no])
      const archives = (await tx.collection('crm_bottles').where(db.command.or([
        { _id: db.command.in(ids) }, { bottle_no: db.command.in(numbers) }
      ])).field({ bottle_no: true, is_active: true, current_customer_id: true, status: true, tare_weight: true, updated_at: true }).limit(group.length + 1).get()).data
      const claims = (await tx.collection(CLAIMS).where({ _id: db.command.in(ids) }).limit(group.length).get()).data
      if (!Array.isArray(archives) || !Array.isArray(claims)) throw Error('钢瓶档案读取不完整')
      if (archives.length > group.length) throw problem(422, '瓶号匹配到多个档案，请核对后重扫')
      for (const row of group) {
        const matches = archives.filter(doc => number(doc.bottle_no) === row.no)
        const bottle = matches[0]
        if (matches.length !== 1 || bottle._id !== row.id || /^(?:0+$|TRUCK-|PDA-SCALE-)/.test(row.no) ||
            (loading && bottle.is_active === false)) throw problem(422, row.no + ' 档案已变化、重复或不可用，请核对后重扫')
        const claim = claims.find(doc => doc._id === row.id)
        if (claim && claim.vehicleId !== input.vehicleId) throw problem(422, row.no + ' 在其他车辆上，请先由原车卸车')
        if (!!claim !== aboard.has(row.id)) throw Error('车上清单与归属不一致')
        if (loading === !!claim) throw problem(422, row.no + (loading ? ' 已在本车' : ' 不在本车') + '，请核对本批清单')
        if (trial && claim && claim.pilotRevision !== trial.revision) throw problem(422, row.no + ' 与当前试点不符')
        if (loading) {
          await assertLoadableFilling(tx, bottle)
        }
        let missedUnload = null
        if (!loading) {
          const cycleHead = await bottleCycleStore.readBottleHead(tx, row.id)
          missedUnload = bottleCycleStore.core.resolvePendingMissedUnload(cycleHead, input.vehicleId, plate)
        }
        meta.set(row.id, { tare_weight: bottle.tare_weight ?? null, missedUnload })
        rows.push(trial
          ? await pilot.stationRow(tx, db.command, input.direction, row, bottle, aboard.get(row.id), trial, {
            missedUnloadAt: missedUnload ? missedUnload.physical_arrived_at : 0
          })
          : row)
      }
    }
    return { rows, meta }
  }
  async function save(user, data, resultOnly) {
    bound(user, data.vehicleId)
    if (typeof data.operationId !== 'string' || !/^[a-zA-Z0-9_-]{12,96}$/.test(data.operationId)) throw problem(400, '无效操作号')
    const input = packet(data)
    // Old receipts fingerprinted the bottle set in ID order. Keep that key for retries,
    // while the batch and vehicle inventory retain the operator's entry order.
    const byId = input.bottles.slice().sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    if (data.bottleOrder !== 'scan') input.bottles = byId
    const base = { _id: digest([user._id, data.operationId]).slice(0, 32), vehicleId: input.vehicleId,
      fingerprint: digest({ ...input, bottles: byId }), actorId: user._id, at: Date.now() }
    for (let attempt = 0; attempt < 3; attempt++) {
      const prior = await one(db, BATCHES, base._id)
      if (prior) return replay(prior, base.fingerprint)
      if (resultOnly) return { code: 404, msg: '尚未查到本批回执，可按原单重试' }
      const deadlineMs = bottleCycleReplay.createTxDeadlineMs()
      const tx = await db.startTransaction()
      try {
        const actor = await readDoc(tx, 'crm_users', user._id)
        if (!actor || actor.token !== user.token || actor.is_active === false) throw problem(403, '账号已变化')
        bound(actor, input.vehicleId)
        const vehicle = await readDoc(tx, 'crm_vehicles', input.vehicleId)
        if (!vehicle || vehicle.is_active === false || !vehicle.plate_no || vehicle.plate_no !== actor.mobile_sale_defaults.vehicle_no)
          throw problem(422, '车辆已停用或绑定已变化，请核对档案')
        const head = await one(tx, HEADS, input.vehicleId)
        if ((head?.revision ?? 0) !== input.revision) throw problem(422, '车上清单已有变化，请核对后再次提交')
        const aboard = new Map((head ? head.bottles : []).map(row => [row.id, row]))
        const control = await pilot.scope(tx)
        const trial = control.vehicleId === vehicle._id ? control : null
        if ((input.pilotRevision || 0) !== (trial?.revision || 0)) throw problem(422, '试点车辆已切换，请刷新本车清单')
        const { rows, meta } = await checkBottles(tx, input, aboard, trial, vehicle.plate_no)
        // Rebinding and a submission must contend on the same authenticated account.
        await updateOne(tx, 'crm_users', actor._id, { updated_at: Math.max(Date.now(), Number(actor.updated_at || 0) + 1) })
        await updateOne(tx, 'crm_vehicles', vehicle._id, { updated_at: Math.max(Date.now(), Number(vehicle.updated_at || 0) + 1) })
        const batch = { ...base, phoneStation: true, at: Date.now(), direction: input.direction, plate: vehicle.plate_no,
          operator: actor.nickname || actor.username || actor._id, revision: input.revision + 1, bottles: rows }
        const unloadKinds = {}
        const cycleEvents = []
        for (const row of rows) {
          if (input.direction === 'load') {
            await tx.collection(CLAIMS).add({ _id: row.id, vehicleId: vehicle._id,
              ...(trial ? { kind: row.kind, no: row.no, pilotRevision: trial.revision } : {}) })
            aboard.set(row.id, row)
            cycleEvents.push({
              type: CYCLE_EVENTS.TRUCK_LOAD,
              bottle_id: row.id,
              bottle_no: row.no,
              tare_weight: meta.get(row.id)?.tare_weight ?? null,
              vehicle_id: vehicle._id,
              plate: vehicle.plate_no,
              filling_id: row.fillingId || '',
              source_type: 'vehicle_cargo',
              source_id: batch._id,
              channel: CYCLE_CHANNELS.PDA_CARGO,
              operator_id: actor._id,
              operator_name: batch.operator,
              at: batch.at
            })
          } else {
            const original = aboard.get(row.id)
            const rowMeta = meta.get(row.id) || {}
            const missedUnload = rowMeta.missedUnload || null
            let isEmptyUnload = trial ? row.kind === 'empty' : original?.kind === 'empty'
            let missedUnloadAt = missedUnload ? Number(missedUnload.physical_arrived_at || 0) : 0
            if (missedUnloadAt > 0) {
              isEmptyUnload = true
            } else if (!trial && !isEmptyUnload) {
              // Non-fleet vehicles do not update vehicle cargo heads during sale; consult verified cycle head under enforced/cutover to distinguish returned empties (R5-02).
              const cyclePolicy = await bottleCycleStore.readPolicy(tx)
              if (cyclePolicy.mode === 'enforced' && cyclePolicy.cutoff_day) {
                const cycleHead = await bottleCycleStore.readBottleHead(tx, row.id)
                const sameVehicle = !cycleHead?.vehicle_id || cycleHead.vehicle_id === vehicle._id
                if (cycleHead?.bootstrap_complete === true && cycleHead.state === bottleCycleStore.core.STATES.ON_TRUCK_EMPTY && sameVehicle) {
                  isEmptyUnload = true
                }
              }
            }
            // Persist final determined full/empty kind without altering legacy batch.bottles item shape.
            unloadKinds[row.id] = isEmptyUnload ? 'empty' : 'full'
            if (!trial && ((original?.kind === 'empty' && original.saleId) || missedUnloadAt > 0)) {
              if (original?.saleId) row.saleId = original.saleId
              if (missedUnloadAt > 0) row.physicalAt = missedUnloadAt
              const key = 'unload-' + row.id
              const mark = missedUnloadAt > 0
                ? { at: missedUnloadAt, recordedAt: batch.at, receivedFrom: original?.saleId || '', vehicleId: vehicle._id }
                : { at: batch.at, receivedFrom: original.saleId, vehicleId: vehicle._id }
              const controlTable = 'crm_vehicle_cargo_pilot'
              if (await one(tx, controlTable, key)) await tx.collection(controlTable).doc(key).update(mark)
              else await tx.collection(controlTable).add({ _id: key, ...mark })
            }
            const removed = await tx.collection(CLAIMS).doc(row.id).remove()
            if (removed.deleted !== 1) throw Error('瓶归属正在变化')
            aboard.delete(row.id)
            cycleEvents.push({
              type: isEmptyUnload ? CYCLE_EVENTS.TRUCK_UNLOAD_EMPTY : CYCLE_EVENTS.TRUCK_UNLOAD_FULL,
              bottle_id: row.id,
              bottle_no: row.no,
              tare_weight: rowMeta.tare_weight ?? null,
              vehicle_id: vehicle._id,
              plate: vehicle.plate_no,
              source_type: 'vehicle_cargo',
              source_id: batch._id,
              channel: CYCLE_CHANNELS.PDA_CARGO,
              operator_id: actor._id,
              operator_name: batch.operator,
              at: batch.at,
              ...(missedUnload ? {
                retroactive_target_cycle_id: missedUnload.cycle_id,
                physical_arrived_at: missedUnload.physical_arrived_at
              } : {})
            })
          }
        }
        await bottleCycleStore.applyEventsInTx(tx, cycleEvents, { command: db.command })
        const snapshot = { revision: batch.revision, bottles: [...aboard.values()] }
        if (head) await updateOne(tx, HEADS, vehicle._id, snapshot)
        else await tx.collection(HEADS).add({ _id: vehicle._id, ...snapshot })
        if (input.direction === 'load') batch.onboardBottles = snapshot.bottles.map(inventoryRow)
        if (input.direction === 'unload' && Object.keys(unloadKinds).length) batch.bottleKinds = unloadKinds
        await tx.collection(BATCHES).add(batch)
        bottleCycleReplay.assertTxWithinBudget(deadlineMs, '车辆装卸提交')
        await tx.commit()
        return replay(batch, base.fingerprint)
      } catch (error) {
        await tx.rollback().catch(() => {})
        const winner = await one(db, BATCHES, base._id)
        if (winner) return replay(winner, base.fingerprint)
        if (error.cargoCode === 422 || error.cycleCode === 422) return rejectOnce(base, error)
        const retryableCycleConflict = error.error_code === 'BOTTLE_CYCLE_WRITE_CONFLICT'
        const nonRetryableCycle = error.cycleCode && !retryableCycleConflict
        if (error.cargoCode || nonRetryableCycle || attempt === 2 || (!retryableCycleConflict && !/duplicate|E11000|write.?conflict|transaction.*conflict/i.test(String(error.message)))) throw error
      }
    }
  }
  // Batches predating stored inventories have a contiguous immutable movement ledger.
  async function originalInventory(batch) {
    const fleet = await one(db, 'crm_vehicle_cargo_pilot', 'fleet-' + batch.vehicleId)
    if (fleet) {
      if (batch.actorId === 'codex-cargo-maintenance') throw problem(409, '该批为办公室补登，没有手机装车单')
      return phoneInventory(db, batch.vehicleId, batch.revision, batch.at, fleet)
    }
    if (Array.isArray(batch.onboardBottles)) return batch.onboardBottles
    const aboard = new Map()
    let revision = 0
    const incomplete = () => problem(409, '原单装车时的车上清单无法核实')
    while (revision < batch.revision) {
      const count = Math.min(100, batch.revision - revision)
      const result = await db.collection(BATCHES)
        .where({ vehicleId: batch.vehicleId, revision: db.command.gt(revision) })
        .field({ revision: true, direction: true, reversalOfDirection: true, bottles: true })
        .orderBy('revision', 'asc').limit(count).get()
      if (result.data?.length !== count) throw incomplete()
      for (const entry of result.data) {
        if (entry.revision !== revision + 1 || !Array.isArray(entry.bottles) || !entry.bottles.length) throw incomplete()
        const adding = entry.direction === 'load'
          || entry.direction === 'sale_back'
          || (entry.direction === 'sale_reversal' && entry.reversalOfDirection === 'sale_out')
        const removing = entry.direction === 'unload'
          || entry.direction === 'sale_out'
          || (entry.direction === 'sale_reversal' && entry.reversalOfDirection === 'sale_back')
        if (!adding && !removing) throw incomplete()
        for (const row of entry.bottles) {
          if (!row?.id || !row.no || aboard.has(row.id) === adding) throw incomplete()
          if (adding) aboard.set(row.id, inventoryRow(row))
          else aboard.delete(row.id)
        }
        revision = entry.revision
      }
    }
    return [...aboard.values()]
  }
  async function board(vehicleId, before, protocol) {
    const head = await one(db, HEADS, vehicleId)
    const control = await pilot.scope(db)
    if (protocol !== 2 && control.vehicleId === vehicleId) throw problem(409, '本车已有单车试点，请使用试点版 PDA 或试点网页查看本车流水')
    const revision = head?.revision ?? 0
    if (before != null && (!Number.isSafeInteger(before) || before < 1)) throw problem(400, '无效流水页码')
    const upper = Math.min(before ?? revision + 1, revision + 1)
    const legacy = protocol !== 2 && head?.pilotHistory
    const filter = { vehicleId, revision: db.command.lt(upper) }
    if (legacy) filter.direction = db.command.in(['load', 'unload'])
    const rows = (await db.collection(BATCHES).where(filter)
      .field({ _id: true, vehicleId: true, plate: true, direction: true, revision: true, at: true, operator: true, bottles: true, reversalOfDirection: true, reversedBatchId: true })
      .orderBy('revision', 'desc').limit(11).get()).data
    if (!Array.isArray(rows) || (!legacy && (rows.length !== Math.min(11, upper - 1) || rows.some((r, i) => r.revision !== upper - i - 1))))
      throw Error('装卸流水读取不完整')
    return { revision, pilotRevision: control.vehicleId === vehicleId ? control.revision : 0, bottles: head ? head.bottles : [], history: rows.slice(0, 10).map(publicBatch), more: rows.length > 10 }
  }
  return async (user, action, data) => {
    try {
      if (user.is_active === false || acl.isSafetyInspector(user)) throw problem(403, '账号无权查看车辆装卸')
      if (action === 'cargoSubmit' || action === 'cargoResult') return await save(user, data, action === 'cargoResult')
      if (action === 'cargoLoadPrecheck') return { code: 0, data: await loadPrecheck(user, data) }
      if (typeof data.vehicleId !== 'string' || !data.vehicleId) throw problem(400, '缺少车辆档案')
      const canOfficeRead = acl.hasPagePermission(user, LIST, 'view') || acl.hasPagePermission(user, DISPATCH, 'view') || acl.hasPagePermission(user, SALE_EDIT, 'create')
      if (user.role === 'pda_operator' || user.role_template === 'pda_operator' || !canOfficeRead) bound(user, data.vehicleId)
      if (action === 'cargoReceipt') {
        if (typeof data.id !== 'string' || !/^[a-f0-9]{32}$/.test(data.id)) throw problem(400, '无效单据号')
        const row = await one(db, BATCHES, data.id)
        if (!row || row.vehicleId !== data.vehicleId || !row.revision) throw problem(404, '未找到本车已提交的单据')
        const receipt = publicBatch(row)
        if (data.includeInventory === true && row.direction === 'load') {
          receipt.onboardBottles = await originalInventory(row)
          if (row.receiptUnloadAdjustment) {
            const ids = row.receiptUnloadAdjustment.afterLoadIds
            const empties = new Set(receipt.onboardBottles.filter(b => b.kind === 'empty').map(b => b.id))
            if (!Array.isArray(ids) || new Set(ids).size !== ids.length || ids.some(id => !empties.has(id)))
              throw problem(409, '装车单卸车更正与原单不符')
            const removed = new Set(ids)
            receipt.onboardBottles = receipt.onboardBottles.filter(b => !removed.has(b.id))
          }
          // 现场先装重瓶、紧接着在出车前（下一次销售或装车前）卸下原有空瓶时，自动标出后续卸车空瓶供打印剔除
          const loadedIds = new Set((row.bottles || []).map(b => b.id))
          const emptyOnboardIds = new Set(
            receipt.onboardBottles
              .filter(b => b.kind === 'empty' && !loadedIds.has(b.id))
              .map(b => b.id)
          )
          if (emptyOnboardIds.size) {
            const afterRows = (await db.collection(BATCHES)
              .where({ vehicleId: row.vehicleId, revision: db.command.gt(row.revision) })
              .field({ revision: true, direction: true, bottles: true })
              .orderBy('revision', 'asc')
              .limit(20)
              .get()).data || []
            const unloadedAfterLoadIds = []
            let expectedRev = row.revision + 1
            for (const next of afterRows) {
              if (next.revision !== expectedRev || next.direction !== 'unload') break
              expectedRev++
              for (const b of next.bottles || []) {
                if (b?.id && emptyOnboardIds.has(b.id)) {
                  emptyOnboardIds.delete(b.id)
                  unloadedAfterLoadIds.push(b.id)
                }
              }
            }
            if (unloadedAfterLoadIds.length) receipt.unloadedAfterLoadIds = unloadedAfterLoadIds
          }
        }
        return { code: 0, data: receipt }
      }
      return { code: 0, data: await board(data.vehicleId, data.before, data.cargoProtocol) }
    } catch (error) {
      if (error.cargoCode || error.cycleCode) return { code: error.cargoCode || error.cycleCode, msg: error.message }
      console.error('[vehicle-cargo]', action, error.code || error.name)
      return { code: 503, msg: '装卸结果暂时无法核实，请联网后重试' }
    }
  }
}
module.exports = { createCargoService, phoneInventory }
