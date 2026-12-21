'use strict'

const db = uniCloud.database()
const dbCmd = db.command

const users = db.collection('crm_users')
const logs = db.collection('crm_operation_logs')
const periods = db.collection('crm_periods')
let ensureActionAcl = null
try {
	;({ ensureActionAcl } = require('../common/pageAcl'))
} catch (err) {
	console.warn('[crm-period] fallback to local pageAcl helpers', err && err.message)
	;({ ensureActionAcl } = require('./pageAclLocal'))
}
const PAGE_ACTION_RULES = {
	listV1: [{ pagePath: '/pages/accounting/period-list', action: 'view' }],
	createV1: [{ pagePath: '/pages/accounting/period-list', action: 'create' }],
	closeV1: [{ pagePath: '/pages/accounting/period-list', action: 'update' }],
	reopenV1: [{ pagePath: '/pages/accounting/period-list', action: 'update' }]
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
		console.error('[crm-period] recordLog failed', action, err)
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

async function listV1(user) {
	void user
	const res = await periods.orderBy('period', 'desc').get()
	return { code: 0, data: res.data || [] }
}

async function createV1(user, data, requestId) {
	const period = normalizeString(data.period)
	if (!period) return { code: 400, msg: '账期必填' }
	const now = Date.now()
	const doc = {
		period,
		status: 'open',
		closed_at: null,
		closed_by: null,
		closed_by_name: '',
		created_at: now,
		updated_at: now
	}
	const res = await periods.add(doc)
	await recordLog(user, 'period_create_v1', { id: res.id, period }, requestId)
	return { code: 0, msg: '创建成功', data: { _id: res.id } }
}

async function closeV1(user, data, requestId) {
	const period = normalizeString(data.period)
	if (!period) return { code: 400, msg: '账期必填' }

	const deleting = await db.collection('crm_vouchers').where({ period, status: 'deleting' }).limit(1).get()
	if (!Array.isArray(deleting.data) || deleting.data.length) return { code: 409, msg: '存在未完成的凭证删除，请核查后结账' }
	const pendingDeleteTasks = await db.collection('crm_sale_delete_tasks')
		.where({ status: dbCmd.in(['pending', 'manual_required']) })
		.field({ _id: true, 'sale_snapshot.date': true })
		.limit(200)
		.get()
	if (!Array.isArray(pendingDeleteTasks.data) || pendingDeleteTasks.data.length >= 200) {
		return { code: 409, msg: '存在大量未完成的销售单删除收尾任务，请核查后结账' }
	}
	const hasBlockingDeleteTask = pendingDeleteTasks.data.some(task => {
		const dateText = normalizeString(task?.sale_snapshot?.date)
		return !dateText || dateText.slice(0, 7) === period
	})
	if (hasBlockingDeleteTask) {
		return { code: 409, msg: '存在未完成的销售单删除收尾任务，请核查后结账' }
	}
	await periods.where({ period }).update({
		status: 'closed',
		closed_at: Date.now(),
		closed_by: user?._id || null,
		closed_by_name: user?.username || '',
		updated_at: Date.now()
	})
	await recordLog(user, 'period_close_v1', { period }, requestId)
	return { code: 0, msg: '已结账' }
}

async function reopenV1(user, data, requestId) {
	const period = normalizeString(data.period)
	if (!period) return { code: 400, msg: '账期必填' }

	await periods.where({ period }).update({
		status: 'open',
		closed_at: null,
		closed_by: null,
		closed_by_name: '',
		updated_at: Date.now()
	})
	await recordLog(user, 'period_reopen_v1', { period }, requestId)
	return { code: 0, msg: '已反结账' }
}

exports.main = async (event, context) => {
	void context
	const { action, data = {}, token } = event
	const requestId =
		normalizeString(event.request_id || event.requestId || context?.requestId || context?.request_id || '') ||
		generateRequestId()

	const user = await getUserByToken(token)
	if (!user) return { code: 401, msg: '未登录或登录已过期' }
	const acl = await ensureActionAcl(user, action, PAGE_ACTION_RULES, [], {
		recordLog,
		requestId,
		cloudFunction: 'crm-period'
	})
	if (!acl.ok) return { code: acl.code || 403, msg: acl.msg || '无权限执行该操作' }

	if (action === 'listV1') return listV1(user, data)
	if (action === 'createV1') return createV1(user, data, requestId)
	if (action === 'closeV1') return closeV1(user, data, requestId)
	if (action === 'reopenV1') return reopenV1(user, data, requestId)

	return { code: 400, msg: '未知 action' }
}
