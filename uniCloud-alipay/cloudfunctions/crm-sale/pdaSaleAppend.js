'use strict'
const { hash } = require('./webSaleSave')
const { normalizeRows } = require('./mobileSaleCreate')
const { previewPickups } = require('./pilotBillingReturns')
const { assertOffsetSourceEditable } = require('./saleOffsetGuard')
const { assertCustomerAdjustmentSourceMutable } = require('./customerAdjustmentGuardLocal')
const { readComplete } = require('./financialReadLocal')

const first = r => Array.isArray(r.data) ? r.data[0] : r.data
const day = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 10)
const no = row => String(row.bottle_no || '').trim().toUpperCase().replace(/\s+/g, '')
const reject = (message, code = 409) => { throw Object.assign(new Error(message), { code }) }

function eligible(user, sale, now = Date.now()) {
  const bound = user?.mobile_sale_defaults
  return Boolean(sale && sale.created_by === user._id && sale.mobile_create_operation_key && sale.source === 'mobile-sale-v1'
    && sale.biz_mode === 'bottle' && ['kg', 'bottle'].includes(sale.price_unit) && sale.settlement_mode === 'sale'
    && sale.date === day(now) && Number.isFinite(sale.created_at) && day(sale.created_at) === sale.date
    && bound?.vehicle_id && bound.vehicle_id === sale.vehicle_id && bound.vehicle_no && bound.vehicle_no === sale.car_no
    && !(user.mobile_sale_pending_vehicle?.apply_by > 0 && user.mobile_sale_pending_vehicle.apply_by <= now)
    && ![...(sale.out_items || []), ...(sale.back_items || [])].some(r => r.weight_source === 'web_ble'))
}

function version(sale) {
  // Completing the original background receipt may advance updated_at while the driver weighs.
  const { updated_at, mobile_create_state, ...business } = sale
  return hash(business)
}

function merge(sale, outRows, backRows, pickupNumbers = new Map()) {
  if (!outRows.length && !backRows.length) reject('请先称一只要补录的瓶', 400)
  if (!Array.isArray(sale.deposit_rows)) reject('原单存瓶快照缺失，请核对原单')
  const outs = sale.out_items || [], backs = sale.back_items || []
  if (outs.length + outRows.length > 200 || backs.length + backRows.length > 200) reject('补录后出瓶或回瓶超过每单 200 瓶上限', 400)
  const original = [...outs, ...backs]
  const registered = new Set(original.map(no))
  const deposits = new Map(sale.deposit_rows.map(row => [no(row), row]))
  for (const row of sale.out_items || []) deposits.set(no(row), { bottle_no: no(row), bottle_id: row.bottle_id })
  for (const row of sale.back_items || []) deposits.delete(no(row))
  for (const row of [...outRows, ...backRows]) {
    if (registered.has(no(row))) reject(row.bottle_no + ' 号瓶已登记，本单同一瓶不能重复出回')
    registered.add(no(row))
  }
  for (const row of backRows) {
    if (!deposits.delete(no(row)) && !pickupNumbers.has(no(row))) reject(row.bottle_no + ' 号瓶不在原单客户存瓶中，请核对余液瓶')
  }
  for (const row of outRows) {
    if (deposits.has(no(row))) reject(row.bottle_no + ' 号瓶已在客户处，请核对出瓶')
    deposits.set(no(row), { bottle_no: no(row), bottle_id: row.bottle_id })
  }
  if (deposits.size > 1000) reject('补录后存瓶超过每单 1000 瓶上限', 400)
  return { out_items: [...outs, ...outRows], back_items: [...backs, ...backRows],
    deposit_rows: [...deposits.values()], pda_append_revision: (sale.pda_append_revision || 0) + 1 }
}

// Within the transaction the guard sees one snapshot. Page until an empty read
// so a provider's smaller per-request limit cannot truncate a dependency check.
async function readSnapshot(collection, where, { command }) {
  const rows = []
  let cursor = ''
  for (;;) {
    const query = cursor ? command.and([where, { _id: command.gt(cursor) }]) : where
    const page = (await collection.where(query).orderBy('_id', 'asc').limit(200).get()).data
    if (!Array.isArray(page)) reject('账务关联读取未完成，请稍后重试')
    if (!page.length) return rows
    for (const row of page) {
      if (!row._id || row._id <= cursor || rows.length >= 100000) reject('账务关联读取未完成，请稍后重试')
      cursor = row._id
      rows.push(row)
    }
  }
}

function createHandler({ db, writeSaleSource, mobile, resolveCustomerRefs, flowWarnings, canCreate }) {
  return async function append(user, input, requestId, token) {
    const loadSale = async () => first(await db.collection('crm_sale_records').doc(input.sale_id).get())
    let sale = await loadSale()
    if (!eligible(user, sale)) reject('只能补录本人当天同车的 PDA 称重销售单', 403)
    if (version(sale) !== input.base_version) reject('原单已变化，请重新核对原单')
    const review = await mobile.review(sale)
    if (review?.processing_state !== 'completed') reject(review?.warnings?.[0] || '原单关联处理尚未完成，已称明细可保留后再提交')
    if (sale.mobile_create_state !== 'completed') {
      sale = await loadSale()
      if (!sale || !eligible(user, sale) || version(sale) !== input.base_version) reject('原单已变化，请重新核对原单')
      if (sale.mobile_create_state !== 'completed') reject('原单处理状态尚未确认，请稍后重试')
    }
    if (Number(sale.amount_received) || Number(sale.rounding_amount) || sale.apply_offset_credit || sale.offset_enabled
      || sale.payment_status !== 'unpaid' || (sale.offset_use_revision && sale.offset_use_status !== 'completed')) reject('原单已有结算或冲抵记录，请先核对账务')
    const outRows = normalizeRows(input.outRows, '出瓶'), backRows = normalizeRows(input.backRows, '回瓶')
    if ([...outRows, ...backRows].some(row => !['ble_scale', 'filling_reweigh', 'deferred_back_scan', 'temporary_bottle_bypass'].includes(row.weight_source))) reject('补录瓶缺少 PDA 称重记录', 400)
    const delta = { outRows, backRows, depositRows: [], base: { date: sale.date, priceUnit: sale.price_unit, mobileBackWeightDeferred: sale.mobile_back_weight_deferred } }
    const preview = await previewPickups(db, user, sale, backRows, resolveCustomerRefs)
    const patch = merge(sale, outRows, backRows, preview.numbers)
    const customerId = sale.delivery_customer_id || sale.customer_id
    const refs = await resolveCustomerRefs(customerId)
    if (!refs.ok || refs.billingCustomer._id !== sale.customer_id || refs.chain.some(r => r.is_active === false)) reject('原单客户或结算归属已变化，请核对')
    const warnings = await flowWarnings({ date: sale.date, customerId, outRows, backRows: backRows.filter(row => !preview.numbers.has(no(row))) })
    if (warnings.length) reject(warnings.map(w => w.bottle_no + ' 号瓶：' + w.reason).join('；'))
    const proofs = await mobile.verifyRows(delta, token)
    if (sale.mobile_back_weight_deferred) for (const row of backRows) Object.assign(row, { deferred_back_weigh: true, station_back_weigh_status: 'pending' })
    const after = { ...sale, ...patch, updated_at: Date.now() }
    const adjustments = (database, read = readComplete) => assertCustomerAdjustmentSourceMutable({ db: database, command: db.command, readComplete: read,
      customerId: sale.customer_id, targetType: 'sale', targetId: sale._id })
    await adjustments(db)
    await assertOffsetSourceEditable(db, sale, after)
    await writeSaleSource(db, sale, after, async tx => {
      const current = first(await tx.collection('crm_users').doc(user._id).get())
      if (!current || !eligible(current, sale) || current.token !== user.token || current.is_active === false || !canCreate(current)) reject('账号或车辆授权已变化', 403)
      const lockedRefs = await resolveCustomerRefs(customerId, tx)
      if (!lockedRefs.ok || lockedRefs.billingCustomer._id !== sale.customer_id || lockedRefs.chain.some(r => r.is_active === false)) reject('客户或结算归属已变化')
      const ticket = current.mobile_sale_vehicle_ticket
      if (ticket && ticket.id !== input.operation_id && !ticket.saved && !(ticket.expires_at > 0 && ticket.expires_at <= Date.now())) reject('本车已切换至其他销售草稿，请核对')
      const savedAt = Date.now()
      for (const row of [...outRows, ...backRows]) row.added_at = savedAt
      after.updated_at = savedAt
      const actorPatch = { updated_at: Math.max(savedAt, Number(current.updated_at || 0) + 1) }
      if (ticket?.id === input.operation_id) {
        actorPatch.mobile_sale_vehicle_ticket = { ...ticket, saved: true, saved_at: savedAt }
        const pending = current.mobile_sale_pending_vehicle
        if (pending) actorPatch.mobile_sale_pending_vehicle = { ...pending, apply_by: Math.min(pending.apply_by || Infinity, savedAt + 90000) }
      }
      await tx.collection('crm_users').doc(current._id).update(actorPatch)
      for (const doc of lockedRefs.chain) {
        await tx.collection('crm_customers').doc(doc._id).update({ updated_at: Math.max(savedAt, Number(doc.updated_at || 0) + 1) })
      }
      await mobile.assertBottles(delta, tx)
      for (const [direction, rows] of [['back', backRows], ['out', outRows]]) {
        for (const row of rows) {
          const bottle = first(await tx.collection('crm_bottles').doc(row.bottle_id).get())
          if ((direction === 'back' && bottle.current_customer_id !== (preview.numbers.get(no(row)) || customerId)) || (direction === 'out' && bottle.current_customer_id)) reject(row.bottle_no + ' 号瓶的当前归属与本次补录不符')
        }
      }
      const addedProofs = await mobile.lockLabelProofs(tx, proofs, sale.date)
      if (addedProofs.length) after.mobile_filling_label_sources = [...(sale.mobile_filling_label_sources || []), ...addedProofs]
      // Allocation writers share the original sale/source transaction boundary.
      const accountingTx = { command: db.command, collection: name => tx.collection(name) }
      await adjustments(accountingTx, readSnapshot)
      await assertOffsetSourceEditable(accountingTx, sale, after, readSnapshot)
      const update = { ...patch, updated_at: after.updated_at }
      if (addedProofs.length) update.mobile_filling_label_sources = after.mobile_filling_label_sources
      return tx.collection('crm_sale_records').doc(sale._id).update(update)
    }, { user, rows: backRows, resolveCustomerRefs, preview })
    return { code: 0, data: { _id: sale._id } }
  }
}
module.exports = { createHandler, eligible, merge, version }
