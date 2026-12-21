'use strict'

const bottleCycleStore = require('./bottleCycleStoreLocal')
const report = require('./bottleCycleReportLocal')
const { fetchHiddenCustomerRows } = require('./customerVisibilityLocal')
const directory = require('./customerDirectoryScopeLocal')

const { normalizeBottleNo, bjtDay, STATE_LABELS, isValidCalendarDay } = bottleCycleStore.core
const { COLLECTIONS } = bottleCycleStore

function text(value) {
	return value == null ? '' : String(value).trim()
}

function normalizeDay(value) {
	const raw = text(value).slice(0, 10)
	return isValidCalendarDay(raw) ? raw : ''
}

function defaultRange(nowMs = Date.now()) {
	const end = bjtDay(nowMs)
	const start = bjtDay(nowMs - 6 * 86400000)
	return { dateStart: start, dateEnd: end }
}

async function readAllPages(db, collectionName, where, { maxPages = 150 } = {}) {
	const cmd = db.command
	const col = db.collection(collectionName)
	const rows = []
	let cursor = ''
	for (let page = 0; page < maxPages; page += 1) {
		const query = cursor
			? (where && Object.keys(where).length ? cmd.and([where, { _id: cmd.gt(cursor) }]) : { _id: cmd.gt(cursor) })
			: (where || {})
		const res = await col.where(query).orderBy('_id', 'asc').limit(200).get()
		if (!Array.isArray(res?.data)) return { complete: false, rows }
		if (!res.data.length) return { complete: true, rows }
		for (const doc of res.data) {
			if (!doc?._id || (cursor && String(doc._id) <= cursor)) return { complete: false, rows }
			cursor = String(doc._id)
			rows.push(doc)
		}
		if (res.data.length < 200) return { complete: true, rows }
	}
	return { complete: false, rows }
}

function buildHiddenCustomerFilter(hiddenRows = [], dirScope = null) {
	const hiddenIds = new Set()
	const hiddenNames = new Set()
	for (const row of hiddenRows || []) {
		if (text(row?._id)) hiddenIds.add(text(row._id))
		if (text(row?.name)) hiddenNames.add(text(row.name))
		if (text(row?.short_name)) hiddenNames.add(text(row.short_name))
	}
	const allowedIds = dirScope?.allowed || null
	const allowedNames = dirScope?.names || null

	function customerRefIsHidden(id, name) {
		const cid = text(id)
		const cname = text(name)
		if (cid && hiddenIds.has(cid)) return true
		if (cname && hiddenNames.has(cname)) return true
		if (allowedIds) {
			if (cid && !allowedIds.has(cid)) return true
			if (!cid && cname && allowedNames && !allowedNames.has(cname)) return true
		}
		return false
	}

	function isCycleHidden(cycle) {
		if (!cycle) return false
		if (customerRefIsHidden(cycle.current_customer_id, cycle.current_customer_name)) return true
		if (cycle.sale_out) {
			if (customerRefIsHidden(cycle.sale_out.customer_id, cycle.sale_out.customer_name)) return true
			if (customerRefIsHidden(cycle.sale_out.delivery_customer_id, '')) return true
		}
		if (cycle.sale_back) {
			if (customerRefIsHidden(cycle.sale_back.customer_id, cycle.sale_back.customer_name)) return true
			if (customerRefIsHidden(cycle.sale_back.delivery_customer_id, '')) return true
		}
		return false
	}

	function isHeadHidden(head) {
		if (!head) return false
		return customerRefIsHidden(head.customer_id, head.customer_name)
	}

	return { isCycleHidden, isHeadHidden }
}

function matchesDateRange(cycle, dateStart, dateEnd) {
	const day = cycle.report_day || cycle.closed_day || cycle.first_fill_day || cycle.opened_day || ''
	if (!day) return false
	if (dateStart && day < dateStart) return false
	if (dateEnd && day > dateEnd) return false
	return true
}

function publicPolicyView(policy) {
	return {
		enabled: policy?.enabled !== false,
		mode: policy?.mode || 'shadow',
		cutoff_day: policy?.cutoff_day || '',
		bypass_legacy_anomaly_after_cutoff: Boolean(policy?.bypass_legacy_anomaly_after_cutoff),
		use_cycle_head_for_reweigh_guard: Boolean(policy?.use_cycle_head_for_reweigh_guard),
		require_filling_permit: Boolean(policy?.require_filling_permit),
		revision: Number(policy?.revision || 0)
	}
}

function publicHeadView(head) {
	if (!head) return null
	return {
		bottle_id: head.bottle_id || '',
		bottle_no: head.bottle_no || '',
		state: head.state || '',
		state_label: STATE_LABELS[head.state] || head.state || '',
		active_cycle_id: head.active_cycle_id || '',
		plate: head.plate || '',
		customer_name: head.customer_name || '',
		bootstrap_complete: Boolean(head.bootstrap_complete),
		state_entered_at: head.state_entered_at || head.last_event_at || head.updated_at || 0,
		revision: Number(head.revision || 0),
		updated_at: head.updated_at || 0
	}
}

function createCycleDashboardReader(db, rawDb = db) {
	async function loadVisibilityFilter() {
		const hiddenRows = await fetchHiddenCustomerRows(rawDb.collection('crm_customers'))
		const dirScope = directory.scope()
		return buildHiddenCustomerFilter(hiddenRows, dirScope)
	}

	function buildCycleWhere({ bottleNo, dateStart, dateEnd }) {
		const cmd = db.command
		const clauses = []
		if (bottleNo) clauses.push({ bottle_no: bottleNo })
		if (dateStart && dateEnd && cmd && typeof cmd.gte === 'function' && typeof cmd.lte === 'function' && typeof cmd.or === 'function') {
			clauses.push(cmd.or([
				{ report_day: cmd.and([cmd.gte(dateStart), cmd.lte(dateEnd)]) },
				{ report_day: cmd.exists(false) }
			]))
		}
		if (!clauses.length) return {}
		return clauses.length === 1 ? clauses[0] : cmd.and(clauses)
	}

	async function cycleDashboardV1(data = {}) {
		const nowMs = Date.now()
		const defaults = defaultRange(nowMs)
		const dateStart = normalizeDay(data.dateStart ?? data.date_start) || defaults.dateStart
		const dateEnd = normalizeDay(data.dateEnd ?? data.date_end) || defaults.dateEnd
		if (dateStart > dateEnd) return { code: 400, msg: '开始日期不能晚于结束日期' }

		const bottleNo = normalizeBottleNo(data.bottleNo ?? data.bottle_no)
		const plateFilter = normalizeBottleNo(data.plate)
		const statusFilter = text(data.status)
		const qualityFilter = text(data.quality)
		const page = Math.max(Number(data.page || 1) || 1, 1)
		const pageSize = Math.min(Math.max(Number(data.pageSize || data.limit || 30) || 30, 1), 100)

		const where = buildCycleWhere({ bottleNo, dateStart, dateEnd })

		const [cyclesRes, headsRes, policy, visibility] = await Promise.all([
			readAllPages(db, COLLECTIONS.CYCLES, where),
			readAllPages(db, COLLECTIONS.HEADS, bottleNo ? { bottle_no: bottleNo } : {}),
			bottleCycleStore.readPolicy(db),
			loadVisibilityFilter()
		])

		if (!cyclesRes.complete || !headsRes.complete) {
			return {
				code: 0,
				data: {
					complete: false,
					msg: '闭环轮次或现态数据读取未完整，请缩小日期范围或指定瓶号后重试',
					range: { dateStart, dateEnd },
					policy: publicPolicyView(policy)
				}
			}
		}

		const visibleCycles = cyclesRes.rows.filter(row => !visibility.isCycleHidden(row))
		const visibleHeads = headsRes.rows.filter(row => !visibility.isHeadHidden(row))

		const scopedCycles = visibleCycles.filter(row => {
			if (!matchesDateRange(row, dateStart, dateEnd)) return false
			if (plateFilter) {
				const plates = [
					normalizeBottleNo(row.sale_out?.plate),
					normalizeBottleNo(row.loads?.[row.loads.length - 1]?.plate),
					normalizeBottleNo(row.sale_back?.plate),
					normalizeBottleNo(row.deferred_back_weigh?.plate),
					normalizeBottleNo(row.unload?.plate),
					normalizeBottleNo(row.current_plate)
				].filter(Boolean)
				if (!plates.some(p => p.includes(plateFilter))) return false
			}
			if (statusFilter && row.status !== statusFilter) return false
			return true
		})

		const summary = report.summarizeCycles(scopedCycles, { rankLimit: 20 })
		const radar = report.buildStuckRadar(visibleHeads, { nowMs })

		let indexedRows = scopedCycles.map(raw => ({ raw, row: report.toListRow(raw, { includeSteps: false }) }))
		if (qualityFilter) {
			indexedRows = indexedRows.filter(entry => entry.row.badge.code === qualityFilter)
		}
		indexedRows.sort((a, b) => Number(b.row.updated_at || 0) - Number(a.row.updated_at || 0) || a.row._id.localeCompare(b.row._id))

		const total = indexedRows.length
		const start = (page - 1) * pageSize
		const items = indexedRows.slice(start, start + pageSize).map(entry => ({
			...entry.row,
			steps: report.formatCycleSteps(entry.raw)
		}))

		return {
			code: 0,
			data: {
				complete: true,
				updated_at: nowMs,
				range: { dateStart, dateEnd },
				policy: publicPolicyView(policy),
				totals: summary.totals,
				segments: summary.segments,
				rankings: summary.rankings,
				radar,
				state_labels: STATE_LABELS,
				pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
				items
			}
		}
	}

	async function cycleDetailV1(data = {}) {
		const cycleId = text(data.cycleId ?? data.cycle_id ?? data._id)
		const bottleNo = normalizeBottleNo(data.bottleNo ?? data.bottle_no)
		if (!cycleId && !bottleNo) return { code: 400, msg: '请提供轮次编号或钢瓶瓶号' }
		const visibility = await loadVisibilityFilter()

		if (cycleId) {
			const res = await db.collection(COLLECTIONS.CYCLES).doc(cycleId).get()
			const doc = Array.isArray(res?.data) ? res.data[0] || null : res?.data || null
			if (!doc || visibility.isCycleHidden(doc)) return { code: 404, msg: '未找到指定闭环轮次' }
			return { code: 0, data: { cycle: report.toListRow(doc) } }
		}

		const [cyclesRes, headsRes] = await Promise.all([
			readAllPages(db, COLLECTIONS.CYCLES, { bottle_no: bottleNo }, { maxPages: 20 }),
			readAllPages(db, COLLECTIONS.HEADS, { bottle_no: bottleNo }, { maxPages: 2 })
		])
		if (!cyclesRes.complete || !headsRes.complete) return { code: 409, msg: '单瓶闭环历史未读全，请稍后重试' }
		const visibleHead = headsRes.rows.find(row => !visibility.isHeadHidden(row)) || null
		const items = cyclesRes.rows
			.filter(row => !visibility.isCycleHidden(row))
			.map(report.toListRow)
			.sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0))
		return {
			code: 0,
			data: {
				bottle_no: bottleNo,
				head: publicHeadView(visibleHead),
				items
			}
		}
	}

	return { cycleDashboardV1, cycleDetailV1 }
}

module.exports = { createCycleDashboardReader }
