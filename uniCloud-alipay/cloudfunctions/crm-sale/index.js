'use strict'
const { createTxDeadlineMs, assertTxWithinBudget } = require('./bottleCycleReplayLocal')
const pickupReturns = require('./pilotBillingReturns')
const pickupStock = require('./pilotReturnStockLocal')
const { assertCustomerAdjustmentSourceMutable } = require('./customerAdjustmentGuardLocal')
const { bottleNumbers, indexedSales } = require('./saleBottleIndexLocal')
const { advanceSaleBottleIndex } = require('./buildSaleBottleIndex')
const { writeSaleSource: persistSaleSource } = require('./saleSourceWrite')
const fleetBackfill = require('./fleetBackfill')
const deferredBack = require('./deferredBackWeigh')
const saleAppend = require('./pdaSaleAppend')
const webSave = require('./webSaleSave')
const { createSaleBackBottleRepair } = require('./saleBackBottleRepair')
const { webStartLossDateFrom, webStartLossJobKey, runStartLossStep } = require('./webStartLossScope')
const { assertOffsetSourceEditable, financialIdentity } = require('./saleOffsetGuard')

const { inventoryTon, kgToTon } = require('./gasInventoryPrecisionLocal')

const saleAccounting = require('./saleAccountingLocal')
const { readComplete, withFinancialEvidence, FinancialReadError } = require('./financialReadLocal')

const stock = require('./customerBottleStockLocal')
const directory = require('./customerDirectoryScopeLocal')
const rawDb = uniCloud.database()
const db = directory.customerScopedDb(rawDb)
const dbCmd = db.command
const { createService: createMobileSaleService } = require('./mobileSaleCreate')
const { createMobileSaleContext } = require('./mobileSaleContext')
const mobileSaleContext = createMobileSaleContext({ db, resolveCustomerRefs: resolveSaleCustomerRefs, resolvePricing: resolveSaleDefaultPricing, hasPermission: (...args) => hasPagePermission(...args), isAdmin: user => isSuperAdmin(user) })
const mobileSaleService = createMobileSaleService({ db, createSale: createV2, resolveCustomerRefs: resolveSaleCustomerRefs, resolvePricing: resolveSaleDefaultPricing, isAdmin: user => isSuperAdmin(user), now: () => Date.now(), verifyFillingLabel: (data, token) => uniCloud.callFunction({ name:'crm-filling', data:{ action:'resolveFillingLabelV1', data, token } }) })
const {
	fetchHiddenCustomerIds,
	docIsHiddenCustomer
} = require('./customerVisibilityLocal')
const {
	resolveSaleListSearchTerms,
	buildCurrentCustomerReferenceConditions
} = require('./saleListSearchLocal')

const users = db.collection('crm_users')
const logs = db.collection('crm_operation_logs')
const sales = db.collection('crm_sale_records')
const customers = db.collection('crm_customers')
const bottles = db.collection('crm_bottles')
const fillings = db.collection('crm_fillings')
const movements = db.collection('crm_bottle_movements')
const vouchers = db.collection('crm_vouchers')
const voucherEntries = db.collection('crm_voucher_entries')
const gasInventoryMovements = db.collection('crm_gas_inventory_movements')
const flowSettlements = db.collection('crm_customer_flow_settlements')
const customerReceipts = db.collection('crm_customer_receipts')
let ensureActionAcl = null
let hasPagePermission = null
let isSuperAdmin = null
let isSafetyInspector = null
try {
	;({ ensureActionAcl, hasPagePermission, isSuperAdmin, isSafetyInspector } = require('../common/pageAcl'))
} catch (err) {
	console.warn('[crm-sale] fallback to local pageAcl helpers', err && err.message)
	;({ ensureActionAcl, hasPagePermission, isSuperAdmin, isSafetyInspector } = require('./pageAclLocal'))
}
const BOTTLE_FLOW_WARNING_KIND = 'bottle_flow_mismatch'
const APPLY_OFFSET_CREDIT_PAGE = '/pages/sale/apply-offset-credit'
const AGENT_SALE_BACKFILL_ROLES = new Set(['superadmin'])
const AGENT_SALE_BACKFILL_CONFIRM_TEXT = 'BACKFILL_AGENT_SALE_BOTTLE_MOVEMENTS'
const PAGE_ACTION_RULES = {
	previewBackBottleRepairV1: [{ pagePath: '/pages/sale/back-bottle-repair', action: 'view' }],
	applyBackBottleRepairV1: [{ pagePath: '/pages/sale/back-bottle-repair', action: 'update' }],
	previewSaleRepairV2: [{ pagePath: '/pages/sale/back-bottle-repair', action: 'view' }],
	applySaleRepairV2: [{ pagePath: '/pages/sale/back-bottle-repair', action: 'update' }],
	previewFleetBackfillV1: [{ pagePath: '/pages/sale/edit', action: 'create' }],
	saveWebV1: [{ pagePath: '/pages/sale/edit', action: 'create' }, { pagePath: '/pages/sale/edit', action: 'update' }, { pagePath: '/pages/sale/settlement', action: 'update' }],
	getWebSaveResultV1: [{ pagePath: '/pages/sale/edit', action: 'create' }, { pagePath: '/pages/sale/edit', action: 'update' }, { pagePath: '/pages/sale/settlement', action: 'update' }],
	listPdaV1: [{ pagePath: "/pages/pda/sale-create", action: "view" }],
	getPdaV1: [{ pagePath: "/pages/pda/sale-create", action: "view" }],
	recordDeferredBackWeightsV1: [{ pagePath: '/pages/pda/sale-create', action: 'create' }],
	reconcileDeferredBackWeighV1: [{ pagePath: '/pages/pda/sale-create', action: 'view' }],
	appendMobileV1: [{ pagePath: '/pages/pda/sale-create', action: 'create' }],
	getMobileAppendResultV1: [{ pagePath: '/pages/pda/sale-create', action: 'view' }],
	closeMissingMobileV1: [{ pagePath: '/pages/pda/sale-create', action: 'create' }],
	watchMobileSaleContextV1: [{ pagePath: '/pages/pda/sale-create', action: 'create' }],
	setMobileSaleVehicleTicketV1: [{ pagePath: '/pages/pda/sale-create', action: 'create' }],
	createMobileV1: [{ pagePath: '/pages/pda/sale-create', action: 'create' }],
	getMobileCreateResultV1: [{ pagePath: '/pages/pda/sale-create', action: 'view' }],
	listV2: [{ pagePath: '/pages/sale/list', action: 'view' }],
	getV2: [{ pagePath: '/pages/sale/detail', action: 'view' }],
	createV2: [
		{ pagePath: '/pages/sale/edit', action: 'create' },
		{ pagePath: '/pages/pda/sale-create', action: 'create' }
	],
	updateV2: [{ pagePath: '/pages/sale/edit', action: 'update' }],
	updateSettlementV1: [{ pagePath: '/pages/sale/settlement', action: 'update' }],
	retryOffsetSyncV1: [{ pagePath: '/pages/sale/settlement', action: 'update' }, { pagePath: '/pages/sale/edit', action: 'create' }, { pagePath: '/pages/sale/edit', action: 'update' }],
	retryOffsetUseV1: [{ pagePath: '/pages/sale/settlement', action: 'update' }],
	searchAgentFillSuggestionsV1: [{ pagePath: '/pages/sale/edit', action: 'view' }],
	removeV2: [{ pagePath: '/pages/sale/detail', action: 'delete' }],
	quickReceiveV1: [{ pagePath: '/pages/sale/detail', action: 'update' }],
	getCustomerDepositV1: [
		{ pagePath: '/pages/sale/edit', action: 'view' },
		{ pagePath: '/pages/customer/statement', action: 'view' },
		{ pagePath: '/pages/pda/sale-create', action: 'view' }
	]
}
const SUPERADMIN_ONLY_ACTIONS = [
	'advanceSaleBottleIndexV1',
	'resumeWebSaleOperationV1',
	'classifyLegacyM3SettlementV1',
	'backfillAgentSaleBottleMovementsV1',
	'backfillTruckGrossDiffV1',
	'cleanupPaymentMethodV1'
]

async function getUserByToken(token) {
	if (!token) return null
	const res = await users.where({ token }).limit(1).get()
	return (res.data && res.data[0]) || null
}

async function recordLog(user, action, detail = {}, requestId = '') {
	try {
		await logs.add({
			user_id: user?._id || null,
			username: user?.username || '',
			role: user?.role || '',
			action,
			detail,
			request_id: requestId,
			created_at: Date.now()
		})
	} catch (err) {
		console.error('[crm-sale] recordLog failed', action, err)
	}
}

function sliceIntoChunks(list = [], size = 200) {
	const source = Array.isArray(list) ? list : []
	const chunkSize = Math.max(Number(size) || 0, 1)
	const out = []
	for (let index = 0; index < source.length; index += chunkSize) {
		out.push(source.slice(index, index + chunkSize))
	}
	return out
}

function buildSaleMovementDoc({
	user,
	saleDoc,
	type,
	bottleNo,
	date,
	eventDay,
	eventAt,
	netWeight,
	note = '',
	scanLocation = null,
	createdAt = Date.now()
}) {
	const customerId = normalizeString((saleDoc && saleDoc.delivery_customer_id) || (saleDoc && saleDoc.customer_id))
	const customerName = normalizeString((saleDoc && saleDoc.delivery_customer_name) || (saleDoc && saleDoc.customer_name))
	const normalizedDate = normalizeString(date)
	const resolvedCreatedAt = toTimestamp(createdAt, Date.now())
	const doc = {
		bottle_no: normalizeBottleNoForCreate(bottleNo),
		type,
		date: normalizedDate,
		event_day: normalizeEventDay(eventDay || normalizedDate, resolvedCreatedAt),
		event_at: toTimestamp(eventAt, parseEventAt(normalizedDate, resolvedCreatedAt)),
		type_order: movementTypeOrder(type),
		source_type: 'sale',
		source_id: saleDoc && saleDoc._id,
		customer_id: customerId || null,
		customer_name: customerName,
		net_weight: toNumber(netWeight, null),
		loss_weight: null,
		note: normalizeString(note),
		created_at: resolvedCreatedAt,
		created_by: user?._id || null,
		created_by_name: user?.username || ''
	}
	const normalizedLocation = normalizeScanLocation(scanLocation)
	if (normalizedLocation) doc.scan_location = normalizedLocation
	return doc
}

async function appendMovementRecords(user, saleDoc, outRows, backRows, sink = movements, savedAt = Date.now()) {
	const date = normalizeString(saleDoc.date)
	const now = savedAt
	const eventDay = normalizeEventDay(date, now)
	const eventAt = parseEventAt(date, now)

	const inserts = []
	outRows.forEach((row) => {
		if (!row?.bottle_no) return
		inserts.push(
			buildSaleMovementDoc({
				user,
				saleDoc,
				type: 'out',
				bottleNo: row.bottle_no,
				date,
				eventDay,
				eventAt,
				netWeight: row.net,
				scanLocation: row.scan_location,
				createdAt: now
			})
		)
	})
	const returnOrigins = new Map((saleDoc.pilot_return_origins || []).map(item => [item.bottle_no, item]))
	backRows.forEach((row) => {
		if (!row?.bottle_no) return
		const origin = returnOrigins.get(normalizeBottleNoForCreate(row.bottle_no))
		inserts.push(
			buildSaleMovementDoc({
				user,
				saleDoc: origin ? { ...saleDoc, delivery_customer_id: origin.customer_id, delivery_customer_name: origin.customer_name } : saleDoc,
				type: 'back',
				bottleNo: row.bottle_no,
				date,
				eventDay,
				eventAt,
				netWeight: row.net,
				scanLocation: row.scan_location,
				createdAt: now
			})
		)
		if (row.deferred_back_weigh) Object.assign(inserts[inserts.length - 1], {
			deferred_back_weigh: true, bottle_added_at: row.added_at,
			...deferredBack.movementFields(row)
		})
	})

	if (!inserts.length) return
	await sink.add(inserts)
}

function normalizeString(value) {
	if (value == null) return ''
	return String(value).trim()
}

function normalizeTicketImages(images, legacyImage) {
	const list = []
	const pushOne = (value) => {
		const fileId = normalizeString(value)
		if (!fileId) return
		if (list.includes(fileId)) return
		list.push(fileId)
	}
	if (Array.isArray(images)) {
		images.forEach(pushOne)
	} else if (images != null && images !== '') {
		pushOne(images)
	}
	pushOne(legacyImage)
	return list.slice(0, 3)
}

function normalizeRole(value) {
	return normalizeString(value).toLowerCase()
}

function canUseSaleOffsetCredit(user) {
	if (typeof isSuperAdmin === 'function' && isSuperAdmin(user)) return true
	if (typeof hasPagePermission === 'function') {
		return hasPagePermission(user, APPLY_OFFSET_CREDIT_PAGE, 'update')
	}
	return false
}

function normalizeIdString(value) {
	if (value == null) return ''
	if (typeof value === 'object') {
		const oid = normalizeString(value.$oid || value.oid || value.id || value._id)
		if (oid) return oid
	}
	return normalizeString(value)
}

function toBoolean(value, fallback = false) {
	if (typeof value === 'boolean') return value
	const text = normalizeString(value).toLowerCase()
	if (!text) return fallback
	if (['1', 'true', 'yes', 'y', 'on'].includes(text)) return true
	if (['0', 'false', 'no', 'n', 'off'].includes(text)) return false
	return fallback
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

async function hasAllocatedOffsetCreditForSale(customerId, saleId) {
	const customerIdText = normalizeString(customerId)
	const saleIdText = normalizeString(saleId)
	if (!customerIdText || !saleIdText) return false
	const where = dbCmd.and([
		{ customer_id: customerIdText },
		{ source_id: saleIdText },
		{ status: 'posted' },
		{ source_type: dbCmd.in(['sale_offset_credit', 'sale_offset_credit_repair']) },
		{ allocated_amount: dbCmd.gt(0) }
	])
	const res = await customerReceipts.where(where).limit(1).get()
	const list = Array.isArray(res.data) ? res.data : []
	return list.length > 0
}

const REMARK_TAGS = new Set([
	'ticket_adjust_up',
	'ticket_adjust_down',
	'remove_back_bottle',
	'balance_carry',
	'material_install',
	'cash_mark',
	'merge_trace',
	'payment_event',
	'other'
])

function escapeRegExp(value) {
	return normalizeString(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function uniqStrings(list = []) {
	return Array.from(new Set((list || []).map((item) => normalizeString(item)).filter(Boolean)))
}

function normalizeRemarkComparableText(value) {
	return normalizeString(value).replace(/[\s\r\n\t\u3000]+/g, '')
}

function extractMergeTraceTokens(value) {
	const text = normalizeString(value)
	if (!text) return []
	const matches = text.match(/\[合并自:[^\]]+\]/g)
	return uniqStrings(matches || [])
}

function stripMergeTraceTokens(value) {
	const text = normalizeString(value)
	if (!text) return ''
	return text
		.replace(/\[合并自:[^\]]+\]/g, ' ')
		.replace(/[\r\n\t]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
}

function normalizeRemarkTagsInput(value) {
	const source = Array.isArray(value) ? value : []
	return uniqStrings(source).filter((tag) => REMARK_TAGS.has(tag))
}

function parseRemarkTags({ businessRemark = '', systemNote = '' } = {}) {
	const text = normalizeString(businessRemark)
	const note = normalizeString(systemNote)
	const tags = []

	if (/(票上.*多算|多算.*票|补收|多收|补差价)/.test(text)) tags.push('ticket_adjust_up')
	if (/(票上.*少算|少算.*票|少收|多退|返差价)/.test(text)) tags.push('ticket_adjust_down')
	if (/(去掉回瓶|去回瓶|不算回瓶|扣回瓶)/.test(text)) tags.push('remove_back_bottle')
	if (/(余款|余\d+(?:\.\d+)?元|余额|结转|下次抵扣)/.test(text)) tags.push('balance_carry')
	if (/(新安装|安装|材料|配件|阀门|工时|改管)/.test(text)) tags.push('material_install')
	if (/现金/.test(text)) tags.push('cash_mark')
	if (note || /\[合并自:[^\]]+\]/.test(text)) tags.push('merge_trace')
	if (/(收款|回款|到账|付款|补款|转账|微信|支付宝|现金收)/.test(text)) tags.push('payment_event')
	if (!tags.length && text) tags.push('other')

	return uniqStrings(tags).filter((tag) => REMARK_TAGS.has(tag))
}

function deriveRemarkMeta(rawRemark, existingSystemNote = '') {
	const remark = normalizeString(rawRemark)
	const mergeTokens = extractMergeTraceTokens(remark)
	const businessRemark = stripMergeTraceTokens(remark)
	const normalizedRemark = normalizeRemarkComparableText(businessRemark)
	const systemNote = uniqStrings([existingSystemNote, ...mergeTokens]).join('；')
	const remarkTags = parseRemarkTags({ businessRemark, systemNote })
	const hasRemark = Boolean(normalizedRemark)
	return {
		remark,
		remark_normalized: normalizedRemark,
		remark_tags: remarkTags,
		system_note: systemNote,
		has_remark: hasRemark
	}
}

function applyRemarkMetaToDoc(doc = {}) {
	const derived = deriveRemarkMeta(doc && doc.remark, doc && doc.system_note)
	const hasRemark = typeof doc?.has_remark === 'boolean' ? doc.has_remark : derived.has_remark
	const systemNote = normalizeString(doc?.system_note) || derived.system_note
	const remarkNormalized = normalizeString(doc?.remark_normalized) || derived.remark_normalized
	const tags = normalizeRemarkTagsInput(doc?.remark_tags)
	const remarkTags = tags.length
		? tags
		: parseRemarkTags({
			businessRemark: stripMergeTraceTokens(normalizeString(doc && doc.remark)),
			systemNote
		})
	return {
		...doc,
		remark: normalizeString(doc && doc.remark),
		remark_normalized: remarkNormalized,
		remark_tags: remarkTags,
		system_note: systemNote,
		has_remark: hasRemark
	}
}

function normalizeHasRemarkFilter(value) {
	const text = normalizeString(value).toLowerCase()
	if (text === 'yes' || text === 'true' || text === '1') return 'yes'
	if (text === 'no' || text === 'false' || text === '0') return 'no'
	return ''
}

function normalizeRemarkTagFilter(value) {
	const text = normalizeString(value)
	if (!text) return ''
	return REMARK_TAGS.has(text) ? text : ''
}

function matchRemarkFilters(doc, { hasRemark = '', remarkTag = '' } = {}) {
	const row = applyRemarkMetaToDoc(doc || {})
	if (hasRemark === 'yes' && !row.has_remark) return false
	if (hasRemark === 'no' && row.has_remark) return false
	if (remarkTag && !row.remark_tags.includes(remarkTag)) return false
	return true
}

function toTimestamp(value, fallback = Date.now()) {
	if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
	if (typeof value === 'string' && value.trim()) {
		const asNum = Number(value)
		if (Number.isFinite(asNum) && asNum > 0) return asNum
		const asDate = Date.parse(value)
		if (Number.isFinite(asDate) && asDate > 0) return asDate
	}
	return fallback
}

function pad2(value) {
	return String(value).padStart(2, '0')
}

function getCNDate(ts = Date.now()) {
	return new Date(ts + 8 * 60 * 60 * 1000)
}

function formatDateCN(date) {
	const y = date.getUTCFullYear()
	const m = date.getUTCMonth() + 1
	const d = date.getUTCDate()
	return `${y}-${pad2(m)}-${pad2(d)}`
}

function getMonthRange(date) {
	const y = date.getUTCFullYear()
	const m = date.getUTCMonth() + 1
	const start = `${y}-${pad2(m)}-01`
	const endDate = new Date(Date.UTC(y, m, 0))
	const end = formatDateCN(endDate)
	return { start, end }
}

async function fetchAll(collection, where, field) {
	return readComplete(collection, where, { command: dbCmd, field, source: 'sale_month_totals' })
}

function formatDayByTs(ts) {
	const d = new Date(ts)
	const y = d.getFullYear()
	const m = pad2(d.getMonth() + 1)
	const day = pad2(d.getDate())
	return `${y}-${m}-${day}`
}

function normalizeEventDay(dateText, fallbackTs) {
	const text = normalizeString(dateText)
	const m = text.match(/^(\d{4}-\d{2}-\d{2})/)
	if (m) return m[1]
	return formatDayByTs(toTimestamp(fallbackTs, Date.now()))
}

function parseEventAt(dateText, fallbackTs) {
	const text = normalizeString(dateText)
	const m = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/)
	if (m) {
		const y = m[1]
		const mon = m[2]
		const d = m[3]
		const hh = pad2(m[4] || '00')
		const mm = pad2(m[5] || '00')
		const ss = pad2(m[6] || '00')
		const ts = Date.parse(`${y}-${mon}-${d}T${hh}:${mm}:${ss}+08:00`)
		if (Number.isFinite(ts) && ts > 0) return ts
	}
	const parsed = Date.parse(text)
	if (Number.isFinite(parsed) && parsed > 0) return parsed
	return toTimestamp(fallbackTs, Date.now())
}

function movementTypeOrder(type) {
	if (type === 'back') return 10
	if (type === 'fill') return 20
	if (type === 'out') return 30
	if (type === 'adjust') return 40
	return 99
}

function generateRequestId() {
	const now = Date.now().toString(36)
	const rand = Math.random().toString(36).slice(2, 8)
	return `req_${now}_${rand}`
}

function toNumber(value, fallback = 0) {
	if (value === '' || value == null) return fallback
	const num = Number(value)
	return Number.isNaN(num) ? fallback : num
}

function fix2(value) {
	const num = Number(value)
	return Number.isFinite(num) ? Number(num.toFixed(2)) : 0
}

function roundTo(value, digits = 3) {
	const num = Number(value)
	if (!Number.isFinite(num)) return 0
	const base = 10 ** Number(digits || 0)
	return Math.round(num * base) / base
}

function roundTon(value) {
	return roundTo(value, 3)
}


function joinDelivery(delivery1, delivery2) {
	const a = normalizeString(delivery1)
	const b = normalizeString(delivery2)
	if (a && b) return `${a} / ${b}`
	return a || b || ''
}

function toFiniteLocationNumber(value) {
	if (typeof value === 'number') return Number.isFinite(value) ? value : null
	if (typeof value === 'string') {
		const text = value.trim()
		if (!text) return null
		const num = Number(text)
		return Number.isFinite(num) ? num : null
	}
	return null
}

function normalizeScanLocation(value) {
	if (!value || typeof value !== 'object') return null
	const status = normalizeString(value.status || (value.latitude != null && value.longitude != null ? 'ok' : 'failed')) || 'failed'
	const rawCapturedAt = toFiniteLocationNumber(value.captured_at ?? value.capturedAt)
	const capturedAt = rawCapturedAt != null && rawCapturedAt > 0 ? rawCapturedAt : Date.now()
	const base = {
		status,
		coordinate_type: normalizeString(value.coordinate_type || value.coordinateType) || 'wgs84',
		captured_at: capturedAt,
		source: normalizeString(value.source) || 'pda_bottle_scan'
	}
	if (status === 'ok') {
		const latitude = toFiniteLocationNumber(value.latitude)
		const longitude = toFiniteLocationNumber(value.longitude)
		if (
			latitude == null || longitude == null
			|| Math.abs(latitude) > 90 || Math.abs(longitude) > 180
		) {
			return {
				...base,
				status: 'failed',
				error_code: 'invalid_location',
				error_message: '定位坐标无效'
			}
		}
		const rawAccuracy = toFiniteLocationNumber(value.accuracy)
		return {
			...base,
			latitude,
			longitude,
			accuracy: rawAccuracy != null && rawAccuracy >= 0 ? rawAccuracy : null
		}
	}
	return {
		...base,
		status: 'failed',
		error_code: normalizeString(value.error_code || value.errorCode) || 'get_location_failed',
		error_message: normalizeString(value.error_message || value.errorMessage) || '定位失败'
	}
}

function preserveExistingBottleLocationsForUpdate(nextRows = [], existingRows = [], options = {}) {
	const list = Array.isArray(nextRows) ? nextRows : []
	const strip = (row) => {
		const { scan_location: _drop, ...rest } = row || {}
		return rest
	}
	const existingCustomerId = normalizeString(options.existingDeliveryCustomerId)
	const nextCustomerId = normalizeString(options.nextDeliveryCustomerId)
	const existingCarNo = normalizeString(options.existingCarNo).toUpperCase()
	const nextCarNo = normalizeString(options.nextCarNo).toUpperCase()
	const sameContext = Boolean(
		existingCustomerId && nextCustomerId && existingCustomerId === nextCustomerId
		&& existingCarNo === nextCarNo
	)
	if (!sameContext) return list.map(strip)

	const existingList = Array.isArray(existingRows) ? existingRows : []
	const countByNo = (rows) => {
		const counts = new Map()
		for (const row of rows) {
			const no = normalizeBottleNoForCreate(row?.bottle_no)
			if (!no) continue
			counts.set(no, (counts.get(no) || 0) + 1)
		}
		return counts
	}
	const existingCounts = countByNo(existingList)
	const nextCounts = countByNo(list)
	const uniqueExistingByNo = new Map()
	for (const row of existingList) {
		const no = normalizeBottleNoForCreate(row?.bottle_no)
		if (!no || existingCounts.get(no) !== 1) continue
		uniqueExistingByNo.set(no, row)
	}
	const clientManaged = options.clientManaged === true
	return list.map((row) => {
		const hadClientLocation = Boolean(row?.scan_location && typeof row.scan_location === 'object')
		const clean = strip(row)
		if (clientManaged && !hadClientLocation) return clean
		const no = normalizeBottleNoForCreate(clean.bottle_no)
		if (!no || nextCounts.get(no) !== 1) return clean
		const origin = uniqueExistingByNo.get(no)
		if (!origin) return clean
		const originBottleId = normalizeString(origin.bottle_id)
		const nextBottleId = normalizeString(clean.bottle_id)
		if (originBottleId && nextBottleId && originBottleId !== nextBottleId) return clean
		const preserved = normalizeScanLocation(origin.scan_location)
		if (!preserved) return clean
		return { ...clean, scan_location: preserved }
	})
}

function normalizeBottleRows(rows = []) {
	return (rows || [])
		.map((row) => {
			const bottleNo = normalizeString(row?.bottle_no ?? row?.bottleInput)
			if (!bottleNo) return null
			const normalized = {
				bottle_no: bottleNo,
				bottle_id: row?.bottle_id ?? row?.bottleId ?? null,
				gross: toNumber(row?.gross, 0),
				tare: toNumber(row?.tare, 0),
				net: toNumber(row?.net, 0)
			}
			const scanLocation = normalizeScanLocation(row?.scan_location || row?.scanLocation)
			if (scanLocation) normalized.scan_location = scanLocation
			return normalized
		})
		.filter(Boolean)
}

function normalizeDepositRows(rows = []) {
	return (rows || [])
		.map((row) => {
			const bottleNo = normalizeString(row?.bottle_no ?? row?.bottleNo)
			if (!bottleNo) return null
			return { bottle_no: bottleNo, bottle_id: row?.bottle_id ?? row?.bottleId ?? null }
		})
		.filter(Boolean)
}

function normalizeBottleNoForCreate(value) {
	return normalizeString(value).toUpperCase()
}

function normalizeTruckNoForCreate(value, fallback = '') {
	const raw = normalizeBottleNoForCreate(value || fallback)
	if (!raw) return ''
	const prefixed = raw.match(/^TRUCK[-_]?([A-Z0-9]+)$/)
	if (prefixed && prefixed[1]) return `TRUCK-${prefixed[1]}`
	const compact = raw.replace(/[^A-Z0-9\u4E00-\u9FA5]/g, '')
	if (!compact) return ''
	const plateMatch = compact.match(/^[\u4E00-\u9FA5][A-Z]([A-Z0-9]+)$/)
	const core = plateMatch && plateMatch[1] ? plateMatch[1] : compact
	return core ? `TRUCK-${core}` : ''
}

function isDuplicateKeyError(err) {
	const msg = String(err?.message || err || '')
	return msg.includes('duplicate key') || msg.includes('E11000')
}

async function isCargoPilotVehicle(base) {
	const pilot = require('./vehicleCargoPilotLocal')
	return pilot.matches({ vehicle_id: base.vehicleId, car_no: base.carNo }, await pilot.scope(db))
}

async function ensureBottlesExist({ customerId, customerName, outRows = [], backRows = [], depositRows = [] }) {
	const outNos = outRows
		.map((row) => normalizeBottleNoForCreate(row?.bottle_no))
		.filter(Boolean)
	const backNos = backRows
		.map((row) => normalizeBottleNoForCreate(row?.bottle_no))
		.filter(Boolean)
	const depositNos = (outRows.length || backRows.length ? [] : depositRows)
		.map((row) => normalizeBottleNoForCreate(row?.bottle_no))
		.filter(Boolean)

	const allNos = Array.from(new Set([...outNos, ...backNos, ...depositNos]))
	if (!allNos.length) return { ok: true }

	const existingSet = new Set((await fetchBottleDocsByBottleNos(allNos, false))
		.map(row => normalizeBottleNoForCreate(row.bottle_no)))
	const missing = allNos.filter((no) => !existingSet.has(no))
	if (!missing.length) return { ok: true }

	const tareMap = new Map()
	const collectTare = (rows) => {
		rows.forEach((row) => {
			const no = normalizeBottleNoForCreate(row?.bottle_no)
			if (!no || tareMap.has(no)) return
			const tare = toNumber(row?.tare, null)
			if (tare != null && Number.isFinite(tare)) tareMap.set(no, tare)
		})
	}
	collectTare(outRows)
	collectTare(backRows)

	const backSet = new Set(backNos)
	const atCustomerSet = new Set(outNos)
	const now = Date.now()

	try {
		await Promise.all(
			missing.map(async (no) => {
				const status = backSet.has(no) ? 'in_station' : (atCustomerSet.has(no) ? 'at_customer' : 'unknown')
				const doc = {
					bottle_no: no,
					tare_weight: tareMap.has(no) ? tareMap.get(no) : null,
					status,
					current_customer_id: status === 'at_customer' ? customerId : null,
					current_customer_name: status === 'at_customer' ? customerName : '',
					remark: '',
					is_active: true,
					created_at: now,
					updated_at: now
				}
				try {
					await bottles.add(doc)
				} catch (err) {
					if (isDuplicateKeyError(err)) return
					throw err
				}
			})
		)
		return { ok: true }
	} catch (err) {
		return { ok: false, msg: `自动建瓶失败: ${err?.message || '未知错误'}` }
	}
}

function normalizeAgentRows(rows = []) {
	const seen = new Set()
	return (rows || [])
		.map((row) => {
			const bottleNo = normalizeBottleNoForCreate(row?.bottle_no ?? row?.bottleNo)
			if (!bottleNo || seen.has(bottleNo)) return null
			seen.add(bottleNo)
			return {
				bottle_no: bottleNo,
				bottle_id: row?.bottle_id ?? row?.bottleId ?? null,
				fill_weight: toNumber(row?.fill_weight ?? row?.fillWeight, 0),
				address: normalizeString(row?.address),
				filling_record_id: normalizeIdString(row?.filling_record_id ?? row?.fillingRecordId)
			}
		})
		.filter(Boolean)
}

function clampInt(value, min, max, fallback) {
	const num = Number(value)
	if (!Number.isFinite(num)) return fallback
	return Math.min(Math.max(Math.floor(num), min), max)
}

function buildAndWhere(conditions = []) {
	const list = (conditions || []).filter(Boolean)
	if (!list.length) return {}
	if (list.length === 1) return list[0]
	return dbCmd.and(list)
}

function pickLaterFillByDate(current, candidate) {
	if (!candidate) return current
	if (!current) return candidate
	const currentDate = normalizeString(current && current.date)
	const candidateDate = normalizeString(candidate && candidate.date)
	if (candidateDate && currentDate && candidateDate !== currentDate) {
		return candidateDate > currentDate ? candidate : current
	}
	if (candidateDate && !currentDate) return candidate
	return selectLatestByTimestamp(current, candidate, 'updated_at', 'created_at')
}

function scoreBottleNoByKeyword(bottleNo, keyword) {
	const source = normalizeBottleNoForCreate(bottleNo)
	const target = normalizeBottleNoForCreate(keyword)
	if (!source || !target) return 0
	if (source === target) return 1000
	if (source.startsWith(target)) return 600
	if (source.includes(target)) return 300
	return 0
}

function compareAgentSuggestionRows(left, right, keyword) {
	const scoreDiff = scoreBottleNoByKeyword(right && right.bottle_no, keyword) - scoreBottleNoByKeyword(left && left.bottle_no, keyword)
	if (scoreDiff !== 0) return scoreDiff
	const leftDate = normalizeString(left && left.fill_date)
	const rightDate = normalizeString(right && right.fill_date)
	if (leftDate !== rightDate) return rightDate.localeCompare(leftDate)
	return normalizeBottleNoForCreate(left && left.bottle_no).localeCompare(normalizeBottleNoForCreate(right && right.bottle_no), 'zh-CN', {
		numeric: true,
		sensitivity: 'base'
	})
}

function formatAgentFillWeight(weight) {
	const num = toNumber(weight, null)
	if (!(num > 0)) return null
	return fix2(num)
}

async function fetchLatestAgentFillByBottleNo(bottleNo, saleDate = '') {
	const normalizedBottleNo = normalizeBottleNoForCreate(bottleNo)
	if (!normalizedBottleNo) return null
	const date = normalizeString(saleDate)
	const conditions = [
		{ record_type: 'truck_out_agent_sale' },
		{ bottle_no: normalizedBottleNo },
		{ fill_weight: dbCmd.gt(0) }
	]
	if (date) conditions.push({ date: dbCmd.lte(date) })
	const where = buildAndWhere(conditions)

	try {
		const res = await fillings
			.where(where)
			.field({
				_id: true,
				bottle_no: true,
				record_type: true,
				date: true,
				fill_weight: true,
				created_at: true,
				updated_at: true
			})
			.orderBy('date', 'desc')
			.orderBy('updated_at', 'desc')
			.orderBy('created_at', 'desc')
			.limit(1)
			.get()
		const row = (res.data || [])[0] || null
		const fillWeight = formatAgentFillWeight(row && row.fill_weight)
		if (!row || fillWeight == null) return null
		return {
			...row,
			fill_weight: fillWeight
		}
	} catch (err) {
		console.warn('[crm-sale] fetchLatestAgentFillByBottleNo fallback', normalizedBottleNo, err && err.message)
	}

	const fallbackRes = await fillings
		.where(where)
		.field({
			_id: true,
			bottle_no: true,
			record_type: true,
			date: true,
			fill_weight: true,
			created_at: true,
			updated_at: true
		})
		.limit(200)
		.get()
	let latest = null
	for (const row of fallbackRes.data || []) {
		const fillWeight = formatAgentFillWeight(row && row.fill_weight)
		if (fillWeight == null) continue
		latest = pickLaterFillByDate(latest, {
			...row,
			fill_weight: fillWeight
		})
	}
	return latest
}

async function bindAgentRowsWithLatestFill(agentRows = [], saleDate = '') {
	const rows = Array.isArray(agentRows) ? agentRows : []
	if (!rows.length) return { ok: true, rows: [] }
	const fillIdSet = new Set()
	const bottleSet = new Set()
	for (const row of rows) {
		const bottleNo = normalizeBottleNoForCreate(row && row.bottle_no)
		if (bottleNo) bottleSet.add(bottleNo)
		const fillId = normalizeString(row && row.filling_record_id)
		if (fillId) fillIdSet.add(fillId)
	}

	const fillDocById = new Map()
	if (fillIdSet.size) {
		for (const chunk of sliceIntoChunks(Array.from(fillIdSet), 120)) {
			const res = await fillings
				.where({ _id: dbCmd.in(chunk) })
				.field({
					_id: true,
					bottle_no: true,
					record_type: true,
					date: true,
					fill_weight: true,
					created_at: true,
					updated_at: true
				})
				.limit(chunk.length)
				.get()
			for (const doc of res.data || []) {
				const id = normalizeString(doc && doc._id)
				if (id) fillDocById.set(id, doc)
			}
		}
	}

	const latestByBottle = new Map()
	const missingFillIdBottleNos = Array.from(bottleSet).filter((bottleNo) => {
		const related = rows.some((row) => normalizeBottleNoForCreate(row && row.bottle_no) === bottleNo && !normalizeString(row && row.filling_record_id))
		return related
	})
	if (missingFillIdBottleNos.length) {
		const latestRows = await Promise.all(
			missingFillIdBottleNos.map((bottleNo) => fetchLatestAgentFillByBottleNo(bottleNo, saleDate))
		)
		latestRows.forEach((row) => {
			if (!row) return
			const bottleNo = normalizeBottleNoForCreate(row && row.bottle_no)
			if (!bottleNo) return
			latestByBottle.set(bottleNo, row)
		})
	}

	const normalizedRows = []
	for (const row of rows) {
		const bottleNo = normalizeBottleNoForCreate(row && row.bottle_no)
		if (!bottleNo) continue
		const explicitFillId = normalizeString(row && row.filling_record_id)
		let sourceFill = null
		if (explicitFillId) {
			sourceFill = fillDocById.get(explicitFillId)
			if (!sourceFill) return { ok: false, msg: `瓶号 ${bottleNo} 关联灌装记录不存在，请重新选择瓶号` }
		} else {
			sourceFill = latestByBottle.get(bottleNo) || null
			if (!sourceFill) return { ok: false, msg: `瓶号 ${bottleNo} 未找到代理灌装记录，请核对` }
		}
		if (normalizeString(sourceFill && sourceFill.record_type) !== 'truck_out_agent_sale') {
			return { ok: false, msg: `瓶号 ${bottleNo} 不是代理灌装来源，请核对` }
		}
		const sourceBottleNo = normalizeBottleNoForCreate(sourceFill && sourceFill.bottle_no)
		if (!sourceBottleNo || sourceBottleNo !== bottleNo) {
			return { ok: false, msg: `瓶号 ${bottleNo} 与关联代理灌装不一致，请重新选择` }
		}
		const fillWeight = formatAgentFillWeight(sourceFill && sourceFill.fill_weight)
		if (!(fillWeight > 0)) return { ok: false, msg: `瓶号 ${bottleNo} 代理灌装重量无效，请核对` }
		normalizedRows.push({
			...row,
			bottle_no: bottleNo,
			fill_weight: fillWeight,
			filling_record_id: normalizeString(sourceFill && sourceFill._id)
		})
	}
	return { ok: true, rows: normalizedRows }
}

async function searchAgentFillSuggestionsV1(user, data = {}) {
	void user
	const keyword = normalizeBottleNoForCreate(data.keyword || data.bottle_no || data.bottleNo)
	if (!keyword) return { code: 0, data: [] }
	const saleDate = normalizeString(data.date || data.sale_date || data.saleDate)
	const limit = clampInt(data.limit, 1, 30, 20)
	const scanLimit = clampInt(data.scan_limit || data.scanLimit, 50, 1200, Math.max(limit * 40, 200))

	const conditions = [
		{ record_type: 'truck_out_agent_sale' },
		{ bottle_no: db.RegExp({ regexp: escapeRegExp(keyword), options: 'i' }) },
		{ fill_weight: dbCmd.gt(0) }
	]
	if (saleDate) conditions.push({ date: dbCmd.lte(saleDate) })
	const where = buildAndWhere(conditions)

	const candidateRes = await fillings
		.where(where)
		.field({ bottle_no: true })
		.limit(scanLimit)
		.get()
	const candidateNos = uniqStrings(
		(candidateRes.data || [])
			.map((row) => normalizeBottleNoForCreate(row && row.bottle_no))
			.filter(Boolean)
	)
	if (!candidateNos.length) return { code: 0, data: [] }

	candidateNos.sort((left, right) => {
		const scoreDiff = scoreBottleNoByKeyword(right, keyword) - scoreBottleNoByKeyword(left, keyword)
		if (scoreDiff !== 0) return scoreDiff
		return left.localeCompare(right, 'zh-CN', { numeric: true, sensitivity: 'base' })
	})
	const lookupNos = candidateNos.slice(0, Math.max(limit * 3, 60))
	const latestFillRows = await Promise.all(
		lookupNos.map((bottleNo) => fetchLatestAgentFillByBottleNo(bottleNo, saleDate))
	)
	const latestByBottle = new Map()
	for (const row of latestFillRows) {
		if (!row) continue
		const bottleNo = normalizeBottleNoForCreate(row && row.bottle_no)
		if (!bottleNo) continue
		latestByBottle.set(bottleNo, row)
	}
	const matchedBottleNos = Array.from(latestByBottle.keys())
	if (!matchedBottleNos.length) return { code: 0, data: [] }

	const bottleRes = await bottles
		.where({ bottle_no: dbCmd.in(matchedBottleNos) })
		.field({
			_id: true,
			bottle_no: true,
			status: true,
			current_customer_id: true,
			current_customer_name: true
		})
		.limit(Math.max(matchedBottleNos.length, 1))
		.get()
	const bottleByNo = new Map()
	for (const row of bottleRes.data || []) {
		const bottleNo = normalizeBottleNoForCreate(row && row.bottle_no)
		if (bottleNo) bottleByNo.set(bottleNo, row)
	}

	const items = matchedBottleNos
		.map((bottleNo) => {
			const fillDoc = latestByBottle.get(bottleNo)
			const bottleDoc = bottleByNo.get(bottleNo)
			return {
				bottle_no: bottleNo,
				bottle_id: normalizeString(bottleDoc && bottleDoc._id) || null,
				fill_weight: formatAgentFillWeight(fillDoc && fillDoc.fill_weight) || 0,
				filling_record_id: normalizeString(fillDoc && fillDoc._id) || '',
				fill_date: normalizeString(fillDoc && fillDoc.date),
				status: normalizeString(bottleDoc && bottleDoc.status) || 'unknown',
				current_customer_id: normalizeString(bottleDoc && bottleDoc.current_customer_id) || '',
				current_customer_name: normalizeString(bottleDoc && bottleDoc.current_customer_name)
			}
		})
		.filter((item) => item && item.fill_weight > 0 && item.filling_record_id)

	items.sort((left, right) => compareAgentSuggestionRows(left, right, keyword))

	return {
		code: 0,
		data: items.slice(0, limit)
	}
}

function selectLatestByTimestamp(current, candidate, ...fields) {
	if (!current) return candidate
	const currentTs = fields.reduce((out, key) => {
		if (out > 0) return out
		return toTimestamp(current && current[key], 0)
	}, 0)
	const candidateTs = fields.reduce((out, key) => {
		if (out > 0) return out
		return toTimestamp(candidate && candidate[key], 0)
	}, 0)
	return candidateTs >= currentTs ? candidate : current
}

async function fetchAgentSaleLinkedFillMeta(agentRows = []) {
	const fillIds = uniqStrings(
		(agentRows || [])
			.map((row) => normalizeString(row && row.filling_record_id))
			.filter(Boolean)
	)
	const fillMovementById = new Map()
	const fillingById = new Map()
	const fallbackFillByBottleDay = new Map()
	if (!fillIds.length && !(agentRows || []).length) {
		return { fillMovementById, fillingById, fallbackFillByBottleDay }
	}

	for (const chunk of sliceIntoChunks(fillIds, 120)) {
		const [movementRes, fillingRes] = await Promise.all([
			movements
				.where({
					source_id: dbCmd.in(chunk),
					type: 'fill'
				})
				.field({
					source_id: true,
					bottle_no: true,
					date: true,
					event_day: true,
					event_at: true,
					created_at: true,
					updated_at: true,
					net_weight: true,
					note: true
				})
				.limit(chunk.length * 3)
				.get(),
			fillings
				.where({ _id: dbCmd.in(chunk) })
				.field({
					_id: true,
					date: true,
					bottle_no: true,
					record_type: true,
					fill_weight: true,
					created_at: true,
					updated_at: true,
					remark: true
				})
				.limit(chunk.length)
				.get()
		])

		for (const row of movementRes.data || []) {
			const sourceId = normalizeString(row && row.source_id)
			if (!sourceId) continue
			const current = fillMovementById.get(sourceId)
			fillMovementById.set(sourceId, selectLatestByTimestamp(current, row, 'updated_at', 'created_at', 'event_at'))
		}

		for (const row of fillingRes.data || []) {
			const id = normalizeString(row && row._id)
			if (!id) continue
			const current = fillingById.get(id)
			fillingById.set(id, selectLatestByTimestamp(current, row, 'updated_at', 'created_at'))
		}
	}

	const fallbackRows = (agentRows || []).filter((row) => !normalizeString(row && row.filling_record_id))
	const fallbackBottleNos = uniqStrings(
		fallbackRows
			.map((row) => normalizeBottleNoForCreate(row && row.bottle_no))
			.filter(Boolean)
	)
	const fallbackDays = uniqStrings(
		fallbackRows
			.map((row) => normalizeEventDay(row && row.sale_date, ''))
			.filter(Boolean)
	)
	if (!fallbackBottleNos.length || !fallbackDays.length) {
		return { fillMovementById, fillingById, fallbackFillByBottleDay }
	}

	const fallbackMovementRes = await movements
		.where({
			type: 'fill',
			bottle_no: dbCmd.in(fallbackBottleNos),
			event_day: dbCmd.in(fallbackDays)
		})
		.field({
			source_id: true,
			bottle_no: true,
			date: true,
			event_day: true,
			event_at: true,
			created_at: true,
			updated_at: true
		})
		.limit(Math.max(fallbackBottleNos.length * fallbackDays.length * 4, 40))
		.get()
	const fallbackSourceIds = uniqStrings(
		(fallbackMovementRes.data || [])
			.map((row) => normalizeString(row && row.source_id))
			.filter(Boolean)
	)
	if (!fallbackSourceIds.length) {
		return { fillMovementById, fillingById, fallbackFillByBottleDay }
	}

	for (const chunk of sliceIntoChunks(fallbackSourceIds, 120)) {
		const fallbackFillingRes = await fillings
			.where({ _id: dbCmd.in(chunk) })
			.field({
				_id: true,
				date: true,
				bottle_no: true,
				record_type: true,
				fill_weight: true,
				created_at: true,
				updated_at: true
			})
			.limit(chunk.length)
			.get()
		for (const row of fallbackFillingRes.data || []) {
			const id = normalizeString(row && row._id)
			if (!id) continue
			const current = fillingById.get(id)
			fillingById.set(id, selectLatestByTimestamp(current, row, 'updated_at', 'created_at'))
		}
	}

	for (const row of fallbackMovementRes.data || []) {
		const sourceId = normalizeString(row && row.source_id)
		const fillingDoc = sourceId ? fillingById.get(sourceId) : null
		if (!sourceId || normalizeString(fillingDoc && fillingDoc.record_type) !== 'truck_out_agent_sale') continue
		const bottleNo = normalizeBottleNoForCreate((row && row.bottle_no) || (fillingDoc && fillingDoc.bottle_no))
		const eventDay = normalizeEventDay((row && row.event_day) || (row && row.date) || (fillingDoc && fillingDoc.date), '')
		if (!bottleNo || !eventDay) continue
		const key = `${bottleNo}|${eventDay}`
		const current = fallbackFillByBottleDay.get(key)
		const candidate = {
			source_id: sourceId,
			bottle_no: bottleNo,
			date: normalizeString((row && row.date) || (fillingDoc && fillingDoc.date)),
			event_day: eventDay,
			event_at: toTimestamp(row && row.event_at, parseEventAt((row && row.date) || (fillingDoc && fillingDoc.date), row && row.created_at)),
			created_at: toTimestamp((row && row.created_at) || (fillingDoc && fillingDoc.created_at), Date.now()),
			updated_at: toTimestamp((row && row.updated_at) || (fillingDoc && fillingDoc.updated_at), 0)
		}
		fallbackFillByBottleDay.set(key, selectLatestByTimestamp(current, candidate, 'updated_at', 'created_at', 'event_at'))
	}

	return { fillMovementById, fillingById, fallbackFillByBottleDay }
}

function resolveAgentSaleMovementAnchor(row, saleDoc, fillMovementById, fillingById, fallbackFillByBottleDay, fallbackCreatedAt) {
	const saleDate = normalizeString(saleDoc && saleDoc.date)
	const bottleNo = normalizeBottleNoForCreate(row && row.bottle_no)
	const explicitFillId = normalizeString(row && row.filling_record_id)
	const fallbackKey = `${bottleNo}|${normalizeEventDay(saleDate, fallbackCreatedAt)}`
	const fallbackFill = explicitFillId ? null : fallbackFillByBottleDay.get(fallbackKey)
	const fillId = explicitFillId || normalizeString(fallbackFill && fallbackFill.source_id)
	const fillMovement = fillId ? (fillMovementById.get(fillId) || fallbackFill) : null
	const fillingDoc = fillId ? fillingById.get(fillId) : null
	const recordTypeMatched = !fillingDoc || normalizeString(fillingDoc.record_type) === 'truck_out_agent_sale'
	const linkedBottleNo = normalizeBottleNoForCreate(
		(fillMovement && fillMovement.bottle_no) || (fillingDoc && fillingDoc.bottle_no)
	)
	const bottleMatched = !linkedBottleNo || linkedBottleNo === bottleNo
	const linkedDate = bottleMatched
		&& recordTypeMatched
		? normalizeString((fillMovement && fillMovement.date) || (fillingDoc && fillingDoc.date))
		: ''
	const linkedCreatedAt = toTimestamp(
		(fillMovement && fillMovement.created_at)
			|| (fillingDoc && fillingDoc.created_at),
		toTimestamp(fallbackCreatedAt, Date.now())
	)
	const movementDate = linkedDate || saleDate
	const movementEventDay = normalizeString(fillMovement && fillMovement.event_day) || normalizeEventDay(movementDate, linkedCreatedAt)
	const movementEventAt = fillMovement && fillMovement.event_at
		? toTimestamp(fillMovement.event_at, linkedCreatedAt)
		: parseEventAt(movementDate, linkedCreatedAt)
	let note = '代理销售自动补链'
	if (fillId && bottleMatched && recordTypeMatched && linkedDate) {
		note += `（关联灌装 ${fillId}）`
	} else if (fillId && !recordTypeMatched) {
		note += `（关联灌装 ${fillId} 不是代理灌装，按销售日期补链）`
	} else if (fillId && !bottleMatched) {
		note += `（关联灌装 ${fillId} 瓶号不匹配，按销售日期补链）`
	} else if (explicitFillId) {
		note += `（关联灌装 ${fillId} 未命中，按销售日期补链）`
	} else if (fillId) {
		note += `（按同日代理灌装 ${fillId} 补链）`
	}
	return {
		date: movementDate,
		event_day: movementEventDay,
		event_at: movementEventAt,
		note
	}
}

async function appendAgentSaleMovementRecords(user, saleDoc, agentRows = []) {
	const docs = await buildAgentSaleMovementDocs(user, saleDoc, agentRows)
	if (!docs.length) return
	await movements.add(docs)
}

async function buildAgentSaleMovementDocs(user, saleDoc, agentRows = [], linkedMeta = null, savedAt = Date.now()) {
	const rows = Array.isArray(agentRows) ? agentRows : []
	if (!rows.length) return []
	const now = savedAt
	const rowsWithSaleDate = rows.map((row) => ({ ...row, sale_date: saleDoc && saleDoc.date }))
	const {
		fillMovementById,
		fillingById,
		fallbackFillByBottleDay
	} = linkedMeta || await fetchAgentSaleLinkedFillMeta(rowsWithSaleDate)
	const inserts = []
	for (const row of rows) {
		const bottleNo = normalizeBottleNoForCreate(row && row.bottle_no)
		const fillWeight = toNumber(row && row.fill_weight, null)
		if (!bottleNo || !(fillWeight > 0)) continue
		const anchor = resolveAgentSaleMovementAnchor(row, saleDoc, fillMovementById, fillingById, fallbackFillByBottleDay, now)
		inserts.push(
			buildSaleMovementDoc({
				user,
				saleDoc,
				type: 'back',
				bottleNo,
				date: anchor.date,
				eventDay: anchor.event_day,
				eventAt: anchor.event_at,
				netWeight: 0,
				note: `${anchor.note}回瓶`,
				createdAt: now
			}),
			buildSaleMovementDoc({
				user,
				saleDoc,
				type: 'out',
				bottleNo,
				date: anchor.date,
				eventDay: anchor.event_day,
				eventAt: anchor.event_at,
				netWeight: fillWeight,
				note: `${anchor.note}出瓶`,
				createdAt: now
			})
		)
	}
	return inserts
}

async function appendSaleMovementRecords(user, saleDoc, { bizMode = '', outRows = [], backRows = [], agentRows = [] } = {}) {
	const normalizedBizMode = normalizeBizModeValue(bizMode || saleDoc?.biz_mode)
	if (normalizedBizMode === 'bottle') {
		await appendMovementRecords(user, saleDoc, outRows, backRows)
		return
	}
	if (normalizedBizMode === 'agent_sale') {
		await appendAgentSaleMovementRecords(user, saleDoc, agentRows)
	}
}

function collectBottleNosFromRows(rows = []) {
	const set = new Set()
	for (const row of rows || []) {
		const no = normalizeBottleNoForCreate(row && row.bottle_no)
		if (no) set.add(no)
	}
	return Array.from(set)
}

function isSameBottleNoSet(leftRows = [], rightRows = []) {
	const left = collectBottleNosFromRows(leftRows)
	const right = collectBottleNosFromRows(rightRows)
	if (left.length !== right.length) return false
	const rightSet = new Set(right)
	return left.every((item) => rightSet.has(item))
}

function buildDepositRowsFromOutRows(outRows = []) {
	const seen = new Set()
	const result = []
	for (const row of outRows || []) {
		const bottleNo = normalizeBottleNoForCreate(row && row.bottle_no)
		if (!bottleNo || seen.has(bottleNo)) continue
		seen.add(bottleNo)
		result.push({
			bottle_no: bottleNo,
			bottle_id: normalizeIdString(row && row.bottle_id) || null
		})
	}
	return result
}

function shouldAutoSyncDepositRowsOnSaleUpdate({ existingDoc = null, incomingOutRows = [], incomingDepositRows = [] } = {}) {
	const existingOutRows = Array.isArray(existingDoc && existingDoc.out_items) ? existingDoc.out_items : []
	const existingDepositRows = Array.isArray(existingDoc && existingDoc.deposit_rows) ? existingDoc.deposit_rows : []
	if (!incomingOutRows.length) return false
	if (!existingOutRows.length || !existingDepositRows.length) return false
	// 仅在本次请求没有手工改存瓶行时自动同步，避免覆盖用户有意维护的存瓶明细。
	if (!isSameBottleNoSet(incomingDepositRows, existingDepositRows)) return false
	// 已经一致则无需同步；不一致才需要用出瓶行修正存瓶快照。
	if (isSameBottleNoSet(incomingDepositRows, incomingOutRows)) return false
	return true
}

function collectSaleBottleNosFromDoc(doc) {
	const outRows = Array.isArray(doc && doc.out_items) ? doc.out_items : []
	const backRows = Array.isArray(doc && doc.back_items) ? doc.back_items : []
	const depositRows = Array.isArray(doc && doc.deposit_rows) ? doc.deposit_rows : []
	const agentRows = Array.isArray(doc && doc.agent_sale_items) ? doc.agent_sale_items : []
	const set = new Set([
		...collectBottleNosFromRows(outRows),
		...collectBottleNosFromRows(backRows),
		...collectBottleNosFromRows(depositRows),
		...collectBottleNosFromRows(agentRows)
	])
	return Array.from(set)
}

function collectSaleBackBottleNosFromDoc(doc) {
	const backRows = Array.isArray(doc && doc.back_items) ? doc.back_items : []
	return collectBottleNosFromRows(backRows)
}

function collectSaleCustomerIdsFromDoc(doc) {
	const customerId = normalizeString((doc && doc.delivery_customer_id) || (doc && doc.customer_id))
	return [...new Set([customerId, ...pickupStock.ownerIds(doc)].filter(Boolean))]
}

function collectSaleTruckNosFromDoc(doc) {
	const bizMode = normalizeBizModeValue(doc && doc.biz_mode)
	if (bizMode !== 'truck') return []
	const set = new Set()
	const rawTruckNo = normalizeBottleNoForCreate(doc && doc.truck_no)
	const normalizedTruckNo = normalizeTruckNoForCreate(doc && doc.truck_no, doc && doc.car_no)
	if (rawTruckNo) set.add(rawTruckNo)
	if (normalizedTruckNo) set.add(normalizedTruckNo)
	return Array.from(set)
}

async function fetchCustomerDepositSaleRows(customerId, dateEnd = '', excludeSaleId = '') {
	const resolvedCustomerId = normalizeString(customerId)
	if (!resolvedCustomerId) return []
	const whereParts = [
		dbCmd.or([
			{ delivery_customer_id: resolvedCustomerId },
			dbCmd.and([
				{ customer_id: resolvedCustomerId },
				{ delivery_customer_id: dbCmd.in([null, '']) }
			])
		])
	]
	if (dateEnd) whereParts.push({ date: dbCmd.lte(dateEnd) })
	const where = whereParts.length === 1 ? whereParts[0] : dbCmd.and(whereParts)
	const field = { customer_id: true, customer_name: true, delivery_customer_id: true, delivery_customer_name: true,
		out_items: true, back_items: true, deposit_rows: true, pilot_return_origins: true, date: true, created_at: true }
	const saleRows = []
	let cursor = ''
	for (;;) {
		const pageWhere = cursor ? dbCmd.and([where, { _id: dbCmd.gt(cursor) }]) : where
		const page = (await sales.where(pageWhere).field({ ...field, _id: true }).orderBy('_id', 'asc').limit(200).get()).data
		if (!Array.isArray(page)) throw Error('客户存瓶原单未读全')
		if (!page.length) break
		for (const row of page) {
			if (!row._id || row._id <= cursor) throw Error('客户存瓶原单读取顺序异常')
			saleRows.push(row)
			cursor = row._id
		}
	}
	const excludedId = normalizeString(excludeSaleId)
	const normal = saleRows.filter(row => row._id !== excludedId).map(row => pickupStock.stockRow(row, resolvedCustomerId))
	const pickups = await pickupReturns.pickupStockRows(db, resolvedCustomerId, dateEnd, excludedId)
	return normal.concat(pickups).sort((a, b) => String(a.date).localeCompare(String(b.date)) ||
		Number(a.created_at || 0) - Number(b.created_at || 0) || String(a._id).localeCompare(String(b._id)))
}

function buildCustomerDepositBottleSet(rows = []) {
	const set = new Set()
	;(rows || []).forEach((row) => {
		const outs = Array.isArray(row && row.out_items) ? row.out_items : []
		const backs = Array.isArray(row && row.back_items) ? row.back_items : []
		const deposits = Array.isArray(row && row.deposit_rows) ? row.deposit_rows : []
		const hasOutOrBack = outs.length > 0 || backs.length > 0

		outs.forEach((item) => {
			const no = normalizeBottleNoForCreate(item && item.bottle_no)
			if (no) set.add(no)
		})
		// 存瓶行只在“纯存瓶补录（无出/回行）”时参与存瓶快照，避免出瓶改号后旧存瓶行残留污染结果。
		if (!hasOutOrBack) {
			deposits.forEach((item) => {
				const no = normalizeBottleNoForCreate(item && item.bottle_no)
				if (no) set.add(no)
			})
		}
		backs.forEach((item) => {
			const no = normalizeBottleNoForCreate(item && item.bottle_no)
			if (no) set.delete(no)
		})
	})
	return set
}

function normalizeMovementEventType(value) {
	const text = normalizeString(value)
	if (text === 'back' || text === 'fill' || text === 'out' || text === 'adjust') return text
	return ''
}

function compareMovementEventAsc(a, b) {
	const aAt = toTimestamp(a && a.event_at, toTimestamp(a && a.created_at, 0))
	const bAt = toTimestamp(b && b.event_at, toTimestamp(b && b.created_at, 0))
	if (aAt !== bAt) return aAt - bAt
	const aOrderRaw = Number(a && a.type_order)
	const bOrderRaw = Number(b && b.type_order)
	const aOrder = Number.isFinite(aOrderRaw) ? aOrderRaw : movementTypeOrder(normalizeMovementEventType(a && a.type))
	const bOrder = Number.isFinite(bOrderRaw) ? bOrderRaw : movementTypeOrder(normalizeMovementEventType(b && b.type))
	if (aOrder !== bOrder) return aOrder - bOrder
	return toTimestamp(a && a.created_at, 0) - toTimestamp(b && b.created_at, 0)
}

function listEffectiveMovementEvents(events) {
	return (events || []).filter((row) => {
		const type = normalizeMovementEventType(row && row.type)
		return type === 'back' || type === 'fill' || type === 'out'
	})
}

function hasSameDayBackOutWithoutFill(events) {
	const effectiveEvents = listEffectiveMovementEvents(events)
	if (!effectiveEvents.length) return false
	const hasBack = effectiveEvents.some((row) => normalizeMovementEventType(row && row.type) === 'back')
	const hasFill = effectiveEvents.some((row) => normalizeMovementEventType(row && row.type) === 'fill')
	const hasOut = effectiveEvents.some((row) => normalizeMovementEventType(row && row.type) === 'out')
	return hasBack && hasOut && !hasFill
}

function sortMovementDayEventsByTypePriority(events, priorities) {
	return [...events].sort((a, b) => {
		const aType = normalizeMovementEventType(a && a.type)
		const bType = normalizeMovementEventType(b && b.type)
		const aPriority = Object.prototype.hasOwnProperty.call(priorities, aType) ? priorities[aType] : 99
		const bPriority = Object.prototype.hasOwnProperty.call(priorities, bType) ? priorities[bType] : 99
		if (aPriority !== bPriority) return aPriority - bPriority
		return compareMovementEventAsc(a, b)
	})
}

function shouldQueueSameDayBackOut(events, state) {
	if (!hasSameDayBackOutWithoutFill(events)) return false
	if (Array.isArray(state && state.pendingSameDayBackOut) && state.pendingSameDayBackOut.length > 0) return true
	if (state && state.activeBackEvent) return false
	if (normalizeMovementEventType(state && state.lastEffectiveType) === 'out') return false
	return true
}

function buildMovementDayBusinessOrder(events, state) {
	const sorted = [...events].sort(compareMovementEventAsc)
	if (!hasSameDayBackOutWithoutFill(sorted)) return sorted
	if (shouldQueueSameDayBackOut(sorted, state)) return sorted
	if (state && state.activeBackEvent) {
		return sortMovementDayEventsByTypePriority(sorted, { out: 10, back: 20, adjust: 30 })
	}
	return sorted
}

function buildPendingSameDayBackOutEntry(events) {
	const sorted = [...listEffectiveMovementEvents(events)].sort(compareMovementEventAsc)
	const backEvents = sorted.filter((row) => normalizeMovementEventType(row && row.type) === 'back')
	const outEvents = sorted.filter((row) => normalizeMovementEventType(row && row.type) === 'out')
	const back = backEvents[backEvents.length - 1] || null
	const out = outEvents[outEvents.length - 1] || null
	if (!back || !out) return null
	return {
		event_day: normalizeEventDay(
			(out && out.event_day) || (back && back.event_day) || '',
			Math.max(toTimestamp(out && out.event_at, 0), toTimestamp(back && back.event_at, 0), Date.now())
		),
		back,
		out
	}
}

function resolvePendingSameDayBackOut(state, nextType) {
	const queue = Array.isArray(state && state.pendingSameDayBackOut) ? state.pendingSameDayBackOut : []
	if (!queue.length) return
	const type = normalizeMovementEventType(nextType)
	if (!type || type === 'adjust') return
	const latest = queue[queue.length - 1] || null
	state.pendingSameDayBackOut = []
	if (!latest || !latest.back || !latest.out) return
	if (type === 'fill') {
		state.activeBackEvent = latest.back
		state.lastEffectiveType = 'back'
		state.lastEffectiveEvent = latest.back
		return
	}
	state.activeBackEvent = null
	state.lastEffectiveType = 'out'
	state.lastEffectiveEvent = latest.out
}

function buildBottleFlowStateFromMovementRows(rows = []) {
	const state = {
		activeBackEvent: null,
		pendingSameDayBackOut: [],
		lastEffectiveType: '',
		lastEffectiveEvent: null
	}
	const sortedRows = [...(rows || [])].sort(compareMovementEventAsc)
	let dayBuffer = []

	const flushDayBuffer = () => {
		if (!dayBuffer.length) return
		const sorted = buildMovementDayBusinessOrder(dayBuffer, state)
		dayBuffer = []
		if (shouldQueueSameDayBackOut(sorted, state)) {
			const pendingEntry = buildPendingSameDayBackOutEntry(sorted)
			if (pendingEntry) state.pendingSameDayBackOut = [...state.pendingSameDayBackOut, pendingEntry]
			return
		}
		const effectiveEvents = listEffectiveMovementEvents(sorted)
		if (effectiveEvents.length) {
			resolvePendingSameDayBackOut(state, effectiveEvents[0].type)
		}
		for (const row of sorted) {
			const type = normalizeMovementEventType(row && row.type)
			if (type === 'back') {
				state.activeBackEvent = row
				state.lastEffectiveType = 'back'
				state.lastEffectiveEvent = row
				continue
			}
			if (type === 'fill') {
				state.lastEffectiveType = 'fill'
				state.lastEffectiveEvent = row
				continue
			}
			if (type === 'out') {
				state.lastEffectiveType = 'out'
				state.lastEffectiveEvent = row
				if (state.activeBackEvent) state.activeBackEvent = null
			}
		}
	}

	for (const row of sortedRows) {
		const eventDay = normalizeEventDay(
			(row && (row.event_day || row.date)) || '',
			toTimestamp(row && row.event_at, toTimestamp(row && row.created_at, Date.now()))
		)
		if (!dayBuffer.length) {
			dayBuffer.push(row)
			continue
		}
		const currentDay = normalizeEventDay(
			(dayBuffer[0] && (dayBuffer[0].event_day || dayBuffer[0].date)) || '',
			toTimestamp(dayBuffer[0] && dayBuffer[0].event_at, toTimestamp(dayBuffer[0] && dayBuffer[0].created_at, Date.now()))
		)
		if (eventDay === currentDay) {
			dayBuffer.push(row)
			continue
		}
		flushDayBuffer()
		dayBuffer.push(row)
	}

	flushDayBuffer()

	return {
		last_effective_type: normalizeMovementEventType(state.lastEffectiveType),
		last_effective_event: state.lastEffectiveEvent || null,
		active_back_event: state.activeBackEvent || null,
		has_pending_same_day_back_out: Array.isArray(state.pendingSameDayBackOut) && state.pendingSameDayBackOut.length > 0
	}
}

async function fetchBottleMovementRowsByBottleNos(bottleNos = [], { dateEnd = '', excludeSaleId = '' } = {}) {
	const normalizedNos = Array.from(new Set((bottleNos || []).map((item) => normalizeBottleNoForCreate(item)).filter(Boolean)))
	if (!normalizedNos.length) return []
	const rows = []
	for (const chunk of sliceIntoChunks(normalizedNos, 50)) {
		const where = { bottle_no: dbCmd.in(bottleQueryValues(chunk)) }
		if (dateEnd) where.date = dbCmd.lte(dateEnd)
		let cursor = ''
		for (;;) {
			const filter = cursor ? dbCmd.and([where, { _id: dbCmd.gt(cursor) }]) : where
			const { data } = await movements.where(filter).field({
				_id: true, bottle_no: true, type: true, date: true, event_day: true, event_at: true,
				type_order: true, source_type: true, source_id: true, customer_id: true, customer_name: true, created_at: true
			}).orderBy('_id', 'asc').limit(200).get()
			if (!Array.isArray(data)) throw Error('钢瓶流转读取不完整')
			if (!data.length) break
			for (const row of data) {
				if (!row._id || row._id <= cursor) throw Error('钢瓶流转游标异常')
				cursor = row._id
				rows.push(row)
			}
		}
	}
	const excludedId = normalizeString(excludeSaleId)
	return rows.filter((row) => {
		if (!excludedId) return true
		return !(normalizeString(row && row.source_type) === 'sale' && normalizeString(row && row.source_id) === excludedId)
	})
}

function buildBottleFlowStateMap(rows = [], bottleNos = []) {
	const grouped = new Map()
	;(bottleNos || []).forEach((item) => {
		const no = normalizeBottleNoForCreate(item)
		if (no && !grouped.has(no)) grouped.set(no, [])
	})
	;(rows || []).forEach((row) => {
		const no = normalizeBottleNoForCreate(row && row.bottle_no)
		if (!no) return
		if (!grouped.has(no)) grouped.set(no, [])
		grouped.get(no).push(row)
	})
	const map = new Map()
	for (const [bottleNo, bottleRows] of grouped.entries()) {
		map.set(bottleNo, buildBottleFlowStateFromMovementRows(bottleRows))
	}
	return map
}

function normalizeBottleCurrentStatus(value) {
	const text = normalizeString(value).toLowerCase()
	if (['unknown', 'in_station', 'at_customer', 'lost', 'scrapped'].includes(text)) return text
	return ''
}

function shouldSyncBottleCurrentStatus(value) {
	const bottleNo = normalizeBottleNoForCreate(value)
	return Boolean(bottleNo && bottleNo !== '000' && !/^TRUCK-/.test(bottleNo))
}

function bottleQueryValues(numbers) {
	return numbers.flatMap(no => String(Number(no)) === no && Number.isSafeInteger(Number(no)) ? [no, Number(no)] : [no])
}

async function fetchBottleDocsByBottleNos(bottleNos = [], syncOnly = true) {
	const normalizedNos = Array.from(
		new Set((bottleNos || []).map((item) => normalizeBottleNoForCreate(item)).filter(item => item && (!syncOnly || shouldSyncBottleCurrentStatus(item))))
	)
	if (!normalizedNos.length) return []
	const out = []
	for (const chunk of sliceIntoChunks(normalizedNos, 50)) {
		const res = await bottles
			.where({ bottle_no: dbCmd.in(bottleQueryValues(chunk)) })
			.field({
				_id: true, updated_at: true,
				bottle_no: true,
				status: true,
				current_customer_id: true,
				current_customer_name: true
			})
			.limit(chunk.length * 2)
			.get()
		if (!Array.isArray(res.data)) throw Error('钢瓶档案读取不完整')
		out.push(...res.data)
	}
	return out
}

function buildExpectedBottleCurrentState(state = null) {
	if (!state) {
		return {
			status: 'unknown',
			current_customer_id: null,
			current_customer_name: ''
		}
	}
	if (state.has_pending_same_day_back_out) {
		return { skip_reason: 'pending_same_day_back_out' }
	}
	const lastType = normalizeMovementEventType(state.last_effective_type)
	const lastEvent = state.last_effective_event || null
	if (lastType === 'out') {
		return {
			status: 'at_customer',
			current_customer_id: normalizeString(lastEvent && lastEvent.customer_id) || null,
			current_customer_name: normalizeString(lastEvent && lastEvent.customer_name)
		}
	}
	if (lastType === 'back' || lastType === 'fill') {
		return {
			status: 'in_station',
			current_customer_id: null,
			current_customer_name: ''
		}
	}
	return {
		status: 'unknown',
		current_customer_id: null,
		current_customer_name: ''
	}
}

// Only an explicit stock-only entry can establish opening ownership in the absence of physical movements.
async function syncSaleBottleOwnership(before, after, excludeSaleId = '') {
	const docs = [before, after].filter(Boolean)
	const numbers = new Set()
	const openingNos = new Set()
	for (const doc of docs) {
		const moved = bottleNumbers(doc)
		for (const no of moved) numbers.add(no)
		if (!moved.size) {
			for (const no of collectBottleNosFromRows(doc.deposit_rows || [])) {
				numbers.add(no)
				openingNos.add(no)
			}
		}
	}
	return syncBottleCurrentStatusByBottleNos([...numbers], {
		openingNos, customerIds: [...new Set(docs.flatMap(collectSaleCustomerIdsFromDoc))], excludeSaleId
	})
}

// Older source sales can predate the movement projection. Recover their actual out/back rows
// when the last projected movement disappears after an edit or deletion.
async function recoverSaleFlowStates(numbers, states, excludeSaleId) {
	const missing = numbers.filter(no => !states.get(no)?.last_effective_event && !states.get(no)?.has_pending_same_day_back_out)
	if (!missing.length) return
	const sources = new Map()
	for (const no of missing) {
		const indexed = await indexedSales(db, dbCmd, no, Infinity)
		if (!indexed) {
			const rows = await readComplete(sales, {}, { command: dbCmd, source: 'sale_bottle_ownership',
				field: { date: true, created_at: true, customer_id: true, customer_name: true, delivery_customer_id: true,
					delivery_customer_name: true, out_items: true, back_items: true } })
			const wanted = new Set(missing)
			for (const row of rows) {
				if ([...bottleNumbers(row)].some(no => wanted.has(no))) sources.set(row._id, row)
			}
			break
		}
		for (const row of indexed) {
			if (row._id === excludeSaleId || sources.has(row._id)) continue
			const source = (await sales.where({ _id: row._id }).limit(1).get()).data?.[0]
			if (!source) throw Error('钢瓶销售原单已变化，请重试')
			sources.set(row._id, source)
		}
	}
	const events = []
	for (const row of sources.values()) {
		if (row._id === excludeSaleId) continue
		await appendMovementRecords({}, row, row.out_items || [], row.back_items || [],
			{ add: async batch => events.push(...batch) }, row.created_at || 0)
	}
	const recovered = buildBottleFlowStateMap(events, missing)
	for (const no of missing) states.set(no, recovered.get(no))
}

async function syncBottleCurrentStatusByBottleNos(bottleNos = [], { openingNos = new Set(), customerIds = [], excludeSaleId = '' } = {}) {
	const docs = await fetchBottleDocsByBottleNos(bottleNos)
	const numbers = docs.map(doc => normalizeBottleNoForCreate(doc.bottle_no))
	const movements = await fetchBottleMovementRowsByBottleNos(numbers, {excludeSaleId})
	const states = buildBottleFlowStateMap(movements, numbers)
	if (customerIds.length) await recoverSaleFlowStates(numbers, states, excludeSaleId)
	await stock.clarifyStates(rawDb, states, movements, numbers)
	const opening = numbers.filter(no => openingNos.has(no) && !states.get(no)?.last_effective_event && !states.get(no)?.has_pending_same_day_back_out)
	const owners = new Map()
	if (opening.length) {
		for (const id of customerIds) {
			const rows = await fetchCustomerDepositSaleRows(id, '', excludeSaleId)
			const declared = buildCustomerDepositBottleSet(rows.filter(row => !bottleNumbers(row).size))
			for (const no of opening) {
				if (declared.has(no)) owners.set(no, [...(owners.get(no) || []), id])
			}
		}
	}
	const deposit = { updated_total: 0, forced_customer_total: 0, cleared_customer_total: 0, conflict_total: 0 }
	const summary = { target_total: docs.length, updated_total: 0, skipped_pending_total: 0, deposit }
	const openingSet = new Set(opening)
	for (const doc of docs) {
		const no = normalizeBottleNoForCreate(doc.bottle_no)
		let expected = buildExpectedBottleCurrentState(states.get(no))
		if (expected.skip_reason) {
			summary.skipped_pending_total++
			continue
		}
		if (openingSet.has(no)) {
			const ids = owners.get(no) || []
			if (ids.length > 1 || (doc.current_customer_id && !customerIds.includes(doc.current_customer_id))) {
				deposit.conflict_total++
				continue
			}
			if (ids.length) {
				const customer = (await customers.where({ _id: ids[0] }).field({ name: true }).limit(1).get()).data?.[0]
				if (!customer?.name) throw Error('存瓶补录客户不存在')
				expected = { status: 'at_customer', current_customer_id: ids[0], current_customer_name: customer.name }
			}
		}
		if ((normalizeBottleCurrentStatus(doc.status) || 'unknown') === expected.status &&
			(normalizeString(doc.current_customer_id) || null) === expected.current_customer_id &&
			normalizeString(doc.current_customer_name) === expected.current_customer_name) continue
		const write = await bottles.where({ _id: doc._id, updated_at: doc.updated_at === undefined ? dbCmd.exists(false) : doc.updated_at })
			.update({ ...expected, updated_at: Math.max(Date.now(), Number(doc.updated_at || 0) + 1) })
		if (write.updated !== 1) throw Error('钢瓶 ' + no + ' 档案已变化，请重新核对')
		summary.updated_total++
		if (openingSet.has(no)) {
			deposit.updated_total++
			if (expected.current_customer_id) deposit.forced_customer_total++
			else deposit.cleared_customer_total++
		}
	}
	return summary
}

function getBottleFlowActualCustomerName(state) {
	if (!state || !state.last_effective_event) return ''
	if (normalizeMovementEventType(state.last_effective_type) !== 'out') return ''
	return normalizeString(state.last_effective_event.customer_name)
}

function buildBackBottleFlowWarningReason(date, state) {
	const actualCustomerName = getBottleFlowActualCustomerName(state)
	let text = `该瓶不在当前客户截至${date}的应持有瓶清单中`
	if (actualCustomerName) text += `，最近出瓶客户为"${actualCustomerName}"`
	return text
}

function buildOutBottleFlowWarningReason(date, state) {
	const actualCustomerName = getBottleFlowActualCustomerName(state)
	let text = `该瓶截至${date}最近状态仍为出瓶，尚未回瓶`
	if (actualCustomerName) text += `，最近出瓶客户为"${actualCustomerName}"`
	return text
}

function buildBottleFlowWarningSummaryText(warningItems = []) {
	const total = Array.isArray(warningItems) ? warningItems.length : 0
	if (!total) return ''
	const backCount = warningItems.filter((item) => normalizeString(item && item.direction) === 'back').length
	const outCount = warningItems.filter((item) => normalizeString(item && item.direction) === 'out').length
	return `发现 ${total} 条瓶流转预警：回瓶 ${backCount} 条，出瓶 ${outCount} 条。`
}

function buildBottleFlowWarningResponse(warningItems = []) {
	const summaryText = buildBottleFlowWarningSummaryText(warningItems)
	return {
		code: 409,
		msg: summaryText || '请核对瓶号后再提交',
		data: {
			confirmable: true,
			warning_kind: BOTTLE_FLOW_WARNING_KIND,
			warning_items: warningItems,
			summary_text: summaryText
		}
	}
}

async function collectSaleBottleFlowWarnings({
	date,
	customerId,
	outRows = [],
	backRows = [],
	excludeSaleId = ''
} = {}) {
	const targetDate = normalizeString(date)
	const resolvedCustomerId = normalizeString(customerId)
	const backNos = collectBottleNosFromRows(backRows)
	const outNos = collectBottleNosFromRows(outRows)
	const targetBottleNos = Array.from(new Set([...backNos, ...outNos]))
	if (!targetDate || !resolvedCustomerId || !targetBottleNos.length) return []

	const [holding, movementRows] = await Promise.all([
    stockForSite(resolvedCustomerId, targetDate, excludeSaleId),
    fetchBottleMovementRowsByBottleNos(targetBottleNos, { dateEnd: targetDate, excludeSaleId })
  ])
  const depositSet = new Set(holding.bottles)
  const stateMap = buildBottleFlowStateMap(movementRows, targetBottleNos)
  const warningItems = []

	backNos.forEach((bottleNo) => {
		if (depositSet.has(bottleNo)) return
		const state = stateMap.get(bottleNo) || null
		warningItems.push({
			bottle_no: bottleNo,
			direction: 'back',
			reason: buildBackBottleFlowWarningReason(targetDate, state),
			actual_customer_name: getBottleFlowActualCustomerName(state) || ''
		})
	})

	outNos.forEach((bottleNo) => {
		const state = stateMap.get(bottleNo) || null
		if (!state) return
		if (state.has_pending_same_day_back_out) return
		if (normalizeMovementEventType(state.last_effective_type) !== 'out') return
		warningItems.push({
			bottle_no: bottleNo,
			direction: 'out',
			reason: buildOutBottleFlowWarningReason(targetDate, state),
			actual_customer_name: getBottleFlowActualCustomerName(state) || ''
		})
	})

	return warningItems
}

async function getCustomerById(customerId, database = db) {
	const id = normalizeString(customerId)
	if (!id) return null
	const res = await database.collection('crm_customers').doc(id).get()
	// uniCloud transaction doc().get() may return a single object, unlike ordinary reads.
	const doc = (Array.isArray(res.data) ? res.data[0] : res.data) || null
	if (docIsHiddenCustomer(doc)) return null
	return doc
}

function saleMentionsHiddenCustomer(doc, hiddenCustomerIds = []) {
	const hidden = hiddenCustomerIds instanceof Set
		? hiddenCustomerIds
		: new Set((hiddenCustomerIds || []).map((item) => normalizeString(item)).filter(Boolean))
	if (!hidden.size) return false
	const customerId = normalizeString(doc && doc.customer_id)
	const deliveryCustomerId = normalizeString(doc && doc.delivery_customer_id)
	return Boolean((customerId && hidden.has(customerId)) || (deliveryCustomerId && hidden.has(deliveryCustomerId)))
}

function buildHiddenCustomerIdSet(hiddenCustomerIds = []) {
	return hiddenCustomerIds instanceof Set
		? hiddenCustomerIds
		: new Set((hiddenCustomerIds || []).map((item) => normalizeString(item)).filter(Boolean))
}

async function resolveSaleCustomerRefs(selectedCustomerId, database = db) {
	const deliveryCustomer = await getCustomerById(selectedCustomerId, database)
	if (!deliveryCustomer) return { ok: false, code: 400, msg: '客户不存在' }

	let billingCustomer = deliveryCustomer
	const chain = [deliveryCustomer]
	const visited = new Set([normalizeString(deliveryCustomer._id)])
	let parentId = normalizeString(deliveryCustomer.settlement_customer_id)
	for (let depth = 0; parentId && parentId !== normalizeString(billingCustomer._id) && depth < 10; depth += 1) {
		if (visited.has(parentId)) return { ok: false, code: 400, msg: '结算客户绑定存在循环' }
		visited.add(parentId)
		const parent = await getCustomerById(parentId, database)
		if (!parent) return { ok: false, code: 400, msg: '结算客户不存在' }
		billingCustomer = parent
		chain.push(parent)
		parentId = normalizeString(parent.settlement_customer_id)
	}
	if (parentId && parentId !== normalizeString(billingCustomer._id)) {
		return { ok: false, code: 400, msg: '结算客户绑定层级过深' }
	}
	return { ok: true, billingCustomer, deliveryCustomer, chain }
}

function normalizeSalePriceUnit(value) {
	const text = normalizeString(value)
	if (text === 'kg' || text === 'bottle' || text === 'm3') return text
	return ''
}

function resolveSaleDefaultPricing(refs) {
	return require('./mobileSaleTermsLocal').pricing(refs)
}

function inferBizMode(base, outRows, backRows, agentRows) {
	const bizMode = normalizeString(base.bizMode)
	if (bizMode === 'bottle' || bizMode === 'truck' || bizMode === 'agent_sale') return bizMode
	if (agentRows.length > 0) return 'agent_sale'
	if (normalizeString(base.truckNo)) return 'truck'
	if (outRows.length > 0 || backRows.length > 0) return 'bottle'
	return ''
}

function normalizeBizModeValue(value) {
	const text = normalizeString(value)
	if (text === 'truck' || text === 'agent_sale' || text === 'bottle') return text
	return 'bottle'
}

function normalizePaymentStatusValue(value) {
	const status = normalizePaymentStatus(value)
	if (status === 'paid' || status === 'partial' || status === 'unpaid') return status
	if (status === '已结清') return 'paid'
	if (status === '部分付') return 'partial'
	if (status === '未付款') return 'unpaid'
	return ''
}

function computeFlow(base, priceUnit) {
	let flowIndexPrev = toNumber(base.flow_index_prev, null)
	let flowIndexCurr = toNumber(base.flow_index_curr, null)
	let flowVolumeM3 = toNumber(base.flow_volume_m3, null)
	const flowTheoryRatio = toNumber(base.flow_theory_ratio, null)

	if (flowVolumeM3 == null && flowIndexPrev != null && flowIndexCurr != null) {
		const diff = flowIndexCurr - flowIndexPrev
		flowVolumeM3 = diff >= 0 ? diff : 0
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

function resolveTruckReferenceNetValue(rawTruckGrossDiff, rawTruckOutGross, rawTruckBackGross) {
	const outGross = rawTruckOutGross === '' || rawTruckOutGross == null ? null : toNumber(rawTruckOutGross, null)
	const backGross = rawTruckBackGross === '' || rawTruckBackGross == null ? null : toNumber(rawTruckBackGross, null)
	if (outGross != null && backGross != null) {
		return Math.max(outGross - backGross, 0)
	}
	const grossDiff = rawTruckGrossDiff === '' || rawTruckGrossDiff == null ? null : toNumber(rawTruckGrossDiff, null)
	if (grossDiff != null && Number.isFinite(grossDiff) && grossDiff > 0) return grossDiff
	return 0
}

function resolveTruckSettlementNetValue(rawTruckSaleNet, rawTruckSettleTare, rawTruckSettleGross) {
	const settleTare = rawTruckSettleTare === '' || rawTruckSettleTare == null ? null : toNumber(rawTruckSettleTare, null)
	const settleGross = rawTruckSettleGross === '' || rawTruckSettleGross == null ? null : toNumber(rawTruckSettleGross, null)
	if (settleTare != null && settleGross != null) {
		return Math.max(settleGross - settleTare, 0)
	}
	const explicit = rawTruckSaleNet === '' || rawTruckSaleNet == null ? null : toNumber(rawTruckSaleNet, null)
	if (explicit != null && Number.isFinite(explicit) && explicit > 0) return explicit
	return 0
}

function resolveTruckBillableNetValue({
	priceUnit = 'kg',
	rawTruckGrossDiff = null,
	rawTruckSaleNet = null,
	rawTruckOutGross = null,
	rawTruckBackGross = null,
	rawTruckSettleTare = null,
	rawTruckSettleGross = null
} = {}) {
	const referenceNet = resolveTruckReferenceNetValue(rawTruckGrossDiff, rawTruckOutGross, rawTruckBackGross)
	if (normalizeString(priceUnit) === 'kg') {
		const settlementNet = resolveTruckSettlementNetValue(rawTruckSaleNet, rawTruckSettleTare, rawTruckSettleGross)
		if (settlementNet > 0) return settlementNet
	}
	return referenceNet
}

function resolveTruckSaleNetValue(rawTruckGrossDiff, rawTruckSaleNet, rawTruckOutGross, rawTruckBackGross) {
	const referenceNet = resolveTruckReferenceNetValue(rawTruckGrossDiff, rawTruckOutGross, rawTruckBackGross)
	if (referenceNet > 0) return referenceNet
	const explicit = rawTruckSaleNet === '' || rawTruckSaleNet == null ? null : toNumber(rawTruckSaleNet, null)
	if (explicit != null && Number.isFinite(explicit) && explicit > 0) return explicit
	return 0
}

const computeAmounts = saleAccounting.computeAmounts

function resolveSaleGasMovementKind(bizMode) {
	const normalized = normalizeString(bizMode).toLowerCase()
	if (normalized === 'agent_sale') return 'sale_agent_sale'
	if (normalized === 'truck') return 'sale_truck'
	return 'sale_bottle'
}

function sumWeights(rows = [], key = 'net') {
	return (Array.isArray(rows) ? rows : []).reduce((sum, row) => sum + (toNumber(row && row[key], 0) || 0), 0)
}

function resolveSaleInventoryKg({ bizMode, saleDoc, amounts }) {
	const normalized = normalizeString(bizMode).toLowerCase() || 'bottle'
	if (normalized === 'agent_sale') return sumWeights(saleDoc && saleDoc.agent_sale_items, 'fill_weight')
	if (normalized === 'truck') {
		const truckSaleNet = resolveTruckBillableNetValue({
			priceUnit: normalizeString(saleDoc && saleDoc.price_unit) || 'kg',
			rawTruckGrossDiff: saleDoc && saleDoc.truck_gross_diff,
			rawTruckSaleNet: saleDoc && saleDoc.truck_sale_net,
			rawTruckOutGross: saleDoc && saleDoc.truck_out_gross,
			rawTruckBackGross: saleDoc && saleDoc.truck_back_gross,
			rawTruckSettleTare: saleDoc && saleDoc.truck_settle_tare,
			rawTruckSettleGross: saleDoc && saleDoc.truck_settle_gross
		})
		if (truckSaleNet > 0) return truckSaleNet
		const truckReferenceNet = resolveTruckReferenceNetValue(
			saleDoc && saleDoc.truck_gross_diff,
			saleDoc && saleDoc.truck_out_gross,
			saleDoc && saleDoc.truck_back_gross
		)
		if (truckReferenceNet > 0) return truckReferenceNet
		const outNet = sumWeights(saleDoc && saleDoc.out_items, 'net')
		if (outNet > 0) return outNet
		const fallback = toNumber(amounts && amounts.total_net_weight, 0) || 0
		return fallback
	}
	const outNetTotal = toNumber(amounts && amounts.out_net_total, null)
	const backNetTotal = toNumber(amounts && amounts.back_net_total, null)
	if (outNetTotal != null && backNetTotal != null) return outNetTotal - backNetTotal
	return sumWeights(saleDoc && saleDoc.out_items, 'net') - sumWeights(saleDoc && saleDoc.back_items, 'net')
}

function buildSaleGasMovementPayload({ sourceId, saleDoc, bizMode, amounts, now = Date.now(), user = null }) {
	const normalizedSourceId = normalizeString(sourceId)
	if (!normalizedSourceId) return null
	const normalizedBizMode = normalizeString(bizMode).toLowerCase() || 'bottle'
	const saleKg = resolveSaleInventoryKg({ bizMode: normalizedBizMode, saleDoc, amounts })
	const qT = kgToTon(saleKg)
	if (!(typeof qT === 'number' && Number.isFinite(qT) && qT !== 0)) return null
	const movementKind = resolveSaleGasMovementKind(normalizedBizMode)
	const note = normalizeString(saleDoc && saleDoc.remark)
	const hasTruckSettlementBasis =
		normalizedBizMode === 'truck'
			&& (
				(saleDoc && saleDoc.truck_settle_tare != null)
				|| (saleDoc && saleDoc.truck_settle_gross != null)
				|| (saleDoc && saleDoc.truck_loss_kg != null)
			)
	const truckReferenceNet =
		normalizedBizMode === 'truck'
			? resolveTruckReferenceNetValue(
				saleDoc && saleDoc.truck_gross_diff,
				saleDoc && saleDoc.truck_out_gross,
				saleDoc && saleDoc.truck_back_gross
			)
			: 0
	const truckSettlementNet =
		normalizedBizMode === 'truck' && hasTruckSettlementBasis
			? resolveTruckSettlementNetValue(
				saleDoc && saleDoc.truck_sale_net,
				saleDoc && saleDoc.truck_settle_tare,
				saleDoc && saleDoc.truck_settle_gross
			)
			: 0
	const truckNetDiffKg = normalizedBizMode === 'truck' && hasTruckSettlementBasis ? fix2(truckSettlementNet - truckReferenceNet) : 0
	const truckLossKg = normalizedBizMode === 'truck' && hasTruckSettlementBasis ? fix2(Math.max(truckReferenceNet - truckSettlementNet, 0)) : 0
	const movementNote = truckLossKg > 0 ? `${note ? `${note}；` : ''}净重误差计损耗 ${truckLossKg}kg` : note
	const truckDiffKg =
		normalizedBizMode === 'truck'
			? truckNetDiffKg
			: 0

	return {
		event_day: normalizeEventDay(saleDoc && saleDoc.date, now),
		event_at: parseEventAt(saleDoc && saleDoc.date, now),
		source_type: 'sale',
		source_id: normalizedSourceId,
		movement_kind: movementKind,
		asset_delta_t: inventoryTon(-qT),
		station_delta_t: 0,
		in_bottle_delta_t: normalizedBizMode === 'truck' ? 0 : inventoryTon(-qT),
		note: movementNote,
		meta: {
			biz_mode: normalizedBizMode,
			q_kg: roundTon(Number(saleKg) || 0),
			truck_diff_kg: truckDiffKg,
			truck_reference_kg: normalizedBizMode === 'truck' ? fix2(truckReferenceNet) : 0,
			truck_settlement_kg: normalizedBizMode === 'truck' ? fix2(truckSettlementNet) : 0,
			truck_loss_kg: normalizedBizMode === 'truck' ? truckLossKg : 0,
			inventory_scope: normalizedBizMode === 'truck' ? 'truck' : 'bottle'
		},
		created_at: now,
		created_by: user?._id || null,
		created_by_name: user?.username || ''
	}
}

async function replaceSaleGasInventoryMovement({ sourceId, saleDoc, bizMode, amounts, now = Date.now(), user = null }) {
	const normalizedSourceId = normalizeString(sourceId)
	if (!normalizedSourceId) return
	await gasInventoryMovements.where({ source_type: 'sale', source_id: normalizedSourceId }).remove()
	const payload = buildSaleGasMovementPayload({
		sourceId: normalizedSourceId,
		saleDoc,
		bizMode,
		amounts,
		now,
		user
	})
	if (!payload) return
	await gasInventoryMovements.add(payload)
}

async function removeSaleGasInventoryMovement(sourceId) {
	const normalizedSourceId = normalizeString(sourceId)
	if (!normalizedSourceId) return
	await gasInventoryMovements.where({ source_type: 'sale', source_id: normalizedSourceId }).remove()
}

function isMissingCollectionError(err) {
	const msg = normalizeString(err && (err.message || err.errMsg || err.errDetail || ''))
	return /not found collection/i.test(msg)
}

function normalizePaymentStatus(value) {
	const text = normalizeString(value)
	if (!text) return 'unpaid'
	if (text === '已结清' || text === 'paid') return 'paid'
	if (text === '部分付' || text === 'partial') return 'partial'
	if (text === '未付款' || text === 'unpaid' || text === '挂账') return 'unpaid'
	return text
}

function normalizeSettlementMode(value, fallback = 'sale') {
	const text = normalizeString(value)
	if (text === 'customer_flow' || text === 'sale') return text
	return fallback
}

function normalizeYmdDate(value, fallback = '') {
	const text = normalizeString(value)
	if (!text) return fallback
	const match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/)
	if (match) return match[0]
	const parsed = Date.parse(text)
	if (!Number.isFinite(parsed) || parsed <= 0) return fallback
	const d = new Date(parsed)
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function monthStartOf(dateText, fallback = '') {
	const normalized = normalizeYmdDate(dateText, '')
	if (!normalized) return fallback
	return `${normalized.slice(0, 7)}-01`
}

function normalizePaymentMethod(value, paymentStatus = 'unpaid') {
	const status = normalizePaymentStatus(paymentStatus)
	if (status === 'unpaid') return 'on_account'
	const text = normalizeString(value).toLowerCase()
	if (text === 'cash' || text === '现金') return 'cash'
	if (text === 'bank' || text === '银行' || text === '转账' || text === '银行转账') return 'bank'
	if (text === 'wechat' || text === '微信') return 'wechat'
	if (text === 'alipay' || text === '支付宝') return 'alipay'
	if (text === 'check' || text === 'cheque' || text === '支票') return 'check'
	if (text === 'on_account' || text === '挂账') return 'cash'
	return 'cash'
}

function nearlyEqual(a, b, eps = 0.01) {
	return Math.abs(a - b) < eps
}

function resolveEffectiveShouldReceive(shouldReceive, roundingAmount) {
	const should = fix2(toNumber(shouldReceive, 0))
	const rounding = Math.max(toNumber(roundingAmount, 0), 0)
	if (should > 0) return fix2(should - rounding)
	if (should < 0) return fix2(should + rounding)
	return 0
}

function computeSettlementOutstanding(shouldReceive, amountReceived, roundingAmount) {
	const effectiveShould = resolveEffectiveShouldReceive(shouldReceive, roundingAmount)
	const received = fix2(toNumber(amountReceived, 0))
	return fix2(effectiveShould - received)
}

function validateSettlement({ shouldReceive, paymentStatus, paymentMethod, amountReceived, roundingAmount }) {
	const should = fix2(toNumber(shouldReceive, 0))
	const rounding = Math.max(toNumber(roundingAmount, 0), 0)
	const effectiveShould = resolveEffectiveShouldReceive(should, rounding)

	if (rounding < 0) return { ok: false, msg: '抹零金额不能为负数' }
	if (Math.abs(rounding) > Math.abs(should || 0)) return { ok: false, msg: '抹零金额不能超过应收/应退金额' }

	const received = toNumber(amountReceived, 0)
	const status = normalizePaymentStatus(paymentStatus)
	const method = normalizePaymentMethod(paymentMethod, status)
	if (status === 'unpaid' && method !== 'on_account') return { ok: false, msg: '未付款状态必须选择挂账' }
	if (status !== 'unpaid' && method === 'on_account' && !nearlyEqual(received, 0)) {
		return { ok: false, msg: '已收款场景不能选择挂账' }
	}
	if (should < 0 && received > 0) return { ok: false, msg: '退款场景实收需为负数' }

	if (status === 'unpaid') {
		if (!nearlyEqual(received, 0)) return { ok: false, msg: '结算金额与付款状态不一致' }
	} else if (status === 'partial') {
		if (effectiveShould > 0) {
			if (!(received > 0 && received < effectiveShould)) return { ok: false, msg: '结算金额与付款状态不一致' }
		} else if (effectiveShould < 0) {
			if (!(received < 0 && received > effectiveShould)) return { ok: false, msg: '结算金额与付款状态不一致' }
		} else {
			return { ok: false, msg: '结算金额与付款状态不一致' }
		}
	} else if (status === 'paid') {
		if (effectiveShould > 0 && received < 0 && !nearlyEqual(received, 0)) {
			return { ok: false, msg: '结算金额与付款状态不一致' }
		}
		if (effectiveShould < 0 && received < effectiveShould && !nearlyEqual(received, effectiveShould)) {
			return { ok: false, msg: '结算金额与付款状态不一致' }
		}
		if (effectiveShould === 0 && !nearlyEqual(received, 0)) return { ok: false, msg: '结算金额与付款状态不一致' }
	}

	return { ok: true }
}

const RECEIVABLE_ACCOUNT = { code: '1122', name: '应收账款' }
const REVENUE_ACCOUNT = { code: '6001', name: '主营业务收入' }
const CASH_ACCOUNT = { code: '1001', name: '库存现金' }
const BANK_ACCOUNT = { code: '1002', name: '银行存款' }
const WECHAT_ACCOUNT = { code: '1002-WECHAT', name: '银行存款-微信' }
const ALIPAY_ACCOUNT = { code: '1002-ALIPAY', name: '银行存款-支付宝' }
const CHECK_ACCOUNT = { code: '1002-CHECK', name: '银行存款-支票' }

function resolvePaymentAccount(paymentMethod) {
	const text = normalizeString(paymentMethod).toLowerCase()
	if (!text || text === 'on_account' || text === '挂账') return null
	if (text === 'cash' || text === '现金') return CASH_ACCOUNT
	if (text === 'bank' || text === '银行' || text === '转账' || text === '银行转账') return BANK_ACCOUNT
	if (text === 'wechat' || text === '微信') return WECHAT_ACCOUNT
	if (text === 'alipay' || text === '支付宝') return ALIPAY_ACCOUNT
	if (text === 'check' || text === 'cheque' || text === '支票') return CHECK_ACCOUNT
	return null
}

function normalizePeriod(date) {
	const value = normalizeString(date)
	const parts = value.split('-')
	if (parts.length < 2) return ''
	return `${parts[0]}-${parts[1]}`
}

function generateVoucherNo(date) {
	const day = String(date || '').replace(/-/g, '')
	const suffix = String(Date.now() % 100000).padStart(5, '0')
	return `V-${day || '00000000'}-${suffix}`
}

function buildSaleVoucherEntries(saleDoc, shouldReceive, amountReceived) {
	const summary = normalizeString(saleDoc.customer_name) + ' 销售收入'
	const receivedRaw = toNumber(amountReceived, 0)
	const total = fix2(shouldReceive)
	if (total === 0) return []

	const paymentAccount = resolvePaymentAccount(saleDoc && saleDoc.payment_method)

	if (total < 0) {
		const refundTotal = fix2(Math.abs(total))
		const refundPaid = paymentAccount && receivedRaw < 0
			? fix2(Math.min(Math.abs(receivedRaw), refundTotal))
			: 0
		const refundRemain = fix2(refundTotal - refundPaid)
		const entries = []

		if (refundPaid > 0 && paymentAccount) {
			entries.push({
				account_code: paymentAccount.code,
				account_name: paymentAccount.name,
				direction: 'credit',
				amount: refundPaid,
				summary
			})
		}
		if (refundRemain > 0) {
			entries.push({
				account_code: RECEIVABLE_ACCOUNT.code,
				account_name: RECEIVABLE_ACCOUNT.name,
				direction: 'credit',
				amount: refundRemain,
				summary
			})
		}
		entries.push({
			account_code: REVENUE_ACCOUNT.code,
			account_name: REVENUE_ACCOUNT.name,
			direction: 'debit',
			amount: refundTotal,
			summary
		})
		return entries
	}

	let received = fix2(Math.min(receivedRaw, total))
	let receivable = fix2(total - received)
	if (!paymentAccount) {
		received = 0
		receivable = total
	}

	const entries = []
	if (received > 0 && paymentAccount) {
		entries.push({
			account_code: paymentAccount.code,
			account_name: paymentAccount.name,
			direction: 'debit',
			amount: received,
			summary
		})
	}
	if (receivable > 0) {
		entries.push({
			account_code: RECEIVABLE_ACCOUNT.code,
			account_name: RECEIVABLE_ACCOUNT.name,
			direction: 'debit',
			amount: receivable,
			summary
		})
	}
	entries.push({
		account_code: REVENUE_ACCOUNT.code,
		account_name: REVENUE_ACCOUNT.name,
		direction: 'credit',
		amount: total,
		summary
	})
	return entries
}

// All edits (including PDA appends) publish the draft and its entries in the source transaction.
function writeSaleSource(db, before, after, write, pickup, backfill, hooks) {
	return persistSaleSource(db, before, after, write, pickup, backfill, {
		...hooks,
		syncDraft: async tx => syncSaleVoucher(pickup?.user || { _id: after.updated_by, username: after.updated_by_name }, after, tx)
	})
}

async function syncSaleVoucher(user, saleDoc, database) {
	const { amounts } = computeSaleAmountsForDoc(saleDoc)
	const vouchers = database.collection('crm_vouchers')
	const voucherEntries = database.collection('crm_voucher_entries')
	const shouldReceive = resolveEffectiveShouldReceive(
		toNumber(amounts.should_receive, 0),
		toNumber(amounts.rounding_amount, 0)
	)
	const entriesRows = buildSaleVoucherEntries(saleDoc, shouldReceive, saleDoc.amount_received)
	const totals = entriesRows.reduce(
		(acc, row) => {
			if (row.direction === 'debit') acc.debit += row.amount
			else acc.credit += row.amount
			return acc
		},
		{ debit: 0, credit: 0 }
	)

	const period = normalizePeriod(saleDoc.date)
	const source = `sale:${saleDoc._id}`
	const now = Date.now()
	const summary = normalizeString(saleDoc.customer_name) + ' 销售收入'

	const existRes = await vouchers.where({ source }).limit(2).get()
	if (!Array.isArray(existRes.data) || existRes.data.length > 1) throw new Error('销售凭证读取不完整或存在重复')
	const exist = existRes.data[0]
	if (exist?.status === 'posted') return
	if (exist && exist.status !== 'draft') throw Object.assign(new Error('凭证状态已变化'), { cycleCode: 409 })
	if (!entriesRows.length) {
		if (exist) {
			await voucherEntries.where({ voucher_id: exist._id }).remove()
			await vouchers.doc(exist._id).remove()
		}
		return
	}
	const voucherNo = exist?.voucher_no || (saleDoc.web_save_operation_key
		? `XS-${saleDoc.date.replace(/-/g, '')}-${saleDoc._id}` : generateVoucherNo(saleDoc.date))
	const header = {
		date: saleDoc.date,
		period,
		voucher_no: voucherNo,
		summary,
		status: 'draft',
		total_debit: fix2(totals.debit),
		total_credit: fix2(totals.credit),
		created_at: exist?.created_at || now,
		created_by: exist?.created_by || user?._id || null,
		created_by_name: exist?.created_by_name || user?.username || '',
		updated_at: Math.max(now, Number(exist?.updated_at || 0) + 1),
		posted_at: null,
		posted_by: null,
		posted_by_name: '',
		source
	}

	let voucherId = exist?._id || null
	if (voucherId) {
		await vouchers.doc(voucherId).update(header)
		await voucherEntries.where({ voucher_id: voucherId }).remove()
	} else {
		const res = await vouchers.add({ ...header, _id: webSave.hash(['sale-voucher', source]).slice(0, 24) })
		voucherId = res.id
	}

	const entryDocs = entriesRows.map((row, index) => ({
		_id: webSave.hash(['sale-voucher-entry', voucherId, index]).slice(0, 24),
		voucher_id: voucherId,
		voucher_no: voucherNo,
		date: saleDoc.date,
		period,
		account_code: row.account_code,
		account_name: row.account_name,
		direction: row.direction,
		amount: row.amount,
		summary: row.summary,
		aux: {
			customer_id: saleDoc.customer_id || null,
			customer_name: saleDoc.customer_name || '',
			source_type: 'sale',
			source_id: saleDoc._id
		},
		created_at: now
	}))

	if (entryDocs.length) await voucherEntries.add(entryDocs)
	return voucherId
}

async function triggerAnomalyTouchV2(user, token, bottleNosOrPayload, requestId, mobileCapability = null) {
	const payload =
		Array.isArray(bottleNosOrPayload) || bottleNosOrPayload == null
			? { bottleNos: bottleNosOrPayload || [], truckNos: [] }
			: bottleNosOrPayload
	const normalizedBottleNos = Array.from(
		new Set(
			(payload.bottleNos || [])
				.map((item) => normalizeBottleNoForCreate(item))
				.filter(Boolean)
		)
	)
	const normalizedTruckNos = Array.from(
		new Set(
			(payload.truckNos || [])
				.map((item) => normalizeBottleNoForCreate(item))
				.filter(Boolean)
		)
	)
	if (!normalizedBottleNos.length && !normalizedTruckNos.length) return { ok: true, warning: '' }

	try {
		const res = await uniCloud.callFunction({
			name: 'crm-bottle-anomaly',
			data: {
				action: 'touchV2',
				token,
				...(mobileCapability ? { mobile_sale_capability: mobileCapability } : {}),
				request_id: requestId,
				data: {
					bottle_nos: normalizedBottleNos,
					truck_nos: normalizedTruckNos,
					batch_size: 120,
					max_events_per_round: 800,
					max_ms_per_round: 2200,
					max_writes_per_round: 120
				}
			}
		})
		const result = res && res.result ? res.result : {}
		if (result.code === 0) {
			if (!result.data?.job_id) return { ok: false, warning: '异常刷新任务未成功排队' }
			if (mobileCapability) return { ok: result.data.status !== 'failed', warning: result.data.status === 'failed' ? '异常刷新失败，请管理员核查' : '', job: {
				id: result.data.job_id, state: result.data.done === true ? 'complete' : result.data.status
			} }
			if (result.data.status === 'failed') return { ok: false, warning: '异常刷新任务未成功排队' }
			if (result.data.done === false) return { ok: true, warning: '异常刷新已排队，后台继续处理' }
			return { ok: true, warning: '' }
		}
		const warning = normalizeString(result.msg) || '异常增量扫描触发失败'
		await recordLog(
			user,
			'sale_anomaly_touch_v2_failed',
			{ bottle_nos: normalizedBottleNos, truck_nos: normalizedTruckNos, msg: warning },
			requestId
		)
		return { ok: false, warning }
	} catch (err) {
		const warning = normalizeString(err && err.message) || '异常增量扫描触发失败'
		await recordLog(
			user,
			'sale_anomaly_touch_v2_failed',
			{ bottle_nos: normalizedBottleNos, truck_nos: normalizedTruckNos, msg: warning },
			requestId
		)
		return { ok: false, warning }
	}
}

async function syncFillingStartLossAdjustments(user, token, bottleNos = [], requestId, logAction = 'sale_filling_start_loss_sync_failed', mobileCapability = null) {
	const normalizedBottleNos = Array.from(
		new Set(
			(bottleNos || [])
				.map((item) => normalizeBottleNoForCreate(item))
				.filter(Boolean)
		)
	)
	if (!normalizedBottleNos.length) return { ok: true, warning: '', data: null }
	try {
		const res = await uniCloud.callFunction({
			name: 'crm-filling',
			data: {
				action: 'syncStartLossAdjustmentsV1',
				token,
				...(mobileCapability ? { mobile_sale_capability: mobileCapability } : {}),
				request_id: requestId,
				data: {
					bottle_nos: normalizedBottleNos
				}
			}
		})
		const result = res && res.result ? res.result : {}
		// Older crm-filling builds return no completion; newer ones report partial/error explicitly.
		const completion = normalizeString(result.data && result.data.completion)
		if (result.code === 0 && (!completion || completion === 'complete' || completion === 'complete_with_review')) {
			return { ok: true, warning: '', data: result.data || null }
		}
		const warning = result.code === 0
			? `灌装上秤差补算未全部完成（${completion}）`
			: normalizeString(result.msg) || '灌装上秤差自动补算失败'
		await recordLog(user, logAction, { bottle_nos: normalizedBottleNos, msg: warning, completion }, requestId)
		return { ok: false, warning }
	} catch (err) {
		const warning = normalizeString(err && err.message) || '灌装上秤差自动补算失败'
		await recordLog(user, logAction, { bottle_nos: normalizedBottleNos, msg: warning }, requestId)
		return { ok: false, warning }
	}
}

function resolveRegBridgeTimeoutMs() {
	const raw = Number(process.env.REG_BRIDGE_ENQUEUE_TIMEOUT_MS || 1200)
	if (!Number.isFinite(raw)) return 1200
	return Math.min(Math.max(Math.floor(raw), 300), 5000)
}

function withTimeout(promise, timeoutMs, message) {
	const timeout = Math.max(Number(timeoutMs) || 0, 1)
	return new Promise((resolve, reject) => {
		let settled = false
		const timer = setTimeout(() => {
			if (settled) return
			settled = true
			reject(new Error(message || `timeout(${timeout}ms)`))
		}, timeout)
		promise
			.then((value) => {
				if (settled) return
				settled = true
				clearTimeout(timer)
				resolve(value)
			})
			.catch((err) => {
				if (settled) return
				settled = true
				clearTimeout(timer)
				reject(err)
			})
	})
}

async function enqueueRegBridge(action, data, token, requestId, user, logAction = '', awaitResult = false) {
	const normalizedAction = normalizeString(action)
	if (!normalizedAction) return ''
	try {
		const callPromise = uniCloud.callFunction({
			name: 'crm-reg-bridge',
			data: {
				action: normalizedAction,
				token,
				request_id: requestId,
				data: data && typeof data === 'object' ? data : {}
			}
		})
		const timeoutMs = resolveRegBridgeTimeoutMs()
		const res = awaitResult ? await callPromise : await withTimeout(callPromise, timeoutMs, `crm-reg-bridge ${normalizedAction} timeout`)
		const result = res && res.result ? res.result : {}
		if (result.code === 0 || result.code === '0') return ''
		const warning = normalizeString(result.msg) || '监管同步入队失败'
		await recordLog(
			user,
			logAction || 'sale_reg_enqueue_failed',
			{ reg_action: normalizedAction, warning },
			requestId
		)
		return warning
	} catch (err) {
		const warning = normalizeString(err && err.message) || '监管同步入队失败'
		await recordLog(
			user,
			logAction || 'sale_reg_enqueue_failed',
			{ reg_action: normalizedAction, warning },
			requestId
		)
		return warning
	}
}

async function callCustomerSettlement(action, data, token, requestId, mobileCapability = null) {
	try {
		const res = await uniCloud.callFunction({
			name: 'crm-customer-settlement',
			data: {
				action,
				token,
				...(mobileCapability ? { mobile_sale_capability: mobileCapability } : {}),
				request_id: requestId,
				data: data || {}
			}
		})
		return res && res.result ? res.result : {}
	} catch (err) {
		return {
			code: 500,
			msg: normalizeString(err && err.message) || '客户结算引擎调用失败'
		}
	}
}

async function syncOffsetCreditForSale(saleDoc, token, requestId) {
	const data = { customer_id: saleDoc.customer_id, sale_id: saleDoc._id, operation_id: saleDoc.offset_sync_revision, expected_updated_at: saleDoc.updated_at }
	let result
	try { result = await callCustomerSettlement('syncSaleOffsetCreditV1', data, token, requestId) }
	catch (error) { result = { code: 500, msg: error.message || '同步结果待查询' } }
	if (result.code !== 0) {
		try { await sales.where({ _id: saleDoc._id, offset_sync_revision: saleDoc.offset_sync_revision }).update({ offset_sync_error: result.msg || '同步结果待查询' }) } catch (_) { /* original revision remains queryable */ }
	}
	const warning = result.code !== 0 ? `冲抵入池待处理：${result.msg || '请查询原操作结果'}` : result.data?.balance_refresh_pending ? '冲抵入池已完成，客户余额显示待刷新' : ''
	return { warning, sale_id: saleDoc._id, operation_id: saleDoc.offset_sync_revision, status: result.code === 0 ? 'completed' : 'pending', code: result.code, balance_refresh_pending: Boolean(result.data?.balance_refresh_pending) }
}

function retainedOffsetSync(saleDoc) {
	if (!saleDoc.offset_sync_revision || saleDoc.offset_sync_status === 'completed') return null
	return { warning: '原冲抵入池结果待核，请使用“重试入池”查询原操作后处理', sale_id: saleDoc._id,
		operation_id: saleDoc.offset_sync_revision, status: 'pending', code: 409 }
}

async function retryOffsetSyncV1(user, data, requestId, token) {
	void user
	const id = normalizeString(data.sale_id || data.recordId)
	if (!id) return { code: 400, msg: 'sale_id 必填' }
	const response = await sales.where({ _id: id }).limit(1).get()
	const sale = Array.isArray(response.data) ? response.data[0] : response.data
	if (!sale || saleMentionsHiddenCustomer(sale, await fetchHiddenCustomerIds(customers))) return { code: 404, msg: '记录不存在' }
	if (!sale.offset_sync_revision) return { code: 409, msg: '该历史单据没有新同步操作，须先核查并确认修正范围' }
	const operationId = normalizeString(data.operation_id || sale.offset_sync_revision)
	const prior = await callCustomerSettlement('getSaleOffsetSyncOperationV1', { customer_id: sale.customer_id, sale_id: id, operation_id: operationId }, token, requestId)
	if (prior.code !== 0) return { code: prior.code || 500, msg: prior.msg || '原入池结果查询失败，请稍后重试' }
	if (prior.data?.status === 'completed' && !prior.data.balance_refresh_pending) return { code: 0, msg: '冲抵入池已确认', data: prior.data }
	if (prior.data?.status !== 'completed' && sale.offset_sync_revision !== operationId) return { code: 409, msg: '原入池操作版本已变化，请刷新核对' }
	const result = await syncOffsetCreditForSale({ ...sale, offset_sync_revision: operationId,
		...(prior.data?.status === 'completed' ? { updated_at: prior.data.source_updated_at } : {}) }, token, requestId)
	return { code: result.code, msg: result.warning || '冲抵入池已确认', data: result }
}

function retainedOffsetUse(saleDoc) {
	if (!saleDoc.offset_use_revision || saleDoc.offset_use_status !== 'pending') return null
	return { warning: '原使用冲抵结果待核，请查询并继续原操作；不要再次保存来重试', sale_id: saleDoc._id,
		operation_id: saleDoc.offset_use_revision, status: 'pending', code: 409 }
}

async function offsetUseResult(saleDoc, response, user, requestId) {
	const completed = response?.code === 0 && response.data?.status === 'completed' && response.data.operation_id === saleDoc.offset_use_revision && Number.isFinite(Number(response.data.applied_amount))
	const result = { ...(response?.data || {}), sale_id: saleDoc._id, operation_id: saleDoc.offset_use_revision,
		status: completed ? 'completed' : 'pending', code: completed ? 0 : response?.code || 500 }
	const warnings = []
	if (!completed) {
		warnings.push(`使用冲抵待核对：${response?.code === 0 ? '返回结果缺少原操作确认，请查询原操作结果' : response?.msg || '请查询原操作结果'}`)
		try { await sales.where({ _id: saleDoc._id, offset_use_revision: saleDoc.offset_use_revision, offset_use_status: 'pending' }).update({ offset_use_error: warnings[0] }) } catch (_) { /* The pending identity was saved with the sale. */ }
	} else {
		if (result.balance_refresh_pending) warnings.push('使用冲抵已保存，客户汇总刷新待完成')
		if (toNumber(result.applied_amount, 0) > 0) {
			try { await resyncSaleVoucherById(user, saleDoc._id, requestId) }
			catch (_) { warnings.push('使用冲抵已保存，凭证同步待核对') }
		}
	}
	result.warning = warnings.join('；')
	return result
}

async function applyOffsetUseForSale(saleDoc, user, token, requestId) {
	const response = await callCustomerSettlement('autoApplyPrepayToSaleV1', {
		sale_id: saleDoc._id, operation_id: saleDoc.offset_use_revision, exclude_offset_credit: false
	}, token, requestId)
	return offsetUseResult(saleDoc, response, user, requestId)
}

async function retryOffsetUseV1(user, data, requestId, token) {
	if (!canUseSaleOffsetCredit(user)) return { code: 403, msg: '当前账号无使用冲抵款权限，请联系超级管理员授权' }
	const id = normalizeString(data.sale_id || data.recordId)
	if (!id) return { code: 400, msg: 'sale_id 必填' }
	const response = await sales.where({ _id: id }).limit(1).get()
	const sale = Array.isArray(response.data) ? response.data[0] : response.data
	if (!sale || saleMentionsHiddenCustomer(sale, await fetchHiddenCustomerIds(customers))) return { code: 404, msg: '记录不存在' }
	const operationId = normalizeString(data.operation_id || sale.offset_use_revision)
	if (!operationId || !sale.offset_use_revision) return { code: 409, msg: '该历史单据没有已登记的使用冲抵操作，须先核查并确认修正范围' }
	const scope = { customer_id: sale.customer_id, sale_id: id, operation_id: operationId }
	const prior = await callCustomerSettlement('getSaleOffsetUseOperationV1', scope, token, requestId)
	let result
	if (prior.code !== 0 || !['saved', 'not_found'].includes(prior.data?.status)) {
		result = { sale_id: id, operation_id: operationId, status: 'pending', code: prior.code || 500,
			warning: prior.msg || '原使用冲抵结果尚未查明，未发起新的分配' }
	} else if (prior.data.status === 'saved' && !prior.data.result?.balance_refresh_pending) {
		result = await offsetUseResult({ ...sale, offset_use_revision: operationId }, { code: 0, data: prior.data.result }, user, requestId)
	} else {
		if (prior.data.status === 'not_found' && (sale.offset_use_revision !== operationId || sale.offset_use_status !== 'pending' || !toBoolean(sale.apply_offset_credit, false))) {
			return { code: 409, msg: '原使用冲抵授权已变化，请刷新核对，未重新分配' }
		}
		if (prior.data.status === 'not_found' && sale.offset_sync_status === 'pending') return { code: 409, msg: '请先确认本单原入池结果，再查询并继续使用冲抵', data: { offset_use: retainedOffsetUse(sale) } }
		result = await applyOffsetUseForSale({ ...sale, offset_use_revision: operationId }, user, token, requestId)
	}
	return { code: result.code, msg: result.warning || '本单使用冲抵已确认', data: { warning: result.warning, offset_use: result } }
}

async function resyncSaleVoucherById(user, saleId, requestId) {
	const id = normalizeString(saleId)
	if (!id) return { code: 400, msg: 'sale_id 必填' }
	const deadline = createTxDeadlineMs()
	const tx = await db.startTransaction()
	let voucherId
	try {
		const doc = firstDoc(await tx.collection('crm_sale_records').doc(id).get())
		if (!doc) throw new Error('销售单不存在，无法同步凭证')
		voucherId = await syncSaleVoucher(user, doc, tx)
		assertTxWithinBudget(deadline, '销售派生')
		await tx.commit()
	} catch (error) {
		await tx.rollback().catch(() => {})
		throw error
	}
	if (voucherId) await recordLog(user, 'sale_voucher_sync_v1', { sale_id: id, voucher_id: voucherId }, requestId)
	return { code: 0, data: { sale_id: id } }
}

async function previewFleetBackfillV1(user, payload = {}) {
	void user
	const base = payload.base || {}
	const outRows = normalizeBottleRows(payload.outRows || [])
	const backRows = normalizeBottleRows(payload.backRows || [])
	const customerId = normalizeString(base.customerId)
	if (!customerId) return { code: 400, msg: '客户必选' }
	const customerRefs = await resolveSaleCustomerRefs(customerId)
	if (!customerRefs.ok) return { code: customerRefs.code || 400, msg: customerRefs.msg }
	const customer = customerRefs.billingCustomer
	const deliveryCustomer = customerRefs.deliveryCustomer
	const bizMode = inferBizMode(base, outRows, backRows, [])
	if (bizMode !== 'bottle') return { code: 400, msg: '历史补录核查仅支持瓶装模式' }
	const defaultPricing = resolveSaleDefaultPricing({ deliveryCustomer, billingCustomer: customer })
	const priceUnit = normalizeSalePriceUnit(base.priceUnit) || defaultPricing.priceUnit || 'kg'
	const settlementMode = priceUnit === 'm3' ? 'customer_flow' : normalizeSettlementMode(base.settlementMode, 'sale')
	const submittedUnitPrice = toNumber(base.unitPrice, null)
	const unitPrice = submittedUnitPrice > 0 ? submittedUnitPrice : toNumber(defaultPricing.unitPrice, 0)
	const roundingAmount = settlementMode === 'customer_flow' ? 0 : Math.max(toNumber(base.roundingAmount ?? base.rounding_amount, 0), 0)
	const amountsRaw = computeAmounts({
		settlementMode,
		bizMode,
		priceUnit,
		unitPrice,
		outItems: outRows,
		backItems: backRows,
		agentRows: [],
		truckSaleNet: 0,
		truckOutGross: 0,
		truckBackGross: 0,
		truckSettleTare: null,
		truckSettleGross: null,
		flow: computeFlow({}, priceUnit),
		roundingAmount
	})
	return fleetBackfill.previewFleetBackfill({
		db,
		command: dbCmd,
		payload,
		deliveryCustomer,
		customer,
		outRows,
		backRows,
		settlementMode,
		amounts: {
			outNetTotal: amountsRaw.out_net_total,
			backNetTotal: amountsRaw.back_net_total,
			totalNetWeight: amountsRaw.total_net_weight,
			outAmount: amountsRaw.out_amount,
			backAmount: amountsRaw.back_amount,
			shouldReceive: amountsRaw.should_receive
		}
	})
}

async function createV2(user, payload, requestId, token, options = {}) {
	const base = payload.base || {}
	const outRows = options.mobile ? payload.outRows : normalizeBottleRows(payload.outRows || [])
	const backRows = options.mobile ? payload.backRows : normalizeBottleRows(payload.backRows || [])
	let depositRows = normalizeDepositRows(payload.depositRows || [])
	let agentRows = normalizeAgentRows(payload.agentSaleRows || [])
	const ignoreBottleFlowWarning = toBoolean(payload.ignore_bottle_flow_warning ?? payload.ignoreBottleFlowWarning, false)
	const fleetBackfillOptions = payload.fleet_backfill?.enabled === true && !options.mobile
		? {
			enabled: true,
			backfillLoad: payload.fleet_backfill.backfill_load !== false,
			autoUnloadBack: payload.fleet_backfill.auto_unload_back !== false,
			operatorName: user.name || user.username || user._id
		}
		: null

	const date = normalizeString(base.date)
	if (!date) return { code: 400, msg: '日期必填' }

	const customerId = normalizeString(base.customerId)
	if (!customerId) return { code: 400, msg: '客户必选' }

	const customerRefs = await resolveSaleCustomerRefs(customerId)
	if (!customerRefs.ok) return { code: customerRefs.code || 400, msg: customerRefs.msg }
	const customer = customerRefs.billingCustomer
	const deliveryCustomer = customerRefs.deliveryCustomer
	const deliveryMan = joinDelivery(base.delivery1, base.delivery2)

	const bizMode = inferBizMode(base, outRows, backRows, agentRows)
	const defaultPricing = resolveSaleDefaultPricing({ deliveryCustomer, billingCustomer: customer })
	const priceUnit = normalizeSalePriceUnit(base.priceUnit) || defaultPricing.priceUnit || 'kg'
	const settlementMode = priceUnit === 'm3' ? 'customer_flow' : normalizeSettlementMode(base.settlementMode, 'sale')
	const submittedUnitPrice = toNumber(base.unitPrice, null)
	const unitPrice = submittedUnitPrice > 0 ? submittedUnitPrice : toNumber(defaultPricing.unitPrice, 0)

	const truckNo = normalizeTruckNoForCreate(base.truckNo, base.carNo)
	const truckOutGross = toNumber(base.truckOutGross, 0)
	const truckBackGross = toNumber(base.truckBackGross, 0)
	const truckSettleTare = base.truckSettleTare === '' || base.truckSettleTare == null ? null : toNumber(base.truckSettleTare, null)
	const truckSettleGross = base.truckSettleGross === '' || base.truckSettleGross == null ? null : toNumber(base.truckSettleGross, null)
	const truckReferenceNet = resolveTruckReferenceNetValue(base.truckGrossDiff, base.truckOutGross, base.truckBackGross)
	const truckSettlementNet = resolveTruckSettlementNetValue(base.truckSaleNet, base.truckSettleTare, base.truckSettleGross)
	const truckNetDiffKg = priceUnit === 'kg' ? fix2(truckSettlementNet - truckReferenceNet) : 0
	const truckLossKg = priceUnit === 'kg' ? fix2(Math.max(truckReferenceNet - truckSettlementNet, 0)) : 0
	const truckSaleNet = resolveTruckBillableNetValue({
		priceUnit,
		rawTruckGrossDiff: base.truckGrossDiff,
		rawTruckSaleNet: base.truckSaleNet,
		rawTruckOutGross: base.truckOutGross,
		rawTruckBackGross: base.truckBackGross,
		rawTruckSettleTare: base.truckSettleTare,
		rawTruckSettleGross: base.truckSettleGross
	})

	if (!bizMode) return { code: 400, msg: '业务模式必选' }
	if (bizMode === 'agent_sale' && (!Array.isArray(agentRows) || agentRows.length === 0)) {
		return { code: 400, msg: '代理销售至少填写一行灌装明细' }
	}
	if (bizMode === 'agent_sale') {
		const bindRes = await bindAgentRowsWithLatestFill(agentRows, date)
		if (!bindRes.ok) return { code: 400, msg: bindRes.msg }
		agentRows = bindRes.rows
	}
	if (bizMode === 'truck') {
		if (!truckNo) return { code: 400, msg: '整车模式车牌必填' }
		if (!(Number.isFinite(truckReferenceNet) && truckReferenceNet > 0)) {
			return { code: 400, msg: '整车模式出厂毛重与回厂毛重差值必须大于0' }
		}
		if (priceUnit === 'kg' && !(Number.isFinite(truckSettlementNet) && truckSettlementNet > 0)) {
			return { code: 400, msg: '整车kg结算需填写车皮重与灌装后车毛重，且结算净重必须大于0' }
		}
	}

	const flowIndexPrev = priceUnit === 'm3' ? toNumber(base.flowIndexPrev, null) : null
	const flowIndexCurr = priceUnit === 'm3' ? toNumber(base.flowIndexCurr, null) : null
	const flowVolumeM3 = priceUnit === 'm3' ? toNumber(base.flowVolumeM3, null) : null
	const flowTheoryRatio = priceUnit === 'm3' ? toNumber(base.flowTheoryRatio, null) : null

	if (bizMode === 'bottle' && outRows.length === 0 && backRows.length === 0 && depositRows.length === 0) {
		return { code: 400, msg: '瓶装模式需填写出瓶/回瓶/存瓶' }
	}

	const pickupPreview = options.mobile && backRows.length ? await pickupReturns.previewPickups(db, user, {
		customer_id: customer._id, delivery_customer_id: deliveryCustomer._id,
		vehicle_id: normalizeString(base.vehicleId), car_no: normalizeString(base.carNo)
	}, backRows, resolveSaleCustomerRefs) : null
	const bottleFlowWarnings = bizMode === 'bottle'
		? await (async () => {
			const allNos = [...outRows.map(r => r.bottle_no), ...backRows.map(r => r.bottle_no)]
			const cutover = await require('./bottleCycleStoreLocal').filterLegacyBottleNosByCutover(db, dbCmd, allNos, date)
			const legacySet = new Set(cutover.legacyBottleNos)
			const legacyOutRows = outRows.filter(r => legacySet.has(normalizeBottleNoForCreate(r.bottle_no)))
			const rawBack = pickupPreview?.numbers.size ? backRows.filter(row => !pickupPreview.numbers.has(row.bottle_no)) : backRows
			const legacyBackRows = rawBack.filter(r => legacySet.has(normalizeBottleNoForCreate(r.bottle_no)))
			if (!legacyOutRows.length && !legacyBackRows.length) return []
			return collectSaleBottleFlowWarnings({
				date,
				customerId: deliveryCustomer._id,
				outRows: legacyOutRows,
				backRows: legacyBackRows
			})
		})()
		: []
	if (!ignoreBottleFlowWarning && !fleetBackfillOptions && bottleFlowWarnings.length > 0) {
		return buildBottleFlowWarningResponse(bottleFlowWarnings)
	}

	if (bizMode === 'bottle' && !options.mobile && !fleetBackfillOptions && !await isCargoPilotVehicle(base)) {
		const ensureRes = await ensureBottlesExist({
			customerId: deliveryCustomer._id,
			customerName: deliveryCustomer.name,
			outRows,
			backRows,
			depositRows
		})
		if (!ensureRes.ok) return { code: 400, msg: ensureRes.msg }
	}

	const flowForCheck = computeFlow(
		{
			flow_index_prev: flowIndexPrev,
			flow_index_curr: flowIndexCurr,
			flow_volume_m3: flowVolumeM3,
			flow_theory_ratio: flowTheoryRatio
		},
		priceUnit
	)
	const roundingAmount = settlementMode === 'customer_flow'
		? 0
		: Math.max(toNumber(base.roundingAmount ?? base.rounding_amount, 0), 0)
	const amountsForCheck = computeAmounts({
		settlementMode,
		bizMode,
		priceUnit,
		unitPrice,
		outItems: bizMode === 'agent_sale' ? [] : outRows,
		backItems: bizMode === 'agent_sale' ? [] : backRows,
			agentRows,
			truckSaleNet,
			truckOutGross,
			truckBackGross,
			truckSettleTare,
			truckSettleGross,
			flow: flowForCheck,
			roundingAmount
		})
	const amountReceived = settlementMode === 'customer_flow'
		? 0
		: toNumber(base.amountReceived ?? base.amount_received, 0)
	const effectiveShouldReceive = toNumber(amountsForCheck.effective_should_receive, 0)
	const applyOffsetCredit = false
	const nextApplyOffsetCredit = applyOffsetCredit
	const paymentStatus = settlementMode === 'customer_flow'
		? 'paid'
		: normalizePaymentStatus(base.paymentStatus ?? base.payment_status ?? (effectiveShouldReceive <= 0 ? 'paid' : 'unpaid'))
	const paymentMethod = settlementMode === 'customer_flow'
		? 'on_account'
		: normalizePaymentMethod(base.paymentMethod ?? base.payment_method, paymentStatus)
	const settlementCheck = settlementMode === 'customer_flow'
		? { ok: true }
		: validateSettlement({
			shouldReceive: amountsForCheck.should_receive,
			paymentStatus,
			paymentMethod,
			amountReceived,
			roundingAmount
		})
	if (!settlementCheck.ok) return { code: 400, msg: settlementCheck.msg }
	const requestedOffsetEnabled = toBoolean(base.offsetEnabled ?? base.offset_enabled, false)
	const offsetDelta = fix2(Math.max(0, amountReceived - effectiveShouldReceive))
	const offsetEnabled = settlementMode === 'customer_flow' ? false : (offsetDelta > 0 ? requestedOffsetEnabled : false)
	const remarkMeta = deriveRemarkMeta(base.remark)
	const ticketImages = normalizeTicketImages(base.ticketImages, base.ticketImage)

	const doc = {
		stock_receipt_version: 1,
		date,
		customer_id: customer._id,
		customer_name: customer.name,
		delivery_customer_id: deliveryCustomer._id,
		delivery_customer_name: deliveryCustomer.name,
		delivery_man: deliveryMan,
		vehicle_id: normalizeString(base.vehicleId),
		car_no: normalizeString(base.carNo),
		biz_mode: bizMode,
		settlement_mode: settlementMode,
		unit_price: unitPrice,
		price_unit: priceUnit,
		remark: remarkMeta.remark,
		ticket_image: ticketImages[0] || null,
		ticket_images: ticketImages,
		remark_normalized: remarkMeta.remark_normalized,
		remark_tags: remarkMeta.remark_tags,
		system_note: remarkMeta.system_note,
		has_remark: remarkMeta.has_remark,
		payment_status: paymentStatus,
		payment_method: paymentMethod,
		amount_received: amountReceived,
		rounding_amount: roundingAmount,
		payment_note: normalizeString(base.paymentNote ?? base.payment_note),
		apply_offset_credit: applyOffsetCredit,
		offset_enabled: offsetEnabled,
		created_at: Date.now(),
		created_by: user._id,
		source: normalizeString(payload.source || 'manual-v4'),
		updated_at: Date.now()
	}

	if (bizMode === 'truck') {
		doc.truck_no = truckNo
		doc.truck_out_gross = truckOutGross
		doc.truck_back_gross = truckBackGross
		doc.truck_gross_diff = truckReferenceNet
		doc.truck_sale_net = priceUnit === 'kg' ? truckSaleNet : null
		doc.truck_settle_tare = priceUnit === 'kg' ? truckSettleTare : null
		doc.truck_settle_gross = priceUnit === 'kg' ? truckSettleGross : null
		doc.truck_net_diff_kg = priceUnit === 'kg' ? truckNetDiffKg : null
		doc.truck_loss_kg = priceUnit === 'kg' ? truckLossKg : null
	} else if (bizMode === 'agent_sale') {
		doc.agent_sale_items = agentRows
	} else {
		doc.out_items = outRows
		doc.back_items = backRows
		doc.deposit_rows = depositRows
	}

	if (priceUnit === 'm3' && settlementMode !== 'customer_flow') {
		doc.flow_index_prev = flowIndexPrev
		doc.flow_index_curr = flowIndexCurr
		doc.flow_volume_m3 = flowVolumeM3
		doc.flow_theory_ratio = flowTheoryRatio
	} else {
		doc.flow_index_prev = null
		doc.flow_index_curr = null
		doc.flow_volume_m3 = null
		doc.flow_theory_ratio = null
	}

	if (settlementMode !== 'customer_flow' && !options.mobile) {
		doc.offset_sync_revision = `offset-${generateRequestId()}`
		doc.offset_sync_status = 'pending'
	}

	const res = options.insertSource ? await options.insertSource(doc, pickupPreview)
		: await writeSaleSource(db, null, doc, tx => tx.collection('crm_sale_records').add(doc), null, fleetBackfillOptions)
	const saleDoc = { ...doc, _id: res.id }
	if (webSave.context.getStore()?.saved) return { code: 0, data: { _id: res.id } }
	const mobileCapability = options.getSideEffectCapability?.() || null
	await appendSaleMovementRecords(user, saleDoc, {
		bizMode,
		outRows,
		backRows,
		agentRows
	})
	const touchedBottleNos = collectSaleBottleNosFromDoc(saleDoc)
	const bottleStatusSyncRes = await syncSaleBottleOwnership(null, saleDoc)
	const bottleDepositReconcileRes = bottleStatusSyncRes.deposit
	const flow = computeFlow(saleDoc, priceUnit)
	const amounts = computeAmounts({
		settlementMode,
		bizMode,
		priceUnit,
		unitPrice,
		outItems: bizMode === 'agent_sale' ? [] : outRows,
		backItems: bizMode === 'agent_sale' ? [] : backRows,
			agentRows,
			truckSaleNet,
			truckOutGross,
			truckBackGross,
			truckSettleTare,
			truckSettleGross,
			flow,
			roundingAmount
		})
	const sideWarnings = []
	const createStartLossNos = Array.isArray(saleDoc.legacy_start_loss_bottle_nos)
		? saleDoc.legacy_start_loss_bottle_nos
		: (bizMode === 'bottle'
			? (await require('./bottleCycleStoreLocal').filterLegacyBottleNosByCutover(db, dbCmd, collectSaleBackBottleNosFromDoc(saleDoc), date)).legacyBottleNos
			: collectSaleBackBottleNosFromDoc(saleDoc))
	const startLossSyncRes = createStartLossNos.length
		? await syncFillingStartLossAdjustments(
			user,
			token,
			createStartLossNos,
			requestId,
			'sale_filling_start_loss_sync_create_failed',
			mobileCapability
		)
		: { ok: true, warning: '' }
	if (startLossSyncRes.warning) sideWarnings.push(startLossSyncRes.warning)
	try {
		await replaceSaleGasInventoryMovement({
			sourceId: res.id,
			saleDoc,
			bizMode,
			amounts,
			now: Date.now(),
			user
		})
	} catch (err) {
		if (isMissingCollectionError(err)) sideWarnings.push('库存流水未同步（缺集合）')
		else throw err
	}
	try {
		await resyncSaleVoucherById(user, saleDoc._id, requestId)
	} catch (err) {
		if (isMissingCollectionError(err)) sideWarnings.push('凭证未同步（缺集合）')
		else throw err
	}
	let offsetSync = null
	if (settlementMode !== 'customer_flow' && !options.mobile) {
		offsetSync = await syncOffsetCreditForSale(saleDoc, token, requestId)
		if (offsetSync.warning) sideWarnings.push(offsetSync.warning)
	}
	if (settlementMode !== 'customer_flow') {
		const prepayApplyRes = await callCustomerSettlement(
			'autoApplyPrepayToSaleV1',
			{
				sale_id: res.id,
				exclude_offset_credit: !applyOffsetCredit
			},
			token,
			requestId,
			mobileCapability
		)
		if (prepayApplyRes.code !== 0) {
			const applyMsg = normalizeString(prepayApplyRes.msg) || '客户预付款抵扣未同步'
			if (applyOffsetCredit) return { code: prepayApplyRes.code, msg: applyMsg }
			sideWarnings.push(applyMsg)
		} else if (toNumber(prepayApplyRes?.data?.applied_amount, 0) > 0) {
			try {
				await resyncSaleVoucherById(user, res.id, requestId)
			} catch (err) {
				if (isMissingCollectionError(err)) sideWarnings.push('预付款抵扣后凭证未同步（缺集合）')
				else throw err
			}
		}
	}
	const createCutover = Array.isArray(saleDoc.legacy_anomaly_bottle_nos)
		? { legacyBottleNos: saleDoc.legacy_anomaly_bottle_nos }
		: (bizMode === 'bottle'
			? await require('./bottleCycleStoreLocal').filterLegacyBottleNosByCutover(db, dbCmd, touchedBottleNos, date)
			: { legacyBottleNos: touchedBottleNos })
	const createTruckNos = collectSaleTruckNosFromDoc(saleDoc)
	const touchRes = (createCutover.legacyBottleNos.length || createTruckNos.length)
		? await triggerAnomalyTouchV2(
			user,
			token,
			{
				bottleNos: createCutover.legacyBottleNos,
				truckNos: createTruckNos
			},
			mobileCapability ? `mobile-sale-${mobileCapability.operation_key}` : requestId,
			mobileCapability
		)
		: { ok: true, warning: '' }
	const regWarning = await enqueueRegBridge(
		'enqueueEventV1',
		{
			source_type: 'sale',
			source_id: res.id,
			event_type: '',
			bottle_nos: touchedBottleNos,
			event_at: Date.now(),
			enqueue_snapshot: true
		},
		token,
		requestId,
		user,
		'sale_reg_enqueue_create_failed',
		// The mobile source is already saved and queryable while this single enqueue is running.
		options.mobile === true
	)
	if (regWarning) sideWarnings.push(regWarning)
	await recordLog(
		user,
		'sale_create_v2',
		{
			id: res.id,
			biz_mode: bizMode,
			bottle_status_updated_total: bottleStatusSyncRes.updated_total,
			bottle_status_skipped_pending_total: bottleStatusSyncRes.skipped_pending_total,
			bottle_status_deposit_reconciled_total: bottleDepositReconcileRes.updated_total,
			bottle_status_deposit_forced_total: bottleDepositReconcileRes.forced_customer_total,
			bottle_status_deposit_cleared_total: bottleDepositReconcileRes.cleared_customer_total,
			bottle_status_deposit_conflict_total: bottleDepositReconcileRes.conflict_total,
			bottle_flow_warning_overridden: ignoreBottleFlowWarning && bottleFlowWarnings.length > 0,
			bottle_flow_warning_count: bottleFlowWarnings.length,
			bottle_flow_warning_bottles: bottleFlowWarnings.map((item) => `${item.direction}:${item.bottle_no}`),
			touch_warning: touchRes.warning || '',
			side_warnings: sideWarnings
		},
		requestId
	)
	const warningText = [...sideWarnings, touchRes.warning || ''].filter(Boolean).join('；')
	return {
		code: 0,
		msg: warningText ? `创建成功（${warningText}）` : '创建成功',
		data: {
			_id: res.id,
			warning: warningText,
			offset_sync: offsetSync,
			...(options.mobile && touchRes.job ? { anomaly_refresh_job: touchRes.job } : {}),
			bottle_flow_warning_overridden: ignoreBottleFlowWarning && bottleFlowWarnings.length > 0,
			bottle_flow_warning_count: bottleFlowWarnings.length,
			bottle_status_deposit_reconciled_total: bottleDepositReconcileRes.updated_total
		}
	}
}

async function fetchCurrentCustomerIdsByKeyword(keyword, hiddenCustomerIdSet = new Set()) {
	const normalizedKeyword = normalizeString(keyword)
	if (!normalizedKeyword) return []

	const escaped = escapeRegExp(normalizedKeyword)
	const rx = db.RegExp({ regexp: escaped, options: 'i' })
	const where = dbCmd.or([
		{ name: rx },
		{ short_name: rx },
		{ contact: rx },
		{ phone: rx },
		{ qr_code: rx }
	])
	const ids = new Set()
	const pageSize = 200
	let page = 1
	let guard = 0
	while (guard < 50) {
		const res = await customers
			.where(where)
			.field({ _id: true })
			.skip((page - 1) * pageSize)
			.limit(pageSize)
			.get()
		const rows = Array.isArray(res && res.data) ? res.data : []
		for (const row of rows) {
			const id = normalizeString(row && row._id)
			if (id && !hiddenCustomerIdSet.has(id)) ids.add(id)
		}
		if (rows.length < pageSize) break
		page += 1
		guard += 1
	}
	return Array.from(ids)
}

function buildSaleListWhere(data = {}, currentCustomerIds = []) {
	const { keyword, customerId, customerScope } = resolveSaleListSearchTerms(data)
	const priceUnit = normalizeString(data.priceUnit)
	const bizMode = normalizeString(data.bizMode)
	const dateStart = normalizeString(data.dateStart)
	const dateEnd = normalizeString(data.dateEnd)

	const conditions = []
	if (keyword) {
		const escaped = escapeRegExp(keyword)
		const rx = db.RegExp({ regexp: escaped, options: 'i' })
		const normalizedKeyword = normalizeRemarkComparableText(keyword)
		const normalizedRx = normalizedKeyword
			? db.RegExp({ regexp: escapeRegExp(normalizedKeyword), options: 'i' })
			: null
		const keywordConditions = [
			{ customer_name: rx },
			{ delivery_customer_name: rx },
			{ car_no: rx },
			{ remark: rx },
			{ system_note: rx }
		]
		keywordConditions.push(...buildCurrentCustomerReferenceConditions(dbCmd, currentCustomerIds))
		if (normalizedRx) keywordConditions.push({ remark_normalized: normalizedRx })
		conditions.push(dbCmd.or(keywordConditions))
	}
	if (customerId && customerScope === 'delivery') {
		conditions.push(dbCmd.or([
			{ delivery_customer_id: customerId },
			dbCmd.and([
				{ customer_id: customerId },
				{ delivery_customer_id: dbCmd.in([null, '']) }
			])
		]))
	} else if (customerId) {
		conditions.push({ customer_id: customerId })
	}
	if (priceUnit) conditions.push({ price_unit: priceUnit })
	if (bizMode) conditions.push({ biz_mode: bizMode })
	if (dateStart) conditions.push({ date: dbCmd.gte(dateStart) })
	if (dateEnd) conditions.push({ date: dbCmd.lte(dateEnd) })

	return conditions.length === 0 ? {} : conditions.length === 1 ? conditions[0] : dbCmd.and(conditions)
}

function normalizeSettlementScope(value) {
	const text = normalizeString(value)
	if (text === 'receivable_outstanding') return text
	if (text === 'refund_outstanding') return text
	if (text === 'net_outstanding_non_zero') return text
	if (text === 'overpaid_or_prereceive') return text
	return ''
}

function resolveSalePaidTotalAmount(amountReceived = 0, receiptRoundingAmount = 0) {
	return fix2(toNumber(amountReceived, 0) + toNumber(receiptRoundingAmount, 0))
}

// Negative sales are settled by refund or transfer to the offset pool, not by
// the legacy payment_status field, which defaults to paid for negative sales.
function resolveListPaymentStatus(entry, netOutstandingEffective) {
	if (entry.unresolved) return null
	if (entry.effectiveShouldReceive >= 0) return normalizePaymentStatusValue((entry.doc || entry.row || {}).payment_status)
	const outstanding = fix2(netOutstandingEffective)
	if (outstanding > 0) return 'partial'
	if (outstanding === 0) return 'paid'
	return Math.abs(outstanding) < Math.abs(entry.effectiveShouldReceive) ? 'partial' : 'unpaid'
}

function matchesListPaymentStatus(filter, status) {
	if (!filter) return true
	if (!status) return false
	if (filter === 'unsettled') return status === 'unpaid' || status === 'partial'
	const normalized = normalizePaymentStatusValue(filter)
	return !normalized || status === normalized
}

function matchSettlementScope(
	scope,
	shouldReceive,
	paidTotal,
	roundingAmount = 0,
	refundPending = null,
	netOutstandingEffective = null
) {
	if (!scope) return true
	const should = resolveEffectiveShouldReceive(toNumber(shouldReceive, 0), toNumber(roundingAmount, 0))
	const paid = toNumber(paidTotal, 0)
	const outstanding = fix2(should - paid)
	if (scope === 'receivable_outstanding') return should > 0 && outstanding > 0
	if (scope === 'refund_outstanding') {
		const pending = toNumber(refundPending, NaN)
		if (Number.isFinite(pending)) return pending >= 0.01
		return should < 0 && outstanding < 0
	}
	if (scope === 'net_outstanding_non_zero') {
		const normalized = toNumber(netOutstandingEffective, NaN)
		if (Number.isFinite(normalized)) return Math.abs(normalized) >= 0.01
		return Math.abs(outstanding) >= 0.01
	}
	if (scope === 'overpaid_or_prereceive') {
		return should >= 0 && outstanding < -0.01
	}
	return true
}

function matchSaleListFilters(
	doc,
	{ settlementScope = '', hasRemark = '', remarkTag = '', refundPending = null, netOutstandingEffective = null } = {}
) {
	const { amounts, accounting } = computeSaleAmountsForDoc(doc, { allowUnresolved: true })
	if (accounting && accounting.status === 'unresolved') {
		// A money-based filter cannot prove whether an unresolved row belongs in the result.
		// Non-financial filters remain usable so operators can still find and repair the source document.
		if (settlementScope) return false
		return matchRemarkFilters(doc, { hasRemark, remarkTag })
	}
	const shouldReceive = toNumber(amounts.should_receive, 0)
	const amountReceived = toNumber(doc && doc.amount_received, 0)
	const receiptRoundingAmount = toNumber(doc && doc.receipt_rounding_amount, 0)
	const paidTotal = resolveSalePaidTotalAmount(amountReceived, receiptRoundingAmount)
	if (!matchSettlementScope(
		settlementScope,
		shouldReceive,
		paidTotal,
		amounts.rounding_amount,
		refundPending,
		netOutstandingEffective
	)) return false
	if (!matchRemarkFilters(doc, { hasRemark, remarkTag })) return false
	return true
}

function buildSaleListRow(doc) {
	const withRemark = applyRemarkMetaToDoc(doc || {})
	const { amounts, accounting } = computeSaleAmountsForDoc(withRemark, { allowUnresolved: true })
	return {
		...withRemark,
		accounting,
		delivery_customer_id: normalizeString(withRemark.delivery_customer_id || withRemark.customer_id) || null,
		delivery_customer_name: normalizeString(withRemark.delivery_customer_name || withRemark.customer_name),
		out_net_total: amounts.out_net_total,
		back_net_total: amounts.back_net_total,
		total_net_weight: amounts.total_net_weight,
		out_amount: amounts.out_amount,
		back_amount: amounts.back_amount,
		effective_should_receive: amounts.effective_should_receive,
		rounding_amount: amounts.rounding_amount,
		should_receive: amounts.should_receive
	}
}

async function enrichSaleListRowsWithBottleStats(rows = []) {
	const source = Array.isArray(rows) ? rows : []
	if (!source.length) return []
	const enriched = source.map((row) => {
		const outItems = Array.isArray(row && row.out_items) ? row.out_items : []
		const backItems = Array.isArray(row && row.back_items) ? row.back_items : []
		const outBottleNos = collectBottleNosFromRows(outItems)
		const backBottleNos = collectBottleNosFromRows(backItems)
		return {
			...row,
			out_bottle_count: outBottleNos.length,
			back_bottle_count: backBottleNos.length,
			out_bottles_preview: outBottleNos.slice(0, 20),
			out_bottles_truncated: outBottleNos.length > 20,
			back_bottles_preview: backBottleNos.slice(0, 20),
			back_bottles_truncated: backBottleNos.length > 20,
			deposit_balance_count: 0,
			deposit_balance_bottles_preview: [],
			deposit_balance_bottles_truncated: false
		}
	})
	const snapshots = await stock.snapshotsFor(rawDb, readComplete, enriched)
  for (const row of enriched) Object.assign(row, stock.balanceFields(snapshots.get(row._id)))
  return enriched
}

const computeSaleAmountsForDoc = saleAccounting.computeSaleAmountsForDoc

function computeSaleBottleQuantity(doc) {
	const bizMode = normalizeBizModeValue(doc && doc.biz_mode)
	if (bizMode === 'agent_sale') return Array.isArray(doc && doc.agent_sale_items) ? doc.agent_sale_items.length : 0
	if (bizMode === 'bottle') return Array.isArray(doc && doc.out_items) ? doc.out_items.length : 0
	return 0
}

async function buildSaleOffsetPoolStatsMapBySaleIds(saleIds = []) {
	const normalizedIds = Array.from(
		new Set(
			(Array.isArray(saleIds) ? saleIds : [])
				.map((item) => normalizeString(item))
				.filter(Boolean)
		)
	)
	const result = new Map()
	if (!normalizedIds.length) return result
	for (const chunk of sliceIntoChunks(normalizedIds, 80)) {
		if (!Array.isArray(chunk) || !chunk.length) continue
		const where = dbCmd.and([
			{ status: 'posted' },
			{ source_type: dbCmd.in(['sale_offset_credit', 'sale_offset_credit_repair']) },
			{ source_id: dbCmd.in(chunk) }
		])
		const rows = await readComplete(customerReceipts, where, {
			command: dbCmd,
			source: 'sale_list_offset_credits',
			field: { source_id: true, amount: true, allocated_amount: true }
		})
		rows.forEach((row) => {
				const saleId = normalizeString(row && row.source_id)
				if (!saleId) return
				const prev = result.get(saleId) || {
					entered_amount: 0,
					allocated_amount: 0
				}
				result.set(saleId, {
					entered_amount: fix2(toNumber(prev.entered_amount, 0) + toNumber(row && row.amount, 0)),
					allocated_amount: fix2(toNumber(prev.allocated_amount, 0) + toNumber(row && row.allocated_amount, 0))
				})
		})
	}
	return result
}

function resolveSaleOffsetPoolStats(offsetPoolStatsMap, saleId) {
	const stats = offsetPoolStatsMap && offsetPoolStatsMap.get(normalizeString(saleId))
	return {
		enteredAmount: fix2(Math.max(0, toNumber(stats && stats.entered_amount, 0))),
		allocatedAmount: fix2(Math.max(0, toNumber(stats && stats.allocated_amount, 0)))
	}
}

function computeSaleRefundPendingAmount({
	shouldReceive = 0,
	amountReceived = 0,
	receiptRoundingAmount = 0,
	paidTotal = null,
	roundingAmount = 0,
	effectiveShouldReceive = null,
	offsetPoolEntered = 0
} = {}) {
	const provided = toNumber(effectiveShouldReceive, NaN)
	const effectiveShould = Number.isFinite(provided)
		? fix2(provided)
		: resolveEffectiveShouldReceive(toNumber(shouldReceive, 0), toNumber(roundingAmount, 0))
	const refundShould = fix2(Math.max(0, -effectiveShould))
	if (!(refundShould > 0)) return 0
	const paid = toNumber(paidTotal, NaN)
	const normalizedPaid = Number.isFinite(paid)
		? fix2(paid)
		: resolveSalePaidTotalAmount(amountReceived, receiptRoundingAmount)
	const refundPaidCash = fix2(Math.max(0, -normalizedPaid))
	const offsetEntered = fix2(Math.max(0, toNumber(offsetPoolEntered, 0)))
	return fix2(Math.max(0, refundShould - refundPaidCash - offsetEntered))
}

function computeSaleNetOutstandingEffective({
	shouldReceive = 0,
	amountReceived = 0,
	receiptRoundingAmount = 0,
	paidTotal = null,
	roundingAmount = 0,
	effectiveShouldReceive = null,
	offsetPoolEntered = 0,
	offsetPoolAllocated = 0
} = {}) {
	const provided = toNumber(effectiveShouldReceive, NaN)
	const effectiveShould = Number.isFinite(provided)
		? fix2(provided)
		: resolveEffectiveShouldReceive(toNumber(shouldReceive, 0), toNumber(roundingAmount, 0))
	const paid = toNumber(paidTotal, NaN)
	const normalizedPaid = Number.isFinite(paid)
		? fix2(paid)
		: resolveSalePaidTotalAmount(amountReceived, receiptRoundingAmount)
	const outstanding = fix2(effectiveShould - normalizedPaid)
	if (outstanding < 0) {
		if (effectiveShould < 0) {
			const adjusted = fix2(outstanding + Math.max(toNumber(offsetPoolEntered, 0), 0))
			return adjusted > 0 ? 0 : adjusted
		}
		const adjusted = fix2(outstanding + Math.max(toNumber(offsetPoolAllocated, 0), 0))
		return adjusted > 0 ? 0 : adjusted
	}
	return outstanding
}

function buildSaleListBatchEntries(docs = []) {
	return (Array.isArray(docs) ? docs : []).map((doc) => {
		const row = buildSaleListRow(doc)
		const unresolved = row && row.accounting && row.accounting.status === 'unresolved'
		const shouldReceive = unresolved ? null : toNumber(row && row.should_receive, 0)
		const roundingAmount = unresolved ? null : toNumber(row && row.rounding_amount, 0)
		const amountReceived = toNumber(doc && doc.amount_received, 0)
		const receiptRoundingAmount = toNumber(doc && doc.receipt_rounding_amount, 0)
		const paidTotal = resolveSalePaidTotalAmount(amountReceived, receiptRoundingAmount)
		const effectiveShouldReceive = unresolved ? null : resolveEffectiveShouldReceive(shouldReceive, roundingAmount)
		return {
			doc,
			row,
			unresolved,
			shouldReceive,
			roundingAmount,
			amountReceived,
			receiptRoundingAmount,
			paidTotal,
			effectiveShouldReceive
		}
	})
}

async function computeSaleListSummary(where, filters = {}, options = {}) {
	const settlementScope = normalizeSettlementScope(filters.settlementScope || filters.settlement_scope)
	const paymentStatus = normalizeString(filters.paymentStatus)
	const hasRemark = normalizeHasRemarkFilter(filters.hasRemark || filters.has_remark)
	const remarkTag = normalizeRemarkTagFilter(filters.remarkTag || filters.remark_tag)
	const hiddenCustomerIdSet = buildHiddenCustomerIdSet(options.hiddenCustomerIds)
	const summary = {
		accounting_complete: true,
		unresolved_count: 0,
		unresolved_source_ids: [],
		total: 0,
		paid: 0,
		paid_bottle_count: 0,
		partial: 0,
		unpaid: 0,
		should_receive_total: 0,
		amount_received_total: 0,
		outstanding_total: 0,
		total_net_weight: 0,
		bottle_count: 0,
		truck_count: 0,
		agent_sale_count: 0,
		bottle_net_weight: 0,
		truck_net_weight: 0,
		agent_sale_net_weight: 0,
		receivable_outstanding_total: 0,
		receivable_outstanding_count: 0,
		receivable_outstanding_bottle_count: 0,
		refund_outstanding_total: 0,
		refund_outstanding_count: 0,
		refund_outstanding_bottle_count: 0,
		overpaid_total: 0,
		overpaid_count: 0,
		overrefund_total: 0,
		overrefund_count: 0,
		prereceive_total: 0,
		prereceive_count: 0,
		prerefund_total: 0,
		prerefund_count: 0
	}

	const batchSize = 200
	const allDocs = await readComplete(sales, where, {
		command: dbCmd,
		source: 'sale_list_summary',
		field: {
					_id: true,
				customer_id: true,
				delivery_customer_id: true,
				biz_mode: true,
				price_unit: true,
				settlement_mode: true,
				unit_price: true,
				out_items: true,
				back_items: true,
				agent_sale_items: true,
				truck_gross_diff: true,
				truck_sale_net: true,
				truck_out_gross: true,
				truck_back_gross: true,
				truck_settle_tare: true,
				truck_settle_gross: true,
				rounding_amount: true,
				receipt_rounding_amount: true,
					flow_index_prev: true,
					flow_index_curr: true,
					flow_volume_m3: true,
					flow_theory_ratio: true,
					remark: true,
					remark_normalized: true,
					remark_tags: true,
					system_note: true,
					has_remark: true,
					amount_received: true,
					payment_status: true
				}
	})
	for (let offset = 0; offset < allDocs.length; offset += batchSize) {
		const docs = allDocs.slice(offset, offset + batchSize)
		const entryRows = buildSaleListBatchEntries(docs)
		const visibleEntryRows = hiddenCustomerIdSet.size
			? entryRows.filter((entry) => !saleMentionsHiddenCustomer(entry.doc, hiddenCustomerIdSet))
			: entryRows
		const offsetSaleIds = Array.from(
			new Set(
				visibleEntryRows
					.filter((entry) => !entry.unresolved && fix2(entry.effectiveShouldReceive - entry.paidTotal) < 0)
					.map((entry) => normalizeString(entry.doc && entry.doc._id))
					.filter(Boolean)
			)
		)
		const offsetPoolStatsMap = offsetSaleIds.length
			? await buildSaleOffsetPoolStatsMapBySaleIds(offsetSaleIds)
			: new Map()

		for (const entry of visibleEntryRows) {
				const doc = entry.doc
				const row = entry.row
				if (entry.unresolved) {
					const matchesNonFinancialFilters = matchRemarkFilters(row, { hasRemark, remarkTag })
					if (!matchesNonFinancialFilters) continue
					summary.accounting_complete = false
					summary.unresolved_count += 1
					if (summary.unresolved_source_ids.length < 100) summary.unresolved_source_ids.push(normalizeString(doc && doc._id))
					if (settlementScope || paymentStatus) continue
					summary.total += 1
					const unresolvedBizMode = normalizeBizModeValue(row && row.biz_mode)
					const unresolvedNetWeight = toNumber(row && row.total_net_weight, 0)
					if (unresolvedBizMode === 'truck') {
						summary.truck_count += 1
						summary.truck_net_weight = fix2(summary.truck_net_weight + unresolvedNetWeight)
					} else if (unresolvedBizMode === 'agent_sale') {
						summary.agent_sale_count += 1
						summary.agent_sale_net_weight = fix2(summary.agent_sale_net_weight + unresolvedNetWeight)
					} else {
						summary.bottle_count += 1
						summary.bottle_net_weight = fix2(summary.bottle_net_weight + unresolvedNetWeight)
					}
					summary.total_net_weight = fix2(summary.total_net_weight + unresolvedNetWeight)
					continue
				}
				const bizMode = normalizeBizModeValue(row && row.biz_mode)
				const shouldReceive = entry.shouldReceive
				const amountReceived = entry.amountReceived
				const paidTotal = entry.paidTotal
				const saleId = normalizeString(doc && doc._id)
				const { enteredAmount: offsetPoolEntered, allocatedAmount: offsetPoolAllocated } = resolveSaleOffsetPoolStats(offsetPoolStatsMap, saleId)
				const refundPending = computeSaleRefundPendingAmount({
					shouldReceive,
					amountReceived,
					receiptRoundingAmount: entry.receiptRoundingAmount,
					paidTotal,
					effectiveShouldReceive: entry.effectiveShouldReceive,
					roundingAmount: entry.roundingAmount,
					offsetPoolEntered
				})
				const netOutstandingEffective = computeSaleNetOutstandingEffective({
					shouldReceive,
					amountReceived,
					receiptRoundingAmount: entry.receiptRoundingAmount,
					paidTotal,
					effectiveShouldReceive: entry.effectiveShouldReceive,
					roundingAmount: entry.roundingAmount,
					offsetPoolEntered,
					offsetPoolAllocated
				})
				const status = resolveListPaymentStatus(entry, netOutstandingEffective)
				if (!matchesListPaymentStatus(paymentStatus, status)) continue
				if (!matchSaleListFilters(row, {
					settlementScope,
					hasRemark,
					remarkTag,
					refundPending,
					netOutstandingEffective
				})) continue
				const effectiveShouldReceive = entry.effectiveShouldReceive
				const outstanding = fix2(effectiveShouldReceive - paidTotal)
				const netWeight = toNumber(row && row.total_net_weight, 0)
				const bottleQuantity = computeSaleBottleQuantity(doc)

				summary.total += 1
			if (status === 'paid') {
				summary.paid += 1
				summary.paid_bottle_count += bottleQuantity
			}
			else if (status === 'partial') summary.partial += 1
			else summary.unpaid += 1

			summary.should_receive_total = fix2(summary.should_receive_total + shouldReceive)
			summary.amount_received_total = fix2(summary.amount_received_total + paidTotal)
			summary.outstanding_total = fix2(summary.outstanding_total + netOutstandingEffective)
			summary.total_net_weight = fix2(summary.total_net_weight + netWeight)

			const outstandingCreditEffective = fix2(Math.max(0, -netOutstandingEffective))
			if (effectiveShouldReceive > 0) {
				if (outstanding > 0) {
					summary.receivable_outstanding_total = fix2(summary.receivable_outstanding_total + outstanding)
					summary.receivable_outstanding_count += 1
					summary.receivable_outstanding_bottle_count += bottleQuantity
				} else if (outstanding < 0 && outstandingCreditEffective > 0.01) {
					summary.overpaid_total = fix2(summary.overpaid_total + outstandingCreditEffective)
					summary.overpaid_count += 1
				}
			} else if (effectiveShouldReceive < 0) {
				if (refundPending >= 0.01) {
					summary.refund_outstanding_total = fix2(summary.refund_outstanding_total + refundPending)
					summary.refund_outstanding_count += 1
					summary.refund_outstanding_bottle_count += bottleQuantity
				} else if (outstanding > 0) {
					summary.overrefund_total = fix2(summary.overrefund_total + outstanding)
					summary.overrefund_count += 1
				}
			} else if (paidTotal > 0 && outstandingCreditEffective > 0.01) {
				summary.prereceive_total = fix2(summary.prereceive_total + outstandingCreditEffective)
				summary.prereceive_count += 1
			} else if (paidTotal < 0) {
				summary.prerefund_total = fix2(summary.prerefund_total + Math.abs(paidTotal))
				summary.prerefund_count += 1
			}

			if (bizMode === 'truck') {
				summary.truck_count += 1
				summary.truck_net_weight = fix2(summary.truck_net_weight + netWeight)
			} else if (bizMode === 'agent_sale') {
				summary.agent_sale_count += 1
				summary.agent_sale_net_weight = fix2(summary.agent_sale_net_weight + netWeight)
			} else {
				summary.bottle_count += 1
				summary.bottle_net_weight = fix2(summary.bottle_net_weight + netWeight)
			}
		}

	}
	return summary
}

async function enrichSaleRowsWithNetOutstandingEffective(rows = []) {
	const source = Array.isArray(rows) ? rows : []
	if (!source.length) return source
	const entries = source.map((row) => {
		const unresolved = row && row.accounting && row.accounting.status === 'unresolved'
		const shouldReceive = toNumber(row && row.should_receive, 0)
		const roundingAmount = toNumber(row && row.rounding_amount, 0)
		const amountReceived = toNumber(row && row.amount_received, 0)
		const receiptRoundingAmount = toNumber(row && row.receipt_rounding_amount, 0)
		const paidTotal = resolveSalePaidTotalAmount(amountReceived, receiptRoundingAmount)
		const effectiveShouldReceive = resolveEffectiveShouldReceive(shouldReceive, roundingAmount)
		return {
			row,
			unresolved,
			shouldReceive,
			roundingAmount,
			amountReceived,
			receiptRoundingAmount,
			paidTotal,
			effectiveShouldReceive,
			saleId: normalizeString(row && row._id)
		}
	})
	const offsetSaleIds = Array.from(
		new Set(
			entries
				.filter((entry) => !entry.unresolved && fix2(entry.effectiveShouldReceive - entry.paidTotal) < 0)
				.map((entry) => entry.saleId)
				.filter(Boolean)
		)
	)
	const offsetPoolStatsMap = offsetSaleIds.length
		? await buildSaleOffsetPoolStatsMapBySaleIds(offsetSaleIds)
		: new Map()
	return entries.map((entry) => {
		if (entry.unresolved) return entry.row
		const { enteredAmount: offsetPoolEntered, allocatedAmount: offsetPoolAllocated } = resolveSaleOffsetPoolStats(offsetPoolStatsMap, entry.saleId)
		const netOutstandingEffective = computeSaleNetOutstandingEffective({
			shouldReceive: entry.shouldReceive,
			amountReceived: entry.amountReceived,
			receiptRoundingAmount: entry.receiptRoundingAmount,
			paidTotal: entry.paidTotal,
			roundingAmount: entry.roundingAmount,
			effectiveShouldReceive: entry.effectiveShouldReceive,
			offsetPoolEntered,
			offsetPoolAllocated
		})
		return {
			...entry.row,
			net_outstanding_effective: fix2(netOutstandingEffective),
			list_payment_status: resolveListPaymentStatus(entry, netOutstandingEffective),
			list_negative_sale: entry.effectiveShouldReceive < 0
		}
	})
}

async function computeMonthSalesHeadline(hiddenCustomerIds = null) {
	const resolvedHiddenCustomerIds = hiddenCustomerIds == null ? await fetchHiddenCustomerIds(customers) : hiddenCustomerIds
	const hiddenCustomerIdSet = buildHiddenCustomerIdSet(resolvedHiddenCustomerIds)
	const monthRange = getMonthRange(getCNDate())
	const monthWhere = dbCmd.and([{ date: dbCmd.gte(monthRange.start) }, { date: dbCmd.lte(monthRange.end) }])
	const monthDocs = await fetchAll(sales, monthWhere, {
		customer_id: true,
		delivery_customer_id: true,
		date: true,
		biz_mode: true,
		price_unit: true,
		settlement_mode: true,
		unit_price: true,
		out_items: true,
		back_items: true,
		agent_sale_items: true,
		truck_gross_diff: true,
		truck_sale_net: true,
		truck_out_gross: true,
		truck_back_gross: true,
		truck_settle_tare: true,
		truck_settle_gross: true,
		rounding_amount: true,
		flow_index_prev: true,
		flow_index_curr: true,
		flow_volume_m3: true
	})
	let salesDocTotal = 0
	const unresolvedSourceIds = []
	let unresolvedCount = 0
	monthDocs.forEach((doc) => {
		if (saleMentionsHiddenCustomer(doc, hiddenCustomerIdSet)) return
		const computed = computeSaleAmountsForDoc(doc, { allowUnresolved: true })
		if (computed.accounting && computed.accounting.status === 'unresolved') {
			unresolvedCount += 1
			if (unresolvedSourceIds.length < 100) unresolvedSourceIds.push(normalizeString(doc && doc._id))
			return
		}
		salesDocTotal = fix2(salesDocTotal + toNumber(computed && computed.amounts && computed.amounts.should_receive, 0))
	})
	let flowSettlementTotal = 0
	try {
		const monthFlowDocs = await fetchAll(
			flowSettlements,
			dbCmd.and([{ status: 'posted' }, { biz_date: dbCmd.gte(monthRange.start) }, { biz_date: dbCmd.lte(monthRange.end) }]),
			{ customer_id: true, should_receive: true }
		)
		monthFlowDocs.forEach((doc) => {
			if (hiddenCustomerIdSet.has(normalizeString(doc && doc.customer_id))) return
			flowSettlementTotal = fix2(flowSettlementTotal + toNumber(doc && doc.should_receive, 0))
		})
	} catch (err) {
		if (err && err.code === 'FINANCIAL_READ_INCOMPLETE') throw err
		throw new FinancialReadError('flow_settlement_read_failed', {
			source: 'month_flow_settlements', message: normalizeString(err && err.message)
		})
	}
	return {
		accounting_complete: unresolvedCount === 0,
		unresolved_count: unresolvedCount,
		unresolved_source_ids: unresolvedSourceIds,
		month_sales_doc_total: fix2(salesDocTotal),
		month_flow_total: fix2(flowSettlementTotal),
		month_sales_total: fix2(salesDocTotal + flowSettlementTotal),
		month_range_start: monthRange.start,
		month_range_end: monthRange.end
	}
}

async function fetchVisibleSaleListPageRows(where, page, pageSize, hiddenCustomerIds = []) {
	const hiddenCustomerIdSet = buildHiddenCustomerIdSet(hiddenCustomerIds)
	if (!hiddenCustomerIdSet.size) {
		const res = await sales
			.where(where)
			.orderBy('date', 'desc')
			.orderBy('created_at', 'desc')
			.skip((page - 1) * pageSize)
			.limit(pageSize)
			.get()
		return (res.data || []).map((doc) => buildSaleListRow(doc))
	}

	const targetStart = (page - 1) * pageSize
	const rows = []
	let visibleSeen = 0
	let cursor = 1
	let guard = 0
	const batchSize = Math.max(pageSize * 4, 100)
	while (guard < 600) {
		const res = await sales
			.where(where)
			.orderBy('date', 'desc')
			.orderBy('created_at', 'desc')
			.skip((cursor - 1) * batchSize)
			.limit(batchSize)
			.get()
		const docs = Array.isArray(res.data) ? res.data : []
		if (!docs.length) break
		for (const doc of docs) {
			if (saleMentionsHiddenCustomer(doc, hiddenCustomerIdSet)) continue
			if (visibleSeen >= targetStart && rows.length < pageSize) rows.push(buildSaleListRow(doc))
			visibleSeen += 1
			if (rows.length >= pageSize) break
		}
		if (rows.length >= pageSize || docs.length < batchSize) break
		cursor += 1
		guard += 1
	}
	return rows
}

async function listV2(user, data) {
	void user
	const page = Math.max(toNumber(data.page, 1), 1)
	const pageSize = Math.min(Math.max(toNumber(data.pageSize, 20), 1), 50)
	const settlementScope = normalizeSettlementScope(data.settlementScope || data.settlement_scope)
	const paymentStatus = normalizeString(data.paymentStatus)
	const hasRemark = normalizeHasRemarkFilter(data.hasRemark || data.has_remark)
	const remarkTag = normalizeRemarkTagFilter(data.remarkTag || data.remark_tag)

	const hiddenCustomerIds = await fetchHiddenCustomerIds(customers)
	const hiddenCustomerIdSet = buildHiddenCustomerIdSet(hiddenCustomerIds)
	const { keyword, customerId } = resolveSaleListSearchTerms(data)
	const currentCustomerIds = keyword && !customerId
		? await fetchCurrentCustomerIdsByKeyword(keyword, hiddenCustomerIdSet)
		: []
	const where = buildSaleListWhere(data, currentCustomerIds)
	let dataList = []
	let total = 0
	const needPostFilter = Boolean(settlementScope || paymentStatus || hasRemark || remarkTag)

	if (data.summary_only === true) {
		// Statistics-only request skips page enrichment.
	} else if (!needPostFilter) {
		dataList = await fetchVisibleSaleListPageRows(where, page, pageSize, hiddenCustomerIdSet)
		} else {
			const matchedRows = []
			const batchSize = 200
			const needsRefundPending = settlementScope === 'refund_outstanding'
			const needsNetOutstandingEffective = settlementScope === 'net_outstanding_non_zero' || Boolean(paymentStatus)
			const needsOffsetPool = needsRefundPending || needsNetOutstandingEffective
			const allDocs = await readComplete(sales, where, { command: dbCmd, source: 'sale_list_post_filter' })
			allDocs.sort((a, b) => {
				const aDate = normalizeString(a && a.date); const bDate = normalizeString(b && b.date)
				if (aDate !== bDate) return aDate < bDate ? 1 : -1
				const aCreated = toNumber(a && a.created_at, 0); const bCreated = toNumber(b && b.created_at, 0)
				if (aCreated !== bCreated) return bCreated - aCreated
				return normalizeString(a && a._id) < normalizeString(b && b._id) ? 1 : -1
			})
			for (let offset = 0; offset < allDocs.length; offset += batchSize) {
				const docs = allDocs.slice(offset, offset + batchSize)
				const entryRows = buildSaleListBatchEntries(docs)
			const visibleEntryRows = hiddenCustomerIdSet.size
				? entryRows.filter((entry) => !saleMentionsHiddenCustomer(entry.doc, hiddenCustomerIdSet))
				: entryRows
			const offsetSaleIds = needsOffsetPool
				? Array.from(
					new Set(
						visibleEntryRows
							.filter((entry) => {
								if (entry.unresolved) return false
								const outstanding = fix2(entry.effectiveShouldReceive - entry.paidTotal)
								if (!(outstanding < 0)) return false
								if (needsNetOutstandingEffective) return true
								if (needsRefundPending) return entry.effectiveShouldReceive < 0
								return false
							})
							.map((entry) => normalizeString(entry.doc && entry.doc._id))
							.filter(Boolean)
					)
				)
				: []
			const offsetPoolStatsMap = offsetSaleIds.length
				? await buildSaleOffsetPoolStatsMapBySaleIds(offsetSaleIds)
				: new Map()
				for (const entry of visibleEntryRows) {
					if (entry.unresolved) {
						if (paymentStatus && matchRemarkFilters(entry.row, { hasRemark, remarkTag })) {
							throw new FinancialReadError('sale_status_classification_required', { source: 'sale_list_post_filter', source_id: normalizeString(entry.doc && entry.doc._id) })
						}
						if (!settlementScope && !paymentStatus && matchSaleListFilters(entry.row, { settlementScope, hasRemark, remarkTag })) matchedRows.push(entry.row)
						continue
					}
				const row = entry.row
				let refundPending = null
				let netOutstandingEffective = null
				const saleId = normalizeString(entry.doc && entry.doc._id)
				const { enteredAmount: offsetPoolEntered, allocatedAmount: offsetPoolAllocated } = needsOffsetPool
					? resolveSaleOffsetPoolStats(offsetPoolStatsMap, saleId)
					: { enteredAmount: 0, allocatedAmount: 0 }
				if (needsRefundPending) {
					refundPending = computeSaleRefundPendingAmount({
						shouldReceive: entry.shouldReceive,
						amountReceived: entry.amountReceived,
						receiptRoundingAmount: entry.receiptRoundingAmount,
						paidTotal: entry.paidTotal,
						effectiveShouldReceive: entry.effectiveShouldReceive,
						roundingAmount: entry.roundingAmount,
						offsetPoolEntered
					})
				}
				if (needsNetOutstandingEffective) {
					netOutstandingEffective = computeSaleNetOutstandingEffective({
						shouldReceive: entry.shouldReceive,
						amountReceived: entry.amountReceived,
						receiptRoundingAmount: entry.receiptRoundingAmount,
						paidTotal: entry.paidTotal,
						effectiveShouldReceive: entry.effectiveShouldReceive,
						roundingAmount: entry.roundingAmount,
						offsetPoolEntered,
						offsetPoolAllocated
					})
				}
				if (!matchesListPaymentStatus(paymentStatus, resolveListPaymentStatus(entry, netOutstandingEffective))) continue
				if (!matchSaleListFilters(row, {
					settlementScope,
					hasRemark,
					remarkTag,
					refundPending,
					netOutstandingEffective
				})) continue
				if (Number.isFinite(toNumber(netOutstandingEffective, NaN))) {
					row.net_outstanding_effective = fix2(netOutstandingEffective)
				}
				matchedRows.push(row)
			}
			}
		total = matchedRows.length
		const start = (page - 1) * pageSize
		const end = start + pageSize
		dataList = matchedRows.slice(start, end)
	}
	dataList = await enrichSaleRowsWithNetOutstandingEffective(dataList)
	dataList = await enrichSaleListRowsWithBottleStats(dataList)

	if (data.include_summary === false) {
		if (!needPostFilter) {
			if (hiddenCustomerIdSet.size) {
				const docs = await readComplete(sales, where, { command: dbCmd, source: 'sale_visible_count' })
				total = docs.filter(doc => !saleMentionsHiddenCustomer(doc, hiddenCustomerIdSet)).length
			} else total = Number((await sales.where(where).count()).total)
		}
		return { code: 0, data: dataList, total, paging: { page, pageSize, total, hasMore: page * pageSize < total }, summary: null }
	}
	const [summary, monthHeadline] = await Promise.all([
		computeSaleListSummary(where, { settlementScope, paymentStatus, hasRemark, remarkTag }, { hiddenCustomerIds: hiddenCustomerIdSet }),
		computeMonthSalesHeadline(hiddenCustomerIdSet)
	])
	if (!total) total = Number(summary.total || 0)
	const hasMore = page * pageSize < total

	return {
		code: 0,
		data: dataList,
		total,
		paging: {
			page,
			pageSize,
			total,
			hasMore,
			complete: Boolean(summary.accounting_complete)
		},
			summary: {
				accounting_complete: Boolean(summary.accounting_complete),
				filter_accounting_complete: Boolean(summary.accounting_complete),
				unresolved_count: Number(summary.unresolved_count || 0),
				unresolved_source_ids: summary.unresolved_source_ids || [],
				month_accounting_complete: Boolean(monthHeadline.accounting_complete),
				month_unresolved_count: Number(monthHeadline.unresolved_count || 0),
			total,
			paid: summary.accounting_complete ? Number(summary.paid || 0) : null,
			paid_bottle_count: summary.accounting_complete ? Number(summary.paid_bottle_count || 0) : null,
			partial: summary.accounting_complete ? Number(summary.partial || 0) : null,
			unpaid: summary.accounting_complete ? Number(summary.unpaid || 0) : null,
			should_receive_total: summary.accounting_complete ? fix2(summary.should_receive_total || 0) : null,
			amount_received_total: summary.accounting_complete ? fix2(summary.amount_received_total || 0) : null,
			outstanding_total: summary.accounting_complete ? fix2(summary.outstanding_total || 0) : null,
			total_net_weight: fix2(summary.total_net_weight || 0),
			bottle_count: Number(summary.bottle_count || 0),
			truck_count: Number(summary.truck_count || 0),
			agent_sale_count: Number(summary.agent_sale_count || 0),
			bottle_net_weight: fix2(summary.bottle_net_weight || 0),
			truck_net_weight: fix2(summary.truck_net_weight || 0),
			agent_sale_net_weight: fix2(summary.agent_sale_net_weight || 0),
			receivable_outstanding_total: summary.accounting_complete ? fix2(summary.receivable_outstanding_total || 0) : null,
			receivable_outstanding_count: summary.accounting_complete ? Number(summary.receivable_outstanding_count || 0) : null,
			receivable_outstanding_bottle_count: summary.accounting_complete ? Number(summary.receivable_outstanding_bottle_count || 0) : null,
			refund_outstanding_total: summary.accounting_complete ? fix2(summary.refund_outstanding_total || 0) : null,
			refund_outstanding_count: summary.accounting_complete ? Number(summary.refund_outstanding_count || 0) : null,
			refund_outstanding_bottle_count: summary.accounting_complete ? Number(summary.refund_outstanding_bottle_count || 0) : null,
			overpaid_total: summary.accounting_complete ? fix2(summary.overpaid_total || 0) : null,
			overpaid_count: summary.accounting_complete ? Number(summary.overpaid_count || 0) : null,
			overrefund_total: summary.accounting_complete ? fix2(summary.overrefund_total || 0) : null,
			overrefund_count: summary.accounting_complete ? Number(summary.overrefund_count || 0) : null,
			prereceive_total: summary.accounting_complete ? fix2(summary.prereceive_total || 0) : null,
			prereceive_count: summary.accounting_complete ? Number(summary.prereceive_count || 0) : null,
			prerefund_total: summary.accounting_complete ? fix2(summary.prerefund_total || 0) : null,
			prerefund_count: summary.accounting_complete ? Number(summary.prerefund_count || 0) : null,
			month_sales_doc_total: monthHeadline.accounting_complete ? fix2(monthHeadline.month_sales_doc_total || 0) : null,
			month_flow_total: monthHeadline.accounting_complete ? fix2(monthHeadline.month_flow_total || 0) : null,
			month_sales_total: monthHeadline.accounting_complete ? fix2(monthHeadline.month_sales_total || 0) : null,
			month_range_start: normalizeString(monthHeadline.month_range_start),
			month_range_end: normalizeString(monthHeadline.month_range_end)
		}
	}
}

async function getV2(user, data) {
	void user
	const id = normalizeString(data._id || data.id)
	if (!id) return { code: 400, msg: '缺少记录 ID' }
	const res = await sales.doc(id).get()
	const doc = (res.data && res.data[0]) || null
	if (!doc) return { code: 404, msg: '记录不存在' }
	if (saleMentionsHiddenCustomer(doc, await fetchHiddenCustomerIds(customers))) return { code: 404, msg: '记录不存在' }
	const corrected = data.includeBottleStock ? (await stock.snapshotsFor(rawDb, readComplete, [doc])).get(id) : null
  const { amounts, accounting } = computeSaleAmountsForDoc(doc, { allowUnresolved: true })

	return {
		code: 0,
		data: {
			...applyRemarkMetaToDoc(doc),
			...(corrected ? { customer_bottle_stock: corrected } : {}),
			mobile_create_review: await mobileSaleService.review(doc),
			web_save_review: await webSaleService.review(doc),
			accounting,
			out_net_total: amounts.out_net_total,
			back_net_total: amounts.back_net_total,
			total_net_weight: amounts.total_net_weight,
			out_amount: amounts.out_amount,
			back_amount: amounts.back_amount,
			effective_should_receive: amounts.effective_should_receive,
			rounding_amount: amounts.rounding_amount,
			should_receive: amounts.should_receive
		}
	}
}

async function classifyLegacyM3SettlementV1(user, data, requestId, token) {
	const id = normalizeString(data && (data._id || data.id || data.sale_id || data.saleId))
	const settlementMode = normalizeString(data && (data.settlement_mode || data.settlementMode))
	const basis = normalizeString(data && (data.classification_basis || data.classificationBasis))
	const expectedVersion = toNumber(data && (data.expected_source_version ?? data.expectedSourceVersion), NaN)
	if (!id) return { code: 400, msg: '缺少销售单 ID' }
	if (!['sale', 'customer_flow'].includes(settlementMode)) return { code: 400, msg: '结算归属只能是 sale 或 customer_flow' }
	if (basis.length < 8) return { code: 400, msg: '请填写可审查的归属依据（至少 8 个字符）' }
	if (normalizeString(data && data.confirm) !== 'CLASSIFY_M3_SETTLEMENT') {
		return { code: 400, msg: '缺少归属确认文本 CLASSIFY_M3_SETTLEMENT' }
	}
	if (!Number.isFinite(expectedVersion)) return { code: 400, msg: 'expected_source_version 必填' }

	const found = await sales.doc(id).get()
	const existing = (found.data && found.data[0]) || null
	if (!existing) return { code: 404, msg: '销售单不存在' }
	if (saleMentionsHiddenCustomer(existing, await fetchHiddenCustomerIds(customers))) return { code: 404, msg: '销售单不存在' }
	if (normalizeString(existing.price_unit) !== 'm3') return { code: 400, msg: '仅允许核定历史 m³ 销售单' }
	const currentMode = normalizeString(existing.settlement_mode)
	if (['sale', 'customer_flow'].includes(currentMode)) {
		if (currentMode !== settlementMode) {
			return { code: 409, error_code: 'FINANCIAL_CLASSIFICATION_ALREADY_SET', msg: '该销售单已有不同归属，请走正常改单并复核影响' }
		}
		return refreshClassifiedSaleBalance(existing, settlementMode, token, requestId)
	}

	const versionField = Number.isFinite(toNumber(existing.updated_at, NaN)) ? 'updated_at' : 'created_at'
	const sourceVersion = toNumber(existing[versionField], 0)
	if (sourceVersion !== expectedVersion) {
		return { code: 409, error_code: 'SOURCE_VERSION_CHANGED', msg: '销售单已变化，请重新读取后核定' }
	}
	const now = Date.now()
	const updateResult = await sales.where(dbCmd.and([{ _id: id }, { [versionField]: existing[versionField] },
		{ settlement_mode: existing.settlement_mode === undefined ? dbCmd.exists(false) : existing.settlement_mode }])).update({
		settlement_mode: settlementMode,
		accounting_classification_basis: basis,
		accounting_classified_at: now,
		accounting_classified_by: normalizeString(user && user._id),
		accounting_rule_version: saleAccounting.RULE_VERSION,
		updated_at: now
	})
	if (Number(updateResult && updateResult.updated) !== 1) {
		return { code: 409, error_code: 'SOURCE_VERSION_CHANGED', msg: '销售单已变化，请重新读取后核定' }
	}
	await recordLog(user, 'sale_legacy_m3_settlement_classified_v1', {
		sale_id: id,
		customer_id: normalizeString(existing.customer_id),
		settlement_mode: settlementMode,
		classification_basis: basis,
		source_version: sourceVersion,
		rule_version: saleAccounting.RULE_VERSION
	}, requestId)

	return refreshClassifiedSaleBalance(existing, settlementMode, token, requestId)
}

async function refreshClassifiedSaleBalance(existing, settlementMode, token, requestId) {
	const id = existing._id
	const refresh = await callCustomerSettlement('refreshCustomerBalancesV1', {
		customer_id: normalizeString(existing.customer_id)
	}, token, requestId)
	if (Number(refresh && refresh.code) === 0) {
		return { code: 0, msg: '结算归属已核定，客户余额已重算', data: { _id: id, settlement_mode: settlementMode, balances_refreshed: true } }
	}
	const remaining = refresh && refresh.error_code === 'FINANCIAL_CLASSIFICATION_REQUIRED'
		? refresh.data && refresh.data.financial_evidence && refresh.data.financial_evidence.unresolved_source_ids || []
		: []
	return {
		code: 207,
		msg: remaining.length ? '归属已记录；该客户仍有待核 m³ 单据，余额暂未重算' : '归属已记录，但客户余额重算失败',
		data: {
			_id: id,
			settlement_mode: settlementMode,
			balances_refreshed: false,
			remaining_unresolved_source_ids: remaining,
			refresh_error: normalizeString(refresh && refresh.msg)
		}
	}
}

async function quickReceiveV1(user, data, requestId, token) {
	const recordId = normalizeString(data.recordId || data._id || data.id)
	if (!recordId) return { code: 400, msg: '缺少记录 ID' }

	const res = await sales.doc(recordId).get()
	const doc = (res.data && res.data[0]) || null
	if (!doc) return { code: 404, msg: '记录不存在' }
	if (saleMentionsHiddenCustomer(doc, await fetchHiddenCustomerIds(customers))) return { code: 404, msg: '记录不存在' }
	try { await webSaleService.guard(doc) } catch (error) { return { code: error.code || 409, msg: error.message } }
	const mobileGuard = await mobileSaleService.guardMutation(doc)
	if (mobileGuard) return mobileGuard
	if (saleAccounting.resolveSettlementMode(doc) === 'customer_flow') {
		return { code: 400, msg: '该销售单按客户对账页流量结算，不支持直接登记回款' }
	}

	const receiptAmount = toNumber(data.amountReceived ?? data.amount_received, null)
	if (receiptAmount == null || !Number.isFinite(receiptAmount) || receiptAmount <= 0) {
		return { code: 400, msg: '本次回款金额必须大于0' }
	}
	const paymentMethod = normalizePaymentMethod(data.paymentMethod || data.payment_method || doc.payment_method, 'paid')
	if (paymentMethod === 'on_account') return { code: 400, msg: '回款登记必须选择现金/转账/微信/支付宝/支票' }
	const allocationMode = normalizeString(data.allocationMode || data.allocation_mode || 'period').toLowerCase() || 'period'
	if (allocationMode !== 'period') return { code: 400, msg: '仅支持按日期区间分配' }
	const allocationStartDate = normalizeYmdDate(data.allocationStartDate || data.allocation_start_date, '')
	const allocationEndDate = normalizeYmdDate(data.allocationEndDate || data.allocation_end_date, '')
	if (!allocationStartDate || !allocationEndDate) return { code: 400, msg: '请填写分配开始日期和结束日期' }
	if (allocationStartDate > allocationEndDate) return { code: 400, msg: '分配开始日期不能晚于结束日期' }

	const paymentNote = normalizeString(data.paymentNote || data.payment_note)
	const bizDate = normalizeString(data.biz_date || data.bizDate || doc.date)

	const settlementRes = await callCustomerSettlement(
		'createReceiptV1',
		{
			customer_id: normalizeString(doc.customer_id),
			amount: receiptAmount,
			biz_date: bizDate,
			allocation_mode: allocationMode,
			allocation_start_date: allocationStartDate,
			allocation_end_date: allocationEndDate,
			payment_method: paymentMethod,
			note: paymentNote,
			source_type: 'sale_quick_receive',
			source_id: recordId
		},
		token,
		requestId
	)
	if (settlementRes.code !== 0) {
		return { code: settlementRes.code || 400, msg: settlementRes.msg || '回款登记失败' }
	}

	await sales.doc(recordId).update({
		payment_method: paymentMethod,
		updated_at: Date.now()
	})

	const latestRes = await sales.doc(recordId).get()
	const latest = (latestRes.data && latestRes.data[0]) || doc
	const { amounts } = computeSaleAmountsForDoc(latest)
	const sideWarnings = []
	try {
		await resyncSaleVoucherById(user, recordId, requestId)
	} catch (err) {
		if (isMissingCollectionError(err)) sideWarnings.push('凭证未同步（缺集合）')
		else throw err
	}

	await recordLog(
		user,
		'sale_quick_receive_v1',
		{
			id: recordId,
			customer_id: normalizeString(doc.customer_id),
			receipt_amount: receiptAmount,
			side_warnings: sideWarnings
		},
		requestId
	)

	const warningText = sideWarnings.filter(Boolean).join('；')
	const message = warningText ? `回款登记成功（${warningText}）` : '回款登记成功'
	return {
		code: 0,
		msg: message,
		data: {
			_id: recordId,
			receipt_amount: receiptAmount,
			receipt_id: normalizeString(settlementRes?.data?.receipt_id),
			payment_status: normalizePaymentStatusValue(latest.payment_status) || 'unpaid',
			payment_method: normalizePaymentMethod(latest.payment_method, latest.payment_status),
			amount_received: fix2(toNumber(latest.amount_received, 0)),
			payment_note: normalizeString(latest.payment_note),
			should_receive: amounts.should_receive,
			outstanding_amount: computeSettlementOutstanding(
				toNumber(amounts.should_receive, 0),
				toNumber(latest.amount_received, 0),
				toNumber(amounts.rounding_amount, 0)
			),
			warning: warningText
		}
	}
}

function ticketStockKey(sale) {
  const lines = field => (sale[field] || []).map(item => [stock.noOf(item.bottle_no), item.bottle_id || '',
    item.weight_sampled_at || item.scan_location?.captured_at || 0, item.filling_record_id || ''])
  const physical = [lines('out_items'), lines('back_items'), lines('agent_sale_items')]
  const evidence = [sale._id, sale.date, stock.siteOf(sale), sale.created_at, physical,
    physical.some(rows => rows.length) ? [] : lines('deposit_rows')]
  return 'stock-ticket-' + require('crypto').createHash('sha256').update(JSON.stringify(evidence)).digest('hex').slice(0,40)
}

// A newly issued ticket keeps its first verified as-of-sale stock even if earlier business is later corrected.
async function getPdaSaleWithStock(user, data) {
  const result = await pdaSaleRecords.get(user, data)
  if (result.code !== 0 || result.data?.stock_receipt_version !== 1 || result.data.biz_mode !== 'bottle') return result
  const sale = result.data, key = ticketStockKey(sale)
  const first = res => Array.isArray(res.data) ? res.data[0] : res.data
  const receipt = async database => first(await database.collection('crm_operation_logs').doc(key).get())
  let saved = await receipt(db)
  if (!saved) {
    const version = await stock.revision(rawDb)
    const resolved = (await stock.snapshotsFor(rawDb, readComplete, [sale])).get(sale._id)
    // The stock cut-off predates appended rows. Apply only this ticket's own physical delta.
    if (sale.pda_append_revision && !resolved.pending?.length) {
      const bottles = new Set(resolved.bottles)
      for (const row of sale.out_items || []) bottles.add(stock.noOf(row.bottle_no))
      for (const row of sale.back_items || []) bottles.delete(stock.noOf(row.bottle_no))
      resolved.bottles = [...bottles]
    }
    if (await stock.revision(rawDb) !== version) throw Error('存瓶原单已变动，请重新查询小票')
    const readAt = Date.now()
    const deadline = createTxDeadlineMs()
    const tx = await db.startTransaction()
    try {
      const source = first(await tx.collection('crm_sale_records').doc(sale._id).get())
      if (!source || ticketStockKey(source) !== key) throw Error('销售原单已变化，请刷新')
      saved = await receipt(tx)
      if (!saved) {
        saved = { _id:key, action:'customer_bottle_stock_ticket', created_at:Date.now(),
          detail:{sale_id:sale._id, basis_read_at:readAt, date:sale.date, site:stock.siteOf(sale), bottles:resolved.bottles, pending:resolved.pending} }
        await tx.collection('crm_operation_logs').add(saved)
      }
      assertTxWithinBudget(deadline, '销售派生')
      await tx.commit()
    } catch (error) {
      try { await tx.rollback() } catch (_) {}
      saved = await receipt(db)
      if (!saved) throw error
    }
  }
  if (saved.detail?.sale_id !== sale._id || !Array.isArray(saved.detail.bottles)) throw Error('存瓶小票依据待核')
  result.data.deposit_rows = saved.detail.pending?.length ? null : saved.detail.bottles.map(bottle_no => ({bottle_no}))
  result.data.deposit_pending_bottles = saved.detail.pending
  return result
}

async function stockForSite(site, date, beforeSaleId = '') {
  if (!beforeSaleId && (!date || date === stock.businessDate())) {
    const sites = await stock.current(rawDb, readComplete)
    return sites.get(site) || { bottles: [], pending: [] }
  }
  const history = await stock.historyFor(rawDb, readComplete)
  const point = { site, date: date || stock.businessDate() }
  if (beforeSaleId) {
    const original = history.saleById.get(beforeSaleId)
    if (!original) throw Error('原销售单已变化，请刷新')
    point.exclude = original._id
    if (point.date === original.date) Object.assign(point, {time: stock.pointForSale(original).time, id: original._id})
  }
  return stock.snapshot(history, point)
}

async function getCustomerDepositV1(user, data) {
	void user
	const customerId = normalizeString(data.customerId)
	if (!customerId) return { code: 400, msg: 'customerId 必填', data: { bottles: [], raw: '', count: 0 } }

	const customer = await getCustomerById(customerId)
	if (!customer) return { code: 400, msg: '客户不存在', data: { bottles: [], raw: '', count: 0 } }

	const resolvedId = customer._id
	const resolvedName = customer.name

	const dateEnd = normalizeString(data.dateEnd || data.date)
	if (dateEnd && (!/^\d{4}-\d{2}-\d{2}$/.test(dateEnd) || dateEnd > stock.businessDate())) {
    return { code: 400, msg: '请选择已发生的业务日期' }
  }
  const beforeSaleId = normalizeString(data.beforeSaleId)
	if (beforeSaleId && directory.scope() && !(await sales.doc(beforeSaleId).get()).data?.length) {
		return { code: 404, msg: '原销售单不存在' }
	}
	const { bottles, pending } = await stockForSite(resolvedId, dateEnd, beforeSaleId)
	return {
		code: 0,
		data: {
			customer_id: resolvedId,
			customer_name: resolvedName,
			pending, bottles, complete: !pending.length, confirmed_count: bottles.length,
			raw: [bottles.join(' / '), pending.length ? '待核：' + pending.join('、') : ''].filter(Boolean).join('；'),
			count: bottles.length
		}
	}
}

function normalizeMovementSignature(row) {
	const current = row && typeof row === 'object' ? row : {}
	return [
		normalizeBottleNoForCreate(current.bottle_no),
		normalizeString(current.type),
		normalizeString(current.date),
		normalizeEventDay(current.event_day || current.date, current.created_at || Date.now()),
		String(toTimestamp(current.event_at, parseEventAt(current.date, current.created_at || Date.now()))),
		String(toNumber(current.net_weight, 0)),
		normalizeString(current.source_type),
		normalizeString(current.source_id),
		normalizeString(current.customer_id),
		normalizeString(current.customer_name),
		normalizeString(current.note)
	].join('|')
}

async function fetchAgentSaleDocsForBackfill(where, maxRows) {
	const rows = []
	const batchSize = 200
	let page = 1
	let guard = 0
	let limited = false
	while (guard < 1000 && rows.length < maxRows) {
		const res = await sales
			.where(where)
			.field({
				_id: true,
				date: true,
				customer_id: true,
				customer_name: true,
				biz_mode: true,
				agent_sale_items: true,
				created_at: true,
				updated_at: true
			})
			.orderBy('date', 'asc')
			.orderBy('created_at', 'asc')
			.skip((page - 1) * batchSize)
			.limit(batchSize)
			.get()
		const docs = Array.isArray(res.data) ? res.data : []
		if (!docs.length) break
		rows.push(...docs)
		if (rows.length >= maxRows) {
			limited = docs.length === batchSize || rows.length > maxRows
			break
		}
		if (docs.length < batchSize) break
		page += 1
		guard += 1
	}
	return {
		rows: rows.slice(0, maxRows),
		limited
	}
}

async function fetchSaleMovementMapBySourceIds(sourceIds = []) {
	const ids = uniqStrings(sourceIds)
	const out = new Map()
	if (!ids.length) return out
	for (const chunk of sliceIntoChunks(ids, 120)) {
		const res = await movements
			.where({
				source_type: 'sale',
				source_id: dbCmd.in(chunk)
			})
			.field({
				_id: true,
				source_id: true,
				bottle_no: true,
				type: true,
				date: true,
				event_day: true,
				event_at: true,
				net_weight: true,
				customer_id: true,
				customer_name: true,
				note: true,
				created_at: true
			})
			.limit(chunk.length * 20)
			.get()
		for (const row of res.data || []) {
			const sourceId = normalizeString(row && row.source_id)
			if (!sourceId) continue
			if (!out.has(sourceId)) out.set(sourceId, [])
			out.get(sourceId).push(row)
		}
	}
	return out
}

function buildAgentSaleBackfillPlanRow(saleDoc, agentRows, existingRows, expectedRows) {
	const saleId = normalizeString(saleDoc && saleDoc._id)
	const normalizedExisting = Array.isArray(existingRows) ? existingRows : []
	const normalizedExpected = Array.isArray(expectedRows) ? expectedRows : []
	const existingSig = normalizedExisting.map(normalizeMovementSignature).sort()
	const expectedSig = normalizedExpected.map(normalizeMovementSignature).sort()
	const isExactMatch = existingSig.length === expectedSig.length
		&& existingSig.every((item, index) => item === expectedSig[index])
	const bottleNos = collectBottleNosFromRows(agentRows)
	return {
		sale_id: saleId,
		date: normalizeString(saleDoc && saleDoc.date),
		customer_name: normalizeString(saleDoc && saleDoc.customer_name),
		agent_item_count: agentRows.length,
		bottle_nos: bottleNos,
		existing_movement_count: normalizedExisting.length,
		expected_movement_count: normalizedExpected.length,
		needs_rebuild: !isExactMatch,
		reason: isExactMatch
			? ''
			: (normalizedExisting.length === 0 ? 'missing_sale_movements' : 'movement_signature_mismatch')
	}
}

async function triggerAnomalyTouchByChunks(user, token, bottleNos, requestId, batchSize = 120) {
	const normalizedNos = uniqStrings((bottleNos || []).map((item) => normalizeBottleNoForCreate(item)).filter(Boolean))
	if (!normalizedNos.length) {
		return { touched_bottles: 0, warning: '' }
	}
	let warning = ''
	let touchedBottles = 0
	for (const chunk of sliceIntoChunks(normalizedNos, Math.max(Number(batchSize) || 0, 1))) {
		const touchRes = await triggerAnomalyTouchV2(user, token, chunk, requestId)
		touchedBottles += chunk.length
		if (touchRes.warning) warning = warning ? `${warning}；${touchRes.warning}` : touchRes.warning
	}
	return {
		touched_bottles: touchedBottles,
		warning
	}
}

async function backfillAgentSaleBottleMovementsV1(user, data, requestId, token) {
	if (!AGENT_SALE_BACKFILL_ROLES.has(normalizeRole(user && user.role))) {
		return { code: 403, msg: '仅超级管理员可执行代理出站回填' }
	}

	const execute = toBoolean(data && data.execute, false)
	const maxRows = Math.min(Math.max(toNumber(data && (data.max_rows || data.maxRows), 1000), 1), 20000)
	const dateStart = normalizeString(data && (data.date_start || data.dateStart))
	const dateEnd = normalizeString(data && (data.date_end || data.dateEnd))
	const saleId = normalizeString(data && (data.sale_id || data.saleId))
	const touchAnomalies = toBoolean(data && (data.touch_anomalies || data.touchAnomalies), true)
	const touchBatchSize = Math.min(Math.max(toNumber(data && (data.touch_batch_size || data.touchBatchSize), 120), 20), 200)
	const confirmText = normalizeString(data && (data.confirm_text || data.confirmText))

	const where = { biz_mode: 'agent_sale' }
	if (saleId) {
		where._id = saleId
	} else if (dateStart && dateEnd) {
		where.date = dbCmd.and(dbCmd.gte(dateStart), dbCmd.lte(dateEnd))
	} else if (dateStart) {
		where.date = dbCmd.gte(dateStart)
	} else if (dateEnd) {
		where.date = dbCmd.lte(dateEnd)
	}

	const fetchRes = await fetchAgentSaleDocsForBackfill(where, maxRows)
	const saleDocs = fetchRes.rows || []
	const movementMap = await fetchSaleMovementMapBySourceIds(saleDocs.map((row) => normalizeString(row && row._id)))
	const sharedAgentRowsForLinking = saleDocs.flatMap((saleDoc) => {
		const normalizedRows = normalizeAgentRows(saleDoc && saleDoc.agent_sale_items)
		return normalizedRows.map((row) => ({
			...row,
			sale_date: normalizeString(saleDoc && saleDoc.date)
		}))
	})
	const sharedLinkedMeta = await fetchAgentSaleLinkedFillMeta(sharedAgentRowsForLinking)
	const planRows = []
	const rebuildTargets = []
	for (const saleDoc of saleDocs) {
		const agentRows = normalizeAgentRows(saleDoc && saleDoc.agent_sale_items)
		if (!agentRows.length) continue
		const expectedRows = await buildAgentSaleMovementDocs(user, saleDoc, agentRows, sharedLinkedMeta)
		const existingRows = movementMap.get(normalizeString(saleDoc && saleDoc._id)) || []
		const plan = buildAgentSaleBackfillPlanRow(saleDoc, agentRows, existingRows, expectedRows)
		planRows.push(plan)
		if (plan.needs_rebuild) {
			rebuildTargets.push({
				saleDoc,
				agentRows,
				expectedRows,
				bottleNos: plan.bottle_nos
			})
		}
	}

	const summary = {
		scope: {
			sale_id: saleId,
			date_start: dateStart,
			date_end: dateEnd
		},
		limited: Boolean(fetchRes.limited),
		max_rows: maxRows,
		scanned_sales: saleDocs.length,
		eligible_sales: planRows.length,
		rebuild_sales: rebuildTargets.length,
		unchanged_sales: planRows.length - rebuildTargets.length,
		expected_insert_rows: rebuildTargets.reduce((sum, row) => sum + Number(row.expectedRows.length || 0), 0),
		affected_bottles: uniqStrings(rebuildTargets.flatMap((row) => row.bottleNos || [])).length,
		sample_sales: planRows.filter((row) => row.needs_rebuild).slice(0, 20)
	}

	if (!execute) {
		await recordLog(user, 'sale_backfill_agent_sale_movements_v1_preview', summary, requestId)
		return {
			code: 0,
			msg: '预览完成',
			data: {
				execute: false,
				...summary
			}
		}
	}

	if (fetchRes.limited) {
		return { code: 400, msg: `待处理代理销售超过 ${maxRows} 条，请增大 max_rows 后重试` }
	}
	if (confirmText !== AGENT_SALE_BACKFILL_CONFIRM_TEXT) {
		return { code: 400, msg: '缺少确认口令，拒绝执行代理出站回填' }
	}

	let rebuiltSales = 0
	let insertedRows = 0
	const touchedBottleNos = new Set()
	for (const target of rebuildTargets) {
		const saleDoc = target.saleDoc
		const sourceId = normalizeString(saleDoc && saleDoc._id)
		if (!sourceId) continue
		await movements.where({ source_type: 'sale', source_id: sourceId }).remove()
		if (target.expectedRows.length > 0) {
			await movements.add(target.expectedRows)
			insertedRows += target.expectedRows.length
		}
		target.bottleNos.forEach((item) => {
			const no = normalizeBottleNoForCreate(item)
			if (no) touchedBottleNos.add(no)
		})
		rebuiltSales += 1
	}

	const bottleStatusSyncRes = await syncBottleCurrentStatusByBottleNos(Array.from(touchedBottleNos))
	let touchSummary = { touched_bottles: 0, warning: '' }
	if (touchAnomalies && touchedBottleNos.size) {
		touchSummary = await triggerAnomalyTouchByChunks(user, token, Array.from(touchedBottleNos), requestId, touchBatchSize)
	}

	await recordLog(
		user,
		'sale_backfill_agent_sale_movements_v1_execute',
		{
			...summary,
			execute: true,
			rebuilt_sales: rebuiltSales,
			inserted_rows: insertedRows,
			bottle_status_updated_total: bottleStatusSyncRes.updated_total,
			bottle_status_skipped_pending_total: bottleStatusSyncRes.skipped_pending_total,
			touched_bottles: touchSummary.touched_bottles,
			touch_warning: touchSummary.warning || ''
		},
		requestId
	)

	const warningText = touchSummary.warning || ''
	return {
		code: 0,
		msg: warningText ? `回填完成（${warningText}）` : '回填完成',
		data: {
			execute: true,
			...summary,
			rebuilt_sales: rebuiltSales,
			inserted_rows: insertedRows,
			bottle_status_updated_total: bottleStatusSyncRes.updated_total,
			bottle_status_skipped_pending_total: bottleStatusSyncRes.skipped_pending_total,
			touched_bottles: touchSummary.touched_bottles,
			touch_warning: warningText
		}
	}
}

async function updateV2(user, data, requestId, token) {
	const recordId = normalizeString(data.recordId || data._id)
	if (!recordId) return { code: 400, msg: '缺少记录 ID' }
	const payload = data.payload
	if (!payload) return { code: 400, msg: 'payload 必填' }
	const ignoreBottleFlowWarning = toBoolean(data.ignore_bottle_flow_warning ?? data.ignoreBottleFlowWarning, false)
	const scanLocationManaged = toBoolean(data.scan_location_managed ?? data.scanLocationManaged, false)
	const existingRes = await sales.doc(recordId).get()
	const existing = (existingRes.data && existingRes.data[0]) || null
	if (!existing) return { code: 404, msg: '记录不存在' }
	if (saleMentionsHiddenCustomer(existing, await fetchHiddenCustomerIds(customers))) return { code: 404, msg: '记录不存在' }
	try { await webSaleService.guard(existing) } catch (error) { return { code: error.code || 409, msg: error.message } }
	const mobileGuard = await mobileSaleService.guardMutation(existing)
	if (mobileGuard) return mobileGuard
	try { await assertCustomerAdjustmentSourceMutable({ db, command: dbCmd, readComplete, customerId: existing.customer_id, targetType: 'sale', targetId: recordId }) }
	catch (error) { return { code: error.code || 409, msg: error.message } }
	saleAccounting.resolveSettlementMode(existing)

	const base = payload.base || {}
	const carNo = normalizeString(base.carNo)
	// Older H5 drafts carry the plate without the vehicle ID.
	const samePlate = carNo && carNo.toUpperCase() === normalizeString(existing.car_no).toUpperCase()
	const vehicleId = normalizeString(base.vehicleId) || (samePlate ? normalizeString(existing.vehicle_id) : '')
	let outRows = normalizeBottleRows(payload.outRows || [])
	let backRows = normalizeBottleRows(payload.backRows || [])
	let depositRows = normalizeDepositRows(payload.depositRows || [])
	let agentRows = normalizeAgentRows(payload.agentSaleRows || [])

	const date = normalizeString(base.date)
	if (!date) return { code: 400, msg: '日期必填' }

	const customerId = normalizeString(base.customerId)
	if (!customerId) return { code: 400, msg: '客户必选' }

	const customerRefs = await resolveSaleCustomerRefs(customerId)
	if (!customerRefs.ok) return { code: customerRefs.code || 400, msg: customerRefs.msg }
	const customer = customerRefs.billingCustomer
	const deliveryCustomer = customerRefs.deliveryCustomer
	const deliveryMan = joinDelivery(base.delivery1, base.delivery2)

	const bizMode = inferBizMode(base, outRows, backRows, agentRows)
	if (bizMode === 'bottle') {
		const locationContext = {
			existingDeliveryCustomerId: existing.delivery_customer_id || existing.customer_id,
			nextDeliveryCustomerId: deliveryCustomer?._id || customer?._id,
			existingCarNo: existing.car_no,
			nextCarNo: base.carNo,
			clientManaged: scanLocationManaged
		}
		outRows = preserveExistingBottleLocationsForUpdate(outRows, existing.out_items, locationContext)
		backRows = preserveExistingBottleLocationsForUpdate(backRows, existing.back_items, locationContext)
		const prior = new Map((existing.out_items || []).map(row => [row.bottle_id, row]))
		for (const row of outRows) {
			const old = prior.get(row.bottle_id)
			if (old?.added_at && old.bottle_no === row.bottle_no) row.added_at = old.added_at
		}
	}
	if (existing.mobile_back_weight_deferred) {
		if (customer._id !== existing.customer_id || deliveryCustomer._id !== (existing.delivery_customer_id || existing.customer_id) ||
			vehicleId !== existing.vehicle_id || !samePlate || date !== existing.date || base.priceUnit !== existing.price_unit) {
			return { code: 400, msg: '延期回瓶原单不能变更日期、车辆、客户或计价单位' }
		}
		const mismatch = deferredBack.restoreRows(existing, data, backRows, bizMode)
		if (mismatch) return mismatch
	}
	const defaultPricing = resolveSaleDefaultPricing({ deliveryCustomer, billingCustomer: customer })
	const priceUnit = normalizeSalePriceUnit(base.priceUnit) || defaultPricing.priceUnit || 'kg'
	const settlementMode = priceUnit === 'm3'
		? (normalizeString(existing.price_unit) === 'm3' ? saleAccounting.resolveSettlementMode(existing) : 'customer_flow')
		: normalizeSettlementMode(base.settlementMode, saleAccounting.resolveSettlementMode(existing))
	const submittedUnitPrice = toNumber(base.unitPrice, null)
	const unitPrice = submittedUnitPrice > 0 ? submittedUnitPrice : toNumber(defaultPricing.unitPrice, 0)

	const truckNo = normalizeTruckNoForCreate(base.truckNo, base.carNo)
	const truckOutGross = toNumber(base.truckOutGross, 0)
	const truckBackGross = toNumber(base.truckBackGross, 0)
	const truckSettleTare = base.truckSettleTare === '' || base.truckSettleTare == null ? null : toNumber(base.truckSettleTare, null)
	const truckSettleGross = base.truckSettleGross === '' || base.truckSettleGross == null ? null : toNumber(base.truckSettleGross, null)
	const truckReferenceNet = resolveTruckReferenceNetValue(base.truckGrossDiff, base.truckOutGross, base.truckBackGross)
	const truckSettlementNet = resolveTruckSettlementNetValue(base.truckSaleNet, base.truckSettleTare, base.truckSettleGross)
	const truckNetDiffKg = priceUnit === 'kg' ? fix2(truckSettlementNet - truckReferenceNet) : 0
	const truckLossKg = priceUnit === 'kg' ? fix2(Math.max(truckReferenceNet - truckSettlementNet, 0)) : 0
	const truckSaleNet = resolveTruckBillableNetValue({
		priceUnit,
		rawTruckGrossDiff: base.truckGrossDiff,
		rawTruckSaleNet: base.truckSaleNet,
		rawTruckOutGross: base.truckOutGross,
		rawTruckBackGross: base.truckBackGross,
		rawTruckSettleTare: base.truckSettleTare,
		rawTruckSettleGross: base.truckSettleGross
	})

	if (!bizMode) return { code: 400, msg: '业务模式必选' }
	if (bizMode === 'agent_sale' && (!Array.isArray(agentRows) || agentRows.length === 0)) {
		return { code: 400, msg: '代理销售至少填写一行灌装明细' }
	}
	if (bizMode === 'agent_sale') {
		const bindRes = await bindAgentRowsWithLatestFill(agentRows, date)
		if (!bindRes.ok) return { code: 400, msg: bindRes.msg }
		agentRows = bindRes.rows
	}
	if (bizMode === 'truck') {
		if (!truckNo) return { code: 400, msg: '整车模式车牌必填' }
		if (!(Number.isFinite(truckReferenceNet) && truckReferenceNet > 0)) {
			return { code: 400, msg: '整车模式出厂毛重与回厂毛重差值必须大于0' }
		}
		if (priceUnit === 'kg' && !(Number.isFinite(truckSettlementNet) && truckSettlementNet > 0)) {
			return { code: 400, msg: '整车kg结算需填写车皮重与灌装后车毛重，且结算净重必须大于0' }
		}
	}

	const flowIndexPrev = priceUnit === 'm3' ? toNumber(base.flowIndexPrev, null) : null
	const flowIndexCurr = priceUnit === 'm3' ? toNumber(base.flowIndexCurr, null) : null
	const flowVolumeM3 = priceUnit === 'm3' ? toNumber(base.flowVolumeM3, null) : null
	const flowTheoryRatio = priceUnit === 'm3' ? toNumber(base.flowTheoryRatio, null) : null

	if (bizMode === 'bottle' && outRows.length === 0 && backRows.length === 0 && depositRows.length === 0) {
		return { code: 400, msg: '瓶装模式需填写出瓶/回瓶/存瓶' }
	}

	if (
		bizMode === 'bottle' &&
		shouldAutoSyncDepositRowsOnSaleUpdate({
			existingDoc: existing,
			incomingOutRows: outRows,
			incomingDepositRows: depositRows
		})
	) {
		depositRows = buildDepositRowsFromOutRows(outRows)
	}

	const originalReturns = new Map((existing.pilot_return_origins || []).map(item => [item.bottle_no, item.bottle_id]))
	const sameCustomer = existing.customer_id === customer._id && existing.delivery_customer_id === deliveryCustomer._id
	const bottleFlowWarnings = bizMode === 'bottle'
		? await (async () => {
			// R4-07: Evaluate preflight flow warnings per bottle using its own effective date (after-date for newly added bottles).
			const cutover = await filterLegacySaleBottlesForEdit(
				existing,
				{ biz_mode: bizMode, date, out_items: outRows, back_items: backRows, deposit_rows: depositRows },
				doc => [...(doc?.out_items || []).map(r => r.bottle_no), ...(doc?.back_items || []).map(r => r.bottle_no)]
			)
			const legacySet = new Set(cutover.legacyBottleNos)
			const legacyOutRows = outRows.filter(r => legacySet.has(normalizeBottleNoForCreate(r.bottle_no)))
			const rawBack = sameCustomer && originalReturns.size
				? backRows.filter(row => !originalReturns.has(row.bottle_no) || originalReturns.get(row.bottle_no) !== row.bottle_id) : backRows
			const legacyBackRows = rawBack.filter(r => legacySet.has(normalizeBottleNoForCreate(r.bottle_no)))
			if (!legacyOutRows.length && !legacyBackRows.length) return []
			return collectSaleBottleFlowWarnings({
				date,
				customerId: deliveryCustomer._id,
				outRows: legacyOutRows,
				backRows: legacyBackRows,
				excludeSaleId: recordId
			})
		})()
		: []
	if (!ignoreBottleFlowWarning && bottleFlowWarnings.length > 0) {
		return buildBottleFlowWarningResponse(bottleFlowWarnings)
	}

	const flowForCheck = computeFlow(
		{
			flow_index_prev: flowIndexPrev,
			flow_index_curr: flowIndexCurr,
			flow_volume_m3: flowVolumeM3,
			flow_theory_ratio: flowTheoryRatio
		},
		priceUnit
	)
	const amountsForCheck = computeAmounts({
		settlementMode,
		bizMode,
		priceUnit,
		unitPrice,
		outItems: bizMode === 'agent_sale' ? [] : outRows,
		backItems: bizMode === 'agent_sale' ? [] : backRows,
			agentRows,
			truckSaleNet,
			truckOutGross,
			truckBackGross,
			truckSettleTare,
			truckSettleGross,
			flow: flowForCheck,
			roundingAmount: settlementMode === 'customer_flow'
				? 0
				: Math.max(toNumber(existing && existing.rounding_amount, 0), 0)
		})
	const existingOffsetEnabled = resolveSaleOffsetEnabled(existing, true)
	const nextApplyOffsetCredit = existing.offset_use_status === 'pending' && toBoolean(existing.apply_offset_credit, false)
	const amountReceived = settlementMode === 'customer_flow' ? 0 : toNumber(existing && existing.amount_received, 0)
	const nextOffsetEnabled = settlementMode === 'customer_flow' ? false : existingOffsetEnabled
	const paymentStatus = settlementMode === 'customer_flow'
		? 'paid'
		: normalizePaymentStatus(existing && existing.payment_status)
	const paymentMethod = settlementMode === 'customer_flow'
		? 'on_account'
		: normalizePaymentMethod(existing && existing.payment_method, paymentStatus)
	const paymentNote = settlementMode === 'customer_flow' ? '' : normalizeString(existing && existing.payment_note)
	const remarkMeta = deriveRemarkMeta(base.remark)
	const ticketImages = normalizeTicketImages(base.ticketImages, base.ticketImage)

	const updateDoc = {
		date,
		customer_id: customer._id,
		customer_name: customer.name,
		delivery_customer_id: deliveryCustomer._id,
		delivery_customer_name: deliveryCustomer.name,
		delivery_man: deliveryMan,
		vehicle_id: vehicleId,
		car_no: carNo,
		biz_mode: bizMode,
		settlement_mode: settlementMode,
		unit_price: unitPrice,
		price_unit: priceUnit,
		remark: remarkMeta.remark,
		ticket_image: ticketImages[0] || null,
		ticket_images: ticketImages,
		remark_normalized: remarkMeta.remark_normalized,
		remark_tags: remarkMeta.remark_tags,
		system_note: remarkMeta.system_note,
		has_remark: remarkMeta.has_remark,
		payment_status: paymentStatus,
		payment_method: paymentMethod,
		amount_received: amountReceived,
		rounding_amount: settlementMode === 'customer_flow'
			? 0
			: Math.max(toNumber(existing && existing.rounding_amount, 0), 0),
		payment_note: paymentNote,
		apply_offset_credit: nextApplyOffsetCredit,
		offset_enabled: nextOffsetEnabled,
		updated_at: Date.now()
	}

	if (bizMode === 'truck') {
		updateDoc.truck_no = truckNo
		updateDoc.truck_out_gross = truckOutGross
		updateDoc.truck_back_gross = truckBackGross
		updateDoc.truck_gross_diff = truckReferenceNet
		updateDoc.truck_sale_net = priceUnit === 'kg' ? truckSaleNet : null
		updateDoc.truck_settle_tare = priceUnit === 'kg' ? truckSettleTare : null
		updateDoc.truck_settle_gross = priceUnit === 'kg' ? truckSettleGross : null
		updateDoc.truck_net_diff_kg = priceUnit === 'kg' ? truckNetDiffKg : null
		updateDoc.truck_loss_kg = priceUnit === 'kg' ? truckLossKg : null
		updateDoc.out_items = []
		updateDoc.back_items = []
		updateDoc.deposit_rows = []
		updateDoc.agent_sale_items = []
	} else if (bizMode === 'agent_sale') {
		updateDoc.truck_no = ''
		updateDoc.truck_out_gross = null
		updateDoc.truck_back_gross = null
		updateDoc.truck_gross_diff = null
		updateDoc.truck_sale_net = null
		updateDoc.truck_settle_tare = null
		updateDoc.truck_settle_gross = null
		updateDoc.truck_net_diff_kg = null
		updateDoc.truck_loss_kg = null
		updateDoc.agent_sale_items = agentRows
		updateDoc.out_items = []
		updateDoc.back_items = []
		updateDoc.deposit_rows = []
	} else {
		updateDoc.truck_no = ''
		updateDoc.truck_out_gross = null
		updateDoc.truck_back_gross = null
		updateDoc.truck_gross_diff = null
		updateDoc.truck_sale_net = null
		updateDoc.truck_settle_tare = null
		updateDoc.truck_settle_gross = null
		updateDoc.truck_net_diff_kg = null
		updateDoc.truck_loss_kg = null
		updateDoc.agent_sale_items = []
		updateDoc.out_items = outRows
		updateDoc.back_items = backRows
		updateDoc.deposit_rows = depositRows
	}

	if (priceUnit === 'm3' && settlementMode !== 'customer_flow') {
		updateDoc.flow_index_prev = flowIndexPrev
		updateDoc.flow_index_curr = flowIndexCurr
		updateDoc.flow_volume_m3 = flowVolumeM3
		updateDoc.flow_theory_ratio = flowTheoryRatio
	} else {
		updateDoc.flow_index_prev = null
		updateDoc.flow_index_curr = null
		updateDoc.flow_volume_m3 = null
		updateDoc.flow_theory_ratio = null
	}

	const financialChanged = financialIdentity(existing) !== financialIdentity({ ...existing, ...updateDoc })
	if (financialChanged && retainedOffsetUse(existing)) return { code: 409, msg: '原使用冲抵结果待核，请先查询原操作，不能变更金额或另建冲抵请求', data: { offset_use: retainedOffsetUse(existing) } }
	try { await assertOffsetSourceEditable(db, existing, { ...existing, ...updateDoc }) }
	catch (error) { if (error.code === 409) return { code: 409, msg: error.message }; throw error }
	// Metadata edits must not manufacture a new operation that repairs historical
	// balances. A pending operation is continued only through the explicit retry.
	const shouldSyncOffset = financialChanged && settlementMode !== 'customer_flow'
	if (shouldSyncOffset) { updateDoc.offset_sync_revision = `offset-${generateRequestId()}`; updateDoc.offset_sync_status = 'pending' }
	if (bizMode === 'bottle' && !await isCargoPilotVehicle(base)) {
		const ensureRes = await ensureBottlesExist({
			customerId: deliveryCustomer._id,
			customerName: deliveryCustomer.name,
			outRows,
			backRows,
			depositRows
		})
		if (!ensureRes.ok) return { code: 400, msg: ensureRes.msg }
	}
	await writeSaleSource(db, existing, { ...existing, ...updateDoc }, tx => tx.collection('crm_sale_records').doc(recordId).update(updateDoc))
	if (webSave.context.getStore()?.saved) return { code: 0, data: { _id: recordId } }
	await movements
		.where({ source_type: 'sale', source_id: recordId })
		.remove()
	await appendSaleMovementRecords(user, { ...existing, ...updateDoc, _id: recordId }, {
		bizMode,
		outRows,
		backRows,
		agentRows
	})
	const touchedBottleNos = [
		...collectSaleBottleNosFromDoc(existing),
		...collectSaleBottleNosFromDoc({
			out_items: outRows,
			back_items: backRows,
			deposit_rows: depositRows,
			agent_sale_items: agentRows
		})
	]
	const bottleStatusSyncRes = await syncSaleBottleOwnership(existing, { ...existing, ...updateDoc })
	const bottleDepositReconcileRes = bottleStatusSyncRes.deposit
	const flow = computeFlow(updateDoc, priceUnit)
	const amounts = computeAmounts({
		settlementMode,
		bizMode,
		priceUnit,
		unitPrice,
		outItems: bizMode === 'agent_sale' ? [] : outRows,
		backItems: bizMode === 'agent_sale' ? [] : backRows,
			agentRows,
			truckSaleNet,
			truckOutGross,
			truckBackGross,
			truckSettleTare,
			truckSettleGross,
			flow,
			roundingAmount: toNumber(base.roundingAmount, 0)
		})
	const sideWarnings = []
	const updateStartLossNos = (await filterLegacySaleBottlesForEdit(
		existing,
		{ ...existing, ...updateDoc },
		collectSaleBackBottleNosFromDoc
	)).legacyBottleNos
	const startLossSyncRes = updateStartLossNos.length
		? await syncFillingStartLossAdjustments(
			user,
			token,
			updateStartLossNos,
			requestId,
			'sale_filling_start_loss_sync_update_failed'
		)
		: { ok: true, warning: '' }
	if (startLossSyncRes.warning) sideWarnings.push(startLossSyncRes.warning)
	try {
		await replaceSaleGasInventoryMovement({
			sourceId: recordId,
			saleDoc: { ...updateDoc, _id: recordId },
			bizMode,
			amounts,
			now: Date.now(),
			user
		})
	} catch (err) {
		if (isMissingCollectionError(err)) sideWarnings.push('库存流水未同步（缺集合）')
		else throw err
	}

	let offsetSync = retainedOffsetSync(existing)
	if (shouldSyncOffset) {
		offsetSync = await syncOffsetCreditForSale({ ...existing, ...updateDoc, _id: recordId }, token, requestId)
	}
	if (offsetSync?.warning) sideWarnings.push(offsetSync.warning)
	const offsetUse = retainedOffsetUse(existing)
	if (offsetUse?.warning) sideWarnings.push(offsetUse.warning)
	if (financialChanged && settlementMode !== 'customer_flow') {
		const prepayApplyRes = await callCustomerSettlement(
			'autoApplyPrepayToSaleV1',
			{
				sale_id: recordId,
				exclude_offset_credit: !(nextApplyOffsetCredit && normalizeRole(user && user.role) === 'superadmin')
			},
			token,
			requestId
		)
		if (prepayApplyRes.code !== 0) {
			sideWarnings.push(normalizeString(prepayApplyRes.msg) || '客户预付款抵扣未同步')
		} else if (toNumber(prepayApplyRes?.data?.applied_amount, 0) > 0) {
			try {
				await resyncSaleVoucherById(user, recordId, requestId)
			} catch (err) {
				if (isMissingCollectionError(err)) sideWarnings.push('预付款抵扣后凭证未同步（缺集合）')
				else throw err
			}
		}
	}
	const updateCutover = await filterLegacySaleBottlesForEdit(existing, { ...existing, ...updateDoc }, collectSaleBottleNosFromDoc)
	const updateTruckNos = [
		...collectSaleTruckNosFromDoc(existing),
		...collectSaleTruckNosFromDoc({ biz_mode: bizMode, truck_no: truckNo })
	]
	const touchRes = (updateCutover.legacyBottleNos.length || updateTruckNos.length)
		? await triggerAnomalyTouchV2(
			user,
			token,
			{
				bottleNos: updateCutover.legacyBottleNos,
				truckNos: updateTruckNos
			},
			requestId
		)
		: { ok: true, warning: '' }
	const regWarnings = []
	const uniqueTouchedBottleNos = Array.from(new Set((touchedBottleNos || []).map((item) => normalizeBottleNoForCreate(item)).filter(Boolean)))
	const regEventWarning = await enqueueRegBridge(
		'enqueueEventV1',
		{
			source_type: 'sale',
			source_id: recordId,
			event_type: '',
			bottle_nos: uniqueTouchedBottleNos,
			event_at: Date.now(),
			enqueue_snapshot: true
		},
		token,
		requestId,
		user,
		'sale_reg_enqueue_update_event_failed'
	)
	if (regEventWarning) regWarnings.push(regEventWarning)
	if (uniqueTouchedBottleNos.length) {
		const regSnapshotWarning = await enqueueRegBridge(
			'enqueueSnapshotV1',
			{
				source_type: 'sale',
				source_id: recordId,
				bottle_nos: uniqueTouchedBottleNos,
				event_at: Date.now()
			},
			token,
			requestId,
			user,
			'sale_reg_enqueue_update_snapshot_failed'
		)
		if (regSnapshotWarning) regWarnings.push(regSnapshotWarning)
	}
	if (regWarnings.length) sideWarnings.push(regWarnings.join('；'))
	await recordLog(
		user,
		'sale_update_v2',
		{
			id: recordId,
			biz_mode: bizMode,
			bottle_status_updated_total: bottleStatusSyncRes.updated_total,
			bottle_status_skipped_pending_total: bottleStatusSyncRes.skipped_pending_total,
			bottle_status_deposit_reconciled_total: bottleDepositReconcileRes.updated_total,
			bottle_status_deposit_forced_total: bottleDepositReconcileRes.forced_customer_total,
			bottle_status_deposit_cleared_total: bottleDepositReconcileRes.cleared_customer_total,
			bottle_status_deposit_conflict_total: bottleDepositReconcileRes.conflict_total,
			bottle_flow_warning_overridden: ignoreBottleFlowWarning && bottleFlowWarnings.length > 0,
			bottle_flow_warning_count: bottleFlowWarnings.length,
			bottle_flow_warning_bottles: bottleFlowWarnings.map((item) => `${item.direction}:${item.bottle_no}`),
			touch_warning: touchRes.warning || '',
			side_warnings: sideWarnings
		},
		requestId
	)
	const warningText = [...sideWarnings, touchRes.warning || ''].filter(Boolean).join('；')
	return {
		code: 0,
		msg: warningText ? `更新成功（${warningText}）` : '更新成功',
		data: {
			warning: warningText,
			offset_sync: offsetSync,
			offset_use: offsetUse,
			bottle_flow_warning_overridden: ignoreBottleFlowWarning && bottleFlowWarnings.length > 0,
			bottle_flow_warning_count: bottleFlowWarnings.length,
			bottle_status_deposit_reconciled_total: bottleDepositReconcileRes.updated_total
		}
	}
}

async function updateSettlementV1(user, data, requestId, token) {
	const recordId = normalizeString(data.recordId || data._id || data.id)
	if (!recordId) return { code: 400, msg: '缺少记录 ID' }

	const existingRes = await sales.doc(recordId).get()
	const existing = (existingRes.data && existingRes.data[0]) || null
	if (!existing) return { code: 404, msg: '记录不存在' }
	if (saleMentionsHiddenCustomer(existing, await fetchHiddenCustomerIds(customers))) return { code: 404, msg: '记录不存在' }
	try { await webSaleService.guard(existing) } catch (error) { return { code: error.code || 409, msg: error.message } }
	const mobileGuard = await mobileSaleService.guardMutation(existing)
	if (mobileGuard) return mobileGuard
	try { await assertCustomerAdjustmentSourceMutable({ db, command: dbCmd, readComplete, customerId: existing.customer_id, targetType: 'sale', targetId: recordId }) }
	catch (error) { return { code: error.code || 409, msg: error.message } }
	saleAccounting.resolveSettlementMode(existing)

	const payload = data && typeof data.settlement === 'object' ? data.settlement : {}
	const priceUnit = normalizeString(existing && existing.price_unit) || 'kg'
	const settlementMode = saleAccounting.resolveSettlementMode(existing)
	if (settlementMode === 'customer_flow') {
		return { code: 400, msg: '该销售单按客户对账页流量结算，不能在销售单内登记收款' }
	}

	const existingRounding = Math.max(toNumber(existing && existing.rounding_amount, 0), 0)
	const roundingAmount = Math.max(
		toNumber(payload.roundingAmount ?? payload.rounding_amount, existingRounding),
		0
	)
	const amountReceived = toNumber(
		payload.amountReceived ?? payload.amount_received,
		toNumber(existing && existing.amount_received, 0)
	)
	const settlementDoc = {
		...existing,
		rounding_amount: roundingAmount
	}
	const { amounts } = computeSaleAmountsForDoc(settlementDoc)

	const paymentStatus = normalizePaymentStatus(payload.paymentStatus ?? payload.payment_status ?? existing.payment_status)
	const paymentMethod = normalizePaymentMethod(payload.paymentMethod ?? payload.payment_method ?? existing.payment_method, paymentStatus)
	const paymentNote = normalizeString(payload.paymentNote ?? payload.payment_note ?? existing.payment_note)
	const settlementCheck = validateSettlement({
		shouldReceive: amounts.should_receive,
		paymentStatus,
		paymentMethod,
		amountReceived,
		roundingAmount
	})
	if (!settlementCheck.ok) return { code: 400, msg: settlementCheck.msg }

	const existingOffsetEnabled = resolveSaleOffsetEnabled(existing, true)
	const requestedOffsetEnabled = toBoolean(payload.offsetEnabled ?? payload.offset_enabled, existingOffsetEnabled)
	const existingApplyOffsetCredit = toBoolean(existing && (existing.apply_offset_credit ?? existing.applyOffsetCredit), false)
	const pendingOffsetUse = retainedOffsetUse(existing)
	// A pending request is recovered by its own endpoint; unchecking a fresh form cannot cancel its durable authorization.
	const nextApplyOffsetCredit = pendingOffsetUse ? existingApplyOffsetCredit : toBoolean(payload.applyOffsetCredit ?? payload.apply_offset_credit, existingApplyOffsetCredit)
	const canApplyOffsetCredit = canUseSaleOffsetCredit(user)
	if (nextApplyOffsetCredit && !canApplyOffsetCredit) {
		return { code: 403, msg: '当前账号无使用冲抵款权限，请联系超级管理员授权' }
	}

	const effectiveShouldReceive = toNumber(amounts.effective_should_receive, 0)
	const offsetDelta = fix2(Math.max(0, amountReceived - effectiveShouldReceive))
	const settlementAmountsChanged = amountReceived !== toNumber(existing.amount_received, 0) || roundingAmount !== existingRounding
	const nextOffsetEnabled = offsetDelta > 0 || !settlementAmountsChanged ? requestedOffsetEnabled : false
	if (existingOffsetEnabled && !nextOffsetEnabled) {
		const hasAllocated = await hasAllocatedOffsetCreditForSale(normalizeString(existing.customer_id), recordId)
		if (hasAllocated) return { code: 400, msg: '请先在客户对账回滚/调整冲抵分配' }
	}

	const updateDoc = {
		payment_status: paymentStatus,
		payment_method: paymentMethod,
		amount_received: amountReceived,
		rounding_amount: roundingAmount,
		payment_note: paymentNote,
		apply_offset_credit: nextApplyOffsetCredit,
		offset_enabled: nextOffsetEnabled,
		updated_at: Date.now()
	}

	const financialChanged = financialIdentity(existing) !== financialIdentity({ ...existing, ...updateDoc })
	if (financialChanged && pendingOffsetUse) return { code: 409, msg: '原使用冲抵结果待核，请先查询原操作，不能变更金额或另建冲抵请求', data: { offset_use: pendingOffsetUse } }
	try { await assertOffsetSourceEditable(db, existing, { ...existing, ...updateDoc }) }
	catch (error) { if (error.code === 409) return { code: 409, msg: error.message }; throw error }
	if (financialChanged) {
		updateDoc.offset_sync_revision = `offset-${generateRequestId()}`
		updateDoc.offset_sync_status = 'pending'
	}
	const shouldApplyOffset = !pendingOffsetUse && nextApplyOffsetCredit && (financialChanged || !existingApplyOffsetCredit)
	if (shouldApplyOffset) {
		updateDoc.offset_use_revision = `offset-use-${generateRequestId()}`
		updateDoc.offset_use_status = 'pending'
		updateDoc.offset_use_error = ''
	}
	await writeSaleSource(db, existing, { ...existing, ...updateDoc }, tx => tx.collection('crm_sale_records').doc(recordId).update(updateDoc))
	if (webSave.context.getStore()?.saved) return { code: 0, data: { _id: recordId } }
	const sideWarnings = []

	const date = normalizeString(existing && existing.date)
	const customerId = normalizeString(existing && existing.customer_id)
	const offsetSync = financialChanged
		? await syncOffsetCreditForSale({ ...existing, ...updateDoc, _id: recordId }, token, requestId)
		: retainedOffsetSync(existing)
	if (offsetSync?.warning) sideWarnings.push(offsetSync.warning)

	// An existing use-offset preference is not a new instruction on a note edit.
	const offsetUse = shouldApplyOffset
		? (offsetSync?.status === 'pending'
			? { ...retainedOffsetUse({ ...existing, ...updateDoc, _id: recordId }), warning: '请先确认本单原入池结果，再查询并继续使用冲抵' }
			: await applyOffsetUseForSale({ ...existing, ...updateDoc, _id: recordId }, user, token, requestId))
		: pendingOffsetUse
	if (offsetUse?.warning) sideWarnings.push(offsetUse.warning)

	await recordLog(
		user,
		'sale_update_settlement_v1',
		{
			id: recordId,
			payment_status: paymentStatus,
			payment_method: paymentMethod,
			amount_received: amountReceived,
			rounding_amount: roundingAmount,
			apply_offset_credit: nextApplyOffsetCredit,
			offset_enabled: nextOffsetEnabled,
			side_warnings: sideWarnings
		},
		requestId
	)

	const warningText = sideWarnings.filter(Boolean).join('；')
	return {
		code: 0,
		msg: warningText ? `结算更新成功（${warningText}）` : '结算更新成功',
		data: { warning: warningText, offset_sync: offsetSync, offset_use: offsetUse }
	}
}

async function filterLegacySaleBottlesForEdit(beforeDoc, afterDoc, collectorFn, { dbOrTx = db, policy: passedPolicy = null } = {}) {
	const beforeNos = beforeDoc ? [...new Set(collectorFn(beforeDoc).map(item => normalizeBottleNoForCreate(item)).filter(Boolean))] : []
	const afterNos = afterDoc ? [...new Set(collectorFn(afterDoc).map(item => normalizeBottleNoForCreate(item)).filter(Boolean))] : []
	const allNos = [...new Set([...beforeNos, ...afterNos])].sort()
	if (!allNos.length) return { legacyBottleNos: [], bypassedBottleNos: [] }
	const isBottleBiz = (beforeDoc?.biz_mode === 'bottle') || (afterDoc?.biz_mode === 'bottle')
	if (!isBottleBiz) return { legacyBottleNos: allNos, bypassedBottleNos: [] }
	const beforeDay = normalizeString(beforeDoc?.date).slice(0, 10)
	const afterDay = normalizeString(afterDoc?.date).slice(0, 10)
	const beforeSet = new Set(beforeNos)
	const afterSet = new Set(afterNos)
	const byDay = new Map()
	for (const no of allNos) {
		const days = []
		if (beforeSet.has(no) && beforeDay) days.push(beforeDay)
		if (afterSet.has(no) && afterDay) days.push(afterDay)
		const effectiveDay = days.sort()[0] || ''
		if (!byDay.has(effectiveDay)) byDay.set(effectiveDay, [])
		byDay.get(effectiveDay).push(no)
	}
	const cycleStore = require('./bottleCycleStoreLocal')
	const policy = passedPolicy || await cycleStore.readPolicy(dbOrTx)
	const legacySet = new Set()
	const bypassedSet = new Set()
	for (const [day, groupNos] of byDay.entries()) {
		const res = await cycleStore.filterLegacyBottleNosByCutover(dbOrTx, dbCmd, groupNos, day, { policy })
		for (const no of res.legacyBottleNos) legacySet.add(no)
		for (const no of res.bypassedBottleNos) bypassedSet.add(no)
	}
	return { legacyBottleNos: [...legacySet].sort(), bypassedBottleNos: [...bypassedSet].sort(), policy }
}

function firstDoc(res) {
	return (Array.isArray(res?.data) ? res.data[0] : res?.data) || null
}

function deleteTaskVersion(task) {
	const where = { _id: task._id, status: task.status }
	for (const key of ['lease_id', 'lease_until', 'attempts', 'updated_at']) {
		where[key] = task[key] === undefined ? dbCmd.exists(false) : task[key]
	}
	return where
}

async function runSaleDeleteDerivedCleanup({ saleDoc, recordId, user, token, requestId, resumed = false }) {
	const taskId = `del_${recordId}`
	const taskCol = db.collection('crm_sale_delete_tasks')
	const leaseId = `lease_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
	const leaseNow = Date.now()
	const existingTask = firstDoc(await taskCol.doc(taskId).get())
	if (!existingTask || existingTask.sale_id !== recordId || existingTask.sale_snapshot?._id !== recordId) {
		throw new Error('销售删单任务缺失或来源不匹配')
	}
	if (existingTask.status === 'manual_required' && user.role !== 'superadmin') return { code: 409, msg: '该任务需管理员核查' }
	if (existingTask.status === 'complete') {
		return { code: 0, msg: '删除收尾已完成（幂等回执）', data: { warning: '', resumed: true, already_completed: true, task_status: 'complete' } }
	}
	if (existingTask.lease_id && Number(existingTask.lease_until || 0) > leaseNow) {
		return { code: 0, msg: '删除收尾任务正在由其他进程处理', data: { warning: '删除收尾处理中', resumed, busy: true, task_status: existingTask.status || 'pending' } }
	}
	const casWhere = deleteTaskVersion(existingTask)
	const leaseUntil = leaseNow + 180000
	const claimRes = await taskCol.where(casWhere).update({
		lease_id: leaseId,
		lease_until: leaseUntil,
		updated_at: leaseNow
	})
	if (Number(claimRes?.updated) !== 1) {
		return { code: 0, msg: '删除收尾任务已被其他进程领取', data: { warning: '删除收尾处理中', resumed, busy: true, task_status: 'pending' } }
	}

	const finish = async patch => {
		const result = await taskCol.where({ _id: taskId, lease_id: leaseId, lease_until: dbCmd.gt(Date.now()) }).update(patch)
		if (result?.updated !== 1) throw Object.assign(new Error('删单租约已变化，请刷新任务状态'), { cycleCode: 409 })
	}
	const releaseWithBackoff = async (errorMessage, attemptsPrev = Number(existingTask?.attempts || 0)) => {
		const now = Date.now()
		const attempts = attemptsPrev + 1
		const backoffMs = Math.min(60000 * (2 ** Math.min(attempts - 1, 5)), 1800000)
		const patch = {
			status: 'pending',
			last_error: String(errorMessage || '删除收尾失败').slice(0, 500),
			lease_id: '',
			lease_until: 0,
			attempts,
			next_retry_at: now + backoffMs,
			updated_at: now
		}
		await finish(patch)
	}

	try {
		const cleanupId = `sale-remove-${recordId}`
		const source = `sale:${recordId}`
		const sideWarnings = []
		const backBottleNosForStartLoss = collectSaleBackBottleNosFromDoc(saleDoc)
		const voucherRes = await vouchers.where({ source }).limit(1).get()
		const voucher = firstDoc(voucherRes)
		let deletingVoucherId = ''
		if (voucher) {
			if (normalizeString(voucher.status) === 'posted') {
				sideWarnings.push('凭证已过账未删除，请财务核查')
			} else {
				await voucherEntries.where({ voucher_id: voucher._id }).remove()
				deletingVoucherId = voucher._id
			}
		}
		await movements.where({ source_type: 'sale', source_id: recordId }).remove()
		const touchedBottleNos = collectSaleBottleNosFromDoc(saleDoc)
		const bottleStatusSyncRes = await syncSaleBottleOwnership(saleDoc, null, recordId)
		const bottleDepositReconcileRes = bottleStatusSyncRes.deposit
		if (Number(bottleDepositReconcileRes?.conflict_total || 0) > 0) {
			sideWarnings.push(`押金归属存在 ${bottleDepositReconcileRes.conflict_total} 处冲突，需人工核查`)
		}
		if (Number(bottleStatusSyncRes?.skipped_pending_total || 0) > 0) {
			sideWarnings.push(`存在 ${bottleStatusSyncRes.skipped_pending_total} 只钢瓶归属待核，暂未完成更新`)
		}
		try {
			await removeSaleGasInventoryMovement(recordId)
		} catch (err) {
			if (isMissingCollectionError(err)) sideWarnings.push('库存流水未同步删除（缺集合）')
			else throw err
		}
		const removeStartLossNos = saleDoc.biz_mode === 'bottle'
			? (await require('./bottleCycleStoreLocal').filterLegacyBottleNosByCutover(db, dbCmd, backBottleNosForStartLoss, saleDoc.date)).legacyBottleNos
			: backBottleNosForStartLoss
		const startLossSyncRes = removeStartLossNos.length
			? await syncFillingStartLossAdjustments(
				user,
				token,
				removeStartLossNos,
				cleanupId,
				'sale_filling_start_loss_sync_remove_failed'
			)
			: { ok: true, warning: '' }
		if (startLossSyncRes.warning) sideWarnings.push(startLossSyncRes.warning)
		const customerId = normalizeString(saleDoc.customer_id)
		const releaseSaleSettlementRes = await callCustomerSettlement(
			'releaseSaleSettlementOnRemoveV1',
			{
				customer_id: customerId,
				sale_id: recordId
			},
			token,
			cleanupId
		)
		if (releaseSaleSettlementRes.code !== 0) {
			sideWarnings.push(normalizeString(releaseSaleSettlementRes.msg) || '销售结算关联未同步回收')
			const refreshBalanceRes = await callCustomerSettlement(
				'refreshCustomerBalancesV1',
				{ customer_id: customerId },
				token,
				cleanupId
			)
			if (refreshBalanceRes.code !== 0) {
				sideWarnings.push(normalizeString(refreshBalanceRes.msg) || '客户余额未同步')
			}
		}

		const removeCutover = saleDoc.biz_mode === 'bottle'
			? await require('./bottleCycleStoreLocal').filterLegacyBottleNosByCutover(db, dbCmd, touchedBottleNos, saleDoc.date)
			: { legacyBottleNos: touchedBottleNos }
		const removeTruckNos = collectSaleTruckNosFromDoc(saleDoc)
		const touchRes = (removeCutover.legacyBottleNos.length || removeTruckNos.length)
			? await triggerAnomalyTouchV2(
				user,
				token,
				{
					bottleNos: removeCutover.legacyBottleNos,
					truckNos: removeTruckNos
				},
				cleanupId
			)
			: { ok: true, warning: '' }
		const regWarning = await enqueueRegBridge(
			'enqueueSnapshotV1',
			{
				source_type: 'sale',
				source_id: recordId,
				bottle_nos: touchedBottleNos,
				event_at: Number(existingTask.created_at || leaseNow)
			},
			token,
			cleanupId,
			user,
			'sale_reg_enqueue_remove_failed', true
		)
		if (regWarning) sideWarnings.push(regWarning)
		const warningText = [...sideWarnings, touchRes.warning || ''].filter(Boolean).join('；')
		const allClean = !warningText
			&& touchRes.ok !== false
			&& Number(bottleDepositReconcileRes?.conflict_total || 0) === 0
			&& Number(bottleStatusSyncRes?.skipped_pending_total || 0) === 0
		// R5-07: Only mark durable delete task complete when EVERY downstream cleanup (including deposit & ownership) succeeded cleanly!
		const now = Date.now()
		if (allClean) {
			if (now >= leaseUntil) throw Object.assign(new Error('删单租约已过期，请刷新任务状态'), { cycleCode: 409 })
			if (deletingVoucherId) await vouchers.doc(deletingVoucherId).remove()
			const donePatch = { status: 'complete', completed_at: now, last_error: '', lease_id: '', lease_until: 0, next_retry_at: 0, updated_at: now }
			await finish(donePatch)
		} else {
			await releaseWithBackoff(warningText)
		}
		await recordLog(
			user,
			'sale_remove_v2',
			{
				id: recordId,
				resumed,
				task_status: allClean ? 'complete' : 'pending',
				biz_mode: normalizeString(saleDoc.biz_mode),
				bottle_status_updated_total: bottleStatusSyncRes.updated_total,
				bottle_status_skipped_pending_total: bottleStatusSyncRes.skipped_pending_total,
				bottle_status_deposit_reconciled_total: bottleDepositReconcileRes.updated_total,
				bottle_status_deposit_forced_total: bottleDepositReconcileRes.forced_customer_total,
				bottle_status_deposit_cleared_total: bottleDepositReconcileRes.cleared_customer_total,
				bottle_status_deposit_conflict_total: bottleDepositReconcileRes.conflict_total,
				touch_warning: touchRes.warning || '',
				side_warnings: sideWarnings
			},
			requestId
		)
		return {
			code: 0,
			msg: warningText ? `删除成功（${warningText}）` : (resumed ? '删除收尾已续跑完成' : '删除成功'),
			data: { warning: warningText, resumed, task_status: allClean ? 'complete' : 'pending' }
		}
	} catch (error) {
		await releaseWithBackoff(error?.message || '删除收尾异常').catch(err => console.error('[crm-sale] delete_backoff', taskId, err.message))
		throw error
	}
}

async function removeV2(user, data, requestId, token) {
	const recordId = normalizeString(data.recordId || data._id || data.id)
	if (!recordId) return { code: 400, msg: '缺少记录 ID' }

	const hiddenCustomerIds = await fetchHiddenCustomerIds(customers)
	const saleRes = await sales.doc(recordId).get()
	const saleDoc = firstDoc(saleRes)
	if (!saleDoc) {
		// Durable delete recovery (R4-03): resume pending delete task or return idempotent completion instead of 404.
		const taskRes = await db.collection('crm_sale_delete_tasks').doc(`del_${recordId}`).get()
		const pendingTask = firstDoc(taskRes)
		if (pendingTask && pendingTask.sale_snapshot) {
			if (saleMentionsHiddenCustomer(pendingTask.sale_snapshot, hiddenCustomerIds)) {
				return { code: 404, msg: '记录不存在' }
			}
			if (pendingTask.status === 'complete') {
				return { code: 0, msg: '删除收尾已完成（幂等回执）', data: { warning: '', resumed: true, already_completed: true, task_status: 'complete' } }
			}
			return runSaleDeleteDerivedCleanup({
				saleDoc: pendingTask.sale_snapshot,
				recordId,
				user,
				token,
				requestId,
				resumed: true
			})
		}
		return { code: 404, msg: '记录不存在' }
	}
	if (saleMentionsHiddenCustomer(saleDoc, hiddenCustomerIds)) return { code: 404, msg: '记录不存在' }
	try { await webSaleService.guard(saleDoc) } catch (error) { return { code: error.code || 409, msg: error.message } }
	try { await require('./vehicleCargoPilotLocal').guardRemove(db, recordId, saleDoc) } catch (error) {
		if (error.cargoCode) return { code: error.cargoCode, msg: error.message }
		throw error
	}
	const mobileGuard = await mobileSaleService.guardMutation(saleDoc)
	if (mobileGuard) return mobileGuard

	// Settlement release checks the whole customer ledger. Reject before deleting
	// any source, voucher or movement if that later step cannot classify it.
	try { await assertCustomerAdjustmentSourceMutable({ db, command: dbCmd, readComplete, customerId: saleDoc.customer_id, targetType: 'sale', targetId: recordId }) }
	catch (error) { return { code: error.code || 409, msg: error.message } }
	saleAccounting.resolveSettlementMode(saleDoc)
	const customerSalesBeforeRemove = await readComplete(sales, { customer_id: normalizeString(saleDoc.customer_id) }, {
		command: dbCmd, source: 'sale_remove_preflight'
	})
	saleAccounting.assertSalesClassified(customerSalesBeforeRemove.filter((row) => !saleMentionsHiddenCustomer(row, hiddenCustomerIds)))

	try { await assertOffsetSourceEditable(db, saleDoc, null) }
	catch (error) { if (error.code === 409) return { code: 409, msg: error.message }; throw error }

	const source = `sale:${recordId}`
	// R4-03: Atomically lock/guard draft voucher (mutex with voucher postV1) AND persist durable delete task in ONE tx.
	// Never swallow missing-collection errors on required vouchers or delete-tasks collections!
	await writeSaleSource(
		db,
		saleDoc,
		null,
		tx => tx.collection('crm_sale_records').doc(recordId).remove(),
		null,
		null,
		{
			preflightInTx: async tx => {
				const voucherRes = await tx.collection('crm_vouchers').where({ source }).limit(2).get()
				if (!Array.isArray(voucherRes.data) || voucherRes.data.length > 1) throw Object.assign(new Error('关联凭证未唯一匹配'), { cycleCode: 409 })
				const voucher = firstDoc(voucherRes)
				if (voucher) {
					const st = normalizeString(voucher.status)
					if (st === 'posted') {
						throw Object.assign(new Error('凭证已过账，禁止删除销售单'), { code: 400, cycleCode: 400, error_code: 'SALE_VOUCHER_POSTED' })
					}
					// The ledger reads entries directly. No deleted source may retain a visible entry.
					await tx.collection('crm_voucher_entries').where({ voucher_id: voucher._id }).remove()
					if (st !== 'deleting') {
						const lockRes = await tx.collection('crm_vouchers')
							.where({ _id: voucher._id, status: voucher.status || 'draft' })
							.update({ status: 'deleting', updated_at: Date.now() })
						if (Number(lockRes?.updated) !== 1) {
							throw Object.assign(new Error('凭证状态已并发变化，请刷新后重试'), { code: 409, cycleCode: 409, error_code: 'SALE_VOUCHER_CONFLICT' })
						}
					}
				}
			},
			afterCycleInTx: async (tx, saleId) => {
				const taskId = `del_${saleId}`
				const now = Date.now()
				const taskCol = tx.collection('crm_sale_delete_tasks')
				const existingTask = firstDoc(await taskCol.doc(taskId).get())
				const payload = {
					sale_id: saleId,
					status: 'pending',
					sale_snapshot: dbCmd.set ? dbCmd.set(saleDoc) : saleDoc,
					operator_id: user?._id || '',
					last_error: '',
					lease_id: '',
					lease_until: 0,
					next_retry_at: 0,
					attempts: 0,
					updated_at: now
				}
				if (existingTask) await taskCol.doc(taskId).update(payload)
				else await taskCol.add({ _id: taskId, sale_id: saleId, status: 'pending', sale_snapshot: saleDoc, operator_id: user?._id || '', last_error: '', lease_id: '', lease_until: 0, next_retry_at: 0, attempts: 0, created_at: now, updated_at: now })
			}
		}
	)

	return runSaleDeleteDerivedCleanup({ saleDoc, recordId, user, token, requestId, resumed: false })
}

async function backfillTruckGrossDiffV1(user, data, requestId) {
	if (normalizeRole(user && user.role) !== 'superadmin') {
		return { code: 403, msg: '仅超级管理员可执行整车毛重差值回填' }
	}
	const execute = toBoolean(data && data.execute, false)
	const clearLegacy = toBoolean(data && data.clear_legacy, false)
	const batchSize = Math.min(Math.max(toNumber(data && data.batch_size, 200), 20), 500)
	let page = 1
	let guard = 0
	let scanned = 0
	let changed = 0
	let clearedLegacy = 0
	while (guard < 2000) {
		const res = await sales
			.where({ biz_mode: 'truck' })
			.field({
				_id: true,
				truck_out_gross: true,
				truck_back_gross: true,
				truck_gross_diff: true,
				truck_sale_net: true
			})
			.skip((page - 1) * batchSize)
			.limit(batchSize)
			.get()
		const docs = Array.isArray(res.data) ? res.data : []
		if (!docs.length) break
		for (const doc of docs) {
			scanned += 1
			const nextGrossDiff = resolveTruckReferenceNetValue(doc.truck_gross_diff, doc.truck_out_gross, doc.truck_back_gross)
			const currentGrossDiff = toNumber(doc.truck_gross_diff, null)
			const needsGrossDiff = currentGrossDiff == null || Math.abs(currentGrossDiff - nextGrossDiff) > 0.001
			const needsLegacyClear = clearLegacy && doc.truck_sale_net != null
			if (!needsGrossDiff && !needsLegacyClear) continue
			if (execute) {
				await sales.doc(doc._id).update({
					truck_gross_diff: nextGrossDiff > 0 ? nextGrossDiff : null,
					truck_sale_net: clearLegacy ? null : doc.truck_sale_net,
					updated_at: Date.now()
				})
			}
			if (needsGrossDiff) changed += 1
			if (needsLegacyClear) clearedLegacy += 1
		}
		if (docs.length < batchSize) break
		page += 1
		guard += 1
	}
	await recordLog(
		user,
		execute ? 'sale_backfill_truck_gross_diff_v1_execute' : 'sale_backfill_truck_gross_diff_v1_preview',
		{
			scanned,
			changed,
			cleared_legacy: clearedLegacy,
			execute,
			clear_legacy: clearLegacy
		},
		requestId
	)
	return {
		code: 0,
		msg: execute ? '整车毛重差值回填完成' : '整车毛重差值预览完成',
		data: {
			execute,
			clear_legacy: clearLegacy,
			scanned,
			changed,
			cleared_legacy: clearedLegacy
		}
	}
}

async function cleanupPaymentMethodV1(user, data, requestId) {
	const execute = Boolean(data && data.execute)
	const sampleLimitRaw = toNumber(data && data.sampleLimit, 10)
	const sampleLimit = Math.min(Math.max(sampleLimitRaw || 10, 1), 50)
	const targetWhere = { payment_method: dbCmd.neq('') }

	const beforeRes = await sales.where(targetWhere).count()
	const beforeTotal = Number(beforeRes.total || 0)

	const sampleRes = await sales
		.where(targetWhere)
		.field({ _id: true, date: true, customer_name: true, payment_status: true, payment_method: true })
		.orderBy('date', 'desc')
		.limit(sampleLimit)
		.get()
	const sample = Array.isArray(sampleRes.data) ? sampleRes.data : []

	if (!execute) {
		await recordLog(user, 'sale_cleanup_payment_method_v1_preview', { before_total: beforeTotal }, requestId)
		return {
			code: 0,
			msg: '预览完成',
			data: {
				execute: false,
				before_total: beforeTotal,
				sample
			}
		}
	}

	let updated = 0
	let rounds = 0
	while (rounds < 2000) {
		const batchRes = await sales.where(targetWhere).field({ _id: true }).limit(200).get()
		const docs = Array.isArray(batchRes.data) ? batchRes.data : []
		if (!docs.length) break
		for (const doc of docs) {
			await sales.doc(doc._id).update({
				payment_method: '',
				updated_at: Date.now()
			})
			updated += 1
		}
		rounds += 1
	}

	const afterRes = await sales.where(targetWhere).count()
	const afterTotal = Number(afterRes.total || 0)
	await recordLog(
		user,
		'sale_cleanup_payment_method_v1_execute',
		{ before_total: beforeTotal, updated, after_total: afterTotal },
		requestId
	)
	return {
		code: 0,
		msg: '清洗完成',
		data: {
			execute: true,
			before_total: beforeTotal,
			updated,
			after_total: afterTotal
		}
	}
}

const pdaSaleRecords = require('./pdaSaleRecords').createService({ db, appendInfo: (user, doc) => saleAppend.eligible(user, doc) && hasPagePermission(user, '/pages/pda/sale-create', 'create') ? { version: saleAppend.version(doc) } : null, mentionsHidden: saleMentionsHiddenCustomer, project: applyRemarkMetaToDoc, amounts: doc => computeSaleAmountsForDoc(doc, { allowUnresolved: true }), isAdmin: user => isSuperAdmin(user), hiddenIds: () => fetchHiddenCustomerIds(customers) })

// Each derived replacement is atomic and keeps deterministic IDs on a retry.
// Only operations committed by saveWebV1 enter this queue; no historical sweep.
async function webDerivedTransaction(op, task) {
	const deadline = createTxDeadlineMs()
	const tx = await db.startTransaction()
	try {
		const result = await tx.collection('crm_sale_records').where({ _id: op.sale_id }).limit(1).get()
		const source = Array.isArray(result.data) ? result.data[0] : result.data
		if (!source || source.web_save_operation_key !== op._id) throw new Error('源单版本已变化')
		await task(tx, source)
		assertTxWithinBudget(deadline, '销售派生')
		await tx.commit()
	} catch (error) { await tx.rollback().catch(() => {}); throw error }
}

function webFollowupSteps(op) {
	const before = op.before || {}, after = op.after
	const business = op.save_action !== 'updateSettlementV1'
	const append = op.save_action === 'appendMobileV1'
	const capability = append ? { append_key: op._id, lease: op.lease_id } : null
	const touched = [...new Set([...collectSaleBottleNosFromDoc(before), ...collectSaleBottleNosFromDoc(after)])]
	const backs = [...new Set([...collectSaleBackBottleNosFromDoc(before), ...collectSaleBackBottleNosFromDoc(after)])].sort()
	const trucks = [...new Set([...collectSaleTruckNosFromDoc(before), ...collectSaleTruckNosFromDoc(after)])]
	const financialChanged = !op.before || financialIdentity(before) !== financialIdentity(after)
	const list = []
	const add = (name, label, run) => list.push({ name, run: async args => {
		try { await run(args) } catch (error) {
			// Deferrals (bounded progress / no time left / sub-job busy) are not failures; keep their signal.
			if (error && (error.deferral === 'progress' || error.deferral === 'yield' || error.deferral === 'busy')) {
				throw Object.assign(new Error(String(error.message || `${label}后台继续`).slice(0, 200)), { deferral: error.deferral })
			}
			await recordLog(args.user, 'sale_web_followup_failed', { operation_id: op.operation_id, sale_id: op.sale_id, step: name, error: String(error.message || error).slice(0, 1000), blocked: Boolean(error && error.blocked) }, op.request_id)
			throw Object.assign(new Error(error && error.blocked ? String(error.message).slice(0, 200) : `${label}暂未完成`), { blocked: Boolean(error && error.blocked) })
		}
	} })
	if (business) {
		add('movements', '钢瓶流转同步', async ({ source, user }) => {
			let rows = []
			const outs = (source.out_items || []).slice(append ? (before.out_items || []).length : 0)
			const returns = (source.back_items || []).slice(append ? (before.back_items || []).length : 0)
			if (source.biz_mode === 'bottle') await appendMovementRecords(user, source, outs, returns, { add: async docs => { rows = docs } }, op.created_at)
			if (source.biz_mode === 'agent_sale') rows = await buildAgentSaleMovementDocs(user, source, source.agent_sale_items || [], null, op.created_at)
			await webDerivedTransaction(op, async tx => {
				const collection = tx.collection('crm_bottle_movements')
				if (append) {
					for (const row of rows) {
						const id = webSave.hash(['sale-append-movement', op._id, row.type, row.bottle_no]).slice(0, 24)
						const found = await collection.doc(id).get()
						if (!(Array.isArray(found.data) ? found.data[0] : found.data)) await collection.add({ ...row, _id: id })
					}
					return
				}
				await collection.where({ source_type: 'sale', source_id: source._id }).remove()
				if (rows.length) await collection.add(rows.map((row, index) => ({ ...row, _id: webSave.hash(['sale-movement', source._id, index]).slice(0, 24) })))
			})
		})
		add('bottle_ownership_v2', '钢瓶归属同步', () => syncSaleBottleOwnership(before, after))
		add('inventory', '库存流水同步', ({ user }) => webDerivedTransaction(op, async (tx, source) => {
			const collection = tx.collection('crm_gas_inventory_movements')
			const payload = buildSaleGasMovementPayload({ sourceId: source._id, saleDoc: source, bizMode: source.biz_mode,
				amounts: computeSaleAmountsForDoc(source).amounts, now: op.created_at, user })
			await collection.where({ source_type: 'sale', source_id: source._id }).remove()
			if (payload) await collection.add({ ...payload, _id: webSave.hash(['sale-inventory', source._id]).slice(0, 24) })
		}))
	}
	if (after.offset_sync_revision && after.offset_sync_revision !== before.offset_sync_revision) {
		add('offset_sync', '本单冲抵来源同步', async ({ source, token }) => {
			const result = await syncOffsetCreditForSale(source, token, op.request_id)
			if (result.status !== 'completed') throw new Error(result.warning || '冲抵同步待确认')
		})
	}
	if (after.offset_use_revision && after.offset_use_revision !== before.offset_use_revision) {
		add('offset_use', '本单使用冲抵', async ({ source, user, token }) => {
			const result = await applyOffsetUseForSale(source, user, token, op.request_id)
			if (result.status !== 'completed') throw new Error(result.warning || '使用冲抵待确认')
		})
	}
	if (financialChanged && after.settlement_mode !== 'customer_flow') {
		add('balance', '客户汇总刷新', async ({ source, token }) => {
			// This mode never allocates new money; explicit offset use has its own original operation above.
			const result = await callCustomerSettlement('autoApplyPrepayToSaleV1', { sale_id: source._id, exclude_offset_credit: true }, token, op.request_id, capability)
			if (result.code !== 0) throw new Error(result.msg)
		})
	}
	add('voucher', '凭证同步', ({ user }) => webDerivedTransaction(op, (tx, source) => syncSaleVoucher(user, source, tx)))
	if (business) {
		if (backs.length) add('start_loss', '灌装上秤差处理', async ({ user, token, deadline, now }) => {
			// R5-06: Prefer operation-frozen cutover snapshot so appendMobileV1 execution & mobileSaleEffects authorization share the exact same target set!
			const bottleNos = Array.isArray(op.legacy_start_loss_bottle_nos)
				? op.legacy_start_loss_bottle_nos
				: append ? backs : (await filterLegacySaleBottlesForEdit(op.before, after, collectSaleBackBottleNosFromDoc)).legacyBottleNos
			if (!bottleNos.length) return
			const dateFrom = normalizeString(op.legacy_start_loss_date_from) || webStartLossDateFrom([op.before, after], collectSaleBackBottleNosFromDoc)
			const data = await runStartLossStep({
				jobKey: webStartLossJobKey(op._id, bottleNos, dateFrom), bottleNos, dateFrom,
				resumeToken: op.resume_count || 0, deadline, now,
				recordCall: timing => recordLog(user, 'sale_web_start_loss_call_v1', {
					operation_id: op.operation_id, sale_id: op.sale_id, ...timing
				}, op.request_id),
				call: async payload => (await uniCloud.callFunction({ name: 'crm-filling',
					data: { action: 'syncStartLossJobV1', token, ...(append ? { mobile_sale_capability: capability } : {}), request_id: op.request_id, data: payload } }))?.result
			})
			if (data.review_total) {
				await recordLog(user, 'sale_web_start_loss_review', { operation_id: op.operation_id, sale_id: op.sale_id,
					job_key: data.job_key, review_total: data.review_total, review_items: data.review_items }, op.request_id)
			}
		})
		if (touched.length || trucks.length) add('anomaly', '异常刷新排队', async ({ user, token }) => {
			const legacyBottleNos = Array.isArray(op.legacy_anomaly_bottle_nos)
				? op.legacy_anomaly_bottle_nos
				: append ? touched : (await filterLegacySaleBottlesForEdit(op.before, after, collectSaleBottleNosFromDoc)).legacyBottleNos
			if (!legacyBottleNos.length && !trucks.length) return
			const result = await triggerAnomalyTouchV2(user, token, { bottleNos: legacyBottleNos, truckNos: trucks }, `web-sale-${op._id}`, capability)
			// Accepted queued scans are not save failures; the anomaly worker owns completion.
			if (!result.ok) throw new Error(result.warning)
		})
		if (touched.length) add('regulator', '监管事件排队', async ({ user, token }) => {
			const warning = await enqueueRegBridge('enqueueEventV1', { source_type: 'sale', source_id: op.sale_id, event_type: '',
				bottle_nos: touched, event_at: op.created_at, enqueue_snapshot: true }, token, op.request_id, user, 'sale_web_reg_enqueue_failed', true)
			if (warning) throw new Error(warning)
		})
	}
	return list
}

async function computeWebOpCutoverSnapshot(tx, saveAction, before, after) {
	if (!['createV2', 'updateV2', 'appendMobileV1'].includes(saveAction)) return null
	if (before?.biz_mode !== 'bottle' && after?.biz_mode !== 'bottle') return null
	const cycleStore = require('./bottleCycleStoreLocal')
	const policy = await cycleStore.readPolicy(tx)
	if (!policy.enabled || !policy.bypass_legacy_anomaly_after_cutoff || !policy.cutoff_day) return null
	const anomCutover = await filterLegacySaleBottlesForEdit(before, after, collectSaleBottleNosFromDoc, { dbOrTx: tx, policy })
	const slCutover = await filterLegacySaleBottlesForEdit(before, after, collectSaleBackBottleNosFromDoc, { dbOrTx: tx, policy })
	return {
		legacy_anomaly_bottle_nos: anomCutover.legacyBottleNos,
		legacy_start_loss_bottle_nos: slCutover.legacyBottleNos,
		legacy_cutover_policy_rev: Number(policy.revision || 0),
		legacy_start_loss_date_from: webStartLossDateFrom([before, after], collectSaleBackBottleNosFromDoc)
	}
}

const appendMobileV1 = saleAppend.createHandler({ db, writeSaleSource, mobile: mobileSaleService, resolveCustomerRefs: resolveSaleCustomerRefs,
	flowWarnings: collectSaleBottleFlowWarnings, canCreate: user => hasPagePermission(user, '/pages/pda/sale-create', 'create') })
const webSaleService = webSave.createService({ db, handlers: { createV2, updateV2, updateSettlementV1, appendMobileV1 }, steps: webFollowupSteps,
	computeCutoverSnapshot: computeWebOpCutoverSnapshot,
	authorize: (user, action, requestId) => ensureActionAcl(user, action, PAGE_ACTION_RULES, SUPERADMIN_ONLY_ACTIONS, { recordLog, requestId, cloudFunction: 'crm-sale' }),
	actor: async id => { const result = await users.where({ _id: id }).limit(1).get(); return result.data?.[0] }
})
const saleBackBottleRepair = createSaleBackBottleRepair({
	db,
	command: dbCmd,
	acl: {
		isSuperAdmin: (u) => isSuperAdmin(u),
		isSafetyInspector: (u) => (typeof isSafetyInspector === 'function' ? isSafetyInspector(u) : false),
		hasPagePermission: (u, pagePath, act) => hasPagePermission(u, pagePath, act)
	},
	webSaleGuard: (saleDoc) => webSaleService.guard(saleDoc),
	mobileSaleGuard: (saleDoc) => mobileSaleService.guardMutation(saleDoc),
	isHiddenSale: async (saleDoc) => saleMentionsHiddenCustomer(saleDoc, await fetchHiddenCustomerIds(customers)),
	syncStartLoss: (u, tk, bottleNos, reqId) => syncFillingStartLossAdjustments(u, tk, bottleNos, reqId, 'sale_repair_start_loss_sync_failed')
})

const main = async (event, context) => {
	if (context?.SOURCE === 'timing') {
		const result = await webSaleService.drain()
		let resumedDeletes = 0
		let manualRequiredDeletes = 0
		try {
			// R5-07: Non-starving paginated delete-task consumer with invalid-operator quarantine & backoff!
			const deleteStartedAt = Date.now()
			const taskCol = db.collection('crm_sale_delete_tasks')
			let cursorId = ''
			for (let page = 0; page < 20; page += 1) {
				if (Date.now() - deleteStartedAt > 25000) break
				const due = field => dbCmd.or([{ [field]: dbCmd.lte(deleteStartedAt) }, { [field]: dbCmd.exists(false) }])
				const where = dbCmd.and([{ status: 'pending' }, due('next_retry_at'), due('lease_until'),
					...(cursorId ? [{ _id: dbCmd.gt(cursorId) }] : [])])
				const pendingRes = await taskCol.where(where).orderBy('_id', 'asc').limit(20).get()
				if (!Array.isArray(pendingRes?.data)) throw new Error('销售删单待处理列表读取不完整')
				const rows = pendingRes.data
				if (!rows.length) break
				const now = Date.now()
				for (const task of rows) {
					if (Date.now() - deleteStartedAt > 25000) break
					cursorId = String(task._id || cursorId)
					if (Number(task.next_retry_at || 0) > now) continue
					if (task.lease_id && Number(task.lease_until || 0) > now) continue
					const actor = task.operator_id ? firstDoc(await users.where({ _id: task.operator_id }).limit(1).get()) : null
					const missing = !task.sale_id || task.sale_snapshot?._id !== task.sale_id || task._id !== `del_${task.sale_id}`
					if (missing || !actor?.token || actor.is_active === false) {
						const reason = missing ? '删单快照缺失或不匹配' : '原删单操作账号已失效或停用'
						const result = await taskCol.where(deleteTaskVersion(task)).update({
							status: 'manual_required', manual_reason: reason, last_error: reason,
							lease_id: '', lease_until: 0, updated_at: Date.now()
						})
						if (result.updated === 1) manualRequiredDeletes += 1
						continue
					}
					try {
						const cleanup = await runSaleDeleteDerivedCleanup({
							saleDoc: task.sale_snapshot,
							recordId: task.sale_id,
							user: actor,
							token: actor.token,
							requestId: `timing-del-${task.sale_id}`,
							resumed: true
						})
						if (!cleanup.data?.busy && cleanup.code === 0) resumedDeletes += 1
					} catch (error) {
						console.error('[crm-sale] delete_resume', task._id, error.message)
					}
				}
				if (rows.length < 20) break
			}
		} catch (error) {
			console.error('[crm-sale] delete_scan', error.message)
		}
		console.log('[crm-sale] web_sale_resume', JSON.stringify({ ...result.data, resumedDeletes, manualRequiredDeletes }))
		return result
	}
	const { action, data = {}, token } = event
	const requestId =
		normalizeString(event.request_id || event.requestId || context?.requestId || context?.request_id || '') ||
		generateRequestId()

	const user = await getUserByToken(token)
	if (!user || user.is_active === false) return { code: 401, msg: '未登录或登录已过期' }
	// An active owner who lost sale visibility can still confirm their own sent
	// operation. The restricted reply contains neither a sale ID nor sale details.
	if (action === 'getMobileCreateResultV1' && !hasPagePermission(user, '/pages/pda/sale-create', 'view')) {
		return mobileSaleService.getResult(user, data, true)
	}
	const acl = await ensureActionAcl(user, action, PAGE_ACTION_RULES, SUPERADMIN_ONLY_ACTIONS, {
		recordLog,
		requestId,
		cloudFunction: 'crm-sale'
	})
	if (!acl.ok) return { code: acl.code || 403, msg: acl.msg || '无权限执行该操作' }
	await directory.initialize(rawDb, user, event, 'crm-sale')

	if (action === 'advanceSaleBottleIndexV1') return { code: 0, data: await advanceSaleBottleIndex(db, data.batchSize, data.reverify === true) }
	if (action === 'previewFleetBackfillV1') return previewFleetBackfillV1(user, data)
	if (action === 'recordDeferredBackWeightsV1' || action === 'reconcileDeferredBackWeighV1') {
		return deferredBack.run({ db, user, token, requestId, data, isAdmin: isSuperAdmin, hasPagePermission,
			hidden: async doc => saleMentionsHiddenCustomer(doc, await fetchHiddenCustomerIds(customers)),
			call: args => uniCloud.callFunction(args), recover: action === 'reconcileDeferredBackWeighV1' })
	}
	if (action === 'appendMobileV1') {
		const { operation_id, sale_id, base_version, outRows, backRows } = data
		if (!/^append-[a-zA-Z0-9_-]{8,90}$/.test(operation_id || '') || typeof sale_id !== 'string' || !sale_id || sale_id.length > 160 || !/^[a-f0-9]{64}$/.test(base_version || '')) {
			return { code: 400, msg: '补录凭据无效，请重新核对原单', data: { source_saved: false } }
		}
		return webSaleService.submit(user, { operation_id, save_action: action, payload: { operation_id, sale_id, base_version, outRows, backRows } }, requestId, token)
	}
	if (action === 'getMobileAppendResultV1') return webSaleService.getResult(user, data, 'appendMobileV1')
	if (action === 'saveWebV1' && data.save_action === 'appendMobileV1') return { code: 400, msg: '请从 PDA 补录入口提交' }
	if (action === 'saveWebV1') return webSaleService.submit(user, data, requestId, token)
	if (action === 'getWebSaveResultV1') return webSaleService.getResult(user, data)
	if (action === 'resumeWebSaleOperationV1') {
		const result = await webSaleService.resume(user, data)
		await recordLog(user, 'sale_web_operation_resume', { operation_key: data.operation_key, code: result.code, msg: result.msg || '' }, requestId)
		return result
	}
	if (action === 'listPdaV1') return pdaSaleRecords.list(user, data)
	if (action === 'getPdaV1') return getPdaSaleWithStock(user, data)
	if (action === 'closeMissingMobileV1') return mobileSaleService.closeMissing(user, data)
	if (action === 'watchMobileSaleContextV1') return mobileSaleContext.watch(user, data)
	if (action === 'setMobileSaleVehicleTicketV1') return mobileSaleContext.vehicleTicket(user, data)
	if (action === 'createMobileV1') {
		const current = await mobileSaleContext.resolveDue(user)
		if (!current || current.is_active === false || current.token !== token || !hasPagePermission(current, '/pages/pda/sale-create', 'create')) return { code: 403, msg: '销售权限已变化' }
		return mobileSaleService.create(current, data, requestId, token)
	}
	if (action === 'getMobileCreateResultV1') return mobileSaleService.getResult(user, data)
	const runDirectSaleWrite = async fn => {
		try {
			return await fn()
		} catch (error) {
			if (error?.cycleCode || error?.cargoCode) {
				return { code: error.cycleCode || error.cargoCode, error_code: error.error_code || 'SALE_CYCLE_REJECTED', msg: error.message }
			}
			throw error
		}
	}
	if (action === 'createV2') return runDirectSaleWrite(() => createV2(user, data, requestId, token))
	if (action === 'updateV2') return runDirectSaleWrite(() => updateV2(user, data, requestId, token))
	if (action === 'retryOffsetSyncV1') return retryOffsetSyncV1(user, data, requestId, token)
	if (action === 'retryOffsetUseV1') return retryOffsetUseV1(user, data, requestId, token)
	if (action === 'updateSettlementV1') return runDirectSaleWrite(() => updateSettlementV1(user, data, requestId, token))
	if (action === 'removeV2') return runDirectSaleWrite(() => removeV2(user, data, requestId, token))
	if (action === 'listV2') {
		const result = await listV2(user, data)
		return { ...result, sale_list_status_version: 'refund-status/1' }
	}
	if (action === 'getV2') return getV2(user, data)
	if (action === 'previewBackBottleRepairV1') return saleBackBottleRepair.previewBackBottleRepairV1(user, data)
	if (action === 'applyBackBottleRepairV1') return saleBackBottleRepair.applyBackBottleRepairV1(user, data, requestId, token)
	if (action === 'previewSaleRepairV2') return saleBackBottleRepair.previewSaleRepairV2(user, data)
	if (action === 'applySaleRepairV2') return saleBackBottleRepair.applySaleRepairV2(user, data, requestId, token)
	if (action === 'classifyLegacyM3SettlementV1') return classifyLegacyM3SettlementV1(user, data, requestId, token)
	if (action === 'searchAgentFillSuggestionsV1') return searchAgentFillSuggestionsV1(user, data)
	if (action === 'quickReceiveV1') return quickReceiveV1(user, data, requestId, token)
	if (action === 'getCustomerDepositV1') return getCustomerDepositV1(user, data)
	if (action === 'backfillAgentSaleBottleMovementsV1') return backfillAgentSaleBottleMovementsV1(user, data, requestId, token)
	if (action === 'backfillTruckGrossDiffV1') return backfillTruckGrossDiffV1(user, data, requestId)
	if (action === 'cleanupPaymentMethodV1') return cleanupPaymentMethodV1(user, data, requestId)

	return { code: 400, msg: '未知 action' }
}

exports.main = withFinancialEvidence(main, saleAccounting.RULE_VERSION)

// Explicit diagnostic requests only; ordinary requests keep the original response.

exports.main = directory.withDirectoryRequest(exports.main)
