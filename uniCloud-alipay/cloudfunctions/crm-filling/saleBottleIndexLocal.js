'use strict'

const { createHash } = require('crypto')
const TABLE = 'crm_sale_bottle_refs'
const CHECKPOINT = 'coverage_v1'
const SALE_FIELDS = { _id: true, date: true, biz_mode: true, created_at: true, updated_at: true,
  back_items: true, out_items: true, agent_sale_items: true }
const directions = ['out_items', 'back_items', 'agent_sale_items']
const normalize = value => String(value ?? '').trim().toUpperCase().replace(/\s+/g, '')
const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 32)
const first = result => Array.isArray(result.data) ? result.data[0] : result.data
function bottleNumbers(sale) {
  const numbers = new Set()
  for (const field of directions) {
    const items = sale?.[field]
    if (!Array.isArray(items)) continue
    for (const row of items) {
      const no = normalize(row?.bottle_no)
      if (no) numbers.add(no)
    }
  }
  return numbers
}
function refKey(no, id) { return hash(no) + hash(id) }

async function updateSaleRefs(database, saleId, before, after) {
  if (!saleId) throw Error('销售单缺少标识，无法维护单瓶索引')
  const old = bottleNumbers(before), next = bottleNumbers(after)
  const refs = database.collection(TABLE)
  for (const no of old) {
    if (!next.has(no)) await refs.doc(refKey(no, saleId)).remove()
  }
  for (const no of next) {
    if (old.has(no)) continue
    const id = refKey(no, saleId)
    const existing = first(await refs.doc(id).get())
    if (!existing) await refs.add({ _id: id, bottle_no: no, sale_id: saleId })
    else if (existing.sale_id !== saleId || existing.bottle_no !== no) throw Error('单瓶销售索引标识冲突')
  }
}

// A contiguous primary-key range avoids Alipay's nested-array and secondary-index
// visibility issues. Links contain identities only; always hydrate the current source.
async function indexedSales(database, command, no, deadline) {
  const refs = database.collection(TABLE)
  const checkpoint = first(await refs.doc(CHECKPOINT).get())
  if (checkpoint?.phase !== 'ready') return null
  const number = normalize(no)
  const prefix = hash(number)
  let cursor = prefix
  const sales = []
  while (true) {
    if (Date.now() >= deadline) throw Error('单瓶销售依据未读完，请重试')
    const range = command.and([{ _id: command.gt(cursor) }, { _id: command.lt(prefix + 'g') }])
    const { data: links } = await refs.where(range).orderBy('_id', 'asc').limit(100).get()
    if (!Array.isArray(links)) throw Error('单瓶销售索引读取不完整')
    if (!links.length) break
    for (const link of links) {
      if (link.bottle_no !== number || !link.sale_id || link._id !== refKey(link.bottle_no, link.sale_id) || link._id <= cursor) {
        throw Error('单瓶销售索引异常，请核查')
      }
      cursor = link._id
    }
    const ids = links.map(link => link.sale_id)
    const { data: rows } = await database.collection('crm_sale_records')
      .where({ _id: command.in(ids) }).field(SALE_FIELDS).limit(ids.length).get()
    if (!Array.isArray(rows)) throw Error('单瓶销售原单读取不完整')
    if (rows.length !== ids.length) {
      const loaded = new Set(rows.map(row => row._id))
      for (const id of ids.filter(id => !loaded.has(id))) {
        const source = first(await database.collection('crm_sale_records').doc(id).get())
        if (source) rows.push(source)
      }
    }
    // A source may have been removed or reassigned during an ordinary preview.
    // Commit-time validation runs the same lookup inside the source transaction.
    for (const row of rows) if (bottleNumbers(row).has(number)) sales.push(row)
  }
  return sales.sort((a,b) => a._id < b._id ? -1 : a._id > b._id ? 1 : 0)
}
module.exports = { TABLE, CHECKPOINT, SALE_FIELDS, bottleNumbers, updateSaleRefs, indexedSales, refKey }
