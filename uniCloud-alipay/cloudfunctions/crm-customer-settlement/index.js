'use strict'
const pickupStock = require('./pilotReturnStockLocal')
const { authorizeMobileSaleEffect } = require('./mobileSaleEffectsLocal')
const { isSettlementFeeReceipt, isOpeningPrepayReceipt, isDepositTransferReceipt, isNonCashPrepayReceipt, isOffsetCreditReceipt, isCashReceipt } = require('./receiptSource')
const { isConfirmedOpeningPrepay, isConfirmedPrepayWriteoff } = require('./confirmedPrepayWriteoff')

const saleAccounting = require('./saleAccountingLocal')
const {
	toNumber,
	fix2,
	truncateByScale,
	fix3,
	fixByScale,
	resolveMoneyScaleByPriceUnit,
	resolveCustomerMoneyScale,
	countDecimalPlaces,
	parseScaledBigInt,
	pow10BigInt,
	scaleBigInt,
	normalizeDecimalText,
	resolvePaymentStatusByAmount,
	resolveOpeningDebtRoundingAmount,
	computeSaleSnapshot,
	computeFlowSettlementSnapshot,
	computeOpeningDebtSnapshot,
	resolveOpeningDebtMoneyScale
} = require('./customerBalanceLocal').createCustomerBalance(saleAccounting)
const { readComplete, withFinancialEvidence, FinancialReadError } = require('./financialReadLocal')
const offsetCreditRefund = require('./offsetCreditRefund')
const customerRefund = require('./customerRefund')
const offsetOperation = require('./offsetOperation')
const offsetRelease = require('./offsetAllocationRelease')
const saleOffsetAllocation = require('./saleOffsetAllocation')
const { createSaleOffsetSyncService } = require('./saleOffsetSync')
const customerAdjustment = require('./customerAdjustment')
const { isCustomerAdjustment, assertCustomerAdjustmentSourceMutable } = require('./customerAdjustmentGuardLocal')

const statementReads = require('./statementReadContext')
const cashierIntake = require('./cashierIntake')
const cashierIntakeConfig = require('./cashierIntakeConfig.json')
const depositModel = require('./depositModel')
const depositTransactionLocal = require('./depositTransactionLocal')
const directory = require('./customerDirectoryScopeLocal')
const rawDb = uniCloud.database()
const db = directory.customerScopedDb(rawDb)
const dbCmd = db.command
const {
	visibleCustomerWhere,
	fetchHiddenCustomerIds,
	buildNotHiddenCustomerFieldsWhere,
	docIsHiddenCustomer
} = require('./customerVisibilityLocal')

const users = db.collection('crm_users')
const logs = db.collection('crm_operation_logs')
const customers = db.collection('crm_customers')
const sales = db.collection('crm_sale_records')
const receipts = db.collection('crm_customer_receipts')
const allocations = db.collection('crm_customer_allocations')
const receiptAdjustments = db.collection('crm_customer_receipt_adjustments')
const cashierIntakeOperations = db.collection('crm_cashier_intake_operations')
const flowSettlements = db.collection('crm_customer_flow_settlements')
const openingDebts = db.collection('crm_customer_opening_debts')
const collectionTasks = db.collection('crm_collection_tasks')
const collectionFollowups = db.collection('crm_collection_followups')
let ensureActionAcl = null
let hasPagePermission = null
let isSuperAdmin = null
try {
	;({ ensureActionAcl, hasPagePermission, isSuperAdmin } = require('../common/pageAcl'))
} catch (err) {
	console.warn('[crm-customer-settlement] fallback to local pageAcl helpers', err && err.message)
	;({ ensureActionAcl, hasPagePermission, isSuperAdmin } = require('./pageAclLocal'))
}

const WRITE_ROLES = ['superadmin', 'admin', 'finance', 'user']
const REBUILD_ROLES = ['superadmin', 'admin', 'finance']
const FLOW_WEIGHT_GO_LIVE_DATE = '2026-01-01'
const STATEMENT_COMPANY_NAME = '无极县新拓能源开发有限公司'
const AUTO_OFFSET_NOTE_PREFIX = '【自动冲抵】'
const APPLY_OFFSET_CREDIT_PAGE = '/pages/sale/apply-offset-credit'
const CASHIER_RECEIPT_SOURCE_TYPE = 'cashier_intake'
const CASHIER_RECEIPT_SOURCE_TYPES = [CASHIER_RECEIPT_SOURCE_TYPE]
const CASHIER_TARGET_PREVIEW_LIMIT = 3
const AUTO_PREPAY_ALLOCATION_SOURCE_TYPES = ['sale_auto_prepay', 'flow_auto_prepay']
const AUTO_PREPAY_REPAIR_CONFIRM_TEXT = 'ROLLBACK_AUTO_PREPAY_ALLOCATIONS'
const PAGE_ACTION_RULES = {
	inspectReconciliationCustomerV1: [{ pagePath: '/pages/accounting/reconciliation-center', action: 'view' }],
	refreshReconciliationCacheV1: [{ pagePath: '/pages/accounting/reconciliation-center', action: 'update' }],
	getReconciliationCacheOperationV1: [{ pagePath: '/pages/accounting/reconciliation-center', action: 'view' }],
	getCustomerAdjustmentSourcesV1: [{ pagePath: '/pages/customer/statement', action: 'view' }],
	previewCustomerAdjustmentV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	postCustomerAdjustmentV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	getCustomerAdjustmentOperationV1: [{ pagePath: '/pages/customer/statement', action: 'view' }],
	voidCustomerAdjustmentV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	previewReceiptIntakeV2: [{ pagePath: '/pages/cashier/receipt-intake', action: 'view' }],
	saveReceiptIntakeV2: [{ pagePath: '/pages/cashier/receipt-intake', action: 'view' }],
	voidReceiptIntakeV2: [{ pagePath: '/pages/cashier/receipt-intake', action: 'delete' }],
	getReceiptIntakeOperationV2: [{ pagePath: '/pages/cashier/receipt-intake', action: 'view' }],
	listReceiptIntakeV2: [{ pagePath: '/pages/cashier/receipt-intake', action: 'view' }, { pagePath: '/pages/customer/statement', action: 'view' }],
	getReceiptIntakeDetailV2: [{ pagePath: '/pages/cashier/receipt-intake', action: 'view' }, { pagePath: '/pages/customer/statement', action: 'view' }],
	listCustomerRefundsV1: [{ pagePath: '/pages/customer/statement', action: 'view' }],
	getCustomerRefundOperationV1: [{ pagePath: '/pages/customer/statement', action: 'view' }],
	previewCustomerRefundV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	createCustomerRefundV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	previewAllocationV1: [{ pagePath: '/pages/customer/statement', action: 'view' }],
	createReceiptV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	beginReceiptAdjustmentV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	cancelReceiptAdjustmentV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	updateReceiptV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	allocatePrepayReceiptV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	releaseReceiptAllocationsV2: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	removeReceiptV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	createReceiptIntakeV1: [{ pagePath: '/pages/cashier/receipt-intake', action: 'create' }],
	updateReceiptIntakeV1: [{ pagePath: '/pages/cashier/receipt-intake', action: 'update' }],
	removeReceiptIntakeV1: [{ pagePath: '/pages/cashier/receipt-intake', action: 'delete' }],
	listReceiptIntakeV1: [{ pagePath: '/pages/cashier/receipt-intake', action: 'view' }],
	listReceiptAllocationTargetsV1: [{ pagePath: '/pages/cashier/receipt-intake', action: 'view' }],
	confirmAllocationV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	createPrepayEntryV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	repairReceiptAllocationV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	repairAutoPrepayAllocationsV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	syncSaleOffsetCreditV1: [
		{ pagePath: '/pages/sale/edit', action: 'create' },
		{ pagePath: '/pages/sale/edit', action: 'update' },
		{ pagePath: '/pages/sale/settlement', action: 'update' }
	],
	getSaleOffsetSyncOperationV1: [
		{ pagePath: '/pages/sale/edit', action: 'create' },
		{ pagePath: '/pages/sale/edit', action: 'update' },
		{ pagePath: '/pages/sale/settlement', action: 'update' }
	],
	repairOffsetCreditsV1: [
		{ pagePath: '/pages/customer/statement', action: 'update' },
		{ pagePath: '/pages/sale/edit', action: 'create' },
		{ pagePath: '/pages/sale/edit', action: 'update' },
		{ pagePath: '/pages/sale/detail', action: 'update' }
	],
	autoApplyPrepayToSaleV1: [
		{ pagePath: '/pages/customer/statement', action: 'update' },
		{ pagePath: '/pages/sale/edit', action: 'create' },
		{ pagePath: '/pages/sale/edit', action: 'update' },
		{ pagePath: '/pages/sale/settlement', action: 'update' }
	],
	getSaleOffsetUseOperationV1: [
		{ pagePath: '/pages/customer/statement', action: 'update' },
		{ pagePath: '/pages/sale/edit', action: 'create' },
		{ pagePath: '/pages/sale/edit', action: 'update' },
		{ pagePath: '/pages/sale/settlement', action: 'update' }
	],
	autoApplyPrepayToFlowSettlementV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	previewFlowSettlementV1: [{ pagePath: '/pages/customer/statement', action: 'view' }],
	createFlowSettlementV1: [{ pagePath: '/pages/customer/statement', action: 'create' }],
	updateFlowSettlementV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	removeFlowSettlementV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	createOpeningDebtEntryV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	updateOpeningDebtEntryV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	removeOpeningDebtEntryV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	createOtherFeeEntryV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	updateOtherFeeEntryV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	removeOtherFeeEntryV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	releaseSaleSettlementOnRemoveV1: [
		{ pagePath: '/pages/sale/detail', action: 'delete' },
		{ pagePath: '/pages/customer/statement', action: 'update' }
	],
	listOffsetCreditPoolV1: [
		{ pagePath: '/pages/customer/statement', action: 'view' },
		{ pagePath: '/pages/sale/edit', action: 'create' },
		{ pagePath: '/pages/sale/edit', action: 'update' },
		{ pagePath: '/pages/sale/detail', action: 'update' }
	],
	allocateOffsetCreditV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	getOffsetCreditOperationV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	removeOffsetCreditAllocationV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	getOffsetReleaseOperationV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	previewOffsetCreditCashRefundV1: [{ pagePath: '/pages/customer/statement', action: 'view' }],
	convertOffsetCreditToCashRefundV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	getCustomerStatementAnalysisV1: [{ pagePath: '/pages/customer/statement', action: 'view' }],
	exportCustomerStatementV1: [{ pagePath: '/pages/customer/statement', action: 'view' }],
	exportCustomerAccountingLedgerV1: [{ pagePath: '/pages/customer/statement', action: 'view' }],
	exportCustomerDebtSnapshotV1: [{ pagePath: '/pages/customer/statement', action: 'view' }],
	refreshCustomerBalancesV1: [{ pagePath: '/pages/customer/statement', action: 'update' }],
	getCustomerStatementV1: [{ pagePath: '/pages/customer/statement', action: 'view' }],
	listCustomerStatementRowsV1: [{ pagePath: '/pages/customer/statement', action: 'view' }]
}
const SUPERADMIN_ONLY_ACTIONS = [
	'getLegacyM3EvidenceV1',
	'rebuildOpeningBalancesV1',
	'repairAutoPrepayAllocationsV1',
	'migrateTushanCakeSettlementSitesV1',
	'previewOffsetCreditCashRefundV1',
	'convertOffsetCreditToCashRefundV1'
]

async function getUserByToken(token) {
	if (!token) return null
	const res = await users.where({ token }).limit(1).get()
	return (res.data && res.data[0]) || null
}

async function recordLog(user, action, detail = {}, requestId = '') {
	try {
		await logs.add({
			user_id: normalizeId(user?._id),
			username: normalizeString(user?.username),
			role: normalizeString(user?.role),
			action,
			detail,
			request_id: requestId,
			created_at: Date.now()
		})
		return true
	} catch (err) {
		console.error('[crm-customer-settlement] recordLog failed', action, err)
		return false
	}
}

async function recordCommittedLog(user, action, detail = {}, requestId = '') {
	try {
		return (await recordLog(user, action, detail, requestId)) !== false
	} catch (err) {
		console.error('[crm-customer-settlement] committed recordLog failed', action, err)
		return false
	}
}

function normalizeString(value) {
	if (value == null) return ''
	return String(value).trim()
}

function canUseSaleOffsetCredit(user) {
	if (typeof isSuperAdmin === 'function' && isSuperAdmin(user)) return true
	if (typeof hasPagePermission === 'function') {
		return hasPagePermission(user, APPLY_OFFSET_CREDIT_PAGE, 'update')
	}
	return false
}

function normalizeId(value) {
	if (value == null) return ''
	if (typeof value === 'object' && value.$oid) return String(value.$oid).trim()
	return String(value).trim()
}

function normalizeFlowValue3(value) {
	const text = normalizeDecimalText(value)
	if (!text) return null
	const sourceScale = countDecimalPlaces(text)
	const parsed = parseScaledBigInt(text, sourceScale)
	if (parsed == null) return null
	const scaled = scaleBigInt(parsed, sourceScale, 3)
	return Number(scaled) / 1000
}

function calcFlowVolume3(currValue, prevValue) {
	const currText = normalizeDecimalText(currValue)
	const prevText = normalizeDecimalText(prevValue)
	if (!currText || !prevText) return null
	const sourceScale = Math.max(countDecimalPlaces(currText), countDecimalPlaces(prevText), 0)
	const currScaled = parseScaledBigInt(currText, sourceScale)
	const prevScaled = parseScaledBigInt(prevText, sourceScale)
	if (currScaled == null || prevScaled == null) return null
	let diff = currScaled - prevScaled
	if (diff < 0n) diff = 0n
	const diff3 = scaleBigInt(diff, sourceScale, 3)
	return Number(diff3) / 1000
}

function formatAmount2(value) {
	return fix2(value).toFixed(2)
}

function formatAmountByScale(value, scale = 2) {
	const digits = Number(scale) === 3 ? 3 : 2
	return fixByScale(value, digits).toFixed(digits)
}

function extractOffsetSourceDateFromNote(note) {
	const text = normalizeString(note)
	if (!text) return ''
	const matched = text.match(/^自动冲抵来源\s+(\d{4}-\d{2}-\d{2})/)
	return matched ? normalizeDate(matched[1]) : ''
}

function resolveOffsetSourceDateFromAllocation(row) {
	const date = normalizeDate(row && row.receipt_biz_date)
	if (date) return date
	return extractOffsetSourceDateFromNote(row && row.note)
}

function isOffsetAllocationRow(row) {
	const sourceType = normalizeString(row && row.source_type)
	if (sourceType === 'offset_manual_allocate') return true
	const entryKind = normalizeEntryKind(row && row.receipt_entry_kind, '')
	if (entryKind === 'offset_credit') return true
	const receiptSourceType = normalizeString(row && row.receipt_source_type)
	if (receiptSourceType.startsWith('sale_offset_credit')) return true
	const note = normalizeString(row && row.note)
	if (note.startsWith('自动冲抵来源 ')) return true
	if (sourceType && sourceType !== 'sale_auto_prepay' && sourceType !== 'flow_auto_prepay') return false
	return false
}

function sortOffsetSourceRows(rows = []) {
	return (rows || []).slice().sort((a, b) => {
		const left = normalizeDate(a && a.date)
		const right = normalizeDate(b && b.date)
		if (left === right) return 0
		if (!left) return 1
		if (!right) return -1
		return left < right ? -1 : 1
	})
}

function buildSaleOffsetSummaryMap(rows = []) {
	const bucket = new Map()
	for (const row of rows || []) {
		if (!isOffsetAllocationRow(row)) continue
		const saleId = normalizeId(row && row.sale_id)
		if (!saleId) continue
		const amount = fix2(toNumber(row && row.allocate_amount, 0))
		if (!(amount > 0)) continue
		const sourceDate = resolveOffsetSourceDateFromAllocation(row)
		if (!bucket.has(saleId)) {
			bucket.set(saleId, {
				offset_applied_amount: 0,
				source_map: new Map()
			})
		}
		const item = bucket.get(saleId)
		item.offset_applied_amount = fix2(item.offset_applied_amount + amount)
		item.source_map.set(sourceDate, fix2(toNumber(item.source_map.get(sourceDate), 0) + amount))
	}
	const summaryMap = new Map()
	for (const [saleId, item] of bucket.entries()) {
		const offsetSources = sortOffsetSourceRows(
			Array.from(item.source_map.entries()).map(([date, amount]) => ({
				date,
				amount: fix2(amount)
			}))
		)
		summaryMap.set(saleId, {
			offset_applied_amount: fix2(item.offset_applied_amount),
			offset_sources: offsetSources
		})
	}
	return summaryMap
}

function buildOffsetAppliedTargetMap(rows = []) {
	const map = new Map()
	for (const row of rows || []) {
		if (!isOffsetAllocationRow(row)) continue
		const targetType = normalizeReceivableTargetType(row && row.target_type)
		const targetId = normalizeId(row && (row.target_id || row.sale_id || row.flow_settlement_id))
		if (!targetId) continue
		const amount = fix2(toNumber(row && row.allocate_amount, 0))
		if (!(amount > 0)) continue
		const key = `${targetType}:${targetId}`
		map.set(key, fix2(toNumber(map.get(key), 0) + amount))
	}
	return map
}

function buildTargetReceiptAllocationMaps(rows = [], moneyScale = 2) {
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const receiptMap = new Map()
	const offsetMap = new Map()
	const totalMap = new Map()
	for (const row of rows || []) {
		if (normalizeAllocateKind(row && row.allocate_kind, 'receipt') !== 'receipt') continue
		const targetType = normalizeReceivableTargetType(row && row.target_type)
		const targetId = normalizeId(row && (row.target_id || row.sale_id || row.flow_settlement_id))
		if (!targetId) continue
		const amount = fixMoney(toNumber(row && row.allocate_amount, 0))
		if (!(amount > 0)) continue
		const key = `${targetType}:${targetId}`
		totalMap.set(key, sumMoneyByScale([toNumber(totalMap.get(key), 0), amount], moneyScale))
		if (isOffsetAllocationRow(row)) {
			offsetMap.set(key, sumMoneyByScale([toNumber(offsetMap.get(key), 0), amount], moneyScale))
		} else {
			receiptMap.set(key, sumMoneyByScale([toNumber(receiptMap.get(key), 0), amount], moneyScale))
		}
	}
	return {
		receiptMap,
		offsetMap,
		totalMap
	}
}

async function buildBusinessSummaryFromTargets(
	customer,
	{
		salesDocs = [],
		flowDocs = [],
		openingDebtDocs = [],
		receiptDocs = []
	} = {}
) {
	const customerId = normalizeId(customer && customer._id)
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const targetIds = Array.from(
		new Set(
			[
				...salesDocs.map((doc) => normalizeId(doc && doc._id)),
				...flowDocs.map((doc) => normalizeId(doc && doc._id)),
				...openingDebtDocs.map((doc) => normalizeId(doc && doc._id))
			].filter(Boolean)
		)
	)
	const targetRefs = [
		...salesDocs.map((doc) => ({ target_type: 'sale', target_id: doc && doc._id })),
		...flowDocs.map((doc) => ({ target_type: 'flow_settlement', target_id: doc && doc._id })),
		...openingDebtDocs.map((doc) => ({
			target_type: resolveOpeningDebtEntryType(doc),
			target_id: doc && doc._id
		}))
	]
	const targetAllocRows = targetIds.length
		? await listCustomerAccountingAllocationsByTargets(customerId, targetRefs, 5000)
		: []
	const allocationMaps = buildTargetReceiptAllocationMaps(targetAllocRows, moneyScale)
	const getAllocated = (targetType, targetId) =>
		fixMoney(toNumber(allocationMaps.totalMap.get(`${normalizeReceivableTargetType(targetType)}:${normalizeId(targetId)}`), 0))
	const resolveDirectTargetReceived = (amountReceived, allocatedAmount) => {
		const received = fixMoney(toNumber(amountReceived, 0))
		if (received < 0) return received
		return fixMoney(Math.max(sumMoneyByScale([received, -(allocatedAmount)], moneyScale), 0))
	}
	const countableReceiptDocs = (Array.isArray(receiptDocs) ? receiptDocs : []).filter((row) => !isOffsetCreditReceiptRow(row) && !isNonCashPrepayReceipt(row))
	const receiptReceivedGross = countableReceiptDocs.reduce(
		(sum, row) => sumMoneyByScale([sum, Math.max(toNumber(row && row.amount, 0), 0)], moneyScale),
		0
	)
	const countableReceiptIds = countableReceiptDocs
		.map((row) => normalizeId(row && row._id))
		.filter(Boolean)
	const receiptAllocRows = countableReceiptIds.length
		? await listAllocationsByReceiptIds(customerId, countableReceiptIds, 5000)
		: []
	const receiptOpeningDebtAllocatedTotal = receiptAllocRows.reduce((sum, row) => {
		if (normalizeAllocateKind(row && row.allocate_kind, 'receipt') !== 'receipt') return sum
		if (normalizeReceivableTargetType(row && row.target_type) !== 'opening_debt') return sum
		return sumMoneyByScale([sum, Math.max(toNumber(row && row.allocate_amount, 0), 0)], moneyScale)
	}, 0)
	const receiptReceivedTotal = fixMoney(Math.max(sumMoneyByScale([receiptReceivedGross, -(receiptOpeningDebtAllocatedTotal)], moneyScale), 0))

	let receivable = 0
	let shouldTotal = 0
	let receivedTotal = 0
	for (const doc of salesDocs) {
		const snapshot = computeSaleSnapshot(doc)
		const saleId = normalizeId(doc && doc._id)
		const allocated = getAllocated('sale', saleId)
		const businessReceived = resolveDirectTargetReceived(snapshot.amount_received, allocated)
		shouldTotal = sumMoneyByScale([shouldTotal, snapshot.should_receive], moneyScale)
		receivedTotal = sumMoneyByScale([receivedTotal, businessReceived], moneyScale)
		receivable = sumMoneyByScale([receivable, snapshot.outstanding], moneyScale)
	}
	for (const doc of flowDocs) {
		const snapshot = computeFlowSettlementSnapshot(doc)
		const flowSettlementId = normalizeId(doc && doc._id)
		const allocated = getAllocated('flow_settlement', flowSettlementId)
		const businessReceived = resolveDirectTargetReceived(snapshot.amount_received, allocated)
		shouldTotal = sumMoneyByScale([shouldTotal, snapshot.should_receive], moneyScale)
		receivedTotal = sumMoneyByScale([receivedTotal, businessReceived], moneyScale)
		receivable = sumMoneyByScale([receivable, snapshot.outstanding], moneyScale)
	}
	for (const doc of openingDebtDocs) {
		const snapshot = computeOpeningDebtSnapshot(doc, moneyScale)
		const openingDebtId = normalizeId(doc && doc._id)
		const targetType = resolveOpeningDebtEntryType(doc)
		const allocated = getAllocated(targetType, openingDebtId)
		const businessReceived = resolveDirectTargetReceived(snapshot.amount_received, allocated)
		if (targetType === 'other_fee') {
			shouldTotal = sumMoneyByScale([shouldTotal, snapshot.should_receive_effective], moneyScale)
			receivedTotal = sumMoneyByScale([receivedTotal, businessReceived], moneyScale)
		}
		receivable = sumMoneyByScale([receivable, snapshot.outstanding], moneyScale)
	}

	return {
		receivable_balance: receivable,
		should_receive_total: shouldTotal,
		amount_received_total: sumMoneyByScale([receivedTotal, receiptReceivedTotal], moneyScale)
	}
}

function chunkStrings(list = [], size = 80) {
	const source = Array.isArray(list) ? list : []
	const chunkSize = Math.max(toNumber(size, 80), 1)
	const out = []
	for (let index = 0; index < source.length; index += chunkSize) {
		out.push(source.slice(index, index + chunkSize))
	}
	return out
}

async function getDocsByIds(collection, ids = []) {
	const uniqueIds = Array.from(
		new Set(
			(Array.isArray(ids) ? ids : [])
				.map((item) => normalizeId(item))
				.filter(Boolean)
		)
	)
	const map = new Map()
	if (!uniqueIds.length) return map
	for (const idChunk of chunkStrings(uniqueIds, 80)) {
		const res = await collection
			.where({ _id: dbCmd.in(idChunk) })
			.limit(idChunk.length)
			.get()
		const list = Array.isArray(res.data) ? res.data : []
		for (const doc of list) {
			const id = normalizeId(doc && doc._id)
			if (id) map.set(id, doc)
		}
		// Alipay automatic IDs can be omitted by an `_id in` query.
		for (const id of idChunk.filter((value) => !map.has(value))) {
			const doc = transactionDocument(await collection.doc(id).get())
			if (doc && normalizeId(doc._id) === id) map.set(id, doc)
		}
	}
	return map
}

async function listSaleAutoAllocationsBySaleIds(customerId, saleIds = [], limitPerChunk = 5000) {
	const normalizedCustomerId = normalizeId(customerId)
	if (!normalizedCustomerId) return []
	const uniqueSaleIds = Array.from(
		new Set(
			(Array.isArray(saleIds) ? saleIds : [])
				.map((item) => normalizeId(item))
				.filter(Boolean)
		)
	)
	if (!uniqueSaleIds.length) return []
	const cached = statementReads.rows(normalizedCustomerId, 'allocations', row => (!row.status || row.status === 'posted') && ['sale_auto_prepay', 'flow_auto_prepay', 'offset_manual_allocate'].includes(row.source_type) && uniqueSaleIds.includes(row.sale_id))
	if (cached) return cached
	void limitPerChunk // Computational reads must be complete, never sliced to a display limit.
	const allRows = []
	for (const saleIdChunk of chunkStrings(uniqueSaleIds, 80)) {
		const list = await readComplete(allocations,
					dbCmd.and([
						{ customer_id: normalizedCustomerId },
						{ source_type: dbCmd.in(['sale_auto_prepay', 'flow_auto_prepay', 'offset_manual_allocate']) },
						{ sale_id: dbCmd.in(saleIdChunk) }
					])
				, { command: dbCmd, source: 'listSaleAutoAllocationsBySaleIds', sort: ['created_at'] })
		allRows.push(...list)
	}

	return allRows.filter((row) => !row.status || row.status === 'posted')
}

async function getSaleOffsetSummaryMap(customerId, saleIds = []) {
	const rows = await listSaleAutoAllocationsBySaleIds(customerId, saleIds, 5000)
	return buildSaleOffsetSummaryMap(rows)
}

async function listOffsetCreditReceiptsBySourceSaleIds(customerId, saleIds = [], limitPerChunk = 5000) {
	const normalizedCustomerId = normalizeId(customerId)
	if (!normalizedCustomerId) return []
	const uniqueSaleIds = Array.from(
		new Set(
			(Array.isArray(saleIds) ? saleIds : [])
				.map((item) => normalizeId(item))
				.filter(Boolean)
		)
	)
	if (!uniqueSaleIds.length) return []
	const cached = statementReads.rows(normalizedCustomerId, 'receipts', row => row.status === 'posted' && ['sale_offset_credit', 'sale_offset_credit_repair'].includes(row.source_type) && uniqueSaleIds.includes(row.source_id))
	if (cached) return cached
	void limitPerChunk // Computational reads must be complete, never sliced to a display limit.
	const allRows = []
	for (const saleIdChunk of chunkStrings(uniqueSaleIds, 80)) {
		const list = await readComplete(receipts,
					dbCmd.and([
						{ customer_id: normalizedCustomerId },
						{ status: 'posted' },
						{ source_type: dbCmd.in(['sale_offset_credit', 'sale_offset_credit_repair']) },
						{ source_id: dbCmd.in(saleIdChunk) }
					])
				, { command: dbCmd, source: 'listOffsetCreditReceiptsBySourceSaleIds', sort: ['created_at'] })
		allRows.push(...list)
	}

	return allRows
}

async function listAllocationsByReceiptIds(customerId, receiptIds = [], limitPerChunk = 5000) {
	const normalizedCustomerId = normalizeId(customerId)
	const uniqueReceiptIds = Array.from(
		new Set(
			(Array.isArray(receiptIds) ? receiptIds : [])
				.map((item) => normalizeId(item))
				.filter(Boolean)
		)
	)
	if (!uniqueReceiptIds.length) return []
	const cached = statementReads.rows(normalizedCustomerId, 'allocations', row => (!row.status || row.status === 'posted') && uniqueReceiptIds.includes(row.receipt_id))
	if (cached) return cached
	void limitPerChunk // Computational reads must be complete, never sliced to a display limit.
	const allRows = []
	for (const receiptIdChunk of chunkStrings(uniqueReceiptIds, 80)) {
		const whereParts = [{ receipt_id: dbCmd.in(receiptIdChunk) }]
		if (normalizedCustomerId) whereParts.unshift({ customer_id: normalizedCustomerId })
		const list = await readComplete(allocations, whereParts.length === 1 ? whereParts[0] : dbCmd.and(whereParts), { command: dbCmd, source: 'listAllocationsByReceiptIds', sort: ['created_at'] })
		allRows.push(...list)
	}

	return allRows.filter((row) => !row.status || row.status === 'posted')
}

function buildTargetBizDateMap({ salesDocs = [], flowDocs = [], openingDebtDocs = [] } = {}) {
	const map = new Map()
	;(Array.isArray(salesDocs) ? salesDocs : []).forEach((doc) => {
		const targetId = normalizeId(doc && doc._id)
		if (!targetId) return
		map.set(`sale:${targetId}`, normalizeDate(doc && doc.date))
	})
	;(Array.isArray(flowDocs) ? flowDocs : []).forEach((doc) => {
		const targetId = normalizeId(doc && doc._id)
		if (!targetId) return
		map.set(`flow_settlement:${targetId}`, normalizeDate(doc && doc.biz_date))
	})
	;(Array.isArray(openingDebtDocs) ? openingDebtDocs : []).forEach((doc) => {
		const targetId = normalizeId(doc && doc._id)
		if (!targetId) return
		const entryType = resolveOpeningDebtEntryType(doc)
		map.set(`${entryType}:${targetId}`, normalizeDate(doc && doc.biz_date))
	})
	return map
}

function buildSaleOffsetTargetSummaryMap(allocationRows = [], receiptSourceSaleMap = new Map(), targetBizDateMap = new Map()) {
	const bucket = new Map()
	for (const row of allocationRows || []) {
		const receiptId = normalizeId(row && row.receipt_id)
		const sourceSaleId = normalizeId(receiptSourceSaleMap.get(receiptId))
		if (!sourceSaleId) continue
		const amount = fix2(toNumber(row && row.allocate_amount, 0))
		if (!(amount > 0)) continue
		const targetType = normalizeReceivableTargetType(row && row.target_type)
		const targetId = normalizeId(row && (row.target_id || row.sale_id || row.flow_settlement_id))
		const targetDate = normalizeDate(targetBizDateMap.get(`${targetType}:${targetId}`))
		if (!bucket.has(sourceSaleId)) {
			bucket.set(sourceSaleId, {
				offset_target_amount: 0,
				target_map: new Map()
			})
		}
		const item = bucket.get(sourceSaleId)
		item.offset_target_amount = fix2(item.offset_target_amount + amount)
		item.target_map.set(targetDate, fix2(toNumber(item.target_map.get(targetDate), 0) + amount))
	}
	const summaryMap = new Map()
	for (const [saleId, item] of bucket.entries()) {
		const offsetTargets = sortOffsetSourceRows(
			Array.from(item.target_map.entries()).map(([date, amount]) => ({
				date,
				amount: fix2(amount)
			}))
		)
		summaryMap.set(saleId, {
			offset_target_amount: fix2(item.offset_target_amount),
			offset_targets: offsetTargets
		})
	}
	return summaryMap
}

async function getSaleOffsetTargetSummaryMap(
	customerId,
	saleIds = [],
	{ salesDocs = [], flowDocs = [], openingDebtDocs = [] } = {}
) {
	const sourceReceipts = await listOffsetCreditReceiptsBySourceSaleIds(customerId, saleIds, 5000)
	if (!sourceReceipts.length) return new Map()
	const receiptSourceSaleMap = new Map()
	const receiptIds = []
	sourceReceipts.forEach((row) => {
		const receiptId = normalizeId(row && row._id)
		const sourceSaleId = normalizeId(row && row.source_id)
		if (!receiptId || !sourceSaleId) return
		receiptIds.push(receiptId)
		receiptSourceSaleMap.set(receiptId, sourceSaleId)
	})
	if (!receiptIds.length) return new Map()
	const allocationRows = await listAllocationsByReceiptIds(customerId, receiptIds, 5000)
	if (!allocationRows.length) return new Map()
	const targetBizDateMap = buildTargetBizDateMap({ salesDocs, flowDocs, openingDebtDocs })
	return buildSaleOffsetTargetSummaryMap(allocationRows, receiptSourceSaleMap, targetBizDateMap)
}

function buildAutoOffsetPaymentNote(summary) {
	const offsetTotal = fix2(toNumber(summary && summary.offset_applied_amount, 0))
	const sourceRows = Array.isArray(summary && summary.offset_sources) ? summary.offset_sources : []
	if (!(offsetTotal > 0) || !sourceRows.length) return ''
	const parts = sourceRows
		.map((row) => {
			const amount = fix2(toNumber(row && row.amount, 0))
			if (!(amount > 0)) return ''
			const date = normalizeDate(row && row.date) || '-'
			return `${date}¥${formatAmount2(amount)}`
		})
		.filter(Boolean)
	if (!parts.length) return ''
	return `${AUTO_OFFSET_NOTE_PREFIX}${parts.join(' + ')} = ¥${formatAmount2(offsetTotal)}`
}

function mergePaymentNoteWithAutoOffset(baseNote, autoOffsetNote) {
	const manualLines = normalizeString(baseNote)
		.split(/\r?\n+/)
		.map((line) => normalizeString(line))
		.filter((line) => line && !line.startsWith(AUTO_OFFSET_NOTE_PREFIX))
	const offsetLine = normalizeString(autoOffsetNote)
	if (offsetLine) manualLines.push(offsetLine)
	return manualLines.join('\n')
}

function normalizeDate(value) {
	const text = normalizeString(value)
	if (!text) return ''
	const ymd = text.match(/^(\d{4})-(\d{2})-(\d{2})$/)
	if (ymd) return ymd[0]
	const parsed = Date.parse(text)
	if (!Number.isFinite(parsed) || parsed <= 0) return ''
	return formatDate(new Date(parsed))
}

function formatDate(date) {
	const y = date.getFullYear()
	const m = String(date.getMonth() + 1).padStart(2, '0')
	const d = String(date.getDate()).padStart(2, '0')
	return `${y}-${m}-${d}`
}

function normalizeBizDate(value, fallbackTs = Date.now()) {
	const date = normalizeDate(value)
	if (date) return date
	return formatDate(new Date(fallbackTs))
}

function parseBizDateToTimestamp(value) {
	const date = normalizeDate(value)
	if (!date) return null
	const parsed = Date.parse(`${date}T00:00:00+08:00`)
	if (!Number.isFinite(parsed) || parsed <= 0) return null
	return parsed
}

function generateRequestId() {
	const now = Date.now().toString(36)
	const rand = Math.random().toString(36).slice(2, 8)
	return `req_${now}_${rand}`
}

function canWrite(user, allowedRoles = WRITE_ROLES) {
	const role = normalizeString(user?.role)
	return (allowedRoles || []).includes(role)
}

async function ensureWritePermission(user, actionName, requestId, allowedRoles = WRITE_ROLES) {
	if (canWrite(user, allowedRoles)) return { ok: true }
	await recordLog(user, 'customer_settlement_forbidden', { action: actionName }, requestId)
	return { ok: false, code: 403, msg: '仅管理员可操作' }
}

function normalizePaymentStatus(value) {
	const text = normalizeString(value)
	if (text === 'paid' || text === '已结清') return 'paid'
	if (text === 'partial' || text === '部分付') return 'partial'
	if (text === 'unpaid' || text === '未付款' || text === '挂账') return 'unpaid'
	return 'unpaid'
}

function normalizePaymentMethod(value, paymentStatus = 'unpaid') {
	const status = normalizePaymentStatus(paymentStatus)
	const text = normalizeString(value).toLowerCase()
	if (text === 'unknown') return 'unknown'
	if (status === 'unpaid') return 'on_account'
	if (text === 'cash' || text === '现金') return 'cash'
	if (text === 'bank' || text === '银行' || text === '转账' || text === '银行转账') return 'bank'
	if (text === 'wechat' || text === '微信') return 'wechat'
	if (text === 'alipay' || text === '支付宝') return 'alipay'
	if (text === 'check' || text === 'cheque' || text === '支票') return 'check'
	if (text === 'on_account' || text === '挂账') return 'cash'
	return 'cash'
}

function normalizeAllocationMode(value, fallback = 'period') {
	const text = normalizeString(value).toLowerCase()
	if (text === 'period') return 'period'
	if (text === 'checked') return 'checked'
	return fallback
}

function normalizeEntryKind(value, fallback = 'prepay') {
	const text = normalizeString(value).toLowerCase()
	if (text === 'offset_credit' || text === 'offset') return 'offset_credit'
	if (text === 'prepay') return 'prepay'
	return fallback
}

function normalizeAllocateKind(value, fallback = 'receipt') {
	const text = normalizeString(value).toLowerCase()
	if (text === 'rounding') return 'rounding'
	if (text === 'receipt' || text === 'cash') return 'receipt'
	return fallback
}

function normalizeCloudFileId(value) {
	const text = normalizeString(value)
	if (!text) return ''
	if (!text.startsWith('cloud://')) return ''
	return text
}

function normalizeProofImages(value, limit = 9) {
	const max = Math.min(Math.max(toNumber(limit, 9), 1), 12)
	const source = Array.isArray(value) ? value : []
	const list = []
	for (const item of source) {
		const fileId = normalizeCloudFileId(item)
		if (!fileId || list.includes(fileId)) continue
		list.push(fileId)
		if (list.length >= max) break
	}
	return list
}

function normalizeCashierReceiptSourceType(value, fallback = CASHIER_RECEIPT_SOURCE_TYPE) {
	const text = normalizeString(value).toLowerCase()
	if (!text) return fallback
	if (CASHIER_RECEIPT_SOURCE_TYPES.includes(text)) return text
	return fallback
}

function isCashierReceiptSourceType(value) {
	const text = normalizeString(value).toLowerCase()
	return CASHIER_RECEIPT_SOURCE_TYPES.includes(text)
}

function moneyEpsilon(scale = 2) {
	return Number(scale) === 3 ? 0.001 : 0.01
}

function receiptAllocationStatusValue(receiptAmount = 0, allocatedAmount = 0, unallocatedAmount = 0, moneyScale = 2) {
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const epsilon = moneyEpsilon(moneyScale)
	const amount = Math.max(0, fixMoney(receiptAmount))
	const allocated = Math.max(0, fixMoney(allocatedAmount))
	const unallocated = Math.max(0, fixMoney(unallocatedAmount))
	if (allocated <= epsilon) return 'unallocated'
	if (amount <= epsilon || unallocated <= epsilon) return 'allocated'
	return 'partial'
}

function receiptAllocationStatusText(status) {
	const normalized = normalizeString(status).toLowerCase()
	if (normalized === 'void') return '已作废'
	if (normalized === 'allocated') return '已分配'
	if (normalized === 'partial') return '部分分配'
	return '未分配'
}

function receivableTargetTypeLabel(targetType) {
	const normalized = normalizeReceivableTargetType(targetType)
	if (normalized === 'flow_settlement') return '流量结算'
	if (normalized === 'opening_debt') return '历史欠款'
	if (normalized === 'balance_adjustment') return '非现金余额调整'
	if (normalized === 'other_fee') return '其他费用'
	return '销售单'
}

function compareTargetDateAsc(a, b) {
	const dateA = normalizeDate(a) || ''
	const dateB = normalizeDate(b) || ''
	if (dateA !== dateB) return dateA < dateB ? -1 : 1
	return 0
}

function buildAllocationTargetSummaryRows(rows = [], moneyScale = 2) {
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const map = new Map()
	for (const row of rows || []) {
		const receiptId = normalizeId(row && row.receipt_id)
		const targetType = normalizeReceivableTargetType(row && row.target_type)
		const targetId = normalizeId(row && (row.target_id || row.sale_id))
		const allocateKind = normalizeAllocateKind(row && row.allocate_kind, 'receipt')
		const targetDate = normalizeDate(row && row.sale_date) || normalizeDate(row && row.biz_date) || ''
		const targetTitleRaw = normalizeString(row && row.target_title)
		const fallbackTitle = `${receivableTargetTypeLabel(targetType)} ${targetDate || '-'} / ${targetId.slice(-6)}`
		const targetTitle = targetTitleRaw || fallbackTitle
		const key = `${receiptId}|${allocateKind}|${targetType}|${targetId}|${targetDate}|${targetTitle}`
		const prev = map.get(key)
		const amount = fixMoney(toNumber(row && row.allocate_amount, 0))
		if (!prev) {
			map.set(key, {
				receipt_id: receiptId,
				target_type: targetType,
				target_type_label: receivableTargetTypeLabel(targetType),
				target_id: targetId,
				target_date: targetDate,
				target_title: targetTitle,
				allocate_kind: allocateKind,
				allocate_kind_label: allocateKind === 'rounding' ? '抹零分配' : '收款分配',
				amount
			})
			continue
		}
		prev.amount = fixMoney(prev.amount + amount)
	}
	return Array.from(map.values()).sort((a, b) => {
		const byDate = compareTargetDateAsc(a.target_date, b.target_date)
		if (byDate !== 0) return byDate
		if (a.target_type !== b.target_type) return a.target_type < b.target_type ? -1 : 1
		if (a.target_id !== b.target_id) return a.target_id < b.target_id ? -1 : 1
		if (a.allocate_kind !== b.allocate_kind) return a.allocate_kind < b.allocate_kind ? -1 : 1
		return 0
	})
}

function resolveSaleOffsetEnabled(doc, fallback = true) {
	if (!doc || typeof doc !== 'object') return Boolean(fallback)
	const raw = doc.offset_enabled
	if (raw == null || raw === '') return Boolean(fallback)
	if (typeof raw === 'boolean') return raw
	if (typeof raw === 'number') return raw !== 0
	const text = normalizeString(raw).toLowerCase()
	if (!text) return Boolean(fallback)
	if (['1', 'true', 'yes', 'y', 'on'].includes(text)) return true
	if (['0', 'false', 'no', 'n', 'off'].includes(text)) return false
	return Boolean(fallback)
}

function isOffsetCreditReceiptRow(row) {
	return isOffsetCreditReceipt(row)
}

function isManualPrepayReceiptRow(row) {
	const sourceType = normalizeString(row && row.source_type)
	return sourceType === 'customer_prepay_manual' || isNonCashPrepayReceipt(row)
}

function normalizeAllocationTargets(raw = []) {
	const source = Array.isArray(raw) ? raw : []
	const unique = new Map()
	for (const item of source) {
		const targetType = normalizeReceivableTargetType(item && (item.target_type || item.targetType))
		const targetId = normalizeId(item && (item.target_id || item.targetId || item.sale_id || item.saleId || item._id))
		if (!targetId) continue
		const key = `${targetType}:${targetId}`
		if (unique.has(key)) continue
		unique.set(key, {
			target_type: targetType,
			target_id: targetId
		})
	}
	return Array.from(unique.values())
}

function normalizePrepayApplyStrategy(value, fallback = 'hold_only') {
	const text = normalizeString(value).toLowerCase()
	if (text === 'hold_only' || text === 'hold' || text === '仅入预付') return 'hold_only'
	if (text === 'allocate_period' || text === 'period' || text === '立即冲欠') return 'allocate_period'
	return fallback
}

function resolveAllocationConfig(data = {}, fallbackDate = '') {
	const mode = normalizeAllocationMode(data.allocation_mode || data.allocationMode, 'period')
	const startDate = normalizeDate(data.allocation_start_date || data.allocationStartDate)
	const endDate = normalizeDate(data.allocation_end_date || data.allocationEndDate)
	const targets = normalizeAllocationTargets(data.allocation_targets || data.allocationTargets)
	const hasPeriodInput = Boolean(startDate || endDate)
	const hasTargetsInput = targets.length > 0
	if (mode === 'period') {
		if (hasTargetsInput) return { ok: false, code: 400, msg: '时间段分配与勾选分配不能同时使用' }
		if (!startDate || !endDate) return { ok: false, code: 400, msg: '请填写分配开始日期和结束日期' }
		if (startDate > endDate) return { ok: false, code: 400, msg: '分配开始日期不能晚于结束日期' }
		return {
			ok: true,
			allocation_mode: mode,
			allocation_start_date: startDate,
			allocation_end_date: endDate,
			allocation_targets: []
		}
	}
	if (mode === 'checked') {
		if (hasPeriodInput) return { ok: false, code: 400, msg: '勾选分配模式下不能填写日期区间' }
		if (!hasTargetsInput) return { ok: false, code: 400, msg: '请先勾选至少一条待分配单据' }
		const fallbackYmd = normalizeDate(fallbackDate)
		return {
			ok: true,
			allocation_mode: mode,
			allocation_start_date: fallbackYmd,
			allocation_end_date: fallbackYmd,
			allocation_targets: targets
		}
	}
	return {
		ok: true,
		allocation_mode: mode,
		allocation_start_date: startDate || normalizeDate(fallbackDate),
		allocation_end_date: endDate || normalizeDate(fallbackDate),
		allocation_targets: targets
	}
}

function resolveEffectiveShouldReceive(shouldReceive, roundingAmount) {
	const should = fix2(toNumber(shouldReceive, 0))
	const rounding = Math.max(toNumber(roundingAmount, 0), 0)
	if (should > 0) return fix2(should - rounding)
	if (should < 0) return fix2(should + rounding)
	return 0
}

function normalizeSettlementMode(value, fallback = 'sale') {
	const text = normalizeString(value)
	if (text === 'customer_flow' || text === 'sale') return text
	return fallback
}

function normalizeReceivableTargetType(value) {
	const text = normalizeString(value)
	if (text === 'flow_settlement' || text === 'sale' || text === 'opening_debt' || text === 'other_fee' || text === 'balance_adjustment') return text
	return 'sale'
}

function isOtherFeeSourceType(value) {
	const text = normalizeString(value).toLowerCase()
	if (!text) return false
	return text.includes('other_fee')
}

function resolveOpeningDebtEntryType(doc) {
	if (normalizeString(doc && doc.source_type) === 'balance_adjustment') return 'balance_adjustment'
	return isOtherFeeSourceType(doc && doc.source_type) ? 'other_fee' : 'opening_debt'
}

function openingDebtEntryLabelByType(entryType) {
	if (entryType === 'balance_adjustment') return '非现金余额调整'
	return normalizeReceivableTargetType(entryType) === 'other_fee' ? '其他费用' : '历史欠款'
}

function receivableTargetTypeText(value) {
	const type = normalizeReceivableTargetType(value)
	if (type === 'flow_settlement') return '流量结算'
	if (type === 'opening_debt') return '历史欠款'
	if (type === 'balance_adjustment') return '非现金余额调整'
	if (type === 'other_fee') return '其他费用'
	return '销售单'
}

function buildOpeningDebtTargetTitle({ entryType = 'opening_debt', bizDate = '', targetId = '' } = {}) {
	const label = openingDebtEntryLabelByType(entryType)
	const id = normalizeId(targetId)
	return `${label} ${normalizeString(bizDate)} / ${id.slice(-6)}`
}

function computeFlow(base, priceUnit) {
	let flowIndexPrev = normalizeFlowValue3(base.flow_index_prev)
	let flowIndexCurr = normalizeFlowValue3(base.flow_index_curr)
	let flowVolumeM3 = normalizeFlowValue3(base.flow_volume_m3)
	const flowTheoryRatio = toNumber(base.flow_theory_ratio, null)

	if (flowVolumeM3 == null && flowIndexPrev != null && flowIndexCurr != null) {
		flowVolumeM3 = calcFlowVolume3(flowIndexCurr, flowIndexPrev)
		if (flowVolumeM3 == null) flowVolumeM3 = 0
	}

	if (priceUnit !== 'm3') {
		flowIndexPrev = null
		flowIndexCurr = null
		flowVolumeM3 = null
	}

	return {
		flow_index_prev: flowIndexPrev,
		flow_index_curr: flowIndexCurr,
		flow_volume_m3: flowVolumeM3,
		flow_theory_ratio: flowTheoryRatio
	}
}

const computeAmounts = saleAccounting.computeAmounts

function normalizeBottleNo(value) {
	const text = normalizeString(value)
	if (!text) return ''
	return text.toUpperCase().replace(/\s+/g, '')
}

function collectBottleNosFromRows(rows = []) {
	const set = new Set()
	const source = Array.isArray(rows) ? rows : []
	for (const row of source) {
		const bottleNo = normalizeBottleNo(
			row && (row.bottle_no || row.bottleNo || row.no || row.id)
		)
		if (!bottleNo) continue
		set.add(bottleNo)
	}
	return Array.from(set)
}

function countBottleNosFromRows(rows = []) {
	return collectBottleNosFromRows(rows).length
}

function buildSaleDepositBalanceSnapshotMap(salesDocs = [], previewLimit = 20) {
	const docs = Array.isArray(salesDocs) ? salesDocs : []
	const depositSet = new Set()
	const snapshotMap = new Map()
	const limit = Math.max(toNumber(previewLimit, 20), 1)
	for (const doc of docs) {
		const saleId = normalizeId(doc && doc._id)
		const outNos = collectBottleNosFromRows(doc && doc.out_items)
		const backNos = collectBottleNosFromRows(doc && doc.back_items)
		const depositNos = collectBottleNosFromRows(doc && doc.deposit_rows)
		const hasOutOrBack = outNos.length > 0 || backNos.length > 0

		outNos.forEach((bottleNo) => {
			depositSet.add(bottleNo)
		})
		// 仅纯存瓶补录（无出/回）时采纳存瓶行，避免历史残留污染“截止本单”存瓶快照。
		if (!hasOutOrBack) {
			depositNos.forEach((bottleNo) => {
				depositSet.add(bottleNo)
			})
		}
		backNos.forEach((bottleNo) => {
			depositSet.delete(bottleNo)
		})

		if (saleId) {
			const allBottles = Array.from(depositSet).sort()
			snapshotMap.set(saleId, {
				count: allBottles.length,
				bottles_preview: allBottles.slice(0, limit),
				bottles_truncated: allBottles.length > limit
			})
		}
	}
	return snapshotMap
}

function resolveSaleDeliveryCustomerId(doc = {}) {
	return normalizeId((doc && doc.delivery_customer_id) || (doc && doc.customer_id))
}

function resolveSaleDeliveryCustomerName(doc = {}) {
	return normalizeString((doc && doc.delivery_customer_name) || (doc && doc.customer_name))
}

function buildSaleDepositBalanceSnapshotMapByDelivery(salesDocs = [], previewLimit = 20) {
	const docs = Array.isArray(salesDocs) ? salesDocs : []
	const groupMap = new Map()
	docs.forEach((doc) => {
		const deliveryCustomerId = resolveSaleDeliveryCustomerId(doc) || '__unknown__'
		if (!groupMap.has(deliveryCustomerId)) groupMap.set(deliveryCustomerId, [])
		groupMap.get(deliveryCustomerId).push(pickupStock.stockRow(doc, deliveryCustomerId))
		for (const owner of pickupStock.ownerIds(doc)) {
			if (!groupMap.has(owner)) groupMap.set(owner, [])
			// Apply A's physical return in chronological order without emitting another settlement line.
			groupMap.get(owner).push({ ...pickupStock.stockRow(doc, owner), _id: '' })
		}
	})
	const merged = new Map()
	groupMap.forEach((groupDocs) => {
		const snapshotMap = buildSaleDepositBalanceSnapshotMap(groupDocs, previewLimit)
		snapshotMap.forEach((value, key) => merged.set(key, value))
	})
	return merged
}

function resolveTruckBillableNetValue(doc, priceUnit = 'kg') {
	const current = doc && typeof doc === 'object' ? doc : {}
	if (normalizeString(priceUnit) === 'kg') {
		const explicit = toNumber(current.truck_sale_net, null)
		if (explicit != null && explicit > 0) return fix2(explicit)
	}
	return resolveTruckSaleNetValue(current.truck_gross_diff ?? current.truck_sale_net, current.truck_out_gross, current.truck_back_gross)
}

function resolveTruckSaleNetValue(rawTruckSaleNet, rawTruckOutGross, rawTruckBackGross) {
	const outGross = toNumber(rawTruckOutGross, null)
	const backGross = toNumber(rawTruckBackGross, null)
	if (outGross != null && backGross != null) {
		const diff = outGross - backGross
		return diff > 0 ? fix2(diff) : 0
	}
	const explicit = toNumber(rawTruckSaleNet, null)
	return explicit != null && explicit > 0 ? fix2(explicit) : 0
}

function computeSaleActualWeight(doc) {
	const current = doc && typeof doc === 'object' ? doc : {}
	const bizMode = normalizeString(current.biz_mode) || 'bottle'
	if (bizMode === 'truck') {
		return resolveTruckSaleNetValue(current.truck_gross_diff ?? current.truck_sale_net, current.truck_out_gross, current.truck_back_gross)
	}
	if (bizMode === 'agent_sale') {
		const total = (Array.isArray(current.agent_sale_items) ? current.agent_sale_items : []).reduce(
			(sum, row) => sum + toNumber(row && row.fill_weight, 0),
			0
		)
		return fix2(total)
	}
	const amounts = computeAmounts({
		settlementMode: 'sale',
		bizMode,
		priceUnit: normalizeString(current.price_unit) || 'kg',
		unitPrice: toNumber(current.unit_price, 0),
		outItems: Array.isArray(current.out_items) ? current.out_items : [],
		backItems: Array.isArray(current.back_items) ? current.back_items : [],
		agentRows: Array.isArray(current.agent_sale_items) ? current.agent_sale_items : [],
		truckSaleNet: resolveTruckSaleNetValue(current.truck_gross_diff ?? current.truck_sale_net, current.truck_out_gross, current.truck_back_gross),
		flow: computeFlow(current, normalizeString(current.price_unit) || 'kg'),
		roundingAmount: toNumber(current.rounding_amount, 0)
	})
	return fix2(toNumber(amounts.total_net_weight, 0))
}

async function getCustomerById(customerId) {
	const id = normalizeId(customerId)
	if (!id) return null
	const cached = statementReads.current(id)
	if (cached) return cached.customer
	const res = await customers.doc(id).get()
	const doc = (res.data && res.data[0]) || null
	if (docIsHiddenCustomer(doc)) return null
	return doc
}

async function resolveAccountingSettlementCustomer(customerId) {
	const inputCustomer = await getCustomerById(customerId)
	if (!inputCustomer) return { ok: false, code: 404, msg: '客户不存在' }
	let current = inputCustomer
	const visited = new Set()
	for (let guard = 0; guard < 10; guard += 1) {
		const currentId = normalizeId(current && current._id)
		const settlementId = normalizeId(current && current.settlement_customer_id)
		if (!currentId) return { ok: false, code: 404, msg: '客户不存在' }
		if (!settlementId || settlementId === currentId) {
			return {
				ok: true,
				customer: current,
				inputCustomer,
				matchedDeliveryCustomer: currentId === normalizeId(inputCustomer && inputCustomer._id) ? null : inputCustomer
			}
		}
		if (visited.has(currentId) || visited.has(settlementId)) {
			return { ok: false, code: 400, msg: '客户结算关系存在循环，请先修正客户档案' }
		}
		visited.add(currentId)
		const parent = await getCustomerById(settlementId)
		if (!parent) return { ok: false, code: 404, msg: '结算客户不存在' }
		current = parent
	}
	return { ok: false, code: 400, msg: '客户结算关系层级过深，请先修正客户档案' }
}

async function listCustomerSales(customerId, { dateFrom = '', dateTo = '' } = {}) {
	const id = normalizeId(customerId)
	if (!id) return []
	const cached = statementReads.rows(id, 'sales', row => (!dateFrom || row.date >= dateFrom) && (!dateTo || row.date <= dateTo), ['date', 'created_at'])
	if (cached) { saleAccounting.assertSalesClassified(cached); return cached }
	const whereParts = [{ customer_id: id }]
	const hiddenWhere = buildNotHiddenCustomerFieldsWhere(dbCmd, await fetchHiddenCustomerIds(customers), ['customer_id', 'delivery_customer_id'])
	if (hiddenWhere) whereParts.push(hiddenWhere)
	if (dateFrom) whereParts.push({ date: dbCmd.gte(dateFrom) })
	if (dateTo) whereParts.push({ date: dbCmd.lte(dateTo) })
	const where = whereParts.length === 1 ? whereParts[0] : dbCmd.and(whereParts)
	const rows = await readComplete(sales, where, { command: dbCmd, source: 'sales', sort: ['date', 'created_at'] })
	saleAccounting.assertSalesClassified(rows)
	return rows
}

async function listCustomerFlowSettlements(customerId, { dateFrom = '', dateTo = '', limit = 5000 } = {}) {
	const id = normalizeId(customerId)
	if (!id) return []
	const cached = statementReads.rows(id, 'flows', row => row.status === 'posted' && (!dateFrom || row.biz_date >= dateFrom) && (!dateTo || row.biz_date <= dateTo), ['biz_date', 'created_at'])
	if (cached) { return cached }
	const whereParts = [{ customer_id: id }, { status: 'posted' }]
	if (dateFrom) whereParts.push({ biz_date: dbCmd.gte(dateFrom) })
	if (dateTo) whereParts.push({ biz_date: dbCmd.lte(dateTo) })
	const where = whereParts.length === 1 ? whereParts[0] : dbCmd.and(whereParts)
	const rows = await readComplete(flowSettlements, where, { command: dbCmd, source: 'flowSettlements', sort: ['biz_date', 'created_at'] })
	return rows
}

async function listCustomerReceipts(customerId, { dateFrom = '', dateTo = '', dateBefore = '', limit = 5000 } = {}) {
	const id = normalizeId(customerId)
	if (!id) return []
	const cached = statementReads.rows(id, 'receipts', row => row.status === 'posted' && (!dateFrom || row.biz_date >= dateFrom) && (!dateTo || row.biz_date <= dateTo) && (!dateBefore || row.biz_date < dateBefore), ['biz_date', 'created_at'])
	if (cached) { return cached }
	const whereParts = [{ customer_id: id }, { status: 'posted' }]
	if (dateFrom) whereParts.push({ biz_date: dbCmd.gte(dateFrom) })
	if (dateTo) whereParts.push({ biz_date: dbCmd.lte(dateTo) })
	if (dateBefore) whereParts.push({ biz_date: dbCmd.lt(dateBefore) })
	const where = whereParts.length === 1 ? whereParts[0] : dbCmd.and(whereParts)
	const rows = await readComplete(receipts, where, { command: dbCmd, source: 'receipts', sort: ['biz_date', 'created_at'] })
	return rows
}

async function listCustomerOpeningDebts(customerId, { dateFrom = '', dateTo = '', dateBefore = '', limit = 5000 } = {}) {
	const id = normalizeId(customerId)
	if (!id) return []
	const cached = statementReads.rows(id, 'debts', row => row.status === 'posted' && (!dateFrom || row.biz_date >= dateFrom) && (!dateTo || row.biz_date <= dateTo) && (!dateBefore || row.biz_date < dateBefore), ['biz_date', 'created_at'])
	if (cached) { return cached }
	const whereParts = [{ customer_id: id }, { status: 'posted' }]
	if (dateFrom) whereParts.push({ biz_date: dbCmd.gte(dateFrom) })
	if (dateTo) whereParts.push({ biz_date: dbCmd.lte(dateTo) })
	if (dateBefore) whereParts.push({ biz_date: dbCmd.lt(dateBefore) })
	const where = whereParts.length === 1 ? whereParts[0] : dbCmd.and(whereParts)
	const rows = await readComplete(openingDebts, where, { command: dbCmd, source: 'openingDebts', sort: ['biz_date', 'created_at'] })
	return rows
}

function isDateInExclusiveInclusiveRange(date, startExclusive = '', endInclusive = '') {
	const current = normalizeDate(date)
	if (!current) return false
	if (startExclusive && current <= startExclusive) return false
	if (endInclusive && current > endInclusive) return false
	return true
}

function isDateInInclusiveRange(date, startInclusive = '', endInclusive = '') {
	const current = normalizeDate(date)
	if (!current) return false
	if (startInclusive && current < startInclusive) return false
	if (endInclusive && current > endInclusive) return false
	return true
}

function addDays(dateText, days = 0) {
	const current = normalizeDate(dateText)
	if (!current) return ''
	const base = new Date(`${current}T00:00:00`)
	base.setDate(base.getDate() + Number(days || 0))
	return formatDate(base)
}

function buildDateSeries(dateFrom, dateTo) {
	const start = normalizeDate(dateFrom)
	const end = normalizeDate(dateTo)
	if (!start || !end || start > end) return []
	const rows = []
	let cursor = start
	let guard = 0
	while (cursor && cursor <= end && guard < 4000) {
		rows.push(cursor)
		cursor = addDays(cursor, 1)
		guard += 1
	}
	return rows
}

function buildFlowSettlementWindow(previousDoc) {
	const previousBizDate = normalizeDate(previousDoc && previousDoc.biz_date)
	const actualStartDate = previousBizDate ? addDays(previousBizDate, 1) : FLOW_WEIGHT_GO_LIVE_DATE
	const meterPeriodLabel = previousBizDate ? `${previousBizDate} 之后的表数` : '历史上次表数（可录系统启用前读数）'
	const periodNote = previousBizDate
		? ''
		: `首笔流量结算：上次表数可录历史读数；阶段实际重量仅统计 ${FLOW_WEIGHT_GO_LIVE_DATE} 起系统内销售。若该表数起点早于 ${FLOW_WEIGHT_GO_LIVE_DATE}，本次亏损会混入系统启用前用气，仅供参考。`
	return {
		previousBizDate,
		actualStartDate,
		meterPeriodLabel,
		periodNote
	}
}

async function getLatestPreviousFlowSettlement(customerId, bizDate, { excludeId = '' } = {}) {
	const excluded = normalizeId(excludeId)
	const rows = await listCustomerFlowSettlements(customerId, { dateTo: bizDate, limit: 5000 })
	const filtered = rows
		.filter((row) => {
			const rowId = normalizeId(row && row._id)
			if (excluded && rowId === excluded) return false
			return normalizeDate(row && row.biz_date) <= normalizeDate(bizDate)
		})
		.sort((a, b) => {
			const aDate = normalizeDate(a && a.biz_date)
			const bDate = normalizeDate(b && b.biz_date)
			if (aDate !== bDate) return aDate < bDate ? 1 : -1
			return toNumber(a && a.created_at, 0) < toNumber(b && b.created_at, 0) ? 1 : -1
		})
	return filtered[0] || null
}

function buildFlowSettlementPreviewPayload({ customer, bizDate, previousDoc, salesDocs, flowIndexPrev, flowIndexCurr, flowTheoryRatio }) {
	const prev = normalizeFlowValue3(flowIndexPrev)
	const curr = normalizeFlowValue3(flowIndexCurr)
	const flowVolumeM3 = prev != null && curr != null ? (calcFlowVolume3(curr, prev) ?? 0) : 0
	const ratio = flowTheoryRatio == null ? null : toNumber(flowTheoryRatio, null)
	const actualWeightKg = fix2((salesDocs || []).reduce((sum, row) => sum + computeSaleActualWeight(row), 0))
	const theoryWeightKg = ratio == null ? null : fix2(flowVolumeM3 * ratio)
	const lossWeightKg = theoryWeightKg == null ? null : fix2(actualWeightKg - theoryWeightKg)
	const unitPrice = fix2(toNumber(customer && customer.default_unit_price, 0))
	const shouldReceive = fix3(flowVolumeM3 * unitPrice)
	const window = buildFlowSettlementWindow(previousDoc)
	return {
		customer_id: normalizeId(customer && customer._id),
		customer_name: normalizeString(customer && customer.name),
		biz_date: normalizeBizDate(bizDate),
		period_start_date: window.actualStartDate,
		period_end_date: normalizeBizDate(bizDate),
		previous_flow_settlement_id: normalizeId(previousDoc && previousDoc._id) || null,
		meter_period_label: window.meterPeriodLabel,
		period_note: window.periodNote,
		flow_index_prev: prev,
		flow_index_curr: curr,
		flow_volume_m3: flowVolumeM3,
		flow_theory_ratio: ratio,
		theory_weight_kg: theoryWeightKg,
		actual_weight_kg: actualWeightKg,
		loss_weight_kg: lossWeightKg,
		unit_price: unitPrice,
		should_receive: shouldReceive,
		amount_received: 0,
		payment_status: resolvePaymentStatusByAmount(shouldReceive, 0),
		sale_ids: (salesDocs || []).map((row) => normalizeId(row && row._id)).filter(Boolean)
	}
}

async function buildCustomerFlowSettlementPreview(customerId, data = {}) {
	const customer = await getCustomerById(customerId)
	if (!customer) return { ok: false, code: 404, msg: '客户不存在' }
	if (normalizeString(customer.default_price_unit) !== 'm3') {
		return { ok: false, code: 400, msg: '仅 m3 客户可使用流量结算' }
	}
	const bizDate = normalizeBizDate(data.biz_date || data.bizDate, Date.now())
	const flowIndexPrevRaw = data.flow_index_prev ?? data.flowIndexPrev
	const flowIndexCurrRaw = data.flow_index_curr ?? data.flowIndexCurr
	const flowIndexPrev = normalizeFlowValue3(flowIndexPrevRaw)
	const flowIndexCurr = normalizeFlowValue3(flowIndexCurrRaw)
	if (flowIndexPrev == null || flowIndexCurr == null) {
		return { ok: false, code: 400, msg: '上次表数和本次表数必填' }
	}
	const flowTheoryRatioRaw = normalizeString(data.flow_theory_ratio ?? data.flowTheoryRatio)
	const flowTheoryRatio = flowTheoryRatioRaw ? toNumber(flowTheoryRatioRaw, null) : null
	const previousDoc = await getLatestPreviousFlowSettlement(customer._id, bizDate, {
		excludeId: data.exclude_flow_settlement_id || data.excludeFlowSettlementId || ''
	})
	const window = buildFlowSettlementWindow(previousDoc)
	const allSales = await listCustomerSales(customer._id, {
		dateFrom: window.actualStartDate,
		dateTo: bizDate
	})
	const stageSales = allSales.filter((row) => isDateInInclusiveRange(row && row.date, window.actualStartDate, bizDate))
	const preview = buildFlowSettlementPreviewPayload({
		customer,
		bizDate,
		previousDoc,
		salesDocs: stageSales,
		flowIndexPrev: flowIndexPrevRaw,
		flowIndexCurr: flowIndexCurrRaw,
		flowTheoryRatio
	})
	return {
		ok: true,
		data: {
			...preview,
			period_sale_count: stageSales.length
		}
	}
}

async function previewFlowSettlementV1(user, data) {
	void user
	const customerId = normalizeId(data.customer_id || data.customerId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	const preview = await buildCustomerFlowSettlementPreview(customerId, data)
	if (!preview.ok) return { code: preview.code || 400, msg: preview.msg || '预览失败' }
	return { code: 0, msg: 'ok', data: preview.data }
}

async function createFlowSettlementV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'createFlowSettlementV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }
	const customerId = normalizeId(data.customer_id || data.customerId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	const preview = await buildCustomerFlowSettlementPreview(customerId, data)
	if (!preview.ok) return { code: preview.code || 400, msg: preview.msg || '创建失败' }
	const now = Date.now()
	const payload = preview.data || {}
	const doc = {
		customer_id: payload.customer_id,
		customer_name: payload.customer_name,
		biz_date: payload.biz_date,
		period_start_date: payload.period_start_date,
		period_end_date: payload.period_end_date,
		previous_flow_settlement_id: payload.previous_flow_settlement_id,
		flow_index_prev: payload.flow_index_prev,
		flow_index_curr: payload.flow_index_curr,
		flow_volume_m3: payload.flow_volume_m3,
		flow_theory_ratio: payload.flow_theory_ratio,
		theory_weight_kg: payload.theory_weight_kg,
		actual_weight_kg: payload.actual_weight_kg,
		loss_weight_kg: payload.loss_weight_kg,
		unit_price: payload.unit_price,
		should_receive: payload.should_receive,
		amount_received: payload.amount_received,
		receipt_rounding_amount: 0,
		payment_status: payload.payment_status,
		sale_ids: Array.isArray(payload.sale_ids) ? payload.sale_ids : [],
		status: 'posted',
		note: normalizeString(data.note),
		request_id: requestId,
		created_at: now,
		created_by: normalizeId(user && user._id) || null,
		created_by_name: normalizeString(user && user.username),
		updated_at: now
	}
	const res = await flowSettlements.add(doc)
	const autoApplyRes = await autoApplyPrepayToFlowSettlementV1(
		user,
		{ flow_settlement_id: res.id },
		requestId
	)
	const autoAppliedAmount = fix3(toNumber(autoApplyRes?.data?.applied_amount, 0))
	const balances =
		autoApplyRes && autoApplyRes.code === 0 && autoApplyRes.data && autoApplyRes.data.balances
			? autoApplyRes.data.balances
			: await rebuildCustomerBalances(customerId)
	await recordLog(
		user,
		'customer_flow_settlement_create_v1',
		{
			customer_id: customerId,
			flow_settlement_id: res.id,
			flow_volume_m3: doc.flow_volume_m3,
			actual_weight_kg: doc.actual_weight_kg,
			loss_weight_kg: doc.loss_weight_kg,
			auto_applied_amount: autoAppliedAmount
		},
		requestId
	)
	const nextAmountReceived =
		autoApplyRes && autoApplyRes.code === 0 ? fix3(toNumber(autoApplyRes?.data?.amount_received, doc.amount_received)) : doc.amount_received
	const nextPaymentStatus =
		autoApplyRes && autoApplyRes.code === 0
			? normalizePaymentStatus(autoApplyRes?.data?.payment_status || doc.payment_status)
			: doc.payment_status
	const messageSuffix =
		autoApplyRes && autoApplyRes.code === 0
			? autoAppliedAmount > 0
				? `（已自动冲抵 ¥${formatAmountByScale(autoAppliedAmount, 3)}）`
				: ''
			: '（预付款冲抵未同步）'
	return {
		code: 0,
		msg: `流量结算单已创建${messageSuffix}`,
		data: {
			...doc,
			_id: res.id,
			balances,
			amount_received: nextAmountReceived,
			payment_status: nextPaymentStatus,
			outstanding: fix3(Math.max(toNumber(doc.should_receive, 0) - nextAmountReceived, 0))
		}
	}
}

async function updateFlowSettlementV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'updateFlowSettlementV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }
	const flowSettlementId = normalizeId(data.flow_settlement_id || data.flowSettlementId || data._id)
	if (!flowSettlementId) return { code: 400, msg: 'flow_settlement_id 必填' }

	const flowRes = await flowSettlements.doc(flowSettlementId).get()
	const flowDoc = (flowRes.data && flowRes.data[0]) || null
	if (!flowDoc) return { code: 404, msg: '流量结算单不存在' }
	if (normalizeString(flowDoc.status) !== 'posted') return { code: 400, msg: '仅支持编辑已入账结算单' }

	const flowCustomerId = normalizeId(flowDoc.customer_id)
	const customerId = normalizeId(data.customer_id || data.customerId || flowCustomerId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (customerId !== flowCustomerId) return { code: 400, msg: '流量结算单不属于该客户' }

	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }

	const preview = await buildCustomerFlowSettlementPreview(customerId, {
		biz_date: data.biz_date ?? data.bizDate ?? flowDoc.biz_date,
		flow_index_prev: data.flow_index_prev ?? data.flowIndexPrev ?? flowDoc.flow_index_prev,
		flow_index_curr: data.flow_index_curr ?? data.flowIndexCurr ?? flowDoc.flow_index_curr,
		flow_theory_ratio: data.flow_theory_ratio ?? data.flowTheoryRatio ?? flowDoc.flow_theory_ratio,
		note: data.note ?? flowDoc.note,
		exclude_flow_settlement_id: flowSettlementId
	})
	if (!preview.ok) return { code: preview.code || 400, msg: preview.msg || '更新失败' }

	const payload = preview.data || {}
	const amountReceived = fix3(toNumber(flowDoc.amount_received, 0))
	const receiptRoundingAmount = fix3(toNumber(flowDoc.receipt_rounding_amount, 0))
	const shouldReceive = fix3(toNumber(payload.should_receive, 0))
	const note = data.note === undefined ? normalizeString(flowDoc.note) : normalizeString(data.note)
	const nextStatus = resolvePaymentStatusByAmount(shouldReceive, fix3(amountReceived + receiptRoundingAmount), 3)
	const now = Date.now()
	await flowSettlements.doc(flowSettlementId).update({
		biz_date: payload.biz_date,
		period_start_date: payload.period_start_date,
		period_end_date: payload.period_end_date,
		previous_flow_settlement_id: payload.previous_flow_settlement_id,
		flow_index_prev: payload.flow_index_prev,
		flow_index_curr: payload.flow_index_curr,
		flow_volume_m3: payload.flow_volume_m3,
		flow_theory_ratio: payload.flow_theory_ratio,
		theory_weight_kg: payload.theory_weight_kg,
		actual_weight_kg: payload.actual_weight_kg,
		loss_weight_kg: payload.loss_weight_kg,
		unit_price: payload.unit_price,
		should_receive: shouldReceive,
		amount_received: amountReceived,
		receipt_rounding_amount: receiptRoundingAmount,
		payment_status: nextStatus,
		sale_ids: Array.isArray(payload.sale_ids) ? payload.sale_ids : [],
		note,
		request_id: requestId,
		updated_at: now,
		updated_by: normalizeId(user && user._id) || null,
		updated_by_name: normalizeString(user && user.username)
	})

	const autoApplyRes = await autoApplyPrepayToFlowSettlementV1(
		user,
		{ flow_settlement_id: flowSettlementId },
		requestId
	)
	const autoAppliedAmount = fix3(toNumber(autoApplyRes?.data?.applied_amount, 0))
	const balances =
		autoApplyRes && autoApplyRes.code === 0 && autoApplyRes.data && autoApplyRes.data.balances
			? autoApplyRes.data.balances
			: await rebuildCustomerBalances(customerId)
	const nextAmountReceived =
		autoApplyRes && autoApplyRes.code === 0 ? fix3(toNumber(autoApplyRes?.data?.amount_received, amountReceived)) : amountReceived
	const nextPaymentStatus =
		autoApplyRes && autoApplyRes.code === 0
			? normalizePaymentStatus(autoApplyRes?.data?.payment_status || nextStatus)
			: nextStatus
	await recordLog(
		user,
		'customer_flow_settlement_update_v1',
		{
			customer_id: customerId,
			flow_settlement_id: flowSettlementId,
			flow_volume_m3: payload.flow_volume_m3,
			should_receive: shouldReceive,
			amount_received: nextAmountReceived,
			auto_applied_amount: autoAppliedAmount
		},
		requestId
	)
	const messageSuffix =
		autoApplyRes && autoApplyRes.code === 0
			? autoAppliedAmount > 0
				? `（已自动冲抵 ¥${formatAmountByScale(autoAppliedAmount, 3)}）`
				: ''
			: '（预付款冲抵未同步）'

	return {
		code: 0,
		msg: `流量结算单已更新${messageSuffix}`,
		data: {
			_id: flowSettlementId,
			customer_id: customerId,
			should_receive: shouldReceive,
			amount_received: nextAmountReceived,
			payment_status: nextPaymentStatus,
			balances
		}
	}
}

async function removeFlowSettlementV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'removeFlowSettlementV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }
	const flowSettlementId = normalizeId(data.flow_settlement_id || data.flowSettlementId || data._id)
	if (!flowSettlementId) return { code: 400, msg: 'flow_settlement_id 必填' }

	const flowRes = await flowSettlements.doc(flowSettlementId).get()
	const flowDoc = (flowRes.data && flowRes.data[0]) || null
	if (!flowDoc) return { code: 404, msg: '流量结算单不存在' }
	if (normalizeString(flowDoc.status) !== 'posted') return { code: 400, msg: '仅支持删除已入账结算单' }

	const flowCustomerId = normalizeId(flowDoc.customer_id)
	const customerId = normalizeId(data.customer_id || data.customerId || flowCustomerId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (customerId !== flowCustomerId) return { code: 400, msg: '流量结算单不属于该客户' }

	const snapshot = computeFlowSettlementSnapshot(flowDoc)
	if (snapshot.paid_total > 0) {
		return { code: 400, msg: '该流量结算单已有收款分配，请先处理相关收款单后再删除' }
	}

	const linkedRes = await allocations
		.where({
			customer_id: customerId,
			target_type: 'flow_settlement',
			target_id: flowSettlementId
		})
		.limit(1)
		.get()
	const linkedRows = Array.isArray(linkedRes.data) ? linkedRes.data : []
	if (linkedRows.length) {
		return { code: 400, msg: '该流量结算单已有分配记录，请先删除相关收款单后再删除' }
	}

	const now = Date.now()
	await flowSettlements.doc(flowSettlementId).update({
		status: 'void',
		void_reason: normalizeString(data.reason || data.note) || 'manual_remove',
		void_at: now,
		void_by: normalizeId(user && user._id) || null,
		void_by_name: normalizeString(user && user.username),
		request_id: requestId,
		updated_at: now
	})
	const balances = await rebuildCustomerBalances(customerId)
	await recordLog(
		user,
		'customer_flow_settlement_remove_v1',
		{
			customer_id: customerId,
			flow_settlement_id: flowSettlementId
		},
		requestId
	)

	return {
		code: 0,
		msg: '流量结算单已删除',
		data: {
			_id: flowSettlementId,
			customer_id: customerId,
			balances
		}
	}
}

async function callBottleMovementCustomerLossSummary(customerId, dateFrom, dateTo, token, requestId) {
	try {
		const res = await uniCloud.callFunction({
			name: 'crm-bottle-movement',
			timeout: 30000,
			data: {
				action: 'customerLossSummaryV1',
				token,
				request_id: requestId,
				data: {
					customer_id: customerId,
					dateStart: dateFrom,
					dateEnd: dateTo
				}
			}
		})
		return res && res.result ? res.result : {}
	} catch (err) {
		return {
			code: 500,
			msg: normalizeString(err && err.message) || '客户损耗分析调用失败'
		}
	}
}

async function getCustomerStatementAnalysisV1(user, data, token, requestId) {
	void user
	const customerId = normalizeId(data.customer_id || data.customerId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }
	const priceUnit = normalizeString(customer.default_price_unit) || 'kg'
	const dateFrom = normalizeDate(data.date_from || data.dateFrom)
	const dateTo = normalizeDate(data.date_to || data.dateTo)
	if (dateFrom && dateTo && dateFrom > dateTo) return { code: 400, msg: '开始日期不能晚于结束日期' }
	const bottleReferencePrice = toNumber(data.bottle_reference_price ?? data.bottleReferencePrice, null)

	const result = {
		customer_price_unit: priceUnit,
		requires_date_range: false,
		kg_loss_weight: 0,
		bottle_reference_weight: 0,
		bottle_reference_amount: null,
		bottle_reference_gap: null,
		bottle_should_receive_total: 0
	}

	if (priceUnit === 'kg') {
		if (!dateFrom || !dateTo) {
			result.requires_date_range = true
			result.kg_loss_weight = null
			return { code: 0, msg: 'ok', data: result }
		}
		const lossRes = await callBottleMovementCustomerLossSummary(customerId, dateFrom, dateTo, token, requestId)
		if (lossRes.code !== 0) return { code: lossRes.code || 400, msg: lossRes.msg || '客户理论损耗统计失败' }
		result.kg_loss_weight = fix2(toNumber(lossRes?.data?.loss_total_kg, 0))
	}

	if (priceUnit === 'bottle') {
		const salesDocs = await listCustomerSales(customerId, { dateFrom, dateTo })
		result.bottle_reference_weight = fix2(salesDocs.reduce((sum, row) => sum + computeSaleActualWeight(row), 0))
		result.bottle_should_receive_total = fix2(
			salesDocs.reduce((sum, row) => sum + computeSaleSnapshot(row).should_receive, 0)
		)
		if (bottleReferencePrice != null && Number.isFinite(bottleReferencePrice) && bottleReferencePrice >= 0) {
			result.bottle_reference_amount = fix2(result.bottle_reference_weight * bottleReferencePrice)
			result.bottle_reference_gap = fix2(result.bottle_should_receive_total - result.bottle_reference_amount)
		}
	}

	return { code: 0, msg: 'ok', data: result }
}

function normalizeManualAllocations(raw = []) {
	const source = Array.isArray(raw) ? raw : []
	const merged = new Map()
	for (const item of source) {
		const targetType = normalizeReceivableTargetType(item && (item.target_type || item.targetType))
		const targetId = normalizeId(item && (item.target_id || item.targetId || item.sale_id || item.saleId || item._id))
		const amount = fix3(toNumber(item && (item.allocate_amount ?? item.amount), 0))
		if (!targetId || amount <= 0) continue
		const key = `${targetType}:${targetId}`
		const prev = merged.get(key) || 0
		merged.set(key, fix3(prev + amount))
	}
	return Array.from(merged.entries()).map(([key, allocate_amount]) => {
		const [target_type, target_id] = key.split(':')
		return {
			target_type: target_type || 'sale',
			target_id: target_id || '',
			allocate_amount
		}
	})
}

function buildReceivableTargetRows({ saleDocs = [], flowDocs = [], openingDebtDocs = [], moneyScale = 2 } = {}) {
	const saleRows = saleDocs.map((doc) => {
		const snapshot = computeSaleSnapshot(doc)
		return {
			target_type: 'sale',
			target_id: normalizeId(doc._id),
			target_title: `销售单 ${normalizeString(doc.date)} / ${normalizeId(doc._id).slice(-6)}`,
			target_date: normalizeString(doc.date),
			sale_id: normalizeId(doc._id),
			should_receive: snapshot.should_receive,
			amount_received: snapshot.amount_received,
			outstanding: snapshot.outstanding,
			payment_status: normalizePaymentStatus(doc.payment_status),
			meta: {
				biz_mode: normalizeString(doc.biz_mode) || 'bottle',
				settlement_mode: normalizeSettlementMode(doc.settlement_mode, 'sale')
			}
		}
	})
	const flowRows = flowDocs.map((doc) => {
		const snapshot = computeFlowSettlementSnapshot(doc)
		return {
			target_type: 'flow_settlement',
			target_id: normalizeId(doc._id),
			target_title: `流量结算 ${normalizeString(doc.biz_date)} / ${normalizeId(doc._id).slice(-6)}`,
			target_date: normalizeString(doc.biz_date),
			sale_id: normalizeId(doc._id),
			flow_settlement_id: normalizeId(doc._id),
			should_receive: snapshot.should_receive,
			amount_received: snapshot.amount_received,
			outstanding: snapshot.outstanding,
			payment_status: snapshot.payment_status,
			meta: {
				flow_volume_m3: toNumber(doc.flow_volume_m3, null),
				loss_weight_kg: toNumber(doc.loss_weight_kg, null)
			}
		}
	})
	const openingDebtRows = openingDebtDocs.map((doc) => {
		const debtId = normalizeId(doc && doc._id)
		const snapshot = computeOpeningDebtSnapshot(doc, moneyScale)
		const entryType = resolveOpeningDebtEntryType(doc)
		return {
			target_type: entryType,
			target_id: debtId,
			target_title: buildOpeningDebtTargetTitle({
				entryType,
				bizDate: doc && doc.biz_date,
				targetId: debtId
			}),
			target_date: normalizeString(doc && doc.biz_date),
			sale_id: debtId,
			opening_debt_id: debtId,
			should_receive: snapshot.should_receive_effective,
			should_receive_raw: snapshot.amount,
			rounding_amount: snapshot.rounding_amount,
			amount_received: snapshot.amount_received,
			outstanding: snapshot.outstanding,
			payment_status: snapshot.payment_status,
			meta: {
				note: normalizeString(doc && doc.note),
				entry_type: entryType
			}
		}
	})
	return [...saleRows, ...flowRows, ...openingDebtRows]
}

function buildAllocationOutstandingSummary(outstandingRows = [], fixMoney = fix2) {
	const rows = Array.isArray(outstandingRows) ? outstandingRows : []
	const targetDates = rows
		.map((row) => normalizeDate(row && row.target_date))
		.filter(Boolean)
		.sort((a, b) => (a === b ? 0 : a < b ? -1 : 1))
	return {
		total_outstanding_before: fixMoney(rows.reduce((sum, row) => sum + toNumber(row && row.outstanding, 0), 0)),
		target_count: rows.length,
		target_date_start: targetDates[0] || '',
		target_date_end: targetDates[targetDates.length - 1] || ''
	}
}

async function buildAllocationOutstandingContext(
	customerId,
	{
		allocationMode = 'period',
		allocationStartDate = '',
		allocationEndDate = '',
		allocationTargets = null
	} = {}
) {
	const customer = await getCustomerById(customerId)
	if (!customer) return { ok: false, code: 400, msg: '客户不存在' }
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const mode = normalizeAllocationMode(allocationMode, 'period')
	const startDate = normalizeDate(allocationStartDate)
	const endDate = normalizeDate(allocationEndDate)
	const targets = normalizeAllocationTargets(allocationTargets || [])
	if (mode === 'period') {
		if (!startDate || !endDate) return { ok: false, code: 400, msg: '请填写分配开始日期和结束日期' }
		if (startDate > endDate) return { ok: false, code: 400, msg: '分配开始日期不能晚于结束日期' }
	}
	if (mode === 'checked' && !targets.length) return { ok: false, code: 400, msg: '请先勾选至少一条待分配单据' }

	const saleDocs = await listCustomerSales(customer._id)
	const flowDocs = await listCustomerFlowSettlements(customer._id)
	const openingDebtDocs = await listCustomerOpeningDebts(customer._id)
	const receivableRows = buildReceivableTargetRows({ saleDocs, flowDocs, openingDebtDocs, moneyScale })
	const targetKeySet = new Set(targets.map((item) => `${normalizeReceivableTargetType(item.target_type)}:${normalizeId(item.target_id)}`))

	const outstandingRows = receivableRows
		.filter((row) => {
			if (!(row.outstanding > 0)) return false
			if (mode === 'checked') {
				return targetKeySet.has(`${normalizeReceivableTargetType(row.target_type)}:${normalizeId(row.target_id)}`)
			}
			const targetDate = normalizeDate(row.target_date)
			if (!targetDate) return false
			return targetDate >= startDate && targetDate <= endDate
		})
		.sort((a, b) => {
			if (a.target_date !== b.target_date) return a.target_date < b.target_date ? -1 : 1
			return a.target_id < b.target_id ? -1 : 1
		})
	const summary = buildAllocationOutstandingSummary(outstandingRows, fixMoney)

	return {
		ok: true,
		customer,
		moneyScale,
		fixMoney,
		mode,
		startDate,
		endDate,
		targets,
		outstandingRows,
		summary
	}
}

async function buildAllocationPlan(
	customerId,
	amount,
	{
		manualAllocations = null,
		allocationMode = 'period',
		allocationStartDate = '',
		allocationEndDate = '',
		allocationTargets = null
	} = {}
) {
	const context = await buildAllocationOutstandingContext(customerId, {
		allocationMode,
		allocationStartDate,
		allocationEndDate,
		allocationTargets
	})
	if (!context.ok) return context
	const {
		customer,
		moneyScale,
		fixMoney,
		mode,
		startDate,
		endDate,
		targets,
		outstandingRows,
		summary
	} = context
	const totalAmount = fixMoney(toNumber(amount, 0))
	if (totalAmount <= 0) return { ok: false, code: 400, msg: '收款金额必须大于0' }

	let remaining = totalAmount
	const allocationsPlan = []

	if (manualAllocations && manualAllocations.length) {
		for (const manual of manualAllocations) {
			if (remaining <= 0) break
			const target = outstandingRows.find(
				(row) => row.target_type === normalizeReceivableTargetType(manual.target_type) && row.target_id === normalizeId(manual.target_id)
			)
			if (!target) continue
			const canUse = Math.min(target.outstanding, remaining)
			const wantUse = Math.min(manual.allocate_amount, canUse)
			const amountUse = fixMoney(wantUse)
			if (amountUse <= 0) continue
			allocationsPlan.push({
				target_type: target.target_type,
				target_id: target.target_id,
				target_title: target.target_title,
				sale_id: target.sale_id,
				sale_date: target.target_date,
				should_receive: target.should_receive,
				amount_received: target.amount_received,
				outstanding_before: target.outstanding,
				allocate_amount: amountUse,
				outstanding_after: fixMoney(target.outstanding - amountUse)
			})
			remaining = fixMoney(remaining - amountUse)
			target.outstanding = fixMoney(target.outstanding - amountUse)
			target.amount_received = fixMoney(target.amount_received + amountUse)
		}
	} else {
		for (const row of outstandingRows) {
			if (remaining <= 0) break
			const amountUse = fixMoney(Math.min(row.outstanding, remaining))
			if (amountUse <= 0) continue
			allocationsPlan.push({
				target_type: row.target_type,
				target_id: row.target_id,
				target_title: row.target_title,
				sale_id: row.sale_id,
				sale_date: row.target_date,
				should_receive: row.should_receive,
				amount_received: row.amount_received,
				outstanding_before: row.outstanding,
				allocate_amount: amountUse,
				outstanding_after: fixMoney(row.outstanding - amountUse)
			})
			remaining = fixMoney(remaining - amountUse)
		}
	}

	const allocatedTotal = fixMoney(allocationsPlan.reduce((sum, item) => sum + toNumber(item.allocate_amount, 0), 0))
	const prepayAmount = fixMoney(totalAmount - allocatedTotal)

	return {
		ok: true,
		customer_id: customer._id,
		customer_name: customer.name,
		money_scale: moneyScale,
		amount: totalAmount,
		allocation_mode: mode,
		allocation_start_date: mode === 'period' ? startDate : '',
		allocation_end_date: mode === 'period' ? endDate : '',
		allocation_targets: targets,
		allocated_total: allocatedTotal,
		prepay_amount: prepayAmount,
		total_outstanding_before: summary.total_outstanding_before,
		target_count: summary.target_count,
		target_date_start: summary.target_date_start,
		target_date_end: summary.target_date_end,
		allocations: allocationsPlan
	}
}

function splitReceiptAndRoundingAllocations(plan, amount, roundingAmount, moneyScale = 2) {
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const receiptAmount = fixMoney(Math.max(toNumber(amount, 0), 0))
	const rounding = fixMoney(Math.max(toNumber(roundingAmount, 0), 0))
	let receiptRemaining = receiptAmount
	let roundingRemaining = rounding
	const receiptAllocations = []
	const roundingAllocations = []
	const mergedAllocations = []
	const sourceAllocations = Array.isArray(plan && plan.allocations) ? plan.allocations : []

	for (const rawItem of sourceAllocations) {
		const totalUse = fixMoney(toNumber(rawItem && rawItem.allocate_amount, 0))
		if (!(totalUse > 0)) continue
		const receiptUse = fixMoney(Math.min(totalUse, Math.max(receiptRemaining, 0)))
		const roundingUse = fixMoney(Math.max(totalUse - receiptUse, 0))
		if (receiptUse > 0) {
			receiptAllocations.push({
				...(rawItem || {}),
				allocate_kind: 'receipt',
				allocate_amount: receiptUse,
				outstanding_after: fixMoney(toNumber(rawItem.outstanding_before, 0) - receiptUse)
			})
		}
		if (roundingUse > 0) {
			roundingAllocations.push({
				...(rawItem || {}),
				allocate_kind: 'rounding',
				allocate_amount: roundingUse,
				outstanding_before: fixMoney(toNumber(rawItem.outstanding_before, 0) - receiptUse)
			})
		}
		mergedAllocations.push({
			...(rawItem || {}),
			allocate_amount: totalUse,
			receipt_allocate_amount: receiptUse,
			rounding_allocate_amount: roundingUse
		})
		receiptRemaining = fixMoney(Math.max(receiptRemaining - receiptUse, 0))
		roundingRemaining = fixMoney(Math.max(roundingRemaining - roundingUse, 0))
	}

	const receiptAllocatedTotal = fixMoney(receiptAmount - receiptRemaining)
	const roundingAllocatedTotal = fixMoney(rounding - roundingRemaining)
	return {
		receipt_allocations: receiptAllocations,
		rounding_allocations: roundingAllocations,
		merged_allocations: mergedAllocations,
		receipt_allocated_total: receiptAllocatedTotal,
		rounding_allocated_total: roundingAllocatedTotal,
		prepay_amount: fixMoney(receiptAmount - receiptAllocatedTotal)
	}
}

async function buildReceiptAllocationPlan(
	customerId,
	amount,
	roundingAmount,
	{
		manualAllocations = null,
		allocationMode = 'period',
		allocationStartDate = '',
		allocationEndDate = '',
		allocationTargets = null
	} = {}
) {
	const customer = await getCustomerById(customerId)
	if (!customer) return { ok: false, code: 400, msg: '客户不存在' }
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const cashAmount = fixMoney(toNumber(amount, 0))
	const rounding = fixMoney(toNumber(roundingAmount, 0))
	if (cashAmount < 0) return { ok: false, code: 400, msg: '收款金额不能小于0' }
	if (rounding < 0) return { ok: false, code: 400, msg: '抹零金额不能小于0' }
	if (!(cashAmount > 0 || rounding > 0)) return { ok: false, code: 400, msg: '收款金额和抹零金额不能同时为0' }

	const combinedAmount = fixMoney(cashAmount + rounding)
	const basePlan = await buildAllocationPlan(customerId, combinedAmount, {
		manualAllocations,
		allocationMode,
		allocationStartDate,
		allocationEndDate,
		allocationTargets
	})
	if (!basePlan.ok) return basePlan

	const split = splitReceiptAndRoundingAllocations(basePlan, cashAmount, rounding, moneyScale)
	if (rounding > 0 && split.rounding_allocated_total < rounding) {
		return {
			ok: false,
			code: 400,
			msg: '抹零金额超过可冲销欠款'
		}
	}
	return {
		...basePlan,
		amount: cashAmount,
		rounding_amount: rounding,
		total_amount: combinedAmount,
		allocations: split.merged_allocations,
		allocations_receipt: split.receipt_allocations,
		allocations_rounding: split.rounding_allocations,
		allocated_total: fixMoney(split.receipt_allocated_total + split.rounding_allocated_total),
		receipt_allocated_total: split.receipt_allocated_total,
		rounding_allocated_total: split.rounding_allocated_total,
		prepay_amount: split.prepay_amount
	}
}

function resolvePlanAllocationItems(plan = {}) {
	const receiptAllocations = Array.isArray(plan.allocations_receipt) ? plan.allocations_receipt : []
	const roundingAllocations = Array.isArray(plan.allocations_rounding) ? plan.allocations_rounding : []
	if (receiptAllocations.length || roundingAllocations.length) {
		return [
			...receiptAllocations.map((item) => ({ ...(item || {}), allocate_kind: 'receipt' })),
			...roundingAllocations.map((item) => ({ ...(item || {}), allocate_kind: 'rounding' }))
		]
	}
	return (Array.isArray(plan.allocations) ? plan.allocations : []).map((item) => ({
		...(item || {}),
		allocate_kind: normalizeAllocateKind(item && item.allocate_kind, 'receipt')
	}))
}

async function applyAllocationAndPersist({
	user,
	requestId,
	customer,
	plan,
	bizDate,
	paymentMethod,
	allocationMode,
	allocationStartDate,
	allocationEndDate,
	allocationTargets,
	note,
	sourceType,
	sourceId,
	entryKind
}) {
	if (sourceType === customerRefund.SOURCE) return { ok: false, code: 400, msg: '请使用退款登记入口' }
	if (isCashierReceiptSourceType(sourceType)) return { ok: false, code: 400, msg: '出纳到账来源只能通过带操作号的出纳到账入口创建' }
	if (isSettlementFeeReceipt({ source_type: sourceType })) return { ok: false, code: 400, msg: '手续费仅能由受保护核对流程登记' }
	if (isDepositTransferReceipt({ source_type: sourceType })) return { ok: false, code: 400, msg: '押金转气款只能由押金专用流程登记' }
	if (isOpeningPrepayReceipt({ source_type: sourceType })) return { ok: false, code: 400, msg: '期初预付款仅能从有备份的专用转入流程创建' }
	const now = Date.now()
	const normalizedMode = normalizeAllocationMode(allocationMode || plan.allocation_mode, 'period')
	const normalizedTargets = normalizeAllocationTargets(
		allocationTargets || plan.allocation_targets || []
	)
	const resolvedEntryKind = normalizeEntryKind(
		entryKind,
		normalizeString(sourceType).includes('offset') ? 'offset_credit' : 'prepay'
	)
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const receiptAmount = fixMoney(toNumber(plan && plan.amount, 0))
	const roundingAmount = fixMoney(toNumber(plan && plan.rounding_amount, 0))
	const receiptDoc = {
		customer_id: customer._id,
		customer_name: customer.name,
		biz_date: bizDate,
		amount: receiptAmount,
		rounding_amount: roundingAmount,
		allocated_amount: 0,
		rounding_allocated_amount: 0,
		unallocated_amount: receiptAmount,
		payment_method: normalizePaymentMethod(paymentMethod, 'paid'),
		entry_kind: resolvedEntryKind,
		allocation_mode: normalizedMode,
		allocation_start_date: normalizeDate(allocationStartDate || plan.allocation_start_date),
		allocation_end_date: normalizeDate(allocationEndDate || plan.allocation_end_date),
		allocation_targets: normalizedTargets,
		note: normalizeString(note),
		source_type: normalizeString(sourceType) || 'manual',
		source_id: normalizeId(sourceId) || null,
		status: 'posted',
		request_id: requestId,
		created_at: now,
		created_by: normalizeId(user?._id) || null,
		created_by_name: normalizeString(user?.username),
		updated_at: now
	}

	const receiptRes = await receipts.add(receiptDoc)
	const receiptId = receiptRes.id
	let receiptAllocatedTotal = 0
	let roundingAllocatedTotal = 0
	let seq = 1

	for (const item of resolvePlanAllocationItems(plan)) {
		const targetType = normalizeReceivableTargetType(item.target_type)
		const targetId = normalizeId(item.target_id || item.sale_id)
		const allocateKind = normalizeAllocateKind(item.allocate_kind, 'receipt')
		if (!targetId) continue

		let targetDate = ''
		let targetTitle = normalizeString(item.target_title)
		let allocateAmount = 0

		if (targetType === 'flow_settlement') {
			const flowRes = await flowSettlements.doc(targetId).get()
			const flowDoc = (flowRes.data && flowRes.data[0]) || null
			if (!flowDoc) continue
			if (normalizeId(flowDoc.customer_id) !== customer._id) continue
			const snapshot = computeFlowSettlementSnapshot(flowDoc)
			if (snapshot.outstanding <= 0) continue
			allocateAmount = fix3(Math.min(snapshot.outstanding, toNumber(item.allocate_amount, 0)))
			if (allocateAmount <= 0) continue
			if (allocateKind === 'rounding') {
				const nextReceiptRounding = fix3(snapshot.receipt_rounding_amount + allocateAmount)
				const nextPaidTotal = fix3(snapshot.amount_received + nextReceiptRounding)
				const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive, nextPaidTotal, 3)
				await flowSettlements.doc(targetId).update({
					receipt_rounding_amount: nextReceiptRounding,
					payment_status: nextStatus,
					updated_at: Date.now()
				})
			} else {
				const nextAmountReceived = fix3(snapshot.amount_received + allocateAmount)
				const nextPaidTotal = fix3(nextAmountReceived + snapshot.receipt_rounding_amount)
				const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive, nextPaidTotal, 3)
				await flowSettlements.doc(targetId).update({
					amount_received: nextAmountReceived,
					payment_status: nextStatus,
					updated_at: Date.now()
				})
			}
			targetDate = normalizeString(flowDoc.biz_date)
			if (!targetTitle) targetTitle = `流量结算 ${targetDate} / ${targetId.slice(-6)}`
		} else if (targetType === 'opening_debt' || targetType === 'other_fee' || targetType === 'balance_adjustment') {
			const debtRes = await openingDebts.doc(targetId).get()
			const debtDoc = (debtRes.data && debtRes.data[0]) || null
			if (!debtDoc) continue
			if (normalizeId(debtDoc.customer_id) !== customer._id) continue
			if (normalizeString(debtDoc.status) !== 'posted') continue
			const snapshot = computeOpeningDebtSnapshot(debtDoc, moneyScale)
			if (snapshot.outstanding <= 0) continue
			allocateAmount = fixMoney(Math.min(snapshot.outstanding, toNumber(item.allocate_amount, 0)))
			if (allocateAmount <= 0) continue
			if (allocateKind === 'rounding') {
				const nextReceiptRounding = fixMoney(snapshot.receipt_rounding_amount + allocateAmount)
				const nextPaidTotal = fixMoney(snapshot.amount_received + nextReceiptRounding)
				const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive_effective, nextPaidTotal, moneyScale)
				await openingDebts.doc(targetId).update({
					receipt_rounding_amount: nextReceiptRounding,
					outstanding: fixMoney(Math.max(snapshot.should_receive_effective - nextPaidTotal, 0)),
					payment_status: nextStatus,
					updated_at: Date.now()
				})
			} else {
				const nextAmountReceived = fixMoney(snapshot.amount_received + allocateAmount)
				const nextPaidTotal = fixMoney(nextAmountReceived + snapshot.receipt_rounding_amount)
				const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive_effective, nextPaidTotal, moneyScale)
				await openingDebts.doc(targetId).update({
					amount_received: nextAmountReceived,
					outstanding: fixMoney(Math.max(snapshot.should_receive_effective - nextPaidTotal, 0)),
					payment_status: nextStatus,
					updated_at: Date.now()
				})
			}
			targetDate = normalizeString(debtDoc.biz_date)
			if (!targetTitle) {
				targetTitle = buildOpeningDebtTargetTitle({
					entryType: targetType,
					bizDate: targetDate,
					targetId
				})
			}
		} else {
			const saleRes = await sales.doc(targetId).get()
			const saleDoc = (saleRes.data && saleRes.data[0]) || null
			if (!saleDoc) continue
			if (normalizeId(saleDoc.customer_id) !== customer._id) continue
			const snapshot = computeSaleSnapshot(saleDoc)
			if (snapshot.outstanding <= 0) continue
			allocateAmount = fix2(Math.min(snapshot.outstanding, toNumber(item.allocate_amount, 0)))
			if (allocateAmount <= 0) continue
			if (allocateKind === 'rounding') {
				const nextReceiptRounding = fix2(snapshot.receipt_rounding_amount + allocateAmount)
				const nextPaidTotal = fix2(snapshot.amount_received + nextReceiptRounding)
				const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive_effective, nextPaidTotal)
				await sales.doc(targetId).update({
					receipt_rounding_amount: nextReceiptRounding,
					payment_status: nextStatus,
					updated_at: Date.now()
				})
			} else {
				const nextAmountReceived = fix2(snapshot.amount_received + allocateAmount)
				const nextPaidTotal = fix2(nextAmountReceived + snapshot.receipt_rounding_amount)
				const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive_effective, nextPaidTotal)
				await sales.doc(targetId).update({
					amount_received: nextAmountReceived,
					payment_status: nextStatus,
					updated_at: Date.now()
				})
			}
			targetDate = normalizeString(saleDoc.date)
			if (!targetTitle) targetTitle = `销售单 ${targetDate} / ${targetId.slice(-6)}`
		}

		await allocations.add({
			receipt_id: receiptId,
			customer_id: customer._id,
			customer_name: customer.name,
			sale_id: targetId,
			sale_date: targetDate,
			flow_settlement_id: targetType === 'flow_settlement' ? targetId : null,
			target_type: targetType,
			target_id: targetId,
			target_title: targetTitle,
			biz_date: bizDate,
			allocate_kind: allocateKind,
			allocate_amount: allocateAmount,
			seq,
			note: '',
			allocation_mode: normalizedMode,
			allocation_start_date: normalizeDate(allocationStartDate || plan.allocation_start_date),
			allocation_end_date: normalizeDate(allocationEndDate || plan.allocation_end_date),
			allocation_targets: normalizedTargets,
			source_type: normalizeString(sourceType) || 'manual',
			source_id: normalizeId(sourceId) || null,
			request_id: requestId,
			created_at: Date.now(),
			created_by: normalizeId(user?._id) || null,
			created_by_name: normalizeString(user?.username)
		})

		seq += 1
		if (allocateKind === 'rounding') {
			roundingAllocatedTotal = fixMoney(roundingAllocatedTotal + allocateAmount)
		} else {
			receiptAllocatedTotal = fixMoney(receiptAllocatedTotal + allocateAmount)
		}
	}

	await receipts.doc(receiptId).update({
		allocated_amount: receiptAllocatedTotal,
		rounding_allocated_amount: roundingAllocatedTotal,
		unallocated_amount: fixMoney(receiptAmount - receiptAllocatedTotal),
		updated_at: Date.now()
	})

	return {
		receipt_id: receiptId,
		allocated_total: fixMoney(receiptAllocatedTotal + roundingAllocatedTotal),
		receipt_allocated_total: receiptAllocatedTotal,
		rounding_allocated_total: roundingAllocatedTotal,
		prepay_amount: fixMoney(receiptAmount - receiptAllocatedTotal)
	}
}

async function listDebtSnapshotCustomers(limit = 5000) {
	void limit
	const rows = await readComplete(customers, dbCmd.and([
		{ receivable_balance: dbCmd.gt(0) }, { settlement_customer_id: dbCmd.in([null, '']) }, visibleCustomerWhere(dbCmd)
	]), { command: dbCmd, source: 'debt_snapshot_customers' })
	return rows.sort((a, b) => toNumber(b.receivable_balance, 0) - toNumber(a.receivable_balance, 0))
}


function buildDebtTargetAllocationBreakdownMap(rows = [], moneyScale = 2) {
	const map = new Map()
	const fixMoney = (value) => fixByScale(value, moneyScale)
	for (const row of rows || []) {
		const target = resolveAccountingAllocationTarget(row)
		if (!target.key) continue
		const amount = fixMoney(toNumber(row && row.allocate_amount, 0))
		if (!(amount > 0)) continue
		if (!map.has(target.key)) {
			map.set(target.key, { receipt: 0, rounding: 0, offset: 0 })
		}
		const item = map.get(target.key)
		const allocateKind = normalizeAllocateKind(row && row.allocate_kind, 'receipt')
		if (allocateKind === 'rounding') {
			item.rounding = fixMoney(item.rounding + amount)
		} else if (isOffsetAllocationRow(row)) {
			item.offset = fixMoney(item.offset + amount)
		} else {
			item.receipt = fixMoney(item.receipt + amount)
		}
	}
	return map
}

function buildDebtDetailRow({ customer, targetType, targetId, bizDate, deliveryCustomerName = '', shouldReceive = 0, snapshot = {}, allocations = {}, note = '', moneyScale = 2 }) {
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const offsetAmount = fixMoney(toNumber(allocations.offset, 0))
	const receivedTotal = fixMoney(toNumber(snapshot.amount_received, 0))
	const receiptAmount = fixMoney(Math.max(receivedTotal - offsetAmount, 0))
	const roundingAmount = fixMoney(toNumber(snapshot.receipt_rounding_amount, toNumber(allocations.rounding, 0)))
	const outstanding = fixMoney(toNumber(snapshot.outstanding, 0))
	if (!(outstanding > 0)) return null
	return {
		customer_id: normalizeId(customer && customer._id),
		customer_name: normalizeString(customer && customer.name),
		delivery_customer_name: normalizeString(deliveryCustomerName) || normalizeString(customer && customer.name),
		target_type: targetType,
		target_type_label: receivableTargetTypeText(targetType),
		target_id: normalizeId(targetId),
		biz_date: normalizeDate(bizDate),
		should_receive: fixMoney(shouldReceive),
		receipt_amount: receiptAmount,
		receipt_rounding_amount: roundingAmount,
		offset_amount: offsetAmount,
		outstanding,
		note: normalizeString(note),
		money_scale: moneyScale
	}
}

async function buildCustomerDebtSnapshotRows(customer, { dateFrom = '', dateTo = '' } = {}) {
	const customerId = normalizeId(customer && customer._id)
	if (!customerId) return { summary: null, details: [] }
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const targetRange = { dateFrom, dateTo }
	const salesDocs = await listCustomerSales(customerId, targetRange)
	const flowDocs = await listCustomerFlowSettlements(customerId, targetRange)
	const openingDebtDocs = await listCustomerOpeningDebts(customerId, targetRange)

	const targetRefs = []
	const detailSeeds = []
	for (const doc of salesDocs) {
		const snapshot = computeSaleSnapshot(doc)
		if (!(snapshot.outstanding > 0)) continue
		const targetId = normalizeId(doc && doc._id)
		targetRefs.push({ target_type: 'sale', target_id: targetId })
		detailSeeds.push({
			customer,
			targetType: 'sale',
			targetId,
			bizDate: doc && doc.date,
			deliveryCustomerName: resolveSaleDeliveryCustomerName(doc),
			shouldReceive: snapshot.should_receive_effective,
			snapshot,
			note: doc && doc.remark,
			moneyScale
		})
	}
	for (const doc of flowDocs) {
		const snapshot = computeFlowSettlementSnapshot(doc)
		if (!(snapshot.outstanding > 0)) continue
		const targetId = normalizeId(doc && doc._id)
		targetRefs.push({ target_type: 'flow_settlement', target_id: targetId })
		detailSeeds.push({
			customer,
			targetType: 'flow_settlement',
			targetId,
			bizDate: doc && doc.biz_date,
			shouldReceive: snapshot.should_receive,
			snapshot,
			note: doc && doc.note,
			moneyScale
		})
	}
	for (const doc of openingDebtDocs) {
		const targetType = resolveOpeningDebtEntryType(doc)
		const snapshot = computeOpeningDebtSnapshot(doc, moneyScale)
		if (!(snapshot.outstanding > 0)) continue
		const targetId = normalizeId(doc && doc._id)
		targetRefs.push({ target_type: targetType, target_id: targetId })
		detailSeeds.push({
			customer,
			targetType,
			targetId,
			bizDate: doc && doc.biz_date,
			shouldReceive: snapshot.should_receive_effective,
			snapshot,
			note: doc && doc.note,
			moneyScale
		})
	}

	const allocationRows = targetRefs.length
		? await listCustomerAccountingAllocationsByTargets(customerId, targetRefs, 5000)
		: []
	const allocationMap = buildDebtTargetAllocationBreakdownMap(allocationRows, moneyScale)
	const details = detailSeeds
		.map((seed) => buildDebtDetailRow({
			...seed,
			allocations: allocationMap.get(accountingTargetKey(seed.targetType, seed.targetId)) || {}
		}))
		.filter(Boolean)
		.sort((a, b) => {
			if (a.biz_date !== b.biz_date) return a.biz_date < b.biz_date ? -1 : 1
			return a.target_id < b.target_id ? -1 : 1
		})

	const debtTotal = fixMoney(details.reduce((sum, row) => sum + toNumber(row && row.outstanding, 0), 0))
	if (!(debtTotal > 0)) return { summary: null, details: [] }
	const dates = details.map((row) => normalizeDate(row && row.biz_date)).filter(Boolean).sort()
	const summary = {
		customer_id: customerId,
		customer_name: normalizeString(customer && customer.name),
		contact: normalizeString(customer && customer.contact),
		phone: normalizeString(customer && customer.phone),
		status: customer && customer.is_active ? '启用中' : '已停用',
		receivable_balance: debtTotal,
		stored_receivable_balance: fixMoney(toNumber(customer && customer.receivable_balance, 0)),
		debt_count: details.length,
		earliest_debt_date: dates[0] || '',
		latest_debt_date: dates[dates.length - 1] || '',
		receipt_unallocated_balance: fixMoney(toNumber(customer && customer.receipt_unallocated_balance, 0)),
		prepay_balance: fixMoney(toNumber(customer && customer.prepay_balance, 0)),
		prepay_manual_balance: fixMoney(toNumber(customer && customer.prepay_manual_balance, 0)),
		offset_credit_balance: fixMoney(toNumber(customer && customer.offset_credit_balance, 0)),
		net_balance: fixMoney(toNumber(customer && customer.net_balance, 0)),
		deposit_count: toNumber(customer && customer.deposit_count, 0),
		follow_up_note: '',
		promise_pay_date: '',
		money_scale: moneyScale
	}
	return { summary, details }
}

async function exportCustomerDebtSnapshotV1(user, data) {
	void user
	const dateFrom = normalizeDate(data && (data.date_from || data.dateFrom))
	const dateTo = normalizeDate(data && (data.date_to || data.dateTo))
	if ((dateFrom && !dateTo) || (!dateFrom && dateTo)) {
		return { code: 400, msg: 'date_from/date_to 必须同时传入' }
	}
	if (dateFrom && dateTo && dateFrom > dateTo) {
		return { code: 400, msg: 'date_from 不能晚于 date_to' }
	}
	const snapshotAt = Date.now()
	const debtCustomers = await listDebtSnapshotCustomers(5000)
	const summaryRows = []
	const detailRows = []
	for (const customer of debtCustomers) {
		const built = await buildCustomerDebtSnapshotRows(customer, { dateFrom, dateTo })
		if (!built.summary) continue
		summaryRows.push(built.summary)
		detailRows.push(...built.details)
	}
	summaryRows.sort((a, b) => {
		const amountDiff = toNumber(b && b.receivable_balance, 0) - toNumber(a && a.receivable_balance, 0)
		if (amountDiff !== 0) return amountDiff
		return normalizeString(a && a.customer_name) < normalizeString(b && b.customer_name) ? -1 : 1
	})
	const orderMap = new Map()
	summaryRows.forEach((row, index) => orderMap.set(normalizeId(row && row.customer_id), index))
	detailRows.sort((a, b) => {
		const leftOrder = orderMap.get(normalizeId(a && a.customer_id)) ?? 999999
		const rightOrder = orderMap.get(normalizeId(b && b.customer_id)) ?? 999999
		if (leftOrder !== rightOrder) return leftOrder - rightOrder
		if (a.biz_date !== b.biz_date) return a.biz_date < b.biz_date ? -1 : 1
		return a.target_id < b.target_id ? -1 : 1
	})
	const totals = summaryRows.reduce((acc, row) => {
		acc.customer_count += 1
		acc.debt_total = fix3(acc.debt_total + toNumber(row && row.receivable_balance, 0))
		acc.receipt_unallocated_total = fix3(acc.receipt_unallocated_total + toNumber(row && row.receipt_unallocated_balance, 0))
		acc.prepay_total = fix3(acc.prepay_total + toNumber(row && row.prepay_manual_balance, 0))
		acc.offset_credit_total = fix3(acc.offset_credit_total + toNumber(row && row.offset_credit_balance, 0))
		acc.net_total = fix3(acc.net_total + toNumber(row && row.net_balance, 0))
		return acc
	}, {
		customer_count: 0,
		detail_count: detailRows.length,
		debt_total: 0,
		receipt_unallocated_total: 0,
		prepay_total: 0,
		offset_credit_total: 0,
		net_total: 0
	})
	totals.detail_count = detailRows.length
	return {
		code: 0,
		msg: 'ok',
		data: {
			snapshot_at: snapshotAt,
			period: {
				date_from: dateFrom,
				date_to: dateTo
			},
			summary_rows: summaryRows,
			detail_rows: detailRows,
			totals
		}
	}
}

async function listReceiptAllocationRows(receiptId, customerId) {
	const where = {
		receipt_id: normalizeId(receiptId),
		customer_id: normalizeId(customerId)
	}
	return readComplete(allocations, where, { command: dbCmd, source: 'receipt_allocations', sort: ['created_at'] })
}

async function listSaleTargetAllocationRows(customerId, saleId) {
	const normalizedCustomerId = normalizeId(customerId)
	const normalizedSaleId = normalizeId(saleId)
	if (!normalizedCustomerId || !normalizedSaleId) return []

	const where = dbCmd.and([
		{ customer_id: normalizedCustomerId },
		dbCmd.or([{ target_id: normalizedSaleId }, { sale_id: normalizedSaleId }])
	])
	const rows = await readComplete(allocations, where, { command: dbCmd, source: 'sale_target_allocations', sort: ['created_at'] })
	return rows.filter((row) => {
		const targetType = normalizeReceivableTargetType(row && row.target_type)
		const targetId = normalizeId(row && (row.target_id || row.sale_id))
		return targetType === 'sale' && targetId === normalizedSaleId
	})
}

async function releaseSaleTargetAllocationsToPrepay({ customerId, saleId }) {
	const normalizedCustomerId = normalizeId(customerId)
	const normalizedSaleId = normalizeId(saleId)
	if (!normalizedCustomerId || !normalizedSaleId) {
		return {
			allocation_rows: 0,
			released_total: 0,
			receipt_touched: 0,
			mismatch_total: 0
		}
	}

	const rows = await listSaleTargetAllocationRows(normalizedCustomerId, normalizedSaleId)
	if (!rows.length) {
		return {
			allocation_rows: 0,
			released_total: 0,
			receipt_touched: 0,
			mismatch_total: 0
		}
	}

	const allocIds = []
	const receiptAmountMap = new Map()
	const receiptRoundingMap = new Map()
	for (const row of rows) {
		const allocId = normalizeId(row && row._id)
		if (allocId) allocIds.push(allocId)
		const receiptId = normalizeId(row && row.receipt_id)
		const amount = fix2(toNumber(row && row.allocate_amount, 0))
		if (!receiptId || !(amount > 0)) continue
		const allocateKind = normalizeAllocateKind(row && row.allocate_kind, 'receipt')
		if (allocateKind === 'rounding') {
			const prevRounding = fix2(toNumber(receiptRoundingMap.get(receiptId), 0))
			receiptRoundingMap.set(receiptId, fix2(prevRounding + amount))
			continue
		}
		const prev = fix2(toNumber(receiptAmountMap.get(receiptId), 0))
		receiptAmountMap.set(receiptId, fix2(prev + amount))
	}

	let releasedTotal = 0
	let receiptTouched = 0
	let mismatchTotal = 0
	const receiptIdSet = new Set([...receiptAmountMap.keys(), ...receiptRoundingMap.keys()])
	for (const receiptId of receiptIdSet.values()) {
		const expectRelease = fix2(toNumber(receiptAmountMap.get(receiptId), 0))
		const expectRoundingRelease = fix2(toNumber(receiptRoundingMap.get(receiptId), 0))
		const receiptRes = await receipts.doc(receiptId).get()
		const receiptDoc = (receiptRes.data && receiptRes.data[0]) || null
		if (
			!receiptDoc ||
			normalizeId(receiptDoc.customer_id) !== normalizedCustomerId ||
			normalizeString(receiptDoc.status) !== 'posted'
		) {
			mismatchTotal = fix2(mismatchTotal + expectRelease + expectRoundingRelease)
			continue
		}
		const currentAllocated = fix2(toNumber(receiptDoc.allocated_amount, 0))
		const currentUnallocated = fix2(toNumber(receiptDoc.unallocated_amount, 0))
		const currentRoundingAllocated = fix2(toNumber(receiptDoc.rounding_allocated_amount, 0))
		const released = fix2(Math.min(expectRelease, Math.max(currentAllocated, 0)))
		const roundingReleased = fix2(Math.min(expectRoundingRelease, Math.max(currentRoundingAllocated, 0)))
		const truncated = fix2(Math.max(expectRelease - released, 0))
		const truncatedRounding = fix2(Math.max(expectRoundingRelease - roundingReleased, 0))
		if (released > 0 || roundingReleased > 0) {
			await receipts.doc(receiptId).update({
				allocated_amount: fix2(Math.max(currentAllocated - released, 0)),
				rounding_allocated_amount: fix2(Math.max(currentRoundingAllocated - roundingReleased, 0)),
				unallocated_amount: fix2(currentUnallocated + released),
				updated_at: Date.now()
			})
			releasedTotal = fix2(releasedTotal + released)
			receiptTouched += 1
		}
		if (truncated > 0) mismatchTotal = fix2(mismatchTotal + truncated)
		if (truncatedRounding > 0) mismatchTotal = fix2(mismatchTotal + truncatedRounding)
	}

	for (const idChunk of chunkStrings(allocIds, 80)) {
		await allocations
			.where(
				dbCmd.and([
					{ customer_id: normalizedCustomerId },
					{ _id: dbCmd.in(idChunk) }
				])
			)
			.remove()
	}

	return {
		allocation_rows: rows.length,
		released_total: releasedTotal,
		receipt_touched: receiptTouched,
		mismatch_total: mismatchTotal
	}
}

function buildReceiptRollbackTargetGroups(rows = []) {
	const groups = new Map()
	let skipped = 0
	for (const row of Array.isArray(rows) ? rows : []) {
		const targetType = normalizeReceivableTargetType(row && row.target_type)
		const targetId = normalizeId(row && (row.target_id || row.sale_id || row.flow_settlement_id))
		const allocateKind = normalizeAllocateKind(row && row.allocate_kind, 'receipt')
		const amountRaw = toNumber(row && row.allocate_amount, 0)
		if (!targetId || amountRaw <= 0) {
			skipped += 1
			continue
		}
		const key = `${targetType}:${targetId}`
		const group = groups.get(key) || {
			target_type: targetType,
			target_id: targetId,
			receipt_amount_raw: 0,
			rounding_amount_raw: 0,
			row_count: 0
		}
		if (allocateKind === 'rounding') {
			group.rounding_amount_raw += amountRaw
		} else {
			group.receipt_amount_raw += amountRaw
		}
		group.row_count += 1
		groups.set(key, group)
	}
	return {
		groups: Array.from(groups.values()),
		skipped
	}
}

function transactionDocument(response) {
	const value = response && response.data
	if (Array.isArray(value)) return value.length === 1 ? value[0] : null
	return value && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function cashierAccountingError(message, code = 409, details = {}) {
	throw Object.assign(new Error(message), { code, details })
}

function sortAccountingScopeRows(rows = []) {
	return [...(Array.isArray(rows) ? rows : [])].sort((left, right) => {
		const leftId = normalizeId(left && left._id)
		const rightId = normalizeId(right && right._id)
		if (leftId !== rightId) return leftId < rightId ? -1 : 1
		return depositModel.digest(left).localeCompare(depositModel.digest(right))
	})
}

function cashierAccountingOperationContext(user, command = {}) {
	const actorId = normalizeId(user && user._id)
	if (!actorId) cashierAccountingError('操作人身份无效', 401)
	const action = normalizeString(command.action)
	const operationId = depositModel.operationId(command.operation_id)
	if (!action) cashierAccountingError('会计操作类型无效', 400)
	return {
		actorId,
		action,
		operationId,
		fingerprint: depositModel.digest(command),
		operationKey: depositModel.digest([
			'cashier-accounting-operation-v2',
			action,
			actorId,
			operationId
		]).slice(0, 24),
		command
	}
}

async function readCashierAccountingOperation(context) {
	if (!context || !context.operationKey) return null
	// Alipay may throw for a missing doc; a fixed-ID query proves first-operation absence.
	const saved = transactionDocument(await cashierIntakeOperations.where({ _id: context.operationKey }).limit(1).get())
	if (!saved) return null
	if (
		normalizeId(saved.actor_id) !== context.actorId ||
		normalizeString(saved.operation_id) !== context.operationId ||
		normalizeString(saved.command && saved.command.action) !== context.action ||
		saved.fingerprint !== context.fingerprint
	) {
		cashierAccountingError('该操作号已用于不同的会计分配内容，请查询原结果')
	}
	if (!saved.result || typeof saved.result !== 'object') cashierAccountingError('原会计分配结果不完整，请人工核对')
	return saved
}

function cashierReceiptUpdateCommand(data = {}, operationId) {
	const targets = data.allocation_targets ?? data.allocationTargets
	return {
		action: 'reallocate_receipt',
		customer_id: normalizeId(data.customer_id || data.customerId),
		receipt_id: normalizeId(data.receipt_id || data.receiptId || data._id),
		operation_id: operationId,
		amount: normalizeString(data.amount),
		rounding_amount: normalizeString(data.rounding_amount ?? data.roundingAmount),
		biz_date: normalizeString(data.biz_date || data.bizDate),
		payment_method: normalizeString(data.payment_method || data.paymentMethod).toLowerCase(),
		note: normalizeString(data.note),
		allocation_mode: normalizeString(data.allocation_mode || data.allocationMode).toLowerCase(),
		allocation_start_date: normalizeDate(data.allocation_start_date || data.allocationStartDate),
		allocation_end_date: normalizeDate(data.allocation_end_date || data.allocationEndDate),
		allocation_targets: normalizeAllocationTargets(Array.isArray(targets) ? targets : []),
		source_type: normalizeString(data.source_type || data.sourceType),
		source_id: normalizeId(data.source_id ?? data.sourceId),
		entry_kind: normalizeString(data.entry_kind || data.entryKind)
	}
}

function cashierAccountingIdempotentResponse(saved, message, extra = {}) {
	return {
		code: 0,
		msg: message,
		data: { ...saved.result, idempotent: true, ...extra }
	}
}

function cashierMarkerScopeHash(scope = {}) {
	return depositModel.digest({
		customer: scope.customer || null,
		receipt: scope.receipt || null,
		allocation_rows: sortAccountingScopeRows(scope.allocationRows),
		adjustments: sortAccountingScopeRows(scope.adjustmentRows),
		references: sortAccountingScopeRows(scope.referenceRows),
		source_evidence: scope.sourceEvidence || null
	})
}

function cashierAccountingScopeHash(scope = {}) {
	return depositModel.digest({
		customer: scope.customer || null,
		receipt: scope.receipt || null,
		sales: sortAccountingScopeRows(scope.saleDocs),
		flow_settlements: sortAccountingScopeRows(scope.flowDocs),
		opening_debts: sortAccountingScopeRows(scope.openingDebtDocs),
		receipts: sortAccountingScopeRows(scope.receiptDocs),
		allocations: sortAccountingScopeRows(scope.allocationDocs),
		adjustments: sortAccountingScopeRows(scope.adjustmentRows),
		references: sortAccountingScopeRows(scope.referenceRows),
		source_evidence: scope.sourceEvidence || null
	})
}

async function readCashierReceiptMarkerScope(customerId, receiptId) {
	const normalizedCustomerId = normalizeId(customerId)
	const normalizedReceiptId = normalizeId(receiptId)
	const [customerRes, receiptLinks] = await Promise.all([
		customers.doc(normalizedCustomerId).get(),
		depositTransactionLocal.readReceiptScope(db, normalizedCustomerId, normalizedReceiptId)
	])
	return {
		customer: transactionDocument(customerRes),
		receipt: receiptLinks.receipt || null,
		allocationRows: sortAccountingScopeRows(receiptLinks.allocations),
		adjustmentRows: sortAccountingScopeRows(receiptLinks.adjustments),
		referenceRows: sortAccountingScopeRows(receiptLinks.references),
		sourceEvidence: receiptLinks.source_evidence || null
	}
}

async function readCashierReceiptAccountingScope(customerId, receiptId) {
	const normalizedCustomerId = normalizeId(customerId)
	const normalizedReceiptId = normalizeId(receiptId)
	const [customerRes, receiptLinks, saleDocs, flowDocs, openingDebtDocs] = await Promise.all([
		customers.doc(normalizedCustomerId).get(),
		depositTransactionLocal.readReceiptScope(db, normalizedCustomerId, normalizedReceiptId),
		listCustomerSales(normalizedCustomerId),
		listCustomerFlowSettlements(normalizedCustomerId),
		listCustomerOpeningDebts(normalizedCustomerId)
	])
	return {
		customer: transactionDocument(customerRes),
		receipt: receiptLinks.receipt || null,
		saleDocs: sortAccountingScopeRows(saleDocs),
		flowDocs: sortAccountingScopeRows(flowDocs),
		openingDebtDocs: sortAccountingScopeRows(openingDebtDocs),
		receiptDocs: sortAccountingScopeRows(receiptLinks.receipts),
		allocationDocs: sortAccountingScopeRows(receiptLinks.allocations),
		adjustmentRows: sortAccountingScopeRows(receiptLinks.adjustments),
		referenceRows: sortAccountingScopeRows(receiptLinks.references),
		sourceEvidence: receiptLinks.source_evidence || null
	}
}

function assertCashierScopeIdentity(scope, customerId, receiptId) {
	const normalizedCustomerId = normalizeId(customerId)
	const normalizedReceiptId = normalizeId(receiptId)
	if (!scope.customer || normalizeId(scope.customer._id) !== normalizedCustomerId) cashierAccountingError('客户账务原值不存在，请重新查询', 404)
	if (!scope.receipt || normalizeId(scope.receipt._id) !== normalizedReceiptId) cashierAccountingError('收款单不存在', 404)
	if (normalizeId(scope.receipt.customer_id) !== normalizedCustomerId) cashierAccountingError('收款单不属于该客户', 400)
	if (!isCashierReceiptSourceType(scope.receipt.source_type)) cashierAccountingError('该收款单不是出纳到账来源', 400)
	if (normalizeString(scope.receipt.status) !== 'posted') cashierAccountingError('仅支持处理已入账的出纳到账收款单', 400)
}

function assertCashierScopeDependencies(scope, { allowedPendingAdjustmentId = '' } = {}) {
	const customerId = normalizeId(scope.customer && scope.customer._id)
	const receiptId = normalizeId(scope.receipt && scope.receipt._id)
	for (const row of scope.allocationRows || scope.allocationDocs || []) {
		if (normalizeId(row && row.receipt_id) !== receiptId || normalizeId(row && row.customer_id) !== customerId) {
			cashierAccountingError('发现跨客户或归属异常的反向分配，未执行处理')
		}
	}
	if ((scope.referenceRows || []).length) cashierAccountingError('该到账收款已有退款或下游收款关联，不能直接调整分配')
	const allowedId = normalizeId(allowedPendingAdjustmentId)
	const foreignPending = (scope.adjustmentRows || []).find((row) =>
		normalizeString(row && row.status) === 'pending' && normalizeId(row && row._id) !== allowedId
	)
	if (foreignPending) cashierAccountingError('该到账收款存在另一条待处理整单调整，请先核对')
}

function assertMutationCount(result, field, message) {
	if (result && result[field] !== undefined && Number(result[field]) !== 1) cashierAccountingError(message)
}

async function verifyTransactionDocument(transaction, table, original, message) {
	if (!original || !normalizeId(original._id)) cashierAccountingError(message)
	let current = null
	try {
		current = transactionDocument(await transaction.collection(table).doc(normalizeId(original._id)).get())
	} catch (_) {
		cashierAccountingError(message)
	}
	if (!current || depositModel.digest(current) !== depositModel.digest(original)) cashierAccountingError(message)
	return current
}

async function runTransactionBatches(items, within, label, action, size = 10) {
	const rows = Array.isArray(items) ? items : Array.from(items || [])
	const batchSize = Math.max(1, Math.floor(toNumber(size, 10)))
	for (let index = 0; index < rows.length; index += batchSize) {
		const batch = rows.slice(index, index + batchSize)
		await within(label, () => Promise.all(batch.map((item) => action(item))))
	}
}

function receiptAdjustmentAllocationRows(snapshot = {}) {
	return sortAccountingScopeRows(Array.isArray(snapshot && snapshot.allocation_rows) ? snapshot.allocation_rows : [])
}

async function updateCashierReceiptAdjustmentMarkerAtomic({
	customerId,
	receiptId,
	expectedScope,
	receiptPatch,
	requestId,
	pendingCollectionRow = null,
	pendingCollectionPatch = null
}) {
	if (typeof db.startTransaction !== 'function') cashierAccountingError('当前数据库不支持事务，未修改出纳到账收款单', 503)
	const expectedHash = cashierMarkerScopeHash(expectedScope)
	const transaction = await db.startTransaction()
	const startedAt = Date.now()
	const deadline = startedAt + 8500
	let commitAttempted = false
	let stage = '开始事务'
	const within = async (label, action) => {
		stage = label
		if (Date.now() >= deadline) cashierAccountingError('收款调整事务预算不足，请刷新后重试')
		return action()
	}
	try {
		await within('核对客户原值', () => verifyTransactionDocument(transaction, 'crm_customers', expectedScope.customer, '客户账务已变化，请重新查询'))
		await within('核对收款单原值', () => verifyTransactionDocument(transaction, 'crm_customer_receipts', expectedScope.receipt, '出纳到账收款单已变化，请重新查询'))
		await runTransactionBatches(expectedScope.allocationRows, within, '核对分配原值', (row) =>
			verifyTransactionDocument(transaction, 'crm_customer_allocations', row, '收款分配已变化，请重新查询'))
		if (pendingCollectionRow) {
			const { storage, ...storedPending } = pendingCollectionRow
			void storage
			await within('核对调整记录', () => verifyTransactionDocument(transaction, 'crm_customer_receipt_adjustments', storedPending, '整单调整状态已变化，请重新查询'))
		}
		const now = Date.now()
		const customerUpdate = await within('锁定客户账务', () => transaction.collection('crm_customers').doc(normalizeId(customerId)).update({
			receipt_allocation_revision: requestId,
			updated_at: now
		}))
		assertMutationCount(customerUpdate, 'updated', '客户账务锁定失败，请重新查询')
		const receiptUpdate = await within('更新整单调整状态', () => transaction.collection('crm_customer_receipts').doc(normalizeId(receiptId)).update(receiptPatch))
		assertMutationCount(receiptUpdate, 'updated', '出纳到账收款单原值保护失败，请重新查询')
		if (pendingCollectionRow && pendingCollectionPatch) {
			const pendingUpdate = await within('更新旧调整记录', () => transaction.collection('crm_customer_receipt_adjustments').doc(normalizeId(pendingCollectionRow._id)).update(pendingCollectionPatch))
			assertMutationCount(pendingUpdate, 'updated', '整单调整记录原值保护失败，请重新查询')
		}
		const outside = await within('复核调整范围', () => readCashierReceiptMarkerScope(customerId, receiptId))
		if (cashierMarkerScopeHash(outside) !== expectedHash) cashierAccountingError('调整期间收款或分配范围已变化，请重新查询')
		await within('提交整单调整状态', async () => {
			commitAttempted = true
			await transaction.commit()
		})
		return { committed: true, transaction_ms: Date.now() - startedAt }
	} catch (error) {
		await transaction.rollback().catch(() => {})
		if (commitAttempted) {
			error.message = '提交结果待查询，请刷新收款单核对后再操作：' + (error.message || '提交状态未知')
			error.details = { ...(error.details || {}), commit_status_unknown: true }
		} else if (stage && error && error.message && !error.message.startsWith(stage)) {
			error.message = `${stage}：${error.message}`
		}
		throw error
	}
}

function buildCashierTargetMaps(scope = {}) {
	return {
		sales: new Map((scope.saleDocs || []).map((doc) => [normalizeId(doc && doc._id), { ...(doc || {}) }])),
		flows: new Map((scope.flowDocs || []).map((doc) => [normalizeId(doc && doc._id), { ...(doc || {}) }])),
		debts: new Map((scope.openingDebtDocs || []).map((doc) => [normalizeId(doc && doc._id), { ...(doc || {}) }]))
	}
}

function targetMapDocument(targetMaps, targetType, targetId) {
	if (targetType === 'flow_settlement') return targetMaps.flows.get(targetId) || null
	if (targetType === 'opening_debt' || targetType === 'other_fee' || targetType === 'balance_adjustment') return targetMaps.debts.get(targetId) || null
	return targetMaps.sales.get(targetId) || null
}

function assertMoneyEqual(left, right, scale, message) {
	if (Math.abs(fixByScale(toNumber(left, 0) - toNumber(right, 0), scale)) > moneyEpsilon(scale)) cashierAccountingError(message)
}

function requireAccountingAmount(value, label, { positive = false } = {}) {
	if (value == null || value === '' || (typeof value !== 'number' && typeof value !== 'string')) cashierAccountingError(`${label}缺失或格式无效，未执行调整`)
	const amount = Number(value)
	if (!Number.isFinite(amount) || amount < 0 || (positive && !(amount > 0))) cashierAccountingError(`${label}缺失或格式无效，未执行调整`)
	return amount
}

function projectCashierReceiptRollback({ scope, targetMaps, allocationRows, receiptDoc }) {
	const customerId = normalizeId(scope.customer && scope.customer._id)
	const receiptId = normalizeId(receiptDoc && receiptDoc._id)
	const moneyScale = resolveCustomerMoneyScale(scope.customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const rows = Array.isArray(allocationRows) ? allocationRows : []
	const receiptAmount = fixMoney(requireAccountingAmount(receiptDoc && receiptDoc.amount, '收款金额', { positive: true }))
	const receiptAllocated = fixMoney(requireAccountingAmount(receiptDoc && receiptDoc.allocated_amount, '收款已分配金额'))
	const receiptUnallocated = fixMoney(requireAccountingAmount(receiptDoc && receiptDoc.unallocated_amount, '收款待分配金额'))
	const receiptRounding = fixMoney(requireAccountingAmount(receiptDoc && receiptDoc.rounding_amount, '收款抹零金额'))
	const receiptRoundingAllocated = fixMoney(requireAccountingAmount(receiptDoc && receiptDoc.rounding_allocated_amount, '收款已分配抹零金额'))
	assertMoneyEqual(receiptAllocated + receiptUnallocated, receiptAmount, moneyScale, '收款金额与已分配、待分配合计不一致，未执行调整')
	if (receiptRoundingAllocated - receiptRounding > moneyEpsilon(moneyScale)) cashierAccountingError('收款已分配抹零超过抹零金额，未执行调整')
	for (const row of rows) {
		if (!normalizeId(row && row._id)) cashierAccountingError('收款分配缺少固定编号，未执行调整')
		if (normalizeId(row && row.customer_id) !== customerId || normalizeId(row && row.receipt_id) !== receiptId) cashierAccountingError('收款分配归属不一致，未执行调整')
		requireAccountingAmount(row && row.allocate_amount, '收款分配金额', { positive: true })
	}
	const grouped = buildReceiptRollbackTargetGroups(rows)
	if (grouped.skipped) cashierAccountingError('收款分配存在无效金额或目标，未执行调整')
	const receiptRowTotal = fixMoney(rows.reduce((sum, row) => normalizeAllocateKind(row && row.allocate_kind, 'receipt') === 'receipt'
		? sum + toNumber(row && row.allocate_amount, 0)
		: sum, 0))
	const roundingRowTotal = fixMoney(rows.reduce((sum, row) => normalizeAllocateKind(row && row.allocate_kind, 'receipt') === 'rounding'
		? sum + toNumber(row && row.allocate_amount, 0)
		: sum, 0))
	assertMoneyEqual(receiptRowTotal, receiptAllocated, moneyScale, '收款单已分配金额与分配明细不一致，未执行调整')
	assertMoneyEqual(roundingRowTotal, receiptRoundingAllocated, moneyScale, '收款单抹零金额与分配明细不一致，未执行调整')

	const touched = new Set()
	let rollbackTotal = 0
	for (const group of grouped.groups) {
		const targetType = normalizeReceivableTargetType(group.target_type)
		const targetId = normalizeId(group.target_id)
		const doc = targetMapDocument(targetMaps, targetType, targetId)
		if (!doc || normalizeId(doc.customer_id) !== customerId) cashierAccountingError('原分配目标不存在或归属已变化，未执行调整')
		if ((targetType === 'flow_settlement' || targetType === 'opening_debt' || targetType === 'other_fee' || targetType === 'balance_adjustment') && normalizeString(doc.status) !== 'posted') {
			cashierAccountingError('原分配目标状态已变化，未执行调整')
		}
		requireAccountingAmount(doc.amount_received, '原分配目标已收金额')
		requireAccountingAmount(doc.receipt_rounding_amount ?? 0, '原分配目标已分配抹零')
		const scale = targetType === 'flow_settlement' ? 3
			: targetType === 'sale' ? 2
				: resolveOpeningDebtMoneyScale(doc, moneyScale)
		const fixTarget = (value) => fixByScale(value, scale)
		const snapshot = targetType === 'flow_settlement'
			? computeFlowSettlementSnapshot(doc)
			: targetType === 'sale'
				? computeSaleSnapshot(doc)
				: computeOpeningDebtSnapshot(doc, scale)
		const receiptAmount = fixTarget(group.receipt_amount_raw)
		const roundingAmount = fixTarget(group.rounding_amount_raw)
		if (receiptAmount - snapshot.amount_received > moneyEpsilon(scale) || roundingAmount - snapshot.receipt_rounding_amount > moneyEpsilon(scale)) {
			cashierAccountingError('原分配目标已收金额不足以完整回滚，未执行调整')
		}
		const nextAmountReceived = fixTarget(snapshot.amount_received - receiptAmount)
		const nextReceiptRounding = fixTarget(snapshot.receipt_rounding_amount - roundingAmount)
		const nextPaidTotal = fixTarget(nextAmountReceived + nextReceiptRounding)
		if (targetType === 'flow_settlement') {
			doc.amount_received = nextAmountReceived
			doc.receipt_rounding_amount = nextReceiptRounding
			doc.payment_status = resolvePaymentStatusByAmount(snapshot.should_receive, nextPaidTotal, 3)
		} else if (targetType === 'sale') {
			doc.amount_received = nextAmountReceived
			doc.receipt_rounding_amount = nextReceiptRounding
			doc.payment_status = resolvePaymentStatusByAmount(snapshot.should_receive_effective, nextPaidTotal, 2)
		} else {
			doc.amount_received = nextAmountReceived
			doc.receipt_rounding_amount = nextReceiptRounding
			doc.outstanding = fixTarget(Math.max(snapshot.should_receive_effective - nextPaidTotal, 0))
			doc.payment_status = resolvePaymentStatusByAmount(snapshot.should_receive_effective, nextPaidTotal, scale)
		}
		touched.add(`${targetType}:${targetId}`)
		rollbackTotal = fix3(rollbackTotal + receiptAmount + roundingAmount)
	}
	return { rows: rows.length, rollback_total: rollbackTotal, touched }
}

function buildCashierReceiptPlanFromProjectedTargets(customer, targetMaps, amount, roundingAmount, allocation = {}) {
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const cashAmount = fixMoney(toNumber(amount, 0))
	const rounding = fixMoney(toNumber(roundingAmount, 0))
	if (cashAmount < 0) return { ok: false, code: 400, msg: '收款金额不能小于0' }
	if (rounding < 0) return { ok: false, code: 400, msg: '抹零金额不能小于0' }
	if (!(cashAmount > 0 || rounding > 0)) return { ok: false, code: 400, msg: '收款金额和抹零金额不能同时为0' }
	const mode = normalizeAllocationMode(allocation.allocation_mode, 'period')
	const startDate = normalizeDate(allocation.allocation_start_date)
	const endDate = normalizeDate(allocation.allocation_end_date)
	const targets = normalizeAllocationTargets(allocation.allocation_targets || [])
	if (mode === 'period' && (!startDate || !endDate || startDate > endDate)) return { ok: false, code: 400, msg: '分配日期范围无效' }
	if (mode === 'checked' && !targets.length) return { ok: false, code: 400, msg: '请先勾选至少一条待分配单据' }
	const targetKeys = new Set(targets.map((item) => `${normalizeReceivableTargetType(item.target_type)}:${normalizeId(item.target_id)}`))
	const receivableRows = buildReceivableTargetRows({
		saleDocs: Array.from(targetMaps.sales.values()),
		flowDocs: Array.from(targetMaps.flows.values()),
		openingDebtDocs: Array.from(targetMaps.debts.values()),
		moneyScale
	})
	const outstandingRows = receivableRows
		.filter((row) => {
			if (!(row.outstanding > 0)) return false
			if (mode === 'checked') return targetKeys.has(`${normalizeReceivableTargetType(row.target_type)}:${normalizeId(row.target_id)}`)
			const date = normalizeDate(row.target_date)
			return Boolean(date && date >= startDate && date <= endDate)
		})
		.sort((left, right) => left.target_date === right.target_date
			? normalizeId(left.target_id).localeCompare(normalizeId(right.target_id))
			: normalizeDate(left.target_date).localeCompare(normalizeDate(right.target_date)))
	const combinedAmount = fixMoney(cashAmount + rounding)
	let remaining = combinedAmount
	const allocationsPlan = []
	for (const row of outstandingRows) {
		if (remaining <= 0) break
		const amountUse = fixMoney(Math.min(toNumber(row.outstanding, 0), remaining))
		if (!(amountUse > 0)) continue
		allocationsPlan.push({
			target_type: row.target_type,
			target_id: row.target_id,
			target_title: row.target_title,
			sale_id: row.sale_id,
			sale_date: row.target_date,
			should_receive: row.should_receive,
			amount_received: row.amount_received,
			outstanding_before: row.outstanding,
			allocate_amount: amountUse,
			outstanding_after: fixMoney(row.outstanding - amountUse)
		})
		remaining = fixMoney(remaining - amountUse)
	}
	const basePlan = {
		ok: true,
		customer_id: normalizeId(customer && customer._id),
		customer_name: normalizeString(customer && customer.name),
		money_scale: moneyScale,
		amount: combinedAmount,
		allocation_mode: mode,
		allocation_start_date: mode === 'period' ? startDate : '',
		allocation_end_date: mode === 'period' ? endDate : '',
		allocation_targets: targets,
		allocations: allocationsPlan
	}
	const split = splitReceiptAndRoundingAllocations(basePlan, cashAmount, rounding, moneyScale)
	if (rounding > 0 && split.rounding_allocated_total < rounding) return { ok: false, code: 400, msg: '抹零金额超过可冲销欠款' }
	return {
		...basePlan,
		amount: cashAmount,
		rounding_amount: rounding,
		total_amount: combinedAmount,
		allocations: split.merged_allocations,
		allocations_receipt: split.receipt_allocations,
		allocations_rounding: split.rounding_allocations,
		allocated_total: fixMoney(split.receipt_allocated_total + split.rounding_allocated_total),
		receipt_allocated_total: split.receipt_allocated_total,
		rounding_allocated_total: split.rounding_allocated_total,
		prepay_amount: split.prepay_amount
	}
}

function projectCashierReceiptPlan({ user, requestId, scope, targetMaps, receiptDoc, plan, allocationNote = '' }) {
	const customer = scope.customer
	const customerId = normalizeId(customer && customer._id)
	const receiptId = normalizeId(receiptDoc && receiptDoc._id)
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const normalizedMode = normalizeAllocationMode(plan && plan.allocation_mode, 'period')
	const normalizedTargets = normalizeAllocationTargets(plan && plan.allocation_targets)
	const receiptSourceType = normalizeString(receiptDoc && receiptDoc.source_type)
	const receiptEntryKind = normalizeEntryKind(receiptDoc && receiptDoc.entry_kind, 'prepay')
	const newAllocationRows = []
	const touched = new Set()
	let receiptAllocatedTotal = 0
	let roundingAllocatedTotal = 0
	let seq = 1
	for (const item of resolvePlanAllocationItems(plan)) {
		const targetType = normalizeReceivableTargetType(item && item.target_type)
		const targetId = normalizeId(item && (item.target_id || item.sale_id))
		const allocateKind = normalizeAllocateKind(item && item.allocate_kind, 'receipt')
		if (!targetId) cashierAccountingError('新分配目标编号无效，未执行调整')
		const doc = targetMapDocument(targetMaps, targetType, targetId)
		if (!doc || normalizeId(doc.customer_id) !== customerId) cashierAccountingError('新分配目标不存在或归属已变化，未执行调整')
		if ((targetType === 'flow_settlement' || targetType === 'opening_debt' || targetType === 'other_fee' || targetType === 'balance_adjustment') && normalizeString(doc.status) !== 'posted') {
			cashierAccountingError('新分配目标状态已变化，未执行调整')
		}
		const scale = targetType === 'flow_settlement' ? 3
			: targetType === 'sale' ? 2
				: resolveOpeningDebtMoneyScale(doc, moneyScale)
		const fixTarget = (value) => fixByScale(value, scale)
		const snapshot = targetType === 'flow_settlement'
			? computeFlowSettlementSnapshot(doc)
			: targetType === 'sale'
				? computeSaleSnapshot(doc)
				: computeOpeningDebtSnapshot(doc, scale)
		const requested = fixTarget(toNumber(item && item.allocate_amount, 0))
		if (!(requested > 0) || requested - snapshot.outstanding > moneyEpsilon(scale)) cashierAccountingError('新分配金额超过目标可冲销欠款，未执行调整')
		const nextAmountReceived = allocateKind === 'receipt' ? fixTarget(snapshot.amount_received + requested) : snapshot.amount_received
		const nextReceiptRounding = allocateKind === 'rounding' ? fixTarget(snapshot.receipt_rounding_amount + requested) : snapshot.receipt_rounding_amount
		const nextPaidTotal = fixTarget(nextAmountReceived + nextReceiptRounding)
		if (targetType === 'flow_settlement') {
			doc.amount_received = nextAmountReceived
			doc.receipt_rounding_amount = nextReceiptRounding
			doc.payment_status = resolvePaymentStatusByAmount(snapshot.should_receive, nextPaidTotal, 3)
		} else if (targetType === 'sale') {
			doc.amount_received = nextAmountReceived
			doc.receipt_rounding_amount = nextReceiptRounding
			doc.payment_status = resolvePaymentStatusByAmount(snapshot.should_receive_effective, nextPaidTotal, 2)
		} else {
			doc.amount_received = nextAmountReceived
			doc.receipt_rounding_amount = nextReceiptRounding
			doc.outstanding = fixTarget(Math.max(snapshot.should_receive_effective - nextPaidTotal, 0))
			doc.payment_status = resolvePaymentStatusByAmount(snapshot.should_receive_effective, nextPaidTotal, scale)
		}
		const targetDate = normalizeString(targetType === 'sale' ? doc.date : doc.biz_date)
		const targetTitle = normalizeString(item && item.target_title) || (targetType === 'sale'
			? `销售单 ${targetDate} / ${targetId.slice(-6)}`
			: targetType === 'flow_settlement'
				? `流量结算 ${targetDate} / ${targetId.slice(-6)}`
				: buildOpeningDebtTargetTitle({ entryType: targetType, bizDate: targetDate, targetId }))
		newAllocationRows.push({
			receipt_id: receiptId,
			customer_id: customerId,
			customer_name: normalizeString(customer && customer.name),
			sale_id: targetId,
			sale_date: targetDate,
			flow_settlement_id: targetType === 'flow_settlement' ? targetId : null,
			target_type: targetType,
			target_id: targetId,
			target_title: targetTitle,
			biz_date: normalizeDate(receiptDoc && receiptDoc.biz_date),
			allocate_kind: allocateKind,
			allocate_amount: requested,
			seq,
			note: normalizeString(allocationNote),
			receipt_source_type: receiptSourceType,
			receipt_entry_kind: receiptEntryKind,
			receipt_biz_date: normalizeDate(receiptDoc && receiptDoc.biz_date),
			allocation_mode: normalizedMode,
			allocation_start_date: normalizeDate(plan && plan.allocation_start_date),
			allocation_end_date: normalizeDate(plan && plan.allocation_end_date),
			allocation_targets: normalizedTargets,
			source_type: receiptSourceType,
			source_id: normalizeId(receiptDoc && receiptDoc.source_id) || null,
			request_id: requestId,
			created_at: Date.now(),
			created_by: normalizeId(user && user._id) || null,
			created_by_name: normalizeString(user && user.username)
		})
		seq += 1
		touched.add(`${targetType}:${targetId}`)
		if (allocateKind === 'rounding') roundingAllocatedTotal = fixMoney(roundingAllocatedTotal + requested)
		else receiptAllocatedTotal = fixMoney(receiptAllocatedTotal + requested)
	}
	assertMoneyEqual(receiptAllocatedTotal, plan && plan.receipt_allocated_total, moneyScale, '新分配现金合计未完整应用，未执行调整')
	assertMoneyEqual(roundingAllocatedTotal, plan && plan.rounding_allocated_total, moneyScale, '新分配抹零合计未完整应用，未执行调整')
	return {
		newAllocationRows,
		touched,
		receipt_allocated_total: receiptAllocatedTotal,
		rounding_allocated_total: roundingAllocatedTotal,
		allocated_total: fixMoney(receiptAllocatedTotal + roundingAllocatedTotal),
		prepay_amount: fixMoney(toNumber(receiptDoc && receiptDoc.amount, 0) - receiptAllocatedTotal)
	}
}

function buildCashierCustomerBalancePatch(customer, targetMaps, receiptDocs, projectedReceipt, requestId, now) {
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const projectedReceipts = sortAccountingScopeRows((receiptDocs || []).map((row) => normalizeId(row && row._id) === normalizeId(projectedReceipt && projectedReceipt._id)
		? { ...row, ...projectedReceipt }
		: row))
	if (!projectedReceipts.some((row) => normalizeId(row && row._id) === normalizeId(projectedReceipt && projectedReceipt._id))) cashierAccountingError('客户收款范围不完整，未执行调整')
	const prepay = depositTransactionLocal.prepayPatch(projectedReceipts)
	const receivable = fixMoney([
		...Array.from(targetMaps.sales.values()).map((doc) => computeSaleSnapshot(doc).outstanding),
		...Array.from(targetMaps.flows.values()).map((doc) => computeFlowSettlementSnapshot(doc).outstanding),
		...Array.from(targetMaps.debts.values()).map((doc) => computeOpeningDebtSnapshot(doc, resolveOpeningDebtMoneyScale(doc, moneyScale)).outstanding)
	].reduce((sum, amount) => sum + toNumber(amount, 0), 0))
	return {
		...prepay,
		receivable_balance: receivable,
		net_balance: fixMoney(receivable - toNumber(prepay.prepay_balance, 0)),
		receipt_allocation_revision: requestId,
		updated_at: now
	}
}

// Both adjustments preserve the existing gas revenue and original cash caches.
function buildAdjustmentBalancePatch(scope, { operationId, now }) {
	const scale = resolveCustomerMoneyScale(scope.customer)
	const prepay = depositTransactionLocal.prepayPatch(scope.receipts.filter(row => row.status === 'posted'))
	const receivable = sumMoneyByScale([
		...scope.sales.map(row => computeSaleSnapshot(row).outstanding),
		...scope.flows.filter(row => row.status === 'posted').map(row => computeFlowSettlementSnapshot(row).outstanding),
		...scope.debts.filter(row => row.status === 'posted').map(row => computeOpeningDebtSnapshot(row, resolveOpeningDebtMoneyScale(row, scale)).outstanding)
	], scale)
	return { ...prepay, receivable_balance: receivable, net_balance: fixByScale(receivable - prepay.prepay_balance, scale),
		receipt_allocation_revision: operationId, updated_at: now }
}

function targetTableName(targetType) {
	if (targetType === 'flow_settlement') return 'crm_customer_flow_settlements'
	if (targetType === 'opening_debt' || targetType === 'other_fee' || targetType === 'balance_adjustment') return 'crm_customer_opening_debts'
	return 'crm_sale_records'
}

function targetAccountingPatch(targetType, doc, now) {
	const patch = {
		amount_received: doc.amount_received,
		receipt_rounding_amount: doc.receipt_rounding_amount,
		payment_status: doc.payment_status,
		updated_at: now
	}
	if (targetType === 'opening_debt' || targetType === 'other_fee' || targetType === 'balance_adjustment') patch.outstanding = doc.outstanding
	return patch
}

async function executeCashierReceiptAllocationMutation({
	user,
	requestId,
	scope,
	targetMaps,
	touchedTargetKeys,
	oldAllocationRows,
	newAllocationRows,
	projectedReceipt,
	receiptPatch,
	pendingCollectionRow = null,
	pendingCollectionPatch = null,
	operationRow = null
}) {
	if (typeof db.startTransaction !== 'function') cashierAccountingError('当前数据库不支持事务，未修改出纳到账收款单', 503)
	const expectedHash = cashierAccountingScopeHash(scope)
	const originalsByTarget = new Map()
	const originalTargetMaps = buildCashierTargetMaps(scope)
	for (const targetKey of touchedTargetKeys) {
		const splitAt = targetKey.indexOf(':')
		const targetType = targetKey.slice(0, splitAt)
		const targetId = targetKey.slice(splitAt + 1)
		const original = targetMapDocument(originalTargetMaps, targetType, targetId)
		if (!original) cashierAccountingError('分配目标原值范围不完整，未执行调整')
		originalsByTarget.set(targetKey, original)
	}
	const customerPatch = buildCashierCustomerBalancePatch(scope.customer, targetMaps, scope.receiptDocs, projectedReceipt, requestId, Date.now())
	const transaction = await db.startTransaction()
	const startedAt = Date.now()
	const deadline = startedAt + 8500
	let commitAttempted = false
	let stage = '开始事务'
	const within = async (label, action) => {
		stage = label
		if (Date.now() >= deadline) cashierAccountingError('收款分配事务预算不足，请保留当前页面并刷新后核对')
		return action()
	}
	try {
		await within('核对客户原值', () => verifyTransactionDocument(transaction, 'crm_customers', scope.customer, '客户账务已变化，请重新查询'))
		await within('核对收款单原值', () => verifyTransactionDocument(transaction, 'crm_customer_receipts', scope.receipt, '出纳到账收款单已变化，请重新查询'))
		await runTransactionBatches(oldAllocationRows, within, '核对旧分配原值', (row) =>
			verifyTransactionDocument(transaction, 'crm_customer_allocations', row, '原收款分配已变化，请重新查询'))
		await runTransactionBatches(Array.from(originalsByTarget.entries()), within, '核对分配目标原值', ([targetKey, original]) => {
			const targetType = targetKey.slice(0, targetKey.indexOf(':'))
			return verifyTransactionDocument(transaction, targetTableName(targetType), original, '分配目标原值已变化，请重新查询')
		})
		if (pendingCollectionRow) {
			const { storage, ...storedPending } = pendingCollectionRow
			void storage
			await within('核对调整记录', () => verifyTransactionDocument(transaction, 'crm_customer_receipt_adjustments', storedPending, '整单调整记录已变化，请重新查询'))
		}
		const customerUpdate = await within('更新客户余额与互斥锁', () => transaction.collection('crm_customers').doc(normalizeId(scope.customer._id)).update(customerPatch))
		assertMutationCount(customerUpdate, 'updated', '客户余额原值保护失败，请重新查询')
		const now = Date.now()
		await runTransactionBatches(Array.from(touchedTargetKeys), within, '更新分配目标', async (targetKey) => {
			const splitAt = targetKey.indexOf(':')
			const targetType = targetKey.slice(0, splitAt)
			const targetId = targetKey.slice(splitAt + 1)
			const projected = targetMapDocument(targetMaps, targetType, targetId)
			const result = await transaction.collection(targetTableName(targetType)).doc(targetId).update(targetAccountingPatch(targetType, projected, now))
			assertMutationCount(result, 'updated', '分配目标原值保护失败，请重新查询')
		})
		await runTransactionBatches(oldAllocationRows, within, '删除旧分配明细', async (row) => {
			const result = await transaction.collection('crm_customer_allocations').doc(normalizeId(row._id)).remove()
			assertMutationCount(result, 'deleted', '旧分配明细原值保护失败，请重新查询')
		})
		await runTransactionBatches(newAllocationRows, within, '写入新分配明细', (row) => transaction.collection('crm_customer_allocations').add(row))
		const receiptUpdate = await within('更新出纳到账收款单', () => transaction.collection('crm_customer_receipts').doc(normalizeId(scope.receipt._id)).update(receiptPatch))
		assertMutationCount(receiptUpdate, 'updated', '出纳到账收款单原值保护失败，请重新查询')
		if (pendingCollectionRow && pendingCollectionPatch) {
			const pendingUpdate = await within('完成旧调整记录', () => transaction.collection('crm_customer_receipt_adjustments').doc(normalizeId(pendingCollectionRow._id)).update(pendingCollectionPatch))
			assertMutationCount(pendingUpdate, 'updated', '整单调整记录原值保护失败，请重新查询')
		}
		if (operationRow) await within('写入会计操作凭据', () => transaction.collection('crm_cashier_intake_operations').add(operationRow))
		const outside = await within('复核完整账务范围', () => readCashierReceiptAccountingScope(scope.customer._id, scope.receipt._id))
		if (cashierAccountingScopeHash(outside) !== expectedHash) cashierAccountingError('提交期间客户账务范围已变化，请重新查询')
		await within('提交收款分配事务', async () => {
			commitAttempted = true
			await transaction.commit()
		})
		return {
			committed: true,
			transaction_ms: Date.now() - startedAt,
			balances: buildCustomerBalanceSnapshot({ ...scope.customer, ...customerPatch })
		}
	} catch (error) {
		await transaction.rollback().catch(() => {})
		if (commitAttempted) {
			error.message = '事务可能已提交，请保留同一操作号或刷新收款单核对，勿重复处理：' + (error.message || '提交状态未知')
			error.details = { ...(error.details || {}), commit_status_unknown: true }
		} else if (stage && error && error.message && !error.message.startsWith(stage)) {
			error.message = `${stage}：${error.message}`
		}
		throw error
	}
}

function receiptAdjustmentIntegrityError(message) {
	throw Object.assign(new Error(message), { code: 'RECEIPT_ADJUSTMENT_INTEGRITY' })
}

function requireReceiptAdjustmentAmount(value, label, positive = false) {
	if ((typeof value !== 'number' && typeof value !== 'string') || value === '' ||
		!Number.isFinite(Number(value)) || Number(value) < 0 || (positive && !(Number(value) > 0))) {
		receiptAdjustmentIntegrityError(`${label}缺失或无效，未执行调整`)
	}
	return Number(value)
}

async function rollbackReceiptAllocations({ customerId, receiptId, allocationRows = null }) {
	const rows = Array.isArray(allocationRows)
		? allocationRows
		: await listReceiptAllocationRows(receiptId, customerId)
	let rollbackTotal = 0
	const grouped = buildReceiptRollbackTargetGroups(rows)
	if (grouped.skipped) receiptAdjustmentIntegrityError('原分配存在无效目标或金额，未执行调整')
	for (const row of rows) {
		if (normalizeId(row.customer_id) !== customerId || normalizeId(row.receipt_id) !== receiptId ||
			(row.target_type && normalizeReceivableTargetType(row.target_type) !== row.target_type) ||
			(row.allocate_kind && !normalizeAllocateKind(row.allocate_kind, ''))) {
			receiptAdjustmentIntegrityError('原分配归属或类型无效，未执行调整')
		}
		requireReceiptAdjustmentAmount(row.allocate_amount, '原分配金额', true)
	}
	const saleGroups = grouped.groups.filter((item) => item.target_type === 'sale')
	const flowGroups = grouped.groups.filter((item) => item.target_type === 'flow_settlement')
	const debtGroups = grouped.groups.filter((item) => item.target_type === 'opening_debt' || item.target_type === 'other_fee' || item.target_type === 'balance_adjustment')
	const saleMap = await getDocsByIds(sales, saleGroups.map((item) => item.target_id))
	const flowMap = await getDocsByIds(flowSettlements, flowGroups.map((item) => item.target_id))
	const debtMap = await getDocsByIds(openingDebts, debtGroups.map((item) => item.target_id))
	// Validate the entire rollback before changing even the first target or deleting rows.
	for (const group of grouped.groups) {
		const type = group.target_type
		const doc = (type === 'sale' ? saleMap : type === 'flow_settlement' ? flowMap : debtMap).get(group.target_id)
		if (!doc || normalizeId(doc.customer_id) !== customerId || (type !== 'sale' && normalizeString(doc.status) !== 'posted')) {
			receiptAdjustmentIntegrityError('原分配目标不存在、归属或状态已变化，未执行调整')
		}
		const received = requireReceiptAdjustmentAmount(doc.amount_received, '原分配目标已收金额')
		const rounding = requireReceiptAdjustmentAmount(doc.receipt_rounding_amount ?? 0, '原分配目标抹零金额')
		const scale = type === 'sale' ? 2 : type === 'flow_settlement' ? 3 : resolveOpeningDebtMoneyScale(doc, 2)
		if (fixByScale(group.receipt_amount_raw - received, scale) > 0 ||
			fixByScale(group.rounding_amount_raw - rounding, scale) > 0) {
			receiptAdjustmentIntegrityError('原分配目标已收或抹零金额不足以完整回退，未执行调整')
		}
	}

	for (const group of grouped.groups) {
		const targetType = normalizeReceivableTargetType(group.target_type)
		const targetId = normalizeId(group.target_id)
		if (targetType === 'flow_settlement') {
			const flowDoc = flowMap.get(targetId) || null
			const snapshot = computeFlowSettlementSnapshot(flowDoc)
			const receiptAmount = fix3(group.receipt_amount_raw)
			const roundingAmount = fix3(group.rounding_amount_raw)
			const nextAmountReceived = fix3(Math.max(snapshot.amount_received - receiptAmount, 0))
			const nextReceiptRounding = fix3(Math.max(snapshot.receipt_rounding_amount - roundingAmount, 0))
			const nextPaidTotal = fix3(nextAmountReceived + nextReceiptRounding)
			const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive, nextPaidTotal, 3)
			const updated = await flowSettlements.doc(targetId).update({
				amount_received: nextAmountReceived,
				receipt_rounding_amount: nextReceiptRounding,
				payment_status: nextStatus,
				updated_at: Date.now()
			})
			if (!updated || updated.updated !== 1) receiptAdjustmentIntegrityError('原分配目标回退未完成，已停止删除和重分配')
			rollbackTotal = fix3(rollbackTotal + receiptAmount + roundingAmount)
			continue
		}
		if (targetType === 'opening_debt' || targetType === 'other_fee' || targetType === 'balance_adjustment') {
			const debtDoc = debtMap.get(targetId) || null
			const moneyScale = resolveOpeningDebtMoneyScale(debtDoc, 2)
			const fixMoney = (value) => fixByScale(value, moneyScale)
			const snapshot = computeOpeningDebtSnapshot(debtDoc, moneyScale)
			const receiptAmount = fixMoney(group.receipt_amount_raw)
			const roundingAmount = fixMoney(group.rounding_amount_raw)
			const nextAmountReceived = fixMoney(Math.max(snapshot.amount_received - receiptAmount, 0))
			const nextReceiptRounding = fixMoney(Math.max(snapshot.receipt_rounding_amount - roundingAmount, 0))
			const nextPaidTotal = fixMoney(nextAmountReceived + nextReceiptRounding)
			const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive_effective, nextPaidTotal, moneyScale)
			const updated = await openingDebts.doc(targetId).update({
				amount_received: nextAmountReceived,
				receipt_rounding_amount: nextReceiptRounding,
				outstanding: fixMoney(Math.max(snapshot.should_receive_effective - nextPaidTotal, 0)),
				payment_status: nextStatus,
				updated_at: Date.now()
			})
			if (!updated || updated.updated !== 1) receiptAdjustmentIntegrityError('原分配目标回退未完成，已停止删除和重分配')
			rollbackTotal = fix3(rollbackTotal + receiptAmount + roundingAmount)
			continue
		}

		const saleDoc = saleMap.get(targetId) || null
		const snapshot = computeSaleSnapshot(saleDoc)
		const receiptAmount = fix2(group.receipt_amount_raw)
		const roundingAmount = fix2(group.rounding_amount_raw)
		const nextAmountReceived = fix2(Math.max(snapshot.amount_received - receiptAmount, 0))
		const nextReceiptRounding = fix2(Math.max(snapshot.receipt_rounding_amount - roundingAmount, 0))
		const nextPaidTotal = fix2(nextAmountReceived + nextReceiptRounding)
		const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive_effective, nextPaidTotal)
		const updated = await sales.doc(targetId).update({
			amount_received: nextAmountReceived,
			receipt_rounding_amount: nextReceiptRounding,
			payment_status: nextStatus,
			updated_at: Date.now()
		})
		if (!updated || updated.updated !== 1) receiptAdjustmentIntegrityError('原分配目标回退未完成，已停止删除和重分配')
		rollbackTotal = fix3(rollbackTotal + receiptAmount + roundingAmount)
	}

	await allocations.where({ receipt_id: normalizeId(receiptId), customer_id: customerId }).remove()
	return {
		rows: rows.length,
		rollback_total: rollbackTotal,
		skipped: 0
	}
}

function requireReceiptAdjustmentSnapshot(snapshot, moneyScale) {
	const receipt = snapshot && snapshot.receipt
	const requiredFields = ['customer_name', 'biz_date', 'payment_method', 'entry_kind', 'allocation_mode',
		'allocation_start_date', 'allocation_end_date', 'allocation_targets', 'note', 'source_type', 'source_id']
	if (!receipt || !Array.isArray(snapshot.allocation_rows) ||
		requiredFields.some((field) => !Object.prototype.hasOwnProperty.call(receipt, field)) ||
		!normalizeDate(receipt.biz_date) || !Array.isArray(receipt.allocation_targets)) {
		receiptAdjustmentIntegrityError('原收款快照不完整，不能取消调整；请先核对原单据')
	}
	for (const field of ['amount', 'rounding_amount', 'allocated_amount', 'rounding_allocated_amount', 'unallocated_amount']) {
		requireReceiptAdjustmentAmount(receipt[field], `原收款快照 ${field}`)
	}
	let received = 0
	let rounding = 0
	for (const row of snapshot.allocation_rows) {
		if (!normalizeId(row && row.target_id) || normalizeReceivableTargetType(row.target_type) !== row.target_type ||
			!['receipt', 'rounding'].includes(row.allocate_kind)) receiptAdjustmentIntegrityError('原分配快照不完整，不能取消调整')
		const amount = requireReceiptAdjustmentAmount(row.allocate_amount, '原分配快照金额', true)
		if (row.allocate_kind === 'rounding') rounding += amount
		else received += amount
	}
	if (!(Number(receipt.amount) > 0 || Number(receipt.rounding_amount) > 0) ||
		fixByScale(received - Number(receipt.allocated_amount), moneyScale) !== 0 ||
		fixByScale(rounding - Number(receipt.rounding_allocated_amount), moneyScale) !== 0 ||
		fixByScale(Number(receipt.allocated_amount) + Number(receipt.unallocated_amount) - Number(receipt.amount), moneyScale) !== 0 ||
		fixByScale(Number(receipt.rounding_allocated_amount) - Number(receipt.rounding_amount), moneyScale) > 0) {
		receiptAdjustmentIntegrityError('原收款快照金额与分配明细不一致，不能取消调整')
	}
	return snapshot
}

function buildReceiptAdjustmentSnapshot(receiptDoc = {}, allocationRows = [], moneyScale = 2) {
	const fixMoney = (value) => fixByScale(value, moneyScale)
	return {
		receipt: {
			customer_name: normalizeString(receiptDoc.customer_name),
			biz_date: normalizeDate(receiptDoc.biz_date),
			amount: fixMoney(toNumber(receiptDoc.amount, 0)),
			rounding_amount: fixMoney(toNumber(receiptDoc.rounding_amount, 0)),
			allocated_amount: fixMoney(toNumber(receiptDoc.allocated_amount, 0)),
			rounding_allocated_amount: fixMoney(toNumber(receiptDoc.rounding_allocated_amount, 0)),
			unallocated_amount: fixMoney(toNumber(receiptDoc.unallocated_amount, 0)),
			payment_method: normalizePaymentMethod(receiptDoc.payment_method, 'paid'),
			entry_kind: normalizeEntryKind(
				receiptDoc.entry_kind,
				normalizeString(receiptDoc.source_type).includes('offset') ? 'offset_credit' : 'prepay'
			),
			allocation_mode: normalizeAllocationMode(receiptDoc.allocation_mode, 'period'),
			allocation_start_date: normalizeDate(receiptDoc.allocation_start_date),
			allocation_end_date: normalizeDate(receiptDoc.allocation_end_date),
			allocation_targets: normalizeAllocationTargets(receiptDoc.allocation_targets),
			note: normalizeString(receiptDoc.note),
			source_type: normalizeString(receiptDoc.source_type),
			source_id: normalizeId(receiptDoc.source_id)
		},
		allocation_rows: (Array.isArray(allocationRows) ? allocationRows : []).map((row) => ({
			target_type: normalizeReceivableTargetType(row && row.target_type),
			target_id: normalizeId(row && (row.target_id || row.sale_id || row.flow_settlement_id)),
			target_title: normalizeString(row && row.target_title),
			target_date: normalizeDate(row && (row.target_date || row.sale_date || row.biz_date)),
			allocate_kind: normalizeAllocateKind(row && row.allocate_kind, 'receipt'),
			allocate_amount: fixByScale(toNumber(row && row.allocate_amount, 0), normalizeReceivableTargetType(row && row.target_type) === 'flow_settlement' ? 3 : moneyScale),
			seq: toNumber(row && row.seq, 0)
		})).filter((row) => row.target_id && row.allocate_amount > 0)
	}
}

function buildReceiptAdjustmentReleasedTargets(snapshot = {}, moneyScale = 2) {
	const grouped = new Map()
	const rows = Array.isArray(snapshot && snapshot.allocation_rows) ? snapshot.allocation_rows : []
	for (const row of rows) {
		const targetType = normalizeReceivableTargetType(row && row.target_type)
		const targetId = normalizeId(row && row.target_id)
		if (!targetId) continue
		const key = `${targetType}:${targetId}`
		const current = grouped.get(key) || {
			key,
			target_type: targetType,
			target_id: targetId,
			target_title: normalizeString(row && row.target_title),
			target_date: normalizeDate(row && row.target_date),
			outstanding: 0
		}
		const scale = targetType === 'flow_settlement' ? 3 : moneyScale
		current.outstanding = fixByScale(current.outstanding + toNumber(row && row.allocate_amount, 0), scale)
		if (!current.target_title) current.target_title = normalizeString(row && row.target_title)
		if (!current.target_date) current.target_date = normalizeDate(row && row.target_date)
		grouped.set(key, current)
	}
	return Array.from(grouped.values())
		.filter((row) => row.target_id && toNumber(row.outstanding, 0) > 0)
		.sort((a, b) => {
			if (a.target_date !== b.target_date) return a.target_date < b.target_date ? -1 : 1
			return a.key < b.key ? -1 : 1
		})
}

async function findPendingReceiptAdjustment(customerId, receiptId) {
	const normalizedCustomerId = normalizeId(customerId)
	const normalizedReceiptId = normalizeId(receiptId)
	try {
		const receiptRes = await receipts.doc(normalizedReceiptId).get()
		const receiptDoc = (receiptRes.data && receiptRes.data[0]) || null
		if (
			receiptDoc &&
			normalizeId(receiptDoc.customer_id) === normalizedCustomerId &&
			normalizeString(receiptDoc.receipt_adjustment_status) === 'pending'
		) {
			return {
				_id: normalizeId(receiptDoc.receipt_adjustment_id) || normalizedReceiptId,
				customer_id: normalizedCustomerId,
				receipt_id: normalizedReceiptId,
				status: 'pending',
				rollback_strategy: normalizeString(receiptDoc.receipt_adjustment_rollback_strategy) || 'deferred',
				snapshot: receiptDoc.receipt_adjustment_snapshot || null,
				storage: 'receipt'
			}
		}
	} catch (err) {
		console.warn('[crm-customer-settlement] find receipt pending adjustment failed', err && err.message)
	}
	try {
		const res = await receiptAdjustments
			.where({
				customer_id: normalizedCustomerId,
				receipt_id: normalizedReceiptId,
				status: 'pending'
			})
			.orderBy('created_at', 'desc')
			.limit(1)
			.get()
		const row = (Array.isArray(res.data) && res.data[0]) || null
		return row ? { ...row, storage: 'collection' } : null
	} catch (err) {
		if (normalizeString(err && err.message).includes('not found collection')) return null
		throw err
	}
}

async function beginReceiptAdjustmentV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'beginReceiptAdjustmentV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const receiptId = normalizeId(data.receipt_id || data.receiptId || data._id)
	if (!receiptId) return { code: 400, msg: 'receipt_id 必填' }
	const receiptRes = await receipts.doc(receiptId).get()
	const receiptDoc = (receiptRes.data && receiptRes.data[0]) || null
	if (!receiptDoc) return { code: 404, msg: '收款单不存在' }
	if (isOffsetCreditReceiptRow(receiptDoc)) return { code: 409, msg: '冲抵来源不支持旧整单修改；请先安全删除原分配，再重新选择目标，额度更正须单独核对' }
	if (customerRefund.protectedReceipt(receiptDoc)) return { code: 409, msg: '该单已有退款关联，不能直接调整或删除；请核查退款记录' }
	if (isSettlementFeeReceipt(receiptDoc)) return { code: 400, msg: '手续费修正须走有备份的专用核对流程' }
	if (isDepositTransferReceipt(receiptDoc)) return { code: 400, msg: '押金转气款来源受保护，请在押金流水中核对或作废；可继续分配' }
	if (customerRefund.protectedReceipt(receiptDoc)) return { code: 409, msg: '该单已有退款关联，不能直接调整或删除；请核查退款记录' }
	if (isSettlementFeeReceipt(receiptDoc)) return { code: 400, msg: '手续费须经受保护流程修正' }
	if (isOpeningPrepayReceipt(receiptDoc)) return { code: 400, msg: '期初预付款来源受保护，可继续分配；更正须走有备份的专用核对流程' }
	if (normalizeString(receiptDoc.status) !== 'posted') return { code: 400, msg: '仅支持调整已入账收款单' }

	const receiptCustomerId = normalizeId(receiptDoc.customer_id)
	const customerId = normalizeId(data.customer_id || data.customerId || receiptCustomerId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (customerId !== receiptCustomerId) return { code: 400, msg: '收款单不属于该客户' }
	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)

	const existingPending = await findPendingReceiptAdjustment(customerId, receiptId)
	if (existingPending) {
		const pendingSnapshot = existingPending.snapshot || {}
		return {
			code: 0,
			msg: '收款单已处于调整中',
			data: {
				receipt_id: receiptId,
				adjustment_id: normalizeId(existingPending._id),
				already_pending: true,
				rollback_strategy: normalizeString(existingPending.rollback_strategy) || 'physical',
				released_targets: buildReceiptAdjustmentReleasedTargets(pendingSnapshot, moneyScale)
			}
		}
	}

	const allocationRows = await listReceiptAllocationRows(receiptId, customerId)
	const snapshot = buildReceiptAdjustmentSnapshot(receiptDoc, allocationRows, moneyScale)
	const adjustmentId = generateRequestId()
	if (isCashierReceiptSourceType(receiptDoc.source_type)) {
		try {
			const expectedScope = await readCashierReceiptMarkerScope(customerId, receiptId)
			assertCashierScopeIdentity(expectedScope, customerId, receiptId)
			assertCashierScopeDependencies(expectedScope)
			if (depositModel.digest(expectedScope.receipt) !== depositModel.digest(receiptDoc)) cashierAccountingError('出纳到账收款单已变化，请重新查询')
			const cashierSnapshot = buildReceiptAdjustmentSnapshot(expectedScope.receipt, expectedScope.allocationRows, moneyScale)
			const now = Date.now()
			await updateCashierReceiptAdjustmentMarkerAtomic({
				customerId,
				receiptId,
				expectedScope,
				requestId,
				receiptPatch: {
					receipt_adjustment_status: 'pending',
					receipt_adjustment_id: adjustmentId,
					receipt_adjustment_rollback_strategy: 'deferred',
					receipt_adjustment_snapshot: cashierSnapshot,
					receipt_adjustment_started_at: now,
					receipt_adjustment_request_id: requestId,
					updated_at: now,
					updated_by: normalizeId(user && user._id) || null,
					updated_by_name: normalizeString(user && user.username)
				}
			})
			await recordLog(user, 'customer_receipt_adjustment_begin_v1', {
				customer_id: customerId,
				receipt_id: receiptId,
				adjustment_id: adjustmentId,
				rollback_strategy: 'deferred',
				allocation_rows: expectedScope.allocationRows.length,
				cashier_intake: true
			}, requestId)
			return {
				code: 0,
				msg: '已进入整单调整，原分配已在编辑中释放',
				data: {
					receipt_id: receiptId,
					adjustment_id: adjustmentId,
					rollback_strategy: 'deferred',
					allocation_rows: expectedScope.allocationRows.length,
					released_targets: buildReceiptAdjustmentReleasedTargets(cashierSnapshot, moneyScale)
				}
			}
		} catch (error) {
			return { code: error.code || 409, msg: error.message || '进入整单调整失败，请重新查询', data: { ...(error.details || {}) } }
		}
	}
	await receipts.doc(receiptId).update({
		receipt_adjustment_status: 'pending',
		receipt_adjustment_id: adjustmentId,
		receipt_adjustment_rollback_strategy: 'deferred',
		receipt_adjustment_snapshot: snapshot,
		receipt_adjustment_started_at: Date.now(),
		receipt_adjustment_request_id: requestId,
		updated_at: Date.now(),
		updated_by: normalizeId(user && user._id) || null,
		updated_by_name: normalizeString(user && user.username)
	})
	await recordLog(
		user,
		'customer_receipt_adjustment_begin_v1',
		{
			customer_id: customerId,
			receipt_id: receiptId,
			adjustment_id: adjustmentId,
			rollback_strategy: 'deferred',
			allocation_rows: allocationRows.length
		},
		requestId
	)
	return {
		code: 0,
		msg: '已进入整单调整，原分配已在编辑中释放',
		data: {
			receipt_id: receiptId,
			adjustment_id: adjustmentId,
			rollback_strategy: 'deferred',
			allocation_rows: allocationRows.length,
			released_targets: buildReceiptAdjustmentReleasedTargets(snapshot, moneyScale)
		}
	}
}

async function cancelReceiptAdjustmentV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'cancelReceiptAdjustmentV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const receiptId = normalizeId(data.receipt_id || data.receiptId || data._id)
	const customerId = normalizeId(data.customer_id || data.customerId)
	if (!receiptId) return { code: 400, msg: 'receipt_id 必填' }
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	const receiptRes = await receipts.doc(receiptId).get()
	const receiptDoc = (receiptRes.data && receiptRes.data[0]) || null
	if (!receiptDoc) return { code: 404, msg: '收款单不存在' }
	if (isOffsetCreditReceiptRow(receiptDoc)) return { code: 409, msg: '历史冲抵调整须先核对原分配和快照，再按受保护流程完成或取消' }
	if (normalizeId(receiptDoc.customer_id) !== customerId) return { code: 400, msg: '收款单不属于该客户' }
	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const pending = await findPendingReceiptAdjustment(customerId, receiptId)
	if (!pending) return { code: 400, msg: '该收款单没有待恢复的整单调整' }
	const pendingRollbackStrategy = normalizeString(pending.rollback_strategy)
	if (isCashierReceiptSourceType(receiptDoc.source_type)) {
		if (pendingRollbackStrategy && pendingRollbackStrategy !== 'deferred') {
			return { code: 409, msg: '该旧整单调整曾物理释放分配，不能自动取消；请先核对原分配明细' }
		}
		try {
			const expectedScope = await readCashierReceiptMarkerScope(customerId, receiptId)
			assertCashierScopeIdentity(expectedScope, customerId, receiptId)
			assertCashierScopeDependencies(expectedScope, { allowedPendingAdjustmentId: pending.storage === 'collection' ? pending._id : '' })
			const expectedSnapshot = pending.snapshot || {}
			const currentSnapshot = buildReceiptAdjustmentSnapshot(expectedScope.receipt, expectedScope.allocationRows, moneyScale)
			if (
				depositModel.digest(currentSnapshot.receipt) !== depositModel.digest(expectedSnapshot.receipt || {}) ||
				depositModel.digest(receiptAdjustmentAllocationRows(currentSnapshot)) !== depositModel.digest(receiptAdjustmentAllocationRows(expectedSnapshot))
			) {
				cashierAccountingError('进入调整后收款或分配已变化，不能直接放弃；请刷新核对')
			}
			const now = Date.now()
			await updateCashierReceiptAdjustmentMarkerAtomic({
				customerId,
				receiptId,
				expectedScope,
				requestId,
				pendingCollectionRow: pending.storage === 'collection' ? pending : null,
				pendingCollectionPatch: pending.storage === 'collection' ? {
					status: 'cancelled',
					cancelled_at: now,
					cancelled_by: normalizeId(user && user._id) || null,
					cancelled_by_name: normalizeString(user && user.username),
					request_id: requestId
				} : null,
				receiptPatch: {
					receipt_adjustment_status: '',
					receipt_adjustment_id: '',
					receipt_adjustment_rollback_strategy: '',
					receipt_adjustment_snapshot: null,
					receipt_adjustment_finished_at: now,
					updated_at: now,
					updated_by: normalizeId(user && user._id) || null,
					updated_by_name: normalizeString(user && user.username)
				}
			})
			await recordLog(user, 'customer_receipt_adjustment_cancel_v1', {
				customer_id: customerId,
				receipt_id: receiptId,
				adjustment_id: normalizeId(pending._id),
				rollback_strategy: 'deferred',
				restored_rows: 0,
				cashier_intake: true
			}, requestId)
			return {
				code: 0,
				msg: '已放弃调整，原分配保持不变',
				data: {
					receipt_id: receiptId,
					customer_id: customerId,
					adjustment_id: normalizeId(pending._id),
					restored_total: 0
				}
			}
		} catch (error) {
			return { code: error.code || 409, msg: error.message || '放弃整单调整失败，请重新查询', data: { ...(error.details || {}) } }
		}
	}
	const snapshot = requireReceiptAdjustmentSnapshot(pending.snapshot, moneyScale)
	if (pendingRollbackStrategy === 'deferred') {
		const currentRows = await listReceiptAllocationRows(receiptId, customerId)
		const currentSnapshot = buildReceiptAdjustmentSnapshot(receiptDoc, currentRows, moneyScale)
		if (depositModel.digest(currentSnapshot.receipt) !== depositModel.digest(snapshot.receipt) ||
			depositModel.digest(receiptAdjustmentAllocationRows(currentSnapshot)) !== depositModel.digest(receiptAdjustmentAllocationRows(snapshot))) {
			receiptAdjustmentIntegrityError('进入调整后收款或分配已变化，不能直接放弃；请刷新核对')
		}
		await receipts.doc(receiptId).update({
			receipt_adjustment_status: '',
			receipt_adjustment_id: '',
			receipt_adjustment_rollback_strategy: '',
			receipt_adjustment_snapshot: null,
			receipt_adjustment_finished_at: Date.now(),
			updated_at: Date.now(),
			updated_by: normalizeId(user && user._id) || null,
			updated_by_name: normalizeString(user && user.username)
		})
		if (pending.storage === 'collection') {
			await receiptAdjustments.doc(normalizeId(pending._id)).update({
				status: 'cancelled',
				cancelled_at: Date.now(),
				cancelled_by: normalizeId(user && user._id) || null,
				cancelled_by_name: normalizeString(user && user.username),
				request_id: requestId
			})
		}
		await recordLog(
			user,
			'customer_receipt_adjustment_cancel_v1',
			{
				customer_id: customerId,
				receipt_id: receiptId,
				adjustment_id: normalizeId(pending._id),
				rollback_strategy: 'deferred',
				restored_rows: 0
			},
			requestId
		)
		return {
			code: 0,
			msg: '已放弃调整，原分配保持不变',
			data: {
				receipt_id: receiptId,
				customer_id: customerId,
				adjustment_id: normalizeId(pending._id),
				restored_total: 0
			}
		}
	}
	const currentRows = await listReceiptAllocationRows(receiptId, customerId)
	const restoreGroups = buildReceiptRollbackTargetGroups(snapshot.allocation_rows).groups
	const currentGroups = new Map(buildReceiptRollbackTargetGroups(currentRows).groups.map((group) => [`${group.target_type}:${group.target_id}`, group]))
	const restoreMaps = {
		sales: await getDocsByIds(sales, restoreGroups.filter((group) => group.target_type === 'sale').map((group) => group.target_id)),
		flows: await getDocsByIds(flowSettlements, restoreGroups.filter((group) => group.target_type === 'flow_settlement').map((group) => group.target_id)),
		debts: await getDocsByIds(openingDebts, restoreGroups.filter((group) => !['sale', 'flow_settlement'].includes(group.target_type)).map((group) => group.target_id))
	}
	for (const group of restoreGroups) {
		const type = group.target_type
		const doc = targetMapDocument(restoreMaps, type, group.target_id)
		if (!doc || normalizeId(doc.customer_id) !== customerId || (type !== 'sale' && normalizeString(doc.status) !== 'posted')) {
			receiptAdjustmentIntegrityError('原快照分配目标不存在、归属或状态已变化，不能恢复')
		}
		requireReceiptAdjustmentAmount(doc.amount_received, '原快照分配目标已收金额')
		requireReceiptAdjustmentAmount(doc.receipt_rounding_amount ?? 0, '原快照分配目标抹零金额')
		const scale = type === 'flow_settlement' ? 3 : type === 'sale' ? 2 : resolveOpeningDebtMoneyScale(doc, moneyScale)
		const target = type === 'sale' ? computeSaleSnapshot(doc) : type === 'flow_settlement' ? computeFlowSettlementSnapshot(doc) : computeOpeningDebtSnapshot(doc, scale)
		const released = currentGroups.get(`${type}:${group.target_id}`)
		const available = (type === 'flow_settlement' ? target.should_receive : target.should_receive_effective) - target.amount_received - target.receipt_rounding_amount +
			(released ? released.receipt_amount_raw + released.rounding_amount_raw : 0)
		if (fixByScale(group.receipt_amount_raw + group.rounding_amount_raw - available, scale) > 0) {
			receiptAdjustmentIntegrityError('原快照分配目标可收金额不足，不能完整恢复')
		}
	}
	const currentRollback = await rollbackReceiptAllocations({ customerId, receiptId, allocationRows: currentRows })
	const receiptSnapshot = snapshot.receipt || {}
	const allocationRows = Array.isArray(snapshot.allocation_rows) ? snapshot.allocation_rows : []
	const restorePlan = {
		ok: true,
		amount: fixMoney(toNumber(receiptSnapshot.amount, 0)),
		rounding_amount: fixMoney(toNumber(receiptSnapshot.rounding_amount, 0)),
		allocation_mode: normalizeAllocationMode(receiptSnapshot.allocation_mode, 'period'),
		allocation_start_date: normalizeDate(receiptSnapshot.allocation_start_date),
		allocation_end_date: normalizeDate(receiptSnapshot.allocation_end_date),
		allocation_targets: normalizeAllocationTargets(receiptSnapshot.allocation_targets),
		allocations: allocationRows.map((row) => ({
			target_type: normalizeReceivableTargetType(row && row.target_type),
			target_id: normalizeId(row && row.target_id),
			target_title: normalizeString(row && row.target_title),
			allocate_kind: normalizeAllocateKind(row && row.allocate_kind, 'receipt'),
			allocate_amount: toNumber(row && row.allocate_amount, 0)
		}))
	}
	const applyRes = await applyPlanToExistingReceipt({
		user,
		requestId,
		customer,
		receiptDoc: {
			...receiptDoc,
			biz_date: receiptSnapshot.biz_date,
			payment_method: receiptSnapshot.payment_method,
			entry_kind: receiptSnapshot.entry_kind
		},
		plan: restorePlan,
		paymentMethod: receiptSnapshot.payment_method,
		allocationMode: restorePlan.allocation_mode,
		allocationStartDate: restorePlan.allocation_start_date,
		allocationEndDate: restorePlan.allocation_end_date,
		allocationTargets: restorePlan.allocation_targets,
		sourceType: receiptSnapshot.source_type,
		sourceId: receiptSnapshot.source_id,
		allocationNote: '整单调整取消恢复',
		entryKind: receiptSnapshot.entry_kind
	})
	if (!applyRes.ok) return { code: applyRes.code || 400, msg: applyRes.msg || '恢复原分配失败' }
	await receipts.doc(receiptId).update({
		customer_name: customer.name,
		biz_date: normalizeDate(receiptSnapshot.biz_date),
		amount: fixMoney(toNumber(receiptSnapshot.amount, 0)),
		rounding_amount: fixMoney(toNumber(receiptSnapshot.rounding_amount, 0)),
		allocated_amount: fixMoney(toNumber(receiptSnapshot.allocated_amount, applyRes.receipt_allocated_total)),
		rounding_allocated_amount: fixMoney(toNumber(receiptSnapshot.rounding_allocated_amount, applyRes.rounding_allocated_total)),
		unallocated_amount: fixMoney(toNumber(receiptSnapshot.unallocated_amount, applyRes.prepay_amount)),
		payment_method: normalizePaymentMethod(receiptSnapshot.payment_method, 'paid'),
		entry_kind: normalizeEntryKind(receiptSnapshot.entry_kind, normalizeString(receiptSnapshot.source_type).includes('offset') ? 'offset_credit' : 'prepay'),
		allocation_mode: restorePlan.allocation_mode,
		allocation_start_date: restorePlan.allocation_start_date,
		allocation_end_date: restorePlan.allocation_end_date,
		allocation_targets: restorePlan.allocation_targets,
		note: normalizeString(receiptSnapshot.note),
		source_type: normalizeString(receiptSnapshot.source_type) || 'manual',
		source_id: normalizeId(receiptSnapshot.source_id) || null,
		receipt_adjustment_status: '',
		receipt_adjustment_id: '',
		receipt_adjustment_rollback_strategy: '',
		receipt_adjustment_snapshot: null,
		receipt_adjustment_finished_at: Date.now(),
		updated_at: Date.now(),
		updated_by: normalizeId(user && user._id) || null,
		updated_by_name: normalizeString(user && user.username)
	})
	if (pending.storage === 'collection') {
		await receiptAdjustments.doc(normalizeId(pending._id)).update({
			status: 'cancelled',
			cancelled_at: Date.now(),
			cancelled_by: normalizeId(user && user._id) || null,
			cancelled_by_name: normalizeString(user && user.username),
			request_id: requestId
		})
	}
	const balances = await rebuildCustomerBalances(customerId)
	await recordLog(
		user,
		'customer_receipt_adjustment_cancel_v1',
		{
			customer_id: customerId,
			receipt_id: receiptId,
			adjustment_id: normalizeId(pending._id),
			rollback_current_rows: currentRollback.rows,
			restored_rows: allocationRows.length,
			restored_total: applyRes.allocated_total
		},
		requestId
	)
	return {
		code: 0,
		msg: '已放弃调整并恢复原分配',
		data: {
			receipt_id: receiptId,
			customer_id: customerId,
			adjustment_id: normalizeId(pending._id),
			restored_total: applyRes.allocated_total,
			balances
		}
	}
}

async function applyPlanToExistingReceipt({
	user,
	requestId,
	customer,
	receiptDoc,
	plan,
	paymentMethod,
	allocationMode,
	allocationStartDate,
	allocationEndDate,
	allocationTargets,
	sourceType,
	sourceId,
	allocationNote = '',
	entryKind
}) {
	const receiptId = normalizeId(receiptDoc && receiptDoc._id)
	if (!receiptId) return { ok: false, code: 400, msg: 'receipt_id 无效' }
	const bizDate = normalizeBizDate((receiptDoc && receiptDoc.biz_date) || '', Date.now())
	const method = normalizePaymentMethod(paymentMethod || (receiptDoc && receiptDoc.payment_method), 'paid')
	const normalizedMode = normalizeAllocationMode(allocationMode || plan.allocation_mode, 'period')
	const normalizedTargets = normalizeAllocationTargets(
		allocationTargets || plan.allocation_targets || []
	)
	const resolvedEntryKind = normalizeEntryKind(
		entryKind || (receiptDoc && receiptDoc.entry_kind),
		normalizeString(sourceType).includes('offset') ? 'offset_credit' : 'prepay'
	)
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const receiptAmount = fixMoney(toNumber(plan && plan.amount, 0))
	const roundingAmount = fixMoney(toNumber(plan && plan.rounding_amount, 0))
	let receiptAllocatedTotal = 0
	let roundingAllocatedTotal = 0
	let seq = 1

	for (const item of resolvePlanAllocationItems(plan)) {
		const targetType = normalizeReceivableTargetType(item.target_type)
		const targetId = normalizeId(item.target_id || item.sale_id)
		const allocateKind = normalizeAllocateKind(item.allocate_kind, 'receipt')
		if (!targetId) continue

		let targetDate = ''
		let targetTitle = normalizeString(item.target_title)
		let allocateAmount = 0

		if (targetType === 'flow_settlement') {
			const flowRes = await flowSettlements.doc(targetId).get()
			const flowDoc = (flowRes.data && flowRes.data[0]) || null
			if (!flowDoc || normalizeId(flowDoc.customer_id) !== customer._id) continue
			const snapshot = computeFlowSettlementSnapshot(flowDoc)
			if (snapshot.outstanding <= 0) continue
			allocateAmount = fix3(Math.min(snapshot.outstanding, toNumber(item.allocate_amount, 0)))
			if (allocateAmount <= 0) continue
			if (allocateKind === 'rounding') {
				const nextReceiptRounding = fix3(snapshot.receipt_rounding_amount + allocateAmount)
				const nextPaidTotal = fix3(snapshot.amount_received + nextReceiptRounding)
				const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive, nextPaidTotal, 3)
				await flowSettlements.doc(targetId).update({
					receipt_rounding_amount: nextReceiptRounding,
					payment_status: nextStatus,
					updated_at: Date.now()
				})
			} else {
				const nextAmountReceived = fix3(snapshot.amount_received + allocateAmount)
				const nextPaidTotal = fix3(nextAmountReceived + snapshot.receipt_rounding_amount)
				const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive, nextPaidTotal, 3)
				await flowSettlements.doc(targetId).update({
					amount_received: nextAmountReceived,
					payment_status: nextStatus,
					updated_at: Date.now()
				})
			}
			targetDate = normalizeString(flowDoc.biz_date)
			if (!targetTitle) targetTitle = `流量结算 ${targetDate} / ${targetId.slice(-6)}`
		} else if (targetType === 'opening_debt' || targetType === 'other_fee' || targetType === 'balance_adjustment') {
			const debtRes = await openingDebts.doc(targetId).get()
			const debtDoc = (debtRes.data && debtRes.data[0]) || null
			if (!debtDoc || normalizeId(debtDoc.customer_id) !== customer._id || normalizeString(debtDoc.status) !== 'posted') continue
			const snapshot = computeOpeningDebtSnapshot(debtDoc, moneyScale)
			if (snapshot.outstanding <= 0) continue
			allocateAmount = fixMoney(Math.min(snapshot.outstanding, toNumber(item.allocate_amount, 0)))
			if (allocateAmount <= 0) continue
			if (allocateKind === 'rounding') {
				const nextReceiptRounding = fixMoney(snapshot.receipt_rounding_amount + allocateAmount)
				const nextPaidTotal = fixMoney(snapshot.amount_received + nextReceiptRounding)
				const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive_effective, nextPaidTotal, moneyScale)
				await openingDebts.doc(targetId).update({
					receipt_rounding_amount: nextReceiptRounding,
					outstanding: fixMoney(Math.max(snapshot.should_receive_effective - nextPaidTotal, 0)),
					payment_status: nextStatus,
					updated_at: Date.now()
				})
			} else {
				const nextAmountReceived = fixMoney(snapshot.amount_received + allocateAmount)
				const nextPaidTotal = fixMoney(nextAmountReceived + snapshot.receipt_rounding_amount)
				const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive_effective, nextPaidTotal, moneyScale)
				await openingDebts.doc(targetId).update({
					amount_received: nextAmountReceived,
					outstanding: fixMoney(Math.max(snapshot.should_receive_effective - nextPaidTotal, 0)),
					payment_status: nextStatus,
					updated_at: Date.now()
				})
			}
			targetDate = normalizeString(debtDoc.biz_date)
			if (!targetTitle) {
				targetTitle = buildOpeningDebtTargetTitle({
					entryType: targetType,
					bizDate: targetDate,
					targetId
				})
			}
		} else {
			const saleRes = await sales.doc(targetId).get()
			const saleDoc = (saleRes.data && saleRes.data[0]) || null
			if (!saleDoc || normalizeId(saleDoc.customer_id) !== customer._id) continue
			const snapshot = computeSaleSnapshot(saleDoc)
			if (snapshot.outstanding <= 0) continue
			allocateAmount = fix2(Math.min(snapshot.outstanding, toNumber(item.allocate_amount, 0)))
			if (allocateAmount <= 0) continue
			if (allocateKind === 'rounding') {
				const nextReceiptRounding = fix2(snapshot.receipt_rounding_amount + allocateAmount)
				const nextPaidTotal = fix2(snapshot.amount_received + nextReceiptRounding)
				const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive_effective, nextPaidTotal)
				await sales.doc(targetId).update({
					receipt_rounding_amount: nextReceiptRounding,
					payment_status: nextStatus,
					updated_at: Date.now()
				})
			} else {
				const nextAmountReceived = fix2(snapshot.amount_received + allocateAmount)
				const nextPaidTotal = fix2(nextAmountReceived + snapshot.receipt_rounding_amount)
				const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive_effective, nextPaidTotal)
				await sales.doc(targetId).update({
					amount_received: nextAmountReceived,
					payment_status: nextStatus,
					updated_at: Date.now()
				})
			}
			targetDate = normalizeString(saleDoc.date)
			if (!targetTitle) targetTitle = `销售单 ${targetDate} / ${targetId.slice(-6)}`
		}

		await allocations.add({
			receipt_id: receiptId,
			customer_id: customer._id,
			customer_name: customer.name,
			sale_id: targetId,
			sale_date: targetDate,
			flow_settlement_id: targetType === 'flow_settlement' ? targetId : null,
			target_type: targetType,
			target_id: targetId,
			target_title: targetTitle,
			biz_date: bizDate,
			allocate_kind: allocateKind,
			allocate_amount: allocateAmount,
			seq,
			note: normalizeString(allocationNote),
			allocation_mode: normalizedMode,
			allocation_start_date: normalizeDate(allocationStartDate || plan.allocation_start_date),
			allocation_end_date: normalizeDate(allocationEndDate || plan.allocation_end_date),
			allocation_targets: normalizedTargets,
			source_type: normalizeString(sourceType) || 'receipt_repair_v1',
			source_id: normalizeId(sourceId) || null,
			request_id: requestId,
			created_at: Date.now(),
			created_by: normalizeId(user?._id) || null,
			created_by_name: normalizeString(user?.username)
		})
		seq += 1
		if (allocateKind === 'rounding') {
			roundingAllocatedTotal = fixMoney(roundingAllocatedTotal + allocateAmount)
		} else {
			receiptAllocatedTotal = fixMoney(receiptAllocatedTotal + allocateAmount)
		}
	}

	await receipts.doc(receiptId).update({
		rounding_amount: roundingAmount,
		allocated_amount: receiptAllocatedTotal,
		rounding_allocated_amount: roundingAllocatedTotal,
		unallocated_amount: fixMoney(receiptAmount - receiptAllocatedTotal),
		payment_method: method,
		entry_kind: resolvedEntryKind,
		allocation_mode: normalizedMode,
		allocation_start_date: normalizeDate(allocationStartDate || plan.allocation_start_date),
		allocation_end_date: normalizeDate(allocationEndDate || plan.allocation_end_date),
		allocation_targets: normalizedTargets,
		updated_at: Date.now()
	})

	return {
		ok: true,
		receipt_id: receiptId,
		allocated_total: fixMoney(receiptAllocatedTotal + roundingAllocatedTotal),
		receipt_allocated_total: receiptAllocatedTotal,
		rounding_allocated_total: roundingAllocatedTotal,
		prepay_amount: fixMoney(receiptAmount - receiptAllocatedTotal),
		payment_method: method
	}
}

async function rebuildCustomerBalances(customerId, { persist = true } = {}) {
	const customer = await getCustomerById(customerId)
	if (!customer) return null
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)

	const salesDocs = await listCustomerSales(customer._id)
	const flowDocs = await listCustomerFlowSettlements(customer._id)
	const openingDebtDocs = await listCustomerOpeningDebts(customer._id)

	let deductibleBalance = 0
	let manualPrepay = 0
	let receiptUnallocated = 0
	let offsetCredit = 0
	let lastReceiptAt = null
	let lastReceiptBizDate = ''
	let lastReceiptCreatedAt = null
	const receiptRows = (await listCustomerReceipts(customer._id)).reverse()

	const businessSummary = await buildBusinessSummaryFromTargets(customer, {
		salesDocs,
		flowDocs,
		openingDebtDocs,
		receiptDocs: receiptRows
	})
	const receivable = fixMoney(businessSummary.receivable_balance)
	const shouldTotal = fixMoney(businessSummary.should_receive_total)
	const receivedTotal = fixMoney(businessSummary.amount_received_total)

	for (const row of receiptRows) {
		const amount = Math.max(0, toNumber(row.unallocated_amount, 0))
		deductibleBalance = fixMoney(deductibleBalance + amount)
		if (isOffsetCreditReceiptRow(row)) {
			offsetCredit = fixMoney(offsetCredit + amount)
		} else if (isManualPrepayReceiptRow(row)) {
			manualPrepay = fixMoney(manualPrepay + amount)
		} else {
			receiptUnallocated = fixMoney(receiptUnallocated + amount)
		}
		const receiptAmount = fixMoney(Math.max(toNumber(row && row.amount, 0), 0))
		if (receiptAmount > 0 && isCashReceipt(row)) {
			const bizDate = normalizeDate(row && row.biz_date)
			if (bizDate && (!lastReceiptBizDate || bizDate > lastReceiptBizDate)) {
				lastReceiptBizDate = bizDate
			}
			if (lastReceiptCreatedAt == null) {
				lastReceiptCreatedAt = toNumber(row && row.created_at, null)
			}
		}
	}
	lastReceiptAt = parseBizDateToTimestamp(lastReceiptBizDate)
	if (!(Number.isFinite(lastReceiptAt) && lastReceiptAt > 0)) {
		lastReceiptAt = Number.isFinite(lastReceiptCreatedAt) && lastReceiptCreatedAt > 0 ? lastReceiptCreatedAt : null
	}

	const net = fixMoney(receivable - deductibleBalance)
	if (persist) await customers.doc(customer._id).update({
		receivable_balance: receivable,
		prepay_balance: deductibleBalance,
		prepay_manual_balance: manualPrepay,
		receipt_unallocated_balance: receiptUnallocated,
		offset_credit_balance: offsetCredit,
		net_balance: net,
		should_receive_total: shouldTotal,
		amount_received_total: receivedTotal,
		last_receipt_at: lastReceiptAt,
		updated_at: Date.now()
	})

	return {
		customer_id: customer._id,
		customer_name: customer.name,
		receivable_balance: receivable,
		prepay_balance: deductibleBalance,
		prepay_manual_balance: manualPrepay,
		receipt_unallocated_balance: receiptUnallocated,
		offset_credit_balance: offsetCredit,
		net_balance: net,
		should_receive_total: shouldTotal,
		amount_received_total: receivedTotal,
		last_receipt_at: lastReceiptAt
	}
}

function buildCustomerBalanceSnapshot(customer) {
	if (!customer) return null
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const receivable = fixMoney(toNumber(customer.receivable_balance, 0))
	const prepay = fixMoney(toNumber(customer.prepay_balance, 0))
	const manualPrepay = fixMoney(toNumber(customer.prepay_manual_balance, 0))
	const receiptUnallocated = fixMoney(toNumber(customer.receipt_unallocated_balance, 0))
	const offsetCredit = fixMoney(toNumber(customer.offset_credit_balance, 0))
	const net = fixMoney(toNumber(customer.net_balance, receivable - prepay))
	const lastReceiptAtRaw = customer.last_receipt_at == null ? null : Number(customer.last_receipt_at)
	return {
		customer_id: normalizeId(customer._id),
		customer_name: normalizeString(customer.name),
		receivable_balance: receivable,
		prepay_balance: prepay,
		prepay_manual_balance: manualPrepay,
		receipt_unallocated_balance: receiptUnallocated,
		offset_credit_balance: offsetCredit,
		net_balance: net,
		should_receive_total: fixMoney(toNumber(customer.should_receive_total, 0)),
		amount_received_total: fixMoney(toNumber(customer.amount_received_total, 0)),
		last_receipt_at: Number.isFinite(lastReceiptAtRaw) && lastReceiptAtRaw > 0 ? lastReceiptAtRaw : null
	}
}

function createStatementTrace(action, meta = {}) {
	const startedAt = Date.now()
	let lastAt = startedAt
	return function traceStatementStage(stage, extra = {}) {
		const now = Date.now()
		console.log('[crm-customer-settlement] statement_trace', {
			action,
			requestId: normalizeString(meta.requestId),
			customerId: normalizeId(meta.customerId),
			dateFrom: normalizeDate(meta.dateFrom),
			dateTo: normalizeDate(meta.dateTo),
			summaryOnly: Boolean(meta.summaryOnly),
			stage,
			stage_ms: now - lastAt,
			total_ms: now - startedAt,
			...extra
		})
		lastAt = now
	}
}

async function previewAllocationV1(user, data) {
	void user
	const customerId = normalizeId(data.customer_id || data.customerId)
	const amount = toNumber(data.amount, 0)
	const roundingAmount = toNumber(data.rounding_amount ?? data.roundingAmount, 0)
	const summaryOnly = Boolean(data.summary_only || data.summaryOnly)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (amount < 0) return { code: 400, msg: '收款金额不能小于0' }
	if (roundingAmount < 0) return { code: 400, msg: '抹零金额不能小于0' }
	if (!summaryOnly && !(amount > 0 || roundingAmount > 0)) return { code: 400, msg: '收款金额和抹零金额不能同时为0' }
	const allocation = resolveAllocationConfig(data)
	if (!allocation.ok) return { code: allocation.code || 400, msg: allocation.msg || '分配参数无效' }

	if (summaryOnly) {
		const context = await buildAllocationOutstandingContext(customerId, {
			allocationMode: allocation.allocation_mode,
			allocationStartDate: allocation.allocation_start_date,
			allocationEndDate: allocation.allocation_end_date,
			allocationTargets: allocation.allocation_targets
		})
		if (!context.ok) return { code: context.code || 400, msg: context.msg || '预览失败' }
		const fixMoney = context.fixMoney
		const receiptAmount = fixMoney(Math.max(amount, 0))
		const rounding = fixMoney(Math.max(roundingAmount, 0))
		const combinedAmount = fixMoney(receiptAmount + rounding)
		const allocatedTotal = combinedAmount > 0
			? fixMoney(Math.min(combinedAmount, context.summary.total_outstanding_before))
			: 0
		const receiptAllocatedTotal = fixMoney(Math.min(receiptAmount, allocatedTotal))
		const roundingAllocatedTotal = fixMoney(Math.max(allocatedTotal - receiptAllocatedTotal, 0))
		return {
			code: 0,
			msg: 'ok',
			data: {
				ok: true,
				customer_id: context.customer._id,
				customer_name: context.customer.name,
				money_scale: context.moneyScale,
				amount: receiptAmount,
				rounding_amount: rounding,
				total_amount: combinedAmount,
				allocation_mode: context.mode,
				allocation_start_date: context.mode === 'period' ? context.startDate : '',
				allocation_end_date: context.mode === 'period' ? context.endDate : '',
				allocation_targets: context.targets,
				allocated_total: allocatedTotal,
				receipt_allocated_total: receiptAllocatedTotal,
				rounding_allocated_total: roundingAllocatedTotal,
				prepay_amount: fixMoney(Math.max(receiptAmount - receiptAllocatedTotal, 0)),
				total_outstanding_before: context.summary.total_outstanding_before,
				target_count: context.summary.target_count,
				target_date_start: context.summary.target_date_start,
				target_date_end: context.summary.target_date_end,
				allocations: []
			}
		}
	}

	const manual = normalizeManualAllocations(data.allocations || [])
	const plan = await buildReceiptAllocationPlan(customerId, amount, roundingAmount, {
		manualAllocations: manual.length ? manual : null,
		allocationMode: allocation.allocation_mode,
		allocationStartDate: allocation.allocation_start_date,
		allocationEndDate: allocation.allocation_end_date,
		allocationTargets: allocation.allocation_targets
	})
	if (!plan.ok) return { code: plan.code || 400, msg: plan.msg || '预览失败' }

	return {
		code: 0,
		msg: 'ok',
		data: plan
	}
}

async function createReceiptV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'createReceiptV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const customerId = normalizeId(data.customer_id || data.customerId)
	const amount = toNumber(data.amount, 0)
	const roundingAmount = toNumber(data.rounding_amount ?? data.roundingAmount, 0)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (amount < 0) return { code: 400, msg: '收款金额不能小于0' }
	if (roundingAmount < 0) return { code: 400, msg: '抹零金额不能小于0' }
	if (!(amount > 0 || roundingAmount > 0)) return { code: 400, msg: '收款金额和抹零金额不能同时为0' }
	const allocation = resolveAllocationConfig(data)
	if (!allocation.ok) return { code: allocation.code || 400, msg: allocation.msg || '分配参数无效' }
	const requestedSourceType = normalizeString(data.source_type || data.sourceType) || 'manual'
	if (isCashierReceiptSourceType(requestedSourceType)) return { code: 400, msg: '出纳到账来源只能通过带操作号的出纳到账入口创建' }

	const previewOnly = Boolean(data.preview)
	const plan = await buildReceiptAllocationPlan(customerId, amount, roundingAmount, {
		allocationMode: allocation.allocation_mode,
		allocationStartDate: allocation.allocation_start_date,
		allocationEndDate: allocation.allocation_end_date,
		allocationTargets: allocation.allocation_targets
	})
	if (!plan.ok) return { code: plan.code || 400, msg: plan.msg || '创建失败' }
	if (previewOnly) return { code: 0, msg: 'ok', data: plan }

	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 400, msg: '客户不存在' }
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)

	const bizDate = normalizeBizDate(data.biz_date || data.bizDate, Date.now())
	const paymentMethodRaw = normalizeString(data.payment_method || data.paymentMethod).toLowerCase()
	if (paymentMethodRaw === 'on_account' || paymentMethodRaw === '挂账') {
		return { code: 400, msg: '收款登记必须选择现金/转账/微信/支付宝/支票' }
	}
	const paymentMethod = normalizePaymentMethod(data.payment_method || data.paymentMethod, 'paid')
	const note = normalizeString(data.note)
	const sourceType = normalizeString(data.source_type || data.sourceType) || 'manual'
	if (sourceType === customerRefund.SOURCE) return { ok: false, code: 400, msg: '请使用退款登记入口' }
	if (isCashierReceiptSourceType(sourceType)) return { code: 400, msg: '出纳到账来源只能通过带操作号的出纳到账入口创建' }
	if (isSettlementFeeReceipt({ source_type: sourceType })) return { ok: false, code: 400, msg: '手续费仅能由受保护核对流程登记' }
	if (isDepositTransferReceipt({ source_type: sourceType })) return { code: 400, msg: '押金转气款只能由押金专用流程登记' }
	if (isOpeningPrepayReceipt({ source_type: sourceType })) return { code: 400, msg: '期初预付款须经有依据的专用转入流程登记' }
	const sourceId = normalizeId(data.source_id || data.sourceId)

	const applyRes = await applyAllocationAndPersist({
		user,
		requestId,
		customer,
		plan,
		bizDate,
		paymentMethod,
		allocationMode: allocation.allocation_mode,
		allocationStartDate: allocation.allocation_start_date,
		allocationEndDate: allocation.allocation_end_date,
		allocationTargets: allocation.allocation_targets,
		note,
		sourceType,
		sourceId,
		entryKind: 'prepay'
	})

	const balances = await rebuildCustomerBalances(customer._id)
	await recordLog(
		user,
		'customer_receipt_create_v1',
		{
			receipt_id: applyRes.receipt_id,
			customer_id: customer._id,
			amount: fixMoney(amount),
			rounding_amount: fixMoney(roundingAmount),
			allocated_total: applyRes.allocated_total,
			rounding_allocated_total: applyRes.rounding_allocated_total,
			prepay_amount: applyRes.prepay_amount
		},
		requestId
	)

	return {
		code: 0,
		msg: '入账成功',
		data: {
			receipt_id: applyRes.receipt_id,
			customer_id: customer._id,
			customer_name: customer.name,
			allocated_total: applyRes.allocated_total,
			rounding_allocated_total: applyRes.rounding_allocated_total,
			prepay_amount: applyRes.prepay_amount,
			balances
		}
	}
}

async function updateReceiptV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'updateReceiptV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const receiptId = normalizeId(data.receipt_id || data.receiptId || data._id)
	if (!receiptId) return { code: 400, msg: 'receipt_id 必填' }

	const receiptRes = await receipts.doc(receiptId).get()
	const receiptDoc = (receiptRes.data && receiptRes.data[0]) || null
	if (!receiptDoc) return { code: 404, msg: '收款单不存在' }
	if (isOffsetCreditReceiptRow(receiptDoc)) return { code: 409, msg: '冲抵来源不支持旧整单修改；请先安全删除原分配，再重新选择目标，额度更正须单独核对' }
	const receiptSourceType = normalizeString(receiptDoc.source_type) || 'manual'
	const isCashierSource = isCashierReceiptSourceType(receiptSourceType)
	if (isCashierSource && !normalizeString(data.operation_id || data.operationId)) return { code: 409, msg: '出纳到账分配已升级，请刷新页面使用固定操作号保存' }
	let cashierUpdateOperation = null
	if (isCashierSource && (data.operation_id != null || data.operationId != null)) {
		try {
			const explicitOperationId = depositModel.operationId(data.operation_id ?? data.operationId)
			cashierUpdateOperation = cashierAccountingOperationContext(user, cashierReceiptUpdateCommand(data, explicitOperationId))
			const saved = await readCashierAccountingOperation(cashierUpdateOperation)
			if (saved) return cashierAccountingIdempotentResponse(saved, '该出纳到账收款单分配操作已完成')
		} catch (error) {
			return { code: error.code || 409, msg: error.message || '会计分配操作号校验失败', data: { ...(error.details || {}) } }
		}
	}
	if (customerRefund.protectedReceipt(receiptDoc)) return { code: 409, msg: '该单已有退款关联，不能直接调整或删除；请核查退款记录' }
	if (isSettlementFeeReceipt(receiptDoc)) return { code: 400, msg: '手续费修正须走有备份的专用核对流程' }
	if (isDepositTransferReceipt(receiptDoc)) return { code: 400, msg: '押金转气款来源受保护，请在押金流水中核对或作废；可继续分配' }
	if (customerRefund.protectedReceipt(receiptDoc)) return { code: 409, msg: '该单已有退款关联，不能直接调整或删除；请核查退款记录' }
	if (isSettlementFeeReceipt(receiptDoc)) return { code: 400, msg: '手续费须经受保护流程修正' }
	if (isOpeningPrepayReceipt(receiptDoc)) return { code: 400, msg: '期初预付款来源受保护，可继续分配；更正须走有备份的专用核对流程' }
	if (normalizeString(receiptDoc.status) !== 'posted') return { code: 400, msg: '仅支持编辑已入账收款单' }

	const receiptCustomerId = normalizeId(receiptDoc.customer_id)
	const customerId = normalizeId(data.customer_id || data.customerId || receiptCustomerId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (customerId !== receiptCustomerId) return { code: 400, msg: '收款单不属于该客户' }

	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const receiptAmount = fixMoney(toNumber(receiptDoc.amount, 0))
	const receiptRoundingAmount = fixMoney(toNumber(receiptDoc.rounding_amount, 0))
	const receiptBizDate = normalizeDate(receiptDoc.biz_date)
	const receiptPaymentMethod = normalizePaymentMethod(receiptDoc.payment_method, 'paid')
	const receiptNote = normalizeString(receiptDoc.note)
	const receiptSourceId = normalizeId(receiptDoc.source_id)
	const receiptEntryKind = normalizeEntryKind(
		receiptDoc.entry_kind,
		receiptSourceType.includes('offset') ? 'offset_credit' : 'prepay'
	)

	const amountRaw = data.amount == null || data.amount === '' ? receiptDoc.amount : data.amount
	const amount = fixMoney(toNumber(amountRaw, 0))
	if (amount < 0) return { code: 400, msg: '收款金额不能小于0' }
	const roundingAmountRaw =
		data.rounding_amount == null && data.roundingAmount == null
			? receiptDoc.rounding_amount
			: data.rounding_amount ?? data.roundingAmount
	const roundingAmount = fixMoney(toNumber(roundingAmountRaw, 0))
	if (roundingAmount < 0) return { code: 400, msg: '抹零金额不能小于0' }
	if (!(amount > 0 || roundingAmount > 0)) return { code: 400, msg: '收款金额和抹零金额不能同时为0' }

	const bizDate = normalizeBizDate(data.biz_date || data.bizDate || receiptDoc.biz_date, Date.now())
	const allocation = resolveAllocationConfig(
		{
			allocation_mode: data.allocation_mode ?? data.allocationMode ?? receiptDoc.allocation_mode,
			allocation_start_date: data.allocation_start_date ?? data.allocationStartDate ?? receiptDoc.allocation_start_date,
			allocation_end_date: data.allocation_end_date ?? data.allocationEndDate ?? receiptDoc.allocation_end_date,
			allocation_targets: data.allocation_targets ?? data.allocationTargets ?? receiptDoc.allocation_targets
		},
		bizDate
	)
	if (!allocation.ok) return { code: allocation.code || 400, msg: allocation.msg || '分配参数无效' }

	const paymentMethodInput = data.payment_method ?? data.paymentMethod ?? receiptDoc.payment_method
	const paymentMethodRaw = normalizeString(paymentMethodInput).toLowerCase()
	if (paymentMethodRaw === 'on_account' || paymentMethodRaw === '挂账') {
		return { code: 400, msg: '收款登记必须选择现金/转账/微信/支付宝/支票' }
	}
	const paymentMethod = normalizePaymentMethod(paymentMethodInput, 'paid')
	const note = data.note === undefined ? normalizeString(receiptDoc.note) : normalizeString(data.note)
	const sourceType = receiptSourceType
	const sourceId = receiptSourceId
	const entryKind = normalizeEntryKind(
		isCashierSource ? receiptEntryKind : data.entry_kind || data.entryKind || receiptDoc.entry_kind,
		sourceType.includes('offset') ? 'offset_credit' : 'prepay'
	)
	const isOffsetCreditSource = isOffsetCreditReceiptRow(receiptDoc)
	const allocationSourceType = isOffsetCreditSource ? 'offset_manual_allocate' : sourceType
	const allocationSourceId = isOffsetCreditSource ? receiptId : sourceId
	const allocationNote = isOffsetCreditSource
		? (allocation.allocation_mode === 'period' ? '冲抵区间调整' : '冲抵手工调整')
		: ''
	if (isCashierSource) {
		const inputSourceType = normalizeString(data.source_type || data.sourceType)
		const inputSourceIdProvided = data.source_id !== undefined || data.sourceId !== undefined
		const inputSourceId = normalizeId(data.source_id ?? data.sourceId)
		const inputEntryKind = normalizeString(data.entry_kind || data.entryKind)
		if (
			amount !== receiptAmount ||
			bizDate !== receiptBizDate ||
			paymentMethod !== receiptPaymentMethod ||
			note !== receiptNote ||
			(inputSourceType && inputSourceType !== sourceType) ||
			(inputSourceIdProvided && inputSourceId !== sourceId) ||
			(inputEntryKind && normalizeEntryKind(inputEntryKind, entryKind) !== entryKind)
		) {
			return { code: 400, msg: '出纳登记来源收款单仅支持调整分配和抹零，金额/日期/方式/备注请在出纳登记处理' }
		}
	}

	const pendingAdjustment = await findPendingReceiptAdjustment(customerId, receiptId)
	if (isCashierSource) {
		try {
			const operationId = depositModel.operationId(
				data.operation_id ?? data.operationId
			)
			cashierUpdateOperation = cashierAccountingOperationContext(user, cashierReceiptUpdateCommand(data, operationId))
			const savedOperation = await readCashierAccountingOperation(cashierUpdateOperation)
			if (savedOperation) return cashierAccountingIdempotentResponse(savedOperation, '该出纳到账收款单分配操作已完成')
			const scope = await readCashierReceiptAccountingScope(customerId, receiptId)
			assertCashierScopeIdentity(scope, customerId, receiptId)
			assertCashierScopeDependencies(scope, { allowedPendingAdjustmentId: pendingAdjustment && pendingAdjustment.storage === 'collection' ? pendingAdjustment._id : '' })
			if (depositModel.digest(scope.receipt) !== depositModel.digest(receiptDoc)) cashierAccountingError('出纳到账收款单已变化，请重新查询')
			if (pendingAdjustment) {
				const strategy = normalizeString(pendingAdjustment.rollback_strategy)
				if (strategy && strategy !== 'deferred') cashierAccountingError('该旧整单调整曾物理释放分配，请先核对后再保存')
				const pendingSnapshot = pendingAdjustment.snapshot || {}
				const currentRowsForPending = scope.allocationDocs.filter((row) => normalizeId(row && row.receipt_id) === receiptId)
				const currentSnapshot = buildReceiptAdjustmentSnapshot(scope.receipt, currentRowsForPending, moneyScale)
				if (
					depositModel.digest(currentSnapshot.receipt) !== depositModel.digest(pendingSnapshot.receipt || {}) ||
					depositModel.digest(receiptAdjustmentAllocationRows(currentSnapshot)) !== depositModel.digest(receiptAdjustmentAllocationRows(pendingSnapshot))
				) cashierAccountingError('进入调整后收款或分配已变化，请刷新后重新开始')
			}
			const oldAllocationRows = sortAccountingScopeRows(scope.allocationDocs.filter((row) =>
				normalizeId(row && row.receipt_id) === receiptId && normalizeId(row && row.customer_id) === customerId
			))
			const targetMaps = buildCashierTargetMaps(scope)
			const rollback = projectCashierReceiptRollback({ scope, targetMaps, allocationRows: oldAllocationRows, receiptDoc: scope.receipt })
			const plan = buildCashierReceiptPlanFromProjectedTargets(scope.customer, targetMaps, receiptAmount, roundingAmount, allocation)
			if (!plan.ok) return { code: plan.code || 400, msg: plan.msg || '收款单重算失败' }
			const applyRes = projectCashierReceiptPlan({
				user,
				requestId,
				scope,
				targetMaps,
				receiptDoc: scope.receipt,
				plan,
				allocationNote
			})
			const now = Date.now()
			const receiptPatch = {
				rounding_amount: roundingAmount,
				allocated_amount: applyRes.receipt_allocated_total,
				rounding_allocated_amount: applyRes.rounding_allocated_total,
				unallocated_amount: applyRes.prepay_amount,
				allocation_mode: allocation.allocation_mode,
				allocation_start_date: allocation.allocation_start_date,
				allocation_end_date: allocation.allocation_end_date,
				allocation_targets: allocation.allocation_targets,
				intake_ever_used: true,
				receipt_adjustment_status: '',
				receipt_adjustment_id: '',
				receipt_adjustment_rollback_strategy: '',
				receipt_adjustment_snapshot: null,
				receipt_adjustment_finished_at: now,
				request_id: requestId,
				updated_at: now,
				updated_by: normalizeId(user && user._id) || null,
				updated_by_name: normalizeString(user && user.username)
			}
			const touchedTargetKeys = new Set([...rollback.touched, ...applyRes.touched])
			const projectedReceipt = { ...scope.receipt, ...receiptPatch }
			const projectedBalancePatch = buildCashierCustomerBalancePatch(scope.customer, targetMaps, scope.receiptDocs, projectedReceipt, requestId, now)
			const auditCommand = cashierUpdateOperation.command
			const auditResult = {
				operation_id: cashierUpdateOperation.operationId,
				receipt_id: receiptId,
				customer_id: customerId,
				intake_id: normalizeId(scope.receipt.intake_id) || `legacy:${receiptId}`,
				replaced_allocation_rows: oldAllocationRows.length,
				new_allocation_rows: applyRes.newAllocationRows.length,
				allocated_total: applyRes.allocated_total,
				rounding_allocated_total: applyRes.rounding_allocated_total,
				prepay_amount: applyRes.prepay_amount,
				committed: true,
				balances: buildCustomerBalanceSnapshot({ ...scope.customer, ...projectedBalancePatch })
			}
			const auditOperationRow = {
				_id: cashierUpdateOperation.operationKey,
				actor_id: cashierUpdateOperation.actorId,
				operation_id: cashierUpdateOperation.operationId,
				fingerprint: cashierUpdateOperation.fingerprint,
				customer_id: customerId,
				receipt_id: receiptId,
				intake_id: auditResult.intake_id,
				command: auditCommand,
				before: { receipt: scope.receipt, allocation_rows: oldAllocationRows },
				after: { receipt: projectedReceipt, allocation_rows: applyRes.newAllocationRows },
				result: auditResult,
				created_at: now
			}
			const transactionResult = await executeCashierReceiptAllocationMutation({
				user,
				requestId,
				scope,
				targetMaps,
				touchedTargetKeys,
				oldAllocationRows,
				newAllocationRows: applyRes.newAllocationRows,
				projectedReceipt,
				receiptPatch,
				pendingCollectionRow: pendingAdjustment && pendingAdjustment.storage === 'collection' ? pendingAdjustment : null,
				pendingCollectionPatch: pendingAdjustment && pendingAdjustment.storage === 'collection' ? {
					status: 'saved',
					saved_at: now,
					saved_by: normalizeId(user && user._id) || null,
					saved_by_name: normalizeString(user && user.username),
					request_id: requestId
				} : null,
				operationRow: auditOperationRow
			})
			const logSaved = await recordCommittedLog(user, 'customer_receipt_update_v1', {
				customer_id: customerId,
				receipt_id: receiptId,
				amount: receiptAmount,
				rounding_amount: roundingAmount,
				allocation_mode: allocation.allocation_mode,
				rollback_total: rollback.rollback_total,
				adjustment_id: normalizeId(pendingAdjustment && pendingAdjustment._id),
				allocated_total: applyRes.allocated_total,
				rounding_allocated_total: applyRes.rounding_allocated_total,
				prepay_amount: applyRes.prepay_amount,
				cashier_intake: true,
				transaction_ms: transactionResult.transaction_ms
			}, requestId)
			return {
				code: 0,
				msg: logSaved ? '出纳到账收款单分配已更新' : '出纳到账收款单分配已更新；操作日志待补，到账与分配结果不受影响',
				data: {
					...auditResult,
					balances: transactionResult.balances,
					log_pending: !logSaved
				}
			}
		} catch (error) {
			if (cashierUpdateOperation) {
				try {
					const savedOperation = await readCashierAccountingOperation(cashierUpdateOperation)
					if (savedOperation) {
						return cashierAccountingIdempotentResponse(
							savedOperation,
							'出纳到账收款单分配已提交；已从操作记录恢复结果',
							{ commit_recovered: true }
						)
					}
				} catch (_) {}
			}
			return { code: error.code || 409, msg: error.message || '出纳到账收款单分配未更新，请重新查询', data: { ...(error.details || {}) } }
		}
	}
	const rollback = await rollbackReceiptAllocations({ customerId, receiptId })
	if (pendingAdjustment) rollback.adjustment_id = normalizeId(pendingAdjustment._id)
	const plan = await buildReceiptAllocationPlan(customerId, amount, roundingAmount, {
		allocationMode: allocation.allocation_mode,
		allocationStartDate: allocation.allocation_start_date,
		allocationEndDate: allocation.allocation_end_date,
		allocationTargets: allocation.allocation_targets
	})
	if (!plan.ok) return { code: plan.code || 400, msg: plan.msg || '收款单重算失败' }

	const applyRes = await applyPlanToExistingReceipt({
		user,
		requestId,
		customer,
		receiptDoc: {
			...receiptDoc,
			biz_date: bizDate,
			payment_method: paymentMethod,
			entry_kind: entryKind
		},
		plan,
		paymentMethod,
		allocationMode: allocation.allocation_mode,
		allocationStartDate: allocation.allocation_start_date,
		allocationEndDate: allocation.allocation_end_date,
		allocationTargets: allocation.allocation_targets,
		sourceType: allocationSourceType,
		sourceId: allocationSourceId,
		allocationNote,
		entryKind
	})
	if (!applyRes.ok) return { code: applyRes.code || 400, msg: applyRes.msg || '收款单重算失败' }

	await receipts.doc(receiptId).update({
		customer_name: customer.name,
		biz_date: bizDate,
		amount,
		rounding_amount: roundingAmount,
		rounding_allocated_amount: fixMoney(toNumber(applyRes.rounding_allocated_total, 0)),
		note,
		source_type: sourceType,
		source_id: sourceId || null,
		payment_method: paymentMethod,
		entry_kind: entryKind,
		receipt_adjustment_status: '',
		receipt_adjustment_id: '',
		receipt_adjustment_rollback_strategy: '',
		receipt_adjustment_snapshot: null,
		receipt_adjustment_finished_at: Date.now(),
		request_id: requestId,
		updated_at: Date.now(),
		updated_by: normalizeId(user && user._id) || null,
		updated_by_name: normalizeString(user && user.username)
	})
	if (pendingAdjustment && pendingAdjustment.storage === 'collection') {
		await receiptAdjustments.doc(normalizeId(pendingAdjustment._id)).update({
			status: 'saved',
			saved_at: Date.now(),
			saved_by: normalizeId(user && user._id) || null,
			saved_by_name: normalizeString(user && user.username),
			request_id: requestId
		})
	}

	const balances = await rebuildCustomerBalances(customerId)
	await recordLog(
		user,
		'customer_receipt_update_v1',
		{
			customer_id: customerId,
			receipt_id: receiptId,
			amount,
			rounding_amount: roundingAmount,
			allocation_mode: allocation.allocation_mode,
			rollback_total: rollback.rollback_total,
			adjustment_id: rollback.adjustment_id || '',
			allocated_total: applyRes.allocated_total,
			rounding_allocated_total: applyRes.rounding_allocated_total,
			prepay_amount: applyRes.prepay_amount
		},
		requestId
	)

	return {
		code: 0,
		msg: '收款单已更新',
		data: {
			receipt_id: receiptId,
			customer_id: customerId,
			allocated_total: applyRes.allocated_total,
			rounding_allocated_total: applyRes.rounding_allocated_total,
			prepay_amount: applyRes.prepay_amount,
			balances
		}
	}
}

async function releaseReceiptAllocationsV2(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'releaseReceiptAllocationsV2', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }
	let releaseOperation = null
	try {
		const receiptId = normalizeId(data.receipt_id || data.receiptId || data._id)
		const customerId = normalizeId(data.customer_id || data.customerId)
		const operationId = depositModel.operationId(data.operation_id || data.operationId)
		if (!receiptId) return { code: 400, msg: 'receipt_id 必填' }
		if (!customerId) return { code: 400, msg: 'customer_id 必填' }
		const command = {
			action: 'release_receipt_allocations',
			customer_id: customerId,
			receipt_id: receiptId,
			operation_id: operationId
		}
		releaseOperation = cashierAccountingOperationContext(user, command)
		const saved = await readCashierAccountingOperation(releaseOperation)
		if (saved) return cashierAccountingIdempotentResponse(saved, '该解除分配操作已完成')
		const actorId = releaseOperation.actorId
		const expectedReceipt = data.expected_receipt ?? data.expectedReceipt
		if (!expectedReceipt || typeof expectedReceipt !== 'object' || Array.isArray(expectedReceipt)) {
			cashierAccountingError('请先读取到账详情原值后再解除分配', 400)
		}

		const scope = await readCashierReceiptAccountingScope(customerId, receiptId)
		assertCashierScopeIdentity(scope, customerId, receiptId)
		if (depositModel.digest(scope.receipt) !== depositModel.digest(expectedReceipt)) {
			cashierAccountingError('气款收款单分配已被其他会计更新，请刷新到账详情后重试', 409, { stale_receipt: true })
		}
		assertCashierScopeDependencies(scope)
		if (customerRefund.protectedReceipt(scope.receipt)) cashierAccountingError('该到账收款已有退款关联，不能解除分配；请先核查退款记录')
		if (normalizeString(scope.receipt.receipt_adjustment_status) === 'pending') cashierAccountingError('该到账收款正在整单调整，请先保存或放弃调整')
		const oldAllocationRows = sortAccountingScopeRows(scope.allocationDocs.filter((row) =>
			normalizeId(row && row.receipt_id) === receiptId && normalizeId(row && row.customer_id) === customerId
		))
		const moneyScale = resolveCustomerMoneyScale(scope.customer)
		const fixMoney = (value) => fixByScale(value, moneyScale)
		const currentAllocated = fixMoney(toNumber(scope.receipt.allocated_amount, 0))
		const currentRoundingAllocated = fixMoney(toNumber(scope.receipt.rounding_allocated_amount, 0))
		if (!oldAllocationRows.length && !(currentAllocated > 0) && !(currentRoundingAllocated > 0)) {
			return { code: 400, msg: '该到账收款当前没有可解除的分配' }
		}
		const targetMaps = buildCashierTargetMaps(scope)
		const rollback = projectCashierReceiptRollback({ scope, targetMaps, allocationRows: oldAllocationRows, receiptDoc: scope.receipt })
		const now = Date.now()
		const receiptPatch = {
			rounding_amount: 0,
			allocated_amount: 0,
			rounding_allocated_amount: 0,
			unallocated_amount: fixMoney(toNumber(scope.receipt.amount, 0)),
			allocation_mode: 'checked',
			allocation_start_date: '',
			allocation_end_date: '',
			allocation_targets: [],
			intake_ever_used: true,
			receipt_adjustment_status: '',
			receipt_adjustment_id: '',
			receipt_adjustment_rollback_strategy: '',
			receipt_adjustment_snapshot: null,
			receipt_adjustment_finished_at: now,
			request_id: requestId,
			updated_at: now,
			updated_by: actorId,
			updated_by_name: normalizeString(user && user.username)
		}
		const projectedReceipt = { ...scope.receipt, ...receiptPatch }
		const projectedBalancePatch = buildCashierCustomerBalancePatch(scope.customer, targetMaps, scope.receiptDocs, projectedReceipt, requestId, now)
		const result = {
			operation_id: operationId,
			receipt_id: receiptId,
			customer_id: customerId,
			intake_id: normalizeId(scope.receipt.intake_id) || `legacy:${receiptId}`,
			released_allocation_rows: oldAllocationRows.length,
			released_total: rollback.rollback_total,
			unallocated_amount: receiptPatch.unallocated_amount,
			arrival_preserved: true,
			committed: true,
			idempotent: false,
			balances: buildCustomerBalanceSnapshot({ ...scope.customer, ...projectedBalancePatch })
		}
		const operationRow = {
			_id: releaseOperation.operationKey,
			actor_id: actorId,
			operation_id: operationId,
			fingerprint: releaseOperation.fingerprint,
			customer_id: customerId,
			receipt_id: receiptId,
			intake_id: result.intake_id,
			command,
			before: { receipt: scope.receipt, allocation_rows: oldAllocationRows },
			after: { receipt: projectedReceipt, allocation_rows: [] },
			result,
			created_at: now
		}
		const transactionResult = await executeCashierReceiptAllocationMutation({
			user,
			requestId,
			scope,
			targetMaps,
			touchedTargetKeys: rollback.touched,
			oldAllocationRows,
			newAllocationRows: [],
			projectedReceipt,
			receiptPatch,
			operationRow
		})
		const logSaved = await recordCommittedLog(user, 'customer_receipt_allocations_release_v2', {
			customer_id: customerId,
			receipt_id: receiptId,
			intake_id: result.intake_id,
			operation_id: operationId,
			released_total: rollback.rollback_total,
			allocation_rows: oldAllocationRows.length,
			arrival_preserved: true,
			transaction_ms: transactionResult.transaction_ms
		}, requestId)
		return {
			code: 0,
			msg: logSaved ? '分配已解除，原到账仍保留' : '分配已解除，原到账仍保留；操作日志待补，账务结果不受影响',
			data: { ...result, log_pending: !logSaved }
		}
	} catch (error) {
		if (releaseOperation) {
			try {
				const saved = await readCashierAccountingOperation(releaseOperation)
				if (saved) {
					return cashierAccountingIdempotentResponse(
						saved,
						'解除分配已提交；已从操作记录恢复结果，原到账仍保留',
						{ commit_recovered: true }
					)
				}
			} catch (_) {}
		}
		return {
			code: [400, 401, 403, 404, 409, 503].includes(error && error.code) ? error.code : 409,
			msg: (error && error.message) || '解除分配未完成，请保留同一操作号后重试',
			data: { ...((error && error.details) || {}) }
		}
	}
}

async function removeReceiptV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'removeReceiptV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const receiptId = normalizeId(data.receipt_id || data.receiptId || data._id)
	if (!receiptId) return { code: 400, msg: 'receipt_id 必填' }

	const receiptRes = await receipts.doc(receiptId).get()
	const receiptDoc = (receiptRes.data && receiptRes.data[0]) || null
	if (!receiptDoc) return { code: 404, msg: '收款单不存在' }
	if (isOffsetCreditReceiptRow(receiptDoc)) return { code: 409, msg: '冲抵来源不支持旧整单修改；请先安全删除原分配，再重新选择目标，额度更正须单独核对' }
	if (customerRefund.protectedReceipt(receiptDoc)) return { code: 409, msg: '该单已有退款关联，不能直接调整或删除；请核查退款记录' }
	if (isSettlementFeeReceipt(receiptDoc)) return { code: 400, msg: '手续费修正须走有备份的专用核对流程' }
	if (isDepositTransferReceipt(receiptDoc)) return { code: 400, msg: '押金转气款来源受保护，请在押金流水中核对或作废；可继续分配' }
	if (customerRefund.protectedReceipt(receiptDoc)) return { code: 409, msg: '该单已有退款关联，不能直接调整或删除；请核查退款记录' }
	if (isSettlementFeeReceipt(receiptDoc)) return { code: 400, msg: '手续费须经受保护流程修正' }
	if (isOpeningPrepayReceipt(receiptDoc)) return { code: 400, msg: '期初预付款来源受保护，可继续分配；更正须走有备份的专用核对流程' }
	if (normalizeString(receiptDoc.status) !== 'posted') return { code: 400, msg: '仅支持删除已入账收款单' }
	if (isCashierReceiptSourceType(receiptDoc.source_type)) {
		return { code: 400, msg: '出纳到账不能用删除入口；如需保留到账并撤销会计冲销，请使用“解除分配”，整笔未使用到账作废请回到出纳到账办理' }
	}

	const receiptCustomerId = normalizeId(receiptDoc.customer_id)
	const customerId = normalizeId(data.customer_id || data.customerId || receiptCustomerId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (customerId !== receiptCustomerId) return { code: 400, msg: '收款单不属于该客户' }

	const rollback = await rollbackReceiptAllocations({ customerId, receiptId })
	const now = Date.now()
	await receipts.doc(receiptId).update({
		status: 'void',
		allocated_amount: 0,
		rounding_allocated_amount: 0,
		unallocated_amount: 0,
		void_reason: normalizeString(data.reason || data.note) || 'manual_remove',
		void_at: now,
		void_by: normalizeId(user && user._id) || null,
		void_by_name: normalizeString(user && user.username),
		void_from: 'customer_statement',
		request_id: requestId,
		updated_at: now
	})

	const balances = await rebuildCustomerBalances(customerId)
	await recordLog(
		user,
		'customer_receipt_remove_v1',
		{
			customer_id: customerId,
			receipt_id: receiptId,
			rollback_total: rollback.rollback_total,
			allocation_rows: rollback.rows
		},
		requestId
	)

	return {
		code: 0,
		msg: '收款单已作废',
		data: {
			receipt_id: receiptId,
			customer_id: customerId,
			balances
		}
	}
}

async function createReceiptIntakeV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'createReceiptIntakeV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const customerId = normalizeId(data.customer_id || data.customerId)
	const amountRaw = toNumber(data.amount, 0)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (!(amountRaw > 0)) return { code: 400, msg: '收到金额必须大于0' }

	const customerRef = await resolveAccountingSettlementCustomer(customerId)
	if (!customerRef.ok) return { code: customerRef.code || 400, msg: customerRef.msg || '客户结算关系异常' }
	const customer = customerRef.customer
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const amount = fixMoney(amountRaw)
	const bizDate = normalizeBizDate(data.biz_date || data.bizDate, Date.now())
	const paymentMethodRaw = normalizeString(data.payment_method || data.paymentMethod).toLowerCase()
	if (paymentMethodRaw === 'on_account' || paymentMethodRaw === '挂账') {
		return { code: 400, msg: '出纳录款必须选择现金/转账/微信/支付宝/支票' }
	}
	const paymentMethod = normalizePaymentMethod(data.payment_method || data.paymentMethod, 'paid')
	const proofImages = normalizeProofImages(data.proof_images || data.proofImages, 9)
	if (!proofImages.length) return { code: 400, msg: '请至少上传1张收款凭证' }
	const note = normalizeString(data.note)
	const sourceType = normalizeCashierReceiptSourceType(data.source_type || data.sourceType, CASHIER_RECEIPT_SOURCE_TYPE)
	const sourceId = normalizeId(data.source_id || data.sourceId)

	const plan = {
		ok: true,
		customer_id: customer._id,
		customer_name: customer.name,
		amount,
		allocation_mode: 'period',
		allocation_start_date: bizDate,
		allocation_end_date: bizDate,
		allocation_targets: [],
		allocated_total: 0,
		prepay_amount: amount,
		total_outstanding_before: 0,
		allocations: []
	}
	const applyRes = await applyAllocationAndPersist({
		user,
		requestId,
		customer,
		plan,
		bizDate,
		paymentMethod,
		allocationMode: 'period',
		allocationStartDate: bizDate,
		allocationEndDate: bizDate,
		allocationTargets: [],
		note,
		sourceType,
		sourceId,
		entryKind: 'prepay'
	})
	const receiptId = normalizeId(applyRes && applyRes.receipt_id)
	if (!receiptId) return { code: 500, msg: '生成收款单失败' }
	const now = Date.now()
	await receipts.doc(receiptId).update({
		proof_images: proofImages,
		proof_images_count: proofImages.length,
		updated_at: now,
		updated_by: normalizeId(user && user._id) || null,
		updated_by_name: normalizeString(user && user.username)
	})

	const balances = await rebuildCustomerBalances(customer._id)
	await recordLog(
		user,
		'customer_receipt_intake_create_v1',
		{
			receipt_id: receiptId,
			customer_id: customer._id,
			input_customer_id: customerRef.inputCustomer ? normalizeId(customerRef.inputCustomer._id) : customer._id,
			matched_delivery_customer_id: customerRef.matchedDeliveryCustomer ? normalizeId(customerRef.matchedDeliveryCustomer._id) : '',
			amount,
			proof_images_count: proofImages.length
		},
		requestId
	)

	return {
		code: 0,
		msg: '收款登记成功',
		data: {
			receipt_id: receiptId,
			customer_id: customer._id,
			customer_name: customer.name,
			amount,
			allocated_total: fixMoney(toNumber(applyRes.allocated_total, 0) + toNumber(applyRes.rounding_allocated_total, 0)),
			unallocated_amount: fixMoney(toNumber(applyRes.prepay_amount, 0)),
			proof_images: proofImages,
			proof_images_count: proofImages.length,
			balances
		}
	}
}

async function updateReceiptIntakeV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'updateReceiptIntakeV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const receiptId = normalizeId(data.receipt_id || data.receiptId || data._id)
	if (!receiptId) return { code: 400, msg: 'receipt_id 必填' }

	const receiptRes = await receipts.doc(receiptId).get()
	const receiptDoc = (receiptRes.data && receiptRes.data[0]) || null
	if (!receiptDoc) return { code: 404, msg: '收款单不存在' }
	if (customerRefund.protectedReceipt(receiptDoc)) return { code:409, msg:'该收款已有退款关联，不能直接编辑或删除' }
	if (normalizeString(receiptDoc.status) !== 'posted') return { code: 400, msg: '仅支持编辑已入账收款单' }
	if (!isCashierReceiptSourceType(receiptDoc.source_type)) return { code: 400, msg: '该收款单不是出纳录款来源' }

	const requestedCustomerId = normalizeId(data.customer_id || data.customerId || receiptDoc.customer_id)
	if (!requestedCustomerId) return { code: 400, msg: 'customer_id 必填' }
	const customerRef = await resolveAccountingSettlementCustomer(requestedCustomerId)
	if (!customerRef.ok) return { code: customerRef.code || 400, msg: customerRef.msg || '客户结算关系异常' }
	const customer = customerRef.customer
	const customerId = normalizeId(customer && customer._id)
	if (customerId !== normalizeId(receiptDoc.customer_id)) return { code: 400, msg: '收款单不属于该客户' }
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)

	const allocationRows = await listReceiptAllocationRows(receiptId, customerId)
	const allocatedAmount = fixMoney(toNumber(receiptDoc.allocated_amount, 0))
	const roundingAllocatedAmount = fixMoney(toNumber(receiptDoc.rounding_allocated_amount, 0))
	if (allocatedAmount > moneyEpsilon(moneyScale) || roundingAllocatedAmount > moneyEpsilon(moneyScale) || allocationRows.length) {
		return { code: 400, msg: '该收款单已发生分配，请到客户对账中调整后再修改' }
	}

	const amountInput = data.amount == null || data.amount === '' ? receiptDoc.amount : data.amount
	const amount = fixMoney(toNumber(amountInput, 0))
	if (!(amount > 0)) return { code: 400, msg: '收到金额必须大于0' }
	const bizDate = normalizeBizDate(data.biz_date || data.bizDate || receiptDoc.biz_date, Date.now())
	const paymentMethodInput = data.payment_method ?? data.paymentMethod ?? receiptDoc.payment_method
	const paymentMethodRaw = normalizeString(paymentMethodInput).toLowerCase()
	if (paymentMethodRaw === 'on_account' || paymentMethodRaw === '挂账') {
		return { code: 400, msg: '出纳录款必须选择现金/转账/微信/支付宝/支票' }
	}
	const paymentMethod = normalizePaymentMethod(paymentMethodInput, 'paid')
	const note = data.note === undefined ? normalizeString(receiptDoc.note) : normalizeString(data.note)
	const sourceType = normalizeCashierReceiptSourceType(receiptDoc.source_type, CASHIER_RECEIPT_SOURCE_TYPE)
	const sourceId = normalizeId(receiptDoc.source_id)
	const proofInputProvided = data.proof_images !== undefined || data.proofImages !== undefined
	const proofImages = normalizeProofImages(
		proofInputProvided ? data.proof_images || data.proofImages : receiptDoc.proof_images,
		9
	)
	if (!proofImages.length) return { code: 400, msg: '请至少上传1张收款凭证' }

	const now = Date.now()
	await receipts.doc(receiptId).update({
		customer_name: customer.name,
		biz_date: bizDate,
		amount,
		allocated_amount: 0,
		rounding_allocated_amount: 0,
		unallocated_amount: amount,
		payment_method: paymentMethod,
		note,
		source_type: sourceType,
		source_id: sourceId || null,
		proof_images: proofImages,
		proof_images_count: proofImages.length,
		request_id: requestId,
		updated_at: now,
		updated_by: normalizeId(user && user._id) || null,
		updated_by_name: normalizeString(user && user.username)
	})

	const balances = await rebuildCustomerBalances(customerId)
	await recordLog(
		user,
		'customer_receipt_intake_update_v1',
		{
			customer_id: customerId,
			input_customer_id: customerRef.inputCustomer ? normalizeId(customerRef.inputCustomer._id) : customerId,
			matched_delivery_customer_id: customerRef.matchedDeliveryCustomer ? normalizeId(customerRef.matchedDeliveryCustomer._id) : '',
			receipt_id: receiptId,
			amount,
			proof_images_count: proofImages.length
		},
		requestId
	)

	return {
		code: 0,
		msg: '收款登记已更新',
		data: {
			receipt_id: receiptId,
			customer_id: customerId,
			amount,
			unallocated_amount: amount,
			proof_images: proofImages,
			proof_images_count: proofImages.length,
			balances
		}
	}
}

async function removeReceiptIntakeV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'removeReceiptIntakeV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const receiptId = normalizeId(data.receipt_id || data.receiptId || data._id)
	if (!receiptId) return { code: 400, msg: 'receipt_id 必填' }

	const receiptRes = await receipts.doc(receiptId).get()
	const receiptDoc = (receiptRes.data && receiptRes.data[0]) || null
	if (!receiptDoc) return { code: 404, msg: '收款单不存在' }
	if (customerRefund.protectedReceipt(receiptDoc)) return { code:409, msg:'该收款已有退款关联，不能直接编辑或删除' }
	if (normalizeString(receiptDoc.status) !== 'posted') return { code: 400, msg: '仅支持删除已入账收款单' }
	if (!isCashierReceiptSourceType(receiptDoc.source_type)) return { code: 400, msg: '该收款单不是出纳录款来源' }

	const customerId = normalizeId(data.customer_id || data.customerId || receiptDoc.customer_id)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (customerId !== normalizeId(receiptDoc.customer_id)) return { code: 400, msg: '收款单不属于该客户' }
	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }
	const voidReason = normalizeString(data.void_reason || data.voidReason || data.reason || data.note)
	if (!voidReason) return { code: 400, msg: '作废原因必填' }

	const rollback = await rollbackReceiptAllocations({ customerId, receiptId })

	const now = Date.now()
	await receipts.doc(receiptId).update({
		status: 'void',
		allocated_amount: 0,
		rounding_allocated_amount: 0,
		unallocated_amount: 0,
		void_reason: voidReason,
		void_at: now,
		void_by: normalizeId(user && user._id) || null,
		void_by_name: normalizeString(user && user.username),
		void_from: 'cashier_receipt_intake',
		request_id: requestId,
		updated_at: now
	})

	const balances = await rebuildCustomerBalances(customerId)
	await recordLog(
		user,
		'customer_receipt_intake_remove_v1',
		{
			customer_id: customerId,
			receipt_id: receiptId,
			void_reason: voidReason,
			rollback_total: rollback.rollback_total,
			allocation_rows: rollback.rows
		},
		requestId
	)

	return {
		code: 0,
		msg: '收款登记已作废',
		data: {
			receipt_id: receiptId,
			customer_id: customerId,
			balances
		}
	}
}

async function listReceiptIntakeV1(user, data) {
	void user
	const requestedCustomerId = normalizeId(data.customer_id || data.customerId)
	let customerId = ''
	const dateFrom = normalizeDate(data.date_from || data.dateFrom)
	const dateTo = normalizeDate(data.date_to || data.dateTo)
	const includeVoidInput = data.include_void ?? data.includeVoid
	const includeVoid =
		includeVoidInput === true ||
		includeVoidInput === 1 ||
		normalizeString(includeVoidInput).toLowerCase() === 'true' ||
		normalizeString(includeVoidInput) === '1'
	if (dateFrom && dateTo && dateFrom > dateTo) return { code: 400, msg: '开始日期不能晚于结束日期' }
	if (requestedCustomerId) {
		const customerRef = await resolveAccountingSettlementCustomer(requestedCustomerId)
		if (!customerRef.ok) return { code: customerRef.code || 400, msg: customerRef.msg || '客户结算关系异常' }
		customerId = normalizeId(customerRef.customer && customerRef.customer._id)
	}
	const pageSize = Math.min(Math.max(toNumber(data.pageSize, 20), 1), 50)
	const page = Math.max(toNumber(data.page, 1), 1)

	const whereParts = [
		includeVoid ? { status: dbCmd.in(['posted', 'void']) } : { status: 'posted' },
		{ source_type: dbCmd.in(CASHIER_RECEIPT_SOURCE_TYPES) }
	]
	const hiddenWhere = buildNotHiddenCustomerFieldsWhere(dbCmd, await fetchHiddenCustomerIds(customers), ['customer_id'])
	if (hiddenWhere) whereParts.push(hiddenWhere)
	if (customerId) whereParts.unshift({ customer_id: customerId })
	if (dateFrom) whereParts.push({ biz_date: dbCmd.gte(dateFrom) })
	if (dateTo) whereParts.push({ biz_date: dbCmd.lte(dateTo) })
	const where = whereParts.length === 1 ? whereParts[0] : dbCmd.and(whereParts)
	const totalRes = await receipts.where(where).count()
	const total = toNumber(totalRes.total, 0)
	const res = await receipts
		.where(where)
		.orderBy('biz_date', 'desc')
		.orderBy('created_at', 'desc')
		.skip((page - 1) * pageSize)
		.limit(pageSize)
		.get()
	const rows = Array.isArray(res.data) ? res.data : []
	const receiptIds = rows.map((row) => normalizeId(row && row._id)).filter(Boolean)
	const allocationRows = await listAllocationsByReceiptIds(customerId, receiptIds, 5000)
	const customerIds = Array.from(
		new Set(rows.map((row) => normalizeId(row && row.customer_id)).filter(Boolean))
	)
	const customerScaleMap = new Map()
	for (const idChunk of chunkStrings(customerIds, 80)) {
		const customerRes = await customers
			.where({ _id: dbCmd.in(idChunk) })
			.field({ _id: true, default_price_unit: true })
			.get()
		for (const doc of Array.isArray(customerRes.data) ? customerRes.data : []) {
			customerScaleMap.set(normalizeId(doc && doc._id), resolveCustomerMoneyScale(doc))
		}
	}
	const allocMap = new Map()
	for (const row of allocationRows) {
		const receiptId = normalizeId(row && row.receipt_id)
		if (!receiptId) continue
		const list = allocMap.get(receiptId) || []
		list.push(row)
		allocMap.set(receiptId, list)
	}

	const list = rows.map((row) => {
		const receiptId = normalizeId(row && row._id)
		const rowCustomerId = normalizeId(row && row.customer_id)
		const moneyScale = customerScaleMap.get(rowCustomerId) || 2
		const fixMoney = (value) => fixByScale(value, moneyScale)
		const rowStatus = normalizeString(row && row.status) || 'posted'
		const amount = fixMoney(toNumber(row && row.amount, 0))
		const allocatedAmount = fixMoney(toNumber(row && row.allocated_amount, 0))
		const roundingAllocatedAmount = fixMoney(toNumber(row && row.rounding_allocated_amount, 0))
		const allocatedTotal = fixMoney(allocatedAmount + roundingAllocatedAmount)
		const unallocatedAmount = fixMoney(toNumber(row && row.unallocated_amount, 0))
		const targets = buildAllocationTargetSummaryRows(allocMap.get(receiptId) || [], moneyScale)
		const targetDates = Array.from(
			new Set(
				targets
					.map((item) => normalizeDate(item && item.target_date))
					.filter(Boolean)
			)
		).sort((a, b) => (a === b ? 0 : a < b ? -1 : 1))
		const allocationStatus =
			rowStatus === 'void'
				? 'void'
				: receiptAllocationStatusValue(amount, allocatedTotal, unallocatedAmount, moneyScale)
		const proofImages = normalizeProofImages(row && row.proof_images, 9)
		const editable = rowStatus === 'posted' && allocationStatus === 'unallocated' && targets.length === 0
		return {
			_id: receiptId,
			customer_id: normalizeId(row && row.customer_id),
			customer_name: normalizeString(row && row.customer_name),
			biz_date: normalizeDate(row && row.biz_date),
			amount,
			allocated_amount: allocatedAmount,
			rounding_allocated_amount: roundingAllocatedAmount,
			allocated_total: allocatedTotal,
			unallocated_amount: unallocatedAmount,
			payment_method: normalizePaymentMethod(row && row.payment_method, 'paid'),
			note: normalizeString(row && row.note),
			source_type: normalizeString(row && row.source_type),
			money_scale: moneyScale,
			allocation_mode: normalizeAllocationMode(row && row.allocation_mode, 'period'),
			allocation_start_date: normalizeDate(row && row.allocation_start_date),
			allocation_end_date: normalizeDate(row && row.allocation_end_date),
			allocation_target_date_start: targetDates[0] || '',
			allocation_target_date_end: targetDates[targetDates.length - 1] || '',
			allocation_target_date_count: targetDates.length,
			proof_images: proofImages,
			proof_images_count: proofImages.length,
			status: rowStatus,
			allocation_status: allocationStatus,
			allocation_status_text: receiptAllocationStatusText(allocationStatus),
			allocation_target_count: targets.length,
			allocation_targets_preview: targets.slice(0, CASHIER_TARGET_PREVIEW_LIMIT),
			editable,
			removable: rowStatus === 'posted',
			void_reason: normalizeString(row && row.void_reason),
			void_at: toNumber(row && row.void_at, 0),
			void_by: normalizeId(row && row.void_by),
			void_by_name: normalizeString(row && row.void_by_name),
			void_from: normalizeString(row && row.void_from),
			created_at: toNumber(row && row.created_at, 0),
			updated_at: toNumber(row && row.updated_at, 0)
		}
	})

	return {
		code: 0,
		data: list,
		paging: {
			page,
			pageSize,
			total,
			hasMore: page * pageSize < total
		}
	}
}

async function listReceiptAllocationTargetsV1(user, data) {
	void user
	const receiptId = normalizeId(data.receipt_id || data.receiptId)
	if (!receiptId) return { code: 400, msg: 'receipt_id 必填' }
	const receiptRes = await receipts.doc(receiptId).get()
	const receiptDoc = (receiptRes.data && receiptRes.data[0]) || null
	if (!receiptDoc) return { code: 404, msg: '收款单不存在' }
	if (normalizeString(receiptDoc.status) !== 'posted') return { code: 400, msg: '仅支持查看已入账收款单' }
	if (!isCashierReceiptSourceType(receiptDoc.source_type)) return { code: 400, msg: '该收款单不是出纳录款来源' }

	const customerId = normalizeId(data.customer_id || data.customerId || receiptDoc.customer_id)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (customerId !== normalizeId(receiptDoc.customer_id)) return { code: 400, msg: '收款单不属于该客户' }
	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }
	const moneyScale = resolveCustomerMoneyScale(customer)
	const pageSize = Math.min(Math.max(toNumber(data.pageSize, 50), 1), 200)
	const page = Math.max(toNumber(data.page, 1), 1)

	const allocationRows = await listReceiptAllocationRows(receiptId, customerId)
	const summaryRows = buildAllocationTargetSummaryRows(allocationRows, moneyScale)
	const total = summaryRows.length
	const start = (page - 1) * pageSize
	const list = summaryRows.slice(start, start + pageSize)

	return {
		code: 0,
		data: list,
		receipt: {
			_id: receiptId,
			customer_id: customerId,
			customer_name: normalizeString(receiptDoc.customer_name),
			biz_date: normalizeDate(receiptDoc.biz_date),
			amount: fixByScale(toNumber(receiptDoc.amount, 0), moneyScale),
			allocated_amount: fixByScale(toNumber(receiptDoc.allocated_amount, 0), moneyScale),
			rounding_allocated_amount: fixByScale(toNumber(receiptDoc.rounding_allocated_amount, 0), moneyScale),
			unallocated_amount: fixByScale(toNumber(receiptDoc.unallocated_amount, 0), moneyScale),
			money_scale: moneyScale
		},
		paging: {
			page,
			pageSize,
			total,
			hasMore: page * pageSize < total
		}
	}
}

async function createPrepayEntryV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'createPrepayEntryV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const customerId = normalizeId(data.customer_id || data.customerId)
	const amount = toNumber(data.amount, 0)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (!(amount > 0)) return { code: 400, msg: '预付金额必须大于0' }

	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)

	const bizDate = normalizeBizDate(data.biz_date || data.bizDate, Date.now())
	const paymentMethodRaw = normalizeString(data.payment_method || data.paymentMethod).toLowerCase()
	if (paymentMethodRaw === 'on_account' || paymentMethodRaw === '挂账') {
		return { code: 400, msg: '预付录入必须选择现金/转账/微信/支付宝/支票' }
	}
	const paymentMethod = normalizePaymentMethod(data.payment_method || data.paymentMethod, 'paid')
	const note = normalizeString(data.note)
	const applyStrategy = normalizePrepayApplyStrategy(data.apply_strategy || data.applyStrategy, 'hold_only')
	const entryKind = normalizeEntryKind(data.entry_kind || data.entryKind, 'prepay')

	let plan = null
	let allocationMode = 'period'
	let allocationStartDate = bizDate
	let allocationEndDate = bizDate
	let allocationTargets = []
	if (applyStrategy === 'allocate_period') {
		const allocation = resolveAllocationConfig(data)
		if (!allocation.ok) return { code: allocation.code || 400, msg: allocation.msg || '分配参数无效' }
		allocationMode = allocation.allocation_mode
		allocationStartDate = allocation.allocation_start_date
		allocationEndDate = allocation.allocation_end_date
		allocationTargets = allocation.allocation_targets
		const allocationPlan = await buildAllocationPlan(customerId, amount, {
			allocationMode,
			allocationStartDate,
			allocationEndDate,
			allocationTargets
		})
		if (!allocationPlan.ok) return { code: allocationPlan.code || 400, msg: allocationPlan.msg || '预付录入失败' }
		plan = allocationPlan
	} else {
		plan = {
			ok: true,
			customer_id: customer._id,
			customer_name: customer.name,
			amount: fixMoney(amount),
			allocation_mode: 'period',
			allocation_start_date: bizDate,
			allocation_end_date: bizDate,
			allocation_targets: [],
			allocated_total: 0,
			prepay_amount: fixMoney(amount),
			total_outstanding_before: 0,
			allocations: []
		}
	}

	const sourceType = normalizeString(data.source_type || data.sourceType) || (entryKind === 'offset_credit' ? 'customer_offset_credit_manual' : 'customer_prepay_manual')
	if (sourceType === customerRefund.SOURCE) return { ok: false, code: 400, msg: '请使用退款登记入口' }
	if (isSettlementFeeReceipt({ source_type: sourceType })) return { ok: false, code: 400, msg: '手续费仅能由受保护核对流程登记' }
	if (isDepositTransferReceipt({ source_type: sourceType })) return { code: 400, msg: '押金转气款只能由押金专用流程登记' }
	if (isOpeningPrepayReceipt({ source_type: sourceType })) return { code: 400, msg: '期初预付款须经有依据的专用转入流程登记' }
	const sourceId = normalizeId(data.source_id || data.sourceId)
	const applyRes = await applyAllocationAndPersist({
		user,
		requestId,
		customer,
		plan,
		bizDate,
		paymentMethod,
		allocationMode,
		allocationStartDate,
		allocationEndDate,
		allocationTargets,
		note,
		sourceType,
		sourceId,
		entryKind
	})
	const balances = await rebuildCustomerBalances(customer._id)
	await recordLog(
		user,
		'customer_prepay_entry_v1',
		{
			receipt_id: applyRes.receipt_id,
			customer_id: customer._id,
			amount: fixMoney(amount),
			apply_strategy: applyStrategy,
			entry_kind: entryKind,
			allocated_total: applyRes.allocated_total,
			prepay_amount: applyRes.prepay_amount
		},
		requestId
	)

	return {
		code: 0,
		msg: applyStrategy === 'allocate_period' ? '录入成功（已按规则冲欠）' : '录入成功',
		data: {
			receipt_id: applyRes.receipt_id,
			customer_id: customer._id,
			customer_name: customer.name,
			apply_strategy: applyStrategy,
			entry_kind: entryKind,
			allocated_total: applyRes.allocated_total,
			prepay_amount: applyRes.prepay_amount,
			balances
		}
	}
}

async function createOpeningDebtEntryV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'createOpeningDebtEntryV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const customerId = normalizeId(data.customer_id || data.customerId)
	const amountRaw = toNumber(data.amount, 0)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (!(amountRaw > 0)) return { code: 400, msg: '欠款金额必须大于0' }

	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const amount = fixMoney(amountRaw)
	const roundingAmountInput = data.rounding_amount ?? data.roundingAmount
	const roundingAmountRaw = roundingAmountInput == null || roundingAmountInput === '' ? 0 : toNumber(roundingAmountInput, 0)
	if (!Number.isFinite(roundingAmountRaw) || roundingAmountRaw < 0) return { code: 400, msg: '抹零金额不能小于0' }
	const roundingAmountFixed = fixMoney(roundingAmountRaw)
	if (roundingAmountFixed > amount) return { code: 400, msg: '抹零金额不能大于欠款金额' }
	const roundingAmount = resolveOpeningDebtRoundingAmount(amount, roundingAmountFixed, moneyScale)
	const effectiveShouldReceive = amount > 0 ? fixMoney(Math.max(amount - roundingAmount, 0)) : 0
	const paymentStatus = resolvePaymentStatusByAmount(effectiveShouldReceive, 0, moneyScale)
	const bizDate = normalizeBizDate(data.biz_date || data.bizDate, Date.now())
	const note = normalizeString(data.note)
	const sourceTypeInput = normalizeString(data.source_type || data.sourceType)
	if (sourceTypeInput === 'balance_adjustment') return { code: 400, msg: '非现金余额调整仅能通过有备份的专用核对流程登记' }
	const sourceType = isOtherFeeSourceType(sourceTypeInput)
		? 'customer_opening_debt_manual'
		: (sourceTypeInput || 'customer_opening_debt_manual')
	const sourceId = normalizeId(data.source_id || data.sourceId)

	const now = Date.now()
	const payload = {
		customer_id: customer._id,
		customer_name: customer.name,
		biz_date: bizDate,
		amount,
		rounding_amount: roundingAmount,
		amount_received: 0,
		receipt_rounding_amount: 0,
		outstanding: effectiveShouldReceive,
		payment_status: paymentStatus,
		note,
		status: 'posted',
		source_type: sourceType,
		source_id: sourceId || null,
		money_scale: moneyScale,
		request_id: requestId,
		created_at: now,
		created_by: normalizeId(user && user._id) || null,
		created_by_name: normalizeString(user && user.username),
		updated_at: now
	}
	const addRes = await openingDebts.add(payload)
	const openingDebtId = normalizeId(addRes && addRes.id)
	const balances = await rebuildCustomerBalances(customerId)
	await recordLog(
		user,
		'customer_opening_debt_create_v1',
		{
			customer_id: customerId,
			opening_debt_id: openingDebtId,
			amount,
			rounding_amount: roundingAmount,
			should_receive_effective: effectiveShouldReceive,
			biz_date: bizDate
		},
		requestId
	)

	return {
		code: 0,
		msg: '历史欠款已登记',
		data: {
			_id: openingDebtId,
			customer_id: customerId,
			amount,
			rounding_amount: roundingAmount,
			should_receive_effective: effectiveShouldReceive,
			amount_received: 0,
			outstanding: effectiveShouldReceive,
			payment_status: paymentStatus,
			biz_date: bizDate,
			note,
			balances
		}
	}
}

async function updateOpeningDebtEntryV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'updateOpeningDebtEntryV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const openingDebtId = normalizeId(data.opening_debt_id || data.openingDebtId || data._id)
	if (!openingDebtId) return { code: 400, msg: 'opening_debt_id 必填' }

	const debtRes = await openingDebts.doc(openingDebtId).get()
	const debtDoc = (debtRes.data && debtRes.data[0]) || null
	if (!debtDoc) return { code: 404, msg: '历史欠款不存在' }
	if (normalizeString(debtDoc.status) !== 'posted') return { code: 400, msg: '仅支持编辑已入账历史欠款' }
	if (resolveOpeningDebtEntryType(debtDoc) !== 'opening_debt') return { code: 400, msg: '该记录不是历史欠款' }

	const debtCustomerId = normalizeId(debtDoc.customer_id)
	const customerId = normalizeId(data.customer_id || data.customerId || debtCustomerId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (customerId !== debtCustomerId) return { code: 400, msg: '历史欠款不属于该客户' }

	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }
	const moneyScale = resolveOpeningDebtMoneyScale(debtDoc, resolveCustomerMoneyScale(customer))
	const fixMoney = (value) => fixByScale(value, moneyScale)

	const amountRaw = data.amount == null || data.amount === '' ? debtDoc.amount : data.amount
	const amount = fixMoney(toNumber(amountRaw, 0))
	if (!(amount > 0)) return { code: 400, msg: '欠款金额必须大于0' }
	const roundingAmountInput = data.rounding_amount ?? data.roundingAmount
	const roundingAmountRaw = roundingAmountInput == null || roundingAmountInput === ''
		? toNumber(debtDoc.rounding_amount, 0)
		: toNumber(roundingAmountInput, 0)
	if (!Number.isFinite(roundingAmountRaw) || roundingAmountRaw < 0) return { code: 400, msg: '抹零金额不能小于0' }
	const roundingAmountFixed = fixMoney(roundingAmountRaw)
	if (roundingAmountFixed > amount) return { code: 400, msg: '抹零金额不能大于欠款金额' }
	const roundingAmount = resolveOpeningDebtRoundingAmount(amount, roundingAmountFixed, moneyScale)
	const effectiveShouldReceive = amount > 0 ? fixMoney(Math.max(amount - roundingAmount, 0)) : 0
	const amountReceived = fixMoney(toNumber(debtDoc.amount_received, 0))
	const receiptRoundingAmount = fixMoney(toNumber(debtDoc.receipt_rounding_amount, 0))
	const paidTotal = fixMoney(amountReceived + receiptRoundingAmount)
	if (effectiveShouldReceive < paidTotal) return { code: 400, msg: '计费应收不能小于已冲销金额' }
	const bizDate = normalizeBizDate(data.biz_date || data.bizDate || debtDoc.biz_date, Date.now())
	const note = data.note === undefined ? normalizeString(debtDoc.note) : normalizeString(data.note)
	const sourceTypeInput = normalizeString(data.source_type || data.sourceType || debtDoc.source_type)
	if (sourceTypeInput === 'balance_adjustment') return { code: 400, msg: '非现金余额调整仅能通过有备份的专用核对流程登记' }
	const sourceType = isOtherFeeSourceType(sourceTypeInput)
		? 'customer_opening_debt_manual'
		: (sourceTypeInput || 'customer_opening_debt_manual')
	const sourceIdRaw = data.source_id !== undefined || data.sourceId !== undefined ? data.source_id ?? data.sourceId : debtDoc.source_id
	const sourceId = normalizeId(sourceIdRaw)
	const paymentStatus = resolvePaymentStatusByAmount(effectiveShouldReceive, paidTotal, moneyScale)
	const outstanding = effectiveShouldReceive > paidTotal ? fixMoney(effectiveShouldReceive - paidTotal) : 0

	await openingDebts.doc(openingDebtId).update({
		customer_name: customer.name,
		biz_date: bizDate,
		amount,
		rounding_amount: roundingAmount,
		amount_received: amountReceived,
		receipt_rounding_amount: receiptRoundingAmount,
		outstanding,
		payment_status: paymentStatus,
		note,
		source_type: sourceType,
		source_id: sourceId || null,
		money_scale: moneyScale,
		request_id: requestId,
		updated_at: Date.now(),
		updated_by: normalizeId(user && user._id) || null,
		updated_by_name: normalizeString(user && user.username)
	})

	const balances = await rebuildCustomerBalances(customerId)
	await recordLog(
		user,
		'customer_opening_debt_update_v1',
		{
			customer_id: customerId,
			opening_debt_id: openingDebtId,
			amount,
			rounding_amount: roundingAmount,
			should_receive_effective: effectiveShouldReceive,
			amount_received: amountReceived,
			outstanding
		},
		requestId
	)

	return {
		code: 0,
		msg: '历史欠款已更新',
		data: {
			_id: openingDebtId,
			customer_id: customerId,
			amount,
			rounding_amount: roundingAmount,
			should_receive_effective: effectiveShouldReceive,
			amount_received: amountReceived,
			receipt_rounding_amount: receiptRoundingAmount,
			outstanding,
			payment_status: paymentStatus,
			biz_date: bizDate,
			note,
			balances
		}
	}
}

async function removeOpeningDebtEntryV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'removeOpeningDebtEntryV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const openingDebtId = normalizeId(data.opening_debt_id || data.openingDebtId || data._id)
	if (!openingDebtId) return { code: 400, msg: 'opening_debt_id 必填' }

	const debtRes = await openingDebts.doc(openingDebtId).get()
	const debtDoc = (debtRes.data && debtRes.data[0]) || null
	if (!debtDoc) return { code: 404, msg: '历史欠款不存在' }
	if (normalizeString(debtDoc.status) !== 'posted') return { code: 400, msg: '仅支持删除已入账历史欠款' }
	if (resolveOpeningDebtEntryType(debtDoc) !== 'opening_debt') return { code: 400, msg: '该记录不是历史欠款' }

	const debtCustomerId = normalizeId(debtDoc.customer_id)
	const customerId = normalizeId(data.customer_id || data.customerId || debtCustomerId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (customerId !== debtCustomerId) return { code: 400, msg: '历史欠款不属于该客户' }

	const linkedRes = await allocations
		.where({
			customer_id: customerId,
			target_type: 'opening_debt',
			target_id: openingDebtId
		})
		.limit(1)
		.get()
	const linkedRows = Array.isArray(linkedRes.data) ? linkedRes.data : []
	const debtPaidTotal = fixByScale(
		toNumber(debtDoc.amount_received, 0) + toNumber(debtDoc.receipt_rounding_amount, 0),
		resolveOpeningDebtMoneyScale(debtDoc, 2)
	)
	if (linkedRows.length || debtPaidTotal > 0) {
		return { code: 400, msg: '该历史欠款已有收款分配，请先处理相关收款单后再删除' }
	}

	const now = Date.now()
	await openingDebts.doc(openingDebtId).update({
		status: 'void',
		void_reason: normalizeString(data.reason || data.note) || 'manual_remove',
		void_at: now,
		void_by: normalizeId(user && user._id) || null,
		void_by_name: normalizeString(user && user.username),
		request_id: requestId,
		updated_at: now
	})
	const balances = await rebuildCustomerBalances(customerId)
	await recordLog(
		user,
		'customer_opening_debt_remove_v1',
		{
			customer_id: customerId,
			opening_debt_id: openingDebtId
		},
		requestId
	)

	return {
		code: 0,
		msg: '历史欠款已删除',
		data: {
			_id: openingDebtId,
			customer_id: customerId,
			balances
		}
	}
}

async function createOtherFeeEntryV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'createOtherFeeEntryV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const customerId = normalizeId(data.customer_id || data.customerId)
	const amountRaw = toNumber(data.amount, 0)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (!(amountRaw > 0)) return { code: 400, msg: '其他费用金额必须大于0' }

	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const amount = fixMoney(amountRaw)
	const bizDate = normalizeBizDate(data.biz_date || data.bizDate, Date.now())
	const note = normalizeString(data.note)
	const sourceTypeInput = normalizeString(data.source_type || data.sourceType)
	if (sourceTypeInput === 'balance_adjustment') return { code: 400, msg: '非现金余额调整仅能通过有备份的专用核对流程登记' }
	const sourceType = isOtherFeeSourceType(sourceTypeInput)
		? sourceTypeInput
		: 'customer_other_fee_manual'
	const sourceId = normalizeId(data.source_id || data.sourceId)

	const now = Date.now()
	const payload = {
		customer_id: customer._id,
		customer_name: customer.name,
		biz_date: bizDate,
		amount,
		rounding_amount: 0,
		amount_received: 0,
		receipt_rounding_amount: 0,
		outstanding: amount,
		payment_status: 'unpaid',
		note,
		status: 'posted',
		source_type: sourceType,
		source_id: sourceId || null,
		money_scale: moneyScale,
		request_id: requestId,
		created_at: now,
		created_by: normalizeId(user && user._id) || null,
		created_by_name: normalizeString(user && user.username),
		updated_at: now
	}
	const addRes = await openingDebts.add(payload)
	const otherFeeId = normalizeId(addRes && addRes.id)
	const balances = await rebuildCustomerBalances(customerId)
	await recordLog(
		user,
		'customer_other_fee_create_v1',
		{
			customer_id: customerId,
			other_fee_id: otherFeeId,
			amount,
			biz_date: bizDate
		},
		requestId
	)

	return {
		code: 0,
		msg: '其他费用已登记',
		data: {
			_id: otherFeeId,
			customer_id: customerId,
			amount,
			amount_received: 0,
			outstanding: amount,
			payment_status: 'unpaid',
			biz_date: bizDate,
			note,
			balances
		}
	}
}

async function updateOtherFeeEntryV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'updateOtherFeeEntryV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const otherFeeId = normalizeId(
		data.other_fee_id || data.otherFeeId || data.opening_debt_id || data.openingDebtId || data._id
	)
	if (!otherFeeId) return { code: 400, msg: 'other_fee_id 必填' }

	const debtRes = await openingDebts.doc(otherFeeId).get()
	const debtDoc = (debtRes.data && debtRes.data[0]) || null
	if (!debtDoc) return { code: 404, msg: '其他费用不存在' }
	if (normalizeString(debtDoc.status) !== 'posted') return { code: 400, msg: '仅支持编辑已入账其他费用' }
	if (resolveOpeningDebtEntryType(debtDoc) !== 'other_fee') return { code: 400, msg: '该记录不是其他费用' }

	const debtCustomerId = normalizeId(debtDoc.customer_id)
	const customerId = normalizeId(data.customer_id || data.customerId || debtCustomerId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (customerId !== debtCustomerId) return { code: 400, msg: '其他费用不属于该客户' }

	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }
	const moneyScale = resolveOpeningDebtMoneyScale(debtDoc, resolveCustomerMoneyScale(customer))
	const fixMoney = (value) => fixByScale(value, moneyScale)

	const amountRaw = data.amount == null || data.amount === '' ? debtDoc.amount : data.amount
	const amount = fixMoney(toNumber(amountRaw, 0))
	if (!(amount > 0)) return { code: 400, msg: '其他费用金额必须大于0' }

	const amountReceived = fixMoney(toNumber(debtDoc.amount_received, 0))
	const receiptRoundingAmount = fixMoney(toNumber(debtDoc.receipt_rounding_amount, 0))
	const paidTotal = fixMoney(amountReceived + receiptRoundingAmount)
	if (amount < paidTotal) return { code: 400, msg: '其他费用金额不能小于已冲销金额' }
	const bizDate = normalizeBizDate(data.biz_date || data.bizDate || debtDoc.biz_date, Date.now())
	const note = data.note === undefined ? normalizeString(debtDoc.note) : normalizeString(data.note)
	const sourceTypeInput = normalizeString(data.source_type || data.sourceType || debtDoc.source_type)
	if (sourceTypeInput === 'balance_adjustment') return { code: 400, msg: '非现金余额调整仅能通过有备份的专用核对流程登记' }
	const sourceType = isOtherFeeSourceType(sourceTypeInput)
		? sourceTypeInput
		: 'customer_other_fee_manual'
	const sourceIdRaw = data.source_id !== undefined || data.sourceId !== undefined ? data.source_id ?? data.sourceId : debtDoc.source_id
	const sourceId = normalizeId(sourceIdRaw)
	const paymentStatus = resolvePaymentStatusByAmount(amount, paidTotal, moneyScale)
	const outstanding = amount > paidTotal ? fixMoney(amount - paidTotal) : 0

	await openingDebts.doc(otherFeeId).update({
		customer_name: customer.name,
		biz_date: bizDate,
		amount,
		rounding_amount: 0,
		amount_received: amountReceived,
		receipt_rounding_amount: receiptRoundingAmount,
		outstanding,
		payment_status: paymentStatus,
		note,
		source_type: sourceType,
		source_id: sourceId || null,
		money_scale: moneyScale,
		request_id: requestId,
		updated_at: Date.now(),
		updated_by: normalizeId(user && user._id) || null,
		updated_by_name: normalizeString(user && user.username)
	})

	const balances = await rebuildCustomerBalances(customerId)
	await recordLog(
		user,
		'customer_other_fee_update_v1',
		{
			customer_id: customerId,
			other_fee_id: otherFeeId,
			amount,
			amount_received: amountReceived,
			outstanding
		},
		requestId
	)

	return {
		code: 0,
		msg: '其他费用已更新',
		data: {
			_id: otherFeeId,
			customer_id: customerId,
			amount,
			amount_received: amountReceived,
			receipt_rounding_amount: receiptRoundingAmount,
			outstanding,
			payment_status: paymentStatus,
			biz_date: bizDate,
			note,
			balances
		}
	}
}

async function removeOtherFeeEntryV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'removeOtherFeeEntryV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const otherFeeId = normalizeId(
		data.other_fee_id || data.otherFeeId || data.opening_debt_id || data.openingDebtId || data._id
	)
	if (!otherFeeId) return { code: 400, msg: 'other_fee_id 必填' }

	const debtRes = await openingDebts.doc(otherFeeId).get()
	const debtDoc = (debtRes.data && debtRes.data[0]) || null
	if (!debtDoc) return { code: 404, msg: '其他费用不存在' }
	if (normalizeString(debtDoc.status) !== 'posted') return { code: 400, msg: '仅支持删除已入账其他费用' }
	if (resolveOpeningDebtEntryType(debtDoc) !== 'other_fee') return { code: 400, msg: '该记录不是其他费用' }

	const debtCustomerId = normalizeId(debtDoc.customer_id)
	const customerId = normalizeId(data.customer_id || data.customerId || debtCustomerId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (customerId !== debtCustomerId) return { code: 400, msg: '其他费用不属于该客户' }

	const linkedRes = await allocations
		.where({
			customer_id: customerId,
			target_type: 'other_fee',
			target_id: otherFeeId
		})
		.limit(1)
		.get()
	const linkedRows = Array.isArray(linkedRes.data) ? linkedRes.data : []
	const debtPaidTotal = fixByScale(
		toNumber(debtDoc.amount_received, 0) + toNumber(debtDoc.receipt_rounding_amount, 0),
		resolveOpeningDebtMoneyScale(debtDoc, 2)
	)
	if (linkedRows.length || debtPaidTotal > 0) {
		return { code: 400, msg: '该其他费用已有收款分配，请先处理相关收款单后再删除' }
	}

	const now = Date.now()
	await openingDebts.doc(otherFeeId).update({
		status: 'void',
		void_reason: normalizeString(data.reason || data.note) || 'manual_remove',
		void_at: now,
		void_by: normalizeId(user && user._id) || null,
		void_by_name: normalizeString(user && user.username),
		request_id: requestId,
		updated_at: now
	})
	const balances = await rebuildCustomerBalances(customerId)
	await recordLog(
		user,
		'customer_other_fee_remove_v1',
		{
			customer_id: customerId,
			other_fee_id: otherFeeId
		},
		requestId
	)

	return {
		code: 0,
		msg: '其他费用已删除',
		data: {
			_id: otherFeeId,
			customer_id: customerId,
			balances
		}
	}
}

async function voidSaleOffsetReceipts({ user, requestId, customerId, saleId }) {
	const normalizedCustomerId = normalizeId(customerId)
	const normalizedSaleId = normalizeId(saleId)
	if (!normalizedCustomerId || !normalizedSaleId) {
		return {
			source_receipt_rows: 0,
			voided_receipt_count: 0,
			rollback_total: 0,
			rollback_rows: 0,
			rollback_skipped: 0
		}
	}

	const rows = await listSaleOffsetCreditReceipts(normalizedCustomerId, normalizedSaleId)
	if (!rows.length) {
		return {
			source_receipt_rows: 0,
			voided_receipt_count: 0,
			rollback_total: 0,
			rollback_rows: 0,
			rollback_skipped: 0
		}
	}

	let rollbackTotal = 0
	let rollbackRows = 0
	let rollbackSkipped = 0
	let voidedCount = 0
	for (const row of rows) {
		const receiptId = normalizeId(row && row._id)
		if (!receiptId) continue
		const rollbackRes = await rollbackReceiptAllocations({
			customerId: normalizedCustomerId,
			receiptId
		})
		rollbackTotal = fix3(rollbackTotal + toNumber(rollbackRes && rollbackRes.rollback_total, 0))
		rollbackRows += toNumber(rollbackRes && rollbackRes.rows, 0)
		rollbackSkipped += toNumber(rollbackRes && rollbackRes.skipped, 0)
		const now = Date.now()
		await receipts.doc(receiptId).update({
			status: 'void',
			allocated_amount: 0,
			rounding_allocated_amount: 0,
			unallocated_amount: 0,
			void_reason: 'sale_removed',
			void_at: now,
			void_by: normalizeId(user && user._id) || null,
			void_by_name: normalizeString(user && user.username),
			request_id: requestId,
			updated_at: now
		})
		voidedCount += 1
	}

	return {
		source_receipt_rows: rows.length,
		voided_receipt_count: voidedCount,
		rollback_total: rollbackTotal,
		rollback_rows: rollbackRows,
		rollback_skipped: rollbackSkipped
	}
}

async function releaseSaleSettlementOnRemoveV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'releaseSaleSettlementOnRemoveV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const customerId = normalizeId(data.customer_id || data.customerId)
	const saleId = normalizeId(data.sale_id || data.saleId || data._id || data.id)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (!saleId) return { code: 400, msg: 'sale_id 必填' }

	const released = await releaseSaleTargetAllocationsToPrepay({
		customerId,
		saleId
	})
	const voided = await voidSaleOffsetReceipts({
		user,
		requestId,
		customerId,
		saleId
	})
	const balances = await rebuildCustomerBalances(customerId)
	await recordLog(
		user,
		'customer_sale_remove_release_v1',
		{
			customer_id: customerId,
			sale_id: saleId,
			released,
			voided
		},
		requestId
	)

	return {
		code: 0,
		msg: '销售结算关联已回收',
		data: {
			customer_id: customerId,
			sale_id: saleId,
			released,
			voided,
			balances
		}
	}
}

function normalizeOffsetCreditPoolFilters(data = {}) {
	return {
		customer_id: normalizeId(data.customer_id || data.customerId),
		only_unallocated: data.only_unallocated == null && data.onlyUnallocated == null
			? true
			: Boolean(data.only_unallocated ?? data.onlyUnallocated),
		page: Math.max(toNumber(data.page, 1), 1),
		page_size: Math.min(Math.max(toNumber(data.pageSize || data.page_size, 20), 1), 200)
	}
}

function buildOffsetCreditPoolWhere(customerId, onlyUnallocated = true) {
	const whereParts = [
		{ customer_id: customerId },
		{ status: 'posted' },
		dbCmd.or([
			{ entry_kind: 'offset_credit' },
			{ source_type: dbCmd.in(['sale_offset_credit', 'sale_offset_credit_repair']) }
		])
	]
	if (onlyUnallocated) whereParts.push({ unallocated_amount: dbCmd.gt(0) })
	return dbCmd.and(whereParts)
}

async function listOffsetCreditPoolV1(user, data) {
	void user
	const filters = normalizeOffsetCreditPoolFilters(data)
	if (!filters.customer_id) return { code: 400, msg: 'customer_id 必填' }
	const customer = await getCustomerById(filters.customer_id)
	if (!customer) return { code: 404, msg: '客户不存在' }
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const where = buildOffsetCreditPoolWhere(filters.customer_id, filters.only_unallocated)

	const countRes = await receipts.where(where).count()
	const total = toNumber(countRes && countRes.total, 0)
	const skip = (filters.page - 1) * filters.page_size
	const res = await receipts
		.where(where)
		.orderBy('biz_date', 'desc')
		.orderBy('created_at', 'desc')
		.skip(skip)
		.limit(filters.page_size)
		.get()
	const list = Array.isArray(res.data) ? res.data : []
	const receiptIds = list
		.map((row) => normalizeId(row && row._id))
		.filter(Boolean)
	const allocationRows = await listAllocationsByReceiptIds(filters.customer_id, receiptIds, 5000)
	const allocationMap = new Map()
	for (const alloc of allocationRows) {
		const receiptId = normalizeId(alloc && alloc.receipt_id)
		if (!receiptId) continue
		const rows = allocationMap.get(receiptId) || []
		rows.push(alloc)
		allocationMap.set(receiptId, rows)
	}

	const sourceSaleIds = Array.from(
		new Set(
			list
				.map((row) => normalizeId(row && row.source_id))
				.filter(Boolean)
		)
	)
	const saleMap = new Map()
	for (const saleIdChunk of chunkStrings(sourceSaleIds, 80)) {
		if (!saleIdChunk.length) continue
		const saleRes = await sales
			.where({ _id: dbCmd.in(saleIdChunk) })
			.field({ _id: true, date: true, offset_enabled: true, customer_id: true })
			.get()
		const saleList = Array.isArray(saleRes.data) ? saleRes.data : []
		saleList.forEach((row) => {
			const saleId = normalizeId(row && row._id)
			if (!saleId) return
			saleMap.set(saleId, row)
		})
	}

	const rows = list.map((row) => {
		const receiptId = normalizeId(row && row._id)
		const sourceSaleId = normalizeId(row && row.source_id)
		const sourceSale = sourceSaleId ? saleMap.get(sourceSaleId) : null
		const targetRows = buildAllocationTargetSummaryRows(
			allocationMap.get(receiptId) || [],
			moneyScale
		)
		const targetDates = Array.from(
			new Set(
				targetRows
					.map((item) => normalizeDate(item && item.target_date))
					.filter(Boolean)
			)
		).sort((a, b) => (a === b ? 0 : a < b ? -1 : 1))
		return {
			_id: receiptId,
			source_version: offsetOperation.sourceVersion(row),
			biz_date: normalizeDate(row && row.biz_date),
			amount: fixMoney(toNumber(row && row.amount, 0)),
			allocated_amount: fixMoney(toNumber(row && row.allocated_amount, 0)),
			rounding_allocated_amount: fixMoney(toNumber(row && row.rounding_allocated_amount, 0)),
			unallocated_amount: fixMoney(toNumber(row && row.unallocated_amount, 0)),
			payment_method: normalizePaymentMethod(row && row.payment_method, 'paid'),
			note: normalizeString(row && row.note),
			entry_kind: normalizeEntryKind(row && row.entry_kind, normalizeString(row && row.source_type).includes('offset') ? 'offset_credit' : 'prepay'),
			source_type: normalizeString(row && row.source_type),
			source_id: sourceSaleId,
			source_sale_date: normalizeDate(sourceSale && sourceSale.date),
			source_sale_offset_enabled: sourceSale ? resolveSaleOffsetEnabled(sourceSale, true) : null,
			allocation_mode: normalizeAllocationMode(row && row.allocation_mode, 'checked'),
			allocation_start_date: normalizeDate(row && row.allocation_start_date),
			allocation_end_date: normalizeDate(row && row.allocation_end_date),
			allocation_targets: normalizeAllocationTargets(row && row.allocation_targets),
			allocation_target_date_start: targetDates[0] || '',
			allocation_target_date_end: targetDates[targetDates.length - 1] || '',
			allocation_target_date_count: targetDates.length,
			allocation_target_summary: targetRows,
			allocation_target_count: targetRows.length,
			created_at: toNumber(row && row.created_at, 0)
		}
	})
	const hasMore = skip + rows.length < total

	return {
		code: 0,
		msg: 'ok',
		data: rows,
		total,
		paging: {
			page: filters.page,
			pageSize: filters.page_size,
			total,
			hasMore
		}
	}
}

async function applyOffsetAllocationsToReceipt({
	user,
	requestId,
	customer,
	receiptDoc,
	plan,
	allocationMode = 'checked',
	allocationStartDate = '',
	allocationEndDate = '',
	allocationTargets = [],
	allocationNote = '',
	allocationSourceType = 'offset_manual_allocate',
	operation = null
}) {
	const receiptId = normalizeId(receiptDoc && receiptDoc._id)
	if (!receiptId) return { ok: false, code: 400, msg: 'receipt_id 无效' }
	// Every balance source shares the receipt write conflict with refunds and source edits.
	const receiptEvidence = await listCustomerReceipts(customer._id)
	const pendingRefunds = receiptEvidence.filter(row => row.status === 'posted' && row.source_type === 'customer_cash_refund' && row.refund_source_status === 'pending')
	if (pendingRefunds.length) throw Object.assign(new Error('该客户有来源待核退款，可用余额需先核对'), { code: 409 })
	const existingRows = await readComplete(db.collection('crm_customer_allocations'), { receipt_id: receiptId }, { command: dbCmd, source: 'offset_allocation_reverse_links' })
	if (existingRows.some(row => row.customer_id !== customer._id)) throw Object.assign(new Error('冲抵来源存在跨客户分配，须先核对'), { code: 409 })
	if (resolvePlanAllocationItems(plan).length > 30) throw Object.assign(new Error('本次目标过多，请分批选择不超过30笔'), { code: 400 })
	const transactionStarted = Date.now()
	const transferTransaction = await db.startTransaction()
	const readDocument = (response) => {
		const value = response && response.data
		if (Array.isArray(value)) return value.length === 1 ? value[0] : null
		return value && typeof value === 'object' && !Array.isArray(value) ? value : null
	}
	const targetDb = transferTransaction || db
	const sales = targetDb.collection('crm_sale_records')
	const receipts = targetDb.collection('crm_customer_receipts')
	const allocations = targetDb.collection('crm_customer_allocations')
	const flowSettlements = targetDb.collection('crm_customer_flow_settlements')
	const openingDebts = targetDb.collection('crm_customer_opening_debts')
	try {
	if (operation) {
		const prior = await offsetOperation.read(transferTransaction, operation.data, operation.fingerprint)
		if (prior.status === 'saved') { await transferTransaction.rollback(); return { ok: true, replay: prior.result } }
	}
	if (transferTransaction) {
		const currentCustomer = readDocument(await transferTransaction.collection('crm_customers').doc(customer._id).get())
		if (!currentCustomer || require('./depositModel').digest(currentCustomer) !== require('./depositModel').digest(customer)) throw Object.assign(new Error('客户账务已变化，请重新查询'),{code:409})
		await transferTransaction.collection('crm_customers').doc(customer._id).update({updated_at:Date.now(),receipt_allocation_revision:requestId})
		const current = readDocument(await receipts.doc(receiptId).get())
		const canonical = (row) => JSON.stringify(Object.keys(row || {}).sort().map((key) => [key, row[key]]))
		if (!current || normalizeString(current.status) !== 'posted' || canonical(current) !== canonical(receiptDoc)) {
			throw Object.assign(new Error('冲抵来源已变化，请刷新后重新分配'), { code: 409 })
		}
	}
	const moneyScale = isDepositTransferReceipt(receiptDoc) ? 3 : resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const normalizedMode = normalizeAllocationMode(allocationMode || plan.allocation_mode, 'checked')
	const normalizedStartDate = normalizedMode === 'period' ? normalizeDate(allocationStartDate || plan.allocation_start_date) : ''
	const normalizedEndDate = normalizedMode === 'period' ? normalizeDate(allocationEndDate || plan.allocation_end_date) : ''
	const normalizedTargets = normalizeAllocationTargets(allocationTargets || plan.allocation_targets || [])
	const resolvedAllocationNote = normalizeString(allocationNote) || (normalizedMode === 'period' ? '冲抵区间分配' : '冲抵手工分配')
	const resolvedAllocationSourceType = normalizeString(allocationSourceType) || 'offset_manual_allocate'
	const currentAllocated = fixMoney(toNumber(receiptDoc && receiptDoc.allocated_amount, 0))
	const currentUnallocated = fixMoney(toNumber(receiptDoc && receiptDoc.unallocated_amount, 0))
	const currentRoundingAmount = fixMoney(toNumber(receiptDoc && receiptDoc.rounding_amount, 0))
	const currentRoundingAllocated = fixMoney(toNumber(receiptDoc && receiptDoc.rounding_allocated_amount, 0))
	const receiptSourceType = normalizeString(receiptDoc && receiptDoc.source_type)
	const receiptEntryKind = normalizeEntryKind(
		receiptDoc && receiptDoc.entry_kind,
		receiptSourceType.includes('offset') ? 'offset_credit' : 'prepay'
	)
	if (receiptDoc.receipt_adjustment_status === 'pending') throw Object.assign(new Error('该来源正在调整，暂不能分配'), { code: 409 })
	const components = fixMoney(currentAllocated + currentUnallocated + toNumber(receiptDoc.offset_cash_refunded_amount, 0) + toNumber(receiptDoc.cash_refunded_amount, 0) + (isOffsetCreditReceiptRow(receiptDoc) ? currentRoundingAllocated : 0))
	if (components !== fixMoney(toNumber(receiptDoc.amount, 0))) throw Object.assign(new Error('来源余额不完整，请核对后再分配'), { code: 409 })
	const values = [receiptDoc.amount, currentAllocated, currentUnallocated, currentRoundingAllocated, receiptDoc.cash_refunded_amount || 0, receiptDoc.offset_cash_refunded_amount || 0]
	if (values.some(value => !Number.isFinite(Number(value)) || Number(value) < 0)) throw Object.assign(new Error('来源金额无效，须先核对'), { code: 409 })
	const liveRows = existingRows.filter(row => !['void', 'voided', 'cancelled'].includes(row.status))
	if (liveRows.some(row => !Number.isFinite(Number(row.allocate_amount)) || Number(row.allocate_amount) <= 0)) throw Object.assign(new Error('来源分配明细含无效金额，须先核对'), { code: 409 })
	const linkedAmount = fixMoney(liveRows.filter(row => row.allocate_kind !== 'rounding').reduce((sum, row) => sum + toNumber(row.allocate_amount, 0), 0))
	const linkedRounding = fixMoney(liveRows.filter(row => row.allocate_kind === 'rounding').reduce((sum, row) => sum + toNumber(row.allocate_amount, 0), 0))
	if (linkedAmount !== currentAllocated || linkedRounding !== currentRoundingAllocated) throw Object.assign(new Error('来源与实际分配记录不一致，须先核对'), { code: 409 })
	if (isOffsetCreditReceiptRow(receiptDoc)) {
		const refunded = fixMoney(receiptEvidence.filter(row => row.status === 'posted').reduce((sum, row) => {
			if (row.source_type === 'customer_cash_refund') return sum + (row.refund_sources || []).filter(link => link.id === receiptId).reduce((n, link) => n + toNumber(link.amount, 0), 0)
			if (row.source_type === 'offset_credit_cash_refund' && (row.offset_source_receipt_id || row.source_id) === receiptId) return sum - toNumber(row.amount, 0)
			return sum
		}, 0))
		if (refunded !== fixMoney(toNumber(receiptDoc.offset_cash_refunded_amount, 0))) throw Object.assign(new Error('来源退款背书不完整，须先核对'), { code: 409 })
	}
	let seq = existingRows.reduce((maxValue, row) => Math.max(maxValue, toNumber(row && row.seq, 0)), 0) + 1
	let allocatedDelta = 0
	let roundingAllocatedDelta = 0

	for (const item of resolvePlanAllocationItems(plan)) {
		const targetType = normalizeReceivableTargetType(item.target_type)
		const targetId = normalizeId(item.target_id || item.sale_id)
		const allocateKind = normalizeAllocateKind(item.allocate_kind, 'receipt')
		if (!targetId) continue

		let targetDate = ''
		let targetTitle = normalizeString(item.target_title)
		let allocateAmount = 0

		if (targetType === 'flow_settlement') {
			const flowRes = await flowSettlements.doc(targetId).get()
			const flowDoc = readDocument(flowRes)
			if (!flowDoc || normalizeId(flowDoc.customer_id) !== customer._id || normalizeString(flowDoc.status) !== 'posted') throw Object.assign(new Error('冲抵目标已变化'), { code: 409 })
			const snapshot = computeFlowSettlementSnapshot(flowDoc)
			if (item.outstanding_before != null && Math.abs(toNumber(item.outstanding_before, 0) - snapshot.outstanding) > 0.00001) throw Object.assign(new Error('目标欠款已变化，请重新预览'), { code: 409 })
			if (snapshot.outstanding <= 0) continue
			allocateAmount = fix3(Math.min(snapshot.outstanding, toNumber(item.allocate_amount, 0)))
			if (allocateAmount <= 0) continue
			if (allocateKind === 'rounding') {
				const nextReceiptRounding = fix3(snapshot.receipt_rounding_amount + allocateAmount)
				const nextPaidTotal = fix3(snapshot.amount_received + nextReceiptRounding)
				const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive, nextPaidTotal, 3)
				await flowSettlements.doc(targetId).update({
					receipt_rounding_amount: nextReceiptRounding,
					payment_status: nextStatus,
					updated_at: Date.now()
				})
			} else {
				const nextAmountReceived = fix3(snapshot.amount_received + allocateAmount)
				const nextPaidTotal = fix3(nextAmountReceived + snapshot.receipt_rounding_amount)
				const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive, nextPaidTotal, 3)
				await flowSettlements.doc(targetId).update({
					amount_received: nextAmountReceived,
					payment_status: nextStatus,
					updated_at: Date.now()
				})
			}
			targetDate = normalizeString(flowDoc.biz_date)
			if (!targetTitle) targetTitle = `流量结算 ${targetDate} / ${targetId.slice(-6)}`
		} else if (targetType === 'opening_debt' || targetType === 'other_fee' || targetType === 'balance_adjustment') {
			const debtRes = await openingDebts.doc(targetId).get()
			const debtDoc = readDocument(debtRes)
			if (!debtDoc || normalizeId(debtDoc.customer_id) !== customer._id || normalizeString(debtDoc.status) !== 'posted') throw Object.assign(new Error('冲抵目标已变化'), { code: 409 })
			const snapshot = computeOpeningDebtSnapshot(debtDoc, moneyScale)
			if (item.outstanding_before != null && Math.abs(toNumber(item.outstanding_before, 0) - snapshot.outstanding) > 0.00001) throw Object.assign(new Error('目标欠款已变化，请重新预览'), { code: 409 })
			if (snapshot.outstanding <= 0) continue
			allocateAmount = fixMoney(Math.min(snapshot.outstanding, toNumber(item.allocate_amount, 0)))
			if (allocateAmount <= 0) continue
			if (allocateKind === 'rounding') {
				const nextReceiptRounding = fixMoney(snapshot.receipt_rounding_amount + allocateAmount)
				const nextPaidTotal = fixMoney(snapshot.amount_received + nextReceiptRounding)
				const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive_effective, nextPaidTotal, moneyScale)
				await openingDebts.doc(targetId).update({
					receipt_rounding_amount: nextReceiptRounding,
					outstanding: fixMoney(Math.max(snapshot.should_receive_effective - nextPaidTotal, 0)),
					payment_status: nextStatus,
					updated_at: Date.now()
				})
			} else {
				const nextAmountReceived = fixMoney(snapshot.amount_received + allocateAmount)
				const nextPaidTotal = fixMoney(nextAmountReceived + snapshot.receipt_rounding_amount)
				const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive_effective, nextPaidTotal, moneyScale)
				await openingDebts.doc(targetId).update({
					amount_received: nextAmountReceived,
					outstanding: fixMoney(Math.max(snapshot.should_receive_effective - nextPaidTotal, 0)),
					payment_status: nextStatus,
					updated_at: Date.now()
				})
			}
			targetDate = normalizeString(debtDoc.biz_date)
			if (!targetTitle) {
				targetTitle = buildOpeningDebtTargetTitle({
					entryType: targetType,
					bizDate: targetDate,
					targetId
				})
			}
		} else {
			const saleRes = await sales.doc(targetId).get()
			const saleDoc = readDocument(saleRes)
			if (!saleDoc || normalizeId(saleDoc.customer_id) !== customer._id) throw Object.assign(new Error('冲抵目标已变化'), { code: 409 })
			const snapshot = computeSaleSnapshot(saleDoc)
			if (item.outstanding_before != null && Math.abs(toNumber(item.outstanding_before, 0) - snapshot.outstanding) > 0.00001) throw Object.assign(new Error('目标欠款已变化，请重新预览'), { code: 409 })
			if (snapshot.outstanding <= 0) continue
			allocateAmount = fix2(Math.min(snapshot.outstanding, toNumber(item.allocate_amount, 0)))
			if (allocateAmount <= 0) continue
			if (allocateKind === 'rounding') {
				const nextReceiptRounding = fix2(snapshot.receipt_rounding_amount + allocateAmount)
				const nextPaidTotal = fix2(snapshot.amount_received + nextReceiptRounding)
				const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive_effective, nextPaidTotal)
				await sales.doc(targetId).update({
					receipt_rounding_amount: nextReceiptRounding,
					payment_status: nextStatus,
					updated_at: Date.now()
				})
			} else {
				const nextAmountReceived = fix2(snapshot.amount_received + allocateAmount)
				const nextPaidTotal = fix2(nextAmountReceived + snapshot.receipt_rounding_amount)
				const nextStatus = resolvePaymentStatusByAmount(snapshot.should_receive_effective, nextPaidTotal)
				await sales.doc(targetId).update({
					amount_received: nextAmountReceived,
					payment_status: nextStatus,
					updated_at: Date.now()
				})
			}
			targetDate = normalizeString(saleDoc.date)
			if (!targetTitle) targetTitle = `销售单 ${targetDate} / ${targetId.slice(-6)}`
		}

		await allocations.add({
			receipt_id: receiptId,
			customer_id: customer._id,
			customer_name: customer.name,
			sale_id: targetId,
			sale_date: targetDate,
			flow_settlement_id: targetType === 'flow_settlement' ? targetId : null,
			target_type: targetType,
			target_id: targetId,
			target_title: targetTitle,
			biz_date: normalizeBizDate(receiptDoc && receiptDoc.biz_date, Date.now()),
			allocate_kind: allocateKind,
			allocate_amount: allocateAmount,
			seq,
			note: resolvedAllocationNote,
			receipt_source_type: receiptSourceType,
			receipt_entry_kind: receiptEntryKind,
			receipt_biz_date: normalizeString(receiptDoc && receiptDoc.biz_date),
			allocation_mode: normalizedMode,
			allocation_start_date: normalizedStartDate,
			allocation_end_date: normalizedEndDate,
			allocation_targets: normalizedTargets,
			source_type: resolvedAllocationSourceType,
			source_id: receiptId,
			request_id: requestId,
			created_at: Date.now(),
			created_by: normalizeId(user && user._id) || null,
			created_by_name: normalizeString(user && user.username)
		})
		seq += 1
		if (allocateKind === 'rounding') {
			roundingAllocatedDelta = fixMoney(roundingAllocatedDelta + allocateAmount)
		} else {
			allocatedDelta = fixMoney(allocatedDelta + allocateAmount)
		}
	}

	if (transferTransaction && allocatedDelta - currentUnallocated > moneyEpsilon(3)) throw Object.assign(new Error('分配超过来源可用金额，请重新预览'), { code: 409 })
	const nextAllocated = fixMoney(currentAllocated + allocatedDelta)
	const nextUnallocated = fixMoney(Math.max(currentUnallocated - allocatedDelta, 0))
	const nextRoundingAmount = fixMoney(currentRoundingAmount + roundingAllocatedDelta)
	const nextRoundingAllocated = fixMoney(currentRoundingAllocated + roundingAllocatedDelta)
	await receipts.doc(receiptId).update({
		...(isCashierReceiptSourceType(receiptDoc.source_type) ? {intake_ever_used:true} : {}),
		allocated_amount: nextAllocated,
		rounding_amount: nextRoundingAmount,
		rounding_allocated_amount: nextRoundingAllocated,
		unallocated_amount: nextUnallocated,
		allocation_mode: normalizedMode,
		allocation_start_date: normalizedStartDate,
		allocation_end_date: normalizedEndDate,
		allocation_targets: normalizedTargets,
		updated_at: Date.now(),
		updated_by: normalizeId(user && user._id) || null,
		updated_by_name: normalizeString(user && user.username)
	})

	const outcome = {
		ok: true,
		receipt_id: receiptId,
		allocated_delta: allocatedDelta,
		rounding_allocated_delta: roundingAllocatedDelta,
		allocated_amount: nextAllocated,
		rounding_amount: nextRoundingAmount,
		rounding_allocated_amount: nextRoundingAllocated,
		unallocated_amount: nextUnallocated
	}
	if (operation) {
		const result = { operation_id: operation.operationId, receipt_id: receiptId, customer_id: customer._id, allocation_mode: normalizedMode, allocation_start_date: normalizedStartDate, allocation_end_date: normalizedEndDate, allocated_total: allocatedDelta, remaining_unallocated: nextUnallocated, allocations: plan.allocations || [], balance_refresh_pending: true }
		await transferTransaction.collection('crm_operation_logs').add({ _id: operation.key, action: 'offset_allocation_committed_v1', request_id: requestId, user_id: user._id, created_at: Date.now(), detail: { customer_id: customer._id, operation_id: operation.operationId, fingerprint: operation.fingerprint, result } })
		outcome.operationResult = result
	}
	if (Date.now() - transactionStarted > 8000) throw Object.assign(new Error('本次分配事务超时，已回滚；请减少目标后重试原操作'), { code: 503 })
	await transferTransaction.commit()
	return outcome
	} catch (error) {
		if (transferTransaction) await transferTransaction.rollback().catch(() => {})
		throw error
	}
}

async function allocateOffsetCreditV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'allocateOffsetCreditV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const op = { ...offsetOperation.identity(data), data, fingerprint: offsetOperation.fingerprint(data) }
	const prior = await offsetOperation.read(db, data, op.fingerprint)
	if (prior.status === 'saved') return { code: 0, msg: '冲抵已提交', data: { ...await refreshOffsetAllocationResult(data, prior.result), idempotent: true } }
	const customerId = normalizeId(data.customer_id || data.customerId)
	const receiptId = normalizeId(data.receipt_id || data.receiptId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (!receiptId) return { code: 400, msg: 'receipt_id 必填' }

	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)

	const receiptRes = await receipts.doc(receiptId).get()
	const receiptDoc = (receiptRes.data && receiptRes.data[0]) || null
	if (!receiptDoc) return { code: 404, msg: '冲抵来源不存在' }
	if (normalizeId(receiptDoc.customer_id) !== customerId) return { code: 400, msg: '冲抵来源不属于该客户' }
	if (normalizeString(receiptDoc.status) !== 'posted') return { code: 400, msg: '仅支持已入账冲抵来源' }
	if (!isOffsetCreditReceiptRow(receiptDoc)) return { code: 400, msg: '该单据不是冲抵款来源' }

	if (!normalizeString(data.expected_source_version) || data.expected_source_version !== offsetOperation.sourceVersion(receiptDoc)) return { code: 409, msg: '冲抵来源版本已变化，请刷新后重新预览' }
	const available = fixMoney(toNumber(receiptDoc.unallocated_amount, 0))
	if (!(available > 0)) return { code: 400, msg: '该冲抵来源无可用余额' }
	let amount = data.amount == null || data.amount === '' ? available : fixMoney(toNumber(data.amount, 0))
	if (!(amount > 0)) return { code: 400, msg: '本次冲抵金额必须大于0' }
	if (amount > available) return { code: 409, msg: '本次冲抵金额超过来源可用余额，请刷新' }

	const inputTargets = normalizeAllocationTargets(data.allocation_targets || data.allocationTargets || [])
	const inputStartDate = normalizeDate(data.allocation_start_date || data.allocationStartDate)
	const inputEndDate = normalizeDate(data.allocation_end_date || data.allocationEndDate)
	const inputMode = normalizeString(data.allocation_mode || data.allocationMode).toLowerCase()
	const inferredMode =
		inputMode === 'period' || inputMode === 'checked'
			? inputMode
			: inputTargets.length > 0 && !inputStartDate && !inputEndDate
				? 'checked'
				: 'period'
	const allocation = resolveAllocationConfig(
		{
			allocation_mode: inferredMode,
			allocation_start_date: inputStartDate,
			allocation_end_date: inputEndDate,
			allocation_targets: inputTargets
		},
		normalizeDate(receiptDoc.biz_date)
	)
	if (!allocation.ok) return { code: allocation.code || 400, msg: allocation.msg || '冲抵分配失败' }

	const plan = await buildAllocationPlan(customerId, amount, {
		allocationMode: allocation.allocation_mode,
		allocationStartDate: allocation.allocation_start_date,
		allocationEndDate: allocation.allocation_end_date,
		allocationTargets: allocation.allocation_targets
	})
	if (!plan.ok) return { code: plan.code || 400, msg: plan.msg || '冲抵分配失败' }
	if (!(toNumber(plan.allocated_total, 0) > 0)) {
		return {
			code: 400,
			msg: allocation.allocation_mode === 'period' ? '当前时间段内无可冲抵欠款' : '当前勾选目标无可冲抵欠款'
		}
	}

	const applyRes = await applyOffsetAllocationsToReceipt({
		user,
		requestId,
		customer,
		receiptDoc,
		plan,
		allocationMode: allocation.allocation_mode,
		allocationStartDate: allocation.allocation_start_date,
		allocationEndDate: allocation.allocation_end_date,
		allocationTargets: allocation.allocation_targets,
		operation: op
	})
	if (!applyRes.ok) return { code: applyRes.code || 400, msg: applyRes.msg || '冲抵分配失败' }

	const result = await refreshOffsetAllocationResult(data, applyRes.replay || applyRes.operationResult)
	return { code: 0, msg: result.balance_refresh_pending ? '冲抵已提交，余额显示待刷新' : '冲抵分配成功', data: result }
}


async function refreshOffsetAllocationResult(data, storedResult) {
	const result = { ...storedResult }
	if (!result.balance_refresh_pending) return result
	try {
		result.balances = await rebuildCustomerBalances(result.customer_id)
		const { key } = offsetOperation.identity(data)
		const response = await logs.where({ _id: key }).limit(1).get()
		const row = Array.isArray(response.data) ? response.data[0] : response.data
		if (!row?.detail?.result) throw new Error('已提交操作记录待核')
		await logs.doc(key).update({ detail: { ...row.detail, result: { ...row.detail.result, balance_refresh_pending: false } } })
		result.balance_refresh_pending = false
	} catch (_) { result.balance_refresh_pending = true }
	return result
}

function offsetRefundExpected(data) {
	const value = data.expected_source || data.expectedSource || {}
	return {
		updated_at: value.updated_at ?? value.updatedAt,
		amount: value.amount,
		allocated_amount: value.allocated_amount ?? value.allocatedAmount,
		rounding_allocated_amount: value.rounding_allocated_amount ?? value.roundingAllocatedAmount,
		unallocated_amount: value.unallocated_amount ?? value.unallocatedAmount,
		offset_cash_refunded_amount: value.offset_cash_refunded_amount ?? value.offsetCashRefundedAmount
	}
}

async function buildOffsetRefundPreview(data, sourceCollection = receipts) {
	const customerId = normalizeId(data.customer_id || data.customerId)
	const receiptId = normalizeId(data.receipt_id || data.receiptId)
	const operationId = normalizeId(data.operation_id || data.operationId)
	if (!customerId) return { ok: false, code: 400, reason: 'customer_id_required' }
	if (!receiptId) return { ok: false, code: 400, reason: 'receipt_id_required' }
	const customer = await getCustomerById(customerId)
	if (!customer) return { ok: false, code: 404, reason: 'customer_missing' }
	const sourceRes = await sourceCollection.doc(receiptId).get()
	const source = (Array.isArray(sourceRes.data) ? sourceRes.data[0] : sourceRes.data) || null
	return offsetCreditRefund.buildOffsetCreditRefundPlan({
		source, customerId, operationId,
		refundAmount: data.refund_amount ?? data.refundAmount,
		refundDate: data.refund_date || data.refundDate,
		expected: offsetRefundExpected(data),
		moneyScale: resolveCustomerMoneyScale(customer)
	})
}

async function previewOffsetCreditCashRefundV1(user, data, requestId) {
	void user; void requestId
	const plan = await buildOffsetRefundPreview(data)
	return plan.ok
		? { code: 0, msg: '冲抵余额退款预览完成', data: { execute: false, plan } }
		: { code: plan.code || 400, msg: plan.reason || '冲抵余额退款预览失败', data: { execute: false, plan } }
}

async function convertOffsetCreditToCashRefundV1(user, data, requestId) {
	if (!isSuperAdmin(user)) return { code: 403, msg: '仅超级管理员可执行冲抵余额退款' }
	const operationId = normalizeId(data.operation_id || data.operationId)
	if (!operationId) return { code: 400, msg: 'operation_id 必填，重试时必须保持不变' }
	if (normalizeString(data.confirm_text || data.confirmText) !== offsetCreditRefund.CONFIRM_TEXT) {
		return { code: 400, msg: `请使用确认文本 ${offsetCreditRefund.CONFIRM_TEXT}` }
	}
	if (!db.startTransaction) return { code: 503, msg: '当前数据库环境不支持事务，未执行退款' }
	const customerId = normalizeId(data.customer_id || data.customerId)
	const receiptId = normalizeId(data.receipt_id || data.receiptId)
	const refundAmount = toNumber(data.refund_amount ?? data.refundAmount, 0)
	const refundDate = normalizeDate(data.refund_date || data.refundDate)
	const paymentMethodInput = normalizeString(data.payment_method || data.paymentMethod).toLowerCase()
	if (!['cash', '现金', 'bank', '银行', '转账', '银行转账', 'wechat', '微信', 'alipay', '支付宝', 'check', 'cheque', '支票', 'unknown'].includes(paymentMethodInput)) {
		return { code: 400, msg: '退款方式必须是真实现金、银行、微信、支付宝、支票或待核' }
	}
	const transaction = await db.startTransaction()
	let committed = false
	try {
		const txReceipts = transaction.collection('crm_customer_receipts')
		const txLogs = transaction.collection('crm_operation_logs')
		const priorRes = await txReceipts.where({
			customer_id: customerId,
			source_type: offsetCreditRefund.SOURCE_TYPE,
			offset_refund_operation_id: operationId
		}).limit(2).get()
		const prior = Array.isArray(priorRes.data) ? priorRes.data : []
		if (prior.length > 1) throw Object.assign(new Error('幂等键对应多笔退款，已停止'), { code: 409 })
		if (prior.length === 1) {
			if (normalizeId(prior[0].offset_source_receipt_id) !== receiptId) throw Object.assign(new Error('operation_id 已被其他冲抵来源使用'), { code: 409 })
			if (fix3(Math.abs(toNumber(prior[0].amount, 0))) !== fix3(refundAmount) || normalizeDate(prior[0].biz_date) !== refundDate) {
				throw Object.assign(new Error('operation_id 对应的退款金额或日期不同'), { code: 409 })
			}
			await transaction.rollback()
			committed = true
			let balances = null, balanceRefreshPending = false
			try { balances = await rebuildCustomerBalances(customerId) } catch (_) { balanceRefreshPending = true }
			return { code: 0, msg: '该退款已执行', data: { execute: true, idempotent: true, refund_receipt: prior[0], balances, balance_refresh_pending: balanceRefreshPending } }
		}
		const customerResponse = await transaction.collection('crm_customers').doc(customerId).get()
		const currentCustomer = Array.isArray(customerResponse.data) ? customerResponse.data[0] : customerResponse.data
		if (!currentCustomer) throw Object.assign(new Error('客户不存在'), { code: 404 })
		await transaction.collection('crm_customers').doc(customerId).update({ receipt_allocation_revision: operationId, updated_at: Date.now() })
		const plan = await buildOffsetRefundPreview(data, txReceipts)
		if (!plan.ok) throw Object.assign(new Error(plan.reason || '原值检查失败'), { code: plan.code || 409, plan })
		const now = Date.now()
		const refundDocument = {
			customer_id: customerId,
			customer_name: normalizeString((await getCustomerById(customerId))?.name),
			amount: plan.refund_receipt.amount,
			allocated_amount: 0,
			rounding_amount: 0,
			rounding_allocated_amount: 0,
			unallocated_amount: 0,
			biz_date: plan.refund_date,
			payment_method: normalizePaymentMethod(data.payment_method || data.paymentMethod, 'paid'),
			note: normalizeString(data.note) || `冲抵来源${receiptId}未分配余额转真实退款`,
			status: 'posted',
			entry_kind: plan.refund_receipt.entry_kind,
			source_type: plan.refund_receipt.source_type,
			source_id: receiptId,
			offset_source_receipt_id: receiptId,
			offset_refund_operation_id: operationId,
			operation_version: plan.operation_version,
			request_id: operationId,
			created_at: now,
			updated_at: now,
			created_by: normalizeId(user && user._id) || null,
			created_by_name: normalizeString(user && user.username)
		}
		const addRes = await txReceipts.add(refundDocument)
		await txReceipts.doc(receiptId).update({
			unallocated_amount: plan.after.unallocated_amount,
			offset_cash_refunded_amount: plan.after.offset_cash_refunded_amount,
			updated_at: now,
			updated_by: normalizeId(user && user._id) || null,
			updated_by_name: normalizeString(user && user.username)
		})
		await txLogs.add({
			user_id: normalizeId(user && user._id), username: normalizeString(user && user.username), role: normalizeString(user && user.role),
			action: 'offset_credit_cash_refund_execute_v1', request_id: operationId, created_at: now,
			detail: { operation_version: plan.operation_version, customer_id: customerId, source_receipt_id: receiptId,
				refund_receipt_id: normalizeId(addRes && addRes.id), refund_date: plan.refund_date, refund_amount: plan.refund_amount,
				before: plan.before, after: plan.after }
		})
		await transaction.commit()
		committed = true
		let balances = null, balanceRefreshPending = false
		try { balances = await rebuildCustomerBalances(customerId) } catch (_) { balanceRefreshPending = true }
		return { code: 0, msg: '冲抵余额已转为正式现金退款', data: { execute: true, idempotent: false,
			operation_id: operationId, refund_receipt_id: normalizeId(addRes && addRes.id), plan, balances, balance_refresh_pending: balanceRefreshPending } }
	} catch (error) {
		try { if (!committed) await transaction.rollback() } catch (_) {}
		return { code: error.code || 500, msg: error.message || '冲抵余额退款失败，事务已回滚', data: error.plan ? { plan: error.plan } : undefined }
	}
}

function offsetReleaseService() {
	return offsetRelease.createService({ db, command: dbCmd, readComplete, saleSnapshot: computeSaleSnapshot, flowSnapshot: computeFlowSettlementSnapshot, debtSnapshot: computeOpeningDebtSnapshot, moneyScale: resolveCustomerMoneyScale, refreshBalances: rebuildCustomerBalances })
}

async function removeOffsetCreditAllocationV1(user, data, requestId) {
	void requestId
	try { return { code: 0, msg: '冲抵分配已解除，额度已退回来源', data: await offsetReleaseService().run(data, user) } }
	catch (error) { return { code: error.code || 500, msg: error.message, data: error.details || {} } }
}

async function allocatePrepayReceiptV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'allocatePrepayReceiptV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const customerId = normalizeId(data.customer_id || data.customerId)
	const receiptId = normalizeId(data.receipt_id || data.receiptId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (!receiptId) return { code: 400, msg: 'receipt_id 必填' }

	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }

	const receiptRes = await receipts.doc(receiptId).get()
	const receiptDoc = (receiptRes.data && receiptRes.data[0]) || null
	if (!receiptDoc) return { code: 404, msg: '收款单不存在' }
	if (normalizeId(receiptDoc.customer_id) !== customerId) return { code: 400, msg: '收款单不属于该客户' }
	if (normalizeString(receiptDoc.status) !== 'posted') return { code: 400, msg: '仅支持已入账收款单' }
	if (isOffsetCreditReceiptRow(receiptDoc)) return { code: 400, msg: '该单据是冲抵款来源，请在冲抵分配中处理' }
	const moneyScale = isDepositTransferReceipt(receiptDoc) ? 3 : resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)

	const available = fixMoney(toNumber(receiptDoc.unallocated_amount, 0))
	if (!(available > 0)) return { code: 400, msg: '该收款单无待分配余额' }
	const amountInputProvided = data.amount != null && data.amount !== ''
	const amount = amountInputProvided ? fixMoney(toNumber(data.amount, 0)) : available
	if (!(amount > 0)) return { code: 400, msg: '本次分配金额必须大于0' }
	if (amount - available > moneyEpsilon(moneyScale)) return { code: 400, msg: '本次分配金额不能超过待分配余额' }
	const roundingAmountRaw =
		data.rounding_amount == null && data.roundingAmount == null
			? 0
			: data.rounding_amount ?? data.roundingAmount
	const roundingAmount = fixMoney(toNumber(roundingAmountRaw, 0))
	if (roundingAmount < 0) return { code: 400, msg: '抹零金额不能小于0' }
	if (isDepositTransferReceipt(receiptDoc) && roundingAmount > 0) return { code: 400, msg: '押金转气款只分配原转款金额；抹零请使用独立的气款抹零流程' }
	const isManualPrepaySource = isManualPrepayReceiptRow(receiptDoc)
	const allocationNote = isManualPrepaySource ? '预付款继续分配' : '待分配收款继续分配'
	const allocationSourceType = isManualPrepaySource ? 'prepay_manual_allocate' : 'receipt_unallocated_allocate'

	const inputTargets = normalizeAllocationTargets(data.allocation_targets || data.allocationTargets || [])
	const inputStartDate = normalizeDate(data.allocation_start_date || data.allocationStartDate)
	const inputEndDate = normalizeDate(data.allocation_end_date || data.allocationEndDate)
	const inputMode = normalizeString(data.allocation_mode || data.allocationMode).toLowerCase()
	const inferredMode =
		inputMode === 'period' || inputMode === 'checked'
			? inputMode
			: inputTargets.length > 0 && !inputStartDate && !inputEndDate
				? 'checked'
				: 'period'
	const allocation = resolveAllocationConfig(
		{
			allocation_mode: inferredMode,
			allocation_start_date: inputStartDate,
			allocation_end_date: inputEndDate,
			allocation_targets: inputTargets
		},
		normalizeDate(receiptDoc.biz_date)
	)
	if (!allocation.ok) return { code: allocation.code || 400, msg: allocation.msg || '分配失败' }

	const plan = await buildReceiptAllocationPlan(customerId, amount, roundingAmount, {
		allocationMode: allocation.allocation_mode,
		allocationStartDate: allocation.allocation_start_date,
		allocationEndDate: allocation.allocation_end_date,
		allocationTargets: allocation.allocation_targets
	})
	if (!plan.ok) return { code: plan.code || 400, msg: plan.msg || '分配失败' }
	if (!(toNumber(plan.allocated_total, 0) > 0)) {
		return {
			code: 400,
			msg: allocation.allocation_mode === 'period' ? '当前时间段内无可分配欠款' : '当前勾选目标无可分配欠款'
		}
	}

	const applyRes = await applyOffsetAllocationsToReceipt({
		user,
		requestId,
		customer,
		receiptDoc,
		plan,
		allocationMode: allocation.allocation_mode,
		allocationStartDate: allocation.allocation_start_date,
		allocationEndDate: allocation.allocation_end_date,
		allocationTargets: allocation.allocation_targets,
		allocationNote,
		allocationSourceType
	})
	if (!applyRes.ok) return { code: applyRes.code || 400, msg: applyRes.msg || '分配失败' }

	const balances = await rebuildCustomerBalances(customerId)
	await recordLog(
		user,
		'customer_receipt_unallocated_allocate_v1',
		{
			customer_id: customerId,
			receipt_id: receiptId,
			allocation_mode: allocation.allocation_mode,
			allocation_start_date: allocation.allocation_start_date,
			allocation_end_date: allocation.allocation_end_date,
			target_count: allocation.allocation_targets.length,
			allocated_delta: applyRes.allocated_delta,
			rounding_allocated_delta: applyRes.rounding_allocated_delta,
			allocated_rows: resolvePlanAllocationItems(plan).length,
			remaining_unallocated: applyRes.unallocated_amount
		},
		requestId
	)

	return {
		code: 0,
		msg: '分配成功',
		data: {
			receipt_id: receiptId,
			customer_id: customerId,
			allocation_mode: allocation.allocation_mode,
			allocation_start_date: allocation.allocation_start_date,
			allocation_end_date: allocation.allocation_end_date,
			allocated_total: applyRes.allocated_delta,
			rounding_allocated_total: applyRes.rounding_allocated_delta,
			remaining_unallocated: applyRes.unallocated_amount,
			allocations: Array.isArray(plan.allocations) ? plan.allocations : [],
			balances
		}
	}
}

async function exportCustomerStatementV1(user, data) {
	void user
	const customerId = normalizeId(data.customer_id || data.customerId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)

	const dateFrom = normalizeDate(data.date_from || data.dateFrom)
	const dateTo = normalizeDate(data.date_to || data.dateTo)
	if (!dateFrom || !dateTo) return { code: 400, msg: 'date_from/date_to 必填' }
	if (dateFrom > dateTo) return { code: 400, msg: '开始日期不能晚于结束日期' }

	// The daily statement is a grouping of the ledger, including its historical
	// fallbacks. Never derive a second balance from cash-only display columns.
	const openingBalance = await calculateCustomerAccountingOpeningBalance(customerId, dateFrom, moneyScale)
	const movements = await listCustomerAccountingMovements(customer, { dateFrom, dateTo, moneyScale })
	const ledger = buildAccountingDisplayRows(movements, openingBalance, moneyScale)
	const openingReceipts = await listCustomerReceipts(customerId, { dateBefore: dateFrom })
	const openingRounding = sumMoneyByScale(openingReceipts.map(row => row.rounding_allocated_amount || 0), moneyScale)
	const rangeSales = await listCustomerSales(customerId, { dateFrom, dateTo })
	const rangeReceipts = await listCustomerReceipts(customerId, { dateFrom, dateTo })
	const dateSeries = buildDateSeries(dateFrom, dateTo)
	const amountFields = ['amount', 'receipt', 'cash_received', 'refund', 'settlement_fee', 'opening_prepay', 'deposit_transfer',
		'rounding', 'rounding_reversal', 'rounding_net', 'settlement_writeoff_income', 'legacy_received', 'legacy_refund', 'opening_debt', 'offset_credit', 'balance_adjustment']
	const totals = Object.fromEntries(amountFields.map(field => [field, 0]))
	totals.weight_kg = 0
	const dayMap = new Map(dateSeries.map(date => [date, {
		...Object.fromEntries(amountFields.map(field => [field, 0])),
		weight_kg: 0, weight_amount: 0, notes: new Set()
	}]))
	const addAmount = (day, field, amount) => {
		day[field] = sumMoneyByScale([day[field], amount], moneyScale)
	}
	ledger.rows.forEach(event => {
		const day = dayMap.get(event.biz_date)
		if (!day) return
		const type = event.source_type
		if (['sale', 'flow_settlement', 'opening_debt', 'other_fee'].includes(type)) {
			addAmount(day, 'amount', event.debit)
			if (type === 'opening_debt') {
				addAmount(day, 'opening_debt', event.debit)
				day.notes.add(`期初欠款转入 ${event.debit} 元已含在金额列，不属于本期营收`)
			}
			if (type === 'flow_settlement') day.notes.add('含流量结算')
		} else if (type === 'balance_adjustment') {
			addAmount(day, 'balance_adjustment', event.debit - event.credit)
			day.notes.add('非现金余额调整；不计营收或实际收款')
		} else if (type === 'rounding_reversal' || type === 'prepay_writeoff') {
			addAmount(day, type === 'rounding_reversal' ? 'rounding_reversal' : 'settlement_writeoff_income', event.debit - event.credit)
			day.notes.add(`${event.summary}；来源 ${event.adjustment_source?.source_key || '-'}；${event.adjustment_note || ''}；不计气款营收或再次到账`)
		} else if (type === 'receipt') {
			addAmount(day, 'cash_received', event.credit)
			addAmount(day, 'receipt', event.credit)
		} else if (type === 'refund') {
			addAmount(day, 'refund', event.debit)
			addAmount(day, 'receipt', -event.debit) // Legacy callers retain signed net receipts.
			day.notes.add(`已登记退款 ${event.debit} 元`)
		} else if (type === 'settlement_fee') {
			addAmount(day, 'settlement_fee', event.credit)
			day.notes.add(`收款手续费 ${event.credit} 元；不计到账或抹零，已用于结清应收`)
		} else if (type === 'deposit_transfer') {
			addAmount(day, 'deposit_transfer', event.credit)
			day.notes.add('押金转气款；不属于新收款')
		} else if (type === 'opening_prepay') {
			addAmount(day, 'opening_prepay', event.credit)
			day.notes.add('期初预付款转入；不属于本期收款')
		} else if (type.endsWith('_received_fallback')) {
			addAmount(day, 'legacy_received', event.credit)
			day.notes.add(`${event.summary} ${event.credit || event.debit} 元；按源单日期列示`)
		} else if (type.endsWith('_refund_fallback')) {
			addAmount(day, 'legacy_refund', event.debit)
			day.notes.add(`${event.summary} ${event.credit || event.debit} 元；按源单日期列示`)
		} else if (type === 'receipt_rounding' || type.endsWith('_rounding_fallback')) {
			addAmount(day, 'rounding', event.credit)
		}
		day.balance = event.balance
	})
	rangeSales.forEach(row => {
		const day = dayMap.get(normalizeDate(row && row.date))
		if (!day || normalizeString(row && row.price_unit) !== 'kg') return
		const weight = computeSaleActualWeight(row)
		if (weight > 0) {
			day.weight_kg = fix2(day.weight_kg + weight)
			day.weight_amount = fix2(day.weight_amount + computeSaleSnapshot(row).should_receive)
		}
	})
	rangeReceipts.filter(isOffsetCreditReceiptRow).forEach(row => {
		const day = dayMap.get(normalizeDate(row && row.biz_date))
		if (!day) return
		addAmount(day, 'offset_credit', toNumber(row.amount, 0))
		day.notes.add(`非现金冲抵来源 ${fixMoney(row.amount)} 元；不计现金，不再单独扣减结余`)
	})
	let runningBalance = openingBalance
	const saleRows = rangeSales.map((row) => {
		const snapshot = computeSaleSnapshot(row)
		const shouldReceive = fixMoney(snapshot.should_receive)
		const effectiveShouldReceive = fixMoney(snapshot.should_receive_effective)
		const amountReceived = fixMoney(snapshot.amount_received)
		const roundingAmount = fixMoney(toNumber(row && row.rounding_amount, 0))
		const outstanding = fixMoney(snapshot.outstanding)
		return {
			biz_date: normalizeDate(row && row.date),
			sale_id: normalizeId(row && row._id),
			customer_id: normalizeId(row && row.customer_id),
			customer_name: normalizeString(row && row.customer_name),
			delivery_customer_id: resolveSaleDeliveryCustomerId(row),
			delivery_customer_name: resolveSaleDeliveryCustomerName(row),
			should_receive: shouldReceive,
			should_receive_effective: effectiveShouldReceive,
			amount_received: amountReceived,
			rounding_amount: roundingAmount,
			outstanding,
			payment_status: snapshot.payment_status,
			note: normalizeString(row && row.remark)
		}
	})
	const rows = dateSeries.map(date => {
		const day = dayMap.get(date)
		// Carry forward only on days without ledger events, including empty periods.
		if (day.balance !== undefined) runningBalance = day.balance
		day.rounding_net = sumMoneyByScale([day.rounding, -day.rounding_reversal], moneyScale)
		amountFields.forEach(field => { totals[field] = sumMoneyByScale([totals[field], day[field]], moneyScale) })
		totals.weight_kg = fix2(totals.weight_kg + day.weight_kg)
		return {
			biz_date: date,
			weight_kg: day.weight_kg > 0 ? day.weight_kg : null,
			unit_price: day.weight_kg > 0 ? fix2(day.weight_amount / day.weight_kg) : null,
			...Object.fromEntries(amountFields.map(field => [field, day[field]])),
			balance: runningBalance,
			note: Array.from(day.notes).join('；')
		}
	})

	return {
		code: 0,
		msg: 'ok',
		data: {
			company_name: STATEMENT_COMPANY_NAME,
			customer: {
				_id: customer._id,
				name: normalizeString(customer.name),
				contact: normalizeString(customer.contact),
				phone: normalizeString(customer.phone),
				default_price_unit: normalizeString(customer.default_price_unit) || 'kg'
			},
			period: {
				date_from: dateFrom,
				date_to: dateTo
			},
			statement_balance_version: 'customer-statement-ledger/2026-09-10.1',
			money_scale: moneyScale,
			opening_balance: openingBalance,
			opening_rounding: openingRounding,
			rows,
			sale_rows: saleRows,
			totals,
			closing_balance: rows.length ? fixMoney(rows[rows.length - 1].balance) : openingBalance
		}
	}
}

function resolveAccountingSubject(customer) {
	const customerName = normalizeString(customer && customer.name) || '客户'
	return {
		code: '1122',
		name: `应收账款_${customerName}`,
		title: `1122 应收账款_${customerName}`
	}
}

function resolveAccountingDirection(balance, moneyScale = 2) {
	const fixed = fixByScale(balance, moneyScale)
	if (fixed > 0) return '借'
	if (fixed < 0) return '贷'
	return '平'
}

function buildAccountingBalance(balance, moneyScale = 2) {
	const fixed = fixByScale(balance, moneyScale)
	return {
		balance: fixed,
		direction: resolveAccountingDirection(fixed, moneyScale),
		balance_abs: fixByScale(Math.abs(fixed), moneyScale)
	}
}

function shortAccountingDateText(dateText) {
	const date = normalizeDate(dateText)
	if (!date) return ''
	const parts = date.split('-')
	return `${Number(parts[1])}.${Number(parts[2])}`
}

function splitAccountingDebitCredit(amount, moneyScale = 2) {
	const fixed = fixByScale(amount, moneyScale)
	if (fixed > 0) return { debit: fixed, credit: 0 }
	if (fixed < 0) return { debit: 0, credit: fixByScale(Math.abs(fixed), moneyScale) }
	return { debit: 0, credit: 0 }
}

function pushAccountingMovement(rows, item = {}, moneyScale = 2) {
	const bizDate = normalizeDate(item.biz_date || item.bizDate)
	const amount = fixByScale(item.amount, moneyScale)
	if (!bizDate || amount === 0) return
	const split = item.normal_balance === 'debit'
		? { debit: amount, credit: 0 }
		: item.normal_balance === 'credit'
		? { debit: 0, credit: fixByScale(Math.abs(amount), moneyScale) }
		: item.normal_balance === 'contra_credit'
		? { debit: 0, credit: fixByScale(-Math.abs(amount), moneyScale) }
		: splitAccountingDebitCredit(amount, moneyScale)
	if (split.debit === 0 && split.credit === 0) return
	rows.push({
		biz_date: bizDate,
		created_at: toNumber(item.created_at, 0),
		row_order: toNumber(item.row_order, 50),
		voucher_no: '',
		summary: normalizeString(item.summary),
		debit: split.debit,
		credit: split.credit,
		source_type: normalizeString(item.source_type),
		source_id: normalizeId(item.source_id),
		...(item.adjustment_source ? { adjustment_source: item.adjustment_source, adjustment_note: item.adjustment_note, adjustment_evidence: item.adjustment_evidence } : {})
	})
}

function sortAccountingMovements(rows = []) {
	return [...rows].sort((a, b) => {
		if (a.biz_date !== b.biz_date) return a.biz_date < b.biz_date ? -1 : 1
		if (a.row_order !== b.row_order) return a.row_order - b.row_order
		if (a.created_at !== b.created_at) return a.created_at - b.created_at
		return normalizeString(a.source_id) < normalizeString(b.source_id) ? -1 : 1
	})
}

// Add already quantized ledger amounts as integers, before converting back to yuan.
// Floating addition followed by truncation can invent an unbacked receipt (0.018 + 0.002).
function sumMoneyByScale(values, moneyScale = 2) {
	return saleAccounting.sumMoneyByScale(values, moneyScale)
}

function sumAccountingMovements(rows = [], moneyScale = 2) {
	return {
		debit: sumMoneyByScale(rows.map(row => toNumber(row && row.debit, 0)), moneyScale),
		credit: sumMoneyByScale(rows.map(row => toNumber(row && row.credit, 0)), moneyScale)
	}
}

function accountingTargetKey(targetType, targetId) {
	const type = normalizeReceivableTargetType(targetType)
	const id = normalizeId(targetId)
	return type && id ? `${type}:${id}` : ''
}

function resolveAccountingAllocationTarget(row) {
	const targetType = normalizeReceivableTargetType(row && row.target_type)
	let targetId = normalizeId(row && row.target_id)
	if (!targetId && targetType === 'flow_settlement') targetId = normalizeId(row && row.flow_settlement_id)
	if (!targetId) targetId = normalizeId(row && row.sale_id)
	return {
		target_type: targetType,
		target_id: targetId,
		key: accountingTargetKey(targetType, targetId)
	}
}

async function listCustomerAccountingAllocationsByTargets(customerId, targetRefs = [], limitPerChunk = 5000) {
	const normalizedCustomerId = normalizeId(customerId)
	if (!normalizedCustomerId) return []
	const ids = Array.from(
		new Set(
			(Array.isArray(targetRefs) ? targetRefs : [])
				.map((item) => normalizeId(item && item.target_id))
				.filter(Boolean)
		)
	)
	if (!ids.length) return []
	const wantedKeys = new Set(
		(Array.isArray(targetRefs) ? targetRefs : [])
			.map((item) => accountingTargetKey(item && item.target_type, item && item.target_id))
			.filter(Boolean)
	)
	const cached = statementReads.rows(normalizedCustomerId, 'allocations', row => (!row.status || row.status === 'posted') && wantedKeys.has(resolveAccountingAllocationTarget(row).key))
	if (cached) return cached
	void limitPerChunk // Computational reads must be complete, never sliced to a display limit.
	const rows = []
	for (const idChunk of chunkStrings(ids, 80)) {
		const list = await readComplete(allocations,
					dbCmd.and([
						{ customer_id: normalizedCustomerId },
						dbCmd.or([
							{ target_id: dbCmd.in(idChunk) },
							{ sale_id: dbCmd.in(idChunk) },
							{ flow_settlement_id: dbCmd.in(idChunk) }
						])
					])
				, { command: dbCmd, source: 'listCustomerAccountingAllocationsByTargets', sort: ['created_at'] })
		for (const row of list) {
			const target = resolveAccountingAllocationTarget(row)
			if (target.key && wantedKeys.has(target.key)) rows.push(row)
		}
	}

	return rows.filter((row) => !row.status || row.status === 'posted')
}

function buildAccountingAllocationBackedMap(rows = [], moneyScale = 2) {
	const map = new Map()
	for (const row of rows || []) {
		if (row.status && row.status !== 'posted') continue
		const target = resolveAccountingAllocationTarget(row)
		if (!target.key) continue
		const amount = fixByScale(toNumber(row && row.allocate_amount, 0), moneyScale)
		if (!(amount > 0)) continue
		if (!map.has(target.key)) map.set(target.key, { receipt: 0, rounding: 0 })
		const item = map.get(target.key)
		if (normalizeAllocateKind(row && row.allocate_kind, 'receipt') === 'rounding') {
			item.rounding = sumMoneyByScale([item.rounding, amount], moneyScale)
		} else {
			item.receipt = sumMoneyByScale([item.receipt, amount], moneyScale)
		}
	}
	return map
}

function pushAccountingTargetReceivedFallback(rows, item = {}, backedMap = new Map(), moneyScale = 2) {
	const targetKey = accountingTargetKey(item.target_type, item.target_id)
	const backed = backedMap.get(targetKey) || { receipt: 0, rounding: 0 }
	const amountReceived = fixByScale(toNumber(item.amount_received, 0), moneyScale)
	const missingReceived = sumMoneyByScale([amountReceived, -toNumber(backed.receipt, 0)], moneyScale)
	if (missingReceived > 0) {
		pushAccountingMovement(rows, {
			biz_date: item.biz_date,
			created_at: item.created_at,
			row_order: item.row_order,
			summary: '历史单据已收差额（到账日期待核，非独立收款凭证）',
			amount: missingReceived,
			normal_balance: 'credit',
			source_type: `${normalizeString(item.source_type) || 'target'}_received_fallback`,
			source_id: item.target_id
		}, moneyScale)
	}
	const refundAmount = fixByScale(Math.max(-amountReceived, 0), moneyScale)
	if (refundAmount > 0) {
		pushAccountingMovement(rows, {
			biz_date: item.biz_date,
			created_at: toNumber(item.created_at, 0) + 2,
			row_order: toNumber(item.row_order, 50) + 0.2,
			summary: '历史单据退款差额（到账日期待核，非独立退款凭证）',
			amount: refundAmount,
			normal_balance: 'debit',
			source_type: `${normalizeString(item.source_type) || 'target'}_refund_fallback`,
			source_id: item.target_id
		}, moneyScale)
	}
	const receiptRounding = fixByScale(toNumber(item.receipt_rounding_amount, 0), moneyScale)
	const missingRounding = sumMoneyByScale([receiptRounding, -toNumber(backed.rounding, 0)], moneyScale)
	const targetRounding = fixByScale(Math.max(toNumber(item.rounding_amount, 0), 0), moneyScale)
	const totalRounding = sumMoneyByScale([missingRounding, targetRounding], moneyScale)
	if (totalRounding > 0) {
		pushAccountingMovement(rows, {
			biz_date: item.biz_date,
			created_at: toNumber(item.created_at, 0) + 1,
			row_order: toNumber(item.row_order, 50) + 0.1,
			summary: normalizeString(item.rounding_summary) || '收款抹零',
			amount: totalRounding,
			normal_balance: 'credit',
			source_type: `${normalizeString(item.source_type) || 'target'}_rounding_fallback`,
			source_id: item.target_id
		}, moneyScale)
	}
}

function resolveSaleAccountingRoundingAmount(doc, snapshot = {}, moneyScale = 2) {
	const currentRounding = fixByScale(Math.max(toNumber(snapshot.rounding_amount ?? (doc && doc.rounding_amount), 0), 0), moneyScale)
	if (currentRounding > 0) return currentRounding
	return fixByScale(Math.max(toNumber(doc && doc.write_off, 0), 0), moneyScale)
}

function buildAccountingDisplayRows(movements = [], openingBalance = 0, moneyScale = 2) {
	const displayRows = []
	const ledgerRows = []
	let runningBalance = fixByScale(openingBalance, moneyScale)
	let currentMonth = ''
	let currentYear = ''
	let monthDebit = 0
	let monthCredit = 0
	let yearDebit = 0
	let yearCredit = 0

	const pushSummaryRows = () => {
		if (!currentMonth) return
		const balance = buildAccountingBalance(runningBalance, moneyScale)
		displayRows.push({
			row_type: 'month_total',
			biz_date: currentMonth,
			summary: '本月合计',
			debit: fixByScale(monthDebit, moneyScale),
			credit: fixByScale(monthCredit, moneyScale),
			...balance
		})
		displayRows.push({
			row_type: 'year_total',
			biz_date: currentMonth,
			summary: '本年累计',
			debit: fixByScale(yearDebit, moneyScale),
			credit: fixByScale(yearCredit, moneyScale),
			...balance
		})
	}

	movements.forEach((movement) => {
		const rowMonth = normalizeDate(movement && movement.biz_date).slice(0, 7)
		if (!rowMonth) return
		const rowYear = rowMonth.slice(0, 4)
		if (currentMonth && rowMonth !== currentMonth) {
			pushSummaryRows()
			monthDebit = 0
			monthCredit = 0
		}
		if (!currentMonth || rowMonth !== currentMonth) currentMonth = rowMonth
		if (!currentYear || rowYear !== currentYear) {
			currentYear = rowYear
			yearDebit = 0
			yearCredit = 0
		}

		const debit = fixByScale(toNumber(movement.debit, 0), moneyScale)
		const credit = fixByScale(toNumber(movement.credit, 0), moneyScale)
		runningBalance = sumMoneyByScale([runningBalance, debit, -credit], moneyScale)
		monthDebit = sumMoneyByScale([monthDebit, debit], moneyScale)
		monthCredit = sumMoneyByScale([monthCredit, credit], moneyScale)
		yearDebit = sumMoneyByScale([yearDebit, debit], moneyScale)
		yearCredit = sumMoneyByScale([yearCredit, credit], moneyScale)
		const ledgerRow = {
			...movement,
			row_type: 'movement',
			...buildAccountingBalance(runningBalance, moneyScale)
		}
		ledgerRows.push(ledgerRow)
		displayRows.push(ledgerRow)
	})
	pushSummaryRows()
	return { rows: ledgerRows, display_rows: displayRows }
}

async function listCustomerAccountingMovements(customer, { dateFrom = '', dateTo = '', moneyScale = 2 } = {}) {
	const customerId = normalizeId(customer && customer._id ? customer._id : customer)
	const receiptLabel = normalizeString(customer && customer.short_name) || normalizeString(customer && customer.name) || '客户'
	const salesDocs = await listCustomerSales(customerId, { dateFrom, dateTo })
	const flowDocs = await listCustomerFlowSettlements(customerId, { dateFrom, dateTo })
	const openingDebtDocs = await listCustomerOpeningDebts(customerId, { dateFrom, dateTo })
	const receiptDocs = await listCustomerReceipts(customerId, { dateFrom, dateTo })
	const targetRefs = [
		...salesDocs.map((doc) => ({ target_type: 'sale', target_id: doc && doc._id })),
		...flowDocs.map((doc) => ({ target_type: 'flow_settlement', target_id: doc && doc._id })),
		...openingDebtDocs.map((doc) => ({
			target_type: resolveOpeningDebtEntryType(doc),
			target_id: doc && doc._id
		}))
	]
	const targetAllocationRows = await listCustomerAccountingAllocationsByTargets(customerId, targetRefs, 5000)
	const allocationBackedMap = buildAccountingAllocationBackedMap(targetAllocationRows, moneyScale)
	const rows = []

	salesDocs.forEach((doc) => {
		const date = normalizeDate(doc && doc.date)
		const snapshot = computeSaleSnapshot(doc)
		const targetId = normalizeId(doc && doc._id)
		pushAccountingMovement(rows, {
			biz_date: date,
			created_at: doc && doc.created_at,
			row_order: 10,
			summary: `${shortAccountingDateText(date)}销售`,
			amount: snapshot.should_receive,
			normal_balance: 'debit',
			source_type: 'sale',
			source_id: targetId
		}, moneyScale)
		pushAccountingTargetReceivedFallback(rows, {
			target_type: 'sale',
			target_id: targetId,
			biz_date: date,
			created_at: doc && doc.created_at,
			row_order: 11,
			summary: `收款 ${receiptLabel}`,
			refund_summary: `退款 ${receiptLabel}`,
			rounding_summary: `${shortAccountingDateText(date)}收款抹零`,
			amount_received: snapshot.amount_received,
			rounding_amount: resolveSaleAccountingRoundingAmount(doc, snapshot, moneyScale),
			receipt_rounding_amount: snapshot.receipt_rounding_amount,
			source_type: 'sale'
		}, allocationBackedMap, moneyScale)
	})

	flowDocs.forEach((doc) => {
		const date = normalizeDate(doc && doc.biz_date)
		const snapshot = computeFlowSettlementSnapshot(doc)
		const targetId = normalizeId(doc && doc._id)
		pushAccountingMovement(rows, {
			biz_date: date,
			created_at: doc && doc.created_at,
			row_order: 20,
			summary: `${shortAccountingDateText(date)}流量结算`,
			amount: snapshot.should_receive,
			normal_balance: 'debit',
			source_type: 'flow_settlement',
			source_id: targetId
		}, moneyScale)
		pushAccountingTargetReceivedFallback(rows, {
			target_type: 'flow_settlement',
			target_id: targetId,
			biz_date: date,
			created_at: doc && doc.created_at,
			row_order: 21,
			summary: `收款 ${receiptLabel}`,
			refund_summary: `退款 ${receiptLabel}`,
			rounding_summary: `${shortAccountingDateText(date)}收款抹零`,
			amount_received: snapshot.amount_received,
			receipt_rounding_amount: snapshot.receipt_rounding_amount,
			source_type: 'flow_settlement'
		}, allocationBackedMap, moneyScale)
	})

	openingDebtDocs.forEach((doc) => {
		const date = normalizeDate(doc && doc.biz_date)
		const entryType = resolveOpeningDebtEntryType(doc)
		const snapshot = computeOpeningDebtSnapshot(doc, moneyScale)
		const targetId = normalizeId(doc && doc._id)
		pushAccountingMovement(rows, {
			biz_date: date,
			created_at: doc && doc.created_at,
			row_order: entryType === 'other_fee' ? 31 : 30,
			summary: isCustomerAdjustment(doc) ? `${shortAccountingDateText(date)}${doc.adjustment_kind === 'rounding_reversal' ? '抹零冲回' : '多收款结清'}` : isConfirmedPrepayWriteoff(doc) ? `${shortAccountingDateText(date)}期初预付款清账` : `${shortAccountingDateText(date)}${openingDebtEntryLabelByType(entryType)}`,
			amount: snapshot.should_receive_effective,
			normal_balance: isConfirmedPrepayWriteoff(doc) || isCustomerAdjustment(doc) ? 'contra_credit' : 'debit',
			source_type: isCustomerAdjustment(doc) ? doc.adjustment_kind : entryType,
			adjustment_source: doc.adjustment_source, adjustment_note: doc.note, adjustment_evidence: doc.adjustment_evidence,
			source_id: targetId
		}, moneyScale)
		pushAccountingTargetReceivedFallback(rows, {
			target_type: entryType,
			target_id: targetId,
			biz_date: date,
			created_at: doc && doc.created_at,
			row_order: entryType === 'other_fee' ? 32 : 31,
			summary: `收款 ${receiptLabel}`,
			refund_summary: `退款 ${receiptLabel}`,
			rounding_summary: `${shortAccountingDateText(date)}收款抹零`,
			amount_received: snapshot.amount_received,
			receipt_rounding_amount: snapshot.receipt_rounding_amount,
			source_type: entryType
		}, allocationBackedMap, moneyScale)
	})

	receiptDocs.forEach((doc) => {
		if (isOffsetCreditReceiptRow(doc)) return
		// This confirmed prior-year balance is opening credit in the accounting ledger.
		// Keep the original receipt date intact for the CRM receipt and allocation views.
		const date = isConfirmedOpeningPrepay(doc) ? '2025-12-31' : normalizeDate(doc && doc.biz_date)
		const amount = fixByScale(toNumber(doc && doc.amount, 0), moneyScale)
		if (amount > 0) {
			pushAccountingMovement(rows, {
				biz_date: date,
				created_at: doc && doc.created_at,
				row_order: 80,
				summary: isSettlementFeeReceipt(doc) ? '收款手续费（非到账、非抹零）' : isDepositTransferReceipt(doc) ? '押金转气款（非新收款）' : isOpeningPrepayReceipt(doc) ? '期初预付款转入（非本期收款）' : `收款 ${receiptLabel}`,
				amount,
				normal_balance: 'credit',
				source_type: isSettlementFeeReceipt(doc) ? 'settlement_fee' : isDepositTransferReceipt(doc) ? 'deposit_transfer' : isOpeningPrepayReceipt(doc) ? 'opening_prepay' : 'receipt',
				source_id: doc && doc._id
			}, moneyScale)
		}
		if (amount < 0 && !isNonCashPrepayReceipt(doc)) {
			pushAccountingMovement(rows, {
				biz_date: date,
				created_at: doc && doc.created_at,
				row_order: 80,
				summary: `退款 ${receiptLabel}`,
				amount: -amount,
				normal_balance: 'debit',
				source_type: 'refund',
				source_id: doc && doc._id
			}, moneyScale)
		}
		const roundingAmount = fixByScale(toNumber(doc && doc.rounding_allocated_amount, 0), moneyScale)
		if (roundingAmount > 0) {
			pushAccountingMovement(rows, {
				biz_date: date,
				created_at: toNumber(doc && doc.created_at, 0) + 1,
				row_order: 80.1,
				summary: `${shortAccountingDateText(date)}收款抹零`,
				amount: roundingAmount,
				normal_balance: 'credit',
				source_type: 'receipt_rounding',
				source_id: doc && doc._id
			}, moneyScale)
		}
	})

	return sortAccountingMovements(rows)
}

async function calculateCustomerAccountingOpeningBalance(customerId, dateFrom, moneyScale = 2) {
	const openingDateTo = addDays(dateFrom, -1)
	if (!openingDateTo) return 0
	const openingMovements = await listCustomerAccountingMovements(customerId, { dateTo: openingDateTo, moneyScale })
	const totals = sumAccountingMovements(openingMovements, moneyScale)
	return sumMoneyByScale([toNumber(totals.debit, 0), -toNumber(totals.credit, 0)], moneyScale)
}

async function buildCustomerAccountingLedgerPayload(customer, { dateFrom = '', dateTo = '' } = {}) {
	const customerId = normalizeId(customer && customer._id)
	const moneyScale = resolveCustomerMoneyScale(customer)
	let openingBalance = await calculateCustomerAccountingOpeningBalance(customerId, dateFrom, moneyScale)
	const fetchedMovements = await listCustomerAccountingMovements(customer, { dateFrom, dateTo, moneyScale })
	const carriedMovements = fetchedMovements.filter((row) => row.biz_date < dateFrom)
	if (carriedMovements.length) openingBalance = sumMoneyByScale([
		openingBalance, ...carriedMovements.map((row) => toNumber(row.debit, 0) - toNumber(row.credit, 0))
	], moneyScale)
	const rangeMovements = fetchedMovements.filter((row) => row.biz_date >= dateFrom)
	const ledger = buildAccountingDisplayRows(rangeMovements, openingBalance, moneyScale)
	const rows = ledger.rows
	const closingBalance = rows.length ? rows[rows.length - 1].balance : fixByScale(openingBalance, moneyScale)
	const closing = buildAccountingBalance(closingBalance, moneyScale)
	const monthStart = `${dateTo.slice(0, 7)}-01`
	const yearStart = `${dateTo.slice(0, 4)}-01-01`
	const monthMovements = dateFrom <= monthStart
		? rangeMovements.filter((row) => row.biz_date >= monthStart && row.biz_date <= dateTo)
		: (await listCustomerAccountingMovements(customer, { dateFrom: monthStart, dateTo, moneyScale })).filter((row) => row.biz_date >= monthStart)
	const yearMovements = dateFrom <= yearStart
		? rangeMovements.filter((row) => row.biz_date >= yearStart && row.biz_date <= dateTo)
		: (await listCustomerAccountingMovements(customer, { dateFrom: yearStart, dateTo, moneyScale })).filter((row) => row.biz_date >= yearStart)

	return {
		company_name: STATEMENT_COMPANY_NAME,
		customer: {
			_id: customer._id,
			name: normalizeString(customer.name),
			contact: normalizeString(customer.contact),
			phone: normalizeString(customer.phone),
			default_price_unit: normalizeString(customer.default_price_unit) || 'kg'
		},
		subject: resolveAccountingSubject(customer),
		period: {
			date_from: dateFrom,
			date_to: dateTo,
			month: dateTo.slice(0, 7),
			year: dateTo.slice(0, 4)
		},
		money_scale: moneyScale,
		opening: buildAccountingBalance(openingBalance, moneyScale),
		opening_balance: fixByScale(openingBalance, moneyScale),
		rows,
		display_rows: ledger.display_rows,
		totals: sumAccountingMovements(rangeMovements, moneyScale),
		month_total: {
			label: '本月合计',
			...sumAccountingMovements(monthMovements, moneyScale),
			...closing
		},
		year_total: {
			label: '本年累计',
			...sumAccountingMovements(yearMovements, moneyScale),
			...closing
		},
		closing_balance: closing.balance,
		closing
	}
}

async function exportCustomerAccountingLedgerV1(user, data) {
	void user
	const customerId = normalizeId(data.customer_id || data.customerId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }

	const dateFrom = normalizeDate(data.date_from || data.dateFrom)
	const dateTo = normalizeDate(data.date_to || data.dateTo)
	if (!dateFrom || !dateTo) return { code: 400, msg: 'date_from/date_to 必填' }
	if (dateFrom > dateTo) return { code: 400, msg: '开始日期不能晚于结束日期' }

	return {
		code: 0,
		msg: 'ok',
		data: await buildCustomerAccountingLedgerPayload(customer, { dateFrom, dateTo })
	}
}

async function confirmAllocationV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'confirmAllocationV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const customerId = normalizeId(data.customer_id || data.customerId)
	const amount = toNumber(data.amount, 0)
	const roundingAmount = toNumber(data.rounding_amount ?? data.roundingAmount, 0)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (amount < 0) return { code: 400, msg: '收款金额不能小于0' }
	if (roundingAmount < 0) return { code: 400, msg: '抹零金额不能小于0' }
	if (!(amount > 0 || roundingAmount > 0)) return { code: 400, msg: '收款金额和抹零金额不能同时为0' }
	const allocation = resolveAllocationConfig(data)
	if (!allocation.ok) return { code: allocation.code || 400, msg: allocation.msg || '分配参数无效' }

	const manual = normalizeManualAllocations(data.allocations || [])
	const plan = await buildReceiptAllocationPlan(customerId, amount, roundingAmount, {
		manualAllocations: manual,
		allocationMode: allocation.allocation_mode,
		allocationStartDate: allocation.allocation_start_date,
		allocationEndDate: allocation.allocation_end_date,
		allocationTargets: allocation.allocation_targets
	})
	if (!plan.ok) return { code: plan.code || 400, msg: plan.msg || '确认失败' }

	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 400, msg: '客户不存在' }
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)

	const bizDate = normalizeBizDate(data.biz_date || data.bizDate, Date.now())
	const paymentMethodRaw = normalizeString(data.payment_method || data.paymentMethod).toLowerCase()
	if (paymentMethodRaw === 'on_account' || paymentMethodRaw === '挂账') {
		return { code: 400, msg: '收款登记必须选择现金/转账/微信/支付宝/支票' }
	}
	const paymentMethod = normalizePaymentMethod(data.payment_method || data.paymentMethod, 'paid')
	const note = normalizeString(data.note)
	const sourceType = normalizeString(data.source_type || data.sourceType) || 'manual'
	if (sourceType === 'settlement_fee') return { code: 400, msg: '手续费仅能由受保护核对流程登记' }
	if (sourceType === 'deposit_transfer') return { code: 400, msg: '押金转气款只能由押金专用流程登记' }
	const sourceId = normalizeId(data.source_id || data.sourceId)

	const applyRes = await applyAllocationAndPersist({
		user,
		requestId,
		customer,
		plan,
		bizDate,
		paymentMethod,
		allocationMode: allocation.allocation_mode,
		allocationStartDate: allocation.allocation_start_date,
		allocationEndDate: allocation.allocation_end_date,
		allocationTargets: allocation.allocation_targets,
		note,
		sourceType,
		sourceId,
		entryKind: 'prepay'
	})
	if (applyRes.ok === false) return { code: applyRes.code || 400, msg: applyRes.msg || '确认入账未完成' }
	const balances = await rebuildCustomerBalances(customer._id)

	await recordLog(
		user,
		'customer_receipt_confirm_v1',
		{
			receipt_id: applyRes.receipt_id,
			customer_id: customer._id,
			amount: fixMoney(amount),
			rounding_amount: fixMoney(roundingAmount),
			manual_allocations: manual.length,
			allocated_total: applyRes.allocated_total,
			rounding_allocated_total: applyRes.rounding_allocated_total,
			prepay_amount: applyRes.prepay_amount
		},
		requestId
	)

	return {
		code: 0,
		msg: '确认入账成功',
		data: {
			receipt_id: applyRes.receipt_id,
			customer_id: customer._id,
			customer_name: customer.name,
			allocated_total: applyRes.allocated_total,
			rounding_allocated_total: applyRes.rounding_allocated_total,
			prepay_amount: applyRes.prepay_amount,
			balances
		}
	}
}

function normalizeRepairItems(items = []) {
	if (!Array.isArray(items)) return []
	return items
		.map((item) => ({
			receipt_id: normalizeId(item && (item.receipt_id || item.receiptId)),
			allocation_mode: normalizeAllocationMode(item && (item.allocation_mode || item.allocationMode), 'period'),
			allocation_start_date: normalizeDate(item && (item.allocation_start_date || item.allocationStartDate)),
			allocation_end_date: normalizeDate(item && (item.allocation_end_date || item.allocationEndDate)),
			allocation_targets: normalizeAllocationTargets(item && (item.allocation_targets || item.allocationTargets)),
			payment_method_override: normalizeString(item && (item.payment_method_override || item.paymentMethodOverride))
		}))
		.filter((item) => item.receipt_id)
}

async function repairReceiptAllocationV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'repairReceiptAllocationV1', requestId, REBUILD_ROLES)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const customerId = normalizeId(data.customer_id || data.customerId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)

	const execute = Boolean(data && data.execute)
	const dateFrom = normalizeDate(data.date_from || data.dateFrom)
	const dateTo = normalizeDate(data.date_to || data.dateTo)
	const items = normalizeRepairItems(data.items || [])

	if (!items.length) {
		if (execute) return { code: 400, msg: '执行模式必须提供 items' }
		const whereParts = [{ customer_id: customerId, status: 'posted' }]
		if (dateFrom) whereParts.push({ biz_date: dbCmd.gte(dateFrom) })
		if (dateTo) whereParts.push({ biz_date: dbCmd.lte(dateTo) })
		const where = whereParts.length === 1 ? whereParts[0] : dbCmd.and(whereParts)
		const receiptRes = await receipts
			.where(where)
			.orderBy('biz_date', 'desc')
			.orderBy('created_at', 'desc')
			.limit(500)
			.get()
		const receiptRows = Array.isArray(receiptRes.data) ? receiptRes.data : []
		const candidates = []
		for (const row of receiptRows) {
			const receiptId = normalizeId(row._id)
			const allocRows = await listReceiptAllocationRows(receiptId, customerId)
			const saleDates = allocRows.map((item) => normalizeString(item.sale_date)).filter(Boolean).sort()
			candidates.push({
				receipt_id: receiptId,
				biz_date: normalizeString(row.biz_date),
				amount: fixMoney(toNumber(row.amount, 0)),
				allocated_amount: fixMoney(toNumber(row.allocated_amount, 0)),
				unallocated_amount: fixMoney(toNumber(row.unallocated_amount, 0)),
				payment_method: normalizePaymentMethod(row.payment_method, 'paid'),
				entry_kind: normalizeEntryKind(row.entry_kind, normalizeString(row.source_type).includes('offset') ? 'offset_credit' : 'prepay'),
				allocation_mode: normalizeAllocationMode(row.allocation_mode, 'period'),
				allocation_start_date: normalizeDate(row.allocation_start_date),
				allocation_end_date: normalizeDate(row.allocation_end_date),
				allocation_targets: normalizeAllocationTargets(row.allocation_targets),
				allocations_count: allocRows.length,
				allocation_sale_date_min: saleDates[0] || '',
				allocation_sale_date_max: saleDates[saleDates.length - 1] || ''
			})
		}
		await recordLog(
			user,
			'customer_repair_receipt_allocation_v1_preview_candidates',
			{
				customer_id: customerId,
				date_from: dateFrom,
				date_to: dateTo,
				candidates: candidates.length
			},
			requestId
		)
		return {
			code: 0,
			msg: '候选清单已生成',
			data: {
				execute: false,
				customer_id: customerId,
				date_from: dateFrom,
				date_to: dateTo,
				candidates
			}
		}
	}

	const results = []
	let successCount = 0
	let errorCount = 0
	for (const item of items) {
		const receiptId = normalizeId(item.receipt_id)
		const receiptRes = await receipts.doc(receiptId).get()
		const receiptDoc = (receiptRes.data && receiptRes.data[0]) || null
		if (!receiptDoc) {
			errorCount += 1
			results.push({ receipt_id: receiptId, ok: false, msg: '收款单不存在' })
			continue
		}
		if (isDepositTransferReceipt(receiptDoc)) {
			errorCount += 1
			results.push({ receipt_id: receiptId, ok: false, msg: '押金转气款来源请通过预付继续分配，不能批量重写' })
			continue
		}
		if (normalizeId(receiptDoc.customer_id) !== customerId) {
			errorCount += 1
			results.push({ receipt_id: receiptId, ok: false, msg: '收款单不属于该客户' })
			continue
		}
		if (normalizeString(receiptDoc.status) !== 'posted') {
			errorCount += 1
			results.push({ receipt_id: receiptId, ok: false, msg: '仅支持已入账收款单' })
			continue
		}

		const amount = fixMoney(toNumber(receiptDoc.amount, 0))
		if (!(amount > 0)) {
			errorCount += 1
			results.push({ receipt_id: receiptId, ok: false, msg: '收款单金额无效' })
			continue
		}

		const allocation = resolveAllocationConfig({
			allocation_mode: item.allocation_mode,
			allocation_start_date: item.allocation_start_date,
			allocation_end_date: item.allocation_end_date,
			allocation_targets: item.allocation_targets
		})
		if (!allocation.ok) {
			errorCount += 1
			results.push({ receipt_id: receiptId, ok: false, msg: allocation.msg || '分配参数无效' })
			continue
		}

		const currentAllocRows = await listReceiptAllocationRows(receiptId, customerId)
		const currentAllocatedTotal = fixMoney(currentAllocRows.reduce((sum, row) => sum + toNumber(row.allocate_amount, 0), 0))
		const currentTargets = currentAllocRows.map((row) => ({
			target_type: normalizeReceivableTargetType(row.target_type),
			target_id: normalizeId(row.target_id || row.sale_id),
			sale_date: normalizeString(row.sale_date),
			allocate_amount: fixMoney(toNumber(row.allocate_amount, 0))
		}))

		const plan = await buildAllocationPlan(customerId, amount, {
			allocationMode: allocation.allocation_mode,
			allocationStartDate: allocation.allocation_start_date,
			allocationEndDate: allocation.allocation_end_date,
			allocationTargets: allocation.allocation_targets
		})
		if (!plan.ok) {
			errorCount += 1
			results.push({ receipt_id: receiptId, ok: false, msg: plan.msg || '重建分配计划失败' })
			continue
		}

		const paymentMethodBefore = normalizePaymentMethod(receiptDoc.payment_method, 'paid')
		let paymentMethodAfter = paymentMethodBefore
		if (item.payment_method_override) {
			paymentMethodAfter = normalizePaymentMethod(item.payment_method_override, 'paid')
			if (paymentMethodAfter === 'on_account') {
				errorCount += 1
				results.push({ receipt_id: receiptId, ok: false, msg: 'payment_method_override 不能为挂账' })
				continue
			}
		}

		const resultItem = {
			receipt_id: receiptId,
			ok: true,
			execute,
			biz_date: normalizeString(receiptDoc.biz_date),
			amount,
			payment_method_before: paymentMethodBefore,
			payment_method_after: paymentMethodAfter,
			allocation_mode: allocation.allocation_mode,
			allocation_start_date: allocation.allocation_start_date,
			allocation_end_date: allocation.allocation_end_date,
			allocation_targets: allocation.allocation_targets,
			current_allocations_total: currentAllocatedTotal,
			current_allocations_count: currentTargets.length,
			current_allocations: currentTargets,
			next_allocations_total: fixMoney(plan.allocated_total),
			next_allocations_count: Array.isArray(plan.allocations) ? plan.allocations.length : 0,
			next_allocations: (plan.allocations || []).map((row) => ({
				target_type: normalizeReceivableTargetType(row.target_type),
				target_id: normalizeId(row.target_id || row.sale_id),
				sale_date: normalizeString(row.sale_date),
				allocate_amount: fixMoney(toNumber(row.allocate_amount, 0))
			}))
		}

		if (!execute) {
			successCount += 1
			results.push(resultItem)
			continue
		}

		const rollbackRes = await rollbackReceiptAllocations({
			customerId,
			receiptId
		})
		const applyRes = await applyPlanToExistingReceipt({
			user,
			requestId,
			customer,
			receiptDoc,
			plan,
			paymentMethod: paymentMethodAfter,
			allocationMode: allocation.allocation_mode,
			allocationStartDate: allocation.allocation_start_date,
			allocationEndDate: allocation.allocation_end_date,
			allocationTargets: allocation.allocation_targets,
			sourceType: 'receipt_repair_v1',
			sourceId: receiptId,
			allocationNote: '修复重分配'
		})
		if (!applyRes.ok) {
			errorCount += 1
			results.push({
				...resultItem,
				ok: false,
				msg: applyRes.msg || '执行失败',
				rollback: rollbackRes
			})
			continue
		}
		successCount += 1
		results.push({
			...resultItem,
			rollback: rollbackRes,
			applied: {
				allocated_total: applyRes.allocated_total,
				prepay_amount: applyRes.prepay_amount
			}
		})
	}

	const balances = execute ? await rebuildCustomerBalances(customerId) : null
	await recordLog(
		user,
		execute ? 'customer_repair_receipt_allocation_v1_execute' : 'customer_repair_receipt_allocation_v1_preview',
		{
			customer_id: customerId,
			total_items: items.length,
			success_count: successCount,
			error_count: errorCount,
			execute
		},
		requestId
	)

	return {
		code: 0,
		msg: execute ? '收款分配修复完成' : '收款分配修复预览完成',
		data: {
			execute,
			customer_id: customerId,
			total_items: items.length,
			success_count: successCount,
			error_count: errorCount,
			results,
			balances
		}
	}
}

async function listSaleOffsetCreditReceipts(customerId, saleId) {
	const where = {
		customer_id: normalizeId(customerId),
		source_id: normalizeId(saleId),
		status: 'posted',
		source_type: dbCmd.in(['sale_offset_credit', 'sale_offset_credit_repair'])
	}
	const res = await receipts
		.where(where)
		.orderBy('created_at', 'asc')
		.limit(200)
		.get()
	return Array.isArray(res.data) ? res.data : []
}

async function createOffsetCreditReceipt({ user, requestId, customer, saleDoc, amount, sourceType = 'sale_offset_credit' }) {
	const total = fix2(toNumber(amount, 0))
	if (!(total > 0)) return null
	const saleId = normalizeId(saleDoc && saleDoc._id)
	const saleDate = normalizeDate(saleDoc && saleDoc.date)
	const now = Date.now()
	const payload = {
		customer_id: normalizeId(customer && customer._id),
		customer_name: normalizeString(customer && customer.name),
		biz_date: saleDate || normalizeBizDate('', now),
		amount: total,
		rounding_amount: 0,
		allocated_amount: 0,
		rounding_allocated_amount: 0,
		unallocated_amount: total,
		payment_method: 'cash',
		entry_kind: 'offset_credit',
		allocation_mode: 'period',
		allocation_start_date: saleDate || '',
		allocation_end_date: saleDate || '',
		allocation_targets: [],
		note: `销售单${saleDate || '-'}冲抵款入池`,
		source_type: normalizeString(sourceType) || 'sale_offset_credit',
		source_id: saleId || null,
		status: 'posted',
		request_id: requestId,
		created_at: now,
		created_by: normalizeId(user && user._id) || null,
		created_by_name: normalizeString(user && user.username),
		updated_at: now
	}
	const addRes = await receipts.add(payload)
	return normalizeId(addRes && addRes.id)
}

async function repairOffsetCreditsV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'repairOffsetCreditsV1', requestId, WRITE_ROLES)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const customerId = normalizeId(data.customer_id || data.customerId)
	const dateFrom = normalizeDate(data.date_from || data.dateFrom)
	const dateTo = normalizeDate(data.date_to || data.dateTo)
	const execute = Boolean(data && data.execute)
	const autoApply = Boolean(data && (data.auto_apply ?? data.autoApply))
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	if (!dateFrom || !dateTo) return { code: 400, msg: 'date_from/date_to 必填' }
	if (dateFrom > dateTo) return { code: 400, msg: '开始日期不能晚于结束日期' }

	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }

	const salesDocs = await listCustomerSales(customerId, { dateFrom, dateTo })
	const sortedSales = (Array.isArray(salesDocs) ? salesDocs : [])
		.slice()
		.sort((a, b) => {
			const aDate = normalizeString(a && a.date)
			const bDate = normalizeString(b && b.date)
			if (aDate !== bDate) return aDate < bDate ? -1 : 1
			const aId = normalizeId(a && a._id)
			const bId = normalizeId(b && b._id)
			return aId < bId ? -1 : 1
		})

	const results = []
	let createdCount = 0
	let reducedCount = 0
	let unresolvedCount = 0

	for (const saleDoc of sortedSales) {
		const saleId = normalizeId(saleDoc && saleDoc._id)
		if (!saleId) continue
		const snapshot = computeSaleSnapshot(saleDoc)
		const offsetEnabled = resolveSaleOffsetEnabled(saleDoc, true)
		const expectedOffset = offsetEnabled ? fix2(Math.max(0, snapshot.amount_received - snapshot.should_receive_effective)) : 0
		const existingRows = await listSaleOffsetCreditReceipts(customerId, saleId)
		const existingTotal = fix2(existingRows.reduce((sum, row) => sum + toNumber(row && row.amount, 0), 0))
		const existingAllocated = fix2(existingRows.reduce((sum, row) => sum + toNumber(row && row.allocated_amount, 0), 0))
		const existingAdjustable = fix2(
			existingRows.reduce((sum, row) => {
				const amount = toNumber(row && row.amount, 0)
				const allocated = toNumber(row && row.allocated_amount, 0)
				return sum + Math.max(0, amount - allocated)
			}, 0)
		)
		const diff = fix2(expectedOffset - existingTotal)

		const detail = {
			sale_id: saleId,
			sale_date: normalizeString(saleDoc && saleDoc.date),
			offset_enabled: offsetEnabled,
			should_receive_effective: fix2(snapshot.should_receive_effective),
			amount_received: fix2(snapshot.amount_received),
			expected_offset_credit: expectedOffset,
			existing_offset_total: existingTotal,
			existing_offset_allocated: existingAllocated,
			existing_offset_adjustable: existingAdjustable,
			diff,
			existing_receipts: existingRows.map((row) => ({
				receipt_id: normalizeId(row && row._id),
				source_type: normalizeString(row && row.source_type),
				biz_date: normalizeString(row && row.biz_date),
				amount: fix2(toNumber(row && row.amount, 0)),
				allocated_amount: fix2(toNumber(row && row.allocated_amount, 0)),
				unallocated_amount: fix2(toNumber(row && row.unallocated_amount, 0))
			}))
		}

		if (!execute) {
			results.push({ ...detail, ok: true })
			continue
		}

		const executed = {
			created_receipt_ids: [],
			reduced_receipt_ids: [],
			remaining_unresolved_reduce: 0
		}

		if (diff > 0) {
			const createdId = await createOffsetCreditReceipt({
				user,
				requestId,
				customer,
				saleDoc,
				amount: diff,
				sourceType: existingRows.length ? 'sale_offset_credit_repair' : 'sale_offset_credit'
			})
			if (createdId) {
				createdCount += 1
				executed.created_receipt_ids.push(createdId)
			}
		} else if (diff < 0) {
			let needReduce = fix2(Math.abs(diff))
			const rowsForReduce = existingRows
				.slice()
				.sort((a, b) => toNumber(b && b.created_at, 0) - toNumber(a && a.created_at, 0))
			for (const row of rowsForReduce) {
				if (needReduce <= 0) break
				const receiptId = normalizeId(row && row._id)
				if (!receiptId) continue
				const amountRaw = fix2(toNumber(row && row.amount, 0))
				const allocatedRaw = fix2(toNumber(row && row.allocated_amount, 0))
				const unallocatedRaw = fix2(toNumber(row && row.unallocated_amount, 0))
				const adjustable = fix2(Math.max(0, amountRaw - allocatedRaw))
				if (adjustable <= 0) continue
				const reduceAmount = fix2(Math.min(adjustable, needReduce))
				if (!(reduceAmount > 0)) continue
				const nextAmount = fix2(amountRaw - reduceAmount)
				const nextUnallocated = fix2(Math.max(0, unallocatedRaw - reduceAmount))
				if (nextAmount <= 0 && allocatedRaw <= 0) {
					await receipts.doc(receiptId).remove()
				} else {
					await receipts.doc(receiptId).update({
						amount: nextAmount,
						unallocated_amount: nextUnallocated,
						updated_at: Date.now()
					})
				}
				reducedCount += 1
				executed.reduced_receipt_ids.push(receiptId)
				needReduce = fix2(needReduce - reduceAmount)
			}
			if (needReduce > 0) {
				unresolvedCount += 1
				executed.remaining_unresolved_reduce = needReduce
			}
		}

		results.push({
			...detail,
			ok: true,
			executed
		})
	}

	const autoApplyResults = []
	if (execute && autoApply) {
		for (const row of sortedSales) {
			const saleId = normalizeId(row && row._id)
			if (!saleId) continue
			const applyRes = await autoApplyPrepayToSaleV1(user, { sale_id: saleId }, requestId)
			autoApplyResults.push({
				sale_id: saleId,
				applied_amount: fix2(toNumber(applyRes && applyRes.data && applyRes.data.applied_amount, 0)),
				code: toNumber(applyRes && applyRes.code, 500),
				msg: normalizeString(applyRes && applyRes.msg)
			})
		}
	}
	const balances = execute ? await rebuildCustomerBalances(customerId) : null
	await recordLog(
		user,
		execute ? 'customer_repair_offset_credits_v1_execute' : 'customer_repair_offset_credits_v1_preview',
		{
			customer_id: customerId,
			date_from: dateFrom,
			date_to: dateTo,
			execute,
			auto_apply: autoApply,
			sales: sortedSales.length,
			created_count: createdCount,
			reduced_count: reducedCount,
			unresolved_count: unresolvedCount
		},
		requestId
	)
	return {
		code: 0,
		msg: execute ? '冲抵款修复完成' : '冲抵款修复预览完成',
		data: {
			execute,
			auto_apply: autoApply,
			customer_id: customerId,
			date_from: dateFrom,
			date_to: dateTo,
			total_sales: sortedSales.length,
			created_count: createdCount,
			reduced_count: reducedCount,
			unresolved_count: unresolvedCount,
			results,
			auto_apply_results: autoApplyResults,
			balances
		}
	}
}

async function autoApplyPrepayToFlowSettlementV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'autoApplyPrepayToFlowSettlementV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const flowSettlementId = normalizeId(data.flow_settlement_id || data.flowSettlementId || data._id || data.id)
	if (!flowSettlementId) return { code: 400, msg: 'flow_settlement_id 必填' }

	const flowRes = await flowSettlements.doc(flowSettlementId).get()
	const flowDoc = (flowRes.data && flowRes.data[0]) || null
	if (!flowDoc) return { code: 404, msg: '流量结算单不存在' }
	if (normalizeString(flowDoc.status) !== 'posted') return { code: 400, msg: '仅支持已入账流量结算单' }

	const customerId = normalizeId(flowDoc.customer_id)
	if (!customerId) return { code: 400, msg: '流量结算单缺少客户' }

	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 400, msg: '客户不存在' }

	const snapshot = computeFlowSettlementSnapshot(flowDoc)
	const balances = await rebuildCustomerBalances(customerId)
	await recordLog(
		user,
		'customer_auto_apply_prepay_flow_v1',
		{
			flow_settlement_id: flowSettlementId,
			customer_id: customerId,
			applied_amount: 0,
			auto_prepay_disabled: true
		},
		requestId
	)

	return {
		code: 0,
		msg: '自动预付款抵扣已关闭，请在客户对账中手工分配',
		data: {
			flow_settlement_id: flowSettlementId,
			applied_amount: 0,
			amount_received: snapshot.amount_received,
			payment_status: snapshot.payment_status,
			outstanding: snapshot.outstanding,
			auto_prepay_disabled: true,
			balances
		}
	}
}

async function autoApplyPrepayToSaleV1(user, data, requestId, mobileAuthorization = null) {
	const auth = mobileAuthorization || await ensureWritePermission(user, 'autoApplyPrepayToSaleV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const saleId = normalizeId(data.sale_id || data.saleId || data._id || data.id)
	if (!saleId) return { code: 400, msg: 'sale_id 必填' }
	const includeOffsetCredit = data.exclude_offset_credit === false || data.excludeOffsetCredit === false

	const saleRes = await sales.doc(saleId).get()
	const saleDoc = (saleRes.data && saleRes.data[0]) || null
	if (!saleDoc) return { code: 404, msg: '销售单不存在' }
	if (normalizeSettlementMode(saleDoc && saleDoc.settlement_mode) === 'customer_flow') {
		const balancesNoop = await rebuildCustomerBalances(normalizeId(saleDoc.customer_id))
		return {
			code: 0,
			msg: '自动预付款抵扣已关闭，请在客户对账中手工分配',
			data: {
				sale_id: saleId,
				applied_amount: 0,
				auto_prepay_disabled: true,
				balances: balancesNoop
			}
		}
	}
	const customerId = normalizeId(saleDoc.customer_id)
	if (!customerId) return { code: 400, msg: '销售单缺少客户' }

	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 400, msg: '客户不存在' }
	if (!includeOffsetCredit) {
		const saleSnapshotForDisabled = computeSaleSnapshot(saleDoc)
		const balancesForDisabled = await rebuildCustomerBalances(customerId)
		await recordLog(
			user,
			'customer_auto_apply_prepay_v1',
			{
				sale_id: saleId,
				customer_id: customerId,
				applied_amount: 0,
				auto_prepay_disabled: true
			},
			requestId
		)
		return {
			code: 0,
			msg: '自动预付款抵扣已关闭，请手动选择冲抵款后保存',
			data: {
				sale_id: saleId,
				applied_amount: 0,
				payment_status: saleSnapshotForDisabled.payment_status,
				outstanding: saleSnapshotForDisabled.outstanding,
				auto_prepay_disabled: true,
				balances: balancesForDisabled
			}
		}
	}
	if (!canUseSaleOffsetCredit(user)) {
		await recordLog(
			user,
			'customer_sale_offset_apply_forbidden',
			{
				sale_id: saleId,
				customer_id: customerId
			},
			requestId
		)
		return { code: 403, msg: '当前账号无使用冲抵款权限，请联系超级管理员授权' }
	}

	const operationId = normalizeString(data.operation_id || saleDoc.offset_use_revision)
	if (!operationId) return { code: 409, msg: '本次使用冲抵款尚未登记操作号，请重新确认使用冲抵款' }
	try {
		const result = await saleOffsetUseService().run({ customer_id: customerId, sale_id: saleId, operation_id: operationId }, user)
		return { code: 0, msg: result.balance_refresh_pending ? '冲抵已保存，客户汇总待刷新' : '冲抵处理已完成', data: result }
	} catch (error) { return { code: error.code || 500, msg: error.message || '冲抵结果待核，请查询原操作', data: { operation_id: operationId, retryable: true } } }
}

function saleOffsetUseService() {
	return saleOffsetAllocation.createService({ db, command: dbCmd, readComplete,
		saleSnapshot: computeSaleSnapshot, moneyScale: resolveCustomerMoneyScale, refreshBalances: rebuildCustomerBalances })
}

async function getSaleOffsetUseOperationV1(user, data) {
	if (!canUseSaleOffsetCredit(user)) return { code: 403, msg: '当前账号无使用冲抵款权限' }
	const saleId = normalizeId(data.sale_id || data.saleId)
	if (!saleId) return { code: 400, msg: 'sale_id 必填' }
	try {
		const found = await sales.where({ _id: saleId }).limit(1).get()
		const sale = Array.isArray(found.data) ? found.data[0] : found.data
		if (!sale) return { code: 404, msg: '销售单不存在' }
		return { code: 0, data: await saleOffsetUseService().getOperation({ customer_id: sale.customer_id, sale_id: saleId,
			operation_id: normalizeString(data.operation_id || sale.offset_use_revision) }) }
	} catch (error) { return { code: error.code || 500, msg: error.message || '冲抵结果查询失败' } }
}

function normalizeAutoPrepayAllocationSource(value) {
	const sourceType = normalizeString(value)
	return AUTO_PREPAY_ALLOCATION_SOURCE_TYPES.includes(sourceType) ? sourceType : ''
}

function resolveAutoPrepayTargetType(row) {
	const sourceType = normalizeAutoPrepayAllocationSource(row && row.source_type)
	if (sourceType === 'flow_auto_prepay') return 'flow_settlement'
	return normalizeReceivableTargetType(row && row.target_type)
}

function resolveAutoPrepayTargetId(row) {
	const targetType = resolveAutoPrepayTargetType(row)
	if (targetType === 'flow_settlement') {
		return normalizeId(row && (row.flow_settlement_id || row.target_id || row.sale_id || row.source_id))
	}
	return normalizeId(row && (row.target_id || row.sale_id || row.source_id))
}

function resolveAutoPrepayMoneyScale(row) {
	return resolveAutoPrepayTargetType(row) === 'flow_settlement' ? 3 : 2
}

function buildAutoPrepayRepairSummary(rows = []) {
	const summary = {
		total_rows: 0,
		source_counts: {},
		total_amount: 0,
		sale_amount: 0,
		flow_amount: 0,
		customer_count: 0,
		receipt_count: 0,
		sale_target_count: 0,
		flow_target_count: 0,
		samples: []
	}
	const customerIds = new Set()
	const receiptIds = new Set()
	const saleTargetIds = new Set()
	const flowTargetIds = new Set()

	for (const row of rows || []) {
		const sourceType = normalizeAutoPrepayAllocationSource(row && row.source_type)
		if (!sourceType) continue
		const targetType = resolveAutoPrepayTargetType(row)
		const moneyScale = resolveAutoPrepayMoneyScale(row)
		const amount = fixByScale(toNumber(row && row.allocate_amount, 0), moneyScale)
		const customerId = normalizeId(row && row.customer_id)
		const receiptId = normalizeId(row && row.receipt_id)
		const targetId = resolveAutoPrepayTargetId(row)
		summary.total_rows += 1
		summary.source_counts[sourceType] = toNumber(summary.source_counts[sourceType], 0) + 1
		summary.total_amount = fix3(summary.total_amount + amount)
		if (targetType === 'flow_settlement') {
			summary.flow_amount = fix3(summary.flow_amount + amount)
			if (targetId) flowTargetIds.add(targetId)
		} else {
			summary.sale_amount = fix2(summary.sale_amount + amount)
			if (targetId) saleTargetIds.add(targetId)
		}
		if (customerId) customerIds.add(customerId)
		if (receiptId) receiptIds.add(receiptId)
		if (summary.samples.length < 30) {
			summary.samples.push({
				allocation_id: normalizeId(row && row._id),
				source_type: sourceType,
				customer_id: customerId,
				customer_name: normalizeString(row && row.customer_name),
				receipt_id: receiptId,
				target_type: targetType,
				target_id: targetId,
				target_date: normalizeString(row && row.sale_date) || normalizeString(row && row.biz_date),
				amount,
				created_by_name: normalizeString(row && row.created_by_name),
				created_at: toNumber(row && row.created_at, 0)
			})
		}
	}

	summary.customer_count = customerIds.size
	summary.receipt_count = receiptIds.size
	summary.sale_target_count = saleTargetIds.size
	summary.flow_target_count = flowTargetIds.size
	return summary
}

async function listAutoPrepayAllocationRows(maxRows = 100000) {
	const pageSize = 500
	const rows = []
	let page = 0
	let guard = 0
	while (guard < 500 && rows.length < maxRows) {
		const limit = Math.min(pageSize, maxRows - rows.length)
		const res = await allocations
			.where({ source_type: dbCmd.in(AUTO_PREPAY_ALLOCATION_SOURCE_TYPES) })
			.orderBy('created_at', 'asc')
			.skip(page * pageSize)
			.limit(limit)
			.get()
		const list = Array.isArray(res.data) ? res.data : []
		if (!list.length) break
		rows.push(...list)
		if (list.length < limit) break
		page += 1
		guard += 1
	}
	return rows
}

async function rollbackAutoPrepayAllocationRow(row, now) {
	const allocationId = normalizeId(row && row._id)
	const sourceType = normalizeAutoPrepayAllocationSource(row && row.source_type)
	const customerId = normalizeId(row && row.customer_id)
	const receiptId = normalizeId(row && row.receipt_id)
	const targetType = resolveAutoPrepayTargetType(row)
	const targetId = resolveAutoPrepayTargetId(row)
	const moneyScale = resolveAutoPrepayMoneyScale(row)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const amount = fixMoney(toNumber(row && row.allocate_amount, 0))

	if (!allocationId) return { ok: false, skipped: true, msg: '分配流水缺少 _id' }
	if (!sourceType) return { ok: false, skipped: true, allocation_id: allocationId, msg: '非自动预付款流水' }
	if (!customerId || !receiptId || !targetId) {
		return { ok: false, skipped: true, allocation_id: allocationId, msg: '分配流水缺少客户/收款/目标 ID' }
	}
	if (!(amount > 0)) return { ok: false, skipped: true, allocation_id: allocationId, msg: '分配金额无效' }

	const receiptRes = await receipts.doc(receiptId).get()
	const receiptDoc = (receiptRes.data && receiptRes.data[0]) || null
	if (!receiptDoc || normalizeId(receiptDoc.customer_id) !== customerId) {
		return { ok: false, skipped: true, allocation_id: allocationId, msg: '收款单不存在或客户不匹配' }
	}

	let targetSnapshot = null
	if (targetType === 'flow_settlement') {
		const flowRes = await flowSettlements.doc(targetId).get()
		const flowDoc = (flowRes.data && flowRes.data[0]) || null
		if (!flowDoc || normalizeId(flowDoc.customer_id) !== customerId) {
			return { ok: false, skipped: true, allocation_id: allocationId, msg: '流量结算单不存在或客户不匹配' }
		}
		targetSnapshot = computeFlowSettlementSnapshot(flowDoc)
	} else {
		const saleRes = await sales.doc(targetId).get()
		const saleDoc = (saleRes.data && saleRes.data[0]) || null
		if (!saleDoc || normalizeId(saleDoc.customer_id) !== customerId) {
			return { ok: false, skipped: true, allocation_id: allocationId, msg: '销售单不存在或客户不匹配' }
		}
		targetSnapshot = computeSaleSnapshot(saleDoc)
	}

	await receipts.doc(receiptId).update({
		allocated_amount: fixMoney(Math.max(toNumber(receiptDoc.allocated_amount, 0) - amount, 0)),
		unallocated_amount: fixMoney(toNumber(receiptDoc.unallocated_amount, 0) + amount),
		updated_at: now
	})

	if (targetType === 'flow_settlement') {
		const nextAmountReceived = fix3(Math.max(toNumber(targetSnapshot.amount_received, 0) - amount, 0))
		const nextPaidTotal = fix3(nextAmountReceived + toNumber(targetSnapshot.receipt_rounding_amount, 0))
		await flowSettlements.doc(targetId).update({
			amount_received: nextAmountReceived,
			payment_status: resolvePaymentStatusByAmount(targetSnapshot.should_receive, nextPaidTotal, 3),
			updated_at: now
		})
	} else {
		const nextAmountReceived = fix2(Math.max(toNumber(targetSnapshot.amount_received, 0) - amount, 0))
		const nextPaidTotal = fix2(nextAmountReceived + toNumber(targetSnapshot.receipt_rounding_amount, 0))
		await sales.doc(targetId).update({
			amount_received: nextAmountReceived,
			payment_status: resolvePaymentStatusByAmount(targetSnapshot.should_receive_effective, nextPaidTotal),
			updated_at: now
		})
	}

	await allocations.doc(allocationId).remove()
	return {
		ok: true,
		allocation_id: allocationId,
		source_type: sourceType,
		customer_id: customerId,
		receipt_id: receiptId,
		target_type: targetType,
		target_id: targetId,
		amount
	}
}

async function repairAutoPrepayAllocationsV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'repairAutoPrepayAllocationsV1', requestId, REBUILD_ROLES)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const execute = Boolean(data && data.execute)
	const confirm = normalizeString(data && (data.confirm || data.confirm_text || data.confirmText))
	if (execute && confirm !== AUTO_PREPAY_REPAIR_CONFIRM_TEXT) {
		return {
			code: 400,
			msg: `执行修复必须传 confirm=${AUTO_PREPAY_REPAIR_CONFIRM_TEXT}`
		}
	}

	const maxRows = Math.min(Math.max(toNumber(data && (data.max_rows || data.maxRows), 100000), 1), 200000)
	const rows = await listAutoPrepayAllocationRows(maxRows)
	const preview = buildAutoPrepayRepairSummary(rows)
	const truncated = rows.length >= maxRows

	if (!execute) {
		await recordLog(
			user,
			'customer_auto_prepay_allocation_repair_preview_v1',
			{
				...preview,
				truncated
			},
			requestId
		)
		return {
			code: 0,
			msg: '自动预付款分配修复预览完成',
			data: {
				execute: false,
				truncated,
				confirm_text: AUTO_PREPAY_REPAIR_CONFIRM_TEXT,
				...preview
			}
		}
	}

	const now = Date.now()
	const affectedCustomerIds = new Set()
	const results = []
	let successCount = 0
	let skippedCount = 0
	let errorCount = 0
	let rollbackAmount = 0
	let saleRollbackAmount = 0
	let flowRollbackAmount = 0

	for (const row of rows) {
		try {
			const result = await rollbackAutoPrepayAllocationRow(row, now)
			if (!result.ok) {
				skippedCount += 1
				if (results.length < 50) results.push(result)
				continue
			}
			successCount += 1
			affectedCustomerIds.add(result.customer_id)
			rollbackAmount = fix3(rollbackAmount + toNumber(result.amount, 0))
			if (result.target_type === 'flow_settlement') {
				flowRollbackAmount = fix3(flowRollbackAmount + toNumber(result.amount, 0))
			} else {
				saleRollbackAmount = fix2(saleRollbackAmount + toNumber(result.amount, 0))
			}
			if (results.length < 50) results.push(result)
		} catch (err) {
			errorCount += 1
			if (results.length < 50) {
				results.push({
					ok: false,
					allocation_id: normalizeId(row && row._id),
					msg: normalizeString(err && err.message) || '回滚失败'
				})
			}
		}
	}

	let rebuiltCustomers = 0
	for (const customerId of affectedCustomerIds) {
		const balances = await rebuildCustomerBalances(customerId)
		if (balances) rebuiltCustomers += 1
	}

	const summary = {
		execute: true,
		truncated,
		total_rows: rows.length,
		success_count: successCount,
		skipped_count: skippedCount,
		error_count: errorCount,
		affected_customer_count: affectedCustomerIds.size,
		rebuilt_customer_count: rebuiltCustomers,
		rollback_amount: rollbackAmount,
		sale_rollback_amount: saleRollbackAmount,
		flow_rollback_amount: flowRollbackAmount
	}
	await recordLog(user, 'customer_auto_prepay_allocation_repair_execute_v1', summary, requestId)

	return {
		code: errorCount > 0 ? 207 : 0,
		msg: errorCount > 0 ? '自动预付款分配修复完成，部分失败' : '自动预付款分配修复完成',
		data: {
			...summary,
			results
		}
	}
}

async function refreshCustomerBalancesV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'refreshCustomerBalancesV1', requestId)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const customerId = normalizeId(data.customer_id || data.customerId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	const balances = await rebuildCustomerBalances(customerId)
	if (!balances) return { code: 404, msg: '客户不存在' }

	await recordLog(user, 'customer_refresh_balances_v1', { customer_id: customerId }, requestId)
	return { code: 0, msg: 'ok', data: balances }
}

async function getCustomerStatementV1(user, data, requestId = '') {
	void user
	const customerId = normalizeId(data.customer_id || data.customerId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }
	const summaryDateFrom = normalizeDate(
		data.summary_date_from
		|| data.summaryDateFrom
		|| data.date_from
		|| data.dateFrom
	)
	const summaryDateTo = normalizeDate(
		data.summary_date_to
		|| data.summaryDateTo
		|| data.date_to
		|| data.dateTo
	)
	if ((summaryDateFrom && !summaryDateTo) || (!summaryDateFrom && summaryDateTo)) {
		return { code: 400, msg: 'summary_date_from/summary_date_to 必须同时传入' }
	}
	if (summaryDateFrom && summaryDateTo && summaryDateFrom > summaryDateTo) {
		return { code: 400, msg: 'summary_date_from 不能晚于 summary_date_to' }
	}
	const summaryOnly = Boolean(data.summary_only || data.summaryOnly)
	const trace = createStatementTrace('getCustomerStatementV1', {
		requestId,
		customerId,
		dateFrom: summaryDateFrom,
		dateTo: summaryDateTo,
		summaryOnly
	})
	trace('customer_loaded')
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)
	const customerPayload = {
		_id: customer._id,
		name: customer.name,
		short_name: customer.short_name,
		phone: customer.phone,
		contact: customer.contact,
		default_price_unit: normalizeString(customer.default_price_unit) || 'kg',
		default_unit_price: toNumber(customer.default_unit_price, null)
	}

	const balances = await rebuildCustomerBalances(customerId, { persist: false })
	trace(summaryOnly ? 'balance_snapshot_loaded' : 'balances_rebuilt')
	let scopedSummary = null
	let scopedSalesDocs = []
	let scopedFlowDocs = []
	const hasScopedRange = Boolean(summaryDateFrom && summaryDateTo)
	if (hasScopedRange) {
		scopedSalesDocs = await listCustomerSales(customerId, { dateFrom: summaryDateFrom, dateTo: summaryDateTo })
		scopedFlowDocs = await listCustomerFlowSettlements(customerId, { dateFrom: summaryDateFrom, dateTo: summaryDateTo })
		const scopedOpeningDebtDocs = await listCustomerOpeningDebts(customerId, { dateFrom: summaryDateFrom, dateTo: summaryDateTo })
		const scopedReceipts = await listCustomerReceipts(customerId, { dateFrom: summaryDateFrom, dateTo: summaryDateTo })
		trace('scoped_docs_loaded', {
			sales: scopedSalesDocs.length,
			flowSettlements: scopedFlowDocs.length,
			openingDebts: scopedOpeningDebtDocs.length,
			receipts: scopedReceipts.length
		})
		const scoped = await buildBusinessSummaryFromTargets(customer, {
			salesDocs: scopedSalesDocs,
			flowDocs: scopedFlowDocs,
			openingDebtDocs: scopedOpeningDebtDocs,
			receiptDocs: scopedReceipts
		})
		trace('scoped_summary_built')
		const scopedReceivable = fixMoney(scoped.receivable_balance)
		const scopedPrepaySplit = scopedReceipts.reduce(
			(acc, row) => {
				const amount = Math.max(0, toNumber(row && row.unallocated_amount, 0))
				if (!(amount > 0)) return acc
				if (isOffsetCreditReceiptRow(row)) acc.offset += amount
				else if (isManualPrepayReceiptRow(row)) acc.prepay += amount
				else acc.unallocated += amount
				return acc
			},
			{ prepay: 0, offset: 0, unallocated: 0 }
		)
		const scopedPrepayOnly = fixMoney(scopedPrepaySplit.prepay)
		const scopedReceiptUnallocated = fixMoney(scopedPrepaySplit.unallocated)
		const scopedOffsetCredit = fixMoney(scopedPrepaySplit.offset)
		const scopedPrepay = fixMoney(scopedPrepayOnly + scopedReceiptUnallocated + scopedOffsetCredit)
		const scopedLastReceiptBizDate = scopedReceipts.reduce((maxDate, row) => {
			const amount = fixMoney(Math.max(toNumber(row && row.amount, 0), 0))
			if (!(amount > 0) || !isCashReceipt(row)) return maxDate
			const bizDate = normalizeDate(row && row.biz_date)
			if (!bizDate) return maxDate
			if (!maxDate || bizDate > maxDate) return bizDate
			return maxDate
		}, '')
		let scopedLastReceiptAt = parseBizDateToTimestamp(scopedLastReceiptBizDate)
		if (!(Number.isFinite(scopedLastReceiptAt) && scopedLastReceiptAt > 0)) {
			scopedLastReceiptAt = scopedReceipts.reduce(
				(maxValue, row) => {
					const amount = fixMoney(Math.max(toNumber(row && row.amount, 0), 0))
					if (!(amount > 0) || !isCashReceipt(row)) return maxValue
					return Math.max(maxValue, toNumber(row && row.created_at, 0))
				},
				0
			) || null
		}
		scopedSummary = {
			date_from: summaryDateFrom,
			date_to: summaryDateTo,
			receivable_balance: scopedReceivable,
			prepay_balance: scopedPrepay,
			prepay_manual_balance: scopedPrepayOnly,
			receipt_unallocated_balance: scopedReceiptUnallocated,
			offset_credit_balance: scopedOffsetCredit,
			net_balance: fixMoney(scopedReceivable - scopedPrepay),
			should_receive_total: fixMoney(scoped.should_receive_total),
			amount_received_total: fixMoney(scoped.amount_received_total),
			last_receipt_at: scopedLastReceiptAt
		}
	}
	if (summaryOnly) {
		trace('done')
		return {
			code: 0,
			data: {
				customer: customerPayload,
				summary: balances || {
					receivable_balance: 0,
					prepay_balance: 0,
					prepay_manual_balance: 0,
					receipt_unallocated_balance: 0,
					offset_credit_balance: 0,
					net_balance: 0,
					should_receive_total: 0,
					amount_received_total: 0,
					last_receipt_at: null
				},
				summary_scope: scopedSummary,
				recent_sales: [],
				recent_receipts: [],
				recent_flow_settlements: [],
				recent_opening_debts: [],
				recent_other_fees: []
			}
		}
	}
	const salesDocs = await listCustomerSales(customerId)
	const flowDocs = await listCustomerFlowSettlements(customerId)
	const openingDebtDocs = await listCustomerOpeningDebts(customerId)
	trace('full_docs_loaded', {
		sales: salesDocs.length,
		flowSettlements: flowDocs.length,
		openingDebts: openingDebtDocs.length
	})
	const saleDepositBalanceSnapshotMap = buildSaleDepositBalanceSnapshotMapByDelivery(salesDocs, 20)
	let saleRows = salesDocs
		.map((doc) => {
			const snapshot = computeSaleSnapshot(doc)
			const saleId = normalizeId(doc && doc._id)
			const outBottleNos = collectBottleNosFromRows(doc && doc.out_items)
			const backBottleNos = collectBottleNosFromRows(doc && doc.back_items)
			const depositSnapshot = saleDepositBalanceSnapshotMap.get(saleId) || {
				count: 0,
				bottles_preview: [],
				bottles_truncated: false
			}
			return {
				_id: saleId,
				date: normalizeString(doc.date),
				customer_id: normalizeId(doc.customer_id),
				customer_name: normalizeString(doc.customer_name),
				delivery_customer_id: resolveSaleDeliveryCustomerId(doc),
				delivery_customer_name: resolveSaleDeliveryCustomerName(doc),
				biz_mode: normalizeString(doc.biz_mode) || 'bottle',
				should_receive: snapshot.should_receive,
				should_receive_effective: snapshot.should_receive_effective,
				amount_received: snapshot.amount_received,
				receipt_rounding_amount: snapshot.receipt_rounding_amount,
				outstanding: snapshot.outstanding,
				payment_status: normalizeString(doc.payment_status) || snapshot.payment_status,
				remark: normalizeString(doc.remark),
				out_bottle_count: outBottleNos.length,
				back_bottle_count: backBottleNos.length,
				out_bottles_preview: outBottleNos.slice(0, 20),
				out_bottles_truncated: outBottleNos.length > 20,
				back_bottles_preview: backBottleNos.slice(0, 20),
				back_bottles_truncated: backBottleNos.length > 20,
				deposit_bottle_count: countBottleNosFromRows(doc && doc.deposit_rows),
				deposit_balance_count: toNumber(depositSnapshot.count, 0),
				deposit_balance_bottles_preview: Array.isArray(depositSnapshot.bottles_preview)
					? depositSnapshot.bottles_preview
					: [],
				deposit_balance_bottles_truncated: Boolean(depositSnapshot.bottles_truncated)
			}
		})
		.sort((a, b) => {
			if (a.date !== b.date) return a.date < b.date ? 1 : -1
			return a._id < b._id ? 1 : -1
		})
	const recentSaleIds = saleRows
		.slice(0, 100)
		.map((row) => normalizeId(row && row._id))
		.filter(Boolean)
	const scopedOutstandingSaleIds = (hasScopedRange ? scopedSalesDocs : salesDocs)
		.filter((doc) => computeSaleSnapshot(doc).outstanding > 0)
		.map((doc) => normalizeId(doc && doc._id))
		.filter(Boolean)
	const saleOffsetLookupIds = Array.from(new Set([...recentSaleIds, ...scopedOutstandingSaleIds]))
	const saleTargetAllocRows = saleOffsetLookupIds.length
		? await listCustomerAccountingAllocationsByTargets(
			customerId,
			saleOffsetLookupIds.map((saleId) => ({ target_type: 'sale', target_id: saleId })),
			5000
		)
		: []
	const saleAllocationMaps = buildTargetReceiptAllocationMaps(saleTargetAllocRows, moneyScale)
	const saleOffsetSummaryMap = buildSaleOffsetSummaryMap(saleTargetAllocRows)
	const saleOffsetTargetSummaryMap = await getSaleOffsetTargetSummaryMap(
		customerId,
		saleOffsetLookupIds,
		{ salesDocs, flowDocs, openingDebtDocs }
	)
	trace('sale_allocation_summary_loaded', {
		targets: saleOffsetLookupIds.length,
		allocations: saleTargetAllocRows.length
	})
	saleRows = saleRows.map((row) => {
		const saleId = normalizeId(row && row._id)
		const saleKey = `sale:${saleId}`
		const summary = saleOffsetSummaryMap.get(saleId) || { offset_applied_amount: 0, offset_sources: [] }
		const targetSummary = saleOffsetTargetSummaryMap.get(saleId) || { offset_target_amount: 0, offset_targets: [] }
		const postedAmount = fix2(toNumber(row && row.amount_received, 0))
		const receiptAllocatedAmount = fix2(toNumber(saleAllocationMaps.receiptMap.get(saleKey), 0))
		const offsetAmount = fix2(toNumber(saleAllocationMaps.offsetMap.get(saleKey), toNumber(summary && summary.offset_applied_amount, 0)))
		const allocationAppliedAmount = fix2(receiptAllocatedAmount + offsetAmount)
		const manualAmount = postedAmount < 0
			? postedAmount
			: fix2(Math.max(postedAmount - allocationAppliedAmount, 0))
		return {
			...row,
			posted_amount_received: postedAmount,
			receipt_allocated_amount: receiptAllocatedAmount,
			receipt_allocation_amount: receiptAllocatedAmount,
			allocation_applied_amount: allocationAppliedAmount,
			offset_applied_amount: offsetAmount,
			manual_amount_received: manualAmount,
			offset_sources: Array.isArray(summary && summary.offset_sources)
				? summary.offset_sources.map((item) => ({
					date: normalizeDate(item && item.date),
					amount: fix2(toNumber(item && item.amount, 0))
				}))
				: [],
			offset_target_amount: fix2(toNumber(targetSummary && targetSummary.offset_target_amount, 0)),
			offset_targets: Array.isArray(targetSummary && targetSummary.offset_targets)
				? targetSummary.offset_targets.map((item) => ({
					date: normalizeDate(item && item.date),
					amount: fix2(toNumber(item && item.amount, 0))
				}))
				: []
		}
	})
	const scopedOutstandingSaleIdSet = new Set(scopedOutstandingSaleIds)
	const netDebtSourceSales = saleRows
		.filter((row) => scopedOutstandingSaleIdSet.has(normalizeId(row && row._id)))
		.slice(0, 200)

	const cachedReceipts = statementReads.rows(customerId, 'receipts', row => row.status === 'posted', ['biz_date', 'created_at'])
	const receiptRes = cachedReceipts ? { data: cachedReceipts.reverse().slice(0, 20) } : await receipts
		.where({ customer_id: customerId, status: 'posted' })
		.orderBy('biz_date', 'desc')
		.orderBy('created_at', 'desc')
		.limit(20)
		.get()
	const receiptRows = Array.isArray(receiptRes.data) ? receiptRes.data : []
	const recentReceiptIds = receiptRows
		.map((row) => normalizeId(row && row._id))
		.filter(Boolean)
	const recentReceiptAllocationRows = await listAllocationsByReceiptIds(customerId, recentReceiptIds, 5000)
	const recentReceiptAllocationMap = new Map()
	for (const alloc of recentReceiptAllocationRows) {
		const receiptId = normalizeId(alloc && alloc.receipt_id)
		if (!receiptId) continue
		const list = recentReceiptAllocationMap.get(receiptId) || []
		list.push(alloc)
		recentReceiptAllocationMap.set(receiptId, list)
	}
	const recentReceipts = receiptRows.map((row) => {
		const receiptId = normalizeId(row && row._id)
		const targetRows = buildAllocationTargetSummaryRows(
			recentReceiptAllocationMap.get(receiptId) || [],
			moneyScale
		)
		const targetDates = Array.from(
			new Set(
				targetRows
					.map((item) => normalizeDate(item && item.target_date))
					.filter(Boolean)
			)
		).sort((a, b) => (a === b ? 0 : a < b ? -1 : 1))
		return {
			_id: receiptId,
			biz_date: normalizeString(row.biz_date),
			amount: fixMoney(toNumber(row.amount, 0)),
			rounding_amount: fixMoney(toNumber(row.rounding_amount, 0)),
			allocated_amount: fixMoney(toNumber(row.allocated_amount, 0)),
			rounding_allocated_amount: fixMoney(toNumber(row.rounding_allocated_amount, 0)),
			unallocated_amount: fixMoney(toNumber(row.unallocated_amount, 0)),
			payment_method: normalizePaymentMethod(row.payment_method, 'paid'),
			source_type: normalizeString(row.source_type),
			source_id: normalizeId(row.source_id),
			intake_id: normalizeId(row.intake_id),
			purpose: normalizeString(row.purpose) || 'unspecified',
			proof_images_count: Math.max(0, Math.floor(toNumber(row.proof_images_count, Array.isArray(row.proof_images) ? row.proof_images.length : 0))),
			created_by_name: normalizeString(row.created_by_name),
			entry_kind: normalizeEntryKind(row.entry_kind, normalizeString(row.source_type).includes('offset') ? 'offset_credit' : 'prepay'),
			allocation_mode: normalizeAllocationMode(row.allocation_mode, 'period'),
			allocation_start_date: normalizeDate(row.allocation_start_date),
			allocation_end_date: normalizeDate(row.allocation_end_date),
			allocation_target_date_start: targetDates[0] || '',
			allocation_target_date_end: targetDates[targetDates.length - 1] || '',
			allocation_target_date_count: targetDates.length,
			allocation_targets: normalizeAllocationTargets(row.allocation_targets),
			note: normalizeString(row.note),
			created_at: toNumber(row.created_at, 0)
		}
	})
	const recentFlowSettlements = flowDocs
		.map((doc) => {
			const snapshot = computeFlowSettlementSnapshot(doc)
			return {
				_id: normalizeId(doc._id),
				biz_date: normalizeString(doc.biz_date),
				flow_index_prev: toNumber(doc.flow_index_prev, null),
				flow_index_curr: toNumber(doc.flow_index_curr, null),
				flow_volume_m3: toNumber(doc.flow_volume_m3, null),
				flow_theory_ratio: toNumber(doc.flow_theory_ratio, null),
				theory_weight_kg: toNumber(doc.theory_weight_kg, null),
				actual_weight_kg: toNumber(doc.actual_weight_kg, null),
				loss_weight_kg: toNumber(doc.loss_weight_kg, null),
				should_receive: snapshot.should_receive,
				amount_received: snapshot.amount_received,
				receipt_rounding_amount: snapshot.receipt_rounding_amount,
				outstanding: snapshot.outstanding,
				payment_status: snapshot.payment_status,
				note: normalizeString(doc.note),
				created_at: toNumber(doc.created_at, 0)
			}
		})
		.sort((a, b) => {
			if (a.biz_date !== b.biz_date) return a.biz_date < b.biz_date ? 1 : -1
			return a.created_at < b.created_at ? 1 : -1
		})
	const netDebtSourceFlowSettlements = (hasScopedRange ? scopedFlowDocs : flowDocs)
		.map((doc) => {
			const snapshot = computeFlowSettlementSnapshot(doc)
			return {
				_id: normalizeId(doc._id),
				biz_date: normalizeString(doc.biz_date),
				flow_index_prev: toNumber(doc.flow_index_prev, null),
				flow_index_curr: toNumber(doc.flow_index_curr, null),
				flow_volume_m3: toNumber(doc.flow_volume_m3, null),
				flow_theory_ratio: toNumber(doc.flow_theory_ratio, null),
				theory_weight_kg: toNumber(doc.theory_weight_kg, null),
				actual_weight_kg: toNumber(doc.actual_weight_kg, null),
				loss_weight_kg: toNumber(doc.loss_weight_kg, null),
				should_receive: snapshot.should_receive,
				amount_received: snapshot.amount_received,
				receipt_rounding_amount: snapshot.receipt_rounding_amount,
				outstanding: snapshot.outstanding,
				payment_status: snapshot.payment_status,
				note: normalizeString(doc.note),
				created_at: toNumber(doc.created_at, 0)
			}
		})
		.filter((row) => toNumber(row && row.outstanding, 0) > 0)
		.sort((a, b) => {
			if (a.biz_date !== b.biz_date) return a.biz_date < b.biz_date ? 1 : -1
			return a.created_at < b.created_at ? 1 : -1
		})
		.slice(0, 200)
	const recentOpeningDebts = openingDebtDocs
		.filter((doc) => resolveOpeningDebtEntryType(doc) === 'opening_debt')
		.map((doc) => {
			const snapshot = computeOpeningDebtSnapshot(doc, moneyScale)
			return {
				_id: normalizeId(doc._id),
				biz_date: normalizeString(doc.biz_date),
				amount: snapshot.amount,
				rounding_amount: snapshot.rounding_amount,
				should_receive_effective: snapshot.should_receive_effective,
				amount_received: snapshot.amount_received,
				receipt_rounding_amount: snapshot.receipt_rounding_amount,
				outstanding: snapshot.outstanding,
				payment_status: snapshot.payment_status,
				note: normalizeString(doc.note),
				created_at: toNumber(doc.created_at, 0)
			}
		})
		.sort((a, b) => {
			if (a.biz_date !== b.biz_date) return a.biz_date < b.biz_date ? 1 : -1
			return a.created_at < b.created_at ? 1 : -1
		})
	const recentOtherFees = openingDebtDocs
		.filter((doc) => resolveOpeningDebtEntryType(doc) === 'other_fee')
		.map((doc) => {
			const snapshot = computeOpeningDebtSnapshot(doc, moneyScale)
			return {
				_id: normalizeId(doc._id),
				biz_date: normalizeString(doc.biz_date),
				amount: snapshot.amount,
				rounding_amount: snapshot.rounding_amount,
				should_receive_effective: snapshot.should_receive_effective,
				amount_received: snapshot.amount_received,
				receipt_rounding_amount: snapshot.receipt_rounding_amount,
				outstanding: snapshot.outstanding,
				payment_status: snapshot.payment_status,
				note: normalizeString(doc.note),
				created_at: toNumber(doc.created_at, 0)
			}
		})
		.sort((a, b) => {
			if (a.biz_date !== b.biz_date) return a.biz_date < b.biz_date ? 1 : -1
			return a.created_at < b.created_at ? 1 : -1
		})

	trace('done', {
		recentSales: saleRows.length,
		recentReceipts: recentReceipts.length,
		recentFlowSettlements: recentFlowSettlements.length,
		recentOpeningDebts: recentOpeningDebts.length,
		recentOtherFees: recentOtherFees.length
	})

	return {
		code: 0,
		data: {
			customer: customerPayload,
			summary: balances || {
				receivable_balance: 0,
				prepay_balance: 0,
				prepay_manual_balance: 0,
				receipt_unallocated_balance: 0,
				offset_credit_balance: 0,
				net_balance: 0,
				should_receive_total: 0,
				amount_received_total: 0,
				last_receipt_at: null
			},
			summary_scope: scopedSummary,
			recent_sales: saleRows.slice(0, 100),
			net_debt_source_sales: netDebtSourceSales,
			recent_receipts: recentReceipts,
			recent_flow_settlements: recentFlowSettlements.slice(0, 20),
			net_debt_source_flow_settlements: netDebtSourceFlowSettlements,
			recent_opening_debts: recentOpeningDebts.slice(0, 20),
			recent_other_fees: recentOtherFees.slice(0, 20)
		}
	}
}

async function listCustomerStatementRowsV1(user, data, requestId = '') {
	void user
	const customerId = normalizeId(data.customer_id || data.customerId)
	if (!customerId) return { code: 400, msg: 'customer_id 必填' }
	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 404, msg: '客户不存在' }
	const dateFrom = normalizeDate(data.date_from || data.dateFrom)
	const dateTo = normalizeDate(data.date_to || data.dateTo)
	const trace = createStatementTrace('listCustomerStatementRowsV1', {
		requestId,
		customerId,
		dateFrom,
		dateTo
	})
	trace('customer_loaded')
	const moneyScale = resolveCustomerMoneyScale(customer)
	const fixMoney = (value) => fixByScale(value, moneyScale)

	const page = Math.max(toNumber(data.page, 1), 1)
	const pageSize = Math.min(Math.max(toNumber(data.pageSize, 50), 1), 200)

	const salesDocs = await listCustomerSales(customerId, { dateFrom, dateTo })
	const flowDocs = await listCustomerFlowSettlements(customerId, { dateFrom, dateTo })
	const openingDebtDocs = await listCustomerOpeningDebts(customerId, { dateFrom, dateTo })
	trace('target_docs_loaded', {
		sales: salesDocs.length,
		flowSettlements: flowDocs.length,
		openingDebts: openingDebtDocs.length
	})
	const saleRows = salesDocs.map((doc) => {
		const snapshot = computeSaleSnapshot(doc)
		return {
			row_type: 'sale',
			row_id: normalizeId(doc._id),
			biz_date: normalizeString(doc.date),
			created_at: toNumber(doc.created_at, 0),
			sale_id: normalizeId(doc._id),
			receipt_id: '',
			amount: snapshot.should_receive,
			amount_received: snapshot.amount_received,
			receipt_rounding_amount: snapshot.receipt_rounding_amount,
			outstanding: snapshot.outstanding,
			note: normalizeString(doc.remark),
			meta: {
				biz_mode: normalizeString(doc.biz_mode) || 'bottle',
				payment_status: normalizeString(doc.payment_status) || snapshot.payment_status,
				customer_id: normalizeId(doc.customer_id),
				customer_name: normalizeString(doc.customer_name),
				delivery_customer_id: resolveSaleDeliveryCustomerId(doc),
				delivery_customer_name: resolveSaleDeliveryCustomerName(doc)
			}
		}
	})

	const receiptWhereParts = [{ customer_id: customerId, status: 'posted' }]
	if (dateFrom) receiptWhereParts.push({ biz_date: dbCmd.gte(dateFrom) })
	if (dateTo) receiptWhereParts.push({ biz_date: dbCmd.lte(dateTo) })
	const receiptWhere = receiptWhereParts.length === 1 ? receiptWhereParts[0] : dbCmd.and(receiptWhereParts)

	const receiptRes = { data: statementReads.rows(customerId, 'receipts', row => row.status === 'posted' && (!dateFrom || row.biz_date >= dateFrom) && (!dateTo || row.biz_date <= dateTo), ['biz_date', 'created_at']) || await readComplete(receipts, receiptWhere, { command: dbCmd, source: 'receipts', sort: ['biz_date', 'created_at'] }) }
	trace('receipts_loaded', {
		receipts: Array.isArray(receiptRes.data) ? receiptRes.data.length : 0
	})
	const receiptRows = (Array.isArray(receiptRes.data) ? receiptRes.data : []).map((row) => ({
		row_type: 'receipt',
		row_id: normalizeId(row._id),
		biz_date: normalizeString(row.biz_date),
		created_at: toNumber(row.created_at, 0),
		sale_id: '',
		receipt_id: normalizeId(row._id),
		amount: fixMoney(toNumber(row.amount, 0)),
		rounding_amount: fixMoney(toNumber(row.rounding_amount, 0)),
		allocated_amount: fixMoney(toNumber(row.allocated_amount, 0)),
		rounding_allocated_amount: fixMoney(toNumber(row.rounding_allocated_amount, 0)),
		prepay_delta: fixMoney(toNumber(row.unallocated_amount, 0)),
		note: normalizeString(row.note),
		meta: {
			source_type: normalizeString(row.source_type),
			entry_kind: normalizeEntryKind(row.entry_kind, normalizeString(row.source_type).includes('offset') ? 'offset_credit' : 'prepay'),
			payment_method: normalizePaymentMethod(row.payment_method, 'paid'),
			allocation_mode: normalizeAllocationMode(row.allocation_mode, 'period'),
			allocation_start_date: normalizeDate(row.allocation_start_date),
			allocation_end_date: normalizeDate(row.allocation_end_date),
			allocation_targets: normalizeAllocationTargets(row.allocation_targets)
		}
	}))

	const allocWhereParts = [{ customer_id: customerId }]
	if (dateFrom) allocWhereParts.push({ biz_date: dbCmd.gte(dateFrom) })
	if (dateTo) allocWhereParts.push({ biz_date: dbCmd.lte(dateTo) })
	const allocWhere = allocWhereParts.length === 1 ? allocWhereParts[0] : dbCmd.and(allocWhereParts)

	const allocRes = { data: statementReads.rows(customerId, 'allocations', row => (!dateFrom || row.biz_date >= dateFrom) && (!dateTo || row.biz_date <= dateTo), ['biz_date', 'created_at']) || await readComplete(allocations, allocWhere, { command: dbCmd, source: 'allocations', sort: ['biz_date', 'created_at'] }) }
	trace('allocations_loaded', {
		allocations: Array.isArray(allocRes.data) ? allocRes.data.length : 0
	})
	const allocRows = (Array.isArray(allocRes.data) ? allocRes.data : [])
		.filter((row) => !row.status || row.status === 'posted')
		.map((row) => ({
		row_type: 'allocation',
		row_id: normalizeId(row._id),
		biz_date: normalizeString(row.biz_date),
		created_at: toNumber(row.created_at, 0),
		sale_id: normalizeId(row.sale_id),
		receipt_id: normalizeId(row.receipt_id),
		amount: fixMoney(toNumber(row.allocate_amount, 0)),
		note: normalizeString(row.note),
		meta: {
			allocate_kind: normalizeAllocateKind(row && row.allocate_kind, 'receipt'),
			sale_date: normalizeString(row.sale_date),
			source_type: normalizeString(row.source_type),
			target_type: normalizeReceivableTargetType(row.target_type),
			target_id: normalizeId(row.target_id || row.sale_id),
			target_title: normalizeString(row.target_title),
			allocation_mode: normalizeAllocationMode(row.allocation_mode, 'period'),
			allocation_start_date: normalizeDate(row.allocation_start_date),
			allocation_end_date: normalizeDate(row.allocation_end_date),
			allocation_targets: normalizeAllocationTargets(row.allocation_targets)
		}
	}))
	const flowRows = flowDocs.map((doc) => {
		const snapshot = computeFlowSettlementSnapshot(doc)
		return {
			row_type: 'flow_settlement',
			row_id: normalizeId(doc._id),
			biz_date: normalizeString(doc.biz_date),
			created_at: toNumber(doc.created_at, 0),
			sale_id: '',
			receipt_id: '',
			amount: snapshot.should_receive,
			amount_received: snapshot.amount_received,
			receipt_rounding_amount: snapshot.receipt_rounding_amount,
			outstanding: snapshot.outstanding,
			note: normalizeString(doc.note),
			meta: {
				payment_status: snapshot.payment_status,
				flow_volume_m3: toNumber(doc.flow_volume_m3, null),
				loss_weight_kg: toNumber(doc.loss_weight_kg, null)
			}
		}
	})
	const openingDebtRows = openingDebtDocs.map((doc) => {
		const snapshot = computeOpeningDebtSnapshot(doc, moneyScale)
		const entryType = resolveOpeningDebtEntryType(doc)
		return {
			row_type: isCustomerAdjustment(doc) ? doc.adjustment_kind : entryType,
			row_id: normalizeId(doc._id),
			biz_date: normalizeString(doc.biz_date),
			created_at: toNumber(doc.created_at, 0),
			sale_id: normalizeId(doc._id),
			receipt_id: '',
			amount: snapshot.amount,
			rounding_amount: snapshot.rounding_amount,
			should_receive_effective: snapshot.should_receive_effective,
			amount_received: snapshot.amount_received,
			receipt_rounding_amount: snapshot.receipt_rounding_amount,
			outstanding: snapshot.outstanding,
			note: normalizeString(doc.note),
			meta: {
				payment_status: snapshot.payment_status,
				entry_type: entryType,
				adjustment_kind: doc.adjustment_kind, adjustment_source: doc.adjustment_source,
				adjustment_evidence: doc.adjustment_evidence, adjustment_operation_id: doc.adjustment_operation_id,
				created_by_name: doc.created_by_name,
				rounding_amount: snapshot.rounding_amount,
				should_receive_effective: snapshot.should_receive_effective
			}
		}
	})

	const rows = [...saleRows, ...flowRows, ...openingDebtRows, ...receiptRows, ...allocRows]
		.filter(row => !normalizeString(data.row_type) || row.row_type === normalizeString(data.row_type)).sort((a, b) => {
		if (a.biz_date !== b.biz_date) return a.biz_date < b.biz_date ? 1 : -1
		if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1
		return a.row_id < b.row_id ? 1 : -1
	})

	const total = rows.length
	const start = (page - 1) * pageSize
	const end = start + pageSize
	const dataRows = rows.slice(start, end)
	const hasMore = end < total

	trace('done', {
		total,
		page,
		pageSize,
		returned: dataRows.length
	})

	return {
		code: 0,
		data: dataRows,
		total,
		paging: {
			page,
			pageSize,
			total,
			hasMore
		}
	}
}

async function rebuildOpeningBalancesV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'rebuildOpeningBalancesV1', requestId, REBUILD_ROLES)
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const execute = Boolean(data.execute)
	const sourceCustomers = await readComplete(customers, {}, { command: dbCmd, field: { name: true }, source: 'opening_rebuild_customers' })
	const snapshots = []
	// Resolve every customer before the first write. Preview must remain strictly read-only.
	for (const row of sourceCustomers) {
		const balances = await rebuildCustomerBalances(row._id, { persist: false })
		if (balances) snapshots.push(balances)
	}
	const total = sourceCustomers.length
	let updated = 0
	const samples = snapshots.slice(0, 20)
	if (execute) {
		for (const snapshot of snapshots) {
			const { customer_id, customer_name, ...balances } = snapshot
			await customers.doc(customer_id).update({ ...balances, updated_at: Date.now() })
			updated += 1
		}
	}

	if (execute) await recordLog(
		user,
		'customer_opening_rebuild_v1',
		{ execute, total, updated },
		requestId
	)

	return {
		code: 0,
		msg: execute ? '期初余额迁移已执行' : '期初余额迁移预览完成',
		data: {
			execute,
			total,
			updated,
			samples
		}
	}
}

function isCollectionMissingError(err) {
	const text = normalizeString((err && err.message) || err).toLowerCase()
	return text.includes('not found collection') || text.includes('collection not found')
}

async function findCustomerByExactName(name) {
	const normalizedName = normalizeString(name)
	if (!normalizedName) return null
	const res = await customers.where({ name: normalizedName }).limit(2).get()
	const rows = Array.isArray(res.data) ? res.data : []
	if (rows.length !== 1) return { error: rows.length > 1 ? '客户名称不唯一' : '客户不存在', rows }
	return rows[0]
}

async function countCollectionRows(collection, where) {
	try {
		const res = await collection.where(where).count()
		return { count: Number(res.total || 0), missing: false }
	} catch (err) {
		if (isCollectionMissingError(err)) return { count: 0, missing: true }
		throw err
	}
}

async function updateCollectionRows(collection, where, patch) {
	try {
		const res = await collection.where(where).update(patch)
		return Number(res.updated || res.modified || res.result?.updated || 0)
	} catch (err) {
		if (isCollectionMissingError(err)) return 0
		throw err
	}
}

async function migrateCollectionTaskRows({
	fromCustomerId,
	toCustomerId,
	toCustomerName,
	execute = false,
	now = Date.now()
}) {
	const summary = await summarizeRows(collectionTasks, { customer_id: fromCustomerId }, [
		'amount_should',
		'amount_received',
		'amount_unpaid'
	])
	if (summary.missing || summary.count <= 0) return { ...summary, updated: 0, conflicts: [] }
	const rowsRes = await collectionTasks
		.where({ customer_id: fromCustomerId })
		.field({ _id: true, date_from: true, date_to: true, range_key: true })
		.limit(5000)
		.get()
	const rows = Array.isArray(rowsRes.data) ? rowsRes.data : []
	const conflicts = []
	let updated = 0
	for (const row of rows) {
		const taskId = normalizeId(row && row._id)
		const dateFrom = normalizeDate(row && row.date_from)
		const dateTo = normalizeDate(row && row.date_to)
		const nextRangeKey = `${toCustomerId || toCustomerName}|${dateFrom}|${dateTo}`
		const conflictRes = await collectionTasks.where({ range_key: nextRangeKey }).limit(1).get()
		const conflict = (conflictRes.data && conflictRes.data[0]) || null
		if (conflict && normalizeId(conflict._id) !== taskId) {
			conflicts.push({
				task_id: taskId,
				existing_task_id: normalizeId(conflict._id),
				range_key: nextRangeKey
			})
			continue
		}
		if (!execute) continue
		await collectionTasks.doc(taskId).update({
			customer_id: toCustomerId,
			customer_name: toCustomerName,
			range_key: nextRangeKey,
			updated_at: now
		})
		updated += 1
	}
	return { ...summary, updated, conflicts }
}

async function summarizeRows(collection, where, fields = []) {
	const countRes = await countCollectionRows(collection, where)
	if (countRes.missing || countRes.count <= 0) return { count: countRes.count, sums: {}, missing: countRes.missing }
	const sums = {}
	fields.forEach((field) => {
		sums[field] = 0
	})
	let page = 1
	const pageSize = 500
	let guard = 0
	while (guard < 200) {
		let query = collection.where(where).skip((page - 1) * pageSize).limit(pageSize)
		if (fields.length) {
			const fieldMap = fields.reduce((acc, field) => {
				acc[field] = true
				return acc
			}, {})
			query = query.field(fieldMap)
		}
		const res = await query.get()
		const rows = Array.isArray(res.data) ? res.data : []
		if (!rows.length) break
		rows.forEach((row) => {
			fields.forEach((field) => {
				sums[field] = fix2(toNumber(sums[field], 0) + toNumber(row && row[field], 0))
			})
		})
		if (rows.length < pageSize) break
		page += 1
		guard += 1
	}
	return { count: countRes.count, sums, missing: false }
}

async function migrateTushanCakeSettlementSitesV1(user, data, requestId) {
	const auth = await ensureWritePermission(user, 'migrateTushanCakeSettlementSitesV1', requestId, ['superadmin'])
	if (!auth.ok) return { code: auth.code, msg: auth.msg }

	const execute = Boolean(data.execute)
	const settlementName = normalizeString(data.settlement_name || data.settlementName || '土山蛋糕')
	const deliverySiteName = normalizeString(data.delivery_site_name || data.deliverySiteName || '土山蛋糕西厂')
	const settlementCustomer = await findCustomerByExactName(settlementName)
	if (!settlementCustomer || settlementCustomer.error) {
		return { code: 400, msg: `结算客户异常：${settlementCustomer?.error || '客户不存在'}` }
	}
	const deliveryCustomer = await findCustomerByExactName(deliverySiteName)
	if (!deliveryCustomer || deliveryCustomer.error) {
		return { code: 400, msg: `送达地点异常：${deliveryCustomer?.error || '客户不存在'}` }
	}

	const settlementId = normalizeId(settlementCustomer._id)
	const deliveryId = normalizeId(deliveryCustomer._id)
	if (!settlementId || !deliveryId || settlementId === deliveryId) {
		return { code: 400, msg: '结算客户与送达地点必须是两个明确客户档案' }
	}

	const salesMainMissingDeliveryWhere = dbCmd.and([
		{ customer_id: settlementId },
		{ delivery_customer_id: dbCmd.in([null, '']) }
	])
	const salesDeliveryLegacyWhere = { customer_id: deliveryId }
	const salesDeliveryMigratedWhere = dbCmd.and([
		{ customer_id: settlementId },
		{ delivery_customer_id: deliveryId }
	])
	const accountingCollections = [
		{ key: 'receipts', collection: receipts, fields: ['amount', 'allocated_amount', 'unallocated_amount', 'rounding_amount'], touch: true },
		{ key: 'allocations', collection: allocations, fields: ['allocate_amount'], touch: false },
		{ key: 'receipt_adjustments', collection: receiptAdjustments, fields: [], touch: false },
		{ key: 'flow_settlements', collection: flowSettlements, fields: ['should_receive', 'amount_received'], touch: true },
		{ key: 'opening_debts_and_other_fees', collection: openingDebts, fields: ['amount', 'amount_received'], touch: true },
		{ key: 'collection_followups', collection: collectionFollowups, fields: ['amount_collected'], touch: false }
	]

	const summaries = {
		customers: {
			settlement: { _id: settlementId, name: normalizeString(settlementCustomer.name) },
			delivery_site: { _id: deliveryId, name: normalizeString(deliveryCustomer.name) }
		},
		sales: {
			main_missing_delivery: await summarizeRows(sales, salesMainMissingDeliveryWhere, ['amount_received']),
			delivery_legacy_to_merge: await summarizeRows(sales, salesDeliveryLegacyWhere, ['amount_received']),
			delivery_already_migrated: await summarizeRows(sales, salesDeliveryMigratedWhere, ['amount_received'])
		},
		accounting: {}
	}
	for (const item of accountingCollections) {
		summaries.accounting[item.key] = await summarizeRows(item.collection, { customer_id: deliveryId }, item.fields)
	}
	summaries.accounting.collection_tasks = await migrateCollectionTaskRows({
		fromCustomerId: deliveryId,
		toCustomerId: settlementId,
		toCustomerName: normalizeString(settlementCustomer.name),
		execute: false
	})

	const updates = {}
	if (execute) {
		const now = Date.now()
		updates.main_customer_relation = await customers.doc(settlementId).update({
			settlement_customer_id: '',
			settlement_customer_name: '',
			updated_at: now
		})
		updates.delivery_customer_relation = await customers.doc(deliveryId).update({
			settlement_customer_id: settlementId,
			settlement_customer_name: normalizeString(settlementCustomer.name),
			updated_at: now
		})
		updates.sales_main_delivery = await updateCollectionRows(sales, salesMainMissingDeliveryWhere, {
			delivery_customer_id: settlementId,
			delivery_customer_name: normalizeString(settlementCustomer.name),
			updated_at: now
		})
		updates.sales_delivery_merge = await updateCollectionRows(sales, salesDeliveryLegacyWhere, {
			customer_id: settlementId,
			customer_name: normalizeString(settlementCustomer.name),
			delivery_customer_id: deliveryId,
			delivery_customer_name: normalizeString(deliveryCustomer.name),
			updated_at: now
		})
		for (const item of accountingCollections) {
			const patch = {
				customer_id: settlementId,
				customer_name: normalizeString(settlementCustomer.name)
			}
			if (item.touch) patch.updated_at = now
			updates[item.key] = await updateCollectionRows(item.collection, { customer_id: deliveryId }, patch)
		}
		updates.collection_tasks = await migrateCollectionTaskRows({
			fromCustomerId: deliveryId,
			toCustomerId: settlementId,
			toCustomerName: normalizeString(settlementCustomer.name),
			execute: true,
			now
		})
		updates.rebuild_balances = {
			settlement: await rebuildCustomerBalances(settlementId),
			delivery_site: await rebuildCustomerBalances(deliveryId)
		}
	}

	await recordLog(
		user,
		'tushan_cake_settlement_sites_migration_v1',
		{
			execute,
			settlement_id: settlementId,
			delivery_site_id: deliveryId,
			summaries,
			updates
		},
		requestId
	)

	return {
		code: 0,
		msg: execute ? '土山蛋糕结算关系迁移已执行' : '土山蛋糕结算关系迁移预览完成',
		data: {
			execute,
			boundary_note: '气瓶当前位置与 crm_bottle_movements 不迁移，仍保留具体送达地点。',
			summaries,
			updates
		}
	}
}

// Raw evidence deliberately bypasses receivable calculation: unresolved sources must
// remain auditable. Only superadmins can read this bounded, customer-scoped endpoint.
async function getLegacyM3EvidenceV1(user, data) {
	if (!isSuperAdmin(user)) return { code: 403, msg: '仅超级管理员可读取原始核查资料' }
	const customerId = normalizeId(data.customer_id)
	const from = normalizeDate(data.date_from); const to = normalizeDate(data.date_to)
	if (!customerId || !from || !to || from > to) return { code: 400, msg: '客户及有效起止日期必填' }
	const saleRows = await readComplete(sales, dbCmd.and([
		{ customer_id: customerId, price_unit: 'm3' }, { date: dbCmd.gte(from) }, { date: dbCmd.lte(to) }
	]), { command: dbCmd, maxRows: 5000, source: 'legacy_m3_raw_sales' })
	// A settlement posted outside the sales period can cover that period. Keep all
	// statuses and dates so the report can distinguish links from actual coverage.
	const flowRows = await readComplete(flowSettlements, { customer_id: customerId }, {
		command: dbCmd, maxRows: 5000, source: 'legacy_m3_raw_flow_settlements'
	})
	return { code: 0, data: { sales: saleRows, flow_settlements: flowRows,
		source_projection: 'raw_documents', flow_scope: 'all_dates_all_statuses_for_customer' } }
}

async function guardLegacyAdjustmentMutation(action, data) {
	const receiptActions = ['beginReceiptAdjustmentV1','cancelReceiptAdjustmentV1','updateReceiptV1','removeReceiptV1','releaseReceiptAllocationsV2','updateReceiptIntakeV1','removeReceiptIntakeV1','voidReceiptIntakeV2','removeOffsetCreditAllocationV1']
	const targetActions = /^(update|remove)(FlowSettlement|OpeningDebtEntry|OtherFeeEntry)V1$/.test(action) || action === 'releaseSaleSettlementOnRemoveV1'
	const rebuild = ['repairReceiptAllocationV1','repairAutoPrepayAllocationsV1','repairOffsetCreditsV1'].includes(action)
	if (!receiptActions.includes(action) && !targetActions && !rebuild) return
	const receiptId = receiptActions.includes(action) ? normalizeId(data.receipt_id || data.receiptId || data._id || data.id) : ''
	let targetType = /FlowSettlement/.test(action) ? 'flow_settlement' : /OtherFee/.test(action) ? 'other_fee' : /OpeningDebt/.test(action) ? 'opening_debt' : 'sale'
	const targetId = targetActions ? normalizeId(data.flow_settlement_id || data.flowSettlementId || data.opening_debt_id || data.openingDebtId || data.other_fee_id || data.otherFeeId || data.sale_id || data.saleId || data._id || data.id) : ''
	let customerId = normalizeId(data.customer_id || data.customerId)
	if (receiptId || targetId) {
		const found = await db.collection(receiptId ? 'crm_customer_receipts' : targetTableName(targetType)).doc(receiptId || targetId).get()
		const row = Array.isArray(found.data) ? found.data[0] : found.data
		if (row) { customerId = normalizeId(row.customer_id); if (targetType === 'opening_debt' || targetType === 'other_fee') targetType = resolveOpeningDebtEntryType(row) }
	}
	if (action === 'repairAutoPrepayAllocationsV1') {
		const linked = await readComplete(openingDebts, { source_type: 'balance_adjustment', status: 'posted' }, { command: dbCmd, source: 'adjustment_global_rebuild_guard' })
		if (linked.some(isCustomerAdjustment)) throw Object.assign(new Error('已有账务调整，不能执行旧全库分配重建；请按关联来源核查'), { code: 409 })
	}
	if (!customerId) return
	if (targetId) {
		const targetLinks = await readComplete(allocations, dbCmd.or([{ target_id: targetId }, { sale_id: targetId }]), { command: dbCmd, source: 'offset_target_mutation_guard' })
		const receiptIds = [...new Set(targetLinks.filter(row => !['void', 'voided', 'cancelled'].includes(row.status)).map(row => normalizeId(row.receipt_id)).filter(Boolean))]
		const linkedReceipts = receiptIds.length ? await readComplete(receipts, { _id: dbCmd.in(receiptIds) }, { command: dbCmd, source: 'offset_target_receipts_guard' }) : []
		const sourceReceipts = action === 'releaseSaleSettlementOnRemoveV1'
			? await readComplete(receipts, { source_id: targetId }, { command: dbCmd, source: 'offset_sale_source_mutation_guard' }) : []
		if ([...linkedReceipts, ...sourceReceipts].some(isOffsetCreditReceiptRow)) throw Object.assign(new Error('该单已关联冲抵来源或分配，请先核对并通过安全删除分配入口处理'), { code: 409 })
	}
	if (rebuild) {
		const rows = await readComplete(openingDebts, { customer_id: customerId }, { command: dbCmd, source: 'adjustment_rebuild_guard' })
		if (rows.some(row => row.status === 'posted' && isCustomerAdjustment(row))) throw Object.assign(new Error('客户已有账务调整，不能使用旧重建流程；请先核对关联记录'), { code: 409 })
		return
	}
	await assertCustomerAdjustmentSourceMutable({ db, command: dbCmd, readComplete, customerId, receiptId, targetType, targetId })
}

const main = async (event, context) => {
	void context
	const { action, data = {}, token } = event || {}
	const requestId =
		normalizeString(event?.request_id || event?.requestId || context?.requestId || context?.request_id || '') ||
		generateRequestId()

	const user = await getUserByToken(token)
	if (!user) return { code: 401, msg: '未登录或登录已过期' }
	const mobileAuthorization = event?.mobile_sale_capability ? await authorizeMobileSaleEffect({
		db, user, hasPagePermission, cloudFunction: 'crm-customer-settlement', action, data, capability: event.mobile_sale_capability
	}) : null
	if (mobileAuthorization && !mobileAuthorization.ok) return { code: mobileAuthorization.code, msg: mobileAuthorization.msg }
	const acl = mobileAuthorization || await ensureActionAcl(user, action, PAGE_ACTION_RULES, SUPERADMIN_ONLY_ACTIONS, {
		recordLog,
		requestId,
		cloudFunction: 'crm-customer-settlement'
	})
	if (!acl.ok) return { code: acl.code || 403, msg: acl.msg || '无权限执行该操作' }
	await directory.initialize(rawDb, user, event, 'crm-customer-settlement')
	if (action === 'repairOffsetCreditsV1' && data.execute) return { code: 409, msg: '旧批量冲抵重建已停用；新单按本单同步，历史差异须逐笔预览确认' }
	if (action === 'repairReceiptAllocationV1' && data.execute) {
		const receiptIds = normalizeRepairItems(data.items || []).map(row => normalizeId(row.receipt_id)).filter(Boolean)
		const candidates = receiptIds.length ? await readComplete(receipts, { _id: dbCmd.in(receiptIds) }, { command: dbCmd, source: 'offset_legacy_rebuild_guard' }) : []
		if (candidates.some(isOffsetCreditReceiptRow)) return { code: 409, msg: '旧批量重分配不能处理冲抵来源，请使用带操作号的冲抵分配入口' }
	}
	if (['inspectReconciliationCustomerV1', 'refreshReconciliationCacheV1', 'getReconciliationCacheOperationV1'].includes(action)) {
		try {
			const service = require('./reconciliationAudit').createAuditService({ db, command: dbCmd, readComplete,
				moneyScale: resolveCustomerMoneyScale, saleSnapshot: computeSaleSnapshot, flowSnapshot: computeFlowSettlementSnapshot,
				debtSnapshot: computeOpeningDebtSnapshot, computeBalances: scope => buildAdjustmentBalancePatch(scope, { operationId: 'audit-preview', now: 0 }),
				resolveSalesScope: async customerId => {
					const hiddenIds = (await readComplete(customers, { is_hidden: true }, { command: dbCmd, field: { _id: true }, source: 'reconciliation.hidden_customers' })).map(row => normalizeId(row._id)).sort()
					const hiddenWhere = buildNotHiddenCustomerFieldsWhere(dbCmd, hiddenIds, ['customer_id', 'delivery_customer_id'])
					return { where: hiddenWhere ? dbCmd.and([{ customer_id: customerId }, hiddenWhere]) : { customer_id: customerId }, version: depositModel.digest(hiddenIds) }
				}
			})
			return { code: 0, data: await service.run(action, data, user) }
		} catch (error) { return { code: error.code || 409, msg: error.message, data: error.details || {} } }
	}
	if (['getCustomerAdjustmentSourcesV1','previewCustomerAdjustmentV1','postCustomerAdjustmentV1','getCustomerAdjustmentOperationV1','voidCustomerAdjustmentV1'].includes(action)) {
		try {
			const service = customerAdjustment.createAdjustmentService({ db, command: dbCmd, readComplete,
				resolveCustomer: getCustomerById, moneyScale: resolveCustomerMoneyScale, saleSnapshot: computeSaleSnapshot,
				resolveSalesScope: async customerId => {
					const hiddenRows = await readComplete(customers, { is_hidden: true }, { command: dbCmd, field: { _id: true }, source: 'customer_adjustment.hidden_customers' })
					const hiddenIds = hiddenRows.map(row => normalizeId(row._id)).sort()
					const hiddenWhere = buildNotHiddenCustomerFieldsWhere(dbCmd, hiddenIds, ['customer_id', 'delivery_customer_id'])
					return { where: hiddenWhere ? dbCmd.and([{ customer_id: customerId }, hiddenWhere]) : { customer_id: customerId }, version: depositModel.digest(hiddenIds) }
				},
				flowSnapshot: computeFlowSettlementSnapshot, debtSnapshot: computeOpeningDebtSnapshot, balancePatch: buildAdjustmentBalancePatch })
			return { code: 0, data: await service.run(action, data, user) }
		} catch (error) { return { code: error.code || 500, msg: error.message || '调整未完成，请查询原操作号', data: error.details || {} } }
	}
	// Legacy whole-document rewrites must not erase adjustment source evidence.
	try { await guardLegacyAdjustmentMutation(action, data) }
	catch (error) { return { code: error.code || 409, msg: error.message, data: error.details || {} } }
	if (['previewReceiptIntakeV2','saveReceiptIntakeV2','voidReceiptIntakeV2','getReceiptIntakeOperationV2','listReceiptIntakeV2','getReceiptIntakeDetailV2'].includes(action)) {
		try {
			const service = cashierIntake.createService({db,readComplete,moneyScale:resolveCustomerMoneyScale,
				resolveCustomer:resolveAccountingSettlementCustomer,hiddenIds:()=>fetchHiddenCustomerIds(customers),
				enabled:cashierIntakeConfig.enabled === true,
				canAccountant:(actor)=>hasPagePermission(actor,'/pages/customer/statement','update'),
				canWrite:(actor,command)=>hasPagePermission(actor,'/pages/cashier/receipt-intake',command==='create'?'create':command==='void'?'delete':'update')})
			const result=await service.run(action,data,user)
			return action==='listReceiptIntakeV2'?{code:0,data:result.rows,paging:result.paging}:{code:0,data:result}
		} catch(error) {return {code:[400,401,403,404,409].includes(error.code)?error.code:409,msg:error.message||'到账处理未完成，请查询原操作号',data:{...(error.details||{})}}}
	}
	if (['createReceiptIntakeV1','updateReceiptIntakeV1','removeReceiptIntakeV1'].includes(action)) return {code:409,msg:'出纳登记已升级，请刷新页面使用带操作号的新入口'}
	if (['getCustomerStatementV1', 'exportCustomerStatementV1', 'exportCustomerAccountingLedgerV1'].includes(action)) {
		const customer = await getCustomerById(normalizeId(data.customer_id || data.customerId))
		if (customer) {
			const hiddenWhere = buildNotHiddenCustomerFieldsWhere(dbCmd, await fetchHiddenCustomerIds(customers), ['customer_id', 'delivery_customer_id'])
			await statementReads.prepare({ customer, collections: { sales, flows: flowSettlements, debts: openingDebts, receipts, allocations },
				saleWhere: hiddenWhere ? dbCmd.and([{ customer_id: customer._id }, hiddenWhere]) : { customer_id: customer._id }, command: dbCmd, readComplete })
		}
	}

	if (/^(create|update|remove|allocate|confirm|repair|autoApply|release)/.test(action || '')) {
		const financialCustomerIds = new Set([normalizeId(data.customer_id || data.customerId)].filter(Boolean))
		const sourceRefs = [
			[sales, data.sale_id || data.saleId],
			[receipts, data.receipt_id || data.receiptId],
			[flowSettlements, data.flow_settlement_id || data.flowSettlementId],
			[openingDebts, data.opening_debt_id || data.openingDebtId || data.other_fee_id || data.otherFeeId]
		]
		const genericId = normalizeId(data._id || data.id)
		if (genericId) {
			if (/Sale/.test(action)) sourceRefs.push([sales, genericId])
			else if (/FlowSettlement/.test(action)) sourceRefs.push([flowSettlements, genericId])
			else if (/OpeningDebt|OtherFee/.test(action)) sourceRefs.push([openingDebts, genericId])
			else if (/Receipt|Prepay/.test(action)) sourceRefs.push([receipts, genericId])
		}
		for (const [collection, rawId] of sourceRefs) {
			const id = normalizeId(rawId)
			if (!id) continue
			const found = await collection.doc(id).get()
			const sourceCustomerId = normalizeId(found.data && found.data[0] && found.data[0].customer_id)
			if (sourceCustomerId) financialCustomerIds.add(sourceCustomerId)
		}
		for (const customerId of financialCustomerIds) {
			await listCustomerSales(customerId)
			if (['repairReceiptAllocationV1','repairAutoPrepayAllocationsV1','repairOffsetCreditsV1','releaseSaleSettlementOnRemoveV1'].includes(action)) {
				const linked = (await listCustomerReceipts(customerId)).filter(customerRefund.protectedReceipt)
				const affected = action === 'releaseSaleSettlementOnRemoveV1' ? linked.filter(row => row.source_id === normalizeId(data.sale_id || data.saleId || data._id || data.id)) : linked
				if (affected.length) return {code:409,msg:'该客户已有退款关联，不能使用旧重建或删除流程改写余额，请核查退款记录'}
			}
		}

	}

	if (['syncSaleOffsetCreditV1', 'getSaleOffsetSyncOperationV1'].includes(action)) {
		try {
			const service = createSaleOffsetSyncService({ db, command: dbCmd, readComplete, saleSnapshot: computeSaleSnapshot, refreshBalances: rebuildCustomerBalances })
			return { code: 0, data: await service.run(action, data, user) }
		} catch (error) { return { code: error.code || 500, msg: error.message, data: error.details || {} } }
	}
	if (action === 'getLegacyM3EvidenceV1') return getLegacyM3EvidenceV1(user, data)
	if (['listCustomerRefundsV1','getCustomerRefundOperationV1','previewCustomerRefundV1','createCustomerRefundV1'].includes(action)) {
		if (['previewCustomerRefundV1','createCustomerRefundV1'].includes(action) && !['superadmin','admin','finance'].includes(user.role)) return { code:403, msg:'仅财务或管理员可登记退款' }
		try {
			const service = customerRefund.createRefundService({db, command:dbCmd, readComplete, moneyScale:resolveCustomerMoneyScale, refreshBalances:rebuildCustomerBalances})
			return {code:0,data:await service.run(action,data,user)}
		} catch(error) { return {code:error.code || 500,msg:error.message || '退款处理失败，请查询原操作结果'} }
	}
	if (action === 'previewAllocationV1') return previewAllocationV1(user, data)
	if (action === 'createReceiptV1') return createReceiptV1(user, data, requestId)
	if (action === 'beginReceiptAdjustmentV1') return beginReceiptAdjustmentV1(user, data, requestId)
	if (action === 'cancelReceiptAdjustmentV1') return cancelReceiptAdjustmentV1(user, data, requestId)
	if (action === 'updateReceiptV1') return updateReceiptV1(user, data, requestId)
	if (action === 'allocatePrepayReceiptV1') return allocatePrepayReceiptV1(user, data, requestId)
	if (action === 'releaseReceiptAllocationsV2') return releaseReceiptAllocationsV2(user, data, requestId)
	if (action === 'removeReceiptV1') return removeReceiptV1(user, data, requestId)
	if (action === 'createReceiptIntakeV1') return createReceiptIntakeV1(user, data, requestId)
	if (action === 'updateReceiptIntakeV1') return updateReceiptIntakeV1(user, data, requestId)
	if (action === 'removeReceiptIntakeV1') return removeReceiptIntakeV1(user, data, requestId)
	if (action === 'listReceiptIntakeV1') return listReceiptIntakeV1(user, data)
	if (action === 'listReceiptAllocationTargetsV1') return listReceiptAllocationTargetsV1(user, data)
	if (action === 'createPrepayEntryV1') return createPrepayEntryV1(user, data, requestId)
	if (action === 'createOpeningDebtEntryV1') return createOpeningDebtEntryV1(user, data, requestId)
	if (action === 'updateOpeningDebtEntryV1') return updateOpeningDebtEntryV1(user, data, requestId)
	if (action === 'removeOpeningDebtEntryV1') return removeOpeningDebtEntryV1(user, data, requestId)
	if (action === 'createOtherFeeEntryV1') return createOtherFeeEntryV1(user, data, requestId)
	if (action === 'updateOtherFeeEntryV1') return updateOtherFeeEntryV1(user, data, requestId)
	if (action === 'removeOtherFeeEntryV1') return removeOtherFeeEntryV1(user, data, requestId)
	if (action === 'releaseSaleSettlementOnRemoveV1') return releaseSaleSettlementOnRemoveV1(user, data, requestId)
	if (action === 'listOffsetCreditPoolV1') return listOffsetCreditPoolV1(user, data)
	if (action === 'getOffsetReleaseOperationV1') {
		try { return { code: 0, data: await offsetReleaseService().getOperation(data, user) } } catch (error) { return { code: error.code || 500, msg: error.message } }
	}
	if (action === 'getOffsetCreditOperationV1') {
		try { return { code: 0, data: await offsetOperation.read(db, data) } } catch (error) { return { code: error.code || 500, msg: error.message } }
	}
	if (action === 'allocateOffsetCreditV1') {
		try { return await allocateOffsetCreditV1(user, data, requestId) } catch (error) { return { code: error.code || 500, msg: error.message || '冲抵结果待核，请查询原操作号' } }
	}
	if (action === 'previewOffsetCreditCashRefundV1') return previewOffsetCreditCashRefundV1(user, data, requestId)
	if (action === 'convertOffsetCreditToCashRefundV1') return convertOffsetCreditToCashRefundV1(user, data, requestId)
	if (action === 'removeOffsetCreditAllocationV1') return removeOffsetCreditAllocationV1(user, data, requestId)
	if (action === 'confirmAllocationV1') return confirmAllocationV1(user, data, requestId)
	if (action === 'repairReceiptAllocationV1') return repairReceiptAllocationV1(user, data, requestId)
	if (action === 'repairAutoPrepayAllocationsV1') return repairAutoPrepayAllocationsV1(user, data, requestId)
	if (action === 'repairOffsetCreditsV1') return repairOffsetCreditsV1(user, data, requestId)
	if (action === 'getSaleOffsetUseOperationV1') return getSaleOffsetUseOperationV1(user, data)
	if (action === 'autoApplyPrepayToSaleV1') return autoApplyPrepayToSaleV1(user, data, requestId, mobileAuthorization)
	if (action === 'autoApplyPrepayToFlowSettlementV1') return autoApplyPrepayToFlowSettlementV1(user, data, requestId)
	if (action === 'previewFlowSettlementV1') return previewFlowSettlementV1(user, data)
	if (action === 'createFlowSettlementV1') return createFlowSettlementV1(user, data, requestId)
	if (action === 'updateFlowSettlementV1') return updateFlowSettlementV1(user, data, requestId)
	if (action === 'removeFlowSettlementV1') return removeFlowSettlementV1(user, data, requestId)
	if (action === 'exportCustomerStatementV1') return exportCustomerStatementV1(user, data)
	if (action === 'exportCustomerAccountingLedgerV1') return exportCustomerAccountingLedgerV1(user, data)
	if (action === 'exportCustomerDebtSnapshotV1') return exportCustomerDebtSnapshotV1(user, data)
	if (action === 'getCustomerStatementAnalysisV1') return getCustomerStatementAnalysisV1(user, data, token, requestId)
	if (action === 'refreshCustomerBalancesV1') return refreshCustomerBalancesV1(user, data, requestId)
	if (action === 'getCustomerStatementV1') return getCustomerStatementV1(user, data, requestId)
	if (action === 'listCustomerStatementRowsV1') return listCustomerStatementRowsV1(user, data, requestId)
	if (action === 'rebuildOpeningBalancesV1') return rebuildOpeningBalancesV1(user, data, requestId)
	if (action === 'migrateTushanCakeSettlementSitesV1') return migrateTushanCakeSettlementSitesV1(user, data, requestId)

	return { code: 400, msg: '未知 action' }
}

// Additive reporting contract; legacy balances and cached totals retain their semantics.
const statementPeriodHandler = async (event, context) => {
	const request = { ...(event || {}), data: { ...(event?.data || {}) } }
	const action = request.action
	const data = { ...request.data }
	try {
		const result = await main(request, context)
		if (result?.code !== 0 || !['getCustomerStatementV1', 'exportCustomerStatementV1', 'exportCustomerAccountingLedgerV1'].includes(action)) return result
		const customerId = normalizeId(data.customer_id || data.customerId)
		const customer = await getCustomerById(customerId)
		const readContext = statementReads.current(customerId)
		const saleWhere = readContext.saleWhere
		result.data.period_summary = await require('./periodSummary').readPeriodSummary({
			collections: { sales, flows: flowSettlements, debts: openingDebts, receipts, allocations },
			command: dbCmd, customerId, saleWhere, reviewCollection: db.collection('crm_operation_logs'),
			dateFrom: normalizeDate(data.summary_date_from || data.summaryDateFrom || data.date_from || data.dateFrom),
			dateTo: normalizeDate(data.summary_date_to || data.summaryDateTo || data.date_to || data.dateTo),
			moneyScale: resolveCustomerMoneyScale(customer), readContext
		}, {
			sum: sumMoneyByScale, sale: computeSaleSnapshot, flow: computeFlowSettlementSnapshot,
			debt: computeOpeningDebtSnapshot, debtType: resolveOpeningDebtEntryType,
			saleRounding: resolveSaleAccountingRoundingAmount,
			isOffsetReceipt: isOffsetCreditReceiptRow, isOffsetAllocation: isOffsetAllocationRow
		})
		try {
			result.data.deposit_summary = await require('./depositReportLocal').readDepositStatement(db, customerId, {
				dateFrom: normalizeDate(data.summary_date_from || data.summaryDateFrom || data.date_from || data.dateFrom),
				dateTo: normalizeDate(data.summary_date_to || data.summaryDateTo || data.date_to || data.dateTo)
			})
		} catch (error) {
			result.data.deposit_summary = { rule_version: 'customer-deposit/2026-09-12.1', customer_id: customerId,
				read_complete: false, error_code: error.code || 'DEPOSIT_READ_FAILED', issue: '押金读取未完成，请在押金流水中核对' }
		}

		result.query_version = 'statement-read/2026-09-19.1'
		if (action === 'getCustomerStatementV1' && data.include_rows === true) {
			const rows = await listCustomerStatementRowsV1(null, { ...data, date_from: data.summary_date_from || data.summaryDateFrom || data.date_from, date_to: data.summary_date_to || data.summaryDateTo || data.date_to }, request.request_id)
			if (rows.code !== 0) return rows
			result.data.statement_rows = rows.data
			result.data.rows_paging = rows.paging
		}
		return result
	} catch (error) {
		if (['FINANCIAL_READ_INCOMPLETE', 'FINANCIAL_CLASSIFICATION_REQUIRED', 'RECEIPT_ADJUSTMENT_INTEGRITY'].includes(error.code)) {
			return { code: 409, msg: error.message, error_code: error.code, data: { financial_evidence: { ...error.details, complete: false } } }
		}
		throw error
	}
}

const measuredStatementHandler = withFinancialEvidence(statementReads.withStatementReads(statementPeriodHandler), saleAccounting.RULE_VERSION)
exports.main = async (event, context) => {
	const started = Date.now()
	const result = await measuredStatementHandler(event, context)
	if (result && ['getCustomerStatementV1', 'exportCustomerStatementV1', 'exportCustomerAccountingLedgerV1'].includes(event?.action)) {
		const reads = result.financial_evidence?.reads || []
		result.query_performance = { request_id: event.request_id || '', elapsed_ms: Date.now() - started,
			complete_reads: reads.length, scanned_rows: reads.reduce((sum, item) => sum + Number(item.rows || 0), 0) }
	}
	return result
}

// Explicit diagnostic requests only; ordinary requests keep the original response.

exports.main = directory.withDirectoryRequest(exports.main)
