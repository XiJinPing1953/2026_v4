'use strict'

const { digest } = require('./snapshot')
const { readComplete } = require('./financialReadLocal')

const TYPE = 'move_legacy_receipt_allocation_to_opening_debt'
const ALLOCATIONS = 'crm_customer_allocations'
const RECEIPTS = 'crm_customer_receipts'
const SALES = 'crm_sale_records'
const DEBTS = 'crm_customer_opening_debts'
const isActive = row => !row.status || row.status === 'posted'
const targetId = row => row.target_id || row.sale_id
const isCash = row => !row.allocate_kind || row.allocate_kind === 'receipt'
const sortById = rows => [...rows].sort((left, right) => left._id.localeCompare(right._id))

function compile({ t, change, patch, fen, date, assert, computeSaleAmountsForDoc }) {
  const receipt = t[RECEIPTS].find(row => row._id === change.receipt_id)
  assert(receipt?.status === 'posted' && receipt.source_type === 'customer_statement' && receipt.entry_kind === 'prepay', '仅支持已入账的客户对账旧收款')
  const amount = fen(change.amount)
  const bizDate = date(change.biz_date)
  assert(amount > 0 && receipt.biz_date === bizDate && fen(receipt.amount) === fen(change.receipt_amount), '原收款日期或金额不符')
  assert(!receipt.receipt_adjustment_status && !receipt.intake_id && !fen(receipt.cash_refunded_amount) && !fen(receipt.offset_cash_refunded_amount) &&
    !fen(receipt.rounding_amount) && !fen(receipt.rounding_allocated_amount) && !fen(receipt.unallocated_amount), '旧收款存在调整、退款、抹零或待分配金额')
  assert(!t.crm_cashier_intakes.some(row => row.receipt_id === receipt._id) && !t[RECEIPTS].some(row =>
    isActive(row) && row._id !== receipt._id && (row.source_id === receipt._id || (row.refund_sources || []).some(link => link.id === receipt._id))), '旧收款存在关联到账或下游单据')

  const allocations = t[ALLOCATIONS].filter(isActive)
  const own = allocations.filter(row => row.receipt_id === receipt._id)
  const moved = own.find(row => row._id === change.allocation_id)
  const originalDebt = own.find(row => row._id === change.opening_allocation_id)
  assert(moved?.target_type === 'sale' && targetId(moved) === change.sale_id && fen(moved.allocate_amount) === amount, '原销售分配与确认金额不符')
  assert(originalDebt?.target_type === 'opening_debt' && targetId(originalDebt) === change.opening_debt_id, '原款未分配至指定历史欠款')
  assert(own.length === 2 && own.every(row => isCash(row) && row.biz_date === bizDate) &&
    fen(originalDebt.allocate_amount) > 0 && fen(originalDebt.allocate_amount) + amount === fen(receipt.allocated_amount) &&
    fen(receipt.allocated_amount) === fen(receipt.amount), '原收款分配不守恒或有独立分配日期')

  const sale = t[SALES].find(row => row._id === change.sale_id)
  const debt = t[DEBTS].find(row => row._id === change.opening_debt_id)
  assert(sale && isActive(sale) && sale.price_unit === 'kg' && [undefined, '', 'sale'].includes(sale.settlement_mode), '仅支持普通 kg 销售')
  assert(debt?.status === 'posted' && debt.source_type === 'customer_opening_debt_manual' && (debt.money_scale ?? 2) === 2, '仅支持普通两位金额历史欠款')
  assert(date(sale.date) === moved.sale_date && date(debt.biz_date) === originalDebt.sale_date &&
    sale.date <= bizDate && debt.biz_date <= bizDate && ['period', 'checked'].includes(receipt.allocation_mode), '原分配目标日期不符')
  assert(!t.crm_vouchers.some(row => !['void', 'voided', 'cancelled'].includes(row.status) && [row.source, row.source_key, row.sale_id, row.receipt_id].some(value =>
    [sale._id, `sale:${sale._id}`, receipt._id, `receipt:${receipt._id}`].includes(value))), '原销售或收款已有有效凭证，须先核对')

  const linkedTo = (kind, id) => {
    const linked = allocations.filter(row => row.target_id === id || row.sale_id === id)
    assert(linked.every(row => row.target_type === kind && targetId(row) === id), '目标存在不一致的分配关联')
    return linked
  }
  const verifiedCash = rows => {
    assert(rows.every(row => isCash(row) && fen(row.allocate_amount) > 0 && t[RECEIPTS].some(source =>
      source._id === row.receipt_id && source.status === 'posted' && ['customer_statement', 'cashier_intake', 'manual', 'legacy_received_confirmation'].includes(source.source_type))), '目标存在非现金分配或已失效来源')
    return rows.reduce((sum, row) => sum + fen(row.allocate_amount), 0)
  }
  const saleRequired = fen(computeSaleAmountsForDoc(sale).amounts.effective_should_receive)
  const debtRequired = fen(debt.amount) - fen(debt.rounding_amount)
  const saleReceived = verifiedCash(linkedTo('sale', sale._id))
  const debtReceived = verifiedCash(linkedTo('opening_debt', debt._id))
  assert(saleReceived === fen(sale.amount_received) && saleReceived >= amount && saleRequired >= saleReceived && !fen(sale.receipt_rounding_amount), '销售已收无完整依据')
  assert(debtReceived === fen(debt.amount_received) && debtRequired - debtReceived === fen(debt.outstanding) &&
    debtRequired - debtReceived >= amount && !fen(debt.receipt_rounding_amount), '历史欠款原值不符或余额不足')

  const nextSale = saleReceived - amount
  const nextDebt = debtReceived + amount
  const allocationTargets = [{ target_type: 'opening_debt', target_id: debt._id }]
  patch(SALES, sale, { amount_received: nextSale / 100, payment_status: nextSale > 0 ? 'partial' : 'unpaid' })
  patch(DEBTS, debt, { amount_received: nextDebt / 100, outstanding: (debtRequired - nextDebt) / 100,
    payment_status: nextDebt === debtRequired ? 'paid' : 'partial' })
  // Preserve allocation IDs, amounts, source dates and original actor. The complete prior link is kept in the operation backup.
  patch(ALLOCATIONS, moved, { target_type: 'opening_debt', target_id: debt._id, sale_id: debt._id,
    sale_date: debt.biz_date, target_title: originalDebt.target_title, allocation_mode: 'checked', allocation_start_date: '',
    allocation_end_date: '', allocation_targets: allocationTargets })
  patch(RECEIPTS, receipt, { allocation_mode: 'checked', allocation_start_date: '', allocation_end_date: '', allocation_targets: allocationTargets })
  return { type: TYPE, receipt_id: receipt._id, sale_id: sale._id, opening_debt_id: debt._id,
    moved_amount: amount / 100, sale_outstanding_after: (saleRequired - nextSale) / 100,
    opening_outstanding_after: (debtRequired - nextDebt) / 100, new_receipts: 0 }
}

function linkedRows(tables, { receipt_id, sale_id, opening_debt_id }) {
  const ids = [sale_id, opening_debt_id]
  return tables[ALLOCATIONS].filter(row => row.receipt_id === receipt_id || ids.includes(row.target_id) || ids.includes(row.sale_id))
}

async function checkLinks(db, tables, scope) {
  const { command } = db
  const ids = [scope.sale_id, scope.opening_debt_id]
  const rows = await readComplete(db.collection(ALLOCATIONS), command.or([
    { receipt_id: scope.receipt_id }, { target_id: command.in(ids) }, { sale_id: command.in(ids) }
  ]), { command, source: 'legacy_receipt_allocation_links' })
  if (digest(sortById(rows)) !== digest(sortById(linkedRows(tables, scope)))) throw Error('事务期间收款分配关联已变化')
}

module.exports = { TYPE, compile, linkedRows, checkLinks }
