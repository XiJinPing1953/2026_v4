'use strict'

const crypto = require('crypto')
const saleAccounting = require('./saleAccountingLocal')
const { inventoryTon, kgToTon } = require('./gasInventoryPrecisionLocal')

const AUDIT_ACTION = 'sale_back_bottle_repair_v1'
const AUDIT_ACTIONS = {
	back_replace: 'sale_back_bottle_repair_v1',
	out_replace: 'sale_out_bottle_repair_v2',
	weight_fix: 'sale_bottle_weight_repair_v2'
}
const REPAIR_PAGE_PATH = '/pages/sale/back-bottle-repair'

const RECEIVABLE_ACCOUNT = { code: '1122', name: '应收账款' }
const REVENUE_ACCOUNT = { code: '6001', name: '主营业务收入' }
const CASH_ACCOUNT = { code: '1001', name: '库存现金' }
const BANK_ACCOUNT = { code: '1002', name: '银行存款' }
const WECHAT_ACCOUNT = { code: '1002-WECHAT', name: '银行存款-微信' }
const ALIPAY_ACCOUNT = { code: '1002-ALIPAY', name: '银行存款-支付宝' }
const CHECK_ACCOUNT = { code: '1002-CHECK', name: '银行存款-支票' }

function text(value) {
	return value == null ? '' : String(value).trim()
}

function normNo(value) {
	return text(value).toUpperCase().replace(/\s+/g, '')
}

function toNum(value, fallback = 0) {
	if (value === '' || value == null || typeof value === 'boolean') return fallback
	const n = Number(value)
	return Number.isFinite(n) ? n : fallback
}

function parseOptionalNum(value) {
	if (value === '' || value == null || typeof value === 'boolean') return null
	const n = Number(value)
	return Number.isFinite(n) ? n : NaN
}

function round3(value) {
	return Math.round(toNum(value, 0) * 1000) / 1000
}

function fix2(value) {
	return Number(toNum(value, 0).toFixed(2))
}

function first(res) {
	return (Array.isArray(res?.data) ? res.data[0] : res?.data) || null
}

function rowsOf(res) {
	return Array.isArray(res?.data) ? res.data : []
}

function stable(value) {
	if (Array.isArray(value)) return value.map(stable)
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.keys(value).sort().map((k) => [k, stable(value[k])]))
	}
	return value
}

function sha256(value) {
	return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex')
}

function hash32(value) {
	return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 32)
}

function saleRefId(bottleNo, saleId) {
	return `${hash32(bottleNo)}_${saleId}`
}

function normalizeMode(rawMode) {
	const m = text(rawMode).toLowerCase()
	if (m === 'out_replace' || m === 'weight_fix' || m === 'back_replace') return m
	return 'back_replace'
}

function auditActionForMode(mode) {
	return AUDIT_ACTIONS[normalizeMode(mode)] || AUDIT_ACTION
}

function auditLogId(operationId, mode = 'back_replace') {
	const action = auditActionForMode(mode)
	return `sale_repair_${hash32(`${action}:${operationId}`)}`
}

function bottleNoCond(command, bottleNo) {
	const clean = normNo(bottleNo)
	if (/^\d+$/.test(clean) && command && typeof command.in === 'function') {
		return command.in([clean, Number(clean)])
	}
	return clean
}

function validOperationId(value) {
	return typeof value === 'string' && /^[a-zA-Z0-9_-]{12,100}$/.test(value)
}

function canUseRepairTool(user, acl, action) {
	if (!user || user.is_active === false) return false
	if (user.role === 'pda_operator' || user.role_template === 'pda_operator') return false
	if (acl && typeof acl.isSafetyInspector === 'function' && acl.isSafetyInspector(user)) return false
	if (acl && typeof acl.isSuperAdmin === 'function' && acl.isSuperAdmin(user)) return true
	if (acl && typeof acl.hasPagePermission === 'function') {
		return Boolean(acl.hasPagePermission(user, REPAIR_PAGE_PATH, action))
	}
	return false
}

function resolvePaymentAccount(paymentMethod) {
	const m = text(paymentMethod).toLowerCase()
	if (!m || m === 'on_account' || m === '挂账') return null
	if (m === 'cash' || m === '现金') return CASH_ACCOUNT
	if (m === 'bank' || m === '银行' || m === '转账' || m === '银行转账') return BANK_ACCOUNT
	if (m === 'wechat' || m === '微信') return WECHAT_ACCOUNT
	if (m === 'alipay' || m === '支付宝') return ALIPAY_ACCOUNT
	if (m === 'check' || m === 'cheque' || m === '支票') return CHECK_ACCOUNT
	return null
}

function normalizePeriod(date) {
	const parts = text(date).split('-')
	return parts.length >= 2 ? `${parts[0]}-${parts[1]}` : ''
}

function parseSaleEventAt(dateStr, fallbackNow) {
	const day = text(dateStr).slice(0, 10)
	if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
		const ts = Date.parse(`${day}T00:00:00+08:00`)
		if (Number.isFinite(ts)) return ts
	}
	return fallbackNow
}

async function findLaterFillings(database, command, bottleCond, saleDate, saleCreatedAt) {
	if (!saleDate) return []
	const afterDay = await strictWhereGet(database, 'crm_fillings', { bottle_no: bottleCond, date: command.gt(saleDate) }, { limit: 5 })
	if (afterDay.length > 0) return afterDay
	const sameDay = await strictWhereGet(database, 'crm_fillings', { bottle_no: bottleCond, date: saleDate }, { limit: 10 })
	return sameDay.filter((f) => toNum(f.created_at, 0) > saleCreatedAt)
}

function derivePaymentStatus(effectiveShouldReceive, amountReceived) {
	const eff = fix2(effectiveShouldReceive)
	const received = fix2(amountReceived)
	if (eff <= 0) return 'paid'
	if (received >= eff) return 'paid'
	if (received > 0) return 'partial'
	return 'unpaid'
}

function buildSaleVoucherEntries(saleDoc, effectiveShouldReceive, amountReceived) {
	const summary = `${text(saleDoc.customer_name)} 销售收入`
	const receivedRaw = toNum(amountReceived, 0)
	const total = fix2(effectiveShouldReceive)
	if (total === 0) return []
	const paymentAccount = resolvePaymentAccount(saleDoc && saleDoc.payment_method)

	if (total < 0) {
		const refundTotal = fix2(Math.abs(total))
		const refundPaid = paymentAccount && receivedRaw < 0 ? fix2(Math.min(Math.abs(receivedRaw), refundTotal)) : 0
		const refundRemain = fix2(refundTotal - refundPaid)
		const entries = []
		if (refundPaid > 0 && paymentAccount) {
			entries.push({ account_code: paymentAccount.code, account_name: paymentAccount.name, direction: 'credit', amount: refundPaid, summary })
		}
		if (refundRemain > 0) {
			entries.push({ account_code: RECEIVABLE_ACCOUNT.code, account_name: RECEIVABLE_ACCOUNT.name, direction: 'credit', amount: refundRemain, summary })
		}
		entries.push({ account_code: REVENUE_ACCOUNT.code, account_name: REVENUE_ACCOUNT.name, direction: 'debit', amount: refundTotal, summary })
		return entries
	}

	let received = fix2(Math.min(Math.max(receivedRaw, 0), total))
	let receivable = fix2(total - received)
	if (!paymentAccount) {
		received = 0
		receivable = total
	}
	const entries = []
	if (received > 0 && paymentAccount) {
		entries.push({ account_code: paymentAccount.code, account_name: paymentAccount.name, direction: 'debit', amount: received, summary })
	}
	if (receivable > 0) {
		entries.push({ account_code: RECEIVABLE_ACCOUNT.code, account_name: RECEIVABLE_ACCOUNT.name, direction: 'debit', amount: receivable, summary })
	}
	entries.push({ account_code: REVENUE_ACCOUNT.code, account_name: REVENUE_ACCOUNT.name, direction: 'credit', amount: total, summary })
	return entries
}

async function resolveUniqueBottle(database, command, bottleNo) {
	const clean = normNo(bottleNo)
	if (!clean) return { ok: false, msg: '瓶号不能为空', bottle: null }
	const list = rowsOf(await database.collection('crm_bottles').where({ bottle_no: bottleNoCond(command, clean) }).limit(2).get())
	if (list.length === 0) return { ok: false, msg: `钢瓶 ${clean} 档案不存在`, bottle: null }
	if (list.length > 1) return { ok: false, msg: `钢瓶 ${clean} 存在重复档案，请先合并后再修复`, bottle: null }
	const bottle = list[0]
	if (bottle.is_active === false) return { ok: false, msg: `钢瓶 ${clean} 当前已停用，请先启用后再修复`, bottle: null }
	return { ok: true, msg: '', bottle }
}

async function strictGetDoc(database, collectionName, id) {
	if (!id) return null
	return first(await database.collection(collectionName).doc(id).get())
}

async function safeGetDoc(database, collectionName, id) {
	if (!id) return null
	try {
		return first(await database.collection(collectionName).doc(id).get())
	} catch (err) {
		if (isMissingCollectionError(err)) return null
		throw err
	}
}

function isMissingCollectionError(err) {
	const msg = String(err?.message || err || '').toLowerCase()
	return msg.includes('not found') || msg.includes('not exist') || msg.includes("doesn't exist") || msg.includes('不存在')
}

async function strictWhereGet(database, collectionName, where, { orderBy = null, limit = 50 } = {}) {
	let query = database.collection(collectionName).where(where)
	if (orderBy) query = query.orderBy(orderBy.field, orderBy.order || 'desc')
	if (limit) query = query.limit(limit)
	return rowsOf(await query.get())
}

async function safeWhereGet(database, collectionName, where, options = {}) {
	try {
		return await strictWhereGet(database, collectionName, where, options)
	} catch (err) {
		if (isMissingCollectionError(err)) return []
		throw err
	}
}

function computeBottleAmountsSafe(saleDoc) {
	try {
		return { ok: true, ...saleAccounting.computeSaleAmountsForDoc(saleDoc) }
	} catch (err) {
		return { ok: false, msg: err?.message || '销售单结算归属待核，暂不能修改金额' }
	}
}

function resolveTargetWeights({ side, baseTare, oldGross, oldNet, rawGross, rawNet, allowUnchanged = false }) {
	const issues = []
	const tare = round3(toNum(baseTare, 0))
	if (!(tare >= 0)) {
		issues.push('钢瓶皮重无效，无法校验毛重与净重一致性')
		return { ok: false, issues, gross: oldGross, tare, net: oldNet }
	}
	const parsedGross = parseOptionalNum(rawGross)
	const parsedNet = parseOptionalNum(rawNet)
	if (Number.isNaN(parsedGross)) issues.push('修正毛重必须为有效数字')
	if (Number.isNaN(parsedNet)) issues.push('修正净重必须为有效数字')
	if (issues.length) return { ok: false, issues, gross: oldGross, tare, net: oldNet }

	let nextGross = oldGross
	let nextNet = oldNet

	if (parsedGross == null && parsedNet == null) {
		nextNet = round3(oldNet)
		nextGross = round3(tare + nextNet)
	} else if (parsedGross != null && parsedNet != null) {
		nextGross = round3(parsedGross)
		nextNet = round3(parsedNet)
		const expectedNet = round3(nextGross - tare)
		if (Math.abs(expectedNet - nextNet) > 0.05) {
			issues.push(`毛重(${nextGross}kg) - 皮重(${tare}kg) = ${expectedNet}kg，与输入净重(${nextNet}kg)不一致`)
		}
	} else if (parsedGross != null) {
		nextGross = round3(parsedGross)
		nextNet = round3(nextGross - tare)
	} else {
		nextNet = round3(parsedNet)
		nextGross = round3(tare + nextNet)
	}

	if (side === 'out') {
		if (!(nextNet > 0)) issues.push('出瓶净重必须大于 0 kg')
		if (!(nextGross > tare)) issues.push(`出瓶毛重(${nextGross}kg)必须大于皮重(${tare}kg)`)
	} else {
		if (nextNet < 0) issues.push('回瓶净重不能为负数')
		if (nextGross < tare - 0.001) issues.push(`回瓶毛重(${nextGross}kg)不能小于皮重(${tare}kg)`)
	}
	if (nextNet > 500 || nextGross > 1000) {
		issues.push('单瓶重量超出合理范围，请核对输入数值')
	}
	if (!allowUnchanged && round3(nextGross) === round3(oldGross) && round3(nextNet) === round3(oldNet)) {
		issues.push('修正后的毛重和净重与原记录一致，无需提交')
	}

	return {
		ok: issues.length === 0,
		issues,
		gross: round3(nextGross),
		tare,
		net: round3(nextNet)
	}
}

async function inspectFinancialAndInventoryImpact(database, {
	sale,
	nextSale,
	issues
}) {
	const saleId = text(sale._id)
	const beforeCalc = computeBottleAmountsSafe(sale)
	const afterCalc = computeBottleAmountsSafe(nextSale)

	const beforeAmounts = beforeCalc.ok ? beforeCalc.amounts : null
	const afterAmounts = afterCalc.ok ? afterCalc.amounts : null
	const beforeTotalNet = beforeAmounts ? round3(beforeAmounts.total_net_weight) : 0
	const afterTotalNet = afterAmounts ? round3(afterAmounts.total_net_weight) : 0
	const netDeltaKg = round3(afterTotalNet - beforeTotalNet)

	const beforeShould = beforeAmounts ? fix2(beforeAmounts.should_receive) : fix2(sale.should_receive)
	const afterShould = afterAmounts ? fix2(afterAmounts.should_receive) : beforeShould
	const shouldDelta = fix2(afterShould - beforeShould)

	const beforeEffShould = beforeAmounts ? fix2(beforeAmounts.effective_should_receive) : beforeShould
	const afterEffShould = afterAmounts ? fix2(afterAmounts.effective_should_receive) : beforeEffShould
	const effectiveShouldDelta = fix2(afterEffShould - beforeEffShould)

	const amountChanged = shouldDelta !== 0 || effectiveShouldDelta !== 0
	const inventoryChanged = netDeltaKg !== 0

	if (amountChanged && (!beforeCalc.ok || !afterCalc.ok)) {
		issues.push(beforeCalc.msg || afterCalc.msg || '销售单结算归属待核，暂不能修改金额')
	}

	const voucherSource = `sale:${saleId}`
	const [
		vouchersList,
		gasMovements,
		allocByTarget,
		allocBySale,
		offsetReceipts,
		customerDoc
	] = await Promise.all([
		strictWhereGet(database, 'crm_vouchers', { source: voucherSource }, { limit: 5 }),
		strictWhereGet(database, 'crm_gas_inventory_movements', { source_type: 'sale', source_id: saleId }, { limit: 5 }),
		amountChanged ? strictWhereGet(database, 'crm_customer_allocations', { target_id: saleId }, { limit: 20 }) : Promise.resolve([]),
		amountChanged ? strictWhereGet(database, 'crm_customer_allocations', { sale_id: saleId }, { limit: 20 }) : Promise.resolve([]),
		amountChanged ? strictWhereGet(database, 'crm_customer_receipts', { source_id: saleId }, { limit: 20 }) : Promise.resolve([]),
		amountChanged && text(sale.customer_id) ? strictGetDoc(database, 'crm_customers', text(sale.customer_id)) : Promise.resolve(null)
	])

	if (vouchersList.length > 1) {
		issues.push('关联财务凭证存在多条重复记录，请先核实财务凭证后再修复')
	}
	const voucherDoc = vouchersList[0] || null

	if (amountChanged) {
		if (voucherDoc && voucherDoc.status === 'posted') {
			issues.push('关联财务凭证已过账（posted），不能修改销售金额，请先反过账或由财务处理')
		} else if (voucherDoc && voucherDoc.status !== 'draft') {
			issues.push(`关联财务凭证状态异常（${voucherDoc.status || '未知'}），暂不能自动联动更新`)
		}

		const activeAllocs = [...allocByTarget, ...allocBySale].filter(
			(row) => row && !['void', 'voided', 'cancelled'].includes(text(row.status).toLowerCase())
		)
		if (activeAllocs.length > 0) {
			issues.push('本单已存在收款核销或冲抵分配记录，修改应收会产生核销冲突，请先撤销关联分配后再修复')
		}

		const hasOffsetCredit = offsetReceipts.some((row) => text(row?.source_type).startsWith('sale_offset_credit'))
		if (hasOffsetCredit) {
			issues.push('本单已产生冲抵来源记录，修改应收会导致冲抵金额冲突，请先核对冲抵账务')
		}

		if (sale.offset_use_revision && sale.offset_use_status !== 'completed') {
			issues.push('本单使用冲抵款的处理尚未完成，暂不能修改金额')
		}
		if (sale.offset_sync_revision && sale.offset_sync_status !== 'completed') {
			issues.push('本单冲抵入池同步尚未完成，暂不能修改金额')
		}

		const received = fix2(toNum(sale.amount_received, 0))
		const rounding = fix2(Math.max(toNum(sale.rounding_amount, 0), 0))
		if (rounding > 0 && afterShould > 0 && afterShould < rounding) {
			issues.push(`修正后应收 ¥${afterShould} 小于本单抹零金额 ¥${rounding}，请先核对抹零设置后再修复`)
		}
		if (received > 0 && afterEffShould < received) {
			issues.push(`本单已实收 ¥${received} 大于修正后有效应收 ¥${afterEffShould}，存在收款核销冲突，请先核对实收记录`)
		}
		if (received > 0 && afterEffShould < 0) {
			issues.push('修正后有效应收为负但本单存在正数实收，存在收款核销冲突')
		}
	}

	const gasMovementDoc = gasMovements[0] || null
	const nextSaleKg = round3(afterTotalNet)
	const nextInventoryTon = kgToTon(nextSaleKg)
	const nextVoucherEntries = amountChanged && voucherDoc && voucherDoc.status === 'draft'
		? buildSaleVoucherEntries(nextSale, afterEffShould, sale.amount_received)
		: []

	return {
		beforeAmounts,
		afterAmounts,
		beforeTotalNet,
		afterTotalNet,
		netDeltaKg,
		beforeShould,
		afterShould,
		shouldDelta,
		beforeEffShould,
		afterEffShould,
		effectiveShouldDelta,
		amountChanged,
		inventoryChanged,
		voucherDoc,
		nextVoucherEntries,
		gasMovementDoc,
		nextSaleKg,
		nextInventoryTon,
		customerDoc
	}
}

async function inspectCommonSale(database, { recordId, webSaleGuard, mobileSaleGuard, isHiddenSale, issues }) {
	const saleId = text(recordId)
	if (!saleId) issues.push('缺少销售单 ID')

	const rawSale = saleId ? await strictGetDoc(database, 'crm_sale_records', saleId) : null
	const hidden = rawSale && isHiddenSale ? Boolean(await isHiddenSale(rawSale)) : false
	const sale = hidden ? null : rawSale
	if (saleId && !sale) issues.push('未找到对应销售单')
	if (sale && sale.biz_mode !== 'bottle') issues.push('仅支持瓶装模式销售单的修复操作')

	if (sale && webSaleGuard) {
		try {
			await webSaleGuard(sale)
		} catch (err) {
			issues.push(err?.message || '本单关联处理尚未完成，暂不能修复')
		}
	}
	if (sale && mobileSaleGuard) {
		const mGuard = await mobileSaleGuard(sale)
		if (mGuard) issues.push(mGuard.msg || '原手机销售请求仍在执行，暂不能修复')
	}
	return { saleId, sale }
}

async function inspectBackReplaceContext(database, command, params) {
	const {
		recordId,
		oldBottleNo,
		newBottleNo,
		webSaleGuard = null,
		mobileSaleGuard = null,
		isHiddenSale = null
	} = params
	const oldNo = normNo(oldBottleNo)
	const newNo = normNo(newBottleNo)
	const issues = []

	if (!oldNo) issues.push('请输入原回瓶号')
	if (!newNo) issues.push('请输入更正后的新回瓶号')
	if (oldNo && newNo && oldNo === newNo) issues.push('原回瓶号与新回瓶号不能相同')

	const { saleId, sale } = await inspectCommonSale(database, { recordId, webSaleGuard, mobileSaleGuard, isHiddenSale, issues })

	const outItems = Array.isArray(sale?.out_items) ? sale.out_items : []
	const backItems = Array.isArray(sale?.back_items) ? sale.back_items : []
	const oldBackRows = oldNo ? backItems.filter((row) => normNo(row?.bottle_no) === oldNo) : []
	const newBackRows = newNo ? backItems.filter((row) => normNo(row?.bottle_no) === newNo) : []
	const newOutRows = newNo ? outItems.filter((row) => normNo(row?.bottle_no) === newNo) : []

	if (sale) {
		if (oldBackRows.length === 0) issues.push(`本单回瓶明细中未找到 ${oldNo}`)
		if (oldBackRows.length > 1) issues.push(`本单回瓶明细中 ${oldNo} 重复出现 ${oldBackRows.length} 次，暂不支持直接替换`)
		if (newBackRows.length > 0) issues.push(`本单回瓶明细中已存在 ${newNo}，不能重复替换`)
		if (newOutRows.length > 0) issues.push(`本单出瓶明细中已存在 ${newNo}，同单不能既出又回`)
	}

	const [oldResolved, newResolved] = await Promise.all([
		oldNo ? resolveUniqueBottle(database, command, oldNo) : Promise.resolve({ ok: false, msg: '', bottle: null }),
		newNo ? resolveUniqueBottle(database, command, newNo) : Promise.resolve({ ok: false, msg: '', bottle: null })
	])
	if (oldNo && !oldResolved.ok && oldResolved.msg) issues.push(oldResolved.msg)
	if (newNo && !newResolved.ok && newResolved.msg) issues.push(newResolved.msg)

	const oldBottle = oldResolved.bottle
	const newBottle = newResolved.bottle
	const oldId = text(oldBottle?._id)
	const newId = text(newBottle?._id)
	const vehicleId = text(sale?.vehicle_id)
	const saleDate = text(sale?.date).slice(0, 10)
	const saleCreatedAt = toNum(sale?.created_at, 0)
	const oldCond = oldNo ? bottleNoCond(command, oldNo) : ''
	const newCond = newNo ? bottleNoCond(command, newNo) : ''

	const [
		movesOldOnSale,
		movesNewOnSale,
		refsOldOnSale,
		refsNewOnSale,
		laterFillsOld,
		laterFillsNew,
		allMovesOld,
		allMovesNew,
		saleCargoBatches,
		vehHead,
		claimOld,
		claimNew,
		cycleHeadOld,
		cycleHeadNew,
		cyclesOld
	] = sale && oldBottle && newBottle ? await Promise.all([
		strictWhereGet(database, 'crm_bottle_movements', { source_id: saleId, bottle_no: oldCond, type: 'back' }, { limit: 20 }),
		strictWhereGet(database, 'crm_bottle_movements', { source_id: saleId, bottle_no: newCond, type: 'back' }, { limit: 20 }),
		strictWhereGet(database, 'crm_sale_bottle_refs', { sale_id: saleId, bottle_no: oldCond }, { limit: 20 }),
		strictWhereGet(database, 'crm_sale_bottle_refs', { sale_id: saleId, bottle_no: newCond }, { limit: 20 }),
		saleDate ? findLaterFillings(database, command, oldCond, saleDate, saleCreatedAt) : Promise.resolve([]),
		saleDate ? findLaterFillings(database, command, newCond, saleDate, saleCreatedAt) : Promise.resolve([]),
		strictWhereGet(database, 'crm_bottle_movements', { bottle_no: oldCond }, { orderBy: { field: 'date', order: 'desc' }, limit: 20 }),
		strictWhereGet(database, 'crm_bottle_movements', { bottle_no: newCond }, { orderBy: { field: 'date', order: 'desc' }, limit: 20 }),
		safeWhereGet(database, 'crm_vehicle_cargo_batches', { saleId }, { limit: 20 }),
		vehicleId ? safeGetDoc(database, 'crm_vehicle_cargo_heads', vehicleId) : Promise.resolve(null),
		safeGetDoc(database, 'crm_vehicle_cargo_bottles', oldId),
		safeGetDoc(database, 'crm_vehicle_cargo_bottles', newId),
		safeWhereGet(database, 'crm_bottle_cycle_heads', { bottle_id: oldId }, { limit: 5 }),
		safeWhereGet(database, 'crm_bottle_cycle_heads', { bottle_id: newId }, { limit: 5 }),
		safeWhereGet(database, 'crm_bottle_cycles', { bottle_id: oldId }, { limit: 20 })
	]) : [[], [], [], [], [], [], [], [], [], null, null, null, [], [], []]

	if (laterFillsOld.length > 0) issues.push(`${oldNo} 在本单日期(${saleDate})之后已有新的充装记录(${laterFillsOld[0].date})，不能直接替换`)
	if (laterFillsNew.length > 0) issues.push(`${newNo} 在本单日期(${saleDate})之后已有新的充装记录(${laterFillsNew[0].date})，不能直接替换`)

	const laterMovesOld = allMovesOld.filter((m) => text(m.source_id) !== saleId && (text(m.date) > saleDate || (text(m.date) === saleDate && toNum(m.created_at, 0) > saleCreatedAt)))
	const laterMovesNew = allMovesNew.filter((m) => text(m.source_id) !== saleId && (text(m.date) > saleDate || (text(m.date) === saleDate && toNum(m.created_at, 0) > saleCreatedAt)))
	if (laterMovesOld.length > 0) issues.push(`${oldNo} 在本单之后已有新的流转记录(${laterMovesOld[0].date} ${laterMovesOld[0].type})，不能直接替换`)
	if (laterMovesNew.length > 0) issues.push(`${newNo} 在本单之后已有新的流转记录(${laterMovesNew[0].date} ${laterMovesNew[0].type})，不能直接替换`)

	if (claimNew && text(claimNew.vehicleId) && text(claimNew.vehicleId) !== vehicleId) issues.push(`${newNo} 当前仍在其他车辆占用中，不能直接替换`)
	if (claimOld && text(claimOld.vehicleId) && text(claimOld.vehicleId) !== vehicleId) issues.push(`${oldNo} 当前已被其他车辆占用，不能直接替换`)

	const saleBackBatches = saleCargoBatches.filter((b) =>
		b.direction === 'sale_back' && (b.bottles || []).some((x) => normNo(x?.no) === oldNo || text(x?.id) === oldId)
	)
	const saleBackMinRev = saleBackBatches.length ? Math.min(...saleBackBatches.map((b) => toNum(b.revision, 0))) : 0
	const candidateUnloads = (saleBackBatches.length && vehicleId)
		? await safeWhereGet(
			database,
			'crm_vehicle_cargo_batches',
			{ vehicleId, direction: 'unload', revision: command.gt(saleBackMinRev) },
			{ orderBy: { field: 'revision', order: 'asc' }, limit: 50 }
		)
		: []
	const followUnloadBatches = candidateUnloads.filter((b) =>
		(b.bottles || []).some((x) => normNo(x?.no) === oldNo || text(x?.id) === oldId)
	)
	const touchingCargoBatches = [...saleBackBatches, ...followUnloadBatches]
	const touchingBatchIds = new Set(touchingCargoBatches.map((b) => text(b._id)))

	const vehHeadHasOld = Boolean((vehHead?.bottles || []).some((x) => normNo(x?.no) === oldNo || text(x?.id) === oldId))

	const oldActiveCycle = cyclesOld.find((c) => c.sale_back?.source_id === saleId) || null
	const oldHeadDoc = cycleHeadOld[0] || null
	const newHeadDoc = cycleHeadNew[0] || null
	if (oldActiveCycle && !oldActiveCycle.sale_out) {
		issues.push(`${oldNo} 的闭环活跃轮次缺少前置出瓶记录，请人工核对闭环后再修复`)
	}
	if (newHeadDoc && newHeadDoc.state && newHeadDoc.state !== 'at_station_unloaded') {
		issues.push(`${newNo} 已有闭环头表且当前状态为「${newHeadDoc.state}」，直接替换会导致瓶档与闭环状态分裂，请先核实闭环状态`)
	}

	const deliveryCustomerId = text(sale?.delivery_customer_id || sale?.customer_id)
	const deliveryCustomerName = text(sale?.delivery_customer_name || sale?.customer_name)
	const prevOutMoveOld = allMovesOld.find((m) => text(m.source_id) !== saleId && m.type === 'out')
	const restoreCustomerId = text(oldActiveCycle?.sale_out?.delivery_customer_id || prevOutMoveOld?.customer_id || deliveryCustomerId)
	const restoreCustomerName = text(oldActiveCycle?.sale_out?.customer_name || prevOutMoveOld?.customer_name || deliveryCustomerName)

	const oldBackRow = oldBackRows[0] || null
	const oldNet = toNum(oldBackRow?.net, 0)
	const newTare = toNum(newBottle?.tare_weight, toNum(oldBackRow?.tare, 0))
	const newGross = round3(newTare + oldNet)

	const digestSource = {
		mode: 'back_replace',
		sale_id: saleId,
		sale_updated_at: toNum(sale?.updated_at, 0),
		old_bottle: oldBottle ? { _id: oldId, no: oldNo, status: oldBottle.status, customer: oldBottle.current_customer_name || '', updated_at: toNum(oldBottle.updated_at, 0) } : null,
		new_bottle: newBottle ? { _id: newId, no: newNo, status: newBottle.status, customer: newBottle.current_customer_name || '', updated_at: toNum(newBottle.updated_at, 0) } : null,
		moves_old: movesOldOnSale.map((m) => m._id).sort(),
		refs_old: refsOldOnSale.map((r) => r._id).sort(),
		cargo_batches: touchingCargoBatches.map((b) => ({ _id: b._id, revision: b.revision })).sort((a, b) => a.revision - b.revision),
		veh_head_rev: toNum(vehHead?.revision, 0),
		claim_old: claimOld ? { _id: claimOld._id, vehicleId: claimOld.vehicleId } : null,
		old_cycle: oldActiveCycle ? { _id: oldActiveCycle._id, revision: toNum(oldActiveCycle.revision, 0) } : null,
		old_head: oldHeadDoc ? { _id: oldHeadDoc._id, revision: toNum(oldHeadDoc.revision, 0) } : null
	}

	return {
		mode: 'back_replace',
		saleId,
		oldNo,
		newNo,
		sale,
		oldBottle,
		newBottle,
		oldBackRow,
		newRowValues: { bottle_no: newNo, gross: newGross, tare: newTare, net: oldNet },
		movesOldOnSale,
		movesNewOnSale,
		refsOldOnSale,
		refsNewOnSale,
		touchingCargoBatches,
		touchingBatchIds,
		vehHead,
		vehHeadHasOld,
		claimOld,
		claimNew,
		oldActiveCycle,
		oldHeadDoc,
		restoreTarget: {
			status: restoreCustomerId ? 'at_customer' : 'unknown',
			customer_id: restoreCustomerId,
			customer_name: restoreCustomerName
		},
		issues,
		canApply: issues.length === 0,
		previewDigest: sha256(digestSource),
		summary: {
			mode: 'back_replace',
			sale_id: saleId,
			sale_date: saleDate,
			customer_name: deliveryCustomerName,
			car_no: text(sale?.car_no),
			old_bottle_no: oldNo,
			new_bottle_no: newNo,
			old_row: oldBackRow ? { bottle_no: oldBackRow.bottle_no, gross: oldBackRow.gross, tare: oldBackRow.tare, net: oldBackRow.net } : null,
			new_row: { bottle_no: newNo, gross: newGross, tare: newTare, net: oldNet },
			affected_counts: {
				sale_back_rows: oldBackRows.length,
				bottle_movements: movesOldOnSale.length,
				sale_bottle_refs: refsOldOnSale.length,
				vehicle_cargo_batches: touchingCargoBatches.length,
				vehicle_cargo_head: vehHeadHasOld ? 1 : 0,
				vehicle_cargo_claim: claimOld && text(claimOld.vehicleId) === vehicleId ? 1 : 0,
				bottle_archives: oldBottle && newBottle ? 2 : 0,
				bottle_cycle_docs: (oldActiveCycle ? 1 : 0) + (oldActiveCycle && oldHeadDoc ? 1 : 0)
			},
			bottle_transitions: {
				old_bottle: {
					bottle_no: oldNo,
					from: `${oldBottle?.status || '-'}${oldBottle?.current_customer_name ? ` / ${oldBottle.current_customer_name}` : ''}`,
					to: `${restoreCustomerId ? 'at_customer' : 'unknown'}${restoreCustomerName ? ` / ${restoreCustomerName}` : ''}`
				},
				new_bottle: {
					bottle_no: newNo,
					from: `${newBottle?.status || '-'}${newBottle?.current_customer_name ? ` / ${newBottle.current_customer_name}` : ''}`,
					to: 'in_station'
				}
			},
			financial_impact: '无（仅替换回瓶号，保持回瓶净重不变，应收金额、凭证与储罐库存均不变）'
		}
	}
}

async function inspectOutReplaceContext(database, command, params) {
	const {
		recordId,
		oldBottleNo,
		newBottleNo,
		newGross: rawNewGross,
		newNet: rawNewNet,
		webSaleGuard = null,
		mobileSaleGuard = null,
		isHiddenSale = null
	} = params
	const oldNo = normNo(oldBottleNo)
	const newNo = normNo(newBottleNo)
	const issues = []

	if (!oldNo) issues.push('请输入原出瓶号')
	if (!newNo) issues.push('请输入更正后的新出瓶号')
	if (oldNo && newNo && oldNo === newNo) issues.push('原出瓶号与新出瓶号不能相同')

	const { saleId, sale } = await inspectCommonSale(database, { recordId, webSaleGuard, mobileSaleGuard, isHiddenSale, issues })

	const outItems = Array.isArray(sale?.out_items) ? sale.out_items : []
	const backItems = Array.isArray(sale?.back_items) ? sale.back_items : []
	const oldOutRows = oldNo ? outItems.filter((row) => normNo(row?.bottle_no) === oldNo) : []
	const newOutRows = newNo ? outItems.filter((row) => normNo(row?.bottle_no) === newNo) : []
	const newBackRows = newNo ? backItems.filter((row) => normNo(row?.bottle_no) === newNo) : []

	if (sale) {
		if (oldOutRows.length === 0) issues.push(`本单出瓶明细中未找到 ${oldNo}`)
		if (oldOutRows.length > 1) issues.push(`本单出瓶明细中 ${oldNo} 重复出现 ${oldOutRows.length} 次，暂不支持直接替换`)
		if (newOutRows.length > 0) issues.push(`本单出瓶明细中已存在 ${newNo}，不能重复替换`)
		if (newBackRows.length > 0) issues.push(`本单回瓶明细中已存在 ${newNo}，同单不能既出又回`)
	}

	const [oldResolved, newResolved] = await Promise.all([
		oldNo ? resolveUniqueBottle(database, command, oldNo) : Promise.resolve({ ok: false, msg: '', bottle: null }),
		newNo ? resolveUniqueBottle(database, command, newNo) : Promise.resolve({ ok: false, msg: '', bottle: null })
	])
	if (oldNo && !oldResolved.ok && oldResolved.msg) issues.push(oldResolved.msg)
	if (newNo && !newResolved.ok && newResolved.msg) issues.push(newResolved.msg)

	const oldBottle = oldResolved.bottle
	const newBottle = newResolved.bottle
	const oldId = text(oldBottle?._id)
	const newId = text(newBottle?._id)
	const vehicleId = text(sale?.vehicle_id)
	const saleDate = text(sale?.date).slice(0, 10)
	const saleCreatedAt = toNum(sale?.created_at, 0)
	const oldCond = oldNo ? bottleNoCond(command, oldNo) : ''
	const newCond = newNo ? bottleNoCond(command, newNo) : ''

	const oldOutRow = oldOutRows[0] || null
	const baseTare = toNum(newBottle?.tare_weight, toNum(oldOutRow?.tare, 0))
	const weightCheck = oldOutRow && newBottle
		? resolveTargetWeights({
			side: 'out',
			baseTare,
			oldGross: toNum(oldOutRow.gross, 0),
			oldNet: toNum(oldOutRow.net, 0),
			rawGross: rawNewGross,
			rawNet: rawNewNet,
			allowUnchanged: true
		})
		: { ok: false, issues: [], gross: 0, tare: baseTare, net: 0 }
	if (weightCheck.issues.length) issues.push(...weightCheck.issues)

	const [
		movesOldOnSale,
		movesNewOnSale,
		refsOldOnSale,
		refsNewOnSale,
		laterFillsOld,
		laterFillsNew,
		allMovesOld,
		allMovesNew,
		saleCargoBatches,
		vehHead,
		claimOld,
		claimNew,
		cycleHeadOld,
		cycleHeadNew,
		cyclesOld,
		cyclesNew
	] = sale && oldBottle && newBottle ? await Promise.all([
		strictWhereGet(database, 'crm_bottle_movements', { source_id: saleId, bottle_no: oldCond, type: 'out' }, { limit: 20 }),
		strictWhereGet(database, 'crm_bottle_movements', { source_id: saleId, bottle_no: newCond, type: 'out' }, { limit: 20 }),
		strictWhereGet(database, 'crm_sale_bottle_refs', { sale_id: saleId, bottle_no: oldCond }, { limit: 20 }),
		strictWhereGet(database, 'crm_sale_bottle_refs', { sale_id: saleId, bottle_no: newCond }, { limit: 20 }),
		saleDate ? findLaterFillings(database, command, oldCond, saleDate, saleCreatedAt) : Promise.resolve([]),
		saleDate ? findLaterFillings(database, command, newCond, saleDate, saleCreatedAt) : Promise.resolve([]),
		strictWhereGet(database, 'crm_bottle_movements', { bottle_no: oldCond }, { orderBy: { field: 'date', order: 'desc' }, limit: 20 }),
		strictWhereGet(database, 'crm_bottle_movements', { bottle_no: newCond }, { orderBy: { field: 'date', order: 'desc' }, limit: 20 }),
		safeWhereGet(database, 'crm_vehicle_cargo_batches', { saleId }, { limit: 20 }),
		vehicleId ? safeGetDoc(database, 'crm_vehicle_cargo_heads', vehicleId) : Promise.resolve(null),
		safeGetDoc(database, 'crm_vehicle_cargo_bottles', oldId),
		safeGetDoc(database, 'crm_vehicle_cargo_bottles', newId),
		safeWhereGet(database, 'crm_bottle_cycle_heads', { bottle_id: oldId }, { limit: 5 }),
		safeWhereGet(database, 'crm_bottle_cycle_heads', { bottle_id: newId }, { limit: 5 }),
		safeWhereGet(database, 'crm_bottle_cycles', { bottle_id: oldId }, { limit: 20 }),
		safeWhereGet(database, 'crm_bottle_cycles', { bottle_id: newId }, { limit: 20 })
	]) : [[], [], [], [], [], [], [], [], [], null, null, null, [], [], [], []]

	if (laterFillsOld.length > 0) issues.push(`${oldNo} 在本单日期(${saleDate})之后已有新的充装记录(${laterFillsOld[0].date})，不能直接替换`)
	if (laterFillsNew.length > 0) issues.push(`${newNo} 在本单日期(${saleDate})之后已有新的充装记录(${laterFillsNew[0].date})，不能直接替换`)

	const laterMovesOld = allMovesOld.filter((m) => text(m.source_id) !== saleId && (text(m.date) > saleDate || (text(m.date) === saleDate && toNum(m.created_at, 0) > saleCreatedAt)))
	const laterMovesNew = allMovesNew.filter((m) => text(m.source_id) !== saleId && (text(m.date) > saleDate || (text(m.date) === saleDate && toNum(m.created_at, 0) > saleCreatedAt)))
	if (laterMovesOld.length > 0) issues.push(`${oldNo} 在本单之后已有新的流转记录(${laterMovesOld[0].date} ${laterMovesOld[0].type})，不能直接替换`)
	if (laterMovesNew.length > 0) issues.push(`${newNo} 在本单之后已有新的流转记录(${laterMovesNew[0].date} ${laterMovesNew[0].type})，不能直接替换`)

	if (claimNew && text(claimNew.vehicleId) && text(claimNew.vehicleId) !== vehicleId) issues.push(`${newNo} 当前仍在其他车辆占用中，不能直接替换`)
	if (claimOld && text(claimOld.vehicleId) && text(claimOld.vehicleId) !== vehicleId) issues.push(`${oldNo} 当前已被其他车辆占用，不能直接替换`)

	// 定位本单 sale_out 批次以及紧邻其前的 load 装车批次
	const saleOutBatches = saleCargoBatches.filter((b) =>
		b.direction === 'sale_out' && (b.bottles || []).some((x) => normNo(x?.no) === oldNo || text(x?.id) === oldId)
	)
	const saleOutMaxRev = saleOutBatches.length ? Math.max(...saleOutBatches.map((b) => toNum(b.revision, 0))) : 0
	const candidateLoads = (saleOutBatches.length && vehicleId && command && typeof command.lt === 'function')
		? await safeWhereGet(
			database,
			'crm_vehicle_cargo_batches',
			{ vehicleId, direction: 'load', revision: command.lt(saleOutMaxRev) },
			{ orderBy: { field: 'revision', order: 'desc' }, limit: 50 }
		)
		: (saleOutBatches.length && vehicleId)
			? (await safeWhereGet(
				database,
				'crm_vehicle_cargo_batches',
				{ vehicleId, direction: 'load' },
				{ orderBy: { field: 'revision', order: 'desc' }, limit: 50 }
			)).filter((b) => toNum(b.revision, 0) < saleOutMaxRev)
			: []
	const matchedLoad = candidateLoads.find((b) =>
		(b.bottles || []).some((x) => normNo(x?.no) === oldNo || text(x?.id) === oldId)
	)
	const touchingCargoBatches = [...(matchedLoad ? [matchedLoad] : []), ...saleOutBatches]
	const touchingBatchIds = new Set(touchingCargoBatches.map((b) => text(b._id)))

	const vehHeadHasOld = Boolean((vehHead?.bottles || []).some((x) => normNo(x?.no) === oldNo || text(x?.id) === oldId))
	const vehHeadHasNew = Boolean((vehHead?.bottles || []).some((x) => normNo(x?.no) === newNo || text(x?.id) === newId))

	// 检查闭环防分裂
	const oldActiveCycle = cyclesOld.find((c) => c.sale_out?.source_id === saleId) || null
	const oldHeadDoc = cycleHeadOld[0] || null
	const newHeadDoc = cycleHeadNew[0] || null
	const newActiveCycle = cyclesNew.find((c) => !c.sale_out && !c.sale_back) || null
	if (oldActiveCycle && oldActiveCycle.sale_back) {
		issues.push(`${oldNo} 本轮闭环已记录后续回瓶，不能直接替换出瓶`)
	}
	const allowedNewOutHeadStates = new Set(['filled_in_station', 'loaded_on_truck'])
	if (newHeadDoc && newHeadDoc.state) {
		if (!allowedNewOutHeadStates.has(newHeadDoc.state)) {
			issues.push(`${newNo} 已有闭环头表且当前状态为「${newHeadDoc.state}」，直接替换会导致瓶档与闭环状态分裂，请先核实闭环状态`)
		} else if (newHeadDoc.state === 'loaded_on_truck' && text(newHeadDoc.vehicle_id) && vehicleId && text(newHeadDoc.vehicle_id) !== vehicleId) {
			issues.push(`${newNo} 闭环头表显示已装在其他车辆，直接替换会导致状态分裂`)
		} else if (!newActiveCycle) {
			issues.push(`${newNo} 闭环头表缺少对应的未出瓶活跃轮次，直接替换会导致瓶档与闭环状态分裂`)
		}
	}

	const deliveryCustomerId = text(sale?.delivery_customer_id || sale?.customer_id)
	const deliveryCustomerName = text(sale?.delivery_customer_name || sale?.customer_name)

	const newRowValues = {
		bottle_no: newNo,
		gross: weightCheck.gross,
		tare: weightCheck.tare,
		net: weightCheck.net
	}
	const nextSale = sale ? {
		...sale,
		out_items: outItems.map((row) => normNo(row?.bottle_no) === oldNo ? { ...row, ...newRowValues, bottle_id: row.bottle_id ? newId : row.bottle_id } : row)
	} : null

	const fin = sale && nextSale
		? await inspectFinancialAndInventoryImpact(database, { sale, nextSale, issues })
		: null

	const restoreOldCycleState = oldActiveCycle?.filling ? 'filled_in_station' : 'in_station'

	const digestSource = {
		mode: 'out_replace',
		sale_id: saleId,
		sale_updated_at: toNum(sale?.updated_at, 0),
		old_bottle: oldBottle ? { _id: oldId, no: oldNo, status: oldBottle.status, customer: oldBottle.current_customer_name || '', updated_at: toNum(oldBottle.updated_at, 0) } : null,
		new_bottle: newBottle ? { _id: newId, no: newNo, status: newBottle.status, customer: newBottle.current_customer_name || '', updated_at: toNum(newBottle.updated_at, 0) } : null,
		new_row: newRowValues,
		moves_old: movesOldOnSale.map((m) => m._id).sort(),
		refs_old: refsOldOnSale.map((r) => r._id).sort(),
		cargo_batches: touchingCargoBatches.map((b) => ({ _id: b._id, revision: b.revision })).sort((a, b) => a.revision - b.revision),
		veh_head_rev: toNum(vehHead?.revision, 0),
		claim_old: claimOld ? { _id: claimOld._id, vehicleId: claimOld.vehicleId } : null,
		claim_new: claimNew ? { _id: claimNew._id, vehicleId: claimNew.vehicleId } : null,
		old_cycle: oldActiveCycle ? { _id: oldActiveCycle._id, revision: toNum(oldActiveCycle.revision, 0) } : null,
		old_head: oldHeadDoc ? { _id: oldHeadDoc._id, revision: toNum(oldHeadDoc.revision, 0) } : null,
		new_cycle: newActiveCycle && newHeadDoc ? { _id: newActiveCycle._id, revision: toNum(newActiveCycle.revision, 0) } : null,
		new_head: newHeadDoc ? { _id: newHeadDoc._id, revision: toNum(newHeadDoc.revision, 0), state: newHeadDoc.state || '' } : null,
		voucher: fin?.voucherDoc ? { _id: fin.voucherDoc._id, status: fin.voucherDoc.status, updated_at: toNum(fin.voucherDoc.updated_at, 0) } : null,
		customer: fin?.customerDoc ? { _id: fin.customerDoc._id, updated_at: toNum(fin.customerDoc.updated_at, 0), receivable_balance: fix2(fin.customerDoc.receivable_balance) } : null,
		gas_movement: fin?.gasMovementDoc ? { _id: fin.gasMovementDoc._id, q_kg: round3(fin.gasMovementDoc.meta?.q_kg) } : null
	}

	const priceUnit = text(sale?.price_unit) || 'kg'
	const financialImpactText = !fin || !fin.amountChanged
		? (priceUnit === 'bottle' ? '无（按瓶结算，账务与凭证零变动）' : '无（出瓶净重未变化，应收、库存流水与凭证均不变）')
		: `应收 ¥${fin.beforeShould} → ¥${fin.afterShould}（差额 ${fin.shouldDelta >= 0 ? '+' : ''}¥${fin.shouldDelta}）；${fin.voucherDoc ? '同步更新草稿凭证' : '无关联草稿凭证'}；同步更新客户欠款余额与瓶装库存流水`

	return {
		mode: 'out_replace',
		saleId,
		oldNo,
		newNo,
		sale,
		nextSale,
		oldBottle,
		newBottle,
		oldOutRow,
		newRowValues,
		movesOldOnSale,
		movesNewOnSale,
		refsOldOnSale,
		refsNewOnSale,
		touchingCargoBatches,
		touchingBatchIds,
		vehHead,
		vehHeadHasOld,
		vehHeadHasNew,
		claimOld,
		claimNew,
		oldActiveCycle,
		oldHeadDoc,
		newActiveCycle: newHeadDoc ? newActiveCycle : null,
		newHeadDoc,
		restoreOldCycleState,
		deliveryCustomerId,
		deliveryCustomerName,
		fin,
		issues,
		canApply: issues.length === 0,
		previewDigest: sha256(digestSource),
		summary: {
			mode: 'out_replace',
			sale_id: saleId,
			sale_date: saleDate,
			customer_name: deliveryCustomerName,
			car_no: text(sale?.car_no),
			price_unit: priceUnit,
			old_bottle_no: oldNo,
			new_bottle_no: newNo,
			old_row: oldOutRow ? { bottle_no: oldOutRow.bottle_no, gross: oldOutRow.gross, tare: oldOutRow.tare, net: oldOutRow.net } : null,
			new_row: newRowValues,
			weight_diff: {
				net_delta_kg: fin ? fin.netDeltaKg : 0,
				before_total_net: fin ? fin.beforeTotalNet : 0,
				after_total_net: fin ? fin.afterTotalNet : 0
			},
			money_diff: {
				before_should_receive: fin ? fin.beforeShould : fix2(sale?.should_receive),
				after_should_receive: fin ? fin.afterShould : fix2(sale?.should_receive),
				should_delta: fin ? fin.shouldDelta : 0,
				effective_should_delta: fin ? fin.effectiveShouldDelta : 0,
				voucher_affected: Boolean(fin?.amountChanged && fin?.voucherDoc?.status === 'draft'),
				inventory_affected: Boolean(fin?.inventoryChanged)
			},
			affected_counts: {
				sale_out_rows: oldOutRows.length,
				bottle_movements: movesOldOnSale.length,
				sale_bottle_refs: refsOldOnSale.length,
				vehicle_cargo_batches: touchingCargoBatches.length,
				vehicle_cargo_head: (vehHeadHasOld || vehHeadHasNew) ? 1 : 0,
				vehicle_cargo_claim: ((claimOld && text(claimOld.vehicleId) === vehicleId) || (claimNew && text(claimNew.vehicleId) === vehicleId)) ? 1 : 0,
				bottle_archives: oldBottle && newBottle ? 2 : 0,
				bottle_cycle_docs: (oldActiveCycle ? 1 : 0) + (oldActiveCycle && oldHeadDoc ? 1 : 0) + (newHeadDoc && newActiveCycle ? 2 : 0),
				gas_inventory_docs: fin?.inventoryChanged ? 1 : 0,
				voucher_docs: fin?.amountChanged && fin?.voucherDoc?.status === 'draft' ? 1 : 0,
				customer_balance_docs: fin?.amountChanged && fin?.customerDoc ? 1 : 0
			},
			bottle_transitions: {
				old_bottle: {
					bottle_no: oldNo,
					from: `${oldBottle?.status || '-'}${oldBottle?.current_customer_name ? ` / ${oldBottle.current_customer_name}` : ''}`,
					to: 'in_station'
				},
				new_bottle: {
					bottle_no: newNo,
					from: `${newBottle?.status || '-'}${newBottle?.current_customer_name ? ` / ${newBottle.current_customer_name}` : ''}`,
					to: `${deliveryCustomerId ? 'at_customer' : 'unknown'}${deliveryCustomerName ? ` / ${deliveryCustomerName}` : ''}`
				}
			},
			financial_impact: financialImpactText
		}
	}
}

async function inspectWeightFixContext(database, command, params) {
	const {
		recordId,
		itemSide,
		bottleNo,
		newGross: rawNewGross,
		newNet: rawNewNet,
		webSaleGuard = null,
		mobileSaleGuard = null,
		isHiddenSale = null
	} = params
	const side = text(itemSide).toLowerCase() === 'back' ? 'back' : (text(itemSide).toLowerCase() === 'out' ? 'out' : '')
	const targetNo = normNo(bottleNo)
	const issues = []

	if (!side) issues.push('请选择修正方向（出瓶或回瓶）')
	if (!targetNo) issues.push('请选择或输入要修正重量的瓶号')

	const { saleId, sale } = await inspectCommonSale(database, { recordId, webSaleGuard, mobileSaleGuard, isHiddenSale, issues })

	const listKey = side === 'back' ? 'back_items' : 'out_items'
	const items = Array.isArray(sale?.[listKey]) ? sale[listKey] : []
	const matchedRows = targetNo ? items.filter((row) => normNo(row?.bottle_no) === targetNo) : []
	if (sale && side && targetNo) {
		if (matchedRows.length === 0) issues.push(`本单${side === 'out' ? '出瓶' : '回瓶'}明细中未找到 ${targetNo}`)
		if (matchedRows.length > 1) issues.push(`本单${side === 'out' ? '出瓶' : '回瓶'}明细中 ${targetNo} 重复出现 ${matchedRows.length} 次，暂不支持直接改重`)
	}

	const resolved = targetNo ? await resolveUniqueBottle(database, command, targetNo) : { ok: false, msg: '', bottle: null }
	if (targetNo && !resolved.ok && resolved.msg) issues.push(resolved.msg)

	const bottle = resolved.bottle
	const bottleId = text(bottle?._id)
	const vehicleId = text(sale?.vehicle_id)
	const saleDate = text(sale?.date).slice(0, 10)
	const saleCreatedAt = toNum(sale?.created_at, 0)
	const targetRow = matchedRows[0] || null
	const targetCond = targetNo ? bottleNoCond(command, targetNo) : ''

	const baseTare = toNum(targetRow?.tare, 0) > 0 ? toNum(targetRow?.tare, 0) : toNum(bottle?.tare_weight, 0)
	const weightCheck = targetRow && side
		? resolveTargetWeights({
			side,
			baseTare,
			oldGross: toNum(targetRow.gross, 0),
			oldNet: toNum(targetRow.net, 0),
			rawGross: rawNewGross,
			rawNet: rawNewNet,
			allowUnchanged: false
		})
		: { ok: false, issues: [], gross: 0, tare: baseTare, net: 0 }
	if (weightCheck.issues.length) issues.push(...weightCheck.issues)

	const [
		movesOnSale,
		laterFills,
		sameDayFills,
		allMoves,
		claimDoc,
		cyclesList
	] = sale && bottle && side ? await Promise.all([
		strictWhereGet(database, 'crm_bottle_movements', { source_id: saleId, bottle_no: targetCond, type: side }, { limit: 10 }),
		saleDate ? findLaterFillings(database, command, targetCond, saleDate, saleCreatedAt) : Promise.resolve([]),
		saleDate && side === 'back' ? strictWhereGet(database, 'crm_fillings', { bottle_no: targetCond, date: saleDate }, { limit: 5 }) : Promise.resolve([]),
		strictWhereGet(database, 'crm_bottle_movements', { bottle_no: targetCond }, { orderBy: { field: 'date', order: 'desc' }, limit: 20 }),
		safeGetDoc(database, 'crm_vehicle_cargo_bottles', bottleId),
		safeWhereGet(database, 'crm_bottle_cycles', { bottle_id: bottleId }, { limit: 20 })
	]) : [[], [], [], [], null, []]

	if (laterFills.length > 0) {
		issues.push(`${targetNo} 在本单日期(${saleDate})之后已有新的充装记录(${laterFills[0].date})，不能直接修改重量`)
	}
	const laterSameDayFills = sameDayFills.filter((f) => toNum(f.created_at, 0) > saleCreatedAt)
	if (laterSameDayFills.length > 0) {
		issues.push(`${targetNo} 在本单之后已有同日充装记录，修改回瓶重量会影响起始损耗，请先核实充装记录`)
	}
	const laterMoves = allMoves.filter((m) => text(m.source_id) !== saleId && (text(m.date) > saleDate || (text(m.date) === saleDate && toNum(m.created_at, 0) > saleCreatedAt)))
	if (laterMoves.length > 0) {
		issues.push(`${targetNo} 在本单之后已有新的流转记录(${laterMoves[0].date} ${laterMoves[0].type})，不能直接修改重量`)
	}
	if (claimDoc && text(claimDoc.vehicleId) && text(claimDoc.vehicleId) !== vehicleId) {
		issues.push(`${targetNo} 当前已被其他车辆占用，不能直接修改重量`)
	}

	const matchedCycle = cyclesList.find((c) => (side === 'out' ? c.sale_out?.source_id === saleId : c.sale_back?.source_id === saleId)) || null

	const newRowValues = {
		bottle_no: targetNo,
		gross: weightCheck.gross,
		tare: weightCheck.tare,
		net: weightCheck.net
	}
	const nextSale = sale && side ? {
		...sale,
		[listKey]: items.map((row) => normNo(row?.bottle_no) === targetNo ? { ...row, ...newRowValues } : row)
	} : null

	const fin = sale && nextSale
		? await inspectFinancialAndInventoryImpact(database, { sale, nextSale, issues })
		: null

	const rowNetDelta = targetRow ? round3(weightCheck.net - toNum(targetRow.net, 0)) : 0
	const startLossNote = side === 'back'
		? (sameDayFills.length > 0
			? `检测到同日充装 ${sameDayFills.length} 条，提交后将自动触发起始损耗校验`
			: '本单之后无新增充装，提交后将触发起始损耗校验以确认零残留')
		: '出瓶改重不涉及回瓶起始损耗'

	const digestSource = {
		mode: 'weight_fix',
		sale_id: saleId,
		side,
		bottle_no: targetNo,
		sale_updated_at: toNum(sale?.updated_at, 0),
		bottle_updated_at: toNum(bottle?.updated_at, 0),
		old_row: targetRow ? { gross: toNum(targetRow.gross, 0), tare: toNum(targetRow.tare, 0), net: toNum(targetRow.net, 0) } : null,
		new_row: newRowValues,
		moves: movesOnSale.map((m) => ({ _id: m._id, net_weight: toNum(m.net_weight, 0) })).sort((a, b) => a._id.localeCompare(b._id)),
		cycle: matchedCycle ? { _id: matchedCycle._id, revision: toNum(matchedCycle.revision, 0) } : null,
		voucher: fin?.voucherDoc ? { _id: fin.voucherDoc._id, status: fin.voucherDoc.status, updated_at: toNum(fin.voucherDoc.updated_at, 0) } : null,
		customer: fin?.customerDoc ? { _id: fin.customerDoc._id, updated_at: toNum(fin.customerDoc.updated_at, 0), receivable_balance: fix2(fin.customerDoc.receivable_balance) } : null,
		gas_movement: fin?.gasMovementDoc ? { _id: fin.gasMovementDoc._id, q_kg: round3(fin.gasMovementDoc.meta?.q_kg) } : null
	}

	const priceUnit = text(sale?.price_unit) || 'kg'
	const financialImpactText = !fin || !fin.amountChanged
		? (priceUnit === 'bottle' ? '无应收变动（按瓶结算，仅更新明细重量、流转净重与瓶装库存流水）' : '无应收变动')
		: `应收 ¥${fin.beforeShould} → ¥${fin.afterShould}（差额 ${fin.shouldDelta >= 0 ? '+' : ''}¥${fin.shouldDelta}）；${fin.voucherDoc ? '同步更新草稿凭证' : '无关联草稿凭证'}；同步更新客户欠款余额与瓶装库存流水`

	return {
		mode: 'weight_fix',
		saleId,
		side,
		listKey,
		bottleNo: targetNo,
		sale,
		nextSale,
		bottle,
		targetRow,
		newRowValues,
		rowNetDelta,
		movesOnSale,
		matchedCycle,
		fin,
		startLossNote,
		issues,
		canApply: issues.length === 0,
		previewDigest: sha256(digestSource),
		summary: {
			mode: 'weight_fix',
			item_side: side,
			sale_id: saleId,
			sale_date: saleDate,
			customer_name: text(sale?.delivery_customer_name || sale?.customer_name),
			car_no: text(sale?.car_no),
			price_unit: priceUnit,
			bottle_no: targetNo,
			old_row: targetRow ? { bottle_no: targetRow.bottle_no, gross: toNum(targetRow.gross, 0), tare: toNum(targetRow.tare, 0), net: toNum(targetRow.net, 0) } : null,
			new_row: newRowValues,
			weight_diff: {
				row_net_delta_kg: rowNetDelta,
				net_delta_kg: fin ? fin.netDeltaKg : 0,
				before_total_net: fin ? fin.beforeTotalNet : 0,
				after_total_net: fin ? fin.afterTotalNet : 0
			},
			money_diff: {
				before_should_receive: fin ? fin.beforeShould : fix2(sale?.should_receive),
				after_should_receive: fin ? fin.afterShould : fix2(sale?.should_receive),
				should_delta: fin ? fin.shouldDelta : 0,
				effective_should_delta: fin ? fin.effectiveShouldDelta : 0,
				voucher_affected: Boolean(fin?.amountChanged && fin?.voucherDoc?.status === 'draft'),
				inventory_affected: Boolean(fin?.inventoryChanged)
			},
			start_loss_impact: startLossNote,
			affected_counts: {
				sale_rows: matchedRows.length,
				bottle_movements: movesOnSale.length,
				gas_inventory_docs: fin?.inventoryChanged ? 1 : 0,
				voucher_docs: fin?.amountChanged && fin?.voucherDoc?.status === 'draft' ? 1 : 0,
				customer_balance_docs: fin?.amountChanged && fin?.customerDoc ? 1 : 0,
				bottle_cycle_docs: matchedCycle ? 1 : 0
			},
			financial_impact: financialImpactText
		}
	}
}

async function applyFinancialAndInventoryTx(tx, {
	user,
	saleId,
	nextSaleDoc,
	fin,
	now,
	changed
}) {
	const result = {
		inventoryUpdated: false,
		customerUpdated: false,
		voucherUpdated: false,
		expectedCustomerBalance: null,
		expectedVoucherTotal: null,
		expectedVoucherDeleted: false,
		expectedInventoryKg: null
	}
	if (!fin) return result

	// 1. 瓶装库存流水同步（串行 await）
	if (fin.inventoryChanged) {
		const gasCol = tx.collection('crm_gas_inventory_movements')
		const qT = fin.nextInventoryTon
		if (fin.gasMovementDoc) {
			const txGas = first(await gasCol.doc(fin.gasMovementDoc._id).get())
			if (!txGas || round3(txGas.meta?.q_kg) !== round3(fin.gasMovementDoc.meta?.q_kg)) {
				throw Object.assign(new Error('瓶装库存流水已并发变化，请重新核查预览'), { repairCode: 409 })
			}
			if (qT === 0) {
				await gasCol.doc(txGas._id).remove()
				changed.push(`crm_gas_inventory_movements:${txGas._id}->removed`)
			} else {
				await gasCol.doc(txGas._id).update({
					asset_delta_t: inventoryTon(-qT),
					in_bottle_delta_t: inventoryTon(-qT),
					meta: {
						...(txGas.meta || {}),
						biz_mode: 'bottle',
						q_kg: round3(fin.nextSaleKg),
						inventory_scope: 'bottle'
					},
					updated_at: now
				})
				changed.push(`crm_gas_inventory_movements:${txGas._id}`)
			}
			result.inventoryUpdated = true
			result.expectedInventoryKg = round3(fin.nextSaleKg)
		} else if (qT !== 0) {
			const invId = hash32(`sale-inventory:${saleId}`).slice(0, 24)
			await gasCol.add({
				_id: invId,
				event_day: text(nextSaleDoc.date).slice(0, 10),
				event_at: parseSaleEventAt(nextSaleDoc.date, now),
				source_type: 'sale',
				source_id: saleId,
				movement_kind: 'sale_bottle',
				asset_delta_t: inventoryTon(-qT),
				station_delta_t: 0,
				in_bottle_delta_t: inventoryTon(-qT),
				note: text(nextSaleDoc.remark),
				meta: {
					biz_mode: 'bottle',
					q_kg: round3(fin.nextSaleKg),
					inventory_scope: 'bottle'
				},
				created_at: now,
				created_by: user?._id || null,
				created_by_name: user?.username || ''
			})
			changed.push(`crm_gas_inventory_movements:${invId}->added`)
			result.inventoryUpdated = true
			result.expectedInventoryKg = round3(fin.nextSaleKg)
		}
	}

	// 2. 客户欠款余额同步（CAS 校验 updated_at）
	if (fin.amountChanged && fin.customerDoc) {
		const custCol = tx.collection('crm_customers')
		const txCust = first(await custCol.doc(fin.customerDoc._id).get())
		if (!txCust || toNum(txCust.updated_at, 0) !== toNum(fin.customerDoc.updated_at, 0)) {
			throw Object.assign(new Error('客户账务余额已并发变化，请重新核查预览'), { repairCode: 409 })
		}
		const nextReceivable = fix2(toNum(txCust.receivable_balance, 0) + fin.effectiveShouldDelta)
		const custPatch = {
			receivable_balance: nextReceivable,
			updated_at: now
		}
		if (txCust.net_balance != null && Number.isFinite(Number(txCust.net_balance))) {
			custPatch.net_balance = fix2(toNum(txCust.net_balance, 0) + fin.effectiveShouldDelta)
		}
		await custCol.doc(txCust._id).update(custPatch)
		changed.push(`crm_customers:${txCust._id}->receivable:${nextReceivable}`)
		result.customerUpdated = true
		result.expectedCustomerBalance = nextReceivable
	}

	// 3. 草稿财务凭证同步（CAS 校验 updated_at 与 status === 'draft'，严格串行读写）
	if (fin.amountChanged && fin.voucherDoc) {
		const vCol = tx.collection('crm_vouchers')
		const veCol = tx.collection('crm_voucher_entries')
		const txVoucher = first(await vCol.doc(fin.voucherDoc._id).get())
		if (!txVoucher || toNum(txVoucher.updated_at, 0) !== toNum(fin.voucherDoc.updated_at, 0)) {
			throw Object.assign(new Error('关联财务凭证已并发变化，请重新核查预览'), { repairCode: 409 })
		}
		if (txVoucher.status === 'posted') {
			throw Object.assign(new Error('关联财务凭证已过账（posted），已中止写入'), { repairCode: 409 })
		}
		if (txVoucher.status !== 'draft') {
			throw Object.assign(new Error(`关联财务凭证状态已变为 ${txVoucher.status}，已中止写入`), { repairCode: 409 })
		}

		const oldEntries = rowsOf(await veCol.where({ voucher_id: txVoucher._id }).limit(50).get())
		for (const entry of oldEntries) {
			await veCol.doc(entry._id).remove()
		}

		const entriesRows = buildSaleVoucherEntries(nextSaleDoc, fin.afterEffShould, nextSaleDoc.amount_received)
		if (!entriesRows.length) {
			await vCol.doc(txVoucher._id).remove()
			changed.push(`crm_vouchers:${txVoucher._id}->removed`)
			result.voucherUpdated = true
			result.expectedVoucherDeleted = true
			result.expectedVoucherTotal = 0
		} else {
			const totals = entriesRows.reduce((acc, row) => {
				if (row.direction === 'debit') acc.debit += row.amount
				else acc.credit += row.amount
				return acc
			}, { debit: 0, credit: 0 })
			const totalDebit = fix2(totals.debit)
			const totalCredit = fix2(totals.credit)
			await vCol.doc(txVoucher._id).update({
				total_debit: totalDebit,
				total_credit: totalCredit,
				updated_at: Math.max(now, toNum(txVoucher.updated_at, 0) + 1)
			})
			const period = normalizePeriod(nextSaleDoc.date)
			for (let i = 0; i < entriesRows.length; i += 1) {
				const row = entriesRows[i]
				await veCol.add({
					_id: hash32(`sale-voucher-entry:${txVoucher._id}:${i}`).slice(0, 24),
					voucher_id: txVoucher._id,
					voucher_no: txVoucher.voucher_no || '',
					date: nextSaleDoc.date,
					period,
					account_code: row.account_code,
					account_name: row.account_name,
					direction: row.direction,
					amount: row.amount,
					summary: row.summary,
					aux: {
						customer_id: nextSaleDoc.customer_id || null,
						customer_name: nextSaleDoc.customer_name || '',
						source_type: 'sale',
						source_id: saleId
					},
					created_at: now
				})
			}
			changed.push(`crm_vouchers:${txVoucher._id}->debit:${totalDebit}`)
			result.voucherUpdated = true
			result.expectedVoucherTotal = totalDebit
		}
	}

	return result
}

async function appendFinanceReadbackChecks(database, checks, {
	saleId,
	customerId,
	voucherId,
	expectInventoryUpdated,
	expectedInventoryKg,
	expectCustomerUpdated,
	expectedCustomerBalance,
	expectVoucherUpdated,
	expectedVoucherTotal,
	expectedVoucherDeleted
}) {
	if (expectInventoryUpdated) {
		const invRows = await strictWhereGet(database, 'crm_gas_inventory_movements', { source_type: 'sale', source_id: saleId }, { limit: 5 })
		const inv = invRows[0] || null
		const expectedZero = round3(expectedInventoryKg) === 0
		const ok = expectedZero
			? !inv
			: Boolean(inv && round3(inv.meta?.q_kg) === round3(expectedInventoryKg))
		checks.push({
			key: 'gas_inventory',
			label: '瓶装库存流水',
			ok,
			detail: expectedZero ? (inv ? '库存流水未删除' : '净重归零，库存流水已清理') : `流水净重 ${inv?.meta?.q_kg ?? '-'} kg（期望 ${expectedInventoryKg} kg）`
		})
	}
	if (expectCustomerUpdated && customerId) {
		const cust = await strictGetDoc(database, 'crm_customers', customerId)
		const ok = Boolean(cust && fix2(cust.receivable_balance) === fix2(expectedCustomerBalance))
		checks.push({
			key: 'customer_balance',
			label: '客户欠款余额',
			ok,
			detail: `当前余额 ¥${fix2(cust?.receivable_balance)}（期望 ¥${fix2(expectedCustomerBalance)}）`
		})
	}
	if (expectVoucherUpdated && voucherId) {
		const vDoc = await strictGetDoc(database, 'crm_vouchers', voucherId)
		const ok = expectedVoucherDeleted
			? !vDoc
			: Boolean(vDoc && vDoc.status === 'draft' && fix2(vDoc.total_debit) === fix2(expectedVoucherTotal) && fix2(vDoc.total_credit) === fix2(expectedVoucherTotal))
		checks.push({
			key: 'draft_voucher',
			label: '草稿财务凭证',
			ok,
			detail: expectedVoucherDeleted
				? (vDoc ? '零额凭证未清理' : '应收归零，草稿凭证已清理')
				: `借方 ¥${fix2(vDoc?.total_debit)} / 贷方 ¥${fix2(vDoc?.total_credit)}（期望 ¥${fix2(expectedVoucherTotal)}）`
		})
	}
}

async function verifyBackReplaceReadback(database, command, opts) {
	const {
		saleId,
		oldNo,
		oldId,
		newNo,
		newId,
		vehicleId,
		touchingBatchIds,
		restoreTarget,
		expectedShouldReceive,
		expectedBackCount,
		expectedMoveCount = 1,
		expectedRefCount = 1,
		expectCycleRestored = false
	} = opts
	const oldCond = bottleNoCond(command, oldNo)
	const newCond = bottleNoCond(command, newNo)
	const [
		sale,
		oldBottle,
		newBottle,
		movesOld,
		movesNew,
		refsOld,
		refsNew,
		vehHead,
		claimOld,
		oldHeadList
	] = await Promise.all([
		strictGetDoc(database, 'crm_sale_records', saleId),
		strictGetDoc(database, 'crm_bottles', oldId),
		strictGetDoc(database, 'crm_bottles', newId),
		strictWhereGet(database, 'crm_bottle_movements', { source_id: saleId, bottle_no: oldCond, type: 'back' }, { limit: 10 }),
		strictWhereGet(database, 'crm_bottle_movements', { source_id: saleId, bottle_no: newCond, type: 'back' }, { limit: 10 }),
		strictWhereGet(database, 'crm_sale_bottle_refs', { sale_id: saleId, bottle_no: oldCond }, { limit: 10 }),
		strictWhereGet(database, 'crm_sale_bottle_refs', { sale_id: saleId, bottle_no: newCond }, { limit: 10 }),
		vehicleId ? safeGetDoc(database, 'crm_vehicle_cargo_heads', vehicleId) : Promise.resolve(null),
		safeGetDoc(database, 'crm_vehicle_cargo_bottles', oldId),
		safeWhereGet(database, 'crm_bottle_cycle_heads', { bottle_id: oldId }, { limit: 5 })
	])

	const backNos = (sale?.back_items || []).map((r) => normNo(r?.bottle_no))
	const saleOk = Boolean(
		sale
		&& backNos.includes(newNo)
		&& !backNos.includes(oldNo)
		&& (expectedBackCount == null || backNos.length === expectedBackCount)
		&& (expectedShouldReceive == null || fix2(sale.should_receive) === fix2(expectedShouldReceive))
	)
	const movementsOk = movesOld.length === 0 && movesNew.length >= expectedMoveCount
	const refsOk = refsOld.length === 0 && refsNew.length >= expectedRefCount

	const checkedBatches = []
	for (const batchId of touchingBatchIds) {
		const doc = await safeGetDoc(database, 'crm_vehicle_cargo_batches', batchId)
		if (doc) checkedBatches.push(doc)
	}
	const cargoBatchesClean = checkedBatches.length === touchingBatchIds.size && checkedBatches.every((b) =>
		!(b.bottles || []).some((x) => normNo(x?.no) === oldNo || text(x?.id) === oldId)
		&& (b.bottles || []).some((x) => normNo(x?.no) === newNo || text(x?.id) === newId)
	)
	const headHasOld = Boolean((vehHead?.bottles || []).some((x) => normNo(x?.no) === oldNo || text(x?.id) === oldId))
	const claimHasOld = Boolean(claimOld && text(claimOld.vehicleId) === vehicleId)
	const cargoOk = cargoBatchesClean && !headHasOld && !claimHasOld

	const newBottleOk = Boolean(newBottle && newBottle.status === 'in_station' && !text(newBottle.current_customer_name))
	const oldBottleOk = Boolean(
		oldBottle
		&& oldBottle.status === restoreTarget.status
		&& text(oldBottle.current_customer_name) === text(restoreTarget.customer_name)
	)

	const oldHead = oldHeadList[0] || null
	const cycleOk = !expectCycleRestored || Boolean(
		oldHead
		&& oldHead.state === 'at_customer'
		&& text(oldHead.customer_name) === text(restoreTarget.customer_name)
	)

	const checks = [
		{ key: 'sale_record', label: '销售单回瓶明细', ok: saleOk, detail: saleOk ? `回瓶 ${backNos.length} 瓶，已含 ${newNo}、已移除 ${oldNo}` : '销售单明细回读不一致' },
		{ key: 'bottle_movements', label: '钢瓶流转记录', ok: movementsOk, detail: `${oldNo}: ${movesOld.length} 条，${newNo}: ${movesNew.length} 条` },
		{ key: 'sale_bottle_refs', label: '销售单瓶号索引', ok: refsOk, detail: `${oldNo}: ${refsOld.length} 条，${newNo}: ${refsNew.length} 条` },
		{ key: 'vehicle_cargo', label: '车辆装卸批次与占用', ok: cargoOk, detail: `已核验 ${checkedBatches.length} 笔批次，车头/占用均无 ${oldNo} 残留` },
		{ key: 'new_bottle_archive', label: `${newNo} 档案状态`, ok: newBottleOk, detail: `${newBottle?.status || '-'}${newBottle?.current_customer_name ? ` / ${newBottle.current_customer_name}` : '（在站）'}` },
		{ key: 'old_bottle_archive', label: `${oldNo} 档案状态`, ok: oldBottleOk, detail: `${oldBottle?.status || '-'}${oldBottle?.current_customer_name ? ` / ${oldBottle.current_customer_name}` : ''}` }
	]
	if (expectCycleRestored) {
		checks.push({
			key: 'bottle_cycle',
			label: `${oldNo} 闭环头表`,
			ok: cycleOk,
			detail: `${oldHead?.state || '-'}${oldHead?.customer_name ? ` / ${oldHead.customer_name}` : ''}`
		})
	}

	return {
		all_verified: checks.every((c) => c.ok),
		checked_at: Date.now(),
		checks
	}
}

async function verifyOutReplaceReadback(database, command, opts) {
	const {
		saleId,
		oldNo,
		oldId,
		newNo,
		newId,
		vehicleId,
		touchingBatchIds,
		deliveryCustomerName,
		expectedShouldReceive,
		expectedOutCount,
		expectedNewNet,
		expectedMoveCount = 1,
		expectedRefCount = 1,
		expectCycleRestored = false,
		expectedOldCycleState = 'in_station',
		expectNewCycleAdvanced = false,
		customerId = '',
		voucherId = '',
		expectInventoryUpdated = false,
		expectedInventoryKg = null,
		expectCustomerUpdated = false,
		expectedCustomerBalance = null,
		expectVoucherUpdated = false,
		expectedVoucherTotal = null,
		expectedVoucherDeleted = false
	} = opts
	const oldCond = bottleNoCond(command, oldNo)
	const newCond = bottleNoCond(command, newNo)
	const [
		sale,
		oldBottle,
		newBottle,
		movesOld,
		movesNew,
		refsOld,
		refsNew,
		vehHead,
		claimOld,
		claimNew,
		oldHeadList,
		newHeadList
	] = await Promise.all([
		strictGetDoc(database, 'crm_sale_records', saleId),
		strictGetDoc(database, 'crm_bottles', oldId),
		strictGetDoc(database, 'crm_bottles', newId),
		strictWhereGet(database, 'crm_bottle_movements', { source_id: saleId, bottle_no: oldCond, type: 'out' }, { limit: 10 }),
		strictWhereGet(database, 'crm_bottle_movements', { source_id: saleId, bottle_no: newCond, type: 'out' }, { limit: 10 }),
		strictWhereGet(database, 'crm_sale_bottle_refs', { sale_id: saleId, bottle_no: oldCond }, { limit: 10 }),
		strictWhereGet(database, 'crm_sale_bottle_refs', { sale_id: saleId, bottle_no: newCond }, { limit: 10 }),
		vehicleId ? safeGetDoc(database, 'crm_vehicle_cargo_heads', vehicleId) : Promise.resolve(null),
		safeGetDoc(database, 'crm_vehicle_cargo_bottles', oldId),
		safeGetDoc(database, 'crm_vehicle_cargo_bottles', newId),
		safeWhereGet(database, 'crm_bottle_cycle_heads', { bottle_id: oldId }, { limit: 5 }),
		expectNewCycleAdvanced ? safeWhereGet(database, 'crm_bottle_cycle_heads', { bottle_id: newId }, { limit: 5 }) : Promise.resolve([])
	])

	const outRows = Array.isArray(sale?.out_items) ? sale.out_items : []
	const outNos = outRows.map((r) => normNo(r?.bottle_no))
	const newOutRow = outRows.find((r) => normNo(r?.bottle_no) === newNo)
	const saleOk = Boolean(
		sale
		&& outNos.includes(newNo)
		&& !outNos.includes(oldNo)
		&& (expectedOutCount == null || outNos.length === expectedOutCount)
		&& (expectedShouldReceive == null || fix2(sale.should_receive) === fix2(expectedShouldReceive))
		&& (expectedNewNet == null || round3(newOutRow?.net) === round3(expectedNewNet))
	)
	const movementsOk = movesOld.length === 0
		&& movesNew.length >= expectedMoveCount
		&& (expectedNewNet == null || movesNew.every((m) => round3(m.net_weight) === round3(expectedNewNet)))
	const refsOk = refsOld.length === 0 && refsNew.length >= expectedRefCount

	const checkedBatches = []
	for (const batchId of touchingBatchIds) {
		const doc = await safeGetDoc(database, 'crm_vehicle_cargo_batches', batchId)
		if (doc) checkedBatches.push(doc)
	}
	const cargoBatchesClean = checkedBatches.length === touchingBatchIds.size && checkedBatches.every((b) =>
		!(b.bottles || []).some((x) => normNo(x?.no) === oldNo || text(x?.id) === oldId)
		&& (b.bottles || []).some((x) => normNo(x?.no) === newNo || text(x?.id) === newId)
	)
	const headHasNew = Boolean((vehHead?.bottles || []).some((x) => normNo(x?.no) === newNo || text(x?.id) === newId))
	const claimHasNew = Boolean(claimNew && text(claimNew.vehicleId) === vehicleId)
	const headHasOld = Boolean((vehHead?.bottles || []).some((x) => normNo(x?.no) === oldNo || text(x?.id) === oldId))
	const claimHasOld = Boolean(claimOld && text(claimOld.vehicleId) === vehicleId)
	const cargoOk = cargoBatchesClean && !headHasOld && !claimHasOld && !headHasNew && !claimHasNew

	const oldBottleOk = Boolean(oldBottle && oldBottle.status === 'in_station' && !text(oldBottle.current_customer_name))
	const newBottleOk = Boolean(
		newBottle
		&& newBottle.status === (deliveryCustomerName ? 'at_customer' : 'unknown')
		&& text(newBottle.current_customer_name) === text(deliveryCustomerName)
	)

	const oldHead = oldHeadList[0] || null
	const cycleOk = !expectCycleRestored || Boolean(oldHead && oldHead.state === expectedOldCycleState)

	const checks = [
		{ key: 'sale_record', label: '销售单出瓶明细与应收', ok: saleOk, detail: saleOk ? `出瓶 ${outNos.length} 瓶，已含 ${newNo}(净重 ${newOutRow?.net}kg)，应收 ¥${fix2(sale?.should_receive)}` : '销售单出瓶明细或应收回读不一致' },
		{ key: 'bottle_movements', label: '钢瓶流转记录', ok: movementsOk, detail: `${oldNo}: ${movesOld.length} 条，${newNo}: ${movesNew.length} 条` },
		{ key: 'sale_bottle_refs', label: '销售单瓶号索引', ok: refsOk, detail: `${oldNo}: ${refsOld.length} 条，${newNo}: ${refsNew.length} 条` },
		{ key: 'vehicle_cargo', label: '车辆 load/sale_out 批次与占用', ok: cargoOk, detail: `已核验 ${checkedBatches.length} 笔批次，车头与占用均无残留` },
		{ key: 'old_bottle_archive', label: `${oldNo} 档案状态`, ok: oldBottleOk, detail: `${oldBottle?.status || '-'}（在站）` },
		{ key: 'new_bottle_archive', label: `${newNo} 档案状态`, ok: newBottleOk, detail: `${newBottle?.status || '-'}${newBottle?.current_customer_name ? ` / ${newBottle.current_customer_name}` : ''}` }
	]
	if (expectCycleRestored) {
		checks.push({
			key: 'bottle_cycle',
			label: `${oldNo} 闭环头表`,
			ok: cycleOk,
			detail: `${oldHead?.state || '-'}`
		})
	}
	if (expectNewCycleAdvanced) {
		const newHead = newHeadList[0] || null
		const newCycleOk = Boolean(newHead && newHead.state === 'at_customer' && text(newHead.customer_name) === text(deliveryCustomerName))
		checks.push({
			key: 'new_bottle_cycle',
			label: `${newNo} 闭环头表`,
			ok: newCycleOk,
			detail: `${newHead?.state || '-'}${newHead?.customer_name ? ` / ${newHead.customer_name}` : ''}`
		})
	}

	await appendFinanceReadbackChecks(database, checks, {
		saleId,
		customerId,
		voucherId,
		expectInventoryUpdated,
		expectedInventoryKg,
		expectCustomerUpdated,
		expectedCustomerBalance,
		expectVoucherUpdated,
		expectedVoucherTotal,
		expectedVoucherDeleted
	})

	return {
		all_verified: checks.every((c) => c.ok),
		checked_at: Date.now(),
		checks
	}
}

async function verifyWeightFixReadback(database, command, opts) {
	const {
		saleId,
		side,
		bottleNo,
		expectedGross,
		expectedNet,
		expectedShouldReceive,
		expectedMoveCount = 0,
		cycleId = '',
		expectCycleUpdated = false,
		customerId = '',
		voucherId = '',
		expectInventoryUpdated = false,
		expectedInventoryKg = null,
		expectCustomerUpdated = false,
		expectedCustomerBalance = null,
		expectVoucherUpdated = false,
		expectedVoucherTotal = null,
		expectedVoucherDeleted = false
	} = opts
	const listKey = side === 'back' ? 'back_items' : 'out_items'
	const cond = bottleNoCond(command, bottleNo)
	const [sale, moves, cycleDoc] = await Promise.all([
		strictGetDoc(database, 'crm_sale_records', saleId),
		strictWhereGet(database, 'crm_bottle_movements', { source_id: saleId, bottle_no: cond, type: side }, { limit: 10 }),
		expectCycleUpdated && cycleId ? safeGetDoc(database, 'crm_bottle_cycles', cycleId) : Promise.resolve(null)
	])

	const row = (sale?.[listKey] || []).find((r) => normNo(r?.bottle_no) === bottleNo) || null
	const saleOk = Boolean(
		sale
		&& row
		&& round3(row.gross) === round3(expectedGross)
		&& round3(row.net) === round3(expectedNet)
		&& fix2(sale.should_receive) === fix2(expectedShouldReceive)
	)
	const movesOk = expectedMoveCount === 0
		? true
		: (moves.length >= expectedMoveCount && moves.every((m) => round3(m.net_weight) === round3(expectedNet)))

	const checks = [
		{ key: 'sale_record', label: `销售单${side === 'out' ? '出瓶' : '回瓶'}重量与应收`, ok: saleOk, detail: saleOk ? `${bottleNo} 毛重 ${row?.gross} / 净重 ${row?.net} kg，应收 ¥${fix2(sale?.should_receive)}` : '销售单重量或应收回读不一致' },
		{ key: 'bottle_movements', label: '钢瓶流转净重', ok: movesOk, detail: `已核验 ${moves.length} 条流转记录，净重 ${moves[0]?.net_weight ?? expectedNet} kg` }
	]
	if (expectCycleUpdated && cycleId) {
		const sub = side === 'out' ? cycleDoc?.sale_out : cycleDoc?.sale_back
		const cycleOk = Boolean(sub && round3(sub.gross_weight) === round3(expectedGross) && round3(sub.net_weight) === round3(expectedNet))
		checks.push({
			key: 'bottle_cycle',
			label: `${bottleNo} 闭环轮次重量`,
			ok: cycleOk,
			detail: `毛重 ${sub?.gross_weight ?? '-'} / 净重 ${sub?.net_weight ?? '-'} kg`
		})
	}

	await appendFinanceReadbackChecks(database, checks, {
		saleId,
		customerId,
		voucherId,
		expectInventoryUpdated,
		expectedInventoryKg,
		expectCustomerUpdated,
		expectedCustomerBalance,
		expectVoucherUpdated,
		expectedVoucherTotal,
		expectedVoucherDeleted
	})

	return {
		all_verified: checks.every((c) => c.ok),
		checked_at: Date.now(),
		checks
	}
}

function createSaleBackBottleRepair({
	db,
	command,
	acl,
	webSaleGuard = null,
	mobileSaleGuard = null,
	isHiddenSale = null,
	syncStartLoss = null
}) {
	async function previewSaleRepairV2(user, data = {}) {
		if (!canUseRepairTool(user, acl, 'view')) {
			return { code: 403, msg: '无权使用销售单修复工具' }
		}
		const mode = normalizeMode(data.mode)
		const recordId = text(data.recordId || data._id || data.id)
		let ctx
		let suggestedOpId
		if (mode === 'out_replace') {
			const oldBottleNo = normNo(data.old_bottle_no || data.oldBottleNo)
			const newBottleNo = normNo(data.new_bottle_no || data.newBottleNo)
			ctx = await inspectOutReplaceContext(db, command, {
				recordId,
				oldBottleNo,
				newBottleNo,
				newGross: data.new_gross ?? data.newGross,
				newNet: data.new_net ?? data.newNet,
				webSaleGuard,
				mobileSaleGuard,
				isHiddenSale
			})
			suggestedOpId = `sale_out_repair_${saleIdTail(recordId)}_${oldBottleNo || 'OLD'}_${newBottleNo || 'NEW'}_${Date.now().toString(36)}`.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)
		} else if (mode === 'weight_fix') {
			const itemSide = text(data.item_side || data.itemSide).toLowerCase()
			const bottleNo = normNo(data.bottle_no || data.bottleNo)
			ctx = await inspectWeightFixContext(db, command, {
				recordId,
				itemSide,
				bottleNo,
				newGross: data.new_gross ?? data.newGross,
				newNet: data.new_net ?? data.newNet,
				webSaleGuard,
				mobileSaleGuard,
				isHiddenSale
			})
			suggestedOpId = `sale_wt_repair_${saleIdTail(recordId)}_${itemSide || 'side'}_${bottleNo || 'B'}_${Date.now().toString(36)}`.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)
		} else {
			const oldBottleNo = normNo(data.old_bottle_no || data.oldBottleNo)
			const newBottleNo = normNo(data.new_bottle_no || data.newBottleNo)
			ctx = await inspectBackReplaceContext(db, command, {
				recordId,
				oldBottleNo,
				newBottleNo,
				webSaleGuard,
				mobileSaleGuard,
				isHiddenSale
			})
			suggestedOpId = `sale_back_repair_${saleIdTail(recordId)}_${oldBottleNo || 'OLD'}_${newBottleNo || 'NEW'}_${Date.now().toString(36)}`.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)
		}

		return {
			code: 0,
			msg: ctx.canApply ? '核查通过，可执行原子修正' : '核查发现阻断项，请先确认',
			data: {
				mode,
				can_apply: ctx.canApply,
				issues: ctx.issues,
				preview_digest: ctx.previewDigest,
				suggested_operation_id: suggestedOpId,
				summary: ctx.summary
			}
		}
	}

	async function buildIdempotentResult(existing, { mode, recordId, operationId, paramsDigest }) {
		if (text(existing.detail?.params_digest) !== paramsDigest) {
			return { code: 409, error_code: 'REPAIR_OPERATION_CONFLICT', msg: '该操作号已绑定其他修复参数，请重新预览生成新操作号' }
		}
		const detail = existing.detail || {}
		let readback
		if (mode === 'out_replace') {
			readback = await verifyOutReplaceReadback(db, command, {
				saleId: recordId,
				oldNo: text(detail.old_bottle_no),
				oldId: text(detail.old_bottle_id),
				newNo: text(detail.new_bottle_no),
				newId: text(detail.new_bottle_id),
				vehicleId: text(detail.vehicle_id),
				touchingBatchIds: new Set(Array.isArray(detail.cargo_batch_ids) ? detail.cargo_batch_ids : []),
				deliveryCustomerName: text(detail.delivery_customer_name),
				expectedShouldReceive: detail.expected_should_receive,
				expectedOutCount: detail.expected_out_count,
				expectedNewNet: detail.expected_new_net,
				expectedMoveCount: toNum(detail.expected_move_count, 1),
				expectedRefCount: toNum(detail.expected_ref_count, 1),
				expectCycleRestored: Boolean(detail.cycle_restored),
				expectedOldCycleState: text(detail.expected_old_cycle_state) || 'in_station',
				expectNewCycleAdvanced: Boolean(detail.new_cycle_advanced),
				customerId: text(detail.customer_id),
				voucherId: text(detail.voucher_id),
				expectInventoryUpdated: Boolean(detail.inventory_updated),
				expectedInventoryKg: detail.expected_inventory_kg,
				expectCustomerUpdated: Boolean(detail.customer_updated),
				expectedCustomerBalance: detail.expected_customer_balance,
				expectVoucherUpdated: Boolean(detail.voucher_updated),
				expectedVoucherTotal: detail.expected_voucher_total,
				expectedVoucherDeleted: Boolean(detail.expected_voucher_deleted)
			})
		} else if (mode === 'weight_fix') {
			readback = await verifyWeightFixReadback(db, command, {
				saleId: recordId,
				side: text(detail.item_side),
				bottleNo: text(detail.bottle_no),
				expectedGross: detail.expected_gross,
				expectedNet: detail.expected_net,
				expectedShouldReceive: detail.expected_should_receive,
				expectedMoveCount: toNum(detail.expected_move_count, 0),
				cycleId: text(detail.cycle_id),
				expectCycleUpdated: Boolean(detail.cycle_updated),
				customerId: text(detail.customer_id),
				voucherId: text(detail.voucher_id),
				expectInventoryUpdated: Boolean(detail.inventory_updated),
				expectedInventoryKg: detail.expected_inventory_kg,
				expectCustomerUpdated: Boolean(detail.customer_updated),
				expectedCustomerBalance: detail.expected_customer_balance,
				expectVoucherUpdated: Boolean(detail.voucher_updated),
				expectedVoucherTotal: detail.expected_voucher_total,
				expectedVoucherDeleted: Boolean(detail.expected_voucher_deleted)
			})
		} else {
			readback = await verifyBackReplaceReadback(db, command, {
				saleId: recordId,
				oldNo: text(detail.old_bottle_no),
				oldId: text(detail.old_bottle_id),
				newNo: text(detail.new_bottle_no),
				newId: text(detail.new_bottle_id),
				vehicleId: text(detail.vehicle_id),
				touchingBatchIds: new Set(Array.isArray(detail.cargo_batch_ids) ? detail.cargo_batch_ids : []),
				restoreTarget: detail.restore_target || { status: 'at_customer', customer_id: '', customer_name: '' },
				expectedShouldReceive: detail.expected_should_receive,
				expectedBackCount: detail.expected_back_count,
				expectedMoveCount: toNum(detail.expected_move_count, 1),
				expectedRefCount: toNum(detail.expected_ref_count, 1),
				expectCycleRestored: Boolean(detail.cycle_restored)
			})
		}

		return {
			code: 0,
			msg: '修正已完成（幂等回执）',
			data: {
				mode,
				idempotent: true,
				operation_id: operationId,
				changed: detail.changed || [],
				readback
			}
		}
	}

	async function applySaleRepairV2(user, data = {}, requestId = '', token = '') {
		if (!canUseRepairTool(user, acl, 'update')) {
			return { code: 403, msg: '无权执行销售单修复' }
		}
		const mode = normalizeMode(data.mode)
		const recordId = text(data.recordId || data._id || data.id)
		const expectedDigest = text(data.preview_digest || data.previewDigest)
		const operationId = text(data.operation_id || data.operationId)
		const reason = text(data.reason).slice(0, 200)

		if (!validOperationId(operationId)) {
			return { code: 400, msg: '缺少有效操作号(operation_id)，请重新预览后提交' }
		}
		if (!expectedDigest) {
			return { code: 400, msg: '缺少核查摘要(preview_digest)，请先点击核查预览' }
		}

		let paramsDigest
		if (mode === 'out_replace') {
			paramsDigest = sha256({
				mode,
				sale_id: recordId,
				old_bottle_no: normNo(data.old_bottle_no || data.oldBottleNo),
				new_bottle_no: normNo(data.new_bottle_no || data.newBottleNo),
				new_gross: parseOptionalNum(data.new_gross ?? data.newGross),
				new_net: parseOptionalNum(data.new_net ?? data.newNet)
			})
		} else if (mode === 'weight_fix') {
			paramsDigest = sha256({
				mode,
				sale_id: recordId,
				item_side: text(data.item_side || data.itemSide).toLowerCase(),
				bottle_no: normNo(data.bottle_no || data.bottleNo),
				new_gross: parseOptionalNum(data.new_gross ?? data.newGross),
				new_net: parseOptionalNum(data.new_net ?? data.newNet)
			})
		} else {
			paramsDigest = sha256({
				sale_id: recordId,
				old_bottle_no: normNo(data.old_bottle_no || data.oldBottleNo),
				new_bottle_no: normNo(data.new_bottle_no || data.newBottleNo)
			})
		}

		const logId = auditLogId(operationId, mode)

		// 1. O(1) 确定性主键幂等点查
		const existingLog = await safeGetDoc(db, 'crm_operation_logs', logId)
		if (existingLog) {
			return buildIdempotentResult(existingLog, { mode, recordId, operationId, paramsDigest })
		}

		// 2. 事务前重检与 preview_digest 核验
		let ctx
		if (mode === 'out_replace') {
			ctx = await inspectOutReplaceContext(db, command, {
				recordId,
				oldBottleNo: data.old_bottle_no || data.oldBottleNo,
				newBottleNo: data.new_bottle_no || data.newBottleNo,
				newGross: data.new_gross ?? data.newGross,
				newNet: data.new_net ?? data.newNet,
				webSaleGuard,
				mobileSaleGuard,
				isHiddenSale
			})
		} else if (mode === 'weight_fix') {
			ctx = await inspectWeightFixContext(db, command, {
				recordId,
				itemSide: data.item_side || data.itemSide,
				bottleNo: data.bottle_no || data.bottleNo,
				newGross: data.new_gross ?? data.newGross,
				newNet: data.new_net ?? data.newNet,
				webSaleGuard,
				mobileSaleGuard,
				isHiddenSale
			})
		} else {
			ctx = await inspectBackReplaceContext(db, command, {
				recordId,
				oldBottleNo: data.old_bottle_no || data.oldBottleNo,
				newBottleNo: data.new_bottle_no || data.newBottleNo,
				webSaleGuard,
				mobileSaleGuard,
				isHiddenSale
			})
		}

		if (!ctx.canApply) {
			return { code: 422, msg: ctx.issues[0] || '核查未通过，已中止写入', data: { issues: ctx.issues } }
		}
		if (ctx.previewDigest !== expectedDigest) {
			return { code: 409, error_code: 'REPAIR_PREVIEW_STALE', msg: '单据或关联资料已发生变化，请重新点击核查预览后再提交' }
		}

		const now = Date.now()
		const changed = []
		let txMeta = {}

		// 3. 单一数据库事务原子提交（严格串行 await + 多表 CAS + 确定性主键幂等锁）
		const tx = await db.startTransaction()
		try {
			const txExistingLog = first(await tx.collection('crm_operation_logs').doc(logId).get())
			if (txExistingLog) {
				throw Object.assign(new Error('原操作号已存在'), { repairCode: 409, existingLog: true })
			}

			const saleDoc = first(await tx.collection('crm_sale_records').doc(recordId).get())
			if (!saleDoc || toNum(saleDoc.updated_at, 0) !== toNum(ctx.sale.updated_at, 0)) {
				throw Object.assign(new Error('销售单已并发变化，请重新核查预览'), { repairCode: 409 })
			}

			if (mode === 'back_replace') {
				txMeta = await executeBackReplaceTx(tx, { ctx, saleDoc, user, recordId, logId, operationId, paramsDigest, expectedDigest, reason, requestId, now, changed })
			} else if (mode === 'out_replace') {
				txMeta = await executeOutReplaceTx(tx, { ctx, saleDoc, user, recordId, logId, operationId, paramsDigest, expectedDigest, reason, requestId, now, changed })
			} else {
				txMeta = await executeWeightFixTx(tx, { ctx, saleDoc, user, recordId, logId, operationId, paramsDigest, expectedDigest, reason, requestId, now, changed })
			}

			await tx.commit()
		} catch (err) {
			await tx.rollback().catch(() => {})
			const raceLog = await safeGetDoc(db, 'crm_operation_logs', logId)
			if (raceLog) {
				return buildIdempotentResult(raceLog, { mode, recordId, operationId, paramsDigest })
			}
			return {
				code: err?.repairCode || 500,
				msg: err && err.message ? err.message : '原子修正失败，事务已安全回滚'
			}
		}

		// 4. 若回瓶改重且注入了起始损耗同步钩子，事务提交后执行起始损耗校验
		let startLossSync = null
		if (mode === 'weight_fix' && ctx.side === 'back' && typeof syncStartLoss === 'function') {
			try {
				startLossSync = await syncStartLoss(user, token, [ctx.bottleNo], requestId)
			} catch (err) {
				startLossSync = { ok: false, warning: err?.message || '起始损耗校验调用异常' }
			}
		}

		// 5. 写后全量跨表回读校验
		let readback
		if (mode === 'out_replace') {
			readback = await verifyOutReplaceReadback(db, command, {
				saleId: recordId,
				oldNo: ctx.oldNo,
				oldId: text(ctx.oldBottle._id),
				newNo: ctx.newNo,
				newId: text(ctx.newBottle._id),
				vehicleId: text(ctx.sale.vehicle_id),
				touchingBatchIds: ctx.touchingBatchIds,
				deliveryCustomerName: ctx.deliveryCustomerName,
				expectedShouldReceive: ctx.fin ? ctx.fin.afterShould : fix2(ctx.sale.should_receive),
				expectedOutCount: (ctx.sale.out_items || []).length,
				expectedNewNet: ctx.newRowValues.net,
				expectedMoveCount: ctx.movesOldOnSale.length,
				expectedRefCount: ctx.refsOldOnSale.length,
				expectCycleRestored: Boolean(txMeta.cycleRestored),
				expectedOldCycleState: ctx.restoreOldCycleState,
				expectNewCycleAdvanced: Boolean(txMeta.newCycleAdvanced),
				customerId: text(ctx.sale.customer_id),
				voucherId: text(ctx.fin?.voucherDoc?._id),
				expectInventoryUpdated: Boolean(txMeta.finResult?.inventoryUpdated),
				expectedInventoryKg: txMeta.finResult?.expectedInventoryKg,
				expectCustomerUpdated: Boolean(txMeta.finResult?.customerUpdated),
				expectedCustomerBalance: txMeta.finResult?.expectedCustomerBalance,
				expectVoucherUpdated: Boolean(txMeta.finResult?.voucherUpdated),
				expectedVoucherTotal: txMeta.finResult?.expectedVoucherTotal,
				expectedVoucherDeleted: Boolean(txMeta.finResult?.expectedVoucherDeleted)
			})
		} else if (mode === 'weight_fix') {
			readback = await verifyWeightFixReadback(db, command, {
				saleId: recordId,
				side: ctx.side,
				bottleNo: ctx.bottleNo,
				expectedGross: ctx.newRowValues.gross,
				expectedNet: ctx.newRowValues.net,
				expectedShouldReceive: ctx.fin ? ctx.fin.afterShould : fix2(ctx.sale.should_receive),
				expectedMoveCount: ctx.movesOnSale.length,
				cycleId: text(ctx.matchedCycle?._id),
				expectCycleUpdated: Boolean(txMeta.cycleUpdated),
				customerId: text(ctx.sale.customer_id),
				voucherId: text(ctx.fin?.voucherDoc?._id),
				expectInventoryUpdated: Boolean(txMeta.finResult?.inventoryUpdated),
				expectedInventoryKg: txMeta.finResult?.expectedInventoryKg,
				expectCustomerUpdated: Boolean(txMeta.finResult?.customerUpdated),
				expectedCustomerBalance: txMeta.finResult?.expectedCustomerBalance,
				expectVoucherUpdated: Boolean(txMeta.finResult?.voucherUpdated),
				expectedVoucherTotal: txMeta.finResult?.expectedVoucherTotal,
				expectedVoucherDeleted: Boolean(txMeta.finResult?.expectedVoucherDeleted)
			})
		} else {
			readback = await verifyBackReplaceReadback(db, command, {
				saleId: recordId,
				oldNo: ctx.oldNo,
				oldId: text(ctx.oldBottle._id),
				newNo: ctx.newNo,
				newId: text(ctx.newBottle._id),
				vehicleId: text(ctx.sale.vehicle_id),
				touchingBatchIds: ctx.touchingBatchIds,
				restoreTarget: ctx.restoreTarget,
				expectedShouldReceive: fix2(ctx.sale.should_receive),
				expectedBackCount: (ctx.sale.back_items || []).length,
				expectedMoveCount: ctx.movesOldOnSale.length,
				expectedRefCount: ctx.refsOldOnSale.length,
				expectCycleRestored: Boolean(txMeta.cycleRestored)
			})
		}

		return {
			code: 0,
			msg: readback.all_verified ? '修正成功，全量跨表回读一致' : '修正已提交，部分回读项待核对',
			data: {
				mode,
				idempotent: false,
				operation_id: operationId,
				changed,
				readback,
				...(startLossSync ? { start_loss_sync: startLossSync } : {})
			}
		}
	}

	async function previewBackBottleRepairV1(user, data = {}) {
		return previewSaleRepairV2(user, { ...data, mode: 'back_replace' })
	}

	async function applyBackBottleRepairV1(user, data = {}, requestId = '', token = '') {
		return applySaleRepairV2(user, { ...data, mode: 'back_replace' }, requestId, token)
	}

	return {
		previewBackBottleRepairV1,
		applyBackBottleRepairV1,
		previewSaleRepairV2,
		applySaleRepairV2
	}
}

async function executeBackReplaceTx(tx, { ctx, saleDoc, user, recordId, logId, operationId, paramsDigest, expectedDigest, reason, requestId, now, changed }) {
	const oldId = text(ctx.oldBottle._id)
	const newId = text(ctx.newBottle._id)
	const oldBottleNo = ctx.oldNo
	const newBottleNo = ctx.newNo
	const vehicleId = text(ctx.sale.vehicle_id)
	let cycleRestored = false

	const txOldBottle = first(await tx.collection('crm_bottles').doc(oldId).get())
	const txNewBottle = first(await tx.collection('crm_bottles').doc(newId).get())
	if (!txOldBottle || toNum(txOldBottle.updated_at, 0) !== toNum(ctx.oldBottle.updated_at, 0)) {
		throw Object.assign(new Error(`原回瓶 ${oldBottleNo} 档案已并发变化，请重新核查预览`), { repairCode: 409 })
	}
	if (!txNewBottle || toNum(txNewBottle.updated_at, 0) !== toNum(ctx.newBottle.updated_at, 0)) {
		throw Object.assign(new Error(`新回瓶 ${newBottleNo} 档案已并发变化，请重新核查预览`), { repairCode: 409 })
	}

	if (ctx.vehHead && vehicleId) {
		const txVehHead = first(await tx.collection('crm_vehicle_cargo_heads').doc(vehicleId).get())
		if (!txVehHead || toNum(txVehHead.revision, 0) !== toNum(ctx.vehHead.revision, 0)) {
			throw Object.assign(new Error('关联车辆在途清单已并发变化，请重新核查预览'), { repairCode: 409 })
		}
	}
	if (ctx.oldActiveCycle) {
		const txOldCycle = first(await tx.collection('crm_bottle_cycles').doc(ctx.oldActiveCycle._id).get())
		if (!txOldCycle || toNum(txOldCycle.revision, 0) !== toNum(ctx.oldActiveCycle.revision, 0)) {
			throw Object.assign(new Error(`${oldBottleNo} 闭环轮次已并发变化，请重新核查预览`), { repairCode: 409 })
		}
	}
	if (ctx.oldActiveCycle && ctx.oldHeadDoc) {
		const txOldHead = first(await tx.collection('crm_bottle_cycle_heads').doc(ctx.oldHeadDoc._id).get())
		if (!txOldHead || toNum(txOldHead.revision, 0) !== toNum(ctx.oldHeadDoc.revision, 0)) {
			throw Object.assign(new Error(`${oldBottleNo} 闭环头表已并发变化，请重新核查预览`), { repairCode: 409 })
		}
	}

	const nextBackItems = (saleDoc.back_items || []).map((row) => {
		if (normNo(row?.bottle_no) === oldBottleNo) {
			return {
				...row,
				bottle_no: newBottleNo,
				bottle_id: row.bottle_id ? newId : row.bottle_id,
				gross: ctx.newRowValues.gross,
				tare: ctx.newRowValues.tare,
				net: ctx.newRowValues.net
			}
		}
		return row
	})
	await tx.collection('crm_sale_records').doc(recordId).update({ back_items: nextBackItems, updated_at: now })
	changed.push(`crm_sale_records:${recordId}`)

	for (const m of ctx.movesOldOnSale) {
		await tx.collection('crm_bottle_movements').doc(m._id).update({
			bottle_no: newBottleNo,
			...(m.bottle_id ? { bottle_id: newId } : {}),
			updated_at: now
		})
		changed.push(`crm_bottle_movements:${m._id}`)
	}

	for (const r of ctx.refsOldOnSale) {
		await tx.collection('crm_sale_bottle_refs').doc(r._id).remove()
		const nextRefId = saleRefId(newBottleNo, recordId)
		await tx.collection('crm_sale_bottle_refs').add({ ...r, _id: nextRefId, bottle_no: newBottleNo })
		changed.push(`crm_sale_bottle_refs:${r._id}->${nextRefId}`)
	}

	for (const bInfo of ctx.touchingCargoBatches) {
		const bDoc = first(await tx.collection('crm_vehicle_cargo_batches').doc(bInfo._id).get())
		if (!bDoc) continue
		let touched = false
		const alreadyHasNew = (bDoc.bottles || []).some((item) => normNo(item?.no) === newBottleNo || text(item?.id) === newId)
		const nextBottles = []
		for (const item of bDoc.bottles || []) {
			if (normNo(item?.no) === oldBottleNo || text(item?.id) === oldId) {
				touched = true
				if (!alreadyHasNew) nextBottles.push({ ...item, id: newId, no: newBottleNo })
			} else {
				nextBottles.push(item)
			}
		}
		if (touched) {
			await tx.collection('crm_vehicle_cargo_batches').doc(bDoc._id).update({ bottles: nextBottles })
			changed.push(`crm_vehicle_cargo_batches:${bDoc._id}`)
		}
	}

	if (ctx.vehHeadHasOld && vehicleId) {
		const hDoc = first(await tx.collection('crm_vehicle_cargo_heads').doc(vehicleId).get())
		if (hDoc) {
			const nextBottles = (hDoc.bottles || []).map((item) =>
				(normNo(item?.no) === oldBottleNo || text(item?.id) === oldId) ? { ...item, id: newId, no: newBottleNo } : item
			)
			await tx.collection('crm_vehicle_cargo_heads').doc(vehicleId).update({
				bottles: nextBottles,
				revision: toNum(hDoc.revision, 0) + 1
			})
			changed.push(`crm_vehicle_cargo_heads:${vehicleId}`)
		}
	}
	if (ctx.claimOld && text(ctx.claimOld.vehicleId) === vehicleId) {
		await tx.collection('crm_vehicle_cargo_bottles').doc(oldId).remove()
		await tx.collection('crm_vehicle_cargo_bottles').add({ ...ctx.claimOld, _id: newId, no: newBottleNo })
		changed.push(`crm_vehicle_cargo_bottles:${oldId}->${newId}`)
	}

	await tx.collection('crm_bottles').doc(newId).update({ status: 'in_station', current_customer_id: '', current_customer_name: '', updated_at: now })
	await tx.collection('crm_bottles').doc(oldId).update({
		status: ctx.restoreTarget.status,
		current_customer_id: ctx.restoreTarget.customer_id,
		current_customer_name: ctx.restoreTarget.customer_name,
		updated_at: now
	})
	changed.push(`crm_bottles:${newBottleNo}->in_station`, `crm_bottles:${oldBottleNo}->${ctx.restoreTarget.status}`)

	if (ctx.oldActiveCycle) {
		const oldCycle = ctx.oldActiveCycle
		const cleanEventKeys = (oldCycle.event_keys || []).filter((k) => {
			const s = String(k || '')
			if (s.includes(recordId)) return false
			for (const bid of ctx.touchingBatchIds) {
				if (bid && s.includes(bid)) return false
			}
			return true
		})
		const cleanBypasses = (oldCycle.bypasses || []).filter((b) => b?.type !== 'web_manual_sale_back')
		await tx.collection('crm_bottle_cycles').doc(oldCycle._id).update({
			state: 'at_customer',
			sale_back: null,
			unload: null,
			current_customer_id: ctx.restoreTarget.customer_id,
			current_customer_name: ctx.restoreTarget.customer_name,
			current_vehicle_id: '',
			current_plate: '',
			event_keys: cleanEventKeys,
			bypasses: cleanBypasses,
			revision: toNum(oldCycle.revision, 0) + 1,
			updated_at: now
		})
		changed.push(`crm_bottle_cycles:${oldCycle._id}->at_customer`)

		if (ctx.oldHeadDoc) {
			const prevOutSourceId = text(oldCycle.sale_out?.source_id)
			const prevOutAt = toNum(oldCycle.sale_out?.at, now)
			await tx.collection('crm_bottle_cycle_heads').doc(ctx.oldHeadDoc._id).update({
				state: 'at_customer',
				customer_id: ctx.restoreTarget.customer_id,
				customer_name: ctx.restoreTarget.customer_name,
				vehicle_id: '',
				plate: '',
				last_event_type: 'sale_out',
				...(prevOutSourceId ? { last_event_key: `sale_out:sale:${prevOutSourceId}:${oldId}` } : {}),
				last_event_at: prevOutAt,
				state_entered_at: prevOutAt,
				revision: toNum(ctx.oldHeadDoc.revision, 0) + 1,
				updated_at: now
			})
			changed.push(`crm_bottle_cycle_heads:${ctx.oldHeadDoc._id}->at_customer`)
			cycleRestored = true
		}
	}

	await tx.collection('crm_operation_logs').add({
		_id: logId,
		user_id: user._id || null,
		username: user.username || '',
		role: user.role || '',
		action: auditActionForMode('back_replace'),
		detail: {
			mode: 'back_replace',
			operation_id: operationId,
			params_digest: paramsDigest,
			preview_digest: expectedDigest,
			sale_id: recordId,
			old_bottle_no: oldBottleNo,
			old_bottle_id: oldId,
			new_bottle_no: newBottleNo,
			new_bottle_id: newId,
			vehicle_id: vehicleId,
			cargo_batch_ids: [...ctx.touchingBatchIds],
			restore_target: ctx.restoreTarget,
			expected_should_receive: fix2(ctx.sale.should_receive),
			expected_back_count: (ctx.sale.back_items || []).length,
			expected_move_count: ctx.movesOldOnSale.length,
			expected_ref_count: ctx.refsOldOnSale.length,
			cycle_restored: cycleRestored,
			reason,
			changed
		},
		request_id: requestId,
		created_at: now
	})

	return { cycleRestored }
}

async function executeOutReplaceTx(tx, { ctx, saleDoc, user, recordId, logId, operationId, paramsDigest, expectedDigest, reason, requestId, now, changed }) {
	const oldId = text(ctx.oldBottle._id)
	const newId = text(ctx.newBottle._id)
	const oldBottleNo = ctx.oldNo
	const newBottleNo = ctx.newNo
	const vehicleId = text(ctx.sale.vehicle_id)
	let cycleRestored = false

	const txOldBottle = first(await tx.collection('crm_bottles').doc(oldId).get())
	const txNewBottle = first(await tx.collection('crm_bottles').doc(newId).get())
	if (!txOldBottle || toNum(txOldBottle.updated_at, 0) !== toNum(ctx.oldBottle.updated_at, 0)) {
		throw Object.assign(new Error(`原出瓶 ${oldBottleNo} 档案已并发变化，请重新核查预览`), { repairCode: 409 })
	}
	if (!txNewBottle || toNum(txNewBottle.updated_at, 0) !== toNum(ctx.newBottle.updated_at, 0)) {
		throw Object.assign(new Error(`新出瓶 ${newBottleNo} 档案已并发变化，请重新核查预览`), { repairCode: 409 })
	}
	if (ctx.vehHead && vehicleId) {
		const txVehHead = first(await tx.collection('crm_vehicle_cargo_heads').doc(vehicleId).get())
		if (!txVehHead || toNum(txVehHead.revision, 0) !== toNum(ctx.vehHead.revision, 0)) {
			throw Object.assign(new Error('关联车辆在途清单已并发变化，请重新核查预览'), { repairCode: 409 })
		}
	}
	if (ctx.oldActiveCycle) {
		const txOldCycle = first(await tx.collection('crm_bottle_cycles').doc(ctx.oldActiveCycle._id).get())
		if (!txOldCycle || toNum(txOldCycle.revision, 0) !== toNum(ctx.oldActiveCycle.revision, 0)) {
			throw Object.assign(new Error(`${oldBottleNo} 闭环轮次已并发变化，请重新核查预览`), { repairCode: 409 })
		}
	}
	if (ctx.oldActiveCycle && ctx.oldHeadDoc) {
		const txOldHead = first(await tx.collection('crm_bottle_cycle_heads').doc(ctx.oldHeadDoc._id).get())
		if (!txOldHead || toNum(txOldHead.revision, 0) !== toNum(ctx.oldHeadDoc.revision, 0)) {
			throw Object.assign(new Error(`${oldBottleNo} 闭环头表已并发变化，请重新核查预览`), { repairCode: 409 })
		}
	}
	if (ctx.newHeadDoc && ctx.newActiveCycle) {
		const txNewCycle = first(await tx.collection('crm_bottle_cycles').doc(ctx.newActiveCycle._id).get())
		if (!txNewCycle || toNum(txNewCycle.revision, 0) !== toNum(ctx.newActiveCycle.revision, 0)) {
			throw Object.assign(new Error(`${newBottleNo} 闭环轮次已并发变化，请重新核查预览`), { repairCode: 409 })
		}
		const txNewHead = first(await tx.collection('crm_bottle_cycle_heads').doc(ctx.newHeadDoc._id).get())
		if (!txNewHead || toNum(txNewHead.revision, 0) !== toNum(ctx.newHeadDoc.revision, 0)) {
			throw Object.assign(new Error(`${newBottleNo} 闭环头表已并发变化，请重新核查预览`), { repairCode: 409 })
		}
	}

	const nextOutItems = (saleDoc.out_items || []).map((row) => {
		if (normNo(row?.bottle_no) === oldBottleNo) {
			return {
				...row,
				bottle_no: newBottleNo,
				bottle_id: row.bottle_id ? newId : row.bottle_id,
				gross: ctx.newRowValues.gross,
				tare: ctx.newRowValues.tare,
				net: ctx.newRowValues.net
			}
		}
		return row
	})

	const nextSaleDoc = { ...saleDoc, out_items: nextOutItems }
	const salePatch = {
		out_items: nextOutItems,
		updated_at: now
	}
	if (ctx.fin?.afterAmounts) {
		salePatch.out_net_total = round3(ctx.fin.afterAmounts.out_net_total)
		salePatch.back_net_total = round3(ctx.fin.afterAmounts.back_net_total)
		salePatch.total_net_weight = round3(ctx.fin.afterAmounts.total_net_weight)
		salePatch.out_amount = fix2(ctx.fin.afterAmounts.out_amount)
		salePatch.back_amount = fix2(ctx.fin.afterAmounts.back_amount)
		salePatch.should_receive = fix2(ctx.fin.afterAmounts.should_receive)
		salePatch.amount = fix2(ctx.fin.afterAmounts.amount)
		if (ctx.fin.amountChanged && text(saleDoc.settlement_mode) !== 'customer_flow') {
			salePatch.payment_status = derivePaymentStatus(ctx.fin.afterEffShould, saleDoc.amount_received)
		}
	}
	await tx.collection('crm_sale_records').doc(recordId).update(salePatch)
	changed.push(`crm_sale_records:${recordId}`)

	for (const m of ctx.movesOldOnSale) {
		await tx.collection('crm_bottle_movements').doc(m._id).update({
			bottle_no: newBottleNo,
			...(m.bottle_id ? { bottle_id: newId } : {}),
			net_weight: ctx.newRowValues.net,
			updated_at: now
		})
		changed.push(`crm_bottle_movements:${m._id}`)
	}

	for (const r of ctx.refsOldOnSale) {
		await tx.collection('crm_sale_bottle_refs').doc(r._id).remove()
		const nextRefId = saleRefId(newBottleNo, recordId)
		await tx.collection('crm_sale_bottle_refs').add({ ...r, _id: nextRefId, bottle_no: newBottleNo })
		changed.push(`crm_sale_bottle_refs:${r._id}->${nextRefId}`)
	}

	for (const bInfo of ctx.touchingCargoBatches) {
		const bDoc = first(await tx.collection('crm_vehicle_cargo_batches').doc(bInfo._id).get())
		if (!bDoc) continue
		let touched = false
		const alreadyHasNew = (bDoc.bottles || []).some((item) => normNo(item?.no) === newBottleNo || text(item?.id) === newId)
		const nextBottles = []
		for (const item of bDoc.bottles || []) {
			if (normNo(item?.no) === oldBottleNo || text(item?.id) === oldId) {
				touched = true
				if (!alreadyHasNew) nextBottles.push({ ...item, id: newId, no: newBottleNo })
			} else {
				nextBottles.push(item)
			}
		}
		if (touched) {
			await tx.collection('crm_vehicle_cargo_batches').doc(bDoc._id).update({ bottles: nextBottles })
			changed.push(`crm_vehicle_cargo_batches:${bDoc._id}`)
		}
	}

	if ((ctx.vehHeadHasOld || ctx.vehHeadHasNew) && vehicleId) {
		const hDoc = first(await tx.collection('crm_vehicle_cargo_heads').doc(vehicleId).get())
		if (hDoc) {
			const nextBottles = (hDoc.bottles || []).filter((item) =>
				normNo(item?.no) !== oldBottleNo && text(item?.id) !== oldId
				&& normNo(item?.no) !== newBottleNo && text(item?.id) !== newId
			)
			await tx.collection('crm_vehicle_cargo_heads').doc(vehicleId).update({
				bottles: nextBottles,
				revision: toNum(hDoc.revision, 0) + 1
			})
			changed.push(`crm_vehicle_cargo_heads:${vehicleId}`)
		}
	}
	if (ctx.claimOld && text(ctx.claimOld.vehicleId) === vehicleId) {
		await tx.collection('crm_vehicle_cargo_bottles').doc(oldId).remove()
		changed.push(`crm_vehicle_cargo_bottles:${oldId}->removed`)
	}
	if (ctx.claimNew && text(ctx.claimNew.vehicleId) === vehicleId) {
		await tx.collection('crm_vehicle_cargo_bottles').doc(newId).remove()
		changed.push(`crm_vehicle_cargo_bottles:${newId}->removed`)
	}

	await tx.collection('crm_bottles').doc(oldId).update({
		status: 'in_station',
		current_customer_id: '',
		current_customer_name: '',
		updated_at: now
	})
	await tx.collection('crm_bottles').doc(newId).update({
		status: ctx.deliveryCustomerId ? 'at_customer' : 'unknown',
		current_customer_id: ctx.deliveryCustomerId,
		current_customer_name: ctx.deliveryCustomerName,
		updated_at: now
	})
	changed.push(`crm_bottles:${oldBottleNo}->in_station`, `crm_bottles:${newBottleNo}->at_customer`)

	if (ctx.oldActiveCycle) {
		const oldCycle = ctx.oldActiveCycle
		const cleanEventKeys = (oldCycle.event_keys || []).filter((k) => {
			const s = String(k || '')
			if (s.includes(recordId)) return false
			for (const bid of ctx.touchingBatchIds) {
				if (bid && s.includes(bid)) return false
			}
			return true
		})
		const cleanBypasses = (oldCycle.bypasses || []).filter((b) => b?.type !== 'web_manual_sale_out')
		await tx.collection('crm_bottle_cycles').doc(oldCycle._id).update({
			state: ctx.restoreOldCycleState,
			sale_out: null,
			truck_load: null,
			current_customer_id: '',
			current_customer_name: '',
			current_vehicle_id: '',
			current_plate: '',
			event_keys: cleanEventKeys,
			bypasses: cleanBypasses,
			revision: toNum(oldCycle.revision, 0) + 1,
			updated_at: now
		})
		changed.push(`crm_bottle_cycles:${oldCycle._id}->${ctx.restoreOldCycleState}`)

		if (ctx.oldHeadDoc) {
			const fillAt = toNum(oldCycle.filling?.at, now)
			const fillSourceId = text(oldCycle.filling?.source_id)
			await tx.collection('crm_bottle_cycle_heads').doc(ctx.oldHeadDoc._id).update({
				state: ctx.restoreOldCycleState,
				customer_id: '',
				customer_name: '',
				vehicle_id: '',
				plate: '',
				last_event_type: oldCycle.filling ? 'filling' : 'in_station',
				last_event_key: fillSourceId ? `filling:filling:${fillSourceId}:${oldId}` : '',
				last_event_at: fillAt,
				state_entered_at: fillAt,
				revision: toNum(ctx.oldHeadDoc.revision, 0) + 1,
				updated_at: now
			})
			changed.push(`crm_bottle_cycle_heads:${ctx.oldHeadDoc._id}->${ctx.restoreOldCycleState}`)
			cycleRestored = true
		}
	}

	let newCycleAdvanced = false
	if (ctx.newHeadDoc && ctx.newActiveCycle) {
		const newCycle = ctx.newActiveCycle
		const outEventKey = `sale_out:sale:${recordId}:${newId}`
		const nextEventKeys = Array.from(new Set([...(newCycle.event_keys || []), outEventKey]))
		await tx.collection('crm_bottle_cycles').doc(newCycle._id).update({
			state: 'at_customer',
			sale_out: {
				source_id: recordId,
				sale_date: text(saleDoc.date).slice(0, 10),
				gross_weight: ctx.newRowValues.gross,
				tare_weight: ctx.newRowValues.tare,
				net_weight: ctx.newRowValues.net,
				delivery_customer_id: ctx.deliveryCustomerId,
				customer_name: ctx.deliveryCustomerName,
				at: toNum(saleDoc.created_at, now)
			},
			current_customer_id: ctx.deliveryCustomerId,
			current_customer_name: ctx.deliveryCustomerName,
			current_vehicle_id: '',
			current_plate: '',
			event_keys: nextEventKeys,
			revision: toNum(newCycle.revision, 0) + 1,
			updated_at: now
		})
		await tx.collection('crm_bottle_cycle_heads').doc(ctx.newHeadDoc._id).update({
			state: 'at_customer',
			customer_id: ctx.deliveryCustomerId,
			customer_name: ctx.deliveryCustomerName,
			vehicle_id: '',
			plate: '',
			last_event_type: 'sale_out',
			last_event_key: outEventKey,
			last_event_at: toNum(saleDoc.created_at, now),
			state_entered_at: toNum(saleDoc.created_at, now),
			revision: toNum(ctx.newHeadDoc.revision, 0) + 1,
			updated_at: now
		})
		changed.push(`crm_bottle_cycles:${newCycle._id}->at_customer`, `crm_bottle_cycle_heads:${ctx.newHeadDoc._id}->at_customer`)
		newCycleAdvanced = true
	}

	const finResult = await applyFinancialAndInventoryTx(tx, {
		user,
		saleId: recordId,
		nextSaleDoc: { ...nextSaleDoc, ...salePatch },
		fin: ctx.fin,
		now,
		changed
	})

	await tx.collection('crm_operation_logs').add({
		_id: logId,
		user_id: user._id || null,
		username: user.username || '',
		role: user.role || '',
		action: auditActionForMode('out_replace'),
		detail: {
			mode: 'out_replace',
			operation_id: operationId,
			params_digest: paramsDigest,
			preview_digest: expectedDigest,
			sale_id: recordId,
			old_bottle_no: oldBottleNo,
			old_bottle_id: oldId,
			new_bottle_no: newBottleNo,
			new_bottle_id: newId,
			vehicle_id: vehicleId,
			cargo_batch_ids: [...ctx.touchingBatchIds],
			delivery_customer_name: ctx.deliveryCustomerName,
			expected_should_receive: ctx.fin ? ctx.fin.afterShould : fix2(ctx.sale.should_receive),
			expected_out_count: (ctx.sale.out_items || []).length,
			expected_new_net: ctx.newRowValues.net,
			expected_move_count: ctx.movesOldOnSale.length,
			expected_ref_count: ctx.refsOldOnSale.length,
			cycle_restored: cycleRestored,
			expected_old_cycle_state: ctx.restoreOldCycleState,
			new_cycle_advanced: newCycleAdvanced,
			customer_id: text(ctx.sale.customer_id),
			voucher_id: text(ctx.fin?.voucherDoc?._id),
			inventory_updated: finResult.inventoryUpdated,
			expected_inventory_kg: finResult.expectedInventoryKg,
			customer_updated: finResult.customerUpdated,
			expected_customer_balance: finResult.expectedCustomerBalance,
			voucher_updated: finResult.voucherUpdated,
			expected_voucher_total: finResult.expectedVoucherTotal,
			expected_voucher_deleted: finResult.expectedVoucherDeleted,
			reason,
			changed
		},
		request_id: requestId,
		created_at: now
	})

	return { cycleRestored, newCycleAdvanced, finResult }
}

async function executeWeightFixTx(tx, { ctx, saleDoc, user, recordId, logId, operationId, paramsDigest, expectedDigest, reason, requestId, now, changed }) {
	const bottleId = text(ctx.bottle._id)
	const txBottle = first(await tx.collection('crm_bottles').doc(bottleId).get())
	if (!txBottle || toNum(txBottle.updated_at, 0) !== toNum(ctx.bottle.updated_at, 0)) {
		throw Object.assign(new Error(`钢瓶 ${ctx.bottleNo} 档案已并发变化，请重新核查预览`), { repairCode: 409 })
	}

	let cycleUpdated = false
	if (ctx.matchedCycle) {
		const txCycle = first(await tx.collection('crm_bottle_cycles').doc(ctx.matchedCycle._id).get())
		if (!txCycle || toNum(txCycle.revision, 0) !== toNum(ctx.matchedCycle.revision, 0)) {
			throw Object.assign(new Error(`${ctx.bottleNo} 闭环轮次已并发变化，请重新核查预览`), { repairCode: 409 })
		}
		const field = ctx.side === 'out' ? 'sale_out' : 'sale_back'
		await tx.collection('crm_bottle_cycles').doc(txCycle._id).update({
			[field]: {
				...(txCycle[field] || {}),
				gross_weight: ctx.newRowValues.gross,
				tare_weight: ctx.newRowValues.tare,
				net_weight: ctx.newRowValues.net
			},
			revision: toNum(txCycle.revision, 0) + 1,
			updated_at: now
		})
		changed.push(`crm_bottle_cycles:${txCycle._id}`)
		cycleUpdated = true
	}

	const nextItems = (saleDoc[ctx.listKey] || []).map((row) => {
		if (normNo(row?.bottle_no) === ctx.bottleNo) {
			return {
				...row,
				gross: ctx.newRowValues.gross,
				tare: ctx.newRowValues.tare,
				net: ctx.newRowValues.net
			}
		}
		return row
	})

	const salePatch = {
		[ctx.listKey]: nextItems,
		updated_at: now
	}
	if (ctx.fin?.afterAmounts) {
		salePatch.out_net_total = round3(ctx.fin.afterAmounts.out_net_total)
		salePatch.back_net_total = round3(ctx.fin.afterAmounts.back_net_total)
		salePatch.total_net_weight = round3(ctx.fin.afterAmounts.total_net_weight)
		salePatch.out_amount = fix2(ctx.fin.afterAmounts.out_amount)
		salePatch.back_amount = fix2(ctx.fin.afterAmounts.back_amount)
		salePatch.should_receive = fix2(ctx.fin.afterAmounts.should_receive)
		salePatch.amount = fix2(ctx.fin.afterAmounts.amount)
		if (ctx.fin.amountChanged && text(saleDoc.settlement_mode) !== 'customer_flow') {
			salePatch.payment_status = derivePaymentStatus(ctx.fin.afterEffShould, saleDoc.amount_received)
		}
	}
	await tx.collection('crm_sale_records').doc(recordId).update(salePatch)
	changed.push(`crm_sale_records:${recordId}`)

	for (const m of ctx.movesOnSale) {
		await tx.collection('crm_bottle_movements').doc(m._id).update({
			net_weight: ctx.newRowValues.net,
			updated_at: now
		})
		changed.push(`crm_bottle_movements:${m._id}`)
	}

	const finResult = await applyFinancialAndInventoryTx(tx, {
		user,
		saleId: recordId,
		nextSaleDoc: { ...saleDoc, ...salePatch },
		fin: ctx.fin,
		now,
		changed
	})

	await tx.collection('crm_operation_logs').add({
		_id: logId,
		user_id: user._id || null,
		username: user.username || '',
		role: user.role || '',
		action: auditActionForMode('weight_fix'),
		detail: {
			mode: 'weight_fix',
			operation_id: operationId,
			params_digest: paramsDigest,
			preview_digest: expectedDigest,
			sale_id: recordId,
			item_side: ctx.side,
			bottle_no: ctx.bottleNo,
			bottle_id: bottleId,
			old_gross: toNum(ctx.targetRow?.gross, 0),
			old_net: toNum(ctx.targetRow?.net, 0),
			expected_gross: ctx.newRowValues.gross,
			expected_net: ctx.newRowValues.net,
			expected_should_receive: ctx.fin ? ctx.fin.afterShould : fix2(ctx.sale.should_receive),
			expected_move_count: ctx.movesOnSale.length,
			cycle_id: text(ctx.matchedCycle?._id),
			cycle_updated: cycleUpdated,
			customer_id: text(ctx.sale.customer_id),
			voucher_id: text(ctx.fin?.voucherDoc?._id),
			inventory_updated: finResult.inventoryUpdated,
			expected_inventory_kg: finResult.expectedInventoryKg,
			customer_updated: finResult.customerUpdated,
			expected_customer_balance: finResult.expectedCustomerBalance,
			voucher_updated: finResult.voucherUpdated,
			expected_voucher_total: finResult.expectedVoucherTotal,
			expected_voucher_deleted: finResult.expectedVoucherDeleted,
			reason,
			changed
		},
		request_id: requestId,
		created_at: now
	})

	return { cycleUpdated, finResult }
}

function saleIdTail(id) {
	return text(id).slice(-8) || 'sale'
}

module.exports = {
	AUDIT_ACTION,
	AUDIT_ACTIONS,
	REPAIR_PAGE_PATH,
	auditLogId,
	canUseRepairTool,
	createSaleBackBottleRepair
}
