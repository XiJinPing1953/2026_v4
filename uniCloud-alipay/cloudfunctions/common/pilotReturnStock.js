'use strict'

// The financial source stays with the selected customer. Only the original site's
// physical bottle ledger consumes a return collected at its billing customer.
const deliveryId = sale => sale.delivery_customer_id || sale.customer_id
const ownerIds = sale => [...new Set((sale?.pilot_return_origins || []).map(item => item.customer_id))]
function stockRow(sale, owner) {
  if (!sale.pilot_return_origins?.length) return sale
  const originals = new Map(sale.pilot_return_origins.map(item => [item.bottle_no, item.customer_id]))
  const delivery = deliveryId(sale)
  const back_items = (sale.back_items || []).filter(row => (originals.get(row.bottle_no) || delivery) === owner)
  // A return-only bill cannot turn into an opening-balance entry when all its bottles belong to other sites.
  return { ...sale, out_items: owner === delivery ? sale.out_items : [], back_items, deposit_rows: [] }
}
module.exports = { ownerIds, stockRow }
