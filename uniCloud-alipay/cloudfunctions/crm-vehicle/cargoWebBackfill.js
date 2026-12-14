'use strict'

const { createHash } = require('crypto')
const pilot = require('./vehicleCargoPilotLocal')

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

async function inspectUnloadBottle(db, vehicleId, aboard, archive, no) {
  const onboard = aboard.get(archive._id)
  const claim = await one(db, CLAIMS, archive._id)
  if (!onboard || claim?.vehicleId !== vehicleId) {
    return { ok: false, msg: `${no} 当前不在本车车上清单中` }
  }
  if ((onboard.kind || 'full') !== 'empty') {
    return { ok: false, msg: `${no} 当前在车上是重瓶，电脑端卸车仅支持卸下空瓶` }
  }
  return { ok: true, detail: '本车在途空瓶，可补录卸车' }
}

function createWebCargoBackfillService(db, acl) {
  const command = db.command

  async function preview(user, data = {}) {
    if (!canWebBackfill(user, acl)) throw problem(403, '没有电脑端补录车辆装卸的权限')
    const vehicleId = String(data.vehicleId || '').trim()
    const direction = data.direction
    if (!vehicleId) throw problem(400, '缺少车辆档案')
    if (!['load', 'unload'].includes(direction)) throw problem(400, '装卸方向无效')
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
        : await inspectUnloadBottle(db, vehicleId, aboard, archive, no)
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
    if (!vehicleId || !['load', 'unload'].includes(direction)) throw problem(400, '缺少车辆或装卸方向')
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
      const consumedKeys = []
      const at = Date.now()

      for (const no of nos) {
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
          const check = await inspectUnloadBottle(tx, vehicleId, aboard, archive, no)
          if (!check.ok) throw problem(422, check.msg)
          const del = await tx.collection(CLAIMS).doc(archive._id).remove()
          if (del.deleted !== 1) throw problem(409, `${no} 车上归属已变化，请刷新重试`)
          const unloadKey = 'unload-' + archive._id
          const prevUnload = await one(tx, CONTROL, unloadKey)
          if (prevUnload) await tx.collection(CONTROL).doc(unloadKey).update({ at, vehicleId })
          else await tx.collection(CONTROL).add({ _id: unloadKey, at, vehicleId })
          aboard.delete(archive._id)
          rows.push({ id: archive._id, no, kind: 'empty' })
        }
      }

      const nextRevision = currentRevision + 1
      const operator = `电脑端补录（${user.nickname || user.username || user._id}）`
      const onboardList = [...aboard.values()]
      const batchDoc = {
        _id: key,
        vehicleId,
        plate: vehicle.plate_no,
        direction,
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
        action: direction === 'load' ? 'vehicle_cargo_web_load_backfill' : 'vehicle_cargo_web_unload_backfill',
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

  return async (user, action, data = {}) => {
    try {
      if (action === 'cargoWebBackfillPreview') return await preview(user, data)
      if (action === 'cargoWebBackfillSubmit') return await submit(user, data)
      return { code: 400, msg: '未知电脑端装卸补录操作' }
    } catch (error) {
      if (error.cargoCode) return { code: error.cargoCode, msg: error.message }
      console.error('[vehicle-cargo-web-backfill]', action, error.code || error.name)
      return { code: 503, msg: '补录操作暂未确认，请刷新车上清单核实' }
    }
  }
}

module.exports = { createWebCargoBackfillService, parseBottleNos }
