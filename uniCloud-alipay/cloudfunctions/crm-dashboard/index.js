'use strict'

const saleAccounting = require('./saleAccountingLocal')
const { readComplete, withFinancialEvidence } = require('./financialReadLocal')
const { isCashReceipt } = require('./receiptSourceLocal')
const sumMoney = values => saleAccounting.sumMoneyByScale(values, 3)

let ensureActionAcl = null
let hasPagePermission = null
try {
	const commonAcl = require('../common/pageAcl')
	if (typeof commonAcl?.ensureActionAcl !== 'function' || typeof commonAcl?.hasPagePermission !== 'function') {
		throw new Error('common pageAcl 缺少 ensureActionAcl 或 hasPagePermission')
	}
	;({ ensureActionAcl, hasPagePermission } = commonAcl)
} catch (err) {
	console.warn('[crm-dashboard] fallback to local pageAcl helpers', err && err.message)
	const localAcl = require('./pageAclLocal')
	if (typeof localAcl?.ensureActionAcl !== 'function' || typeof localAcl?.hasPagePermission !== 'function') {
		throw new Error('[crm-dashboard] 鉴权依赖缺失：缺少 ensureActionAcl 或 hasPagePermission')
	}
	;({ ensureActionAcl, hasPagePermission } = localAcl)
}
const directory = require('./customerDirectoryScopeLocal')
const rawDb = uniCloud.database()
const db = directory.customerScopedDb(rawDb)
const dbCmd = db.command
const tankTelemetryCore = require('./tankTelemetry')
const {
	fetchHiddenCustomerIds,
	buildNotHiddenCustomerFieldsWhere,
	mergeWhere: mergeVisibilityWhere
} = require('./customerVisibilityLocal')

const users = db.collection('crm_users')
const logs = db.collection('crm_operation_logs')
const sales = db.collection('crm_sale_records')
const fillings = db.collection('crm_fillings')
const flowSettlements = db.collection('crm_customer_flow_settlements')
const receipts = db.collection('crm_customer_receipts')
const bottles = db.collection('crm_bottles')
const customers = db.collection('crm_customers')
const anomalies = db.collection('crm_bottle_anomalies')
const tankTelemetry = db.collection('crm_tank_telemetry')
const PAGE_ACTION_RULES = {
	summaryV1: [{ pagePath: '/pages/index/index', action: 'view' }]
}
const SUPERADMIN_ONLY_ACTIONS = ['ingestTankTelemetry', 'getTankTelemetryDebugV1']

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
		console.error('[crm-dashboard] recordLog failed', action, err)
	}
}

function normalizeString(value) {
	if (value == null) return ''
	return String(value).trim()
}

function toNumber(value, fallback = 0) {
	if (value === '' || value == null) return fallback
	const num = Number(value)
	return Number.isFinite(num) ? num : fallback
}

function fix2(value) {
	const num = Number(value || 0)
	return Math.round(num * 100) / 100
}

function clampNumber(value, min, max) {
	const num = Number(value)
	if (!Number.isFinite(num)) return null
	return Math.min(Math.max(num, min), max)
}

function normalizeSettlementMode(value, fallback = 'sale') {
	const text = normalizeString(value)
	if (text === 'customer_flow' || text === 'sale') return text
	return fallback
}

function normalizeBizModeValue(value) {
	const text = normalizeString(value)
	if (text === 'truck' || text === 'agent_sale' || text === 'bottle') return text
	return 'bottle'
}

function normalizeBottleNo(value) {
	return normalizeString(value).toUpperCase().replace(/[\s\r\n\t\u3000]+/g, '')
}

function normalizeFillingRecordType(value) {
	const text = normalizeString(value).toLowerCase()
	if (!text) return 'normal_fill'
	if (text === 'normal_fill' || text === 'truck_out_agent_sale' || text === 'truck_out_no_sale') return text
	return 'normal_fill'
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

function getRecentDates(days) {
	const total = Math.min(Math.max(Number(days || 7), 3), 31)
	const now = getCNDate()
	const dates = []
	for (let i = total - 1; i >= 0; i -= 1) {
		const d = new Date(now)
		d.setUTCDate(d.getUTCDate() - i)
		dates.push(formatDateCN(d))
	}
	return dates
}

function addDaysDateCN(dateText, days) {
	const text = normalizeString(dateText)
	if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return ''
	const [year, month, day] = text.split('-').map((item) => Number(item))
	const date = new Date(Date.UTC(year, month - 1, day))
	date.setUTCDate(date.getUTCDate() + Number(days || 0))
	return formatDateCN(date)
}

function normalizeTimestamp(value, fallback = Date.now()) {
	if (value == null || value === '') return fallback
	const num = Number(value)
	if (Number.isFinite(num) && num > 0) return num < 1000000000000 ? num * 1000 : num
	const parsed = Date.parse(String(value))
	return Number.isFinite(parsed) ? parsed : fallback
}

function normalizeTankId(value) {
	return normalizeString(value) || 'main'
}

function normalizeTankStatus(value, fallback = 'online') {
	const text = normalizeString(value).toLowerCase()
	if (text === 'online' || text === 'stale' || text === 'error' || text === 'empty') return text
	return fallback
}

function nullableNumber(value) {
	if (value === '' || value == null) return null
	const num = Number(value)
	return Number.isFinite(num) ? num : null
}

function buildTankSummary(row, now = Date.now()) {
	if (!row) {
		return {
			level_m: null,
			level_percent: null,
			pressure_mpa: null,
			status: 'empty',
			sampled_at: null,
			updated_at: null,
			message: '等待现场网关上报'
		}
	}
	const sampledAt = nullableNumber(row.sampled_at)
	const updatedAt = nullableNumber(row.updated_at)
	const ageBase = sampledAt || updatedAt || 0
	const baseStatus = normalizeTankStatus(row.status)
	const isStale = baseStatus !== 'error' && ageBase > 0 && now - ageBase > 60 * 1000
	const status = isStale ? 'stale' : baseStatus
	const fallbackMessage =
		status === 'stale'
			? '超过60秒未收到新数据'
			: status === 'error'
				? '采集异常'
				: status === 'empty'
					? '等待现场网关上报'
					: ''
	return {
		level_m: nullableNumber(row.level_m),
		level_percent: nullableNumber(row.level_percent),
		pressure_mpa: nullableNumber(row.pressure_mpa),
		status,
		sampled_at: sampledAt,
		updated_at: updatedAt,
		message: normalizeString(row.message) || fallbackMessage
	}
}

async function getTankTelemetrySummary(tankId = 'main') {
	return tankTelemetryCore.getTankTelemetrySummary(tankTelemetry, tankId)
}

function normalizeRawTelemetry(raw) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
	return raw
}

function getMonthRange(date) {
	const y = date.getUTCFullYear()
	const m = date.getUTCMonth() + 1
	const start = `${y}-${pad2(m)}-01`
	const endDate = new Date(Date.UTC(y, m, 0))
	const end = formatDateCN(endDate)
	return { start, end }
}

function getPrevMonthRange(date) {
	const y = date.getUTCFullYear()
	const m = date.getUTCMonth()
	const startDate = new Date(Date.UTC(y, m - 1, 1))
	const start = formatDateCN(startDate)
	const endDate = new Date(Date.UTC(y, m, 0))
	const end = formatDateCN(endDate)
	return { start, end }
}

async function fetchAll(collection, where, field) {
	return readComplete(collection, where, { command: dbCmd, field, source: 'dashboard' })
}

function inspectionCount(response) {
	const total = response?.total
	if (!Number.isSafeInteger(total) || total < 0) throw new Error('检验到期数量暂时无法核实')
	return total
}

async function countInspectionDueByField(field, today, dueEnd, hiddenWhere = null) {
	const validDateRx = db.RegExp({ regexp: '^\\d{4}-\\d{2}-\\d{2}$', options: '' })
	const overdueWhere = dbCmd.and([{ is_active: true }, { [field]: validDateRx }, { [field]: dbCmd.lt(today) }])
	const dueWhere = dbCmd.and([{ is_active: true }, { [field]: validDateRx }, { [field]: dbCmd.gte(today) }, { [field]: dbCmd.lte(dueEnd) }])
	const assets = buildBottleAssetStatusWhere(null, hiddenWhere)
	const overdueRes = await bottles.where(dbCmd.and([overdueWhere, assets])).count()
	const dueRes = await bottles.where(dbCmd.and([dueWhere, assets])).count()
	const overdue = inspectionCount(overdueRes)
	const due60 = inspectionCount(dueRes)
	return {
		overdue,
		due_60d: due60,
		total: overdue + due60
	}
}

function resolveTruckReferenceNetValue(rawTruckGrossDiff, rawTruckOutGross, rawTruckBackGross) {
	const outGross = rawTruckOutGross === '' || rawTruckOutGross == null ? null : toNumber(rawTruckOutGross, null)
	const backGross = rawTruckBackGross === '' || rawTruckBackGross == null ? null : toNumber(rawTruckBackGross, null)
	if (outGross != null && backGross != null) return Math.max(outGross - backGross, 0)
	const grossDiff = rawTruckGrossDiff === '' || rawTruckGrossDiff == null ? null : toNumber(rawTruckGrossDiff, null)
	if (grossDiff != null && Number.isFinite(grossDiff) && grossDiff > 0) return grossDiff
	return 0
}

function resolveTruckSettlementNetValue(rawTruckSaleNet, rawTruckSettleTare, rawTruckSettleGross) {
	const settleTare = rawTruckSettleTare === '' || rawTruckSettleTare == null ? null : toNumber(rawTruckSettleTare, null)
	const settleGross = rawTruckSettleGross === '' || rawTruckSettleGross == null ? null : toNumber(rawTruckSettleGross, null)
	if (settleTare != null && settleGross != null) return Math.max(settleGross - settleTare, 0)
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

function computeSaleAmount(doc) {
	return saleAccounting.computeSaleAmountsForDoc(doc).amounts.should_receive
}

function computeBottleShipmentWeight(doc) {
	const outItems = Array.isArray(doc && doc.out_items) ? doc.out_items : []
	const backItems = Array.isArray(doc && doc.back_items) ? doc.back_items : []
	const outNet = outItems.reduce((sum, item) => sum + toNumber(item && item.net, 0), 0)
	const backNet = backItems.reduce((sum, item) => sum + toNumber(item && item.net, 0), 0)
	return fix2(outNet - backNet)
}

function computeAgentShipmentWeight(doc) {
	const rows = Array.isArray(doc && doc.agent_sale_items) ? doc.agent_sale_items : []
	return fix2(rows.reduce((sum, row) => sum + toNumber(row && row.fill_weight, 0), 0))
}

function computeTruckShipmentWeight(doc) {
	const priceUnit = normalizeString(doc && doc.price_unit) || 'kg'
	return fix2(
		resolveTruckBillableNetValue({
			priceUnit,
			rawTruckGrossDiff: doc && doc.truck_gross_diff,
			rawTruckSaleNet: doc && doc.truck_sale_net,
			rawTruckOutGross: doc && doc.truck_out_gross,
			rawTruckBackGross: doc && doc.truck_back_gross,
			rawTruckSettleTare: doc && doc.truck_settle_tare,
			rawTruckSettleGross: doc && doc.truck_settle_gross
		})
	)
}

function detectShipmentMode(doc) {
	const bizMode = normalizeString(doc && doc.biz_mode)
	if (bizMode === 'truck') return 'truck'
	if (bizMode === 'agent_sale') return 'agent'
	return 'bottle'
}

function computeShipmentWeight(doc) {
	const mode = detectShipmentMode(doc)
	if (mode === 'truck') return computeTruckShipmentWeight(doc)
	if (mode === 'agent') return computeAgentShipmentWeight(doc)
	return computeBottleShipmentWeight(doc)
}

function detectGasFlowMode(doc) {
	const recordType = normalizeFillingRecordType(doc && doc.record_type)
	if (recordType === 'truck_out_no_sale') return 'vehicle'
	if (normalizeBottleNo(doc && doc.bottle_no) === '000') return 'local'
	return 'bottle'
}

function buildCustomerKey(doc) {
	const customerId = normalizeString(doc && doc.customer_id)
	if (customerId) return `id:${customerId}`
	const customerName = normalizeString(doc && doc.customer_name)
	if (customerName) return `name:${customerName}`
	return ''
}

function computeSaleBottleCount(doc) {
	const bizMode = normalizeString(doc && doc.biz_mode)
	if (bizMode === 'agent_sale') return Array.isArray(doc && doc.agent_sale_items) ? doc.agent_sale_items.length : 0
	if (bizMode === 'bottle') return Array.isArray(doc && doc.out_items) ? doc.out_items.length : 0
	return 0
}

function computeSaleWeight(doc) {
	const bizMode = normalizeString(doc && doc.biz_mode)
	if (bizMode === 'truck') return computeTruckShipmentWeight(doc)
	if (bizMode === 'agent_sale') return computeAgentShipmentWeight(doc)
	return computeBottleShipmentWeight(doc)
}

function classifyAnomalyGroup(type) {
	const normalized = normalizeString(type)
	if (!normalized) return 'other'
	if (normalized === 'missing_truck_fill' || normalized === 'truck_return_diff_excess' || normalized === 'missing_truck_back_gross') {
		return 'truck'
	}
	if (normalized.startsWith('continuous_')) return 'continuous'
	if (normalized.startsWith('missing_')) return 'missing'
	return 'other'
}

async function ingestTankTelemetry(user, data, requestId) {
	void user
	void requestId
	const res = await tankTelemetryCore.upsertTankTelemetry(tankTelemetry, data)
	if (res && res.doc) delete res.doc
	return res
}

async function getTankTelemetryDebugV1(user, data, requestId) {
	const tankId = tankTelemetryCore.normalizeTankId(data.tank_id || data.tankId)
	const res = await tankTelemetry.where({ tank_id: tankId }).orderBy('updated_at', 'desc').limit(1).get()
	const row = (res.data && res.data[0]) || null
	await recordLog(user, 'tank_telemetry_debug_v1', { tank_id: tankId, found: Boolean(row) }, requestId)
	return { code: 0, data: row }
}

function buildBottleAssetStatusWhere(status, hiddenWhere = null) {
	// Vehicle/placeholder numbers and the dedicated PDA test fixtures are not cylinder assets.
	const where = {
		...(status ? { status } : {}),
		is_active: true,
		bottle_no: db.RegExp({ regexp: '^(?!0+$)(?!TRUCK-)(?!PDA-SCALE-)[A-Z0-9]', options: 'i' }),
		equipment_type: dbCmd.neq('测试气瓶')
	}
	return mergeVisibilityWhere(dbCmd, where, hiddenWhere)
}

async function countInspectionDueBottles(today, dueEnd, hiddenWhere = null) {
	const validDateRx = db.RegExp({ regexp: '^\\d{4}-\\d{2}-\\d{2}$', options: '' })
	const dueFields = ['bottle_next_check_date', 'pressure_gauge_next_check_date', 'safety_valve_next_check_date']
	const overdueWhere = dbCmd.and([
		{ is_active: true },
		dbCmd.or(dueFields.map((field) => dbCmd.and([{ [field]: validDateRx }, { [field]: dbCmd.lt(today) }])))
	])
	const totalWhere = dbCmd.and([
		{ is_active: true },
		dbCmd.or(dueFields.map((field) => dbCmd.and([{ [field]: validDateRx }, { [field]: dbCmd.lte(dueEnd) }])))
	])
	const assets = buildBottleAssetStatusWhere(null, hiddenWhere)
	const [overdueRes, totalRes] = await Promise.all([
		bottles.where(dbCmd.and([overdueWhere, assets])).count(),
		bottles.where(dbCmd.and([totalWhere, assets])).count()
	])
	const overdue = inspectionCount(overdueRes)
	const total = inspectionCount(totalRes)
	return {
		overdue,
		due_60d: Math.max(total - overdue, 0),
		total
	}
}

function resolveDashboardPermissions(user) {
	if (typeof hasPagePermission !== 'function') {
		throw new Error('页面权限校验依赖缺失：hasPagePermission 不可用')
	}
	const can = (pagePath, action = 'view') => Boolean(hasPagePermission(user, pagePath, action))
	const anomaly = can('/pages/bottle/anomaly', 'view')
	const inspection = can('/pages/bottle/inspection', 'view')
	const bottleAssets = can('/pages/bottle/list', 'view')
	const tank = can('/pages/gas-in/list', 'view')
	const sales = can('/pages/sale/list', 'view')
	const statement = can('/pages/customer/statement', 'view')
	const business = sales && statement
	const cash = can('/pages/cashier/receipt-intake', 'view')
	const fillings = can('/pages/filling/list', 'view')
	const operations = sales && fillings
	const customerList = can('/pages/customer/list', 'view')
	return {
		anomaly,
		inspection,
		bottle_assets: bottleAssets,
		tank,
		sales,
		statement,
		business,
		cash,
		fillings,
		operations,
		customer_list: customerList,
		tank_loss: tank && fillings
	}
}

async function ensureRequiredPages(user, action, pagePaths, requestId) {
	for (const pagePath of pagePaths) {
		const acl = await ensureActionAcl(user, action, {
			[action]: [{ pagePath, action: 'view' }]
		}, [], { recordLog, requestId, cloudFunction: 'crm-dashboard' })
		if (!acl.ok) return acl
	}
	return { ok: true }
}

function initializeDashboardDirectory(user, data) {
	return directory.initialize(rawDb, user, { action: 'summaryV1', data }, 'crm-dashboard')
}

async function quickStatusV1(user, perms, requestId) {
	if (!perms.anomaly && !perms.inspection && !perms.bottle_assets && !perms.tank) {
		const acl = await ensureActionAcl(user, 'quickStatusV1', {
			quickStatusV1: [
				{ pagePath: '/pages/bottle/anomaly', action: 'view' },
				{ pagePath: '/pages/bottle/inspection', action: 'view' },
				{ pagePath: '/pages/bottle/list', action: 'view' },
				{ pagePath: '/pages/gas-in/list', action: 'view' }
			]
		}, [], { recordLog, requestId, cloudFunction: 'crm-dashboard' })
		if (!acl.ok) return { code: acl.code, msg: acl.msg }
	}
	if (perms.bottle_assets || perms.inspection || perms.anomaly) await initializeDashboardDirectory(user, {})
	const needsVisibility = perms.bottle_assets || perms.inspection
	const hidden = needsVisibility ? await fetchHiddenCustomerIds(customers) : []
	const bottleHiddenWhere = needsVisibility ? buildNotHiddenCustomerFieldsWhere(dbCmd, hidden, ['current_customer_id']) : null
	const today = formatDateCN(getCNDate()), end = addDaysDateCN(today, 60)
	const [anomaly, atCustomer, inStation, tank] = await Promise.all([
		perms.anomaly ? anomalies.where({ status: 'open' }).count() : Promise.resolve(null),
		perms.bottle_assets ? bottles.where(buildBottleAssetStatusWhere('at_customer', bottleHiddenWhere)).count() : Promise.resolve(null),
		perms.bottle_assets ? bottles.where(buildBottleAssetStatusWhere('in_station')).count() : Promise.resolve(null),
		perms.tank ? getTankTelemetrySummary() : Promise.resolve(null)
	])
	let inspectionDue = null
	if (perms.inspection) {
		const [bottle, gauge, valve, distinctBottles] = await Promise.all([
			countInspectionDueByField('bottle_next_check_date', today, end, bottleHiddenWhere),
			countInspectionDueByField('pressure_gauge_next_check_date', today, end, bottleHiddenWhere),
			countInspectionDueByField('safety_valve_next_check_date', today, end, bottleHiddenWhere),
			countInspectionDueBottles(today, end, bottleHiddenWhere)
		])
		const overdue = bottle.overdue + gauge.overdue + valve.overdue
		const due = bottle.due_60d + gauge.due_60d + valve.due_60d
		inspectionDue = {
			bottle,
			gauge,
			valve,
			bottles: distinctBottles,
			today,
			due_end: end,
			total: { overdue, due_60d: due, total: overdue + due }
		}
	}
	return {
		code: 0,
		data: {
			section: 'quick',
			authorized: {
				anomaly: perms.anomaly,
				bottle_assets: perms.bottle_assets,
				inspection_due: perms.inspection,
				tank: perms.tank
			},
			kpi: {
				anomaly_open: anomaly ? anomaly.total : null,
				at_customer: atCustomer ? atCustomer.total : null,
				in_station: inStation ? inStation.total : null
			},
			inspection_due: inspectionDue,
			tank,
			updated_at: Date.now()
		}
	}
}

async function summaryV1(user, data, requestId) {
	const perms = resolveDashboardPermissions(user)
	if (data.section === 'tank') {
		if (!perms.tank) return { code: 403, msg: '无权查看储罐数据' }
		return { code: 0, data: { section: 'tank', tank: await getTankTelemetrySummary() } }
	}
	if (data.section === 'quick') return quickStatusV1(user, perms, requestId)
	if (data.section === 'tank_loss') {
		const acl = await ensureRequiredPages(user, 'tankLoss', ['/pages/gas-in/list', '/pages/filling/list'], requestId)
		if (!acl.ok) return { code: acl.code, msg: acl.msg }
		return require('./tankLoss').readTankLoss(db, data)
	}
	if (data.section === 'brief_sources') {
		const sourcePages = {
			sale_weight_kg: ['/pages/sale/list'], customer_count: ['/pages/sale/list'],
			business_net: ['/pages/sale/list', '/pages/customer/statement'], cash_net: ['/pages/cashier/receipt-intake']
		}
		if (!Object.prototype.hasOwnProperty.call(sourcePages, data.metric)) return { code: 400, msg: '不支持的来源指标' }
		// ensureActionAcl accepts OR rules. This compound source view requires
		// every contributing source permission, so check them individually.
		const acl = await ensureRequiredPages(user, 'briefSources', sourcePages[data.metric], requestId)
		if (!acl.ok) return { code: acl.code, msg: acl.msg }
	}
	if (data.section === 'brief') {
		if (!perms.sales && !perms.business && !perms.cash) {
			const acl = await ensureActionAcl(user, 'operatingBrief', {
				operatingBrief: [
					{ pagePath: '/pages/sale/list', action: 'view' },
					{ pagePath: '/pages/customer/statement', action: 'view' },
					{ pagePath: '/pages/cashier/receipt-intake', action: 'view' }
				]
			}, [], { recordLog, requestId, cloudFunction: 'crm-dashboard' })
			if (!acl.ok) return { code: acl.code, msg: acl.msg }
		}
	}
	if (data.section === 'daily_report') {
		if (!perms.sales && !perms.fillings) {
			const acl = await ensureActionAcl(user, 'dailyReport', {
				dailyReport: [
					{ pagePath: '/pages/sale/list', action: 'view' },
					{ pagePath: '/pages/filling/list', action: 'view' }
				]
			}, [], { recordLog, requestId, cloudFunction: 'crm-dashboard' })
			if (!acl.ok) return { code: acl.code, msg: acl.msg }
		}
	}
	if (data.section === 'brief' || data.section === 'daily_report' || data.section === 'brief_sources') {
		const customerAnalysisAcl = await ensureActionAcl(user, 'analysisCustomers', {
			analysisCustomers: [{ pagePath: '/pages/customer/list', action: 'view' }]
		})
		await initializeDashboardDirectory(user, data)
		return require('./operatingBrief').readOperatingBrief(db, data, {
			computeSaleAmount, computeSaleWeight, computeSaleBottleCount, detectGasFlowMode, buildCustomerKey,
			canReadCustomerAnalysis: customerAnalysisAcl.ok,
			permissions: perms
		})
	}
	if (data.section === 'current') {
		const acl = await ensureActionAcl(user, 'currentBrief', {
			currentBrief: [{ pagePath: '/pages/customer/list', action: 'view' }]
		}, [], { recordLog, requestId, cloudFunction: 'crm-dashboard' })
		if (!acl.ok) return { code: acl.code, msg: acl.msg }
		await initializeDashboardDirectory(user, data)
		const current = await require('./currentBrief').readCurrentBrief(db)
		return { code: 0, data: { ...current, accounting: { status: current.complete ? 'resolved' : 'unresolved' } } }
	}
	if (!perms.anomaly && !perms.inspection && !perms.bottle_assets && !perms.tank && !perms.sales && !perms.fillings && !perms.cash) {
		const acl = await ensureActionAcl(user, 'dashboardFull', {
			dashboardFull: [
				{ pagePath: '/pages/sale/list', action: 'view' },
				{ pagePath: '/pages/bottle/list', action: 'view' },
				{ pagePath: '/pages/bottle/anomaly', action: 'view' },
				{ pagePath: '/pages/bottle/inspection', action: 'view' },
				{ pagePath: '/pages/gas-in/list', action: 'view' },
				{ pagePath: '/pages/filling/list', action: 'view' },
				{ pagePath: '/pages/cashier/receipt-intake', action: 'view' }
			]
		}, [], { recordLog, requestId, cloudFunction: 'crm-dashboard' })
		if (!acl.ok) return { code: acl.code, msg: acl.msg }
	}
	const days = Math.min(Math.max(Number(data.days || 7), 3), 31)
	const today = getCNDate()
	const recentDates = getRecentDates(days)
	const weekStart = recentDates[0]
	const weekEnd = recentDates[recentDates.length - 1]
	const needsHiddenCustomers = perms.bottle_assets || perms.inspection || perms.sales || perms.business || perms.cash
	if (needsHiddenCustomers || perms.anomaly) await initializeDashboardDirectory(user, data)
	const hiddenCustomerIds = needsHiddenCustomers ? await fetchHiddenCustomerIds(customers) : []
	const saleHiddenWhere = buildNotHiddenCustomerFieldsWhere(dbCmd, hiddenCustomerIds, ['customer_id', 'delivery_customer_id'])
	const customerHiddenWhere = buildNotHiddenCustomerFieldsWhere(dbCmd, hiddenCustomerIds, ['customer_id'])
	const bottleHiddenWhere = buildNotHiddenCustomerFieldsWhere(dbCmd, hiddenCustomerIds, ['current_customer_id'])

	const anomalyCountRes = perms.anomaly ? await anomalies.where({ status: 'open' }).count() : null
	const anomalyOpen = anomalyCountRes ? (anomalyCountRes.total || 0) : null

	const atCustomerRes = perms.bottle_assets ? await bottles.where(buildBottleAssetStatusWhere('at_customer', bottleHiddenWhere)).count() : null
	const inStationRes = perms.bottle_assets ? await bottles.where(buildBottleAssetStatusWhere('in_station')).count() : null

	const weekDateWhere = dbCmd.and([{ date: dbCmd.gte(weekStart) }, { date: dbCmd.lte(weekEnd) }])
	const weekSaleWhere = mergeVisibilityWhere(
		dbCmd,
		weekDateWhere,
		saleHiddenWhere
	)
	const weekSales = perms.sales ? await fetchAll(sales, weekSaleWhere, {
		date: true,
		biz_mode: true,
		customer_id: true,
		customer_name: true,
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
		flow_index_prev: true, flow_index_curr: true, flow_volume_m3: true
	}) : []
	const trendMap = {}
	const amountTrendMap = {}
	const dailyReportMap = {}
	const dailyCustomerMap = {}
	const receivableMap = {}
	const receiptMap = {}
	recentDates.forEach((date) => {
		trendMap[date] = 0
		amountTrendMap[date] = 0
		receivableMap[date] = 0
		receiptMap[date] = 0
		dailyCustomerMap[date] = new Set()
		dailyReportMap[date] = {
			fill_bottle_count: 0,
			fill_bottle_weight: 0,
			local_count: 0,
			local_weight: 0,
			vehicle_count: 0,
			vehicle_weight: 0,
			sale_customer_count: 0,
			sale_bottle_count: 0,
			sale_weight: 0
		}
	})
	weekSales.forEach((row) => {
		const key = normalizeString(row.date)
		if (key && trendMap[key] != null) {
			trendMap[key] += 1
			if (perms.business) {
				const saleAmount = computeSaleAmount(row)
				amountTrendMap[key] = sumMoney([amountTrendMap[key], saleAmount])
				receivableMap[key] = sumMoney([receivableMap[key], saleAmount])
			}
			const customerKey = buildCustomerKey(row)
			if (customerKey) dailyCustomerMap[key].add(customerKey)
			dailyReportMap[key].sale_bottle_count += computeSaleBottleCount(row)
			dailyReportMap[key].sale_weight = fix2(dailyReportMap[key].sale_weight + computeSaleWeight(row))
		}
	})
	const weekFillings = perms.fillings ? await fetchAll(fillings, weekDateWhere, {
		date: true,
		bottle_no: true,
		record_type: true,
		fill_weight: true
	}) : []
	weekFillings.forEach((row) => {
		const key = normalizeString(row.date)
		if (key && dailyReportMap[key] != null) {
			const fillWeight = fix2(toNumber(row.fill_weight, 0))
			if (fillWeight <= 0) return
			const gasFlowMode = detectGasFlowMode(row)
			if (gasFlowMode === 'vehicle') {
				dailyReportMap[key].vehicle_count += 1
				dailyReportMap[key].vehicle_weight = fix2(dailyReportMap[key].vehicle_weight + fillWeight)
				return
			}
			if (gasFlowMode === 'local') {
				dailyReportMap[key].local_count += 1
				dailyReportMap[key].local_weight = fix2(dailyReportMap[key].local_weight + fillWeight)
				return
			}
			dailyReportMap[key].fill_bottle_count += 1
			dailyReportMap[key].fill_bottle_weight = fix2(dailyReportMap[key].fill_bottle_weight + fillWeight)
		}
	})
	const weekFlowSettlements = perms.business ? await fetchAll(
		flowSettlements,
		mergeVisibilityWhere(
			dbCmd,
			dbCmd.and([{ status: 'posted' }, { biz_date: dbCmd.gte(weekStart) }, { biz_date: dbCmd.lte(weekEnd) }]),
			customerHiddenWhere
		),
		{ biz_date: true, should_receive: true }
	) : []
	weekFlowSettlements.forEach((row) => {
		const key = normalizeString(row.biz_date)
		if (key && amountTrendMap[key] != null) {
			const amount = toNumber(row.should_receive, 0)
			amountTrendMap[key] = sumMoney([amountTrendMap[key], amount])
			receivableMap[key] = sumMoney([receivableMap[key], amount])
		}
	})
	const weekReceipts = perms.cash ? await fetchAll(
		receipts,
		mergeVisibilityWhere(
			dbCmd,
			dbCmd.and([{ status: 'posted' }, { biz_date: dbCmd.gte(weekStart) }, { biz_date: dbCmd.lte(weekEnd) }]),
			customerHiddenWhere
		),
		{ biz_date: true, amount: true, source_type: true, entry_kind: true }
	) : []
	weekReceipts.forEach((row) => {
		if (!isCashReceipt(row)) return
		const key = normalizeString(row.biz_date)
		if (key && receiptMap[key] != null) receiptMap[key] = sumMoney([receiptMap[key], toNumber(row.amount, 0)])
	})
	const trendWeek = perms.sales ? recentDates.map((date) => trendMap[date] || 0) : null
	const overviewDates = recentDates.slice(-6)
	const overviewBars = perms.business ? overviewDates.map((date) => amountTrendMap[date] || 0) : null
	const overviewTotal = perms.business ? sumMoney(overviewBars) : null
	let overviewPeakDate = ''
	let overviewPeakAmount = 0
	if (perms.business) {
		overviewDates.forEach((date, index) => {
			const value = toNumber(overviewBars[index], 0)
			if (value > overviewPeakAmount) {
				overviewPeakAmount = value
				overviewPeakDate = date
			}
		})
	}
	const overviewAvgAmount = perms.business ? (overviewDates.length ? fix2(overviewTotal / overviewDates.length) : 0) : null
	const dailyReportRows = (perms.sales || perms.fillings) ? [...recentDates].reverse().map((date) => {
		const row = dailyReportMap[date] || {}
		const saleCustomerCount = dailyCustomerMap[date] ? dailyCustomerMap[date].size : 0
		const fillTotalWeight = fix2(
			toNumber(row.fill_bottle_weight, 0) + toNumber(row.local_weight, 0) + toNumber(row.vehicle_weight, 0)
		)
		return {
			date,
			fill_bottle_count: perms.fillings ? Number(row.fill_bottle_count || 0) : null,
			fill_bottle_weight: perms.fillings ? fix2(row.fill_bottle_weight || 0) : null,
			local_count: perms.fillings ? Number(row.local_count || 0) : null,
			local_weight: perms.fillings ? fix2(row.local_weight || 0) : null,
			vehicle_count: perms.fillings ? Number(row.vehicle_count || 0) : null,
			vehicle_weight: perms.fillings ? fix2(row.vehicle_weight || 0) : null,
			fill_total_weight: perms.fillings ? fillTotalWeight : null,
			sale_customer_count: perms.sales ? saleCustomerCount : null,
			sale_bottle_count: perms.sales ? Number(row.sale_bottle_count || 0) : null,
			sale_weight: perms.sales ? fix2(row.sale_weight || 0) : null
		}
	}) : []
	const dailyReportSummary = {
		fill_total_weight_kg: perms.fillings ? 0 : null,
		sale_total_weight_kg: perms.sales ? 0 : null,
		customer_count: perms.sales ? 0 : null,
		dominant_channel: perms.fillings ? '钢瓶灌装' : null,
		channel_totals: perms.fillings ? {
			bottle: 0,
			local: 0,
			vehicle: 0
		} : null
	}
	const weeklyCustomerSet = new Set()
	if (perms.fillings) {
		dailyReportRows.forEach((row) => {
			dailyReportSummary.fill_total_weight_kg = fix2(dailyReportSummary.fill_total_weight_kg + toNumber(row.fill_total_weight, 0))
			dailyReportSummary.channel_totals.bottle = fix2(
				dailyReportSummary.channel_totals.bottle + toNumber(row.fill_bottle_weight, 0)
			)
			dailyReportSummary.channel_totals.local = fix2(
				dailyReportSummary.channel_totals.local + toNumber(row.local_weight, 0)
			)
			dailyReportSummary.channel_totals.vehicle = fix2(
				dailyReportSummary.channel_totals.vehicle + toNumber(row.vehicle_weight, 0)
			)
		})
		let dominantChannel = '钢瓶灌装'
		let dominantValue = dailyReportSummary.channel_totals.bottle
		if (dailyReportSummary.channel_totals.local > dominantValue) {
			dominantChannel = '地方车'
			dominantValue = dailyReportSummary.channel_totals.local
		}
		if (dailyReportSummary.channel_totals.vehicle > dominantValue) {
			dominantChannel = '车辆补给'
			dominantValue = dailyReportSummary.channel_totals.vehicle
		}
		dailyReportSummary.dominant_channel = dominantChannel
	}
	if (perms.sales) {
		dailyReportRows.forEach((row) => {
			dailyReportSummary.sale_total_weight_kg = fix2(dailyReportSummary.sale_total_weight_kg + toNumber(row.sale_weight, 0))
		})
		recentDates.forEach((date) => {
			const set = dailyCustomerMap[date]
			if (!set) return
			set.forEach((item) => weeklyCustomerSet.add(item))
		})
		dailyReportSummary.customer_count = weeklyCustomerSet.size
	}
	const receivableRows = (perms.business || perms.cash) ? recentDates.map((date) => ({
		date,
		receivable: perms.business ? (receivableMap[date] || 0) : null,
		received: perms.cash ? (receiptMap[date] || 0) : null
	})) : null
	const receivableTotal = perms.business ? sumMoney(receivableRows.map(row => row.receivable)) : null
	const receivedTotal = perms.cash ? sumMoney(receivableRows.map(row => row.received)) : null
	const receivableGap = (perms.business && perms.cash) ? sumMoney([receivableTotal, -receivedTotal]) : null
	const collectionRate = (perms.business && perms.cash) ? (receivableTotal > 0 ? fix2((receivedTotal / receivableTotal) * 100) : null) : null

	let monthTotal = null
	let salesDelta = ''
	let salesTrend = ''
	if (perms.business) {
		const monthRange = getMonthRange(today)
		const monthWhere = mergeVisibilityWhere(
			dbCmd,
			dbCmd.and([{ date: dbCmd.gte(monthRange.start) }, { date: dbCmd.lte(monthRange.end) }]),
			saleHiddenWhere
		)
		const monthDocs = await fetchAll(sales, monthWhere, {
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
				flow_index_prev: true, flow_index_curr: true, flow_volume_m3: true
			})
		monthTotal = 0
		monthDocs.forEach((doc) => {
			monthTotal = sumMoney([monthTotal, computeSaleAmount(doc)])
		})
		const monthFlowDocs = await fetchAll(
			flowSettlements,
			mergeVisibilityWhere(
				dbCmd,
				dbCmd.and([{ status: 'posted' }, { biz_date: dbCmd.gte(monthRange.start) }, { biz_date: dbCmd.lte(monthRange.end) }]),
				customerHiddenWhere
			),
			{ should_receive: true }
		)
		monthFlowDocs.forEach((doc) => {
			monthTotal = sumMoney([monthTotal, toNumber(doc.should_receive, 0)])
		})

		const prevRange = getPrevMonthRange(today)
		const prevWhere = mergeVisibilityWhere(
			dbCmd,
			dbCmd.and([{ date: dbCmd.gte(prevRange.start) }, { date: dbCmd.lte(prevRange.end) }]),
			saleHiddenWhere
		)
		const prevDocs = await fetchAll(sales, prevWhere, {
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
				flow_index_prev: true, flow_index_curr: true, flow_volume_m3: true
			})
		let prevTotal = 0
		prevDocs.forEach((doc) => {
			prevTotal = sumMoney([prevTotal, computeSaleAmount(doc)])
		})
		const prevFlowDocs = await fetchAll(
			flowSettlements,
			mergeVisibilityWhere(
				dbCmd,
				dbCmd.and([{ status: 'posted' }, { biz_date: dbCmd.gte(prevRange.start) }, { biz_date: dbCmd.lte(prevRange.end) }]),
				customerHiddenWhere
			),
			{ should_receive: true }
		)
		prevFlowDocs.forEach((doc) => {
			prevTotal = sumMoney([prevTotal, toNumber(doc.should_receive, 0)])
		})

		if (prevTotal > 0) {
			const diff = ((monthTotal - prevTotal) / prevTotal) * 100
			salesDelta = `${diff >= 0 ? '+' : ''}${diff.toFixed(1)}%`
			salesTrend = diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat'
		} else if (monthTotal > 0) {
			salesDelta = '+100%'
			salesTrend = 'up'
		}
	}

	let distributionValues = null
	if (perms.anomaly) {
		const anomalyDocs = await fetchAll(anomalies, { status: 'open' }, { anomaly_type: true })
		const distMap = { missing: 0, continuous: 0, truck: 0, other: 0 }
		anomalyDocs.forEach((row) => {
			const group = classifyAnomalyGroup(row.anomaly_type)
			distMap[group] = Number(distMap[group] || 0) + 1
		})
		distributionValues = [distMap.missing, distMap.continuous, distMap.truck, distMap.other]
	}

	let inspectionDueResult = null
	if (perms.inspection) {
		const todayDate = formatDateCN(getCNDate())
		const dueEndDate = addDaysDateCN(todayDate, 60)
		const [bottleDue, gaugeDue, valveDue, distinctBottles] = await Promise.all([
			countInspectionDueByField('bottle_next_check_date', todayDate, dueEndDate, bottleHiddenWhere),
			countInspectionDueByField('pressure_gauge_next_check_date', todayDate, dueEndDate, bottleHiddenWhere),
			countInspectionDueByField('safety_valve_next_check_date', todayDate, dueEndDate, bottleHiddenWhere),
			countInspectionDueBottles(todayDate, dueEndDate, bottleHiddenWhere)
		])
		const dueOverdueTotal = Number(bottleDue.overdue || 0) + Number(gaugeDue.overdue || 0) + Number(valveDue.overdue || 0)
		const due60Total = Number(bottleDue.due_60d || 0) + Number(gaugeDue.due_60d || 0) + Number(valveDue.due_60d || 0)
		inspectionDueResult = {
			total: {
				overdue: dueOverdueTotal,
				due_60d: due60Total,
				total: dueOverdueTotal + due60Total
			},
			bottles: distinctBottles,
			bottle: bottleDue,
			gauge: gaugeDue,
			valve: valveDue,
			today: todayDate,
			due_end: dueEndDate
		}
	}
	const tankSummary = perms.tank ? await getTankTelemetrySummary() : null

	const result = {
		authorized: {
			anomaly: perms.anomaly,
			bottle_assets: perms.bottle_assets,
			inspection_due: perms.inspection,
			tank: perms.tank,
			sales: perms.sales,
			business: perms.business,
			cash: perms.cash,
			fillings: perms.fillings
		},
		kpi: {
			anomaly_open: anomalyOpen,
			sales_month: monthTotal,
			at_customer: atCustomerRes ? (atCustomerRes.total || 0) : null,
			in_station: inStationRes ? (inStationRes.total || 0) : null,
			delta: perms.business ? {
				sales: salesDelta,
				salesTrend
			} : null
		},
			trend: perms.sales ? {
				week: trendWeek,
				labels: recentDates
			} : null,
			overview: perms.business ? {
				bars: overviewBars,
				labels: overviewDates,
				total_amount: overviewTotal,
				peak_date: overviewPeakDate,
				peak_amount: overviewPeakAmount,
				avg_amount: overviewAvgAmount
			} : null,
			daily_report: (perms.sales || perms.fillings) ? {
				rows: dailyReportRows,
				fill_total_weight_kg: dailyReportSummary.fill_total_weight_kg,
				sale_total_weight_kg: dailyReportSummary.sale_total_weight_kg,
				customer_count: dailyReportSummary.customer_count,
				dominant_channel: dailyReportSummary.dominant_channel,
				channel_totals: dailyReportSummary.channel_totals
			} : null,
			receivable: (perms.business || perms.cash) ? {
				rows: receivableRows,
				total_receivable: receivableTotal,
				total_received: receivedTotal,
				gap_amount: receivableGap,
				collection_rate: collectionRate
			} : null,
			distribution: perms.anomaly ? {
				labels: ['缺失类', '连续类', '整车类', '其他'],
				values: distributionValues
			} : null,
			inspection_due: inspectionDueResult,
			tank: tankSummary,
			updated_at: Date.now()
		}

	await recordLog(user, 'dashboard_summary_v1', { days }, requestId)
	return { code: 0, data: result }
}

const main = async (event, context) => {
	void context
	const { action, data = {}, token } = event
	const requestId = normalizeString(event.request_id || event.requestId || context?.requestId || '') || ''
	const user = await getUserByToken(token)
	if (!user) return { code: 401, msg: '未登录或登录已过期' }
	const acl = await ensureActionAcl(user, action, PAGE_ACTION_RULES, SUPERADMIN_ONLY_ACTIONS, {
		recordLog,
		requestId,
		cloudFunction: 'crm-dashboard'
	})
	if (!acl.ok) return { code: acl.code, msg: acl.msg }

	if (action === 'summaryV1') return summaryV1(user, data, requestId)
	if (action === 'ingestTankTelemetry') return ingestTankTelemetry(user, data, requestId)
	if (action === 'getTankTelemetryDebugV1') return getTankTelemetryDebugV1(user, data, requestId)
	return { code: 400, msg: '未知 action' }
}

const financialHandler = withFinancialEvidence(main, saleAccounting.RULE_VERSION)
exports.main = async (event, context) => {
	const result = await financialHandler(event, context)
	if (result?.financial_evidence && typeof result.data?.read_complete === 'boolean') {
		result.financial_evidence.read_complete = result.data.read_complete
	}
	return result
}

// Explicit diagnostic requests only; ordinary requests keep the original response.

exports.main = directory.withDirectoryRequest(exports.main)
