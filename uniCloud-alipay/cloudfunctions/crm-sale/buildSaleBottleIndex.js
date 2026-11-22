'use strict'

const { TABLE, CHECKPOINT, SALE_FIELDS, bottleNumbers, updateSaleRefs, refKey } = require('./saleBottleIndexLocal')
const first = result => Array.isArray(result.data) ? result.data[0] : result.data

// Commit derived rows and their cursor together. A verification repair leaves
// the cursor on the previous page until a new transaction confirms the repair.
async function advanceSaleBottleIndex(db, batchSize = 5, reverify = false) {
  const limit = Math.max(1, Math.min(10, Math.trunc(Number(batchSize)) || 5))
  const tx = await db.startTransaction()
  try {
    const refs = tx.collection(TABLE)
    const marker = refs.doc(CHECKPOINT)
    const saved = first(await marker.get())
    const state = saved || { phase: 'build', cursor: '', scanned: 0 }
    if (state.phase === 'ready') {
      if (reverify !== true) { await tx.rollback(); return state }
      const next = { phase: 'verify', cursor: '', scanned: 0 }
      await marker.update(next)
      await tx.commit()
      return next
    }
    if (!['build', 'verify'].includes(state.phase)) throw Error('销售索引进度无效')
    const where = state.cursor ? { _id: db.command.gt(state.cursor) } : {}
    const { data: rows } = await tx.collection('crm_sale_records').where(where).field(SALE_FIELDS)
      .orderBy('_id', 'asc').limit(limit).get()
    if (!Array.isArray(rows)) throw Error('销售源单分页不完整')
    let cursor = state.cursor
    let repaired = false
    for (const row of rows) {
      if (!row._id || row._id <= cursor) throw Error('销售源单游标无效')
      cursor = row._id
      if (state.phase === 'build') {
        await updateSaleRefs(tx, row._id, null, row)
        continue
      }
      for (const no of bottleNumbers(row)) {
        const entry = first(await refs.doc(refKey(no, row._id)).get())
        if (!entry) {
          await updateSaleRefs(tx, row._id, null, row)
          repaired = true
          break
        }
        if (entry.sale_id !== row._id || entry.bottle_no !== no) throw Error('销售单与瓶号索引不一致，覆盖校验未完成')
      }
    }
    let next = { phase: state.phase, cursor, scanned: state.scanned + rows.length }
    if (repaired) next = { phase: state.phase, cursor: state.cursor, scanned: state.scanned }
    if (!rows.length) {
      next = state.phase === 'build' ? { phase: 'verify', cursor: '', scanned: 0 }
        : { phase: 'ready', cursor, scanned: state.scanned }
    }
    if (saved) await marker.update(next)
    else await refs.add({ _id: CHECKPOINT, ...next })
    await tx.commit()
    return next
  } catch (error) {
    await tx.rollback().catch(() => {})
    throw error
  }
}
module.exports = { advanceSaleBottleIndex }
