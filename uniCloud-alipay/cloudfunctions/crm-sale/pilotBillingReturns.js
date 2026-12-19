'use strict'
const { createHash } = require('crypto')
const pilot = require('./vehicleCargoPilotLocal')
const { stockRow } = require('./pilotReturnStockLocal')
const table = 'crm_vehicle_cargo_pilot'
const prefix = owner => 'pickup-' + createHash('sha256').update(owner).digest('hex').slice(0, 32) + '-'

function nativePickup(user, rows) {
  return process.env.CRM_PILOT_BILLING_RETURNS !== 'off' && user?.role === 'pda_operator' &&
    (!user.role_template || user.role_template === 'pda_operator') &&
    !!rows?.length && rows.every(row => row.weight_source === 'ble_scale')
}

// Only called by an authorized native create/append path. A preview never grants the final write.
function createPickupResolver(user, rows, resolveCustomerRefs) {
  if (!nativePickup(user, rows)) return null
  const owners = new Map()
  return async (database, sale, owner, lock) => {
    if (!owner || !sale.customer_id || sale.customer_id !== sale.delivery_customer_id ||
        !sale.vehicle_id || sale.vehicle_id !== user.mobile_sale_defaults?.vehicle_id) return null
    if (!owners.has(owner)) {
      const refs = await resolveCustomerRefs(owner, database)
      if (!refs.ok || refs.billingCustomer._id !== sale.customer_id || refs.chain.some(row => row.is_active === false)) return null
      if (lock) {
        for (const row of refs.chain) {
          const changed = await database.collection('crm_customers').doc(row._id).update({
            updated_at: Math.max(Date.now(), Number(row.updated_at || 0) + 1)
          })
          if (changed.updated !== 1) throw Error('客户结算归属已变化，请重新核对')
        }
      }
      owners.set(owner, { customer_id: owner, customer_name: refs.deliveryCustomer.name })
    }
    return owners.get(owner)
  }
}

async function previewPickups(db, user, sale, rows, resolveCustomerRefs) {
  const eligible = { numbers: new Map(), revision: 0 }
  const resolve = createPickupResolver(user, rows, resolveCustomerRefs)
  if (!resolve || !sale.vehicle_id || sale.customer_id !== sale.delivery_customer_id) return eligible
  const current = await pilot.scope(db)
  if (!pilot.matches(sale, current)) return eligible
  eligible.revision = current.revision
  for (const row of rows) {
    if (!row.bottle_id) continue
    const result = await db.collection('crm_bottles').doc(row.bottle_id).get()
    const bottle = Array.isArray(result.data) ? result.data[0] : result.data
    if (bottle?.current_customer_id && bottle.current_customer_id !== sale.delivery_customer_id &&
        await resolve(db, sale, bottle.current_customer_id, false)) eligible.numbers.set(row.bottle_no, bottle.current_customer_id)
  }
  return eligible
}

async function rememberOrigins(tx, sale, saleId, origins) {
  if (!origins.length) return
  const prior = sale.pilot_return_origins || []
  const alreadyIndexed = new Set(prior.map(item => item.customer_id))
  for (const item of origins) {
    if (alreadyIndexed.has(item.customer_id)) continue
    await tx.collection(table).add({ _id: prefix(item.customer_id) + saleId })
    alreadyIndexed.add(item.customer_id)
  }
  sale.pilot_return_origins = [...prior, ...origins]
}

// One immutable reference per originating customer and sale, including after the pilot is disabled.
async function pickupStockRows(db, customerId, dateEnd, excluded) {
  const start = prefix(customerId)
  const rows = []
  let cursor = start
  for (;;) {
    const range = db.command.and([{ _id: db.command.gt(cursor) }, { _id: db.command.lt(start + '\uffff') }])
    const refs = (await db.collection(table).where(range).orderBy('_id','asc').limit(50).get()).data
    if (!Array.isArray(refs)) throw Error('代收回瓶索引读取不完整')
    if (!refs.length) return rows
    const ids = []
    for (const ref of refs) {
      if (!ref._id.startsWith(start) || ref._id <= cursor) throw Error('代收回瓶索引异常')
      cursor = ref._id
      ids.push(cursor.slice(start.length))
    }
    const sales = (await db.collection('crm_sale_records').where({ _id: db.command.in(ids) }).field({
      created_at: true, date: true, customer_id: true, delivery_customer_id: true, back_items: true, pilot_return_origins: true
    }).limit(ids.length).get()).data
    if (sales?.length !== ids.length) throw Error('代收回瓶原单未读全')
    for (const sale of sales) {
      if (!sale.pilot_return_origins?.some(item => item.customer_id === customerId)) throw Error('代收回瓶原单归属待核')
      if (sale._id !== excluded && (!dateEnd || sale.date <= dateEnd)) rows.push(stockRow(sale, customerId))
    }
  }
}
async function applyPickupSale(tx, command, before, sale, saleId, user, rows, resolveCustomerRefs, preview) {
  if (preview?.numbers.size) {
    const current = await pilot.scope(tx)
    if (current.revision !== preview.revision || !pilot.matches(sale, current)) {
      throw Object.assign(Error('试点车辆已切换，请重新核对回瓶'), { code: 422, cargoCode: 422 })
    }
  }
  const resolve = createPickupResolver(user, rows, resolveCustomerRefs)
  // Only the dedicated PDA append handler can pass a previous sale here.
  // For a new sale the browser shares this endpoint but supplies web_ble readings.
  const items = [...(sale.out_items || []), ...(sale.back_items || [])]
  const fromPda = Boolean(sale.mobile_create_operation_key && sale.source === 'mobile-sale-v1' &&
    (before || (items.length && items.every(row => ['ble_scale', 'filling_reweigh', 'deferred_back_scan'].includes(row.weight_source)))))
  const origins = []
  await pilot.applySale(tx, command, before, sale, saleId, resolve && (async (owner, bottle) => {
    const number = String(bottle.bottle_no).trim().toUpperCase().replace(/\s+/g, '')
    if (preview?.numbers.get(number) !== owner) return false
    const site = await resolve(tx, sale, owner, true)
    if (!site) return false
    origins.push({ bottle_no: number, bottle_id: bottle._id, ...site })
    return true
  }), fromPda)
  if (origins.length !== (preview?.numbers.size || 0)) {
    throw Object.assign(Error('回瓶档案归属已变化，请重新核对'), { cargoCode: 422, code: 422 })
  }
  await rememberOrigins(tx, sale, saleId, origins)
  if (before && origins.length) await tx.collection('crm_sale_records').doc(saleId).update({ pilot_return_origins: sale.pilot_return_origins })
}
module.exports = { applyPickupSale, previewPickups, pickupStockRows }
