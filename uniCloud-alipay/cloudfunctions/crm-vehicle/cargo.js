'use strict'

const pilot = require('./vehicleCargoPilotLocal')
const { createHash } = require('crypto')
const HEADS = 'crm_vehicle_cargo_heads'
const CLAIMS = 'crm_vehicle_cargo_bottles'
const BATCHES = 'crm_vehicle_cargo_batches'
const SALE = '/pages/pda/sale-create'
const LIST = '/pages/vehicle/list'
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
const publicBatch = ({ _id, vehicleId, plate, direction, revision, at, operator, bottles }) =>
  ({ id: _id, vehicleId, plate, direction, revision, at, operator, bottles })

// Only the load-time bottle identity and its recorded state belong on a vehicle slip.
function inventoryRow({ id, no, kind }) {
  return kind ? { id, no, kind } : { id, no }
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
  async function checkBottles(tx, input, aboard, trial) {
    const rows = []
    const loading = input.direction === 'load'
    for (let offset = 0; offset < input.bottles.length; offset += 40) {
      const group = input.bottles.slice(offset, offset + 40)
      const ids = group.map(row => row.id)
      const numbers = group.flatMap(({ no }) => /^\d+$/.test(no) ? [no, Number(no)] : [no])
      const archives = (await tx.collection('crm_bottles').where(db.command.or([
        { _id: db.command.in(ids) }, { bottle_no: db.command.in(numbers) }
      ])).field({ bottle_no: true, is_active: true, current_customer_id: true, status: true, updated_at: true }).limit(group.length + 1).get()).data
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
        rows.push(trial ? await pilot.stationRow(tx, db.command, input.direction, row, bottle, aboard.get(row.id), trial) : row)
      }
    }
    return rows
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
        const rows = await checkBottles(tx, input, aboard, trial)
        // Rebinding and a submission must contend on the same authenticated account.
        await updateOne(tx, 'crm_users', actor._id, { updated_at: Math.max(Date.now(), Number(actor.updated_at || 0) + 1) })
        await updateOne(tx, 'crm_vehicles', vehicle._id, { updated_at: Math.max(Date.now(), Number(vehicle.updated_at || 0) + 1) })
        const batch = { ...base, at: Date.now(), direction: input.direction, plate: vehicle.plate_no,
          operator: actor.nickname || actor.username || actor._id, revision: input.revision + 1, bottles: rows }
        for (const row of rows) {
          if (input.direction === 'load') {
            await tx.collection(CLAIMS).add({ _id: row.id, vehicleId: vehicle._id,
              ...(trial ? { kind: row.kind, no: row.no, pilotRevision: trial.revision } : {}) })
            aboard.set(row.id, row)
          } else {
            const removed = await tx.collection(CLAIMS).doc(row.id).remove()
            if (removed.deleted !== 1) throw Error('瓶归属正在变化')
            aboard.delete(row.id)
          }
        }
        const snapshot = { revision: batch.revision, bottles: [...aboard.values()] }
        if (head) await updateOne(tx, HEADS, vehicle._id, snapshot)
        else await tx.collection(HEADS).add({ _id: vehicle._id, ...snapshot })
        if (input.direction === 'load') batch.onboardBottles = snapshot.bottles.map(inventoryRow)
        await tx.collection(BATCHES).add(batch)
        await tx.commit()
        return replay(batch, base.fingerprint)
      } catch (error) {
        await tx.rollback().catch(() => {})
        const winner = await one(db, BATCHES, base._id)
        if (winner) return replay(winner, base.fingerprint)
        if (error.cargoCode === 422) return rejectOnce(base, error)
        if (error.cargoCode || attempt === 2 || !/duplicate|E11000|write.?conflict|transaction.*conflict/i.test(String(error.message))) throw error
      }
    }
  }
  // Batches predating stored inventories have a contiguous immutable movement ledger.
  async function originalInventory(batch) {
    if (Array.isArray(batch.onboardBottles)) return batch.onboardBottles
    const aboard = new Map()
    let revision = 0
    const incomplete = () => problem(409, '原单装车时的车上清单无法核实')
    while (revision < batch.revision) {
      const count = Math.min(100, batch.revision - revision)
      const result = await db.collection(BATCHES)
        .where({ vehicleId: batch.vehicleId, revision: db.command.gt(revision) })
        .field({ revision: true, direction: true, bottles: true })
        .orderBy('revision', 'asc').limit(count).get()
      if (result.data?.length !== count) throw incomplete()
      for (const entry of result.data) {
        if (entry.revision !== revision + 1 || !Array.isArray(entry.bottles) || !entry.bottles.length) throw incomplete()
        const adding = entry.direction === 'load' || entry.direction === 'sale_back'
        if (!adding && entry.direction !== 'unload' && entry.direction !== 'sale_out') throw incomplete()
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
      .field({ _id: true, vehicleId: true, plate: true, direction: true, revision: true, at: true, operator: true, bottles: true })
      .orderBy('revision', 'desc').limit(11).get()).data
    if (!Array.isArray(rows) || (!legacy && (rows.length !== Math.min(11, upper - 1) || rows.some((r, i) => r.revision !== upper - i - 1))))
      throw Error('装卸流水读取不完整')
    return { revision, pilotRevision: control.vehicleId === vehicleId ? control.revision : 0, bottles: head ? head.bottles : [], history: rows.slice(0, 10).map(publicBatch), more: rows.length > 10 }
  }
  return async (user, action, data) => {
    try {
      if (user.is_active === false || acl.isSafetyInspector(user)) throw problem(403, '账号无权查看车辆装卸')
      if (action === 'cargoSubmit' || action === 'cargoResult') return await save(user, data, action === 'cargoResult')
      if (typeof data.vehicleId !== 'string' || !data.vehicleId) throw problem(400, '缺少车辆档案')
      if (user.role === 'pda_operator' || user.role_template === 'pda_operator' || !acl.hasPagePermission(user, LIST, 'view')) bound(user, data.vehicleId)
      if (action === 'cargoReceipt') {
        if (typeof data.id !== 'string' || !/^[a-f0-9]{32}$/.test(data.id)) throw problem(400, '无效单据号')
        const row = await one(db, BATCHES, data.id)
        if (!row || row.vehicleId !== data.vehicleId || !row.revision) throw problem(404, '未找到本车已提交的单据')
        const receipt = publicBatch(row)
        if (data.includeInventory === true && row.direction === 'load') receipt.onboardBottles = await originalInventory(row)
        return { code: 0, data: receipt }
      }
      return { code: 0, data: await board(data.vehicleId, data.before, data.cargoProtocol) }
    } catch (error) {
      if (error.cargoCode) return { code: error.cargoCode, msg: error.message }
      console.error('[vehicle-cargo]', action, error.code || error.name)
      return { code: 503, msg: '装卸结果暂时无法核实，请联网后重试' }
    }
  }
}
module.exports = { createCargoService }
