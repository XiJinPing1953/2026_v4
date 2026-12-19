'use strict'

const { createHash } = require('crypto')
const CONTROL = 'crm_vehicle_cargo_pilot'
const HEADS = 'crm_vehicle_cargo_heads'
const CLAIMS = 'crm_vehicle_cargo_bottles'
const BATCHES = 'crm_vehicle_cargo_batches'
const no = value => String(value ?? '').trim().toUpperCase().replace(/\s+/g, '')
const refuse = msg => { throw Object.assign(new Error(msg), { cargoCode: 422, code: 422, permanent: true }) }
const one = async (tx, table, id) => (await tx.collection(table).where({ _id: id }).limit(1).get()).data[0]
const hash = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
async function scope(tx) {
  return await one(tx, CONTROL, 'active') || { vehicleId: '', plate: '', revision: 0 }
}

async function select(db, user, input) {
  if (user.role !== 'superadmin' || user.is_active === false) return { code: 403, msg: '需要管理员切换试点车' }
  if (typeof input.vehicleId !== 'string' || !Number.isSafeInteger(input.revision) || input.revision < 0) return { code: 400, msg: '请刷新试点设置' }
  const tx = await db.startTransaction()
  try {
    const current = await scope(tx)
    if (current.vehicleId === input.vehicleId) { await tx.rollback(); return { code: 0, data: current } }
    if (current.revision !== input.revision) refuse('试点车辆已变化，请刷新')
    let plate = ''
    for (const id of [current.vehicleId, input.vehicleId].filter(Boolean)) {
      const vehicle = await one(tx, 'crm_vehicles', id)
      if (!vehicle || (id === input.vehicleId && (!vehicle.plate_no || vehicle.is_active === false))) refuse('请选用有效车辆')
      const head = await one(tx, HEADS, id)
      const claims = await tx.collection(CLAIMS).where({ vehicleId: id }).limit(1).get()
      if (head?.bottles.length || claims.data.length) refuse(vehicle.plate_no + ' 车上还有瓶，请实际交接完毕再换车')
      if (id === input.vehicleId) plate = vehicle.plate_no
      // A transaction changing which truck is on trial must contend with its station and sale writes.
      await tx.collection('crm_vehicles').doc(id).update({ updated_at: Math.max(Date.now(), Number(vehicle.updated_at || 0) + 1) })
    }
    const next = { vehicleId: input.vehicleId, plate, revision: current.revision + 1, changedAt: Date.now(), changedBy: user._id }
    if (current.revision) await tx.collection(CONTROL).doc('active').update(next)
    else await tx.collection(CONTROL).add({ _id: 'active', ...next })
    await tx.collection(CONTROL).add({ _id: 'switch-' + next.revision, ...next, previousVehicleId: current.vehicleId })
    await tx.commit()
    return { code: 0, data: next }
  } catch (error) {
    await tx.rollback().catch(() => {})
    return { code: error.cargoCode || 409, msg: error.cargoCode ? error.message : '切换结果待核，请刷新试点车辆' }
  }
}

// Sales and their bottle references commit together, before customer and movement projections.
// Read the same primary-key ranges used by saleBottleIndex. Every new sale has these links.
async function recentSaleForBottle(tx, command, number, since, excluding, byBusinessDay = false) {
  const prefix = createHash('sha256').update(number).digest('hex').slice(0, 32)
  let cursor = prefix, newest = null
  for (;;) {
    const range = command.and([{ _id: command.gt(cursor) }, { _id: command.lt(prefix + 'g') }])
    const links = (await tx.collection('crm_sale_bottle_refs').where(range).orderBy('_id', 'asc').limit(40).get()).data
    if (!Array.isArray(links)) throw Error('销售依据未读完')
    if (!links.length) return newest
    for (const ref of links) {
      if (ref.bottle_no !== number || ref._id <= cursor || !ref.sale_id) throw Error('单瓶销售依据异常')
      cursor = ref._id
    }
    const ids = links.map(link => link.sale_id).filter(id => id !== excluding)
    if (ids.length) {
      // Alipay resolves older sale IDs through equality, including ORs of equalities.
      // An _id IN query on those same IDs can return an empty result.
      const keys = ids.map(id => ({ _id: id }))
      const where = keys.length === 1 ? keys[0] : command.or(keys)
      const rows = (await tx.collection('crm_sale_records').where(where).field({
        _id: true, date: true, created_at: true, updated_at: true, pda_append_revision: true, customer_id: true, delivery_customer_id: true,
        out_items: true, back_items: true
      }).limit(ids.length).get()).data
      const found = new Set((rows || []).map(row => row._id))
      if (found.size !== ids.length || ids.some(id => !found.has(id))) throw Error('销售原单暂未读全，请稍后核对')
      for (const sale of rows) {
        const out = sale.out_items?.find(item => no(item.bottle_no) === number)
        const back = sale.back_items?.find(item => no(item.bottle_no) === number)
        if (!out && !back) continue
        const item = out || back
        let at = Number(item.added_at || sale.created_at)
        if (!item.added_at && sale.pda_append_revision) {
          const batches = (await tx.collection(BATCHES).where({ saleId: sale._id, direction: out ? 'sale_out' : 'sale_back' }).limit(100).get()).data
          const events = batches.filter(b => b.bottles?.some(x => x.id === item.bottle_id && no(x.no) === number))
          if (events.length === 1 && batches.length < 100) at = Number(events[0].at)
          else if (sale.updated_at >= since) refuse(number + ' 历史补录时间不明，请先核对')
        }
        if (!(at >= since)) continue
        // A prior day's return can be entered after the next delivery. Only customer
        // returns follow business days. Station and weighing boundaries use real time.
        const day = byBusinessDay ? (sale.date || new Date(at + 8 * 3600000).toISOString().slice(0, 10)) : ''
        if (newest && (day < newest.day || (day === newest.day && at < newest.at))) continue
        if ((newest?.day === day && newest.at === at) || (out && back)) refuse(number + ' 同时有多笔销售依据，请先核对')
        newest = { day, at, back: !!back, customerId: customer(sale) }
      }
    }
  }
}

async function stationRow(tx, command, direction, row, archive, onboard, trial) {
  if (direction === 'unload') {
    if (onboard?.kind !== 'empty') refuse(row.no + ' 不是本车销售回收的空瓶')
    const key = 'unload-' + row.id
    const mark = { at: Date.now(), receivedFrom: onboard.saleId || '' }
    if (await one(tx, CONTROL, key)) await tx.collection(CONTROL).doc(key).update(mark)
    else await tx.collection(CONTROL).add({ _id: key, ...mark })
    return { ...row, kind: 'empty', ...(onboard.saleId && { saleId: onboard.saleId }) }
  }
  if (archive.current_customer_id || archive.status === 'at_customer') refuse(row.no + ' 仍在客户处，请走销售回瓶')
  const latest = (await tx.collection('crm_bottle_movements').where({
    bottle_no: row.no, type: command.in(['fill', 'out', 'back'])
  }).orderBy('event_at', 'desc').orderBy('type_order', 'desc').orderBy('created_at', 'desc').limit(1).get()).data[0]
  const fill = latest?.type === 'fill' && latest.source_type === 'filling' && await one(tx, 'crm_fillings', latest.source_id)
  const unloaded = await one(tx, CONTROL, 'unload-' + row.id)
  if (!fill || no(fill.bottle_no) !== row.no || (fill.record_type || 'normal_fill') !== 'normal_fill' ||
      (fill.status && fill.status !== 'completed') || !(fill.fill_weight > 0) ||
      (unloaded && !(fill.created_at > unloaded.at))) refuse(row.no + ' 没有可用于本次装车的站内灌装记录')
  const sale = await recentSaleForBottle(tx, command, row.no, trial.changedAt)
  if (sale && !(fill.created_at > sale.at)) refuse(row.no + ' 在这次灌装后已有销售原单，请先核对流向')
  const consumedKey = 'fill-' + fill._id
  if (await one(tx, CONTROL, consumedKey)) refuse(row.no + ' 的这次灌装已经装过车')
  await tx.collection(CONTROL).add({ _id: consumedKey, bottleId: row.id, at: Date.now() })
  await tx.collection('crm_bottles').doc(row.id).update({ updated_at: Math.max(Date.now(), Number(archive.updated_at || 0) + 1) })
  return { ...row, kind: 'full', fillingId: fill._id }
}

async function guardFilling(tx, command, row) {
  const number = no(row.bottle_no)
  const values = /^\d+$/.test(number) ? [number, Number(number)] : [number]
  let needed = Boolean((await scope(tx)).vehicleId)
  if (!needed) {
    const deferred = (await tx.collection('crm_bottle_movements')
      .where({ bottle_no: command.in(values), type: 'back', deferred_back_weigh: true })
      .limit(20).get()).data || []
    needed = deferred.some(item => !item.station_back_weighed_at)
  }
  if (!needed) return
  const archives = (await tx.collection('crm_bottles').where({ bottle_no: command.in(values) }).limit(2).get()).data
  for (const archive of archives) {
    // Station loading, formal sales and deferred weighing use the same bottle document for transaction conflicts.
    await tx.collection('crm_bottles').doc(archive._id).update({ updated_at: Math.max(Date.now(), Number(archive.updated_at || 0) + 1) })
  }
}

const customer = sale => sale?.delivery_customer_id || sale?.customer_id
const identity = row => JSON.stringify([no(row.bottle_no), String(row.bottle_id || '')])
function added(before, after, field) {
  const old = new Set((before?.[field] || []).map(identity))
  const rows = after[field] || []
  const latest = new Set(rows.map(identity))
  if (latest.size !== rows.length) refuse('本单瓶号重复，请核对')
  if ([...old].some(key => !latest.has(key))) refuse('原单已产生车辆流水，不能移除或替换原瓶')
  return rows.filter(row => !old.has(identity(row)))
}
async function guardRemove(db, saleId) {
  const link = await one(db, CONTROL, 'sale-' + saleId)
  if (link && link.posted !== false) refuse('销售单已有车辆流水，不能直接删除')
}
function matches(sale, pilot) {
  return !!pilot.vehicleId && (sale?.vehicle_id === pilot.vehicleId || (!!sale?.car_no && no(sale.car_no) === no(pilot.plate)))
}

// Ordinary phones keep the station protocol. Only sale movements use fleet membership.
async function saleScope(tx, sale) {
  const active = await scope(tx)
  if (matches(sale, active)) return { ...active, stationPilot: true }
  let fleet = sale.vehicle_id && await one(tx, CONTROL, 'fleet-' + sale.vehicle_id)
  if (!fleet && sale.car_no) {
    const vehicles = (await tx.collection('crm_vehicles').where({ plate_no: no(sale.car_no) }).limit(2).get()).data
    if (vehicles.length === 1) fleet = await one(tx, CONTROL, 'fleet-' + vehicles[0]._id)
  }
  return fleet || null
}

// Called in the existing sale source transaction, including the PDA's separate create transaction.
async function applySale(tx, command, before, after, saleId, onForeignReturn, fromPda = false) {
  if (!after) {
    await guardRemove(tx, saleId)
    if (await one(tx, CONTROL, 'sale-' + saleId)) await tx.collection(CONTROL).doc('sale-' + saleId).remove()
    return
  }
  const source = before && await one(tx, CONTROL, 'sale-' + saleId)
  if (source && (before.vehicle_id !== after.vehicle_id || no(before.car_no) !== no(after.car_no) ||
      customer(before) !== customer(after) || (before.pilot_return_origins?.length && before.customer_id !== after.customer_id) || before.biz_mode !== after.biz_mode || before.date !== after.date)) refuse('已有车辆流水的销售单不能变更车辆、客户、业务类型或日期')
  if (after.biz_mode !== 'bottle' || !(after.out_items?.length || after.back_items?.length || source)) return
  const tracking = await saleScope(tx, after)
  if (!before && after.mobile_back_weight_deferred) after.cargo_tracked_on_create = !!tracking
  if (!source && !tracking) return
  // Preserve the historical scope of orders saved before shared web/phone posting.
  // A web edit of an old phone order still protects previously posted bottles.
  if (before && !fromPda && !source?.sharedFleetSale && tracking &&
      (!tracking.stationPilot || await one(tx, CONTROL, 'fleet-' + tracking.vehicleId))) {
    if (source) {
      added(before, after, 'out_items')
      added(before, after, 'back_items')
    }
    return
  }
  if (before && !source && tracking.stationPilot) {
    // Previously saved sales are outside the trial. Never manufacture a movement from a historical edit.
    const changed = ['out_items', 'back_items'].some(field =>
      JSON.stringify((before[field] || []).map(identity).sort()) !== JSON.stringify((after[field] || []).map(identity).sort()))
    if (changed || (after.pda_append_revision || 0) > (before.pda_append_revision || 0)) refuse('试点开始前的销售单不能补入本趟瓶号，请新建销售单')
    return
  }
  // On an older ordinary sale only an explicit mobile append contributes new bottles.
  if (before && !source && !((after.pda_append_revision || 0) > (before.pda_append_revision || 0))) return
  const out = added(before, after, 'out_items'), back = added(before, after, 'back_items')
  if (!out.length && !back.length) return
  if (!tracking || (source && (source.vehicleId !== tracking.vehicleId || source.revision !== tracking.revision))) refuse('原单所属的车辆联动已结束，不能追加车辆流水')
  if ((after.vehicle_id && after.vehicle_id !== tracking.vehicleId) || (after.car_no && no(after.car_no) !== no(tracking.plate))) refuse('车辆档案与车牌不一致')
  const startDay = new Date(tracking.changedAt + 8 * 3600000).toISOString().slice(0, 10)
  if (!after.date || after.date < startDay) {
    if (tracking.stationPilot || after.mobile_back_weight_deferred) refuse('销售日期早于本次试点开始日，请核对本趟单据')
    return
  }
  const vehicle = await one(tx, 'crm_vehicles', tracking.vehicleId)
  if (!vehicle || vehicle.is_active === false || vehicle.plate_no !== tracking.plate) refuse('请核对销售单的车辆档案')
  await tx.collection('crm_vehicles').doc(vehicle._id).update({ updated_at: Math.max(Date.now(), Number(vehicle.updated_at || 0) + 1) })
  const head = await one(tx, HEADS, vehicle._id)
  const aboard = new Map((head?.bottles || []).map(row => [row.id, row]))
  const seen = new Set()
  const previousNumbers = new Set([...(before?.out_items || []), ...(before?.back_items || [])].map(item => no(item.bottle_no)))
  let revision = head?.revision || 0
  for (const [direction, rows] of [['sale_out', out], ['sale_back', back]]) {
    if (!rows.length) continue
    const bottles = []
    for (const entry of rows) {
      const number = no(entry.bottle_no)
      if (previousNumbers.has(number)) refuse(number + ' 已在本销售单中登记')
      const nums = /^\d+$/.test(number) ? [number, Number(number)] : [number]
      const archives = (await tx.collection('crm_bottles').where({ bottle_no: command.in(nums) }).limit(2).get()).data
      const bottle = archives[0]
      if (archives.length !== 1 || !number || no(bottle.bottle_no) !== number || (entry.bottle_id && bottle._id !== entry.bottle_id) ||
          seen.has(bottle._id)) refuse(number + ' 档案不唯一或本单重复')
      seen.add(bottle._id)
      const claim = await one(tx, CLAIMS, bottle._id)
      if (direction === 'sale_out') {
        const row = aboard.get(bottle._id)
        if (!row || claim?.vehicleId !== vehicle._id) continue
        const rowKind = row.kind ?? 'full'
        const claimKind = claim.kind ?? 'full'
        if (rowKind !== claimKind || !['full', 'empty'].includes(rowKind)) continue
        if (tracking.stationPilot && claim.pilotRevision !== tracking.revision) continue
        if ((await tx.collection(CLAIMS).doc(bottle._id).remove()).deleted !== 1) refuse('钢瓶归属已变化')
        aboard.delete(bottle._id)
        bottles.push({ ...row, kind: rowKind })
      } else {
        const owner = bottle.current_customer_id
        if (!owner || !customer(after) || (owner !== customer(after) && !await onForeignReturn?.(owner, bottle))) {
          refuse(number + ' 不在本单送达客户名下')
        }
        const latest = await recentSaleForBottle(tx, command, number, tracking.changedAt, saleId, true)
        if (latest && (latest.back || latest.customerId !== owner)) refuse(number + ' 最新正式销售单与本次客户回瓶不符')
        const lastUnload = await one(tx, CONTROL, 'unload-' + bottle._id)
        if (lastUnload) {
          // A stale customer projection immediately after unloading cannot create a second return.
          const latestOut = (await tx.collection('crm_bottle_movements').where({ bottle_no: number, type: 'out', customer_id: owner })
            .orderBy('event_at', 'desc').orderBy('created_at', 'desc').limit(1).get()).data[0]
          if (!latestOut || latestOut.created_at <= lastUnload.at) refuse(number + ' 上轮已卸车，尚无新的客户出瓶记录')
        }
        // Sales are authoritative. Leave an unmatched truck entry for the station to reconcile.
        if (claim || aboard.has(bottle._id)) {
          if (entry.deferred_back_weigh) refuse(number + ' 车上占位冲突，请先核对')
          continue
        }
        const row = { id: bottle._id, no: number, kind: 'empty', saleId }
        await tx.collection(CLAIMS).add({ _id: row.id, no: number, vehicleId: vehicle._id, kind: 'empty',
          ...(tracking.stationPilot ? { pilotRevision: tracking.revision } : {}) })
        aboard.set(row.id, row)
        bottles.push(row)
      }
    }
    if (!bottles.length) continue
    revision++
    await tx.collection(BATCHES).add({ _id: hash(['sale-cargo', saleId, direction, revision]), saleId, vehicleId: vehicle._id,
      direction, revision, ...(!before || source?.sharedFleetSale ? { saleChannel: fromPda ? 'phone' : 'web' } : {}), at: Date.now(), plate: tracking.plate, operator: after.updated_by_name || after.created_by_name || after.created_by,
      actorId: after.updated_by || after.created_by, fingerprint: hash(bottles), bottles })
  }
  if (revision !== (head?.revision || 0)) {
    const snapshot = { revision, pilotHistory: true, bottles: [...aboard.values()] }
    if (head) await tx.collection(HEADS).doc(vehicle._id).update(snapshot)
    else await tx.collection(HEADS).add({ _id: vehicle._id, ...snapshot })
  }
  const posted = revision !== (head?.revision || 0)
  if (!source && (!before || tracking.stationPilot || posted)) {
    await tx.collection(CONTROL).add({ _id: 'sale-' + saleId, revision: tracking.revision, vehicleId: vehicle._id,
      sharedFleetSale: !before, posted: tracking.stationPilot || posted })
  } else if (posted && source?.posted === false) {
    await tx.collection(CONTROL).doc('sale-' + saleId).update({ posted: true })
  }
}

module.exports = { recentSaleForBottle, matches, scope, select, stationRow, guardFilling, guardRemove, applySale }
