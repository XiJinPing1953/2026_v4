'use strict'

// Read-only history. Filling corrections replace the current formal filling row;
// return reweighs retain every measurement. Ownership follows the original creator.
const text = value => String(value == null ? '' : value).trim()
const OFFSET = 8 * 60 * 60 * 1000
const invalid = msg => ({ code: 400, msg })

function validDay(value) {
	if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
	const time = Date.parse(`${value}T00:00:00Z`)
	return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value
}

function timestamp(value) {
	if (value === null || value === '' || value === undefined) return ''
	const time = Number(value)
	if (!Number.isFinite(time) || time <= 0 || !Number.isFinite(new Date(time + OFFSET).getTime())) return ''
	return new Date(time + OFFSET).toISOString().slice(0, 19).replace('T', ' ')
}

function numberOrNull(value) {
	if (value == null || value === '') return null
	const result = Number(value)
	return Number.isFinite(result) ? result : null
}

function publicRecord(row, mode, byRound = false, includePrint = false) {
	const filling = mode === 'filling'
	const weights = filling ? row.reweigh || {} : row
	const manual = filling && weights.capture_method === 'manual'
	const measured = filling ? timestamp(weights.measured_at) || (!manual && timestamp(weights.capture?.sampled_at)) : timestamp(row.capture?.sampled_at)
	const saved = timestamp(row.created_at)
	const timeSource = measured ? (manual ? 'manual' : 'measured') : (saved ? 'saved' : 'unknown')
	return {
		id: row._id, bottle_no: text(row.bottle_no), date: byRound ? text(row.date) : text(row.date).slice(0, 10),
		...(byRound ? { operation_id: text(row.operation_id), round_id: text(row.round_id),
			capture: { sampled_at: timestamp(row.capture?.sampled_at) ? Number(row.capture.sampled_at) : null } } : {}),
		weighed_at: measured || saved || '—', time_source: timeSource,
		...(!filling && row.planned_post_fill_check_at ? { planned_post_fill_check_time: timestamp(row.planned_post_fill_check_at) } : {}),
		time_label: { measured: '称重时间', manual: '人工更正时间', saved: '保存时间', unknown: '时间未知' }[timeSource],
		gross_weight: numberOrNull(weights.gross_weight), tare_weight: numberOrNull(weights.tare_weight), net_weight: numberOrNull(weights.net_weight),
		...(filling ? { fill_weight: numberOrNull(row.fill_weight) } : {}),
		...(includePrint && filling ? { operation_id: text(row.operation_id), label: row.reweigh?.label ? { company: row.reweigh.label.company, bottle_no: row.reweigh.label.bottle_no, tare_weight: row.reweigh.label.tare_weight, gross_weight: row.reweigh.label.gross_weight, net_weight: row.reweigh.label.net_weight } : null } : {}),
		status: filling ? (row.consistency_status === 'complete' ? 'complete' : 'pending') : 'complete'
	}
}

function createReweighRecordsService({ db }) {
	async function list(user, data = {}, mode, { byRound = false } = {}) {
		if (!user?._id) return { code: 401, msg: '未登录或登录已过期' }
		if (!['return', 'filling'].includes(mode)) return invalid('复秤类型无效')
		if (!data || typeof data !== 'object' || Array.isArray(data)) return invalid('查询参数无效')
		if (byRound) {
			if (mode !== 'return' || typeof data.round_id !== 'string' || !/^[A-Za-z0-9_-]{12,128}$/.test(data.round_id)) return invalid('缺少有效轮次编号')
		} else if (!validDay(data.date)) return invalid('请选择有效日期')
		if (data.bottle_no != null && typeof data.bottle_no !== 'string') return invalid('瓶号格式无效')
		const bottle = text(data.bottle_no).toUpperCase().replace(/\s+/g, '')
		if (bottle.length > 128) return invalid('瓶号过长')
		const size = data.page_size == null ? 30 : Number(data.page_size)
		if (!Number.isInteger(size) || size < 1 || size > 50) return invalid('每页条数须为1至50')
		const scope = { mode, ...(byRound ? { round_id: data.round_id } : { date: data.date }), bottle_no: bottle, owner: user._id }
		let cursor = null
		if (data.cursor != null && data.cursor !== '') {
			if (typeof data.cursor !== 'string' || data.cursor.length > 2048) return invalid('分页位置无效，请重新查询')
			try {
				cursor = JSON.parse(Buffer.from(data.cursor, 'base64').toString('utf8'))
				if (!cursor || Object.keys(scope).some(key => cursor[key] !== scope[key]) ||
					!Number.isFinite(cursor.created_at) || cursor.created_at <= 0 ||
					typeof cursor.id !== 'string' || !cursor.id || cursor.id.length > 128) throw new Error('invalid cursor')
			} catch (_) { return invalid('分页位置无效，请重新查询') }
		}
		if (byRound) {
			const result = await db.collection('crm_return_reweigh_rounds').doc(data.round_id).field({ created_by: true }).get()
			const round = Array.isArray(result.data) ? result.data[0] : result.data
			if (!round) return { code: 404, msg: '回瓶复秤轮次不存在' }
			if (round.created_by !== user._id) return { code: 403, msg: '无权访问该轮次' }
		}
		const cmd = db.command
		// Query the stored business date. A later correction does not move an old
		// filling into today's business list; the returned timestamp identifies it.
		const conditions = [{ created_by: user._id }, byRound ? { round_id: data.round_id } : mode === 'filling'
			? { entry_source: 'pda_reweigh', date: data.date }
			: { date: cmd.and([cmd.gte(`${data.date} 00:00:00`), cmd.lte(`${data.date} 23:59:59`)]) }]
		if (bottle) conditions.push({ bottle_no: bottle })
		const summaryConditions = [...conditions]
		if (cursor) conditions.push(cmd.or([
			{ created_at: cmd.lt(cursor.created_at) },
			cmd.and([{ created_at: cursor.created_at }, { _id: cmd.lt(cursor.id) }])
		]))
		const result = await db.collection(mode === 'filling' ? 'crm_fillings' : 'crm_return_reweighs')
			.where(cmd.and(conditions)).orderBy('created_at', 'desc').orderBy('_id', 'desc').limit(size + 1)
			.field({ _id: true, bottle_no: true, date: true, created_at: true, gross_weight: true, tare_weight: true,
				...(mode === 'return' ? { planned_post_fill_check_at: true } : {}),
				...((byRound || data.include_print === true) ? { operation_id: true, round_id: true, 'reweigh.label': true } : {}),
				...(data.include_summary === true && !cursor ? { round_id: true } : {}),
				net_weight: true, fill_weight: true, consistency_status: true, 'capture.sampled_at': true,
				'reweigh.gross_weight': true, 'reweigh.tare_weight': true, 'reweigh.net_weight': true,
				'reweigh.capture_method': true, 'reweigh.measured_at': true, 'reweigh.capture.sampled_at': true }).get()
		if (!Array.isArray(result.data)) throw new Error('复秤记录读取未完成，请重试')
		const rows = result.data.slice(0, size), more = result.data.length > size, last = rows[rows.length - 1]
		let summary
		if (data.include_summary === true && !cursor) {
			const bottles = new Set(), rounds = new Map()
			let after = '', count = 0, complete = !more
			const collect = values => {
				for (const row of values) {
					count++; bottles.add(text(row.bottle_no))
					if (mode === 'return' && text(row.round_id)) {
						const id = text(row.round_id), item = rounds.get(id) || { id, first_time: text(row.date), bottles: new Set() }
						if (text(row.date) < item.first_time) item.first_time = text(row.date)
						item.bottles.add(text(row.bottle_no)); rounds.set(id, item)
					}
				}
			}
			// limit(size + 1) proves completeness only when there is no next page.
			// Reuse that exact snapshot instead of reading the same small scope twice.
			if (complete) collect(rows)
			// Keyset pages avoid provider aggregate result caps. Never return a partial total.
			for (let page = 0; !complete && page < 200; page++) {
				const filter = after ? [...summaryConditions, { _id: cmd.gt(after) }] : summaryConditions
				const part = await db.collection(mode === 'filling' ? 'crm_fillings' : 'crm_return_reweighs')
					.where(cmd.and(filter)).orderBy('_id', 'asc').limit(100)
					.field({ _id: true, bottle_no: true, round_id: true, date: true }).get()
				if (!Array.isArray(part.data)) throw new Error('统计读取未完成，请重试')
				collect(part.data)
				if (part.data.length < 100) { complete = true; break }
				const next = text(part.data[part.data.length - 1]._id)
				if (!next || next <= after) throw new Error('统计分页异常，请重试')
				after = next
			}
			if (!complete) throw new Error('记录较多，统计尚未完成，请缩小查询范围')
			summary = { record_count: count, bottle_count: bottles.size, rounds: [...rounds.values()].map(item => ({ id: item.id, first_time: item.first_time, bottle_count: item.bottles.size })) }
		}
		return { code: 0, data: { ...(summary ? { summary } : {}), rows: rows.map(row => publicRecord(row, mode, byRound, data.include_print === true)), has_more: more,
			next_cursor: more ? Buffer.from(JSON.stringify({ ...scope, created_at: last.created_at, id: last._id })).toString('base64') : '' } }
	}
	return { list }
}

module.exports = { createReweighRecordsService }
