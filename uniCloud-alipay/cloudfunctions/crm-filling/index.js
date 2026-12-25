'use strict'
const { createTxDeadlineMs, assertTxWithinBudget } = require('./bottleCycleReplayLocal')
const { authorizeMobileSaleEffect } = require('./mobileSaleEffectsLocal')

const { inventoryTon, kgToTon } = require('./gasInventoryPrecisionLocal')
const { resolveWeighingCorrection } = require('./weighingCorrection')
const { createReweighService, readBottleSales } = require('./reweighService')
const { createReturnReweighService } = require('./returnReweighService')
const { createReweighRecordsService } = require('./reweighRecords')


const flowRules = require('./bottleFlowRulesLocal')
const confirmedFillLoss = require('./confirmedFillLossLocal')
const { createStartLossJobs } = require('./startLossJobs')

const crypto = require('crypto')
const { createFillingOperations, operationKey, VERSION } = require('./fillingOperations')
const stock = require('./customerBottleStockLocal')
const directory = require('./customerDirectoryScopeLocal')
const rawDb = uniCloud.database()
const db = directory.customerScopedDb(rawDb)
const dbCmd = db.command
const { readComplete } = require('./financialReadLocal')
const {
	OPERATOR_UPDATE_CONFIRM_TEXT,
	inspectOperatorRepairRows
} = require('./operatorRepairSupport')

const users = db.collection('crm_users')
const logs = db.collection('crm_operation_logs')
const fillings = db.collection('crm_fillings')
const movements = db.collection('crm_bottle_movements')
const bottles = db.collection('crm_bottles')
const sales = db.collection('crm_sale_records')
const gasInventoryMovements = db.collection('crm_gas_inventory_movements')
let ensureActionAcl = null
let hasPagePermission = null
try {
	;({ ensureActionAcl, hasPagePermission } = require('../common/pageAcl'))
} catch (err) {
	console.warn('[crm-filling] fallback to local pageAcl helpers', err && err.message)
	;({ ensureActionAcl, hasPagePermission } = require('./pageAclLocal'))
}
const BATCH_UPDATE_LIMIT = 2000
const BATCH_PREVIEW_DETAIL_LIMIT = 50
const OPERATOR_BATCH_UPDATE_LIMIT = 200
const FLOW_WARNING_PAGE_SIZE = 500
const FLOW_WARNING_QUERY_CONCURRENCY = 10
const DEFAULT_RECORD_TYPE = 'normal_fill'
const FILLING_RECORD_TYPES = [
	'normal_fill',
	'truck_out_agent_sale',
	'truck_out_no_sale'
]
const FILLING_SALE_STATE_FILTERS = ['filled_unsold']
const FILLING_INPUT_MODES = ['net', 'after_fill_total']
const INVENTORY_LINKED_RECORD_TYPES = ['normal_fill', 'truck_out_agent_sale']
const CLEANUP_BACKUP_COLLECTION = 'crm_filling_no_sale_movement_backups'
const CLEANUP_SCAN_LIMIT = 5000
const CLEANUP_SAMPLE_LIMIT = 20
const CLEANUP_ALLOWED_ROLES = new Set(['superadmin', 'admin'])
const ORPHAN_CLEANUP_BACKUP_COLLECTION = 'crm_filling_orphan_fill_movement_backups'
const ORPHAN_CLEANUP_SCAN_LIMIT = 20000
const DATE_NORMALIZE_SCAN_LIMIT = 12000
const FILLED_UNSOLD_SCAN_LIMIT = 12000
const FILLING_SUMMARY_SCAN_LIMIT = 50000
const BOTTLE_FLOW_WARNING_KIND = 'bottle_flow_mismatch'
const FILLING_START_LOSS_ADJUST_REASON = 'filling_start_weight_loss'
const START_LOSS_SYNC_LIMIT = 2000
const PAGE_ACTION_RULES = {
 issueFillingLabelV1: [{ pagePath: '/pages/pda/reweigh', action: 'view' }],
 resolveFillingLabelV1: [{ pagePath: '/pages/pda/sale-create', action: 'create' }],
 resolveLatestFillingByBottleV1: [{ pagePath: '/pages/pda/sale-create', action: 'create' }],
	listReturnReweighRoundRecordsV1: [{ pagePath: '/pages/pda/return-reweigh', action: 'view' }],
	listReturnReweighRecordsV1: [{ pagePath: '/pages/pda/return-reweigh', action: 'view' }],
	listFillingReweighRecordsV1: [{ pagePath: '/pages/pda/reweigh', action: 'view' }],
	previewReweighV1: [{ pagePath: '/pages/pda/reweigh', action: 'view' }, { pagePath: '/pages/filling/edit', action: 'view' }],
	getReturnReweighRoundV1: [{ pagePath: '/pages/pda/return-reweigh', action: 'view' }],
	startReturnReweighRoundV1: [{ pagePath: '/pages/pda/return-reweigh', action: 'create' }],
	endReturnReweighRoundV1: [{ pagePath: '/pages/pda/return-reweigh', action: 'create' }],
	previewReturnReweighV1: [{ pagePath: '/pages/pda/return-reweigh', action: 'view' }],
	registerReturnScanV1: [{ pagePath: '/pages/pda/return-reweigh', action: 'create' }],
	saveReturnReweighV1: [{ pagePath: '/pages/pda/return-reweigh', action: 'create' }],
	getReturnReweighV1: [{ pagePath: '/pages/pda/return-reweigh', action: 'view' }],
	createReweighV1: [{ pagePath: '/pages/pda/reweigh', action: 'create' }],
	correctReweighV1: [{ pagePath: '/pages/pda/reweigh', action: 'update' }, { pagePath: '/pages/filling/edit', action: 'update' }],
	capabilitiesV1: [{ pagePath: '/pages/filling/list', action: 'create' }],
	getOperationV1: [{ pagePath: '/pages/filling/list', action: 'view' }],
	listOperationsV1: [{ pagePath: '/pages/filling/list', action: 'view' }],
	retryOperationV1: [{ pagePath: '/pages/filling/list', action: 'create' }],
	listV1: [
		{ pagePath: '/pages/filling/list', action: 'view' }
	],
	getV1: [
		{ pagePath: '/pages/filling/list', action: 'view' },
		{ pagePath: '/pages/filling/edit', action: 'view' }
	],
	resolveFillWeightV1: [
		{ pagePath: '/pages/filling/list', action: 'view' }
	],
	auditBottleFlowWarningsV1: [{ pagePath: '/pages/filling/list', action: 'view' }],
	createV1: [
		{ pagePath: '/pages/filling/list', action: 'create' }
	],
	updateV1: [{ pagePath: '/pages/filling/edit', action: 'update' }],
	removeV1: [{ pagePath: '/pages/filling/list', action: 'delete' }],
	batchCreateV1: [{ pagePath: '/pages/filling/list', action: 'create' }],
	batchUpdateDateV1: [{ pagePath: '/pages/filling/list', action: 'update' }],
	batchUpdateOperatorV1: [{ pagePath: '/pages/filling/list', action: 'update' }],
	syncStartLossAdjustmentsV1: [
		{ pagePath: '/pages/sale/edit', action: 'create' },
		{ pagePath: '/pages/sale/edit', action: 'update' },
		{ pagePath: '/pages/sale/detail', action: 'delete' },
		{ pagePath: '/pages/filling/list', action: 'create' },
		{ pagePath: '/pages/filling/edit', action: 'update' },
		{ pagePath: '/pages/filling/list', action: 'delete' }
	],
	// Web-sale follow-up only (crm-sale calls it with the original operator's token).
	syncStartLossJobV1: [
		{ pagePath: '/pages/sale/edit', action: 'create' },
		{ pagePath: '/pages/sale/edit', action: 'update' }
	]
}
const SUPERADMIN_ONLY_ACTIONS = [
	'auditBottleFlowWarningsV1',
	'batchUpdateOperatorV1',
	'cleanupOrphanFillMovementsV1',
	'cleanupNoSaleMovementsV1',
	'normalizeDatesV1'
]
// Reweigh has its own action permissions; it does not grant general filling edits.
for (const action of ['capabilitiesV1', 'getOperationV1', 'listOperationsV1', 'retryOperationV1', 'getV1']) {
	PAGE_ACTION_RULES[action].push({ pagePath: '/pages/pda/reweigh', action: action === 'retryOperationV1' ? 'update' : 'view' })
}
PAGE_ACTION_RULES.capabilitiesV1.push({ pagePath: '/pages/filling/edit', action: 'update' })
PAGE_ACTION_RULES.getOperationV1.push({ pagePath: '/pages/filling/edit', action: 'view' })
PAGE_ACTION_RULES.retryOperationV1.push({ pagePath: '/pages/filling/edit', action: 'update' })
PAGE_ACTION_RULES.retryOperationV1.push({ pagePath: '/pages/pda/reweigh', action: 'create' })

function roundTo(value, digits = 3) {
	const num = Number(value)
	if (!Number.isFinite(num)) return 0
	const base = 10 ** Number(digits || 0)
	return Math.round(num * base) / base
}

function roundTon(value) {
	return roundTo(value, 3)
}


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
		console.error('[crm-filling] recordLog failed', action, err)
	}
}

function normalizeString(value) {
	if (value == null) return ''
	return String(value).trim()
}

function escapeRegExp(value) {
	return normalizeString(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizeIdString(value) {
	if (value == null) return ''
	if (typeof value === 'object') {
		const oid = normalizeString(value.$oid || value.oid || value.id)
		if (oid) return oid
	}
	return normalizeString(value)
}

function normalizeRecordType(value, fallback = DEFAULT_RECORD_TYPE) {
	const text = normalizeString(value).toLowerCase()
	if (!text) return fallback
	if (FILLING_RECORD_TYPES.includes(text)) return text
	return ''
}

function normalizeSaleStateFilter(value, fallback = '') {
	const text = normalizeString(value).toLowerCase()
	if (!text) return fallback
	if (FILLING_SALE_STATE_FILTERS.includes(text)) return text
	return ''
}

function normalizeInputMode(value, fallback = 'net') {
	const text = normalizeString(value).toLowerCase()
	if (!text) return fallback
	if (FILLING_INPUT_MODES.includes(text)) return text
	return ''
}

function resolveInputModeByRecordType(recordType, inputMode, fallback = 'net') {
	const normalizedRecordType = normalizeRecordType(recordType, DEFAULT_RECORD_TYPE)
	const normalizedInputMode = normalizeInputMode(inputMode, fallback)
	if (!normalizedInputMode) return ''
	if (normalizedRecordType === 'truck_out_no_sale') return 'net'
	return normalizedInputMode
}

function isInventoryLinkedRecordType(value) {
	const recordType = normalizeRecordType(value, '')
	return INVENTORY_LINKED_RECORD_TYPES.includes(recordType)
}

function normalizeRole(value) {
	return normalizeString(value).toLowerCase()
}

function normalizeOperatorName(value, fallback = '') {
	const text = normalizeString(value)
	if (text) return text
	return normalizeString(fallback)
}

function normalizeFillingRow(row = {}) {
	const doc = row && typeof row === 'object' ? { ...row } : {}
	const recordType = normalizeRecordType(doc.record_type, DEFAULT_RECORD_TYPE)
	const operatorName = normalizeOperatorName(doc.operator, doc.created_by_name)
	return {
		...doc,
		record_type: recordType,
		operator: operatorName,
		operator_id: normalizeIdString(doc.operator_id || doc.created_by) || null
	}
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

function toYmdByParts(yearValue, monthValue, dayValue) {
	const year = Number(yearValue)
	const month = Number(monthValue)
	const day = Number(dayValue)
	if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return ''
	if (year < 1970 || year > 2200) return ''
	if (month < 1 || month > 12) return ''
	const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
	if (day < 1 || day > maxDay) return ''
	return `${year}-${pad2(month)}-${pad2(day)}`
}

function formatDayByTs(ts) {
	const d = new Date(ts)
	const y = d.getFullYear()
	const m = pad2(d.getMonth() + 1)
	const day = pad2(d.getDate())
	return `${y}-${m}-${day}`
}

function normalizeFillingDate(value, fallbackTs = null) {
	const text = normalizeString(value)
	if (!text) {
		if (fallbackTs == null) return ''
		return formatDayByTs(toTimestamp(fallbackTs, Date.now()))
	}

	const compactYmd = text.match(/^(\d{4})(\d{2})(\d{2})$/)
	if (compactYmd) {
		const normalized = toYmdByParts(compactYmd[1], compactYmd[2], compactYmd[3])
		if (normalized) return normalized
	}

	const ymdMatch = text.match(/^(\d{4})\D+(\d{1,2})\D+(\d{1,2})(?:\D|$)/)
	if (ymdMatch) {
		const normalized = toYmdByParts(ymdMatch[1], ymdMatch[2], ymdMatch[3])
		if (normalized) return normalized
	}

	if (/^\d{10,13}$/.test(text)) {
		const asNum = Number(text)
		if (Number.isFinite(asNum) && asNum > 0) {
			const ts = text.length === 10 ? asNum * 1000 : asNum
			return formatDayByTs(ts)
		}
	}

	const parsed = Date.parse(text)
	if (Number.isFinite(parsed) && parsed > 0) return formatDayByTs(parsed)
	return ''
}

// Keep the day key for existing filters/duplicate rules; preserve the entered hour separately.
function readFillingTime(value, previous = '') {
	const text = normalizeString(value)
	if (/^\d{4}-\d{2}-\d{2}-/.test(text)) {
		const match = text.match(/^(\d{4}-\d{2}-\d{2})-(\d{2})$/)
		if (!match || !isValidDateString(match[1]) || Number(match[2]) > 23) return null
		return text
	}
	return previous && previous.slice(0, 10) === normalizeFillingDate(text) ? previous : ''
}

function normalizeEventDay(dateText, fallbackTs) {
	const normalized = normalizeFillingDate(dateText, fallbackTs)
	if (normalized) return normalized
	return formatDayByTs(toTimestamp(fallbackTs, Date.now()))
}

function parseEventAt(dateText, fallbackTs) {
	const raw = normalizeString(dateText)
	const text = /^\d{4}-\d{2}-\d{2}-\d{2}$/.test(raw) ? `${raw.slice(0, 10)} ${raw.slice(11)}:00` : raw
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

function normalizeBottleNo(value) {
	return normalizeString(value).toUpperCase().replace(/\s+/g, '')
}

function normalizeTruckNoByRule(value, fallback = '') {
	const raw = normalizeBottleNo(value || fallback)
	if (!raw) return ''
	const prefixed = raw.match(/^TRUCK[-_]?([A-Z0-9]+)$/)
	if (prefixed && prefixed[1]) return `TRUCK-${prefixed[1]}`
	const compact = raw.replace(/[^A-Z0-9\u4E00-\u9FA5]/g, '')
	if (!compact) return ''
	const plateMatch = compact.match(/^[\u4E00-\u9FA5][A-Z]([A-Z0-9]+)$/)
	const core = plateMatch && plateMatch[1] ? plateMatch[1] : compact
	return core ? `TRUCK-${core}` : ''
}

function buildTruckNoCandidates(value, fallback = '') {
	const set = new Set()
	const raw = normalizeBottleNo(value || fallback)
	const normalized = normalizeTruckNoByRule(value, fallback)
	if (raw) set.add(raw)
	if (normalized) set.add(normalized)
	return Array.from(set)
}

function looksLikeTruckNo(value) {
	const text = normalizeBottleNo(value)
	return /^TRUCK[-_A-Z0-9]/.test(text)
}

function shouldTouchTruckAnomalyForFilling(recordType, bottleNo) {
	const normalizedBottleNo = normalizeBottleNo(bottleNo)
	if (!normalizedBottleNo) return false
	const normalizedRecordType = normalizeRecordType(recordType, DEFAULT_RECORD_TYPE)
	if (normalizedRecordType === 'truck_out_agent_sale') return false
	if (normalizedRecordType === 'truck_out_no_sale') return true
	return looksLikeTruckNo(normalizedBottleNo) && normalizedRecordType === 'normal_fill'
}

function toNumber(value, fallback = null) {
	if (value === '' || value == null) return fallback
	const num = Number(value)
	return Number.isFinite(num) ? num : fallback
}

function toBoolean(value, fallback = false) {
	if (value === '' || value == null) return fallback
	if (typeof value === 'boolean') return value
	if (typeof value === 'number') return value !== 0
	const text = normalizeString(value).toLowerCase()
	if (!text) return fallback
	if (['1', 'true', 'yes', 'y', 'on'].includes(text)) return true
	if (['0', 'false', 'no', 'n', 'off'].includes(text)) return false
	return fallback
}

function normalizeFillingStatus(value, fallback = 'completed') {
	const text = normalizeString(value).toLowerCase()
	if (!text) return fallback
	const allowed = ['pending', 'filling', 'completed', 'overweight', 'underweight', 'aborted', 'error']
	return allowed.includes(text) ? text : fallback
}

function normalizeRawScalePayload(value) {
	if (!value || typeof value !== 'object') return null
	try {
		return JSON.parse(JSON.stringify(value))
	} catch (err) {
		return null
	}
}

function isValidDateString(value) {
	const text = normalizeString(value)
	if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false
	const [year, month, day] = text.split('-')
	return Boolean(toYmdByParts(year, month, day))
}

function normalizeUniqueIds(rawIds) {
	if (!Array.isArray(rawIds)) return []
	const set = new Set()
	const result = []
	for (let i = 0; i < rawIds.length; i += 1) {
		const id = normalizeString(rawIds[i])
		if (!id || set.has(id)) continue
		set.add(id)
		result.push(id)
	}
	return result
}

function mergeWhere(base, extra) {
	if (!base || (typeof base === 'object' && Object.keys(base).length === 0)) return extra
	return dbCmd.and([base, extra])
}

function createRecordTypeSummary() {
	return {
		normal_fill_count: 0,
		truck_out_agent_sale_count: 0,
		truck_out_no_sale_count: 0,
		normal_fill_weight: 0,
		truck_out_agent_sale_weight: 0,
		truck_out_no_sale_weight: 0
	}
}

function addRecordTypeStat(summary, recordType, fillWeight) {
	if (recordType === 'truck_out_agent_sale') {
		summary.truck_out_agent_sale_count += 1
		summary.truck_out_agent_sale_weight += fillWeight
		return
	}
	if (recordType === 'truck_out_no_sale') {
		summary.truck_out_no_sale_count += 1
		summary.truck_out_no_sale_weight += fillWeight
		return
	}
	summary.normal_fill_count += 1
	summary.normal_fill_weight += fillWeight
}

function buildRecordTypeSummaryByRows(rows = []) {
	const summary = createRecordTypeSummary()
	for (let i = 0; i < rows.length; i += 1) {
		const row = rows[i]
		const recordType = normalizeRecordType(row && row.record_type, DEFAULT_RECORD_TYPE) || DEFAULT_RECORD_TYPE
		const fillWeight = toNumber(row && row.fill_weight, 0) || 0
		addRecordTypeStat(summary, recordType, fillWeight)
	}
	return summary
}

function countRowsWithRemark(rows = []) {
	let total = 0
	for (let i = 0; i < rows.length; i += 1) {
		if (normalizeString(rows[i] && rows[i].remark)) total += 1
	}
	return total
}

function compareFillRowDesc(left = {}, right = {}) {
	const leftDate = normalizeString(left && left.date)
	const rightDate = normalizeString(right && right.date)
	if (leftDate !== rightDate) return rightDate.localeCompare(leftDate)
	const leftCreatedAt = toTimestamp(left && left.created_at, 0)
	const rightCreatedAt = toTimestamp(right && right.created_at, 0)
	if (leftCreatedAt !== rightCreatedAt) return rightCreatedAt - leftCreatedAt
	const leftId = normalizeString(left && left._id)
	const rightId = normalizeString(right && right._id)
	if (leftId !== rightId) return rightId.localeCompare(leftId)
	return 0
}

function resolveFillingGasMovementKind(recordType, bottleNo = '') {
	const normalized = normalizeRecordType(recordType, DEFAULT_RECORD_TYPE)
	if (normalized === 'truck_out_agent_sale') return 'filling_truck_out_agent_sale'
	if (normalized === 'truck_out_no_sale') return 'filling_truck_out_no_sale'
	if (normalized === 'normal_fill' && looksLikeTruckNo(bottleNo)) return 'filling_truck_fill'
	return 'filling_normal_fill'
}

function buildFillingGasMovementPayload({ sourceId, date, bottleNo = '', recordType, fillWeight, remark = '', now = Date.now(), user = null }) {
	const normalizedSourceId = normalizeString(sourceId)
	if (!normalizedSourceId) return null
	const normalizedRecordType = normalizeRecordType(recordType, DEFAULT_RECORD_TYPE)
	const normalizedBottleNo = normalizeBottleNo(bottleNo)
	const isTruckFill = normalizedRecordType === 'normal_fill' && looksLikeTruckNo(normalizedBottleNo)
	const qT = kgToTon(fillWeight)
	if (!(typeof qT === 'number' && Number.isFinite(qT) && qT !== 0)) return null

	let assetDelta = 0
	let stationDelta = 0
	let inBottleDelta = 0
	if (normalizedRecordType === 'truck_out_no_sale') {
		assetDelta = -qT
		stationDelta = -qT
		inBottleDelta = 0
	} else {
		assetDelta = 0
		stationDelta = -qT
		inBottleDelta = isTruckFill ? 0 : qT
	}

	return {
		event_day: normalizeEventDay(date, now),
		event_at: parseEventAt(date, now),
		source_type: 'filling',
		source_id: normalizedSourceId,
		movement_kind: resolveFillingGasMovementKind(normalizedRecordType, normalizedBottleNo),
		asset_delta_t: inventoryTon(assetDelta),
		station_delta_t: inventoryTon(stationDelta),
		in_bottle_delta_t: inventoryTon(inBottleDelta),
		note: normalizeString(remark),
		meta: {
			record_type: normalizedRecordType,
			bottle_no: normalizedBottleNo,
			fill_weight_kg: Number(fillWeight) || 0,
			inventory_scope: isTruckFill ? 'truck' : 'bottle'
		},
		created_at: now,
		created_by: user?._id || null,
		created_by_name: user?.username || ''
	}
}

async function replaceGasInventoryMovementForFilling({ sourceId, date, bottleNo = '', recordType, fillWeight, remark = '', now = Date.now(), user = null, txOrDb = db }) {
	const normalizedSourceId = normalizeString(sourceId)
	if (!normalizedSourceId) return
	const col = txOrDb.collection('crm_gas_inventory_movements')
	await col.where({ source_type: 'filling', source_id: normalizedSourceId }).remove()
	const payload = buildFillingGasMovementPayload({
		sourceId: normalizedSourceId,
		date,
		bottleNo,
		recordType,
		fillWeight,
		remark,
		now,
		user
	})
	if (!payload) return
	await col.add(payload)
}

async function updateGasInventoryMovementDateForFilling({ sourceId, liveRow, date, now = Date.now(), txOrDb = db }) {
	const normalizedSourceId = normalizeString(sourceId)
	if (!normalizedSourceId) return
	const col = txOrDb.collection('crm_gas_inventory_movements')
	const existingRes = await col.where({ source_type: 'filling', source_id: normalizedSourceId }).limit(5).get()
	const existingRows = Array.isArray(existingRes?.data) ? existingRes.data : []
	const required = Boolean(buildFillingGasMovementPayload({ sourceId, date, recordType: liveRow.record_type, fillWeight: liveRow.fill_weight }))
	if (!Array.isArray(existingRes?.data) || existingRows.length !== Number(required)) {
		throw Object.assign(new Error('库存流水缺失或重复，请先核对原灌装单'), { code: 409, cycleCode: 409 })
	}
	if (!required) return
	const upd = await col
		.where({ source_type: 'filling', source_id: normalizedSourceId })
		.update({
			event_day: normalizeEventDay(date, now),
			event_at: parseEventAt(date, now)
		})
	if (upd?.updated !== 1) {
		throw Object.assign(new Error('库存流水日期更新受并发影响，请重试'), { code: 409, cycleCode: 409 })
	}
}

async function removeGasInventoryMovementForFilling(sourceId) {
	const normalizedSourceId = normalizeString(sourceId)
	if (!normalizedSourceId) return
	await gasInventoryMovements.where({ source_type: 'filling', source_id: normalizedSourceId }).remove()
}

async function buildRecordTypeSummaryByWhere(where) {
	const summary = createRecordTypeSummary()
	const pageSize = 200
	let skip = 0
	while (true) {
		const res = await fillings
			.where(where)
			.field({ record_type: true, fill_weight: true })
			.skip(skip)
			.limit(pageSize)
			.get()
		const rows = Array.isArray(res.data) ? res.data : []
		for (let i = 0; i < rows.length; i += 1) {
			const row = rows[i]
			const recordType = normalizeRecordType(row && row.record_type, DEFAULT_RECORD_TYPE) || DEFAULT_RECORD_TYPE
			const fillWeight = toNumber(row && row.fill_weight, 0) || 0
			addRecordTypeStat(summary, recordType, fillWeight)
		}
		if (rows.length < pageSize) break
		skip += rows.length
	}
	return summary
}

function buildListWhereByFilter(data = {}) {
	const bottleNo = normalizeString(data.bottle_no)
	const operator = normalizeOperatorName(data.operator)
	const recordType = normalizeRecordType(data.record_type || data.recordType, '')
	const saleStateRaw = normalizeString(
		data.sale_state
		|| data.saleState
		|| data.sale_status
		|| data.saleStatus
	)
	const saleState = normalizeSaleStateFilter(saleStateRaw, '')
	const dateStartRaw = normalizeString(data.dateStart)
	const dateEndRaw = normalizeString(data.dateEnd)
	const dateStart = dateStartRaw ? normalizeFillingDate(dateStartRaw) : ''
	const dateEnd = dateEndRaw ? normalizeFillingDate(dateEndRaw) : ''
	if (normalizeString(data.record_type || data.recordType) && !recordType) {
		return { ok: false, msg: '作业类型筛选无效' }
	}
	if (saleStateRaw && !saleState) return { ok: false, msg: '销售状态筛选无效' }
	if (dateStartRaw && !dateStart) return { ok: false, msg: '开始日期格式无效' }
	if (dateEndRaw && !dateEnd) return { ok: false, msg: '结束日期格式无效' }
	const conditions = []
	if (bottleNo) conditions.push({ bottle_no: normalizeBottleNo(bottleNo) })
	if (operator) {
		const operatorRx = db.RegExp({ regexp: escapeRegExp(operator), options: 'i' })
		conditions.push(
			dbCmd.or([
				{ operator: operatorRx },
				{ created_by_name: operatorRx }
			])
		)
	}
	if (recordType) conditions.push({ record_type: recordType })
	if (saleState === 'filled_unsold') {
		conditions.push({ record_type: dbCmd.in(INVENTORY_LINKED_RECORD_TYPES) })
	}
	if (dateStart && dateEnd) {
		conditions.push({ date: dbCmd.and([dbCmd.gte(dateStart), dbCmd.lte(dateEnd)]) })
	} else if (dateStart) {
		conditions.push({ date: dbCmd.gte(dateStart) })
	} else if (dateEnd) {
		conditions.push({ date: dbCmd.lte(dateEnd) })
	}
	let where = {}
	if (conditions.length === 1) where = conditions[0]
	if (conditions.length > 1) where = dbCmd.and(conditions)
	return {
		ok: true,
		where,
		filters: {
			bottle_no: bottleNo ? normalizeBottleNo(bottleNo) : '',
			operator,
			record_type: recordType,
			sale_state: saleState,
			dateStart,
			dateEnd
		}
	}
}

async function fetchFillingsRowsByWhere(where, { limit = FILLED_UNSOLD_SCAN_LIMIT } = {}) {
	const rowsOut = []
	const pageSize = 300
	const maxGuard = Math.max(Math.ceil((Number(limit) || FILLED_UNSOLD_SCAN_LIMIT) / pageSize) + 5, 120)
	let cursor = null
	let guard = 0
	const buildCursorWhere = (cursorPayload) => {
		if (!cursorPayload || !cursorPayload.date || !Number.isFinite(cursorPayload.created_at) || !cursorPayload._id) return null
		return dbCmd.or([
			{ date: dbCmd.lt(cursorPayload.date) },
			dbCmd.and([
				{ date: cursorPayload.date },
				{ created_at: dbCmd.lt(cursorPayload.created_at) }
			]),
			dbCmd.and([
				{ date: cursorPayload.date },
				{ created_at: cursorPayload.created_at },
				{ _id: dbCmd.lt(cursorPayload._id) }
			])
		])
	}
	while (true) {
		guard += 1
		if (guard > maxGuard) {
			return { ok: false, msg: '已灌未售筛选范围过大，请缩小日期或瓶号范围后重试' }
		}
		const cursorWhere = buildCursorWhere(cursor)
		const queryWhere = cursorWhere ? mergeWhere(where, cursorWhere) : where
		const res = await fillings
			.where(queryWhere)
			.orderBy('date', 'desc')
			.orderBy('created_at', 'desc')
			.orderBy('_id', 'desc')
			.limit(pageSize)
			.field({
				_id: true,
				bottle_no: true,
				date: true,
				filling_time: true,
				record_type: true,
				fill_weight: true,
				entry_source: true,
				reweigh: true,
				operator: true,
				operator_id: true,
				created_by_name: true,
				remark: true,
				created_at: true,
				updated_at: true
			})
			.get()
		const rows = Array.isArray(res.data) ? res.data : []
		rowsOut.push(...rows)
		if (rowsOut.length > limit) {
			return { ok: false, msg: `已灌未售筛选命中超过 ${limit} 条，请缩小日期或瓶号范围后重试` }
		}
		if (rows.length < pageSize) break
		const lastRow = rows[rows.length - 1] || null
		const nextCursor = {
			date: normalizeFillingDate(lastRow && lastRow.date, toTimestamp(lastRow && lastRow.created_at, Date.now())),
			created_at: toTimestamp(lastRow && lastRow.created_at, 0),
			_id: normalizeString(lastRow && lastRow._id)
		}
		if (!nextCursor.date || !Number.isFinite(nextCursor.created_at) || !nextCursor._id) break
		if (
			cursor &&
			nextCursor.date === cursor.date &&
			nextCursor.created_at === cursor.created_at &&
			nextCursor._id === cursor._id
		) {
			break
		}
		cursor = nextCursor
	}
	return { ok: true, data: rowsOut }
}

async function buildRecordTypeSummaryByWhere(where) {
	const rowsRes = await fetchFillingsRowsByWhere(where, { limit: FILLING_SUMMARY_SCAN_LIMIT })
	if (!rowsRes.ok) {
		return {
			ok: false,
			msg: `灌装统计筛选命中超过 ${FILLING_SUMMARY_SCAN_LIMIT} 条，请缩小日期或瓶号范围后重试`
		}
	}
	return {
		ok: true,
		data: buildRecordTypeSummaryByRows(rowsRes.data || [])
	}
}

function buildLatestFillingRowByBottle(rows = []) {
	const latestByBottle = new Map()
	const sourceRows = Array.isArray(rows) ? rows : []
	for (let i = 0; i < sourceRows.length; i += 1) {
		const row = sourceRows[i]
		const bottleNo = normalizeBottleNo(row && row.bottle_no)
		if (!bottleNo) continue
		const recordType = normalizeRecordType(row && row.record_type, DEFAULT_RECORD_TYPE)
		if (!isInventoryLinkedRecordType(recordType)) continue
		const prev = latestByBottle.get(bottleNo)
		if (!prev || compareFillRowDesc(row, prev) < 0) latestByBottle.set(bottleNo, row)
	}
	return latestByBottle
}

function resolveMovementEventDay(row, fallbackTs = Date.now()) {
	return normalizeEventDay(
		(row && (row.event_day || row.date)) || '',
		toTimestamp(row && row.event_at, toTimestamp(row && row.created_at, fallbackTs))
	)
}

function buildMovementSortKey(row = {}, fallbackType = '') {
	const eventAt = toTimestamp(
		row && row.event_at,
		parseEventAt((row && (row.date || row.event_day)) || '', toTimestamp(row && row.created_at, Date.now()))
	)
	const type = normalizeMovementEventType(row && row.type) || normalizeMovementEventType(fallbackType)
	const typeOrderRaw = Number(row && row.type_order)
	const typeOrder = Number.isFinite(typeOrderRaw) ? typeOrderRaw : movementTypeOrder(type || fallbackType)
	const createdAt = toTimestamp(row && row.created_at, eventAt)
	return {
		event_at: eventAt,
		type_order: typeOrder,
		created_at: createdAt
	}
}

function isSortKeyLater(left = null, right = null) {
	if (!left || !right) return false
	if (left.event_at !== right.event_at) return left.event_at > right.event_at
	if (left.type_order !== right.type_order) return left.type_order > right.type_order
	return left.created_at > right.created_at
}

function isMovementRowWithinCutoff(row, cutoffDay = '') {
	if (!cutoffDay) return true
	const rowDay = resolveMovementEventDay(row, Date.now())
	if (!rowDay) return true
	return rowDay <= cutoffDay
}

function buildFallbackFillSortKey(fillRow = null) {
	const createdAt = toTimestamp(fillRow && fillRow.created_at, Date.now())
	const fallbackDay = normalizeFillingDate(fillRow && fillRow.date, createdAt)
	return buildMovementSortKey(
		{
			type: 'fill',
			event_day: fallbackDay,
			date: fallbackDay,
			event_at: parseEventAt(fallbackDay, createdAt),
			type_order: movementTypeOrder('fill'),
			created_at: createdAt
		},
		'fill'
	)
}

async function fetchLatestMovementSnapshotByBottleNos(bottleNos = [], { cutoffDay = '', startDay = '' } = {}) {
	const latestByBottle = new Map()
	const stats = {
		scan_chunk_total: 0,
		event_day_hit_total: 0,
		date_fallback_hit_total: 0,
		unresolved_total: 0,
		scan_query_total: 0,
		scan_row_total: 0,
		scan_guard_break_total: 0
	}
	const targetBottleNos = Array.from(new Set((bottleNos || []).map((item) => normalizeBottleNo(item)).filter(Boolean)))
	if (!targetBottleNos.length) return { latestByBottle, stats }

	const chunkSize = 500
	const pageSize = 500
	const snapshotTypes = ['fill', 'out', 'back']
	const startEventAt = startDay ? parseEventAt(`${startDay} 00:00:00`, 0) : null
	const cutoffEventAt = cutoffDay ? parseEventAt(`${cutoffDay} 23:59:59`, Date.now()) : null

	const scanChunk = async ({ chunk = [], unresolved = new Set(), where = null, hitKey = 'event_day_hit_total' } = {}) => {
		if (!Array.isArray(chunk) || !chunk.length || !where || typeof where !== 'object') return
		let skip = 0
		let guard = 0
		while (unresolved.size > 0) {
			guard += 1
			if (guard > 120) {
				stats.scan_guard_break_total += 1
				break
			}
			stats.scan_query_total += 1
			const res = await movements
				.where(where)
				.field({
					bottle_no: true,
					type: true,
					date: true,
					filling_time: true,
					event_day: true,
					event_at: true,
					type_order: true,
					source_type: true,
					source_id: true,
					created_at: true
				})
				.orderBy('event_at', 'desc')
				.orderBy('type_order', 'desc')
				.orderBy('created_at', 'desc')
				.skip(skip)
				.limit(pageSize)
				.get()
			const rows = Array.isArray(res.data) ? res.data : []
			stats.scan_row_total += rows.length
			if (!rows.length) break
			for (let j = 0; j < rows.length; j += 1) {
				const row = rows[j]
				const bottleNo = normalizeBottleNo(row && row.bottle_no)
				if (!bottleNo || !unresolved.has(bottleNo)) continue
				if (!isMovementRowWithinCutoff(row, cutoffDay)) continue
				latestByBottle.set(bottleNo, row)
				unresolved.delete(bottleNo)
				stats[hitKey] += 1
			}
			if (rows.length < pageSize) break
			skip += rows.length
		}
	}

	for (let i = 0; i < targetBottleNos.length; i += chunkSize) {
		const chunk = targetBottleNos.slice(i, i + chunkSize)
		if (!chunk.length) continue
		stats.scan_chunk_total += 1
		const unresolved = new Set(chunk)
		const primaryWhere = {
			bottle_no: dbCmd.in(chunk),
			type: dbCmd.in(snapshotTypes)
		}
		if (Number.isFinite(startEventAt) && startEventAt > 0) {
			primaryWhere.event_at = dbCmd.gte(startEventAt)
		}
		if (Number.isFinite(cutoffEventAt) && cutoffEventAt > 0) {
			primaryWhere.event_at = Number.isFinite(startEventAt) && startEventAt > 0
				? dbCmd.and([dbCmd.gte(startEventAt), dbCmd.lte(cutoffEventAt)])
				: dbCmd.lte(cutoffEventAt)
		}
		await scanChunk({
			chunk,
			unresolved,
			where: primaryWhere,
			hitKey: 'event_day_hit_total'
		})
		if (cutoffDay && unresolved.size > 0) {
			const fallbackChunk = Array.from(unresolved)
			await scanChunk({
				chunk: fallbackChunk,
				unresolved,
				where: {
					bottle_no: dbCmd.in(fallbackChunk),
					type: dbCmd.in(snapshotTypes),
					date: startDay
						? dbCmd.and([dbCmd.gte(startDay), dbCmd.lte(cutoffDay)])
						: dbCmd.lte(cutoffDay)
				},
				hitKey: 'date_fallback_hit_total'
			})
		}
		stats.unresolved_total += unresolved.size
	}

	return { latestByBottle, stats }
}

async function filterFilledUnsoldRows(rows = [], { cutoffDay = '' } = {}) {
	const sourceRows = Array.isArray(rows) ? rows : []
	const baseDebug = {
		cutoff_day: cutoffDay || '',
		candidate_fill_total: sourceRows.length,
		candidate_bottle_total: 0,
		hit_total: 0,
		fallback_no_event_total: 0,
		fallback_source_mismatch_total: 0,
		fallback_fill_after_latest_event_total: 0,
		excluded_latest_out_total: 0,
		excluded_latest_back_total: 0,
		excluded_other_total: 0,
		snapshot_scan_chunk_total: 0,
		snapshot_event_day_hit_total: 0,
		snapshot_date_fallback_hit_total: 0,
		snapshot_unresolved_total: 0,
		snapshot_scan_query_total: 0,
		snapshot_scan_row_total: 0,
		snapshot_scan_guard_break_total: 0
	}
	if (!sourceRows.length) return { rows: [], debug: baseDebug }

	const latestFillByBottle = buildLatestFillingRowByBottle(sourceRows)
	baseDebug.candidate_bottle_total = Number(latestFillByBottle.size || 0)
	if (!latestFillByBottle.size) return { rows: [], debug: baseDebug }
	const minFillDay = Array.from(latestFillByBottle.values())
		.map((row) => normalizeFillingDate(row && row.date, toTimestamp(row && row.created_at, Date.now())))
		.filter(Boolean)
		.sort()[0] || ''

	const snapshot = await fetchLatestMovementSnapshotByBottleNos(Array.from(latestFillByBottle.keys()), {
		cutoffDay,
		startDay: minFillDay
	})
	baseDebug.snapshot_scan_chunk_total = Number(snapshot.stats.scan_chunk_total || 0)
	baseDebug.snapshot_event_day_hit_total = Number(snapshot.stats.event_day_hit_total || 0)
	baseDebug.snapshot_date_fallback_hit_total = Number(snapshot.stats.date_fallback_hit_total || 0)
	baseDebug.snapshot_unresolved_total = Number(snapshot.stats.unresolved_total || 0)
	baseDebug.snapshot_scan_query_total = Number(snapshot.stats.scan_query_total || 0)
	baseDebug.snapshot_scan_row_total = Number(snapshot.stats.scan_row_total || 0)
	baseDebug.snapshot_scan_guard_break_total = Number(snapshot.stats.scan_guard_break_total || 0)
	const pickedRows = []
	for (const [bottleNo, fillRow] of latestFillByBottle.entries()) {
		const latestEvent = snapshot.latestByBottle.get(bottleNo)
		const fillSortKey = buildFallbackFillSortKey(fillRow)
		if (!latestEvent) {
			baseDebug.fallback_no_event_total += 1
			if (fillRow) pickedRows.push(fillRow)
			continue
		}
		const latestType = normalizeMovementEventType(latestEvent && latestEvent.type)
		const latestSortKey = buildMovementSortKey(latestEvent, latestType)
		if (fillSortKey && latestSortKey && isSortKeyLater(fillSortKey, latestSortKey)) {
			baseDebug.fallback_fill_after_latest_event_total += 1
			if (fillRow) pickedRows.push(fillRow)
			continue
		}
		if (latestType === 'fill') {
			const movementSourceType = normalizeString(latestEvent && latestEvent.source_type)
			const movementSourceId = normalizeString(latestEvent && latestEvent.source_id)
			const fillId = normalizeString(fillRow && fillRow._id)
			if (movementSourceType === 'filling' && movementSourceId && fillId && movementSourceId !== fillId) {
				baseDebug.fallback_source_mismatch_total += 1
			}
			if (fillRow) pickedRows.push(fillRow)
			continue
		}
		if (latestType === 'out') {
			baseDebug.excluded_latest_out_total += 1
			continue
		}
		if (latestType === 'back') {
			baseDebug.excluded_latest_back_total += 1
			continue
		}
		baseDebug.excluded_other_total += 1
	}
	baseDebug.hit_total = pickedRows.length
	return { rows: pickedRows, debug: baseDebug }
}

async function fetchFillingsByWhere(where, limit = BATCH_UPDATE_LIMIT) {
	const docs = []
	const pageSize = 200
	let skip = 0
	while (true) {
		const res = await fillings
			.where(where)
			.orderBy('date', 'desc')
			.orderBy('created_at', 'desc')
			.skip(skip)
			.limit(pageSize)
			.field({
				entry_source: true,
				_id: true,
				bottle_no: true,
				date: true,
				filling_time: true,
				record_type: true,
				fill_weight: true,
				weight_start: true,
				weight_end: true,
				actual_net_weight: true,
				created_at: true,
				updated_at: true,
				source_version: true,
				created_by: true,
				created_by_name: true
			})
			.get()
		const rows = Array.isArray(res.data) ? res.data : []
		docs.push(...rows)
		if (docs.length > limit) {
			return { ok: false, msg: `单次最多更新 ${limit} 条，请缩小筛选范围` }
		}
		if (rows.length < pageSize) break
		skip += rows.length
	}
	return { ok: true, data: docs }
}

async function triggerAnomalyTouchV2(user, token, bottleNosOrPayload, requestId) {
	const payload =
		Array.isArray(bottleNosOrPayload) || bottleNosOrPayload == null
			? { bottleNos: bottleNosOrPayload || [], truckNos: [] }
			: bottleNosOrPayload
	const normalizedBottleNos = Array.from(
		new Set(
			(payload.bottleNos || [])
				.map((item) => normalizeBottleNo(item))
				.filter(Boolean)
		)
	)
	const normalizedTruckNos = Array.from(
		new Set(
			(payload.truckNos || [])
				.map((item) => normalizeBottleNo(item))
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
			if (!result.data?.job_id || result.data?.status === 'failed') return { ok: false, warning: '异常刷新任务未成功排队' }
			if (result.data.done === false) return { ok: true, warning: '异常刷新已排队，后台继续处理' }
			return { ok: true, warning: '' }
		}
		const warning = normalizeString(result.msg) || '异常增量扫描触发失败'
		await recordLog(
			user,
			'filling_anomaly_touch_v2_failed',
			{ bottle_nos: normalizedBottleNos, truck_nos: normalizedTruckNos, msg: warning },
			requestId
		)
		return { ok: false, warning }
	} catch (err) {
		const warning = normalizeString(err && err.message) || '异常增量扫描触发失败'
		await recordLog(
			user,
			'filling_anomaly_touch_v2_failed',
			{ bottle_nos: normalizedBottleNos, truck_nos: normalizedTruckNos, msg: warning },
			requestId
		)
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

async function enqueueRegBridge(action, data, token, requestId, user, logAction = '', expectedBottleCount = null) {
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
		const res = await withTimeout(callPromise, timeoutMs, `crm-reg-bridge ${normalizedAction} timeout`)
		const result = res && res.result ? res.result : {}
		if (Number(result.code) === 0) {
			if (expectedBottleCount > 0) {
				const summary = result.data || {}
				const snapshot = summary.snapshot || {}
				if (Number(summary.total_event_payload) !== expectedBottleCount ||
					Number(summary.enqueued_total) + Number(summary.duplicate_total) !== expectedBottleCount ||
					Number(summary.missing_bottle_total) !== 0 || Number(snapshot.missing_total) !== 0 ||
					Number(snapshot.enqueued_total) + Number(snapshot.duplicate_total) !== expectedBottleCount) {
					throw new Error('监管事件或快照尚未完整入队，后台将重试')
				}
			}
			return ''
		}
		const warning = normalizeString(result.msg) || '监管同步入队失败'
		await recordLog(
			user,
			logAction || 'filling_reg_enqueue_failed',
			{ reg_action: normalizedAction, warning },
			requestId
		)
		return warning
	} catch (err) {
		const warning = normalizeString(err && err.message) || '监管同步入队失败'
		await recordLog(
			user,
			logAction || 'filling_reg_enqueue_failed',
			{ reg_action: normalizedAction, warning },
			requestId
		)
		return warning
	}
}

async function listV1(user, data) {
	void user
	const filterResult = buildListWhereByFilter(data)
	if (!filterResult.ok) return { code: 400, msg: filterResult.msg || '筛选参数无效' }
	const saleState = normalizeSaleStateFilter(filterResult.filters.sale_state, '')
	const exportMode = toBoolean(data.for_export ?? data.forExport ?? data.exporting, false)
	const pageSizeCap = saleState === 'filled_unsold' && exportMode ? FILLED_UNSOLD_SCAN_LIMIT : 200
	const page = Math.max(Number(data.page || 1) || 1, 1)
	const pageSize = Math.min(
		Math.max(Number(data.pageSize ?? data.limit ?? 50) || 50, 1),
		pageSizeCap
	)
	const where = filterResult.where

	if (saleState === 'filled_unsold') {
		const cutoffDay = normalizeFillingDate(filterResult.filters.dateEnd, Date.now())
		const candidateWhere = filterResult.filters.dateEnd ? where : mergeWhere(where, { date: dbCmd.lte(cutoffDay) })
		const allRowsRes = await fetchFillingsRowsByWhere(candidateWhere, { limit: FILLED_UNSOLD_SCAN_LIMIT })
		if (!allRowsRes.ok) return { code: 400, msg: allRowsRes.msg || '筛选范围过大' }
		const filtered = await filterFilledUnsoldRows(allRowsRes.data || [], { cutoffDay })
		const filledUnsoldRows = filtered.rows || []
		filledUnsoldRows.sort(compareFillRowDesc)
		const total = filledUnsoldRows.length
		const start = Math.max((page - 1) * pageSize, 0)
		const pageRowsRaw = exportMode ? filledUnsoldRows : filledUnsoldRows.slice(start, start + pageSize)
		const pageRows = pageRowsRaw.map((row) => normalizeFillingRow(row))
		const withRemark = countRowsWithRemark(filledUnsoldRows)
		const recordTypeSummary = buildRecordTypeSummaryByRows(filledUnsoldRows)
		return {
			code: 0,
			data: pageRows,
			total,
			paging: {
				page,
				pageSize: exportMode ? pageRows.length : pageSize,
				total,
				hasMore: exportMode ? false : page * pageSize < total
			},
			summary: {
				total,
				with_remark: withRemark,
				without_remark: Math.max(total - withRemark, 0),
				normal_fill_count: Number(recordTypeSummary.normal_fill_count || 0),
				truck_out_agent_sale_count: Number(recordTypeSummary.truck_out_agent_sale_count || 0),
				truck_out_no_sale_count: Number(recordTypeSummary.truck_out_no_sale_count || 0),
				normal_fill_weight: Number(recordTypeSummary.normal_fill_weight || 0),
				truck_out_agent_sale_weight: Number(recordTypeSummary.truck_out_agent_sale_weight || 0),
				truck_out_no_sale_weight: Number(recordTypeSummary.truck_out_no_sale_weight || 0),
				record_type_summary_scope: 'filter',
				filled_unsold_debug: filtered.debug || {}
			}
		}
	}

	const res = data.summary_only === true ? { data: [] } : await fillings
		.where(where)
		.orderBy('date', 'desc')
		.orderBy('created_at', 'desc')
		.skip((page - 1) * pageSize)
		.limit(pageSize)
		.get()

	const totalRes = await fillings.where(where).count()
	const total = Number(totalRes.total || 0)
	const hasMore = page * pageSize < total

	if (data.include_summary === false) return { code: 0, data: (res.data || []).map(normalizeFillingRow), total, paging: { page, pageSize, total, hasMore }, summary: null }

	const withRemarkRes = await fillings.where(mergeWhere(where, { remark: dbCmd.neq('') })).count()
	const withRemark = Number(withRemarkRes.total || 0)
	const rows = Array.isArray(res.data) ? res.data.map((row) => normalizeFillingRow(row)) : []
	const recordTypeSummaryRes = await buildRecordTypeSummaryByWhere(where)
	if (!recordTypeSummaryRes.ok) return { code: 400, msg: recordTypeSummaryRes.msg || '灌装统计范围过大' }
	const recordTypeSummary = recordTypeSummaryRes.data || createRecordTypeSummary()

	return {
		code: 0,
		data: rows,
		total,
		paging: {
			page,
			pageSize,
			total,
			hasMore
		},
		summary: {
			total,
			with_remark: withRemark,
			without_remark: Math.max(total - withRemark, 0),
			normal_fill_count: Number(recordTypeSummary.normal_fill_count || 0),
			truck_out_agent_sale_count: Number(recordTypeSummary.truck_out_agent_sale_count || 0),
			truck_out_no_sale_count: Number(recordTypeSummary.truck_out_no_sale_count || 0),
			normal_fill_weight: Number(recordTypeSummary.normal_fill_weight || 0),
			truck_out_agent_sale_weight: Number(recordTypeSummary.truck_out_agent_sale_weight || 0),
			truck_out_no_sale_weight: Number(recordTypeSummary.truck_out_no_sale_weight || 0),
			record_type_summary_scope: 'filter'
		}
	}
}

async function getV1(user, data) {
	void user
	const id = normalizeString(data._id || data.id)
	if (!id) return { code: 400, msg: '缺少记录 ID' }
	const res = await fillings.doc(id).get()
	const doc = (res.data && res.data[0]) || null
	if (!doc) return { code: 404, msg: '记录不存在' }
	return { code: 0, data: normalizeFillingRow(doc) }
}

async function resolveFillWeightV1(user, data) {
	void user
	const recordType = normalizeRecordType(data.record_type || data.recordType, DEFAULT_RECORD_TYPE)
	if (!recordType) return { code: 400, msg: '作业类型无效' }
	if (recordType === 'truck_out_no_sale') {
		return { code: 400, msg: '车辆燃气补给不支持按灌后总重推导，请改为直接录净重' }
	}
	const inventoryLinked = isInventoryLinkedRecordType(recordType)
	const bottleNo = normalizeBottleNo(data.bottle_no || data.bottleNo || data.identifier)
	if (!bottleNo) return { code: 400, msg: buildDerivedIdentifierRequiredMessage(recordType) }
	if (inventoryLinked) {
		const archiveState = await getBottleArchiveStateByBottleNo(bottleNo)
		const archiveError = getBottleArchiveErrorMessage(archiveState)
		if (archiveError) return { code: 400, msg: archiveError }
	}
	const resolved = await resolveDerivedFillWeight({
		date: data.date,
		record_type: recordType,
		bottle_no: bottleNo,
		after_fill_total_weight: data.after_fill_total_weight ?? data.afterFillTotalWeight
	})
	if (!resolved.ok) return { code: 400, msg: resolved.msg || '推导失败' }
	return { code: 0, msg: 'ok', data: resolved.data }
}

async function hasDuplicateFillingByDateBottle(date, bottleNo, excludeId = '') {
	const normalizedDate = normalizeString(date)
	const normalizedBottleNo = normalizeBottleNo(bottleNo)
	const normalizedExcludeId = normalizeString(excludeId)
	if (!normalizedDate || !normalizedBottleNo) return false
	const res = await fillings
		.where({ date: normalizedDate, bottle_no: normalizedBottleNo })
		.field({ _id: true })
		.limit(5)
		.get()
	const rows = Array.isArray(res.data) ? res.data : []
	if (!normalizedExcludeId) return rows.length > 0
	return rows.some((row) => normalizeString(row && row._id) !== normalizedExcludeId)
}

function getBottleArchiveErrorMessage(state) {
	if (!state || !state.exists) return '钢瓶档案不存在，请先建档'
	if (!state.is_active) return '钢瓶档案未启用，不能灌装'
	return ''
}

function buildBottleRequiredMessage(recordType) {
	if (recordType === 'truck_out_agent_sale') return '代理销售必须填写瓶号'
	return '常规灌装必须填写瓶号'
}

function normalizeMovementEventType(value) {
	const text = normalizeString(value)
	if (text === 'back' || text === 'fill' || text === 'out' || text === 'adjust') return text
	return ''
}

function compareMovementEventAsc(a, b) {
	return flowRules.compareEvents(a, b)
}

function listEffectiveMovementEvents(events) {
	return flowRules.effectiveEvents(events)
}

function hasSameDayBackOutWithoutFill(events) {
	return flowRules.hasSameDayBackOutWithoutFill(events)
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
	return flowRules.businessDayOrder(events, { pending: Boolean(state?.pendingSameDayBackOut?.length), hasBack: Boolean(state?.activeBackEvent), lastWasOut: state?.lastEffectiveType === 'out' })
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

	const pendingQueue = Array.isArray(state.pendingSameDayBackOut) ? state.pendingSameDayBackOut : []
	const pendingLatest = pendingQueue.length ? pendingQueue[pendingQueue.length - 1] : null
	return {
		last_effective_type: normalizeMovementEventType(state.lastEffectiveType),
		last_effective_event: state.lastEffectiveEvent || null,
		active_back_event: state.activeBackEvent || null,
		has_pending_same_day_back_out: pendingQueue.length > 0,
		pending_same_day_back_out_latest: pendingLatest || null
	}
}

async function fetchBottleMovementRowsByBottleNos(bottleNos = [], { dateEnd = '', excludeFillingId = '' } = {}) {
	const normalized = Array.from(new Set((bottleNos || []).map(normalizeBottleNo).filter(Boolean)))
	const result = []
	try {
		// Read the complete batch before deriving any warning or updating any bottle.
		// Unique-key pagination and count checks prevent truncated history from becoming a state.
		for (let i = 0; i < normalized.length; i += 200) {
			const where = { bottle_no: dbCmd.in(normalized.slice(i, i + 200)) }
			if (dateEnd) where.date = dbCmd.lte(dateEnd)
			const rows = await readComplete(movements, where, {
				command: dbCmd, source: 'bottle_history',
				field: { bottle_no: true, type: true, date: true, event_day: true, event_at: true,
					type_order: true, source_type: true, source_id: true, customer_id: true,
					customer_name: true, created_at: true, updated_at: true }
			})
			result.push(...rows.filter((row) => !(normalizeString(excludeFillingId)
				&& row.source_type === 'filling' && row.source_id === normalizeString(excludeFillingId))))
		}
		return result
	} catch (cause) {
		const error = new Error('流转核查未完成，请重新预览后再提交')
		error.code = 'BOTTLE_FLOW_HISTORY_INCOMPLETE'
		error.details = { read_complete: false, reason: cause.details?.reason || 'query_failed' }
		throw error
	}
}

function buildBottleFlowStateMap(rows = [], bottleNos = []) {
	const grouped = new Map()
	;(bottleNos || []).forEach((item) => {
		const bottleNo = normalizeBottleNo(item)
		if (bottleNo && !grouped.has(bottleNo)) grouped.set(bottleNo, [])
	})
	;(rows || []).forEach((row) => {
		const bottleNo = normalizeBottleNo(row && row.bottle_no)
		if (!bottleNo) return
		if (!grouped.has(bottleNo)) grouped.set(bottleNo, [])
		grouped.get(bottleNo).push(row)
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
	const bottleNo = normalizeBottleNo(value)
	return Boolean(bottleNo && bottleNo !== '000' && !/^TRUCK-/.test(bottleNo))
}

async function fetchBottleDocsByBottleNos(bottleNos = []) {
	const normalized = Array.from(
		new Set((bottleNos || []).map((item) => normalizeBottleNo(item)).filter((item) => shouldSyncBottleCurrentStatus(item)))
	)
	if (!normalized.length) return []
	const out = []
	for (let i = 0; i < normalized.length; i += 200) {
		const chunk = normalized.slice(i, i + 200)
		const res = await bottles
			.where({ bottle_no: dbCmd.in(chunk) })
			.field({
				_id: true, updated_at: true,
				bottle_no: true,
				status: true,
				current_customer_id: true,
				current_customer_name: true
			})
			.limit(chunk.length)
			.get()
		out.push(...(res.data || []))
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

async function syncBottleCurrentStatusByBottleNos(bottleNos = []) {
	const total = { target_total: 0, updated_total: 0, skipped_pending_total: 0 }
	for (const bottleNo of [...new Set(bottleNos.map(normalizeBottleNo).filter(Boolean))].sort()) {
		const locks = db.collection('crm_bottle_scan_locks')
		const id = `projection_${crypto.createHash('sha256').update(bottleNo).digest('hex').slice(0, 40)}`
		const lease = crypto.randomBytes(16).toString('hex')
		let acquired = false
		try {
			await locks.add({ _id: id, lease_id: lease, lease_until: Date.now() + 120000 })
			acquired = true
		} catch (_) {
			const result = await locks.where({ _id: id, lease_until: dbCmd.lte(Date.now()) }).update({ lease_id: lease, lease_until: Date.now() + 120000 })
			acquired = Boolean(result.updated)
		}
		if (!acquired) throw new Error('该瓶当前位置正在同步，稍后自动重试')
		try {
			const result = await syncBottleCurrentStatusUnlocked([bottleNo])
			for (const key of Object.keys(total)) total[key] += result[key] || 0
		} finally {
			await locks.where({ _id: id, lease_id: lease }).update({ lease_until: 0, lease_id: '' })
		}
	}
	return total
}

async function syncBottleCurrentStatusUnlocked(bottleNos = []) {
	const targetDocs = await fetchBottleDocsByBottleNos(bottleNos)
	if (!targetDocs.length) {
		return { target_total: 0, updated_total: 0, skipped_pending_total: 0 }
	}
	const targetBottleNos = targetDocs.map((item) => normalizeBottleNo(item && item.bottle_no)).filter(Boolean)
	let movementRows
	try {
		movementRows = await fetchBottleMovementRowsByBottleNos(targetBottleNos)
	} catch (error) {
		if (error.code === 'BOTTLE_FLOW_HISTORY_INCOMPLETE') {
			error.message = '灌装变更已保存，但钢瓶状态核查未完成，请勿重复提交，请刷新后核对'
			error.details = { ...error.details, source_saved: true }
		}
		throw error
	}
	const stateMap = buildBottleFlowStateMap(movementRows, targetBottleNos)
	await stock.clarifyStates(rawDb, stateMap, movementRows, targetBottleNos)
	let updatedTotal = 0
	let skippedPendingTotal = 0
	for (let i = 0; i < targetDocs.length; i += 1) {
		const doc = targetDocs[i]
		const bottleNo = normalizeBottleNo(doc && doc.bottle_no)
		if (!bottleNo) continue
		const expected = buildExpectedBottleCurrentState(stateMap.get(bottleNo) || null)
		if (expected.skip_reason === 'pending_same_day_back_out') {
			skippedPendingTotal += 1
			continue
		}
		const nextStatus = normalizeBottleCurrentStatus(expected && expected.status) || 'unknown'
		const nextCustomerId = normalizeString(expected && expected.current_customer_id) || null
		const nextCustomerName = normalizeString(expected && expected.current_customer_name)
		const currentStatus = normalizeBottleCurrentStatus(doc && doc.status) || 'unknown'
		const currentCustomerId = normalizeString(doc && doc.current_customer_id) || null
		const currentCustomerName = normalizeString(doc && doc.current_customer_name)
		if (
			currentStatus === nextStatus &&
			currentCustomerId === nextCustomerId &&
			currentCustomerName === nextCustomerName
		) {
			continue
		}
		const write = await bottles.where({_id:doc._id, updated_at:doc.updated_at === undefined ? dbCmd.exists(false) : doc.updated_at}).update({
			status: nextStatus,
			current_customer_id: nextCustomerId,
			current_customer_name: nextCustomerName,
			updated_at: Math.max(Date.now(),Number(doc.updated_at || 0) + 1)
		})
		if (write.updated !== 1) throw Error('钢瓶档案已变化，请刷新后核对')
		updatedTotal += 1
	}
	return {
		target_total: targetDocs.length,
		updated_total: updatedTotal,
		skipped_pending_total: skippedPendingTotal
	}
}

function getBottleFlowWarningOutEvent(state) {
	if (!state || typeof state !== 'object') return null
	if (state.has_pending_same_day_back_out) {
		return state.pending_same_day_back_out_latest && state.pending_same_day_back_out_latest.out
			? state.pending_same_day_back_out_latest.out
			: null
	}
	if (normalizeMovementEventType(state.last_effective_type) !== 'out') return null
	return state.last_effective_event || null
}

function buildFillingBottleFlowWarningReason(state) {
	const outEvent = getBottleFlowWarningOutEvent(state)
	const lastOutDate = normalizeFillingDate((outEvent && (outEvent.date || outEvent.event_day)) || '')
	const lastOutCustomerName = normalizeString(outEvent && outEvent.customer_name)
	if (state && state.has_pending_same_day_back_out) {
		if (lastOutDate && lastOutCustomerName) return `${lastOutDate}出瓶至"${lastOutCustomerName}"后，同日存在回瓶/出瓶待确认，请检查`
		if (lastOutDate) return `${lastOutDate}同日存在回瓶/出瓶待确认，请检查`
		return '同日存在回瓶/出瓶待确认，请检查'
	}
	if (lastOutDate && lastOutCustomerName) return `${lastOutDate}出瓶至"${lastOutCustomerName}"，未回瓶，请检查`
	if (lastOutDate) return `${lastOutDate}已出瓶且未回瓶，请检查`
	if (lastOutCustomerName) return `最近出瓶至"${lastOutCustomerName}"后未回瓶，请检查`
	return '最近状态仍为出瓶，未回瓶，请检查'
}

function buildFillingBottleFlowWarningItem(bottleNo, state) {
	const normalizedBottleNo = normalizeBottleNo(bottleNo)
	if (!normalizedBottleNo || !state) return null
	const outEvent = getBottleFlowWarningOutEvent(state)
	return {
		bottle_no: normalizedBottleNo,
		last_out_date: normalizeFillingDate((outEvent && (outEvent.date || outEvent.event_day)) || ''),
		last_out_customer_name: normalizeString(outEvent && outEvent.customer_name),
		status_code: state.has_pending_same_day_back_out ? 'waiting_next_action' : 'out',
		reason: buildFillingBottleFlowWarningReason(state)
	}
}

function buildFillingBottleFlowWarningSummaryText(warningItems = []) {
	const total = Array.isArray(warningItems) ? warningItems.length : 0
	if (!total) return ''
	const pendingCount = warningItems.filter((item) => normalizeString(item && item.status_code) === 'waiting_next_action').length
	const outCount = total - pendingCount
	if (pendingCount > 0) {
		return `发现 ${total} 条灌装流转预警：未回瓶 ${outCount} 条，待确认 ${pendingCount} 条。`
	}
	return `发现 ${total} 条灌装流转预警，请核对瓶号。`
}

function buildFillingBottleFlowWarningResponse(warningItems = []) {
	const summaryText = buildFillingBottleFlowWarningSummaryText(warningItems)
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

async function collectFillingBottleFlowWarnings({ date, bottleNos = [], excludeFillingId = '' } = {}) {
	const normalizedDate = normalizeFillingDate(date)
	const normalizedBottleNos = Array.from(new Set((bottleNos || []).map((item) => normalizeBottleNo(item)).filter(Boolean)))
	if (!normalizedDate || !normalizedBottleNos.length) return []
	const movementRows = await fetchBottleMovementRowsByBottleNos(normalizedBottleNos, {
		dateEnd: normalizedDate,
		excludeFillingId
	})
	const stateMap = buildBottleFlowStateMap(movementRows, normalizedBottleNos)
	const warningItems = []
	for (let i = 0; i < normalizedBottleNos.length; i += 1) {
		const bottleNo = normalizedBottleNos[i]
		const state = stateMap.get(bottleNo) || null
		if (!state) continue
		if (state.has_pending_same_day_back_out) {
			const item = buildFillingBottleFlowWarningItem(bottleNo, state)
			if (item) warningItems.push(item)
			continue
		}
		if (normalizeMovementEventType(state.last_effective_type) !== 'out') continue
		const item = buildFillingBottleFlowWarningItem(bottleNo, state)
		if (item) warningItems.push(item)
	}
	return warningItems
}

async function collectFillingBottleFlowWarningsSafely(options = {}) {
	try {
		return { ok: true, data: await collectFillingBottleFlowWarnings(options) }
	} catch (err) {
		console.error('[crm-filling] bottle flow history read incomplete', err)
		return {
			ok: false,
			code: 409,
			error_code: 'BOTTLE_FLOW_HISTORY_INCOMPLETE',
			msg: '瓶流转历史未完整读取，已停止预警判定，请稍后重试',
			data: {
				retryable: true, confirmable: false, read_complete: false,
				warning_kind: BOTTLE_FLOW_WARNING_KIND,
				error_code: normalizeString(err && err.code) || 'BOTTLE_FLOW_HISTORY_INCOMPLETE'
			}
		}
	}
}

async function auditBottleFlowWarningsV1(user, data) {
	void user
	const date = normalizeString(data.date)
	const rawBottleNos = data.bottle_nos || data.bottleNos || []
	const bottleNos = normalizeUniqueBottleNos(Array.isArray(rawBottleNos) ? rawBottleNos : [rawBottleNos])
	if (!isValidDateString(date)) return { code: 400, msg: '核对日期格式无效' }
	if (!bottleNos.length) return { code: 400, msg: '瓶号列表为空' }
	if (bottleNos.length > OPERATOR_BATCH_UPDATE_LIMIT) {
		return { code: 400, msg: `单次最多核对 ${OPERATOR_BATCH_UPDATE_LIMIT} 个瓶号` }
	}
	const result = await collectFillingBottleFlowWarningsSafely({ date, bottleNos })
	if (!result.ok) return result
	const warningItems = result.data || []
	return {
		code: 0,
		msg: 'ok',
		data: {
			date,
			bottle_total: bottleNos.length,
			warning_total: warningItems.length,
			warning_items: warningItems,
			summary_text: buildFillingBottleFlowWarningSummaryText(warningItems)
		}
	}
}

async function getBottleArchiveMapByBottleNos(bottleNos = []) {
	const normalized = Array.from(new Set((bottleNos || []).map((item) => normalizeBottleNo(item)).filter(Boolean)))
	const map = new Map()
	for (let i = 0; i < normalized.length; i += 1) {
		map.set(normalized[i], { exists: false, is_active: false })
	}
	if (!normalized.length) return map

	const chunkSize = 200
	for (let i = 0; i < normalized.length; i += chunkSize) {
		const chunk = normalized.slice(i, i + chunkSize)
		const res = await bottles
			.where({ bottle_no: dbCmd.in(chunk) })
			.field({ bottle_no: true, is_active: true })
			.limit(chunk.length)
			.get()
		const rows = Array.isArray(res.data) ? res.data : []
		for (let j = 0; j < rows.length; j += 1) {
			const row = rows[j]
			const bottleNo = normalizeBottleNo(row && row.bottle_no)
			if (!bottleNo) continue
			map.set(bottleNo, { exists: true, is_active: Boolean(row && row.is_active) })
		}
	}
	return map
}

async function getBottleArchiveStateByBottleNo(bottleNo) {
	const normalizedBottleNo = normalizeBottleNo(bottleNo)
	if (!normalizedBottleNo) return { exists: false, is_active: false }
	const map = await getBottleArchiveMapByBottleNos([normalizedBottleNo])
	return map.get(normalizedBottleNo) || { exists: false, is_active: false }
}

function formatDerivedNumber(value) {
	const num = toNumber(value, null)
	if (!(typeof num === 'number' && Number.isFinite(num))) return ''
	const rounded = roundTo(num, 3)
	if (Number.isInteger(rounded)) return String(rounded)
	return String(rounded).replace(/\.?0+$/, '')
}

function buildDerivedIdentifierRequiredMessage(recordType) {
	if (recordType === 'truck_out_no_sale') return '车辆燃气补给必须填写车牌号'
	if (recordType === 'truck_out_agent_sale') return '代理销售必须填写瓶号'
	return '常规灌装必须填写瓶号'
}

function buildDerivedBasisMissingMessage(recordType, identifier) {
	if (recordType === 'truck_out_no_sale') {
		return `未找到车牌 ${identifier || '-'} 的最近回站总重`
	}
	return `未找到瓶号 ${identifier || '-'} 的最近回瓶总重`
}

function buildDerivedBasisSourceLabel(source) {
	if (source === 'truck_back_gross') return 'truck_back_gross'
	if (source === 'back_tare_plus_net') return 'back_tare_plus_net'
	return 'back_gross'
}

function buildDerivedFillRemark(remark, payload = {}) {
	const suffix = [
		'[derived-fill]',
		'mode=after_fill_total',
		`raw_total=${formatDerivedNumber(payload.after_fill_total_weight) || '-'}`,
		`basis=${buildDerivedBasisSourceLabel(payload.basis_source)}`,
		`basis_value=${formatDerivedNumber(payload.basis_value) || '-'}`,
		`basis_ref=${normalizeString(payload.basis_ref) || '-'}`,
		`basis_date=${normalizeString(payload.basis_date) || '-'}`,
		`derived=${formatDerivedNumber(payload.derived_fill_weight) || '-'}`
	].join(' ')
	const baseRemark = normalizeString(remark)
	return baseRemark ? `${baseRemark} ${suffix}` : suffix
}

function resolveBackItemBasis(row = {}) {
	if (row.deferred_back_weigh === true) {
		const gross = toNumber(row.station_back_gross, null)
		return row.station_back_weigh_status === 'completed' && gross > 0
			? { value: roundTo(gross, 3), source: 'station_back_gross', sampledAt: row.station_back_sampled_at, operationId: row.station_back_operation_id }
			: { pending: true, source: 'deferred_back_pending' }
	}
	const gross = toNumber(row && row.gross, null)
	if (typeof gross === 'number' && Number.isFinite(gross) && gross > 0) {
		return { value: roundTo(gross, 3), source: 'back_gross' }
	}
	const tare = toNumber(row && row.tare, null)
	const net = toNumber(row && row.net, null)
	if (
		typeof tare === 'number'
		&& Number.isFinite(tare)
		&& tare >= 0
		&& typeof net === 'number'
		&& Number.isFinite(net)
		&& net >= 0
	) {
		const total = roundTo(tare + net, 3)
		if (total > 0) return { value: total, source: 'back_tare_plus_net' }
	}
	return null
}

async function findLatestBackBasisByBottleNo(bottleNo, date) {
	const normalizedBottleNo = normalizeBottleNo(bottleNo)
	const normalizedDate = normalizeFillingDate(date)
	if (!normalizedBottleNo || !normalizedDate) return null
	const basisByMovement = await findLatestBackBasisByBottleNoFromMovements(normalizedBottleNo, normalizedDate)
	if (basisByMovement) return basisByMovement
	return findLatestBackBasisInBottleHistory(normalizedBottleNo, normalizedDate)
}

async function fetchSaleDocsByIds(saleIds = []) {
	const normalizedIds = []
	const seen = new Set()
	for (let i = 0; i < saleIds.length; i += 1) {
		const id = normalizeString(saleIds[i])
		if (!id || seen.has(id)) continue
		seen.add(id)
		normalizedIds.push(id)
	}
	if (!normalizedIds.length) return new Map()
	const map = new Map()
	const chunkSize = 100
	for (let i = 0; i < normalizedIds.length; i += chunkSize) {
		const chunk = normalizedIds.slice(i, i + chunkSize)
		const res = await sales
			.where({ _id: dbCmd.in(chunk) })
			.field({ _id: true, date: true, updated_at: true, created_at: true, back_items: true })
			.limit(chunk.length)
			.get()
		const rows = Array.isArray(res.data) ? res.data : []
		for (let j = 0; j < rows.length; j += 1) {
			const row = rows[j] || {}
			const id = normalizeString(row._id)
			if (!id) continue
			map.set(id, row)
		}
	}
	return map
}

function pickBasisFromSaleDocByBottleNo(saleDoc = {}, normalizedBottleNo = '', fillingDate = '') {
	// Re-check the source sale, not only its movement: a sale date edit can make
	// this return ineligible before the associated movement has been updated.
	const saleDate = normalizeFillingDate(saleDoc.date)
	if (fillingDate && (!saleDate || saleDate > fillingDate)) return null
	const backItems = Array.isArray(saleDoc.back_items) ? saleDoc.back_items : []
	for (let i = 0; i < backItems.length; i += 1) {
		const item = backItems[i] || {}
		if (normalizeBottleNo(item.bottle_no) !== normalizedBottleNo) continue
		const basis = resolveBackItemBasis(item)
		if (!basis) continue
		return {
			...basis,
			returnAt: Number(item.added_at || saleDoc.created_at || 0),
			ref: normalizeString(saleDoc._id),
			date: normalizeString(saleDoc.date),
			generation: Math.max(Number(saleDoc.updated_at || 0), Number(saleDoc.created_at || 0))
		}
	}
	return null
}

async function findLatestBackBasisByBottleNoFromMovements(normalizedBottleNo, normalizedDate) {
	const res = await movements
		.where({
			type: 'back',
			source_type: 'sale',
			bottle_no: normalizedBottleNo,
			date: dbCmd.lte(normalizedDate)
		})
		.field({ source_id: true, date: true, updated_at: true, created_at: true })
		.orderBy('date', 'desc')
		.orderBy('updated_at', 'desc')
		.orderBy('created_at', 'desc')
		.limit(200)
		.get()
	const movementRows = Array.isArray(res.data) ? res.data : []
	if (!movementRows.length) return null
	const movementBySource = new Map()
	for (let i = 0; i < movementRows.length; i += 1) {
		const sourceId = normalizeString((movementRows[i] || {}).source_id)
		if (!sourceId || movementBySource.has(sourceId)) continue
		movementBySource.set(sourceId, movementRows[i])
	}
	if (!movementBySource.size) return null
	const sourceIds = [...movementBySource.keys()]
	const saleMap = await fetchSaleDocsByIds(sourceIds)
	if (movementRows.length >= 200 || saleMap.size !== sourceIds.length) return null
	const candidates = []
	for (const id of sourceIds) {
		const basis = pickBasisFromSaleDocByBottleNo(saleMap.get(id), normalizedBottleNo, normalizedDate)
		if (!basis) continue
		const mv = movementBySource.get(id)
		candidates.push({ ...basis, generation: Math.max(basis.generation, Number(mv.updated_at || 0), Number(mv.created_at || 0)) })
	}
	return candidates.sort(compareBackBasis)[0] || null
}

function compareBackBasis(a,b) {
	return b.date.localeCompare(a.date) || b.returnAt - a.returnAt || Number(!!b.pending) - Number(!!a.pending)
}

async function findLatestBackBasisInBottleHistory(normalizedBottleNo, normalizedDate) {
	const rows = await readBottleSales(db, dbCmd, normalizedBottleNo, Date.now() + 45000)
	return rows.map(row => pickBasisFromSaleDocByBottleNo(row, normalizedBottleNo, normalizedDate))
		.filter(Boolean).sort(compareBackBasis)[0] || null
}

async function findLatestTruckBackBasisByTruckNo(truckNo, date) {
	const truckNoCandidates = buildTruckNoCandidates(truckNo)
	const normalizedDate = normalizeFillingDate(date)
	if (!truckNoCandidates.length || !normalizedDate) return null
	const truckNoWhere = truckNoCandidates.length === 1 ? truckNoCandidates[0] : dbCmd.in(truckNoCandidates)
	const res = await sales
		.where({
			biz_mode: 'truck',
			truck_no: truckNoWhere,
			date: dbCmd.lte(normalizedDate)
		})
		.field({ _id: true, date: true, updated_at: true, created_at: true, truck_back_gross: true })
		.orderBy('date', 'desc')
		.orderBy('updated_at', 'desc')
		.orderBy('created_at', 'desc')
		.limit(100)
		.get()
	const rows = Array.isArray(res.data) ? res.data : []
	for (let i = 0; i < rows.length; i += 1) {
		const saleDoc = rows[i] || {}
		const gross = toNumber(saleDoc.truck_back_gross, null)
		if (!(typeof gross === 'number' && Number.isFinite(gross) && gross > 0)) continue
		return {
			value: roundTo(gross, 3),
			source: 'truck_back_gross',
			ref: normalizeString(saleDoc._id),
			date: normalizeString(saleDoc.date)
		}
	}
	return null
}

async function resolveDerivedFillWeight(data = {}) {
	const date = normalizeFillingDate(data.date)
	if (!date) return { ok: false, msg: '灌装日期格式无效' }
	const recordType = normalizeRecordType(data.record_type || data.recordType, DEFAULT_RECORD_TYPE)
	if (!recordType) return { ok: false, msg: '作业类型无效' }
	const identifier = normalizeBottleNo(data.bottle_no || data.bottleNo || data.identifier)
	if (!identifier) {
		return { ok: false, msg: buildDerivedIdentifierRequiredMessage(recordType) }
	}
	const afterFillTotalWeight = toNumber(data.after_fill_total_weight ?? data.afterFillTotalWeight, null)
	if (!(typeof afterFillTotalWeight === 'number' && Number.isFinite(afterFillTotalWeight) && afterFillTotalWeight > 0)) {
		return { ok: false, msg: '灌后总重必填且大于 0' }
	}

	let basis = null
	if (recordType === 'truck_out_no_sale') {
		basis = await findLatestTruckBackBasisByTruckNo(identifier, date)
	} else {
		basis = await findLatestBackBasisByBottleNo(identifier, date)
	}
	if (basis?.pending) return { ok: false, msg: '本轮延期回瓶待回站补称' }
	if (!basis) {
		return { ok: false, msg: buildDerivedBasisMissingMessage(recordType, identifier) }
	}

	const derivedFillWeight = roundTo(afterFillTotalWeight - basis.value, 3)
	if (!(derivedFillWeight > 0)) {
		return { ok: false, msg: '根据灌后总重和命中依据推导出的净重必须大于 0' }
	}

	return {
		ok: true,
		data: {
			date,
			record_type: recordType,
			bottle_no: identifier,
			after_fill_total_weight: roundTo(afterFillTotalWeight, 3),
			basis_value: basis.value,
			basis_source: basis.source,
			basis_ref: basis.ref,
			basis_date: basis.date,
			derived_fill_weight: derivedFillWeight
		}
	}
}

function buildStartScaleFillRemark(remark, payload = {}) {
	const suffix = [
		'[scale-fill]',
		'mode=after_fill_total',
		`weight_start=${formatDerivedNumber(payload.weight_start) || '-'}`,
		`weight_end=${formatDerivedNumber(payload.weight_end) || '-'}`,
		`fill=${formatDerivedNumber(payload.fill_weight) || '-'}`,
		`basis=${buildDerivedBasisSourceLabel(payload.basis_source)}`,
		`basis_value=${formatDerivedNumber(payload.basis_value) || '-'}`,
		`basis_ref=${normalizeString(payload.basis_ref) || '-'}`,
		`basis_date=${normalizeString(payload.basis_date) || '-'}`,
		`start_loss=${formatDerivedNumber(payload.start_loss_weight) || '-'}`,
		`status=${normalizeString(payload.loss_match_status) || 'pending'}`
	].join(' ')
	const baseRemark = normalizeString(remark)
	return baseRemark ? `${baseRemark} ${suffix}` : suffix
}

function resolveStartLossWeightFromFillingDoc(fillingDoc = {}, basis = null) {
	if (!basis) return null
	const weightStart = toNumber(fillingDoc && fillingDoc.weight_start, null)
	const basisValue = toNumber(basis && basis.value, null)
	if (!(typeof weightStart === 'number' && Number.isFinite(weightStart) && weightStart > 0)) return null
	if (!(typeof basisValue === 'number' && Number.isFinite(basisValue) && basisValue > 0)) return null
	return roundTo(basisValue - weightStart, 3)
}

async function removeFillingStartLossAdjustments(fillingId) {
	const normalizedId = normalizeString(fillingId)
	if (!normalizedId) return
	await movements
		.where({
			source_type: 'manual_fix',
			source_id: normalizedId,
			adjust_reason: FILLING_START_LOSS_ADJUST_REASON
		})
		.remove()
}

function buildFillingStartLossAdjustDoc({ fillingDoc = {}, basis = null, lossWeight = 0, now = Date.now(), user = null } = {}) {
	const fillingId = normalizeString(fillingDoc && fillingDoc._id)
	const bottleNo = normalizeBottleNo(fillingDoc && fillingDoc.bottle_no)
	const date = normalizeFillingDate(fillingDoc && fillingDoc.date, fillingDoc && fillingDoc.created_at)
	if (!fillingId || !bottleNo || !date) return null
	const weightStart = toNumber(fillingDoc && fillingDoc.weight_start, null)
	if (!(typeof weightStart === 'number' && Number.isFinite(weightStart) && weightStart > 0)) return null
	const loss = roundTo(lossWeight, 3)
	if (!Number.isFinite(loss) || loss === 0) return null
	const resultText = loss > 0 ? '损耗' : '胀重'
	return {
		bottle_no: bottleNo,
		type: 'adjust',
		date,
		event_day: normalizeEventDay(date, now),
		event_at: parseEventAt(fillingDoc.filling_time || date, now),
		type_order: 21,
		source_type: 'manual_fix',
		source_id: fillingId,
		customer_id: null,
		customer_name: '',
		net_weight: null,
		loss_weight: loss,
		adjust_reason: FILLING_START_LOSS_ADJUST_REASON,
		note: `灌装上秤差值${resultText}：${basis?.source === 'confirmed_previous_fill_end' ? '人工确认上次灌完重量' : '最近回瓶重量'}${formatDerivedNumber(basis && basis.value) || '-'}kg - 瓶子上秤重量${formatDerivedNumber(weightStart) || '-'}kg = ${formatDerivedNumber(loss) || '0'}kg`,
		context: {
			source: 'filling_start_weight',
			filling_id: fillingId,
			weight_start: roundTo(weightStart, 3),
			weight_end: toNumber(fillingDoc && fillingDoc.weight_end, null),
			fill_weight: toNumber(fillingDoc && fillingDoc.fill_weight, null),
			basis_value: basis ? basis.value : null,
			basis_source: basis ? basis.source : '',
			basis_ref: basis ? basis.ref : '',
			basis_date: basis ? basis.date : '',
			basis_generation: basis ? (basis.generation || 0) : 0,
			filling_generation: Math.max(Number(fillingDoc.updated_at || 0), Number(fillingDoc.created_at || 0))
		},
		created_at: now,
		created_by: user?._id || fillingDoc.created_by || null,
		created_by_name: user?.username || fillingDoc.created_by_name || ''
	}
}

// `ctx` is a per-call cache; anomaly approvals for one bottle are read once per call
// instead of once per filling. Never share it across calls.
async function findConfirmedStartLossBasis(fillingDoc, ctx = null) {
	const load = () => readComplete(db.collection('crm_bottle_anomalies'), { bottle_no: fillingDoc.bottle_no,
		anomaly_type: 'continuous_fill' }, { command: dbCmd, source: 'confirmed_start_loss' })
	let rows
	if (ctx) {
		if (!ctx.anomalies) ctx.anomalies = new Map()
		if (!ctx.anomalies.has(fillingDoc.bottle_no)) {
			// A failed read is not cached: the next filling retries it.
			ctx.anomalies.set(fillingDoc.bottle_no, load().catch((error) => { ctx.anomalies.delete(fillingDoc.bottle_no); throw error }))
		}
		rows = await ctx.anomalies.get(fillingDoc.bottle_no)
	} else rows = await load()
	const approvalRows = rows.filter(row => row.context?.confirmed_fill_loss?.facts?.next?.id === fillingDoc._id)
	if (!approvalRows.length) return null
	const history = await readComplete(movements, { bottle_no: fillingDoc.bottle_no }, { command: dbCmd, source: 'confirmed_start_loss_history' })
	for (const row of approvalRows) {
		const evidence = await confirmedFillLoss.validApproval(db, row, history)
		if (evidence) return { value: evidence.previous.weight_end, source: 'confirmed_previous_fill_end',
			ref: evidence.previous._id, date: evidence.previous.date }
	}
	throw Object.assign(new Error('人工确认的灌装损耗依据已变化，请复核后再同步'), { code: 'CONFIRMED_BASIS_CHANGED' })
}

// One derived start-loss adjustment per filling, under a deterministic ID.
function startLossAdjustId(fillingId) {
	return `fsl_${crypto.createHash('sha256').update(`filling-start-loss|${fillingId}`).digest('hex').slice(0, 32)}`
}

const START_LOSS_COMPARE_FIELDS = ['bottle_no', 'type', 'date', 'event_day', 'event_at', 'type_order', 'source_type',
	'source_id', 'customer_id', 'customer_name', 'net_weight', 'loss_weight', 'adjust_reason', 'note']
const START_LOSS_CONTEXT_FIELDS = ['source', 'filling_id', 'weight_start', 'weight_end', 'fill_weight', 'basis_value',
	'basis_source', 'basis_ref', 'basis_date']

function sameStartLossAdjustment(existing = {}, desired = {}) {
	const same = (a, b) => (a == null && b == null) || a === b
	if (!START_LOSS_COMPARE_FIELDS.every((key) => same(existing[key], desired[key]))) return false
	const left = existing.context || {}
	const right = desired.context || {}
	return START_LOSS_CONTEXT_FIELDS.every((key) => same(left[key], right[key]))
}

// Converge the stored adjustment(s) of one filling to `desired` (null = none).
// Unchanged derivations write nothing. Otherwise removal and creation commit in one
// transaction: a failed write leaves the previous adjustment in place, and two
// concurrent writers collide on the deterministic ID or the removal count instead
// of both appending.
async function writeFillingStartLossAdjustment(fillingId, desired, guard = null) {
	if (!desired) {
		// Deletion path: must be guarded the same way as the write path to prevent
		// a stale zero-diff computation from removing a newer correct adjustment.
		if (!guard) {
			const removed = await movements
				.where({ source_type: 'manual_fix', source_id: fillingId, adjust_reason: FILLING_START_LOSS_ADJUST_REASON })
				.remove()
			const count = Number(removed && removed.deleted) || 0
			return { write: count ? 'removed' : 'unchanged', docs_removed: count, docs_created: 0 }
		}
		const deadline = createTxDeadlineMs()
		const tx = await db.startTransaction()
		let existingInTx = []
		try {
			const collection = tx.collection('crm_bottle_movements')
			existingInTx = (await collection
				.where({ source_type: 'manual_fix', source_id: fillingId, adjust_reason: FILLING_START_LOSS_ADJUST_REASON })
				.limit(50).get()).data || []
			if (existingInTx.length > 0) {
				// Same three guards as write path: filling version, then basis.
				const fillingsCollection = tx.collection('crm_fillings')
				const currentFilling = (await fillingsCollection.doc(fillingId).get()).data || []
				const fillingInDb = Array.isArray(currentFilling) ? currentFilling[0] : currentFilling
				if (fillingInDb) {
					const dbFillingGen = Math.max(Number(fillingInDb.updated_at || 0), Number(fillingInDb.created_at || 0))
					if (dbFillingGen > guard.fillingGen) {
						assertTxWithinBudget(deadline, '上秤差')
						await tx.commit()
						return { write: 'unchanged', docs_removed: 0, docs_created: 0, stale: true, reason: 'filling_input_stale' }
					}
				}
				const existingFillingGen = Number(existingInTx[0].context?.filling_generation || 0)
				// The source filling is authoritative. Derived metadata can itself be
				// corrupt (for example a copied adjustment) and must not block repair
				// when the transaction has confirmed this input is still current.
				if (!fillingInDb && existingFillingGen > guard.fillingGen) {
					assertTxWithinBudget(deadline, '上秤差')
					await tx.commit()
					return { write: 'unchanged', docs_removed: 0, docs_created: 0, stale: true }
				}
				const existingBasisGen = Number(existingInTx[0].context?.basis_generation || 0)
				const existingBasisRef = String(existingInTx[0].context?.basis_ref || '')
				if (existingBasisGen > guard.basisGen && existingBasisRef && guard.bottleNo) {
					const saleRes = (await tx.collection('crm_sale_records').doc(existingBasisRef).get()).data || []
					const saleDoc = Array.isArray(saleRes) ? saleRes[0] : saleRes
					const basisStillValid = saleDoc && saleDoc._id &&
						pickBasisFromSaleDocByBottleNo(saleDoc, normalizeBottleNo(guard.bottleNo), guard.fillingDate) != null
					if (basisStillValid) {
						assertTxWithinBudget(deadline, '上秤差')
						await tx.commit()
						return { write: 'unchanged', docs_removed: 0, docs_created: 0, stale: true }
					}
				}
			}
			for (const row of existingInTx) {
				const removed = await collection.doc(row._id).remove()
				if (Number(removed && removed.deleted) !== 1) throw new Error('上秤差派生流水已被并发修改，稍后重试')
			}
			assertTxWithinBudget(deadline, '上秤差')
			await tx.commit()
		} catch (error) {
			await tx.rollback().catch(() => {})
			throw error
		}
		const count = existingInTx.length
		return { write: count ? 'removed' : 'unchanged', docs_removed: count, docs_created: 0 }
	}
	const existing = (await movements
		.where({ source_type: 'manual_fix', source_id: fillingId, adjust_reason: FILLING_START_LOSS_ADJUST_REASON })
		.limit(50)
		.get()).data || []
	if (!desired && !existing.length) return { write: 'unchanged', docs_removed: 0, docs_created: 0 }
	if (desired && existing.length === 1 && sameStartLossAdjustment(existing[0], desired)) {
		return { write: 'unchanged', docs_removed: 0, docs_created: 0, adjust_id: existing[0]._id }
	}
	const id = startLossAdjustId(fillingId)
	const keep = desired ? existing.find((row) => row._id === id) : null
	const deadline = createTxDeadlineMs()
	const tx = await db.startTransaction()
	let existingInTx = []
	try {
		const collection = tx.collection('crm_bottle_movements')
		const fillingsCollection = tx.collection('crm_fillings')
		// Atomically re-check existing within the transaction and reject stale writes.
		existingInTx = (await collection
			.where({ source_type: 'manual_fix', source_id: fillingId, adjust_reason: FILLING_START_LOSS_ADJUST_REASON })
			.limit(50).get()).data || []
		// Guard against stale inputs. Must run inside the transaction for atomicity.
		if (guard && desired) {
			const desiredBasisGen = Number(desired.context?.basis_generation || 0)
			const desiredFillingGen = Number(desired.context?.filling_generation || 0)
			// 1. If the filling doc in DB is newer than what this caller observed, reject.
			const currentFilling = (await fillingsCollection.doc(fillingId).get()).data || []
			const fillingInDb = Array.isArray(currentFilling) ? currentFilling[0] : currentFilling
			if (fillingInDb) {
				const dbFillingGen = Math.max(Number(fillingInDb.updated_at || 0), Number(fillingInDb.created_at || 0))
				if (dbFillingGen > desiredFillingGen) {
					assertTxWithinBudget(deadline, '上秤差')
					await tx.commit()
					return { write: 'unchanged', docs_removed: 0, docs_created: 0, stale: true, reason: 'filling_input_stale' }
				}
			}
			// 2. Use derived generation only if the source filling is unavailable;
			//    otherwise the transactional source check above is authoritative.
			if (existingInTx.length === 1) {
				const existingFillingGen = Number(existingInTx[0].context?.filling_generation || 0)
				if (!fillingInDb && existingFillingGen > desiredFillingGen) {
					assertTxWithinBudget(deadline, '上秤差')
					await tx.commit()
					return { write: 'unchanged', docs_removed: 0, docs_created: 0, adjust_id: existingInTx[0]._id, stale: true }
				}
				// 3. Same filling: existing has newer basis. Check if that basis still has
				//    a date-eligible back_item for this bottle.
				//    - If back_item still valid → concurrent update, we're stale → reject
				//    - If return removed or moved after filling day → allow fallback
				const existingBasisGen = Number(existingInTx[0].context?.basis_generation || 0)
				const existingBasisRef = String(existingInTx[0].context?.basis_ref || '')
				if (existingFillingGen === desiredFillingGen && existingBasisGen > desiredBasisGen && existingBasisRef && guard.bottleNo) {
					const saleRes = (await tx.collection('crm_sale_records').doc(existingBasisRef).get()).data || []
					const saleDoc = Array.isArray(saleRes) ? saleRes[0] : saleRes
					const basisStillValid = saleDoc && saleDoc._id &&
						pickBasisFromSaleDocByBottleNo(saleDoc, normalizeBottleNo(guard.bottleNo), guard.fillingDate) != null
					if (basisStillValid) {
						assertTxWithinBudget(deadline, '上秤差')
						await tx.commit()
						return { write: 'unchanged', docs_removed: 0, docs_created: 0, adjust_id: existingInTx[0]._id, stale: true }
					}
					// The previous return is no longer eligible; allow recalculation.
				}
			}
		}
		for (const row of existingInTx) {
			if (keep && row._id === keep._id) continue
			const removed = await collection.doc(row._id).remove()
			if (Number(removed && removed.deleted) !== 1) throw new Error('上秤差派生流水已被并发修改，稍后重试')
		}
		if (keep) {
			const { _id, ...patch } = desired
			const changed = await collection.doc(id).update({ ...patch, context: dbCmd.set(desired.context) })
			if (Number(changed && changed.updated) !== 1) throw new Error('上秤差派生流水已被并发修改，稍后重试')
		} else if (desired) {
			await collection.add({ ...desired, _id: id })
		}
		assertTxWithinBudget(deadline, '上秤差')
		await tx.commit()
	} catch (error) {
		await tx.rollback().catch(() => {})
		throw error
	}
	const removedCount = existingInTx.length - (keep ? 1 : 0)
	return {
		write: !desired ? 'removed' : existingInTx.length ? 'replaced' : 'created',
		docs_removed: removedCount,
		docs_created: desired && !keep ? 1 : 0,
		adjust_id: desired ? id : ''
	}
}

async function replaceFillingStartLossAdjustmentForDoc(fillingDoc = {}, user = null, ctx = null) {
	const fillingId = normalizeString(fillingDoc && fillingDoc._id)
	if (!fillingId) return { status: 'skipped', reason: 'missing_filling_id' }
	const recordType = normalizeRecordType(fillingDoc && fillingDoc.record_type, DEFAULT_RECORD_TYPE)
	const bottleNo = normalizeBottleNo(fillingDoc && fillingDoc.bottle_no)
	const date = normalizeFillingDate(fillingDoc && fillingDoc.date, fillingDoc && fillingDoc.created_at)
	const weightStart = toNumber(fillingDoc && fillingDoc.weight_start, null)
	const fillingGen = Math.max(Number(fillingDoc.updated_at || 0), Number(fillingDoc.created_at || 0))
	// Validate an existing human decision before touching its adjustment; all
	// unconfirmed source changes retain the established cleanup behavior.
	const confirmedBasis = isInventoryLinkedRecordType(recordType) && bottleNo && date && weightStart > 0
		? await findConfirmedStartLossBasis(fillingDoc, ctx) : null
	// build guard: captures the filling version and the basis version the caller observed.
	// For matched_zero (deletion), observedBasisGen is the basis used to compute zero diff,
	// so the deletion guard can detect if a newer basis appeared concurrently.
	const makeGuard = (observedBasisGen = 0) => ({ fillingGen, basisGen: observedBasisGen, bottleNo, fillingDate: date })
	const finish = async (result, desired = null, observedBasisGen = 0) => {
		return { ...result, ...(await writeFillingStartLossAdjustment(fillingId, desired, makeGuard(observedBasisGen))) }
	}
	if (ctx?.deferred && (!isInventoryLinkedRecordType(recordType) || !bottleNo || !date || !(weightStart > 0))) {
		return { status: 'skipped', reason: 'outside_deferred_return' }
	}
	if (!isInventoryLinkedRecordType(recordType)) return finish({ status: 'skipped', reason: 'record_type_not_inventory_linked' })
	if (!bottleNo || !date) return finish({ status: 'skipped', reason: 'missing_bottle_or_date' })
	// Single authoritative cutover guard for ALL start-loss callers (sync, update, batch date adjust, sale job).
	// P0-07: Use finish(..., null) so moving a filling across cutoff_day cleans up any leftover unapproved legacy start-loss adjustment!
	if (!confirmedBasis && !ctx?.deferred) {
		const cycleStore = require('./bottleCycleStoreLocal')
		const cutover = await cycleStore.filterLegacyBottleNosByCutover(db, dbCmd, [bottleNo], date)
		if (cutover.legacyBottleNos.length === 0) {
			return finish({ status: 'skipped', reason: 'migrated_to_bottle_cycle_closure', bottle_no: bottleNo }, null)
		}
	}
	if (!(typeof weightStart === 'number' && Number.isFinite(weightStart) && weightStart > 0)) {
		return finish({ status: 'skipped', reason: 'missing_weight_start' })
	}
	const basis = confirmedBasis || await findLatestBackBasisByBottleNo(bottleNo, date)
	if (ctx?.deferred) {
		if (confirmedBasis || basis?.ref !== ctx.deferred.sale_id || basis.source !== 'station_back_gross' ||
			basis.operationId !== ctx.deferred.operation_id) return { status: 'skipped', reason: 'outside_deferred_return' }
		const time = require('./fillingTimeLocal').businessTime(fillingDoc.filling_time || fillingDoc.date)
		if (!time || !(time.start > basis.sampledAt && Number(fillingDoc.created_at) > basis.sampledAt)) {
			return { status: 'pending', reason: 'uncertain_deferred_cycle', bottle_no: bottleNo }
		}
	}
	if (basis?.pending) return { status: 'pending', reason: 'deferred_back_pending', loss_match_status: 'deferred_back_pending', bottle_no: bottleNo }
	if (!basis) return finish({ status: 'pending', reason: 'missing_back_basis', bottle_no: bottleNo })
	const lossWeight = resolveStartLossWeightFromFillingDoc(fillingDoc, basis)
	if (lossWeight == null) return finish({ status: 'skipped', reason: 'invalid_weight' })
	const basisFields = {
		bottle_no: bottleNo,
		basis_value: basis.value,
		basis_source: basis.source,
		basis_ref: basis.ref,
		basis_date: basis.date,
		basis_generation: basis.generation || 0,
		filling_generation: Math.max(Number(fillingDoc.updated_at || 0), Number(fillingDoc.created_at || 0))
	}
	if (lossWeight === 0) return finish({ status: 'matched_zero', ...basisFields, loss_weight: 0 }, null, basis.generation || 0)
	const adjustDoc = buildFillingStartLossAdjustDoc({
		fillingDoc,
		basis,
		lossWeight,
		now: Date.now(),
		user
	})
	if (!adjustDoc) return finish({ status: 'skipped', reason: 'adjust_doc_invalid' }, null, basis.generation || 0)
	return finish({ status: 'matched', ...basisFields, loss_weight: lossWeight }, adjustDoc)
}

function normalizeUniqueBottleNos(rawBottleNos = []) {
	const set = new Set()
	const out = []
	for (let i = 0; i < rawBottleNos.length; i += 1) {
		const bottleNo = normalizeBottleNo(rawBottleNos[i])
		if (!bottleNo || set.has(bottleNo)) continue
		set.add(bottleNo)
		out.push(bottleNo)
	}
	return out
}

function normalizeStartLossSyncLimit(value) {
	const num = Number(value)
	if (!Number.isFinite(num)) return START_LOSS_SYNC_LIMIT
	return Math.min(Math.max(Math.floor(num), 1), START_LOSS_SYNC_LIMIT)
}

function normalizeStartLossSyncPayload(data = {}) {
	const rawBottleNos = data.bottle_nos || data.bottleNos || []
	const rawFillingIds = data.filling_ids || data.fillingIds || data.ids || []
	const bottleNos = normalizeUniqueBottleNos(Array.isArray(rawBottleNos) ? rawBottleNos : [rawBottleNos])
	const fillingIds = normalizeUniqueIds(Array.isArray(rawFillingIds) ? rawFillingIds : [rawFillingIds])
	return {
		bottleNos,
		fillingIds,
		limit: normalizeStartLossSyncLimit(data.limit || data.max_rows || data.maxRows)
	}
}

function isStartLossSyncCandidate(row = {}) {
	const rowId = normalizeString(row && row._id)
	const bottleNo = normalizeBottleNo(row && row.bottle_no)
	const recordType = normalizeRecordType(row && row.record_type, DEFAULT_RECORD_TYPE)
	const weightStart = toNumber(row && row.weight_start, null)
	return Boolean(
		rowId &&
			bottleNo &&
			isInventoryLinkedRecordType(recordType) &&
			typeof weightStart === 'number' &&
			Number.isFinite(weightStart) &&
			weightStart > 0
	)
}

const START_LOSS_SCAN_ROW_GUARD = 20000

// Legacy synchronous sync (PDA/mobile/old sale entry points). It is bounded by
// `limit`; when more candidates exist it reports `scan_truncated` and completion
// `partial` instead of claiming the whole scope was processed. The web-sale
// follow-up uses the resumable syncStartLossJobV1 instead.
async function fetchStartLossSyncCandidateFillings(payload = {}) {
	const rows = []
	const want = payload.limit + 1
	let truncated = false
	const field = {
		_id: true,
		date: true,
		filling_time: true,
		bottle_no: true,
		record_type: true,
		fill_weight: true,
		weight_start: true,
		weight_end: true,
		actual_net_weight: true,
		created_at: true,
		updated_at: true,
		created_by: true,
		created_by_name: true
	}
	const appendRows = (list = []) => {
		for (let i = 0; i < list.length; i += 1) {
			if (rows.length >= want) return
			const row = list[i] || {}
			if (isStartLossSyncCandidate(row)) rows.push(row)
		}
	}
	if (payload.fillingIds.length) {
		for (let i = 0; i < payload.fillingIds.length && rows.length < want; i += 100) {
			const chunk = payload.fillingIds.slice(i, i + 100)
			const res = await fillings
				.where({ _id: dbCmd.in(chunk) })
				.field(field)
				.limit(chunk.length)
				.get()
			appendRows(Array.isArray(res.data) ? res.data : [])
		}
	} else {
		for (let i = 0; i < payload.bottleNos.length && rows.length < want && !truncated; i += 100) {
			const chunk = payload.bottleNos.slice(i, i + 100)
			let skip = 0
			while (rows.length < want) {
				const res = await fillings
					.where({ bottle_no: dbCmd.in(chunk), weight_start: dbCmd.gt(0) })
					.field(field)
					.orderBy('date', 'asc')
					.orderBy('created_at', 'asc')
					.skip(skip)
					.limit(300)
					.get()
				const current = Array.isArray(res.data) ? res.data : []
				appendRows(current)
				if (current.length < 300) break
				skip += current.length
				if (skip >= START_LOSS_SCAN_ROW_GUARD) {
					truncated = true
					break
				}
			}
		}
	}
	if (rows.length > payload.limit) truncated = true
	return { rows: rows.slice(0, payload.limit), truncated }
}

function startLossCompletion(summary) {
	if (summary.error_total > 0) return 'error'
	if (summary.scan_truncated) return 'partial'
	if (summary.review_total > 0) return 'complete_with_review'
	return 'complete'
}

async function syncStartLossAdjustmentsV1(user, data, requestId) {
	const started = Date.now()
	const payload = normalizeStartLossSyncPayload(data)
	if (!payload.bottleNos.length && !payload.fillingIds.length) {
		return { code: 400, msg: '缺少补算瓶号或灌装记录 ID' }
	}
	const { rows: candidateRows, truncated } = await fetchStartLossSyncCandidateFillings(payload)
	const ctx = {}
	const results = []
	const summary = {
		scan_truncated: truncated,
		scanned_total: candidateRows.length,
		matched_total: 0,
		pending_total: 0,
		zero_total: 0,
		review_total: 0,
		skipped_total: 0,
		error_total: 0,
		adjust_unchanged_total: 0,
		// Actual documents removed/created (not candidate counts).
		adjust_removed_total: 0,
		adjust_created_total: 0
	}
	for (let i = 0; i < candidateRows.length; i += 1) {
		const row = candidateRows[i] || {}
		try {
			const result = await replaceFillingStartLossAdjustmentForDoc(row, user, ctx)
			const status = normalizeString(result && result.status)
			if (status === 'matched') {
				summary.matched_total += 1
			} else if (status === 'pending') {
				summary.pending_total += 1
				summary.review_total += 1
			} else if (status === 'matched_zero') {
				summary.matched_total += 1
				summary.zero_total += 1
			} else {
				summary.skipped_total += 1
			}
			if (result.write === 'unchanged') summary.adjust_unchanged_total += 1
			summary.adjust_removed_total += Number(result.docs_removed) || 0
			summary.adjust_created_total += Number(result.docs_created) || 0
			results.push({
				filling_id: normalizeString(row._id),
				bottle_no: normalizeBottleNo(row.bottle_no),
				status,
				write: result.write,
				loss_weight: result && result.loss_weight,
				basis_value: result && result.basis_value,
				basis_source: result && result.basis_source,
				basis_ref: result && result.basis_ref,
				basis_date: result && result.basis_date,
				reason: normalizeString(result && result.reason)
			})
		} catch (err) {
			const review = err && err.code === 'CONFIRMED_BASIS_CHANGED'
			if (review) summary.review_total += 1
			else summary.error_total += 1
			results.push({
				filling_id: normalizeString(row._id),
				bottle_no: normalizeBottleNo(row.bottle_no),
				status: review ? 'review' : 'error',
				reason: review ? 'confirmed_basis_changed' : normalizeString(err && err.message) || '补算失败'
			})
		}
	}
	summary.completion = startLossCompletion(summary)
	summary.elapsed_ms = Date.now() - started
	await recordLog(
		user,
		'filling_start_loss_sync_v1',
		{
			bottle_nos: payload.bottleNos,
			filling_ids: payload.fillingIds,
			...summary
		},
		requestId
	)
	return {
		code: 0,
		msg: 'ok',
		data: {
			...summary,
			items: results.filter((item) => item.status === 'error' || item.status === 'review').slice(0, 50)
				.concat(results.filter((item) => item.status !== 'error' && item.status !== 'review')).slice(0, 100)
		}
	}
}

const startLossJobs = createStartLossJobs({
	db,
	fillings,
	processRow: replaceFillingStartLossAdjustmentForDoc,
	isCandidate: isStartLossSyncCandidate,
	normalizeBottleNo,
	normalizeFillingDate,
	recordLog
})

function isMissingCollectionError(err) {
	const msg = normalizeString(err && err.message).toLowerCase()
	if (!msg) return false
	return msg.includes('not found collection') || msg.includes('collection not found') || msg.includes('找不到集合')
}

async function fetchFillMovementsBySourceIds(sourceIds = [], limit = CLEANUP_SCAN_LIMIT) {
	const ids = normalizeUniqueIds(sourceIds)
	if (!ids.length) return { ok: true, data: [] }
	const chunkSize = 150
	const rows = []
	for (let i = 0; i < ids.length; i += chunkSize) {
		const chunk = ids.slice(i, i + chunkSize)
		const res = await movements
			.where({ type: 'fill', source_id: dbCmd.in(chunk) })
			.limit(500)
			.get()
		const list = Array.isArray(res.data) ? res.data : []
		rows.push(...list)
		if (rows.length > limit) {
			return { ok: false, msg: `待清洗 movement 超过 ${limit} 条，请先分批处理` }
		}
	}
	return { ok: true, data: rows }
}

async function triggerAnomalyTouchV2InChunks(user, token, bottleNos, requestId, chunkSize = 120) {
	const normalized = normalizeUniqueBottleNos(bottleNos || [])
	if (!normalized.length) return { ok: true, warning: '' }
	let warning = ''
	let allOk = true
	for (let i = 0; i < normalized.length; i += chunkSize) {
		const chunk = normalized.slice(i, i + chunkSize)
		const res = await triggerAnomalyTouchV2(user, token, chunk, requestId)
		if (!res.ok) allOk = false
		if (!warning && normalizeString(res.warning)) warning = normalizeString(res.warning)
	}
	return { ok: allOk, warning }
}

function buildCleanupSampleItems(movementRows = [], fillingMap = new Map()) {
	return movementRows.slice(0, CLEANUP_SAMPLE_LIMIT).map((movement) => {
		const movementId = normalizeString(movement && movement._id)
		const sourceId = normalizeString(movement && movement.source_id)
		const fillingDoc = fillingMap.get(sourceId) || null
		return {
			movement_id: movementId,
			source_id: sourceId,
			bottle_no: normalizeBottleNo(movement && movement.bottle_no) || normalizeBottleNo(fillingDoc && fillingDoc.bottle_no),
			date: normalizeString(movement && movement.date) || normalizeString(fillingDoc && fillingDoc.date)
		}
	})
}

function normalizeMovementEventDay(row = {}) {
	const byEventDay = normalizeFillingDate(row && row.event_day)
	if (byEventDay) return byEventDay
	return normalizeFillingDate(row && row.date)
}

function normalizeMovementWeightKey(value) {
	const num = toNumber(value, null)
	if (!(typeof num === 'number' && Number.isFinite(num))) return ''
	return String(Math.round(num * 1000) / 1000)
}

function buildFillMovementLegacyKey(row = {}) {
	const bottleNo = normalizeBottleNo(row && row.bottle_no)
	const eventDay = normalizeMovementEventDay(row)
	const weightKey = normalizeMovementWeightKey(row && row.net_weight)
	return `${bottleNo}|${eventDay}|${weightKey}`
}

async function fetchFillingsForOrphanCleanup(limit = ORPHAN_CLEANUP_SCAN_LIMIT) {
	const rows = []
	const pageSize = 400
	let skip = 0
	while (true) {
		const res = await fillings
			.field({ _id: true, bottle_no: true, date: true, fill_weight: true })
			.skip(skip)
			.limit(pageSize)
			.get()
		const list = Array.isArray(res.data) ? res.data : []
		rows.push(...list)
		if (rows.length > limit) {
			return { ok: false, msg: `灌装台账超过 ${limit} 条，请调大 scan_limit 或分批处理` }
		}
		if (list.length < pageSize) break
		skip += list.length
	}
	return { ok: true, data: rows }
}

async function fetchFillMovementsForOrphanCleanup(limit = ORPHAN_CLEANUP_SCAN_LIMIT) {
	const rows = []
	const pageSize = 400
	let skip = 0
	while (true) {
		const res = await movements
			.where({ type: 'fill' })
			.field({
				_id: true,
				bottle_no: true,
				type: true,
				date: true,
				filling_time: true,
				event_day: true,
				source_type: true,
				source_id: true,
				net_weight: true
			})
			.skip(skip)
			.limit(pageSize)
			.get()
		const list = Array.isArray(res.data) ? res.data : []
		rows.push(...list)
		if (rows.length > limit) {
			return { ok: false, msg: `灌装流转超过 ${limit} 条，请调大 scan_limit 或分批处理` }
		}
		if (list.length < pageSize) break
		skip += list.length
	}
	return { ok: true, data: rows }
}

function buildOrphanCleanupSampleItems(candidateRows = [], limit = CLEANUP_SAMPLE_LIMIT) {
	return (candidateRows || []).slice(0, limit).map((item) => ({
		movement_id: normalizeString(item && item.movement_id),
		date: normalizeString(item && item.date),
		event_day: normalizeString(item && item.event_day),
		bottle_no: normalizeBottleNo(item && item.bottle_no),
		net_weight: toNumber(item && item.net_weight, null),
		source_type: normalizeString(item && item.source_type),
		source_id: normalizeString(item && item.source_id),
		legacy_match_count: Number(item && item.legacy_match_count ? item.legacy_match_count : 0),
		legacy_match_samples: Array.isArray(item && item.legacy_match_samples) ? item.legacy_match_samples : []
	}))
}

async function cleanupOrphanFillMovementsV1(user, data, requestId, token) {
	if (!CLEANUP_ALLOWED_ROLES.has(normalizeRole(user && user.role))) {
		return { code: 403, msg: '仅管理员可操作' }
	}
	const preview = data && data.preview !== false
	const runId = normalizeString(data && (data.run_id || data.runId)) || `cleanup_orphan_fill_${Date.now()}`
	const skipBackup = Boolean(
		data &&
			(data.skip_backup === true || data.skipBackup === true || data.no_backup === true || data.noBackup === true)
	)
	const scanLimitRaw = toNumber(data && (data.scan_limit || data.scanLimit), ORPHAN_CLEANUP_SCAN_LIMIT)
	const scanLimit = Math.min(
		ORPHAN_CLEANUP_SCAN_LIMIT,
		Math.max(Number.isFinite(scanLimitRaw) ? Math.floor(scanLimitRaw) : ORPHAN_CLEANUP_SCAN_LIMIT, 2000)
	)

	const fillingsRes = await fetchFillingsForOrphanCleanup(scanLimit)
	if (!fillingsRes.ok) return { code: 400, msg: fillingsRes.msg || '清洗扫描失败' }
	const fillingRows = Array.isArray(fillingsRes.data) ? fillingsRes.data : []
	const fillingIdSet = new Set(
		fillingRows
			.map((row) => normalizeString(row && row._id))
			.filter(Boolean)
	)

	const movementRes = await fetchFillMovementsForOrphanCleanup(scanLimit)
	if (!movementRes.ok) return { code: 400, msg: movementRes.msg || '清洗扫描失败' }
	const fillMovementRows = Array.isArray(movementRes.data) ? movementRes.data : []

	const legacyByKey = new Map()
	for (let i = 0; i < fillMovementRows.length; i += 1) {
		const row = fillMovementRows[i]
		if (normalizeString(row && row.source_type) !== 'legacy_import') continue
		const key = buildFillMovementLegacyKey(row)
		if (!legacyByKey.has(key)) legacyByKey.set(key, [])
		legacyByKey.get(key).push(row)
	}

	const orphanCandidates = []
	const orphanWithoutLegacy = []
	for (let i = 0; i < fillMovementRows.length; i += 1) {
		const row = fillMovementRows[i]
		if (normalizeString(row && row.source_type) !== 'filling') continue
		const sourceId = normalizeString(row && row.source_id)
		if (sourceId && fillingIdSet.has(sourceId)) continue

		const key = buildFillMovementLegacyKey(row)
		const legacyMatches = legacyByKey.get(key) || []
		const item = {
			movement_id: normalizeString(row && row._id),
			date: normalizeString(row && row.date),
			event_day: normalizeMovementEventDay(row),
			bottle_no: normalizeBottleNo(row && row.bottle_no),
			net_weight: toNumber(row && row.net_weight, null),
			source_type: normalizeString(row && row.source_type),
			source_id: sourceId,
			legacy_match_count: legacyMatches.length,
			legacy_match_samples: legacyMatches.slice(0, 2).map((legacyRow) => ({
				movement_id: normalizeString(legacyRow && legacyRow._id),
				source_type: normalizeString(legacyRow && legacyRow.source_type),
				source_id: normalizeString(legacyRow && legacyRow.source_id),
				date: normalizeString(legacyRow && legacyRow.date),
				net_weight: toNumber(legacyRow && legacyRow.net_weight, null)
			}))
		}
		if (legacyMatches.length > 0) orphanCandidates.push(item)
		else orphanWithoutLegacy.push(item)
	}

	const movementIds = orphanCandidates
		.map((row) => normalizeString(row && row.movement_id))
		.filter(Boolean)
	const touchedBottleNos = normalizeUniqueBottleNos(orphanCandidates.map((row) => row && row.bottle_no))
	const baseData = {
		preview,
		run_id: runId,
		scan_limit: scanLimit,
		fillings_total: fillingRows.length,
		fill_movements_total: fillMovementRows.length,
		orphan_total: orphanCandidates.length + orphanWithoutLegacy.length,
		orphan_with_legacy_pair_total: orphanCandidates.length,
		orphan_without_legacy_pair_total: orphanWithoutLegacy.length,
		touched_bottle_total: touchedBottleNos.length,
		skip_backup_requested: skipBackup,
		backup_collection_primary: ORPHAN_CLEANUP_BACKUP_COLLECTION,
		backup_collection_fallback: CLEANUP_BACKUP_COLLECTION,
		can_execute: movementIds.length > 0,
		candidate_sample_items: buildOrphanCleanupSampleItems(orphanCandidates, CLEANUP_SAMPLE_LIMIT),
		skipped_sample_items: buildOrphanCleanupSampleItems(orphanWithoutLegacy, CLEANUP_SAMPLE_LIMIT)
	}

	if (preview) {
		return {
			code: 0,
			msg: 'ok',
			data: baseData
		}
	}

	let backupCollection = '(skipped)'
	if (!skipBackup) {
		backupCollection = ORPHAN_CLEANUP_BACKUP_COLLECTION
		let backups = db.collection(backupCollection)
		for (let i = 0; i < orphanCandidates.length; i += 1) {
			const item = orphanCandidates[i]
			try {
				const movementDoc = fillMovementRows.find((row) => normalizeString(row && row._id) === normalizeString(item && item.movement_id)) || null
				const backupDoc = {
					run_id: runId,
					request_id: requestId,
					source_collection: 'crm_bottle_movements',
					source_id: normalizeString(item && item.movement_id),
					bottle_no: normalizeBottleNo(item && item.bottle_no),
					event_day: normalizeString(item && item.event_day),
					source_type: normalizeString(item && item.source_type),
					source_filling_id: normalizeString(item && item.source_id),
					legacy_match_count: Number(item && item.legacy_match_count ? item.legacy_match_count : 0),
					legacy_match_samples: Array.isArray(item && item.legacy_match_samples) ? item.legacy_match_samples : [],
					backup_doc: movementDoc,
					backed_up_at: Date.now(),
					backed_up_by: user?._id || null,
					backed_up_by_name: user?.username || ''
				}
				try {
					await backups.add(backupDoc)
				} catch (addErr) {
					if (isMissingCollectionError(addErr) && backupCollection !== CLEANUP_BACKUP_COLLECTION) {
						backupCollection = CLEANUP_BACKUP_COLLECTION
						backups = db.collection(backupCollection)
						await backups.add(backupDoc)
					} else {
						throw addErr
					}
				}
			} catch (err) {
				return {
					code: 500,
					msg: `备份失败，已停止执行：${normalizeString(err && err.message) || '未知错误'}`,
					data: {
						...baseData,
						backup_collection_used: backupCollection,
						failed_backup_movement_id: normalizeString(item && item.movement_id)
					}
				}
			}
		}
	}

	let removed = 0
	const chunkSize = 150
	for (let i = 0; i < movementIds.length; i += chunkSize) {
		const chunk = movementIds.slice(i, i + chunkSize)
		if (!chunk.length) continue
		await movements.where({ _id: dbCmd.in(chunk) }).remove()
		removed += chunk.length
	}

	const touchRes = await triggerAnomalyTouchV2InChunks(user, token, touchedBottleNos, requestId)
	await recordLog(
		user,
		'filling_cleanup_orphan_fill_movements_v1',
		{
			run_id: runId,
			fillings_total: fillingRows.length,
			fill_movements_total: fillMovementRows.length,
			orphan_with_legacy_pair_total: orphanCandidates.length,
			orphan_without_legacy_pair_total: orphanWithoutLegacy.length,
			removed,
			touched_bottle_total: touchedBottleNos.length,
			touch_warning: touchRes.warning || '',
			skip_backup: skipBackup
		},
		requestId
	)

	return {
		code: 0,
		msg: touchRes.warning ? `清洗完成（${touchRes.warning}）` : '清洗完成',
		data: {
			...baseData,
			preview: false,
			removed,
			backed_up: skipBackup ? 0 : orphanCandidates.length,
			backup_collection_used: backupCollection,
			touch_warning: touchRes.warning || ''
		}
	}
}

async function cleanupNoSaleMovementsV1(user, data, requestId, token) {
	if (!CLEANUP_ALLOWED_ROLES.has(normalizeRole(user && user.role))) {
		return { code: 403, msg: '仅管理员可操作' }
	}
	const preview = data && data.preview !== false
	const runId = normalizeString(data && (data.run_id || data.runId)) || `cleanup_no_sale_${Date.now()}`
	const scanLimitRaw = toNumber(data && (data.scan_limit || data.scanLimit), CLEANUP_SCAN_LIMIT)
	const scanLimit = Math.min(
		CLEANUP_SCAN_LIMIT,
		Math.max(Number.isFinite(scanLimitRaw) ? Math.floor(scanLimitRaw) : CLEANUP_SCAN_LIMIT, 1)
	)

	const noSaleWhere = { record_type: 'truck_out_no_sale' }
	const noSaleRowsRes = await fetchFillingsByWhere(noSaleWhere, scanLimit)
	if (!noSaleRowsRes.ok) return { code: 400, msg: noSaleRowsRes.msg || '清洗扫描失败' }
	const noSaleRows = Array.isArray(noSaleRowsRes.data) ? noSaleRowsRes.data : []
	const sourceIds = noSaleRows.map((row) => normalizeString(row && row._id)).filter(Boolean)
	const fillingMap = new Map()
	for (let i = 0; i < noSaleRows.length; i += 1) {
		const row = noSaleRows[i]
		const id = normalizeString(row && row._id)
		if (!id) continue
		fillingMap.set(id, row)
	}

	const movementRowsRes = await fetchFillMovementsBySourceIds(sourceIds, scanLimit)
	if (!movementRowsRes.ok) return { code: 400, msg: movementRowsRes.msg || '清洗扫描失败' }
	const candidateMovements = Array.isArray(movementRowsRes.data)
		? movementRowsRes.data.filter((row) => fillingMap.has(normalizeString(row && row.source_id)))
		: []
	const movementIds = candidateMovements
		.map((row) => normalizeString(row && row._id))
		.filter(Boolean)
	const touchedBottleNos = normalizeUniqueBottleNos(
		candidateMovements
			.map((row) => normalizeBottleNo(row && row.bottle_no) || normalizeBottleNo((fillingMap.get(normalizeString(row && row.source_id)) || {}).bottle_no))
			.filter(Boolean)
	)
	const sampleItems = buildCleanupSampleItems(candidateMovements, fillingMap)
	const baseData = {
		preview,
		run_id: runId,
		scan_limit: scanLimit,
		filling_total: noSaleRows.length,
		movement_total: candidateMovements.length,
		skipped_without_movement: Math.max(noSaleRows.length - candidateMovements.length, 0),
		touched_bottle_total: touchedBottleNos.length,
		sample_items: sampleItems,
		backup_collection: CLEANUP_BACKUP_COLLECTION
	}

	if (preview) {
		return {
			code: 0,
			msg: 'ok',
			data: {
				...baseData,
				can_execute: candidateMovements.length > 0
			}
		}
	}

	const backups = db.collection(CLEANUP_BACKUP_COLLECTION)
	for (let i = 0; i < candidateMovements.length; i += 1) {
		const movementDoc = candidateMovements[i]
		const sourceId = normalizeString(movementDoc && movementDoc.source_id)
		const fillingDoc = fillingMap.get(sourceId) || null
		try {
			await backups.add({
				run_id: runId,
				request_id: requestId,
				source_collection: 'crm_bottle_movements',
				source_id: normalizeString(movementDoc && movementDoc._id),
				source_filling_id: sourceId,
				record_type: 'truck_out_no_sale',
				bottle_no:
					normalizeBottleNo(movementDoc && movementDoc.bottle_no) || normalizeBottleNo(fillingDoc && fillingDoc.bottle_no),
				backup_doc: movementDoc,
				filling_doc: fillingDoc,
				backed_up_at: Date.now(),
				backed_up_by: user?._id || null,
				backed_up_by_name: user?.username || ''
			})
		} catch (err) {
			return {
				code: 500,
				msg: `备份失败，已停止执行：${normalizeString(err && err.message) || '未知错误'}`,
				data: {
					...baseData,
					failed_backup_movement_id: normalizeString(movementDoc && movementDoc._id)
				}
			}
		}
	}

	const chunkSize = 150
	let removed = 0
	for (let i = 0; i < movementIds.length; i += chunkSize) {
		const chunk = movementIds.slice(i, i + chunkSize)
		if (!chunk.length) continue
		await movements.where({ _id: dbCmd.in(chunk) }).remove()
		removed += chunk.length
	}

	const touchRes = await triggerAnomalyTouchV2InChunks(user, token, touchedBottleNos, requestId)
	await recordLog(
		user,
		'filling_cleanup_no_sale_movements_v1',
		{
			run_id: runId,
			filling_total: noSaleRows.length,
			movement_total: candidateMovements.length,
			removed,
			touched_bottle_total: touchedBottleNos.length,
			touch_warning: touchRes.warning || ''
		},
		requestId
	)
	return {
		code: 0,
		msg: touchRes.warning ? `清洗完成（${touchRes.warning}）` : '清洗完成',
		data: {
			...baseData,
			preview: false,
			removed,
			backed_up: candidateMovements.length,
			touch_warning: touchRes.warning || ''
		}
	}
}

async function createV1(user, data, requestId, token) {
	const date = normalizeFillingDate(data.date)
	const fillingTime = readFillingTime(data.date)
	if (fillingTime === null) return { code: 400, msg: '灌装时间格式需为 yyyy-mm-dd-hh，小时为 00～23' }
	if (!date) return { code: 400, msg: '日期必填' }
	const recordType = normalizeRecordType(data.record_type || data.recordType, DEFAULT_RECORD_TYPE)
	if (!recordType) return { code: 400, msg: '作业类型无效' }
	const requestedInputMode = normalizeInputMode(data.input_mode || data.inputMode, 'net')
	if (!requestedInputMode) return { code: 400, msg: '录入模式无效' }
	const inputMode = resolveInputModeByRecordType(recordType, requestedInputMode, 'net')
	if (!inputMode) return { code: 400, msg: '录入模式无效' }
	const ignoreBottleFlowWarning = toBoolean(data.ignore_bottle_flow_warning ?? data.ignoreBottleFlowWarning, false)
	const inventoryLinked = isInventoryLinkedRecordType(recordType)
	const bottleNo = normalizeBottleNo(data.bottle_no)
	if (inventoryLinked && !bottleNo) return { code: 400, msg: buildBottleRequiredMessage(recordType) }
	if (inputMode === 'after_fill_total' && !bottleNo) {
		return { code: 400, msg: buildDerivedIdentifierRequiredMessage(recordType) }
	}
	if (inventoryLinked && bottleNo) {
		const archiveState = await getBottleArchiveStateByBottleNo(bottleNo)
		const archiveError = getBottleArchiveErrorMessage(archiveState)
		if (archiveError) return { code: 400, msg: archiveError }
	}
	const operatorName = normalizeOperatorName(data.operator, user?.username)
	const operatorId = normalizeIdString(data.operator_id || data.operatorId || user?._id) || null
	let fillWeight = toNumber(data.fill_weight, null)
	const weightStart = toNumber(data.weight_start ?? data.weightStart, null)
	const targetNetWeight = toNumber(data.target_net_weight ?? data.targetNetWeight, null)
	const targetGrossWeight = toNumber(data.target_gross_weight ?? data.targetGrossWeight, null)
	const weightEnd = toNumber(data.weight_end ?? data.weightEnd, null)
	let actualNetWeight = toNumber(data.actual_net_weight ?? data.actualNetWeight, null)
	const deviation = toNumber(data.deviation, null)
	const scaleSource = normalizeString(data.scale_source ?? data.scaleSource) || ''
	const scaleReadMode = normalizeString(data.scale_read_mode ?? data.scaleReadMode) || ''
	const startedAt = toTimestamp(data.started_at ?? data.startedAt, 0) || null
	const endedAt = toTimestamp(data.ended_at ?? data.endedAt, 0) || null
	const status = normalizeFillingStatus(data.status, 'completed')
	const alarmState = toBoolean(data.alarm_state ?? data.alarmState, false)
	const rawScalePayload = normalizeRawScalePayload(data.raw_scale_payload ?? data.rawScalePayload)
	if (
		typeof weightStart === 'number' &&
		Number.isFinite(weightStart) &&
		weightStart > 0 &&
		typeof weightEnd === 'number' &&
		Number.isFinite(weightEnd) &&
		weightEnd > 0
	) {
		if (!(weightEnd > weightStart)) return { code: 400, msg: '灌装完重量必须大于瓶子上秤重量' }
		actualNetWeight = roundTo(weightEnd - weightStart, 3)
		fillWeight = actualNetWeight
	} else if (actualNetWeight > 0) {
		fillWeight = actualNetWeight
	}
	if (recordType === 'truck_out_no_sale' && requestedInputMode === 'after_fill_total') {
		if (!(typeof fillWeight === 'number' && Number.isFinite(fillWeight) && fillWeight > 0)) {
			fillWeight = toNumber(data.after_fill_total_weight ?? data.afterFillTotalWeight, null)
		}
	}
	let derivedResult = null
	if (inputMode === 'after_fill_total') {
		const resolved = await resolveDerivedFillWeight({
			date,
			record_type: recordType,
			bottle_no: bottleNo,
			after_fill_total_weight: data.after_fill_total_weight ?? data.afterFillTotalWeight
		})
		if (!resolved.ok) return { code: 400, msg: resolved.msg || '推导失败' }
		derivedResult = resolved.data
		fillWeight = toNumber(derivedResult.derived_fill_weight, null)
	}
	if (!(typeof fillWeight === 'number' && fillWeight > 0)) {
		return { code: 400, msg: inputMode === 'after_fill_total' ? '推导净重无效' : '灌装重量必填且大于 0' }
	}
	if (inventoryLinked && bottleNo) {
		const hasDuplicate = await hasDuplicateFillingByDateBottle(date, bottleNo)
		if (hasDuplicate) {
			return { code: 409, msg: '同日期同瓶号记录已存在，请勿重复录入' }
		}
	}
	const createWarningBottleNos = inventoryLinked && bottleNo
		? (await require('./bottleCycleStoreLocal').filterLegacyBottleNosByCutover(db, dbCmd, [bottleNo], date)).legacyBottleNos
		: []
	const bottleFlowWarningResult = createWarningBottleNos.length
		? await collectFillingBottleFlowWarningsSafely({
			date,
			bottleNos: createWarningBottleNos
		})
		: { ok: true, data: [] }
	if (!bottleFlowWarningResult.ok) return bottleFlowWarningResult
	const bottleFlowWarnings = bottleFlowWarningResult.data || []
	if (!ignoreBottleFlowWarning && bottleFlowWarnings.length > 0) {
		return buildFillingBottleFlowWarningResponse(bottleFlowWarnings)
	}
	const remark = inputMode === 'after_fill_total'
		? buildDerivedFillRemark(normalizeString(data.remark), derivedResult || {})
		: normalizeString(data.remark)

	const doc = {
		date,
		filling_time: fillingTime,
		bottle_no: bottleNo,
		record_type: recordType,
		operator: operatorName,
		operator_id: operatorId,
		fill_weight: fillWeight,
		weight_start: weightStart,
		target_net_weight: targetNetWeight,
		target_gross_weight: targetGrossWeight,
		weight_end: weightEnd,
		actual_net_weight: actualNetWeight || fillWeight,
		deviation,
		scale_source: scaleSource,
		scale_read_mode: scaleReadMode,
		started_at: startedAt,
		ended_at: endedAt,
		status,
		alarm_state: alarmState,
		raw_scale_payload: rawScalePayload,
		remark,
		created_at: Date.now(),
		updated_at: Date.now(),
		created_by: user?._id || null,
		created_by_name: user?.username || ''
	}
	return submitPreparedFillings(user, data, [doc], {
		date, filling_time: fillingTime, regulatory_enqueue: true, regulatory_source_type: 'filling',
		bottle_flow_warning_overridden: ignoreBottleFlowWarning && bottleFlowWarnings.length > 0,
		bottle_flow_warning_count: bottleFlowWarnings.length
	})
}

function firstTxDoc(res) {
	return (Array.isArray(res?.data) ? res.data[0] : res?.data) || null
}

async function rebuildFillingCyclesByNosInTx(tx, bottleNos = [], deadlineMs = 0) {
	const uniqueNos = [...new Set((bottleNos || []).map(no => normalizeBottleNo(no)).filter(Boolean))]
	if (!uniqueNos.length) return
	const cycleStore = require('./bottleCycleStoreLocal')
	const policy = await cycleStore.readPolicy(tx)
	if (policy.enabled === false) return
	const replayMod = require('./bottleCycleReplayLocal')
	for (const no of uniqueNos) {
		const nums = /^\d+$/.test(no) ? [no, Number(no)] : [no]
		const bRes = await tx.collection('crm_bottles').where({ bottle_no: dbCmd.in(nums) }).limit(2).get()
		const bList = Array.isArray(bRes?.data) ? bRes.data : []
		if (bList.length > 1) {
			throw Object.assign(new Error(`瓶号 ${no} 存在多个档案，已中止并回滚闭环重放`), { code: 409, cycleCode: 409 })
		}
		if (bList.length === 0) {
			const headRes = await tx.collection(cycleStore.COLLECTIONS.HEADS).where({ bottle_no: no }).limit(1).get()
			if ((headRes?.data || []).length > 0) {
				throw Object.assign(new Error(`瓶号 ${no} 存在闭环头表但缺少钢瓶档案，无法安全重放`), { code: 409, cycleCode: 409 })
			}
			continue
		}
		await replayMod.rebuildBottleCycleInTx(tx, dbCmd, bList[0], { policy, deadlineMs })
	}
}

async function runInFillingTx(work) {
	if (typeof db.startTransaction !== 'function') {
		throw Object.assign(new Error('灌装源单与派生同步必须在数据库事务内执行'), { code: 500, cycleCode: 500 })
	}
	const deadlineMs = createTxDeadlineMs()
	const tx = await db.startTransaction()
	try {
		const res = await work(tx, deadlineMs)
		assertTxWithinBudget(deadlineMs, '灌装更新')
		await tx.commit()
		return res
	} catch (error) {
		await tx.rollback().catch(() => {})
		throw error
	}
}

async function updateV1(user, data, requestId, token) {
	const id = normalizeString(data._id || data.id || data.recordId)
	if (!id) return { code: 400, msg: '缺少记录 ID' }
	const ignoreBottleFlowWarning = toBoolean(data.ignore_bottle_flow_warning ?? data.ignoreBottleFlowWarning, false)
	const oldRes = await fillings.doc(id).get()
	const oldDoc = (oldRes.data && oldRes.data[0]) || null
	if (!oldDoc) return { code: 404, msg: '记录不存在' }
	if (oldDoc.entry_source === 'pda_reweigh') {
		const identity = { bottle_no: oldDoc.bottle_no, record_type: oldDoc.record_type,
			fill_weight: oldDoc.fill_weight, date: oldDoc.filling_time || oldDoc.date,
			operator: oldDoc.operator, operator_id: oldDoc.operator_id }
		if (Object.entries(identity).some(([key, value]) => data[key] != null && String(data[key]) !== String(value)) ||
			['weight_start', 'weight_end', 'actual_net_weight', 'reweigh'].some(key => Object.prototype.hasOwnProperty.call(data, key))) {
			return { code: 409, msg: '复秤单的重量请通过复秤或人工更正入口修改；瓶号、作业时间和操作人保留原记录' }
		}
		const pending = await checkPendingFillingEdit(oldDoc)
		if (pending) return pending
		const changed = await fillings.where({ _id: id, source_version: oldDoc.source_version, updated_at: oldDoc.updated_at })
			.update({ remark: normalizeString(data.remark != null ? data.remark : oldDoc.remark), updated_at: Date.now(), source_version: Number(oldDoc.source_version) + 1 })
		return Number(changed.updated) ? { code: 0, msg: '备注已更新', data: {} } : { code: 409, msg: '原记录已变化，请刷新后重试' }
	}
	const weighingCorrection = resolveWeighingCorrection(data, oldDoc)
	if (!weighingCorrection.ok) return weighingCorrection
	const pendingEdit = await checkPendingFillingEdit(oldDoc)
	if (pendingEdit) return pendingEdit

	const dateInput = data.date != null ? data.date : oldDoc.date
	const fillingTime = readFillingTime(dateInput, oldDoc.filling_time || '')
	if (fillingTime === null) return { code: 400, msg: '灌装时间格式需为 yyyy-mm-dd-hh，小时为 00～23' }
	const date = normalizeFillingDate(dateInput, oldDoc.created_at)
	if (!date) return { code: 400, msg: '日期必填' }
	const recordType = normalizeRecordType(
		data.record_type != null ? data.record_type : oldDoc.record_type,
		DEFAULT_RECORD_TYPE
	)
	if (!recordType) return { code: 400, msg: '作业类型无效' }
	const inventoryLinked = isInventoryLinkedRecordType(recordType)
	const oldRecordType = normalizeRecordType(oldDoc.record_type, DEFAULT_RECORD_TYPE)
	const oldInventoryLinked = isInventoryLinkedRecordType(oldRecordType)
	const bottleNo = normalizeBottleNo(data.bottle_no != null ? data.bottle_no : oldDoc.bottle_no)
	if (inventoryLinked && !bottleNo) return { code: 400, msg: buildBottleRequiredMessage(recordType) }
	const oldBottleNo = normalizeBottleNo(oldDoc.bottle_no)
	if (inventoryLinked && bottleNo && (bottleNo !== oldBottleNo || !oldInventoryLinked)) {
		const archiveState = await getBottleArchiveStateByBottleNo(bottleNo)
		const archiveError = getBottleArchiveErrorMessage(archiveState)
		if (archiveError) return { code: 400, msg: archiveError }
	}
	const operatorName = normalizeOperatorName(
		data.operator != null ? data.operator : oldDoc.operator,
		oldDoc.created_by_name || user?.username
	)
	const operatorId = normalizeIdString(
		data.operator_id != null ? data.operator_id : (oldDoc.operator_id || oldDoc.created_by || user?._id)
	) || null
	const fillWeight = weighingCorrection.fields
		? weighingCorrection.fields.fill_weight
		: toNumber(data.fill_weight != null ? data.fill_weight : oldDoc.fill_weight, null)
	if (!(typeof fillWeight === 'number' && fillWeight > 0)) {
		return { code: 400, msg: '灌装重量必填且大于 0' }
	}
	if (inventoryLinked && bottleNo) {
		const hasDuplicate = await hasDuplicateFillingByDateBottle(date, bottleNo, id)
		if (hasDuplicate) {
			return { code: 409, msg: '同日期同瓶号记录已存在，请修改日期或瓶号' }
		}
	}
	const updateWarningBottleNos = inventoryLinked && bottleNo
		? (await require('./bottleCycleStoreLocal').filterLegacyBottleNosByCutover(db, dbCmd, [bottleNo], date)).legacyBottleNos
		: []
	const bottleFlowWarningResult = updateWarningBottleNos.length
		? await collectFillingBottleFlowWarningsSafely({
			date,
			bottleNos: updateWarningBottleNos,
			excludeFillingId: id
		})
		: { ok: true, data: [] }
	if (!bottleFlowWarningResult.ok) return bottleFlowWarningResult
	const bottleFlowWarnings = bottleFlowWarningResult.data || []
	if (!ignoreBottleFlowWarning && bottleFlowWarnings.length > 0) {
		return buildFillingBottleFlowWarningResponse(bottleFlowWarnings)
	}

	const now = Date.now()
	const updateDoc = {
		...(weighingCorrection.fields || {}),
		date,
		filling_time: fillingTime,
		bottle_no: bottleNo,
		record_type: recordType,
		operator: operatorName,
		operator_id: operatorId,
		fill_weight: fillWeight,
		remark: normalizeString(data.remark != null ? data.remark : oldDoc.remark),
		updated_at: now,
		source_version: Number(oldDoc.source_version || 0) + 1
	}
	const cycleAffectedNos = []
	if (oldInventoryLinked && oldBottleNo) cycleAffectedNos.push(oldBottleNo)
	if (inventoryLinked && bottleNo) cycleAffectedNos.push(bottleNo)
	const cycleRelevantChanged = Boolean(
		weighingCorrection.fields
		|| oldDoc.date !== date
		|| oldDoc.filling_time !== fillingTime
		|| oldBottleNo !== bottleNo
		|| oldRecordType !== recordType
		|| Number(oldDoc.fill_weight) !== Number(fillWeight)
	)
	const movementEventDay = normalizeEventDay(date, now)
	const movementEventAt = parseEventAt(fillingTime || date, now)
	const noteText = normalizeString(data.note || updateDoc.remark)
	try {
		// R4-05: Keep source filling CAS, fill bottle movement, gas inventory movement, and bottle cycle replay in ONE atomic tx!
		await runInFillingTx(async (tx, deadlineMs) => {
			const txFillings = tx.collection('crm_fillings')
			const res = await txFillings.where({
				_id: id,
				source_version: oldDoc.source_version == null ? dbCmd.exists(false) : oldDoc.source_version,
				updated_at: oldDoc.updated_at == null ? dbCmd.exists(false) : oldDoc.updated_at
			}).update(updateDoc)
			if (Number(res?.updated) !== 1) {
				throw Object.assign(new Error('原记录已变化，请重新核对'), { code: 409, cycleCode: 409 })
			}
			const txMov = tx.collection('crm_bottle_movements')
			await txMov.where({ source_id: id, type: 'fill' }).remove()
			if (inventoryLinked && bottleNo) {
				await txMov.add({
					bottle_no: bottleNo,
					type: 'fill',
					date,
					event_day: movementEventDay,
					event_at: movementEventAt,
					type_order: 20,
					source_type: 'filling',
					source_id: id,
					customer_id: null,
					customer_name: '',
					net_weight: fillWeight,
					loss_weight: null,
					note: noteText,
					created_at: now,
					created_by: user?._id || null,
					created_by_name: user?.username || ''
				})
			}
			await replaceGasInventoryMovementForFilling({
				sourceId: id,
				date: fillingTime || date,
				bottleNo,
				recordType,
				fillWeight,
				remark: noteText,
				now,
				user,
				txOrDb: tx
			})
			if (cycleRelevantChanged && cycleAffectedNos.length) {
				await rebuildFillingCyclesByNosInTx(tx, cycleAffectedNos, deadlineMs)
			}
		})
	} catch (error) {
		if (error?.cycleCode || error?.code === 409 || error?.code === 422) {
			return { code: error.cycleCode || error.code, msg: error.message || '灌装更新闭环校验失败' }
		}
		throw error
	}
	await replaceFillingStartLossAdjustmentForDoc({ ...oldDoc, ...updateDoc, _id: id }, user)

	const touchBottleNos = []
	if (oldInventoryLinked && oldBottleNo) touchBottleNos.push(oldBottleNo)
	if (inventoryLinked && bottleNo) touchBottleNos.push(bottleNo)
	const bottleStatusSyncRes = await syncBottleCurrentStatusByBottleNos(touchBottleNos)
	const touchTruckNos = []
	if (shouldTouchTruckAnomalyForFilling(oldRecordType, oldBottleNo)) touchTruckNos.push(oldBottleNo)
	if (shouldTouchTruckAnomalyForFilling(recordType, bottleNo)) touchTruckNos.push(bottleNo)
	const updateLegacyBottleSet = new Set()
	if (oldInventoryLinked && oldBottleNo) {
		const c1 = await require('./bottleCycleStoreLocal').filterLegacyBottleNosByCutover(db, dbCmd, [oldBottleNo], oldDoc.date)
		for (const no of c1.legacyBottleNos) updateLegacyBottleSet.add(no)
	}
	if (inventoryLinked && bottleNo) {
		const c2 = await require('./bottleCycleStoreLocal').filterLegacyBottleNosByCutover(db, dbCmd, [bottleNo], date)
		for (const no of c2.legacyBottleNos) updateLegacyBottleSet.add(no)
	}
	const updateLegacyBottleNos = [...updateLegacyBottleSet]
	const touchRes = (updateLegacyBottleNos.length || touchTruckNos.length)
		? await triggerAnomalyTouchV2(
			user,
			token,
			{
				bottleNos: updateLegacyBottleNos,
				truckNos: touchTruckNos
			},
			requestId
		)
		: { ok: true, warning: '' }
	const regWarnings = []
	const uniqueTouchBottleNos = Array.from(new Set((touchBottleNos || []).map((item) => normalizeBottleNo(item)).filter(Boolean)))
	const regEventWarning = await enqueueRegBridge(
		'enqueueEventV1',
		{
			source_type: 'filling',
			source_id: id,
			event_type: 'fill',
			bottle_nos: inventoryLinked && bottleNo ? [bottleNo] : [],
			event_at: movementEventAt,
			enqueue_snapshot: true
		},
		token,
		requestId,
		user,
		'filling_reg_enqueue_update_event_failed'
	)
	if (regEventWarning) regWarnings.push(regEventWarning)
	if (uniqueTouchBottleNos.length) {
		const regSnapshotWarning = await enqueueRegBridge(
			'enqueueSnapshotV1',
			{
				bottle_nos: uniqueTouchBottleNos,
				source_type: 'filling',
				source_id: id,
				event_at: movementEventAt
			},
			token,
			requestId,
			user,
			'filling_reg_enqueue_update_snapshot_failed'
		)
		if (regSnapshotWarning) regWarnings.push(regSnapshotWarning)
	}
	const regWarningText = regWarnings.join('；')
	await recordLog(
		user,
		'filling_update_v1',
		{
			id,
			...(weighingCorrection.fields ? { weighing_correction: {
				before: { weight_start: oldDoc.weight_start, weight_end: oldDoc.weight_end, actual_net_weight: oldDoc.actual_net_weight, fill_weight: oldDoc.fill_weight, source_version: oldDoc.source_version },
				after: { ...weighingCorrection.fields, source_version: updateDoc.source_version }
			} } : {}),
			bottle_no: bottleNo,
			record_type: recordType,
			operator: operatorName,
			bottle_status_updated_total: bottleStatusSyncRes.updated_total,
			bottle_status_skipped_pending_total: bottleStatusSyncRes.skipped_pending_total,
			touch_warning: touchRes.warning || '',
			reg_warning: regWarningText,
			bottle_flow_warning_overridden: ignoreBottleFlowWarning && bottleFlowWarnings.length > 0,
			bottle_flow_warning_count: bottleFlowWarnings.length,
			bottle_flow_warning_bottle_nos: bottleFlowWarnings.map((item) => normalizeBottleNo(item && item.bottle_no)).filter(Boolean)
		},
		requestId
	)
	const warningText = [touchRes.warning || '', regWarningText].filter(Boolean).join('；')
	return {
		code: 0,
		msg: warningText ? `更新成功（${warningText}）` : '更新成功',
		data: {
			warning: warningText,
			bottle_status_updated_total: bottleStatusSyncRes.updated_total,
			bottle_status_skipped_pending_total: bottleStatusSyncRes.skipped_pending_total,
			bottle_flow_warning_overridden: ignoreBottleFlowWarning && bottleFlowWarnings.length > 0,
			bottle_flow_warning_count: bottleFlowWarnings.length
		}
	}
}

async function removeV1(user, data, requestId, token) {
	const id = normalizeString(data._id || data.id || data.recordId)
	if (!id) return { code: 400, msg: '缺少记录 ID' }
	const oldRes = await fillings.doc(id).get()
	const oldDoc = (oldRes.data && oldRes.data[0]) || null
	if (!oldDoc) return { code: 404, msg: '记录不存在' }
	const pendingEdit = await checkPendingFillingEdit(oldDoc)
	if (pendingEdit) return pendingEdit
	const oldBottleNo = normalizeBottleNo(oldDoc.bottle_no)
	const oldRecordType = normalizeRecordType(oldDoc.record_type, DEFAULT_RECORD_TYPE)

	// P0-03: Execute filling removal, complete-paginated inventory/movement cleanup, version check, consumed_filling_id clear, and cycle replay in ONE atomic tx!
	const replayMod = require('./bottleCycleReplayLocal')
	const txDeadlineMs = createTxDeadlineMs()
	const removeTx = await db.startTransaction()
	const txFirst = res => (Array.isArray(res?.data) ? res.data[0] : res?.data) || null
	try {
		const currentDoc = txFirst(await removeTx.collection('crm_fillings').doc(id).get())
		if (!currentDoc) {
			throw Object.assign(new Error('记录不存在'), { code: 404, cycleCode: 404 })
		}
		if (currentDoc.source_version !== oldDoc.source_version || currentDoc.updated_at !== oldDoc.updated_at) {
			throw Object.assign(new Error('原灌装记录已并发变化，请刷新后再删除'), { code: 409, cycleCode: 409 })
		}
		const txGasRows = await replayMod.readAllCompleteInTx(removeTx, dbCmd, 'crm_gas_inventory_movements', { source_type: 'filling', source_id: id }, { deadlineMs: txDeadlineMs })
		for (const gDoc of txGasRows) {
			if (gDoc?._id) await removeTx.collection('crm_gas_inventory_movements').doc(gDoc._id).remove()
		}
		const txFillMovRows = await replayMod.readAllCompleteInTx(removeTx, dbCmd, 'crm_bottle_movements', { source_id: id, type: 'fill' }, { deadlineMs: txDeadlineMs })
		for (const mDoc of txFillMovRows) {
			if (mDoc?._id) await removeTx.collection('crm_bottle_movements').doc(mDoc._id).remove()
		}
		const txAdjMovRows = await replayMod.readAllCompleteInTx(removeTx, dbCmd, 'crm_bottle_movements', { source_id: id, adjust_reason: FILLING_START_LOSS_ADJUST_REASON }, { deadlineMs: txDeadlineMs })
		for (const aDoc of txAdjMovRows) {
			if (aDoc?._id) await removeTx.collection('crm_bottle_movements').doc(aDoc._id).remove()
		}
		await removeTx.collection('crm_fillings').doc(id).remove()
		if (isInventoryLinkedRecordType(oldRecordType) && oldBottleNo) {
			const { bottleKey } = require('./returnReweighRules')
			const retKey = bottleKey(oldBottleNo)
			const retHead = txFirst(await removeTx.collection('crm_return_reweigh_state').doc(retKey).get())
			if (retHead && retHead.consumed_filling_id === id) {
				await removeTx.collection('crm_return_reweigh_state').doc(retKey).update({ consumed_filling_id: '' })
			}
			const nums = /^\d+$/.test(oldBottleNo) ? [oldBottleNo, Number(oldBottleNo)] : [oldBottleNo]
			const bRes = await removeTx.collection('crm_bottles').where({ bottle_no: dbCmd.in(nums) }).limit(2).get()
			const bList = Array.isArray(bRes?.data) ? bRes.data : []
			if (bList.length !== 1) {
				throw Object.assign(new Error(bList.length > 1 ? `瓶号 ${oldBottleNo} 存在多个档案，禁止静默跳过闭环重放` : `瓶号 ${oldBottleNo} 缺少钢瓶档案，无法安全重放闭环`), { code: 409, cycleCode: 409 })
			}
			await replayMod.rebuildBottleCycleInTx(removeTx, dbCmd, bList[0], { deadlineMs: txDeadlineMs })
		}
		assertTxWithinBudget(txDeadlineMs, '删除灌装')
		await removeTx.commit()
	} catch (error) {
		await removeTx.rollback().catch(() => {})
		if (error?.cycleCode) return { code: error.cycleCode, msg: error.message }
		throw error
	}
	const bottleStatusSyncRes = await syncBottleCurrentStatusByBottleNos(
		isInventoryLinkedRecordType(oldRecordType) && oldBottleNo ? [oldBottleNo] : []
	)
	const removeBottleTargets = isInventoryLinkedRecordType(oldRecordType) && oldBottleNo
		? (await require('./bottleCycleStoreLocal').filterLegacyBottleNosByCutover(db, dbCmd, [oldBottleNo], oldDoc.date)).legacyBottleNos
		: []
	const removeTruckTargets = shouldTouchTruckAnomalyForFilling(oldRecordType, oldBottleNo) ? [oldBottleNo] : []
	const touchRes = (removeBottleTargets.length || removeTruckTargets.length)
		? await triggerAnomalyTouchV2(
			user,
			token,
			{
				bottleNos: removeBottleTargets,
				truckNos: removeTruckTargets
			},
			requestId
		)
		: { ok: true, warning: '' }
	const regWarning = await enqueueRegBridge(
		'enqueueSnapshotV1',
		{
			bottle_nos: isInventoryLinkedRecordType(oldRecordType) && oldBottleNo ? [oldBottleNo] : [],
			source_type: 'filling',
			source_id: id,
			event_at: Date.now()
		},
		token,
		requestId,
		user,
		'filling_reg_enqueue_remove_failed'
	)
	const warningText = [touchRes.warning || '', regWarning].filter(Boolean).join('；')
	await recordLog(
		user,
		'filling_remove_v1',
		{
			id,
			bottle_no: oldBottleNo,
			bottle_status_updated_total: bottleStatusSyncRes.updated_total,
			bottle_status_skipped_pending_total: bottleStatusSyncRes.skipped_pending_total,
			touch_warning: touchRes.warning || '',
			reg_warning: regWarning || ''
		},
		requestId
	)
	return {
		code: 0,
		msg: warningText ? `删除成功（${warningText}）` : '删除成功',
		data: {
			warning: warningText,
			bottle_status_updated_total: bottleStatusSyncRes.updated_total,
			bottle_status_skipped_pending_total: bottleStatusSyncRes.skipped_pending_total
		}
	}
}

function parseBatchCreateRows(batchText, defaultWeight, inputMode = 'net') {
	const lines = String(batchText || '').split(/\r?\n/)
	const seenBottleNos = new Set()
	const validRows = []
	const invalidItems = []
	let nonEmptyTotal = 0
	let duplicateTotal = 0

	for (let i = 0; i < lines.length; i += 1) {
		const raw = normalizeString(lines[i])
		if (!raw) continue
		nonEmptyTotal += 1
		const tokens = raw
			.split(/[\s,，;；]+/)
			.map((item) => normalizeString(item))
			.filter(Boolean)
		const bottleNo = normalizeBottleNo(tokens[0])
		if (!bottleNo) {
			invalidItems.push({ line_no: i + 1, bottle_no: '', error: '瓶号为空' })
			continue
		}
		let fillWeight = defaultWeight
		let weightStart = null
		let weightEnd = null
		if (inputMode === 'after_fill_total') {
			if (tokens.length !== 3) {
				invalidItems.push({
					line_no: i + 1,
					bottle_no: bottleNo,
					error: '批量总重必须为三列：瓶号,瓶子上秤重量,灌装完重量'
				})
				continue
			}
			weightStart = toNumber(tokens[1], null)
			weightEnd = toNumber(tokens[2], null)
			if (!(typeof weightStart === 'number' && weightStart > 0)) {
				invalidItems.push({
					line_no: i + 1,
					bottle_no: bottleNo,
					error: '瓶子上秤重量无效（需大于 0）'
				})
				continue
			}
			if (!(typeof weightEnd === 'number' && weightEnd > 0)) {
				invalidItems.push({
					line_no: i + 1,
					bottle_no: bottleNo,
					error: '灌装完重量无效（需大于 0）'
				})
				continue
			}
			if (!(weightEnd > weightStart)) {
				invalidItems.push({
					line_no: i + 1,
					bottle_no: bottleNo,
					error: '灌装完重量必须大于瓶子上秤重量'
				})
				continue
			}
			fillWeight = roundTo(weightEnd - weightStart, 3)
		} else {
			if (tokens[1]) {
				fillWeight = toNumber(tokens[1], null)
			}
			if (!(typeof fillWeight === 'number' && fillWeight > 0)) {
				invalidItems.push({
					line_no: i + 1,
					bottle_no: bottleNo,
					error: '灌装净重无效（需大于 0）'
				})
				continue
			}
		}
		if (seenBottleNos.has(bottleNo)) {
			duplicateTotal += 1
			invalidItems.push({
				line_no: i + 1,
				bottle_no: bottleNo,
				error: '批量内容内瓶号重复'
			})
			continue
		}
		seenBottleNos.add(bottleNo)
		const row = {
			line_no: i + 1,
			bottle_no: bottleNo
		}
		if (inputMode === 'after_fill_total') {
			row.weight_start = roundTo(weightStart, 3)
			row.weight_end = roundTo(weightEnd, 3)
			row.actual_net_weight = fillWeight
			row.fill_weight = fillWeight
		} else {
			row.fill_weight = fillWeight
		}
		validRows.push(row)
	}

	return {
		non_empty_total: nonEmptyTotal,
		valid_rows: validRows,
		invalid_items: invalidItems,
		duplicate_total: duplicateTotal
	}
}

async function findExistingBottleNosByDate(date, bottleNos = []) {
	const normalized = Array.from(new Set((bottleNos || []).map((item) => normalizeBottleNo(item)).filter(Boolean)))
	if (!normalized.length) return new Set()
	const existed = new Set()
	const chunkSize = 200
	for (let i = 0; i < normalized.length; i += chunkSize) {
		const chunk = normalized.slice(i, i + chunkSize)
		const rows = await readComplete(fillings, { date, bottle_no: dbCmd.in(chunk) }, {
			command: dbCmd, field: { bottle_no: true }, source: 'existing_fillings'
		})
		for (let j = 0; j < rows.length; j += 1) {
			const bottleNo = normalizeBottleNo(rows[j] && rows[j].bottle_no)
			if (bottleNo) existed.add(bottleNo)
		}
	}
	return existed
}

function parseBatchCreatePayload(data = {}) {
	const preview = Boolean(data.preview)
	const date = normalizeFillingDate(data.date)
	const fillingTime = readFillingTime(data.date)
	if (fillingTime === null) return { ok: false, msg: '灌装时间格式需为 yyyy-mm-dd-hh，小时为 00～23' }
	const batchText = normalizeString(data.batch_text || data.batchText)
	const remark = normalizeString(data.remark)
	const recordType = normalizeRecordType(data.record_type || data.recordType, DEFAULT_RECORD_TYPE)
	const requestedInputMode = normalizeInputMode(data.input_mode || data.inputMode, 'net')
	const inputMode = resolveInputModeByRecordType(recordType, requestedInputMode, 'net')
	const defaultWeightRaw = normalizeString(data.default_fill_weight || data.defaultFillWeight)
	if (!isValidDateString(date)) return { ok: false, msg: '灌装日期格式无效' }
	if (normalizeString(data.record_type || data.recordType) && !recordType) {
		return { ok: false, msg: '作业类型无效' }
	}
	if (!inputMode) return { ok: false, msg: '录入模式无效' }
	if (!batchText) return { ok: false, msg: '批量内容为空' }
	let defaultWeight = null
	if (inputMode === 'net' && defaultWeightRaw) {
		defaultWeight = toNumber(defaultWeightRaw, null)
		if (!(typeof defaultWeight === 'number' && defaultWeight > 0)) {
			return { ok: false, msg: '默认净重无效（需大于 0）' }
		}
	}
	const parsedRows = parseBatchCreateRows(batchText, defaultWeight, inputMode)
	if (parsedRows.valid_rows.length > BATCH_UPDATE_LIMIT) {
		return { ok: false, msg: `单次最多新增 ${BATCH_UPDATE_LIMIT} 条，请拆批执行` }
	}
	return {
		ok: true,
		data: {
			preview,
			date,
			filling_time: fillingTime,
			record_type: recordType,
			input_mode: inputMode,
			requested_input_mode: requestedInputMode,
			remark,
			default_fill_weight: defaultWeight,
			parsed_rows: parsedRows
		}
	}
}

async function batchCreateV1(user, data, requestId, token) {
	const parsed = parseBatchCreatePayload(data)
	if (!parsed.ok) return { code: 400, msg: parsed.msg }
	const payload = parsed.data
	const ignoreBottleFlowWarning = toBoolean(data.ignore_bottle_flow_warning ?? data.ignoreBottleFlowWarning, false)
	const inventoryLinked = isInventoryLinkedRecordType(payload.record_type)
	const operatorName = normalizeOperatorName(data.operator, user?.username)
	const operatorId = normalizeIdString(data.operator_id || data.operatorId || user?._id) || null
	const parsedRows = payload.parsed_rows
	const validRows = parsedRows.valid_rows

	const existedBottleNoSet = inventoryLinked
		? await findExistingBottleNosByDate(
			payload.date,
			validRows.map((row) => row.bottle_no)
		)
		: new Set()
	const bottleArchiveMap = inventoryLinked
		? await getBottleArchiveMapByBottleNos(validRows.map((row) => row.bottle_no))
		: new Map()
	const toCreateRows = []
	const existingItems = []
	const invalidItems = [...parsedRows.invalid_items]
	for (let i = 0; i < validRows.length; i += 1) {
		const row = validRows[i]
		if (inventoryLinked) {
			const archiveState = bottleArchiveMap.get(row.bottle_no)
			const archiveError = getBottleArchiveErrorMessage(archiveState)
			if (archiveError) {
				invalidItems.push({
					line_no: row.line_no,
					bottle_no: row.bottle_no,
					error: archiveError
				})
				continue
			}
			if (existedBottleNoSet.has(row.bottle_no)) {
				existingItems.push({
					line_no: row.line_no,
					bottle_no: row.bottle_no,
					error: '同日期同瓶号记录已存在'
				})
				continue
			}
		}
		if (payload.input_mode === 'after_fill_total') {
			const basis = inventoryLinked ? await findLatestBackBasisByBottleNo(row.bottle_no, payload.date) : null
			if (!basis || basis.pending) {
				toCreateRows.push({
					...row,
					basis_missing: true,
					loss_match_status: basis?.pending ? 'deferred_back_pending' : 'pending'
				})
				continue
			}
			toCreateRows.push({
				...row,
				basis_value: basis.value,
				basis_source: basis.source,
				basis_ref: basis.ref,
				basis_date: basis.date,
				start_loss_weight: roundTo(basis.value - row.weight_start, 3),
				loss_match_status: 'matched'
			})
			continue
		}
		toCreateRows.push(row)
	}

	const bottleFlowWarningResult = inventoryLinked
		? await collectFillingBottleFlowWarningsSafely({
			date: payload.date,
			bottleNos: toCreateRows.map((row) => row.bottle_no)
		})
		: { ok: true, data: [] }
	if (!bottleFlowWarningResult.ok) return bottleFlowWarningResult
	const bottleFlowWarnings = bottleFlowWarningResult.data || []
	const bottleFlowWarningMap = new Map()
	for (let i = 0; i < bottleFlowWarnings.length; i += 1) {
		const item = bottleFlowWarnings[i]
		const bottleNo = normalizeBottleNo(item && item.bottle_no)
		if (!bottleNo || bottleFlowWarningMap.has(bottleNo)) continue
		bottleFlowWarningMap.set(bottleNo, item)
	}

	if (payload.preview) {
		return {
			code: 0,
			msg: 'ok',
			data: {
				date: payload.date,
				filling_time: payload.filling_time,
				target_total: toCreateRows.length,
				invalid_total: invalidItems.length,
				duplicate_total: parsedRows.duplicate_total,
				existing_total: existingItems.length,
				read_complete: true,
				warning_total: bottleFlowWarnings.length,
				pending_basis_total: toCreateRows.filter((row) => row.basis_missing === true).length,
				summary_text: buildFillingBottleFlowWarningSummaryText(bottleFlowWarnings),
				sample_bottle_nos: toSampleBottleNos(toCreateRows),
				create_items: [...toCreateRows].sort((a, b) => {
					const priority = (row) => bottleFlowWarningMap.has(row.bottle_no) ? 0 : row.basis_missing === true ? 1 : 2
					return priority(a) - priority(b) || a.line_no - b.line_no
				}).slice(0, BATCH_PREVIEW_DETAIL_LIMIT).map((row) => ({
					line_no: row.line_no,
					bottle_no: row.bottle_no,
					fill_weight: row.fill_weight,
					weight_start: row.weight_start,
					weight_end: row.weight_end,
					actual_net_weight: row.actual_net_weight,
					basis_value: row.basis_value,
					basis_source: row.basis_source,
					basis_ref: row.basis_ref,
					basis_date: row.basis_date,
					start_loss_weight: row.start_loss_weight,
					loss_match_status: row.loss_match_status || '',
					basis_missing: Boolean(row.basis_missing),
					warning_reason: bottleFlowWarningMap.get(row.bottle_no)?.reason || '',
					warning_status_code: bottleFlowWarningMap.get(row.bottle_no)?.status_code || '',
					warning_last_out_date: bottleFlowWarningMap.get(row.bottle_no)?.last_out_date || '',
					warning_last_out_customer_name: bottleFlowWarningMap.get(row.bottle_no)?.last_out_customer_name || ''
				})),
				warning_items: bottleFlowWarnings.slice(0, BATCH_PREVIEW_DETAIL_LIMIT),
				existing_items: existingItems.slice(0, BATCH_PREVIEW_DETAIL_LIMIT),
				invalid_items: invalidItems.slice(0, BATCH_PREVIEW_DETAIL_LIMIT),
				limit: BATCH_UPDATE_LIMIT
			}
		}
	}

	if (!ignoreBottleFlowWarning && bottleFlowWarnings.length > 0) {
		return buildFillingBottleFlowWarningResponse(bottleFlowWarnings)
	}

	const awaitingWeigh = toCreateRows.filter(row => row.loss_match_status === 'deferred_back_pending')
	if (awaitingWeigh.length) return {
		code: 409, msg: '请先完成回站补称，再保存灌后总重。本批未写入。',
		data: { pending_basis_total: awaitingWeigh.length, pending_bottle_nos: awaitingWeigh.map(row => row.bottle_no) }
	}
	const docs = toCreateRows.map((row) => {
		const now = Date.now()
		const remark = payload.input_mode === 'after_fill_total' ? buildStartScaleFillRemark(payload.remark, row) : payload.remark
		return {
			date: payload.date, filling_time: payload.filling_time, bottle_no: row.bottle_no, record_type: payload.record_type,
			operator: operatorName, operator_id: operatorId, fill_weight: row.fill_weight,
			weight_start: row.weight_start == null ? null : row.weight_start,
			weight_end: row.weight_end == null ? null : row.weight_end,
			actual_net_weight: row.actual_net_weight == null ? null : row.actual_net_weight,
			remark, created_at: now, updated_at: now, created_by: user._id, created_by_name: user.username || ''
		}
	})
	return submitPreparedFillings(user, data, docs, {
		date: payload.date, filling_time: payload.filling_time, total: parsedRows.non_empty_total,
		failed: invalidItems.length + existingItems.length,
		failed_items: [...invalidItems, ...existingItems].slice(0, 200),
		bottle_flow_warning_overridden: ignoreBottleFlowWarning && bottleFlowWarnings.length > 0,
		bottle_flow_warning_count: bottleFlowWarnings.length
	})
}

function parseBatchUpdateOperatorPayload(data = {}) {
	const preview = Boolean(data.preview)
	const selector = data.selector && typeof data.selector === 'object' ? data.selector : {}
	const ids = normalizeUniqueIds(data.ids || selector.ids)
	const operator = normalizeOperatorName(data.operator || data.target_operator || data.targetOperator)
	const operatorId = normalizeIdString(data.operator_id || data.operatorId || data.target_operator_id || data.targetOperatorId)
	const expectedDate = normalizeString(data.expected_date || data.expectedDate)
	const expectedOperator = normalizeOperatorName(data.expected_operator || data.expectedOperator)
	const confirmText = normalizeString(data.confirm_text || data.confirmText)

	if (!ids.length) return { ok: false, msg: '缺少待修正记录 ID' }
	if (ids.length > OPERATOR_BATCH_UPDATE_LIMIT) {
		return { ok: false, msg: `单次最多修正 ${OPERATOR_BATCH_UPDATE_LIMIT} 条记录` }
	}
	if (!operator) return { ok: false, msg: '目标录入员必填' }
	if (!operatorId) return { ok: false, msg: '目标录入员 ID 必填' }
	if (!isValidDateString(expectedDate)) return { ok: false, msg: '预期灌装日期格式无效' }
	if (!expectedOperator) return { ok: false, msg: '原录入员必填' }
	if (operator === expectedOperator) return { ok: false, msg: '目标录入员不能与原录入员相同' }
	if (!preview && confirmText !== OPERATOR_UPDATE_CONFIRM_TEXT) {
		return { ok: false, msg: '缺少批量修正确认口令' }
	}

	return {
		ok: true,
		data: {
			preview,
			ids,
			operator,
			operator_id: operatorId,
			expected_date: expectedDate,
			expected_operator: expectedOperator
		}
	}
}

async function fetchOperatorRepairRows(ids = []) {
	if (!ids.length) return []
	const res = await fillings
		.where({ _id: dbCmd.in(ids) })
		.field({
			entry_source: true,
			_id: true,
			bottle_no: true,
			date: true,
			filling_time: true,
			operator: true,
			operator_id: true,
			fill_weight: true,
			weight_start: true,
			weight_end: true,
			actual_net_weight: true,
			remark: true,
			created_at: true,
			updated_at: true,
			created_by: true,
			created_by_name: true
		})
		.limit(ids.length)
		.get()
	return Array.isArray(res && res.data) ? res.data : []
}

async function batchUpdateOperatorV1(user, data, requestId) {
	const parsed = parseBatchUpdateOperatorPayload(data)
	if (!parsed.ok) return { code: 400, msg: parsed.msg }
	const payload = parsed.data
	const beforeRows = await fetchOperatorRepairRows(payload.ids)
	if (beforeRows.some(row => row.entry_source === 'pda_reweigh')) return { code: 409, msg: '复秤单保留原录入员，不能批量更改' }
	const inspection = inspectOperatorRepairRows(beforeRows, payload)

	if (payload.preview) {
		return {
			code: 0,
			msg: inspection.ready ? '预览通过' : '预览发现前置条件不匹配',
			data: {
				preview: true,
				ready: inspection.ready,
				expected_date: payload.expected_date,
				expected_operator: payload.expected_operator,
				operator: payload.operator,
				operator_id: payload.operator_id,
				target_total: inspection.target_total,
				matched_total: inspection.matched_total,
				mismatch_total: inspection.mismatch_total,
				mismatch_items: inspection.mismatch_items,
				items: inspection.items,
				confirm_text: OPERATOR_UPDATE_CONFIRM_TEXT
			}
		}
	}

	if (!inspection.ready) {
		return {
			code: 409,
			msg: '修正前置条件已变化，未更新任何记录',
			data: {
				preview: false,
				ready: false,
				target_total: inspection.target_total,
				matched_total: inspection.matched_total,
				mismatch_total: inspection.mismatch_total,
				mismatch_items: inspection.mismatch_items
			}
		}
	}

	for (const id of payload.ids) {
		const pendingEdit = await checkPendingFillingEditById(id)
		if (pendingEdit) return pendingEdit
	}
	const now = Date.now()
	const updateRes = await fillings
		.where({
			_id: dbCmd.in(payload.ids),
			date: payload.expected_date,
			operator: payload.expected_operator,
			entry_source: dbCmd.neq('pda_reweigh')
		})
		.update({
			operator: payload.operator,
			operator_id: payload.operator_id,
			updated_at: now
		})
	const updatedTotal = Number(updateRes && (updateRes.updated ?? updateRes.updatedCount)) || 0
	const afterRows = await fetchOperatorRepairRows(payload.ids)
	const afterMap = new Map(
		afterRows
			.map((row) => [normalizeString(row && row._id), row])
			.filter((item) => item[0])
	)
	const failedItems = payload.ids
		.map((id) => {
			const row = afterMap.get(id) || null
			if (!row) return { _id: id, bottle_no: '', error: '更新后记录不存在' }
			if (
				normalizeString(row.operator) !== payload.operator
				|| normalizeIdString(row.operator_id) !== payload.operator_id
			) {
				return {
					_id: id,
					bottle_no: normalizeBottleNo(row.bottle_no),
					error: '更新后录入员未匹配目标值'
				}
			}
			return null
		})
		.filter(Boolean)
	const success = payload.ids.length - failedItems.length

	await recordLog(
		user,
		failedItems.length ? 'filling_batch_update_operator_v1_failed' : 'filling_batch_update_operator_v1',
		{
			record_ids: payload.ids,
			expected_date: payload.expected_date,
			expected_operator: payload.expected_operator,
			operator: payload.operator,
			operator_id: payload.operator_id,
			total: payload.ids.length,
			updated_total: updatedTotal,
			success,
			failed: failedItems.length,
			failed_items: failedItems
		},
		requestId
	)

	if (failedItems.length || updatedTotal !== payload.ids.length) {
		return {
			code: 500,
			msg: '批量修正后复核未全部通过',
			data: {
				preview: false,
				total: payload.ids.length,
				updated_total: updatedTotal,
				success,
				failed: failedItems.length,
				failed_items: failedItems
			}
		}
	}

	return {
		code: 0,
		msg: '录入员批量修正完成',
		data: {
			preview: false,
			total: payload.ids.length,
			updated_total: updatedTotal,
			success,
			failed: 0,
			operator: payload.operator,
			operator_id: payload.operator_id,
			updated_at: now
		}
	}
}

function parseBatchUpdateDatePayload(data = {}) {
	const preview = Boolean(data.preview)
	const scopeMode = normalizeString(data.scope_mode || data.scopeMode).toLowerCase()
	const newDate = normalizeFillingDate(data.new_date || data.newDate)
	const fillingTime = readFillingTime(data.new_date || data.newDate)
	if (fillingTime === null) return { ok: false, msg: '灌装时间格式需为 yyyy-mm-dd-hh，小时为 00～23' }
	if (!['ids', 'filter'].includes(scopeMode)) {
		return { ok: false, msg: '批量范围无效' }
	}
	if (!isValidDateString(newDate)) {
		return { ok: false, msg: '新灌装日期格式无效' }
	}

	const selector = data.selector && typeof data.selector === 'object' ? data.selector : {}
	if (scopeMode === 'ids') {
		const ids = normalizeUniqueIds(selector.ids)
		if (!ids.length) return { ok: false, msg: '勾选子集为空，请先勾选记录' }
		if (ids.length > BATCH_UPDATE_LIMIT) {
			return { ok: false, msg: `单次最多更新 ${BATCH_UPDATE_LIMIT} 条，请缩小范围` }
		}
		return {
			ok: true,
			data: {
				preview,
				scope_mode: 'ids',
				selector: { ids },
				new_date: newDate, filling_time: fillingTime
			}
		}
	}

	const filterResult = buildListWhereByFilter(selector)
	if (!filterResult.ok) {
		return { ok: false, msg: filterResult.msg || '筛选参数无效' }
	}
	const hasFilter = Boolean(
		filterResult.filters.bottle_no ||
		filterResult.filters.operator ||
		filterResult.filters.record_type ||
		filterResult.filters.sale_state ||
		filterResult.filters.dateStart ||
		filterResult.filters.dateEnd
	)
	if (!hasFilter) {
		return { ok: false, msg: '按筛选全量模式至少填写一个筛选条件' }
	}
	return {
		ok: true,
		data: {
			preview,
			scope_mode: 'filter',
			where: filterResult.where,
			selector: filterResult.filters,
			new_date: newDate, filling_time: fillingTime
		}
	}
}

function toSampleBottleNos(rows = []) {
	return rows
		.map((row) => normalizeBottleNo(row && row.bottle_no))
		.filter(Boolean)
		.slice(0, 20)
}

async function batchUpdateDateV1(user, data, requestId, token) {
	const parsed = parseBatchUpdateDatePayload(data)
	if (!parsed.ok) return { code: 400, msg: parsed.msg }
	const payload = parsed.data

	let targetRows = []
	let missingIds = []
	if (payload.scope_mode === 'ids') {
		const ids = payload.selector.ids
		const res = await fillings
			.where({ _id: dbCmd.in(ids) })
			.field({
				entry_source: true,
				_id: true,
				bottle_no: true,
				date: true,
				filling_time: true,
				record_type: true,
				fill_weight: true,
				weight_start: true,
				weight_end: true,
				actual_net_weight: true,
				created_at: true,
				updated_at: true,
				source_version: true,
				created_by: true,
				created_by_name: true
			})
			.get()
		targetRows = Array.isArray(res.data) ? res.data : []
		const foundIds = new Set(targetRows.map((row) => normalizeString(row && row._id)).filter(Boolean))
		missingIds = ids.filter((id) => !foundIds.has(id))
	} else {
		const rowsRes = await fetchFillingsByWhere(payload.where, BATCH_UPDATE_LIMIT)
		if (!rowsRes.ok) return { code: 400, msg: rowsRes.msg }
		targetRows = rowsRes.data || []
	}

	const sampleBottleNos = toSampleBottleNos(targetRows)
	if (payload.preview) {
		return {
			code: 0,
			msg: 'ok',
			data: {
				scope_mode: payload.scope_mode,
				new_date: payload.new_date, filling_time: payload.filling_time,
				target_total: targetRows.length,
				missing_total: missingIds.length,
				missing_ids: missingIds.slice(0, 50),
				sample_bottle_nos: sampleBottleNos,
				limit: BATCH_UPDATE_LIMIT
			}
		}
	}

	const failedItems = missingIds.map((id) => ({
		_id: id,
		bottle_no: '',
		error: '记录不存在'
	}))
	let success = 0
	const touchedBottleNos = []
	const touchedBottleDatePairs = []
	const touchedTruckNos = []
	const now = Date.now()
	const eventDay = normalizeEventDay(payload.new_date, now)
	const eventAt = parseEventAt(payload.filling_time || payload.new_date, now)

	for (let i = 0; i < targetRows.length; i += 1) {
		const row = targetRows[i]
		const rowId = normalizeString(row && row._id)
		const bottleNo = normalizeBottleNo(row && row.bottle_no)
		const rowRecordType = normalizeRecordType(row && row.record_type, DEFAULT_RECORD_TYPE)
		const inventoryLinked = isInventoryLinkedRecordType(rowRecordType)
		if (!rowId) {
			failedItems.push({
				_id: rowId || '',
				bottle_no: bottleNo || '',
				error: '记录数据不完整'
			})
			continue
		}
		if (inventoryLinked && !bottleNo) {
			failedItems.push({
				_id: rowId,
				bottle_no: '',
				error: buildBottleRequiredMessage(rowRecordType)
			})
			continue
		}
		try {
			const pendingEdit = await checkPendingFillingEditById(rowId)
			if (pendingEdit) throw new Error(pendingEdit.msg)
			if (row.entry_source === 'pda_reweigh') throw new Error('复秤单保留原灌装时间，不能批量调整日期')
			if (inventoryLinked && bottleNo) {
				const hasDuplicate = await hasDuplicateFillingByDateBottle(payload.new_date, bottleNo, rowId)
				if (hasDuplicate) {
					failedItems.push({
						_id: rowId,
						bottle_no: bottleNo,
						error: '目标日期已存在同瓶号记录'
					})
					continue
				}
			}
			const updatedAt = Date.now()
			const updatePayload = {
				date: payload.new_date,
				filling_time: payload.filling_time,
				updated_at: updatedAt,
				source_version: Number(row.source_version || 0) + 1
			}
			let actualOldDate = row.date
			let actualBottleNo = bottleNo
			await runInFillingTx(async (tx, deadlineMs) => {
				const liveRow = firstTxDoc(await tx.collection('crm_fillings').doc(rowId).get())
				if (!liveRow) throw Object.assign(new Error('原灌装记录已不存在'), { code: 404, cycleCode: 404 })
				if (liveRow.source_version !== row.source_version || liveRow.updated_at !== row.updated_at) {
					throw Object.assign(new Error('原灌装记录已并发变化，请刷新重试'), { code: 409, cycleCode: 409 })
				}
				actualOldDate = liveRow.date
				actualBottleNo = normalizeBottleNo(liveRow.bottle_no)
				const updRes = await tx.collection('crm_fillings').where({
					_id: rowId,
					source_version: liveRow.source_version == null ? dbCmd.exists(false) : liveRow.source_version,
					updated_at: liveRow.updated_at == null ? dbCmd.exists(false) : liveRow.updated_at
				}).update(updatePayload)
				if (Number(updRes?.updated) !== 1) throw Object.assign(new Error('原灌装记录版本冲突'), { code: 409, cycleCode: 409 })
				const liveInventoryLinked = isInventoryLinkedRecordType(normalizeRecordType(liveRow.record_type, DEFAULT_RECORD_TYPE))
				const txMov = tx.collection('crm_bottle_movements')
				if (liveInventoryLinked) {
					await txMov.where({ source_id: rowId, type: 'fill' }).update({
						date: payload.new_date,
						event_day: eventDay,
						event_at: eventAt
					})
				} else {
					await txMov.where({ source_id: rowId, type: 'fill' }).remove()
				}
				await updateGasInventoryMovementDateForFilling({
					liveRow,
					sourceId: rowId,
					date: payload.filling_time || payload.new_date,
					now,
					txOrDb: tx
				})
				if (liveInventoryLinked && actualBottleNo) {
					await rebuildFillingCyclesByNosInTx(tx, [actualBottleNo], deadlineMs)
				}
			})
			await replaceFillingStartLossAdjustmentForDoc({ ...row, date: payload.new_date, filling_time: payload.filling_time, updated_at: updatedAt, source_version: updatePayload.source_version, _id: rowId }, user)
			success += 1
			if (inventoryLinked && actualBottleNo) {
				touchedBottleNos.push(actualBottleNo)
				touchedBottleDatePairs.push({ no: actualBottleNo, oldDate: actualOldDate, newDate: payload.new_date })
			}
			if (shouldTouchTruckAnomalyForFilling(rowRecordType, actualBottleNo)) touchedTruckNos.push(actualBottleNo)
		} catch (err) {
			failedItems.push({
				_id: rowId,
				bottle_no: bottleNo,
				error: normalizeString(err && err.message) || '更新失败'
			})
		}
	}

	const bottleStatusSyncRes = await syncBottleCurrentStatusByBottleNos(touchedBottleNos)
	const batchCycleStore = require('./bottleCycleStoreLocal')
	const batchPolicy = await batchCycleStore.readPolicy(db)
	const batchLegacySet = new Set()
	for (const pair of touchedBottleDatePairs) {
		for (const day of [pair.oldDate, pair.newDate].filter(Boolean)) {
			const c = await batchCycleStore.filterLegacyBottleNosByCutover(db, dbCmd, [pair.no], day, { policy: batchPolicy })
			for (const no of c.legacyBottleNos) batchLegacySet.add(no)
		}
	}
	const batchLegacyBottleNos = [...batchLegacySet]
	const touchRes = (batchLegacyBottleNos.length || touchedTruckNos.length)
		? await triggerAnomalyTouchV2(
			user,
			token,
			{
				bottleNos: batchLegacyBottleNos,
				truckNos: touchedTruckNos
			},
			requestId
		)
		: { ok: true, warning: '' }
	await recordLog(
		user,
		'filling_batch_update_date_v1',
		{
			scope_mode: payload.scope_mode,
			selector:
				payload.scope_mode === 'ids'
					? { ids_count: payload.selector.ids.length }
					: (payload.selector || {}),
			new_date: payload.new_date, filling_time: payload.filling_time,
			total: targetRows.length + missingIds.length,
			success,
			failed: failedItems.length,
			bottle_status_updated_total: bottleStatusSyncRes.updated_total,
			bottle_status_skipped_pending_total: bottleStatusSyncRes.skipped_pending_total,
			touch_warning: touchRes.warning || ''
		},
		requestId
	)

	return {
		code: 0,
		msg: touchRes.warning ? `批量更新完成（${touchRes.warning}）` : '批量更新完成',
		data: {
			scope_mode: payload.scope_mode,
			new_date: payload.new_date, filling_time: payload.filling_time,
			total: targetRows.length + missingIds.length,
			success,
			failed: failedItems.length,
			failed_items: failedItems.slice(0, 200),
			bottle_status_updated_total: bottleStatusSyncRes.updated_total,
			bottle_status_skipped_pending_total: bottleStatusSyncRes.skipped_pending_total,
			warning: touchRes.warning || ''
		}
	}
}

async function normalizeDatesV1(user, data, requestId, token) {
	if (!CLEANUP_ALLOWED_ROLES.has(normalizeRole(user && user.role))) {
		return { code: 403, msg: '仅管理员可操作' }
	}
	const preview = data && data.preview !== false
	const scanLimitRaw = toNumber(data && (data.scan_limit || data.scanLimit), DATE_NORMALIZE_SCAN_LIMIT)
	const scanLimit = Math.min(
		DATE_NORMALIZE_SCAN_LIMIT,
		Math.max(Number.isFinite(scanLimitRaw) ? Math.floor(scanLimitRaw) : DATE_NORMALIZE_SCAN_LIMIT, 1)
	)
	const sampleLimitRaw = toNumber(data && (data.sample_limit || data.sampleLimit), 50)
	const sampleLimit = Math.min(200, Math.max(Number.isFinite(sampleLimitRaw) ? Math.floor(sampleLimitRaw) : 50, 1))
	const maxUpdatesRaw = toNumber(data && (data.max_updates || data.maxUpdates), 200)
	const maxUpdates = Math.min(1000, Math.max(Number.isFinite(maxUpdatesRaw) ? Math.floor(maxUpdatesRaw) : 200, 1))

	const rowsRes = await fetchFillingsByWhere({}, scanLimit)
	if (!rowsRes.ok) return { code: 400, msg: rowsRes.msg || '扫描失败' }
	const rows = Array.isArray(rowsRes.data) ? rowsRes.data : []
	const normalizeCandidates = []
	const invalidRows = []
	for (let i = 0; i < rows.length; i += 1) {
		const row = rows[i] || {}
		const rowId = normalizeString(row._id)
		const oldDate = normalizeString(row.date)
		const newDate = normalizeFillingDate(oldDate, row.created_at)
		if (!rowId || !oldDate || !newDate) {
			invalidRows.push({
				_id: rowId || '',
				bottle_no: normalizeBottleNo(row.bottle_no) || '',
				record_type: normalizeRecordType(row.record_type, DEFAULT_RECORD_TYPE),
				old_date: oldDate,
				error: '日期无法归一化'
			})
			continue
		}
		if (oldDate === newDate) continue
		normalizeCandidates.push({
			_id: rowId,
			bottle_no: normalizeBottleNo(row.bottle_no) || '',
			record_type: normalizeRecordType(row.record_type, DEFAULT_RECORD_TYPE),
			old_date: oldDate,
			new_date: newDate
		})
	}

	if (preview) {
		return {
			code: 0,
			msg: 'ok',
			data: {
				preview: true,
				scan_limit: scanLimit,
				max_updates: maxUpdates,
				scanned_total: rows.length,
				candidate_total: normalizeCandidates.length,
				to_execute: Math.min(normalizeCandidates.length, maxUpdates),
				pending_total: Math.max(normalizeCandidates.length - maxUpdates, 0),
				invalid_total: invalidRows.length,
				candidates_sample: normalizeCandidates.slice(0, sampleLimit),
				invalid_sample: invalidRows.slice(0, sampleLimit)
			}
		}
	}

	const executeCandidates = normalizeCandidates.slice(0, maxUpdates)
	// Candidates are preview summaries; recalculation needs the full source facts.
	const sourceRowsById = new Map(rows.map((row) => [normalizeString(row._id), row]))
	const pendingTotal = Math.max(normalizeCandidates.length - executeCandidates.length, 0)
	let success = 0
	const failedItems = []
	const touchedBottleNos = []
	for (let i = 0; i < invalidRows.length; i += 1) {
		const row = invalidRows[i]
		failedItems.push({
			_id: row._id,
			bottle_no: row.bottle_no,
			error: row.error || '日期无法归一化'
		})
	}

	for (let i = 0; i < executeCandidates.length; i += 1) {
		const row = executeCandidates[i]
		const inventoryLinked = isInventoryLinkedRecordType(row.record_type)
		if (inventoryLinked && row.bottle_no) {
			const hasDuplicate = await hasDuplicateFillingByDateBottle(row.new_date, row.bottle_no, row._id)
			if (hasDuplicate) {
				failedItems.push({
					_id: row._id,
					bottle_no: row.bottle_no,
					error: `归一化后冲突：${row.new_date} 已存在同瓶号记录`
				})
				continue
			}
		}
		try {
			const now = Date.now()
			const pendingEdit = await checkPendingFillingEditById(row._id)
			if (pendingEdit) throw new Error(pendingEdit.msg)
			const origDoc = sourceRowsById.get(row._id) || row
			const nextSourceVersion = Number(origDoc.source_version || 0) + 1
			let actualBottleNo = normalizeBottleNo(row.bottle_no)
			await runInFillingTx(async (tx, deadlineMs) => {
				const liveRow = firstTxDoc(await tx.collection('crm_fillings').doc(row._id).get())
				if (!liveRow) throw Object.assign(new Error('原灌装记录已不存在'), { code: 404, cycleCode: 404 })
				if (liveRow.source_version !== origDoc.source_version || liveRow.updated_at !== origDoc.updated_at) {
					throw Object.assign(new Error('原灌装记录已并发变化，请刷新重试'), { code: 409, cycleCode: 409 })
				}
				actualBottleNo = normalizeBottleNo(liveRow.bottle_no)
				const updRes = await tx.collection('crm_fillings').where({
					_id: row._id,
					source_version: liveRow.source_version == null ? dbCmd.exists(false) : liveRow.source_version,
					updated_at: liveRow.updated_at == null ? dbCmd.exists(false) : liveRow.updated_at
				}).update({
					date: row.new_date,
					updated_at: now,
					source_version: nextSourceVersion
				})
				if (Number(updRes?.updated) !== 1) throw Object.assign(new Error('原灌装记录版本冲突'), { code: 409, cycleCode: 409 })
				await tx.collection('crm_bottle_movements').where({ source_id: row._id, type: 'fill' }).update({
					date: row.new_date,
					event_day: normalizeEventDay(row.new_date, now),
					event_at: parseEventAt(row.new_date, now)
				})
				await updateGasInventoryMovementDateForFilling({
					liveRow,
					sourceId: row._id,
					date: row.new_date,
					now,
					txOrDb: tx
				})
				const liveInv = isInventoryLinkedRecordType(normalizeRecordType(liveRow.record_type, DEFAULT_RECORD_TYPE))
				if (liveInv && actualBottleNo) {
					await rebuildFillingCyclesByNosInTx(tx, [actualBottleNo], deadlineMs)
				}
			})
			await replaceFillingStartLossAdjustmentForDoc({ ...origDoc, date: row.new_date, updated_at: now, source_version: nextSourceVersion }, user)
			success += 1
			if (inventoryLinked && actualBottleNo) touchedBottleNos.push(actualBottleNo)
		} catch (err) {
			failedItems.push({
				_id: row._id,
				bottle_no: row.bottle_no,
				error: normalizeString(err && err.message) || '更新失败'
			})
		}
	}

	const bottleStatusSyncRes = await syncBottleCurrentStatusByBottleNos(touchedBottleNos)
	const normLegacyBottleSet = new Set()
	const normCycleStore = require('./bottleCycleStoreLocal')
	const normPolicy = await normCycleStore.readPolicy(db)
	for (const row of executeCandidates) {
		if (!isInventoryLinkedRecordType(row?.record_type) || !row?.bottle_no) continue
		const origRow = sourceRowsById.get(row._id)
		for (const day of [origRow?.date, row.new_date].filter(Boolean)) {
			const c = await normCycleStore.filterLegacyBottleNosByCutover(db, dbCmd, [row.bottle_no], day, { policy: normPolicy })
			for (const no of c.legacyBottleNos) normLegacyBottleSet.add(no)
		}
	}
	const normTruckNos = executeCandidates
		.filter((row) => shouldTouchTruckAnomalyForFilling(row && row.record_type, row && row.bottle_no))
		.map((row) => normalizeBottleNo(row && row.bottle_no))
		.filter(Boolean)
	const touchRes = (normLegacyBottleSet.size || normTruckNos.length)
		? await triggerAnomalyTouchV2(
			user,
			token,
			{
				bottleNos: [...normLegacyBottleSet],
				truckNos: normTruckNos
			},
			requestId
		)
		: { ok: true, warning: '' }
	await recordLog(
		user,
		'filling_normalize_dates_v1',
		{
			scan_limit: scanLimit,
			max_updates: maxUpdates,
			scanned_total: rows.length,
			candidate_total: normalizeCandidates.length,
			execute_total: executeCandidates.length,
			pending_total: pendingTotal,
			success,
			failed: failedItems.length,
			bottle_status_updated_total: bottleStatusSyncRes.updated_total,
			bottle_status_skipped_pending_total: bottleStatusSyncRes.skipped_pending_total,
			touch_warning: touchRes.warning || ''
		},
		requestId
	)

	return {
		code: 0,
		msg: touchRes.warning ? `清洗完成（${touchRes.warning}）` : '清洗完成',
		data: {
			preview: false,
			scan_limit: scanLimit,
			max_updates: maxUpdates,
			scanned_total: rows.length,
			candidate_total: normalizeCandidates.length,
			execute_total: executeCandidates.length,
			pending_total: pendingTotal,
			has_more: pendingTotal > 0,
			success,
			failed: failedItems.length,
			failed_items: failedItems.slice(0, 200),
			bottle_status_updated_total: bottleStatusSyncRes.updated_total,
			bottle_status_skipped_pending_total: bottleStatusSyncRes.skipped_pending_total,
			touch_warning: touchRes.warning || ''
		}
	}
}


function stableFillingId(operationId, index) {
	return `fill_${crypto.createHash('sha256').update(`${operationId}:${index}`).digest('hex').slice(0, 40)}`
}

async function checkPendingFillingEdit(doc) {
	if (!doc || !doc.operation_id) return null
	const op = await fillingOperations.get(doc.operation_id)
	if (!op || op.status !== 'complete') {
		return { code: 409, msg: '该记录的保存及流转核查尚未完成，请先在灌装处理状态中完成或重试原操作', data: { operation_id: doc.operation_id } }
	}
	return null
}

async function checkPendingFillingEditById(id) {
	const doc = ((await fillings.doc(id).get()).data || [])[0]
	if (doc?.entry_source === 'pda_reweigh') return { code: 409, msg: '复秤单保留原业务时间和录入员，不能批量修改' }
	return checkPendingFillingEdit(doc)
}

async function submitPreparedFillings(user, input, docs, summary) {
	const rows = docs.map((doc, index) => ({ ...doc, _id: stableFillingId(input.operation_id, index),
		operation_id: input.operation_id, source_version: 1, consistency_status: 'pending' }))
	const cycleStore = require('./bottleCycleStoreLocal')
	const cyclePolicy = await cycleStore.readPolicy(db)
	const targets = []
	const seen = new Set()
	for (const row of rows) {
		const kind = shouldTouchTruckAnomalyForFilling(row.record_type, row.bottle_no) ? 'truck' : 'bottle'
		if ((!isInventoryLinkedRecordType(row.record_type) && kind !== 'truck') || !row.bottle_no) continue
		if (kind === 'bottle') {
			const cutover = await cycleStore.filterLegacyBottleNosByCutover(db, dbCmd, [row.bottle_no], row.date, {
				isSupportedPhysicalFlow: true,
				policy: cyclePolicy
			})
			if (!cutover.legacyBottleNos.length) continue
		}
		const key = `${kind}:${row.bottle_no}`
		if (!seen.has(key)) { seen.add(key); targets.push({ kind, bottle_no: row.bottle_no }) }
	}
	return fillingOperations.submit(user, input, rows, targets, summary)
}

async function saveOperationFillingRow(row, op, user) {
	// Short per-row transaction: source + pending work + movement + inventory commit together.
	// Frozen operations are persisted first; a crash before this transaction is recoverable.
	const started = Date.now()
	const deadline = createTxDeadlineMs()
	const checkBudget = () => {
		assertTxWithinBudget(deadline, '灌装源单')
		if (Date.now() - started >= 8000) throw new Error('源单事务接近时限，回滚后自动重试')
	}
	const transaction = await db.startTransaction()
	let commitAttempted = false
	// Transaction doc.get differs from ordinary queries in the uniCloud SDK.
	const txDoc = async (query) => {
		const result = await query.get()
		return Array.isArray(result.data) ? result.data[0] : result.data
	}
	try {
		const txFillings = transaction.collection('crm_fillings')
		const previous = await txDoc(txFillings.doc(row._id))
		if (op.summary?.operation_kind === 'reweigh_correct') {
			if (previous && previous.operation_id === op.operation_id && previous.source_version === row.source_version && previous.updated_at === row.updated_at) {
				await transaction.rollback(); return
			}
			const before = row._reweigh_before
			if (!previous || !before || previous.entry_source !== 'pda_reweigh' || previous.consistency_status !== 'complete' ||
				previous.source_version !== before.source_version || previous.updated_at !== before.updated_at) {
				throw Object.assign(new Error('原复秤单已变化或被删除，旧更正操作不能覆盖'), { permanent: true })
			}
			const validatedBottle = await reweighService.validateSources(row, transaction)
			const { _id, _reweigh_before, _reweigh_guard, ...doc } = row
			// The transaction read above and the commit conflict check protect this version.
			const changed = await txFillings.doc(_id)
				.update({ ...doc, reweigh: dbCmd.set(doc.reweigh) })
			if (!Number(changed.updated)) throw Object.assign(new Error('原复秤单版本冲突'), { permanent: true })
			const movement = transaction.collection('crm_bottle_movements')
			const fillId = `${row._id}_fill`
			const oldFill = await txDoc(movement.doc(fillId))
			if (!oldFill || oldFill.source_id !== row._id) throw Object.assign(new Error('原灌装流转依据缺失，请先核查'), { permanent: true })
			await movement.doc(fillId).update({ net_weight: row.fill_weight, source_version: row.source_version, updated_at: row.updated_at })
			const inventory = buildFillingGasMovementPayload({ sourceId: row._id, date: row.filling_time || row.date,
				bottleNo: row.bottle_no, recordType: row.record_type, fillWeight: row.fill_weight, remark: row.remark, now: row.updated_at, user })
			const gas = transaction.collection('crm_gas_inventory_movements')
			const gasId = `${row._id}_gas`
			const oldGas = await txDoc(gas.doc(gasId))
			if (!inventory || !oldGas || oldGas.source_id !== row._id) throw Object.assign(new Error('原灌装库存依据缺失，请先核查'), { permanent: true })
			await gas.doc(gasId).update({ ...inventory, source_version: row.source_version })
			await reweighService.recordCycleInTx(row, validatedBottle, transaction, { isCorrection: true, correctionId: op.operation_id, user })
			checkBudget()
			commitAttempted = true
			await transaction.commit()
			return { transaction_ms: Date.now() - started }
		}
		if (previous) {
			if (previous.operation_id !== op.operation_id || Number(previous.source_version) !== row.source_version || previous.updated_at !== row.updated_at) {
				throw Object.assign(new Error('源记录已变更，旧操作不会覆盖新版本'), { permanent: true })
			}
			await transaction.rollback()
			return
		}
		const validatedBottle = row.entry_source === 'pda_reweigh' ? await reweighService.validateSources(row, transaction) : null
		if (Number(op.saved_cursor || 0) > Number(op.row_cursor || 0)) throw Object.assign(new Error('已保存源记录被删除，旧操作不会重建'), { permanent: true })
		const inventoryLinked = isInventoryLinkedRecordType(row.record_type)
		if (inventoryLinked && row.bottle_no) {
			await require('./vehicleCargoPilotLocal').guardFilling(transaction, dbCmd, row)
			const historical = await txFillings.where({ date: row.date, bottle_no: row.bottle_no }).limit(1).get()
			if ((historical.data || []).some((item) => item._id !== row._id)) {
				throw Object.assign(new Error('同日期同瓶号历史记录已存在，不能重复保存'), { permanent: true })
			}
			const slots = transaction.collection('crm_filling_slots')
			const slotId = `slot_${crypto.createHash('sha256').update(`${row.date}:${row.bottle_no}`).digest('hex').slice(0, 40)}`
			const slot = await txDoc(slots.doc(slotId))
			if (slot && slot.filling_id !== row._id) {
				const occupying = await txDoc(txFillings.doc(slot.filling_id))
				if (occupying && occupying.date === row.date && occupying.bottle_no === row.bottle_no) {
					throw Object.assign(new Error('同日期同瓶号已由另一操作保存，请核对重复提交'), { permanent: true })
				}
			}
			const slotDoc = { filling_id: row._id, date: row.date, bottle_no: row.bottle_no, updated_at: Date.now() }
			if (slot) await slots.doc(slotId).update(slotDoc)
			else await slots.add({ _id: slotId, ...slotDoc })
			await transaction.collection('crm_bottle_movements').add({
				_id: `${row._id}_fill`, bottle_no: row.bottle_no, type: 'fill', date: row.date,
				event_day: normalizeEventDay(row.date, row.created_at), event_at: parseEventAt(row.filling_time || row.date, row.created_at),
				type_order: 20, source_type: 'filling', source_id: row._id, source_version: row.source_version,
				customer_id: null, customer_name: '', net_weight: row.fill_weight, loss_weight: null,
				note: row.remark, created_at: row.created_at, created_by: user._id, created_by_name: user.username || ''
			})
		}
		const inventory = buildFillingGasMovementPayload({ sourceId: row._id, date: row.filling_time || row.date, bottleNo: row.bottle_no,
			recordType: row.record_type, fillWeight: row.fill_weight, remark: row.remark, now: row.created_at, user })
		if (inventory) await transaction.collection('crm_gas_inventory_movements').add({ _id: `${row._id}_gas`, ...inventory, source_version: row.source_version })
		const { _reweigh_before, _reweigh_guard, ...sourceRow } = row
		let manualFillBottleDoc = null
		let manualFillIsSupplement = Boolean(row.is_supplement)
		if (row.entry_source !== 'pda_reweigh' && inventoryLinked && row.bottle_no) {
			const nums = /^\d+$/.test(row.bottle_no) ? [row.bottle_no, Number(row.bottle_no)] : [row.bottle_no]
			const bRes = await transaction.collection('crm_bottles').where({ bottle_no: dbCmd.in(nums) }).limit(2).get()
			const bList = Array.isArray(bRes?.data) ? bRes.data : []
			const cycleStore = require('./bottleCycleStoreLocal')
			const policy = await cycleStore.readPolicy(transaction)
			if (bList.length > 1) {
				if (policy.enabled !== false) {
					throw Object.assign(new Error(`瓶号 ${row.bottle_no} 存在多个档案，已中止灌装闭环写入`), { permanent: true, code: 409, cycleCode: 409 })
				}
			} else if (bList.length === 0) {
				if (policy.enabled !== false) {
					const headRes = await transaction.collection(cycleStore.COLLECTIONS.HEADS).where({ bottle_no: row.bottle_no }).limit(1).get()
					if ((headRes?.data || []).length > 0) {
						throw Object.assign(new Error(`瓶号 ${row.bottle_no} 存在闭环头表但缺少钢瓶档案，无法安全写入`), { permanent: true, code: 409, cycleCode: 409 })
					}
				}
			} else {
				manualFillBottleDoc = bList[0]
				const currentHead = await cycleStore.readBottleHead(transaction, manualFillBottleDoc._id)
				if (currentHead?.state === cycleStore.core.STATES.AT_STATION_FULL) {
					manualFillIsSupplement = true
					// P0-06: Persist is_supplement directly on crm_fillings so replay reproduces supplement fills identically!
					sourceRow.is_supplement = true
				}
			}
		}
		await txFillings.add(sourceRow)
		if (row.entry_source === 'pda_reweigh') {
			await reweighService.recordCycleInTx(row, validatedBottle, transaction, { isCorrection: false, user })
		} else if (manualFillBottleDoc) {
			const cycleStore = require('./bottleCycleStoreLocal')
			const grossEnd = toNumber(row.weight_end, null) ?? ((toNumber(row.weight_start, null) ?? toNumber(manualFillBottleDoc.tare_weight, null)) != null && toNumber(row.fill_weight, null) != null
				? Number((toNumber(row.weight_start, toNumber(manualFillBottleDoc.tare_weight, 0)) + toNumber(row.fill_weight, 0)).toFixed(3))
				: null)
			if (grossEnd > 0) {
				await cycleStore.applyEventInTx(transaction, {
					type: cycleStore.core.EVENTS.FILL_REWEIGH,
					bottle_id: manualFillBottleDoc._id,
					bottle_no: row.bottle_no,
					tare_weight: toNumber(manualFillBottleDoc.tare_weight, null),
					gross_weight: grossEnd,
					pre_fill_gross: toNumber(row.weight_start, null),
					fill_weight: toNumber(row.fill_weight, null),
					is_supplement: manualFillIsSupplement,
					source_type: 'filling',
					source_id: row._id,
					channel: cycleStore.core.CHANNELS.WEB_MANUAL,
					operator_id: user?._id || row.operator_id || '',
					operator_name: user?.nickname || user?.username || row.operator || '',
					business_day: row.date,
					at: Number(row.ended_at || row.updated_at || row.created_at) || Date.now()
				}, { command: dbCmd })
			}
		}
		// Leave headroom for commit; never race an uncancelled write against a JS timer.
		checkBudget()
		commitAttempted = true
		await transaction.commit()
		return { transaction_ms: Date.now() - started }
	} catch (error) {
		let rolledBack = false
		await transaction.rollback().then(() => { rolledBack = true }).catch(() => {})
		if (row.entry_source === 'pda_reweigh' && error.permanent && rolledBack && !commitAttempted && !Number(op.saved_cursor || 0)) error.reweighRejectedBeforeSave = true
		throw error
	}
}

async function synchronizeOperationFillingRow(row, op, user) {
	const current = ((await fillings.doc(row._id).get()).data || [])[0]
	if (!current || current.source_version !== row.source_version || current.updated_at !== row.updated_at) {
		throw Object.assign(new Error('源记录版本不匹配，旧操作已停止'), { permanent: true })
	}
	// External facts were checked inside the source transaction. After commit, resume
	// its frozen effects even if later sale/payment facts change; only source version gates replay.
	if (isInventoryLinkedRecordType(row.record_type) && row.bottle_no) {
		const cycleStore = require('./bottleCycleStoreLocal')
		const cutover = await cycleStore.filterLegacyBottleNosByCutover(db, dbCmd, [row.bottle_no], current.date)
		// Avoid duplicating legacy filling_start_weight_loss once migrated bottle is governed by physical cycle closure (P1-10).
		if (cutover.legacyBottleNos.length > 0) {
			await replaceFillingStartLossAdjustmentForDoc(current, user)
		}
		await syncBottleCurrentStatusByBottleNos([row.bottle_no])
	}
	if (op.summary && op.summary.regulatory_enqueue) {
		const currentUser = ((await users.doc(op.created_by).get()).data || [])[0]
		const warning = await enqueueRegBridge('enqueueEventV1', {
			source_type: op.summary.regulatory_source_type || 'filling', source_id: row._id,
			event_type: 'fill', bottle_nos: isInventoryLinkedRecordType(row.record_type) ? [row.bottle_no] : [],
			event_at: parseEventAt(row.filling_time || row.date, row.created_at), enqueue_snapshot: true
		}, currentUser && currentUser.token, op.operation_id, user, 'filling_reg_enqueue_create_failed', isInventoryLinkedRecordType(row.record_type) ? 1 : 0)
		if (warning) throw new Error(warning)
	}
	await fillings.where({ _id: row._id, source_version: row.source_version, updated_at: row.updated_at }).update({ consistency_status: op.targets.some((target) => target.bottle_no === row.bottle_no) ? 'anomaly_pending' : 'complete' })
}

async function scanOperationTarget(target, cursor, op) {
	const result = await uniCloud.callFunction({ name: 'crm-bottle-anomaly', data: {
		action: 'touchFillingOperationV1', data: { operation_id: op.operation_id,
			worker_secret: op.worker_secret, lease_id: op.lease_id, target_index: op.target_cursor }
	} })
	const response = result && result.result || {}
	if (response.code === 0 && response.data && response.data.done) {
		if (response.data.read_complete !== true || response.data.rule_version !== flowRules.RULE_VERSION) {
			return { code: 503, msg: '异常核查缺少完整读取凭据或规则版本不一致，请核对后台部署' }
		}
		for (const row of op.rows.filter((item) => item.bottle_no === target.bottle_no)) {
			const current = ((await fillings.doc(row._id).get()).data || [])[0]
			if (!current || current.source_version !== row.source_version || current.updated_at !== row.updated_at) {
				return { code: 409, msg: '灌装源记录在核查期间已变更，旧操作停止' }
			}
			const changed = await fillings.where({ _id: row._id, source_version: row.source_version, updated_at: row.updated_at }).update({ consistency_status: 'complete' })
			if (!changed.updated) {
				const verified = ((await fillings.doc(row._id).get()).data || [])[0]
				if (!verified || verified.source_version !== row.source_version || verified.updated_at !== row.updated_at || verified.consistency_status !== 'complete') {
					return { code: 409, msg: '灌装源记录在完成确认期间已变更，旧操作停止' }
				}
			}
		}
	}
	return response
}

const fillingOperations = createFillingOperations({ db,
	saveRow: saveOperationFillingRow, synchronizeRow: synchronizeOperationFillingRow, scanTarget: scanOperationTarget })
const reweighService = createReweighService({ db, operations: fillingOperations,
	submitCreate: submitPreparedFillings, stableId: stableFillingId, now: () => Date.now() })
const returnReweighService = createReturnReweighService({ db, readInputs: reweighService.readInputs })
const reweighRecordsService = createReweighRecordsService({ db })

const fillingLabels = require('./fillingLabels').createFillingLabels({ db })
async function dispatch(event, context) {
	// Only the platform context can authorize a timer; never trust event.type/source.
	if (context && context.SOURCE === 'timing') return fillingOperations.drain()
	const { action, data = {}, token } = event || {}
 if (action === 'getPublicFillingLabelV1') return fillingLabels.read(data)
	const requestId =
		normalizeString(event.request_id || event.requestId || context?.requestId || context?.request_id || '') ||
		generateRequestId()

	const user = await getUserByToken(token)
	if (!user) return { code: 401, msg: '未登录或登录已过期' }
	const mobileAuthorization = event?.deferred_back_weigh
		? await require('./deferredBackAuth').authorize(db, user, action, data, event.deferred_back_weigh)
		: event?.mobile_sale_capability ? await authorizeMobileSaleEffect({
		db, user, hasPagePermission, cloudFunction: 'crm-filling', action, data, capability: event.mobile_sale_capability
	}) : null
	if (mobileAuthorization && !mobileAuthorization.ok) return { code: mobileAuthorization.code, msg: mobileAuthorization.msg }
	const acl = mobileAuthorization || await ensureActionAcl(user, action, PAGE_ACTION_RULES, SUPERADMIN_ONLY_ACTIONS, {
		recordLog,
		requestId,
		cloudFunction: 'crm-filling'
	})
	if (!acl.ok) return { code: acl.code || 403, msg: acl.msg || '无权限执行该操作' }
	await directory.initialize(rawDb, user, event, 'crm-filling')

	if (action === 'issueFillingLabelV1') return fillingLabels.issue(user, data)
 if (action === 'resolveFillingLabelV1') return fillingLabels.read(data, true)
 if (action === 'resolveLatestFillingByBottleV1') return fillingLabels.resolveLatestByBottle(user, data)
	if (action === 'capabilitiesV1') return { code: 0, data: { rule_version: VERSION, durable_operations: true, source_status_query: true, source_payload_hash: true, reweigh_durable: true } }
	if (action === 'previewReweighV1') return reweighService.preview(data)
	if (action === 'listReturnReweighRoundRecordsV1') return reweighRecordsService.list(user, data, 'return', { byRound: true })
	if (action === 'listReturnReweighRecordsV1') return reweighRecordsService.list(user, data, 'return')
	if (action === 'listFillingReweighRecordsV1') return reweighRecordsService.list(user, data, 'filling')
	if (action === 'getReturnReweighRoundV1') return returnReweighService.roundStatus(user)
	if (action === 'startReturnReweighRoundV1') return returnReweighService.startRound(user, data)
	if (action === 'endReturnReweighRoundV1') return returnReweighService.endRound(user, data)
	if (action === 'previewReturnReweighV1') return returnReweighService.preview(user, data)
	if (action === 'registerReturnScanV1') return returnReweighService.registerScan(user, data)
	if (action === 'saveReturnReweighV1') return returnReweighService.save(user, data)
	if (action === 'getReturnReweighV1') return returnReweighService.status(user, data)
	if (action === 'createReweighV1') return reweighService.submit(user, data, 'create')
	if (action === 'correctReweighV1') {
		const requiredPage = data.capture_method === 'manual' ? '/pages/filling/edit' : '/pages/pda/reweigh'
		if (!hasPagePermission(user, requiredPage, 'update')) return { code: 403, msg: '无权执行该方式的重量更正', data: { rejected: true } }
		return reweighService.submit(user, data, 'correct')
	}
	if (action === 'getOperationV1') return fillingOperations.status(user, data)
	if (action === 'listOperationsV1') return fillingOperations.list(user)
	if (action === 'retryOperationV1') {
		const op = await fillingOperations.get(data.operation_id)
		if (op?.summary?.operation_kind?.startsWith('reweigh_')) {
			const create = op.summary.operation_kind === 'reweigh_create'
			const page = !create && op.rows?.[0]?.reweigh?.capture_method === 'manual' ? '/pages/filling/edit' : '/pages/pda/reweigh'
			if (!hasPagePermission(user, page, create ? 'create' : 'update')) return { code: 403, msg: '无权恢复该复秤操作' }
		}
		return fillingOperations.retry(user, data)
	}
	if ((action === 'batchCreateV1' && !data.preview) || action === 'createV1') {
		const prior = await fillingOperations.existing(user, data)
		if (prior) return prior
	}
	if (action === 'listV1') return listV1(user, data)
	if (action === 'getV1') return getV1(user, data)
	if (action === 'resolveFillWeightV1') return resolveFillWeightV1(user, data)
	if (action === 'auditBottleFlowWarningsV1') return auditBottleFlowWarningsV1(user, data)
	if (action === 'createV1') return createV1(user, data, requestId, token)
	if (action === 'updateV1') return updateV1(user, data, requestId, token)
	if (action === 'removeV1') return removeV1(user, data, requestId, token)
	if (action === 'batchCreateV1') return batchCreateV1(user, data, requestId, token)
	if (action === 'batchUpdateDateV1') return batchUpdateDateV1(user, data, requestId, token)
	if (action === 'batchUpdateOperatorV1') return batchUpdateOperatorV1(user, data, requestId)
	if (action === 'syncStartLossAdjustmentsV1') return syncStartLossAdjustmentsV1(user, data, requestId, token)
	if (action === 'syncStartLossJobV1') return startLossJobs.run(user, data, requestId, mobileAuthorization?.deferred)
	if (action === 'cleanupOrphanFillMovementsV1') return cleanupOrphanFillMovementsV1(user, data, requestId, token)
	if (action === 'cleanupNoSaleMovementsV1') return cleanupNoSaleMovementsV1(user, data, requestId, token)
	if (action === 'normalizeDatesV1') return normalizeDatesV1(user, data, requestId, token)

	return { code: 400, msg: '未知 action' }
}

exports.main = async (event, context) => {
	try {
		return await dispatch(event, context)
	} catch (error) {
		if (error.code !== 'BOTTLE_FLOW_HISTORY_INCOMPLETE') throw error
		return { code: 409, error_code: error.code, msg: error.message,
			data: { confirmable: false, ...error.details } }
	}
}

// Explicit diagnostic requests only; ordinary requests keep the original response.

exports.main = directory.withDirectoryRequest(exports.main)
