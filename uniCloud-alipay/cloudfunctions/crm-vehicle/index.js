'use strict'

let aclHelpers
try {
	aclHelpers = require('../common/pageAcl')
} catch (err) {
	console.warn('[crm-vehicle] fallback to local pageAcl helpers', err && err.message)
	aclHelpers = require('./pageAclLocal')
}
const { isInspectionDate, getInspectionReminder } = require('./inspection')
const directory = require('./customerDirectoryScopeLocal')
const rawDb = uniCloud.database()
const db = directory.customerScopedDb(rawDb)
const dbCmd = db.command

const pilot = require('./vehicleCargoPilotLocal')
const cargo = require('./cargo').createCargoService(db, aclHelpers)
const webCargoBackfill = require('./cargoWebBackfill').createWebCargoBackfillService(db, aclHelpers)
const { ensureActionAcl } = aclHelpers
const users = db.collection('crm_users')
const logs = db.collection('crm_operation_logs')
const vehicles = db.collection('crm_vehicles')
const PAGE_ACTION_RULES = {
	inspectionReminderV1: [{ pagePath: '/pages/pda/sale-create', action: 'view' }],
	cargoResult: [{ pagePath: '/pages/pda/sale-create', action: 'create' }],
	cargoSubmit: [{ pagePath: '/pages/pda/sale-create', action: 'create' }],
	cargoLoadPrecheck: [{ pagePath: '/pages/pda/sale-create', action: 'create' }],
	cargoBoard: [{ pagePath: '/pages/vehicle/list', action: 'view' }, { pagePath: '/pages/vehicle/dispatch', action: 'view' }, { pagePath: '/pages/sale/edit', action: 'create' }, { pagePath: '/pages/pda/sale-create', action: 'view' }],
	cargoReceipt: [{ pagePath: '/pages/vehicle/list', action: 'view' }, { pagePath: '/pages/vehicle/dispatch', action: 'view' }, { pagePath: '/pages/sale/edit', action: 'create' }, { pagePath: '/pages/pda/sale-create', action: 'view' }],
	cargoWebBackfillPreview: [{ pagePath: '/pages/vehicle/dispatch', action: 'update' }, { pagePath: '/pages/sale/edit', action: 'create' }],
	cargoWebBackfillSubmit: [{ pagePath: '/pages/vehicle/dispatch', action: 'update' }, { pagePath: '/pages/sale/edit', action: 'create' }],
	cargoWebSaleLoadBackfillPreview: [{ pagePath: '/pages/vehicle/dispatch', action: 'update' }, { pagePath: '/pages/sale/edit', action: 'create' }],
	cargoWebSaleLoadBackfillSubmit: [{ pagePath: '/pages/vehicle/dispatch', action: 'update' }, { pagePath: '/pages/sale/edit', action: 'create' }],
	listV1: [{ pagePath: '/pages/vehicle/list', action: 'view' }, { pagePath: '/pages/pda/sale-create', action: 'view' }],
	getV1: [{ pagePath: '/pages/vehicle/list', action: 'view' }, { pagePath: '/pages/vehicle/edit', action: 'view' }],
	resolveQrCodeV1: [{ pagePath: '/pages/pda/sale-create', action: 'view' }],
	createV1: [{ pagePath: '/pages/vehicle/edit', action: 'create' }],
	updateV1: [{ pagePath: '/pages/vehicle/edit', action: 'update' }]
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
		console.error('[crm-vehicle] recordLog failed', action, err)
	}
}

function normalizeString(value) {
	if (value == null) return ''
	return String(value).trim()
}

function generateRequestId() {
	const now = Date.now().toString(36)
	const rand = Math.random().toString(36).slice(2, 8)
	return `req_${now}_${rand}`
}

function normalizePlateNo(value) {
	return normalizeString(value).toUpperCase().replace(/\s+/g, '')
}

function normalizeQrCode(value) {
	return normalizeString(value).toUpperCase().replace(/\s+/g, '')
}

function escapeRegExp(value) {
	return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildUniqKey(plateNo) {
	return normalizePlateNo(plateNo)
}

function isDuplicateKeyError(err) {
	const msg = normalizeString(err && err.message).toLowerCase()
	return msg.includes('duplicate key') || msg.includes('e11000')
}

async function findDuplicateByField(field, value, excludeId = '') {
	if (!value) return null
	const conditions = [{ [field]: value }]
	if (excludeId) conditions.push({ _id: dbCmd.neq(excludeId) })
	const where = conditions.length === 1 ? conditions[0] : dbCmd.and(conditions)
	const res = await vehicles.where(where).field({ _id: true }).limit(1).get()
	return Array.isArray(res.data) ? res.data[0] || null : null
}

async function ensureVehicleIdentityUnique({ uniq_key: uniqKey = '', qr_code: qrCode = '' } = {}, excludeId = '') {
	const uniqDuplicate = await findDuplicateByField('uniq_key', uniqKey, excludeId)
	if (uniqDuplicate) return '车辆已存在'
	if (qrCode) {
		const qrDuplicate = await findDuplicateByField('qr_code', qrCode, excludeId)
		if (qrDuplicate) return '车辆二维码已存在'
	}
	return ''
}

async function listV1(user, data) {
	void user
	const keyword = normalizeString(data.keyword)
	const page = Math.max(Number(data.page || 1) || 1, 1)
	const pageSize = Math.min(
		Math.max(Number(data.pageSize ?? data.limit ?? 20) || 20, 1),
		50
	)

	const conditions = []
	if (data.is_active != null) {
		const raw = data.is_active
		if (raw === true || raw === 'true' || raw === 1 || raw === '1') conditions.push({ is_active: true })
		else if (raw === false || raw === 'false' || raw === 0 || raw === '0') conditions.push({ is_active: false })
	}

	if (keyword) {
		const rx = db.RegExp({ regexp: escapeRegExp(keyword), options: 'i' })
		conditions.push(dbCmd.or([{ plate_no: rx }, { remark: rx }, { qr_code: rx }]))
	}

	const where =
		conditions.length === 0 ? {} : conditions.length === 1 ? conditions[0] : dbCmd.and(conditions)

	const res = await vehicles
		.where(where)
		.field({ uniq_key: false })
		.orderBy('updated_at', 'desc')
		.skip((page - 1) * pageSize)
		.limit(pageSize)
		.get()

	const totalRes = await vehicles.where(where).count()
	const total = Number(totalRes.total || 0)
	const hasMore = page * pageSize < total
	const hasBaseFilter = conditions.length > 0
	const mergeWhere = (extra) => (hasBaseFilter ? dbCmd.and([where, extra]) : extra)

	const activeRes = await vehicles.where(mergeWhere({ is_active: true })).count()
	const inactiveRes = await vehicles.where(mergeWhere({ is_active: false })).count()
	const withRemarkRes = await vehicles.where(mergeWhere({ remark: dbCmd.neq('') })).count()

	return {
		code: 0,
		data: res.data || [],
		total,
		paging: {
			page,
			pageSize,
			total,
			hasMore
		},
		summary: {
			total,
			active: Number(activeRes.total || 0),
			inactive: Number(inactiveRes.total || 0),
			with_remark: Number(withRemarkRes.total || 0)
		}
	}
}

async function getV1(user, data) {
	void user
	const id = normalizeString(data._id || data.id)
	if (!id) return { code: 400, msg: '缺少车辆 ID' }
	const res = await vehicles.doc(id).get()
	const doc = (res.data && res.data[0]) || null
	if (!doc) return { code: 404, msg: '车辆不存在' }
	return { code: 0, data: doc }
}

async function createV1(user, data, requestId) {
	const plateNo = normalizePlateNo(data.plate_no)
	if (!plateNo) return { code: 400, msg: '车牌必填' }

	const uniqKey = buildUniqKey(plateNo)
	if (!uniqKey) return { code: 400, msg: '车辆唯一键无效' }

	const inspectionDate = data.inspection_due_date ?? ''
	if (inspectionDate !== '' && !isInspectionDate(inspectionDate)) return { code: 400, msg: '检车日期无效' }
	const now = Date.now()
	const doc = {
		inspection_due_date: inspectionDate,
		uniq_key: uniqKey,
		plate_no: plateNo,
		qr_code: normalizeQrCode(data.qr_code ?? data.qrCode),
		remark: normalizeString(data.remark),
		is_active: data.is_active == null ? true : Boolean(data.is_active),
		created_at: now,
		updated_at: now
	}

	const uniqueMsg = await ensureVehicleIdentityUnique(doc)
	if (uniqueMsg) return { code: 409, msg: uniqueMsg }

	try {
		const res = await vehicles.add(doc)
		await recordLog(user, 'vehicle_create_v1', { id: res.id }, requestId)
		return { code: 0, msg: '创建成功', data: { _id: res.id } }
	} catch (err) {
		if (isDuplicateKeyError(err)) return { code: 409, msg: '车辆已存在' }
		console.error('[crm-vehicle] createV1 failed', err)
		return { code: 500, msg: '创建失败' }
	}
}

async function updateV1(user, data, requestId) {
	const id = normalizeString(data._id || data.id)
	if (!id) return { code: 400, msg: '缺少车辆 ID' }

	const current = await vehicles.doc(id).field({ plate_no: true, qr_code: true }).get()
	const existing = (current.data && current.data[0]) || null
	if (!existing) return { code: 404, msg: '车辆不存在' }

	const patch = {}
	if (data.inspection_due_date !== undefined) {
		if (data.inspection_due_date !== '' && !isInspectionDate(data.inspection_due_date)) return { code: 400, msg: '检车日期无效' }
		patch.inspection_due_date = data.inspection_due_date
	}
	if (data.plate_no != null) patch.plate_no = normalizePlateNo(data.plate_no)
	if (data.qr_code != null || data.qrCode != null) patch.qr_code = normalizeQrCode(data.qr_code ?? data.qrCode)
	if (data.remark != null) patch.remark = normalizeString(data.remark)
	if (data.is_active != null) patch.is_active = Boolean(data.is_active)

	if (patch.plate_no != null) {
		const uniqKey = buildUniqKey(patch.plate_no)
		if (!uniqKey) return { code: 400, msg: '车辆唯一键无效' }
		patch.uniq_key = uniqKey
	}

	patch.updated_at = Date.now()
	const uniqueMsg = await ensureVehicleIdentityUnique(
		{
			uniq_key: patch.uniq_key != null ? patch.uniq_key : buildUniqKey(existing.plate_no),
			qr_code: patch.qr_code != null ? patch.qr_code : normalizeQrCode(existing.qr_code)
		},
		id
	)
	if (uniqueMsg) return { code: 409, msg: uniqueMsg }

	try {
		if (patch.inspection_due_date !== undefined && data.expected_inspection_date !== undefined) {
			const expected = data.expected_inspection_date
			const condition = expected ? { _id: id, inspection_due_date: expected }
				: dbCmd.and([{ _id: id }, dbCmd.or([{ inspection_due_date: '' }, { inspection_due_date: dbCmd.exists(false) }])])
			const result = await vehicles.where(condition).update(patch)
			if (!result.updated) return { code: 409, msg: '检车日期已变化，请重新打开车辆档案' }
		} else {
			await vehicles.doc(id).update(patch)
		}
		await recordLog(user, 'vehicle_update_v1', { id }, requestId)
		return { code: 0, msg: '更新成功' }
	} catch (err) {
		if (isDuplicateKeyError(err)) return { code: 409, msg: '车辆已存在' }
		console.error('[crm-vehicle] updateV1 failed', err)
		return { code: 500, msg: '更新失败' }
	}
}

async function resolveQrCodeV1(user, data) {
	void user
	const qrCode = normalizeQrCode(data.qr_code ?? data.qrCode ?? data.token)
	if (!qrCode) return { code: 400, msg: '车辆二维码必填' }
	const res = await vehicles.where({ qr_code: qrCode }).limit(2).get()
	const list = Array.isArray(res.data) ? res.data : []
	if (!list.length) return { code: 404, msg: '未找到匹配车辆' }
	if (list.length > 1) {
		return {
			code: 409,
			msg: '车辆二维码存在重复档案，请先清洗主数据',
			data: { matched: false, match_type: 'multiple', conflict_count: list.length }
		}
	}
	return {
		code: 0,
		data: {
			matched: true,
			match_type: 'qr_code',
			vehicle: list[0]
		}
	}
}

exports.main = async (event, context) => {
	void context
	const { action, data = {}, token } = event
	const requestId =
		normalizeString(event.request_id || event.requestId || context?.requestId || context?.request_id || '') ||
		generateRequestId()

	const user = await getUserByToken(token)
	if (!user) return { code: 401, msg: '未登录或登录已过期' }
	const acl = await ensureActionAcl(user, action, PAGE_ACTION_RULES, ['cargoPilotScope', 'cargoPilotSelect'], {
		recordLog,
		requestId,
		cloudFunction: 'crm-vehicle'
	})
	if (!acl.ok) return { code: acl.code, msg: acl.msg }
	await directory.initialize(rawDb, user, event, 'crm-vehicle')

	if (action === 'cargoPilotScope') return { code: 0, data: await pilot.scope(db) }
	if (action === 'cargoPilotSelect') return pilot.select(db, user, data)
	if (['cargoSubmit', 'cargoResult', 'cargoLoadPrecheck', 'cargoBoard', 'cargoReceipt'].includes(action)) return cargo(user, action, data)
	if (['cargoWebBackfillPreview', 'cargoWebBackfillSubmit', 'cargoWebSaleLoadBackfillPreview', 'cargoWebSaleLoadBackfillSubmit'].includes(action)) return webCargoBackfill(user, action, data)
	if (action === 'inspectionReminderV1') return getInspectionReminder(db, user, data)
	if (action === 'listV1') return listV1(user, data)
	if (action === 'getV1') return getV1(user, data)
	if (action === 'resolveQrCodeV1') return resolveQrCodeV1(user, data)
	if ((action === 'createV1' || action === 'updateV1') && /(?:^|[\n；;])\s*检车日期\s*[:：]\s*\d{4}[-年]/.test(data.remark || '')) {
		return { code: 400, msg: '请在检车日期字段填写日期，备注只填其他事项' }
	}
	if (action === 'createV1') return createV1(user, data, requestId)
	if (action === 'updateV1') return updateV1(user, data, requestId)

	return { code: 400, msg: '未知 action' }
}

exports.main = directory.withDirectoryRequest(exports.main)
