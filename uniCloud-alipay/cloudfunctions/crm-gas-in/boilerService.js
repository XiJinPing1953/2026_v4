'use strict'

const crypto = require('crypto')
const M = require('./boilerMeter')
const EVENTS = 'crm_boiler_meter_events'
const OPS = 'crm_boiler_meter_operations'
const REVISION_PREFIX = 'rev_'
const pagePath = '/pages/boiler/ledger'
const permissions = {
	boilerSummary: 'view',
	boilerMonth: 'view',
	boilerPreview: 'view',
	boilerReceipt: 'view',
	boilerCreate: 'create',
	boilerCorrect: 'update',
	boilerExchange: 'update'
}
const acl = Object.fromEntries(Object.entries(permissions).map(([key, action]) => [key, [{ pagePath, action }]]))
const first = (res) => (Array.isArray(res.data) ? res.data[0] || null : res.data || null)
function service(db, now = Date.now) {
	const cmd = db.command
	const events = db.collection(EVENTS)
	const ops = db.collection(OPS)
	// An immutable next revision serializes writes even when they touch different days.
	async function meterRevision() {
		const result = await ops.where({ _id: cmd.gte(REVISION_PREFIX) }).orderBy('_id', 'desc').limit(1).get()
		return first(result)?.version || 0
	}
	const get = async (table, id) => first(await table.where({ _id: id }).limit(1).get())
	const nearest = async (where, dir) => first(await events.where(where).orderBy('_id', dir).limit(1).get())
	async function range(lo, hi) {
		let cursor = null
		const result = []
		while (true) {
			const where = { _id: cmd.and([cursor ? cmd.gt(cursor) : cmd.gte(lo), cmd.lte(hi)]) }
			const { data } = await events.where(where).orderBy('_id', 'asc').limit(100).get()
			result.push(...data)
			if (data.length < 100) return result
			cursor = data[data.length - 1]._id
		}
	}
	async function stable(read) {
		for (let i = 0; i < 3; i++) {
			const version = await meterRevision()
			const result = await read()
			if (version === (await meterRevision())) return result
		}
		M.reject('抄表记录正在更新，请刷新后查看', 409)
	}
	async function summary(today) {
		const day = M.offsetDay(today, -1)
		const [rows, latest] = await Promise.all([
			range(M.morning(day), M.morning(today)),
			nearest({ kind: 'reading' }, 'desc')
		])
		const yesterday = rows.find((r) => r._id === M.morning(day)),
			current = rows.find((r) => r._id === M.morning(today))
		// Distinguish the very first morning from a missing previous reading.
		const prior =
			!yesterday && current ? await nearest({ kind: 'reading', _id: cmd.lt(current._id) }, 'desc') : null
		const firstDay = current && !yesterday && !prior ? today : latest ? day : null
		let interval = null
		if (!yesterday && current && prior) {
			const spanRows = await range(prior._id, current._id)
			const spanExchanges = spanRows.filter((r) => r.kind === 'exchange')
			const amount = M.usage(prior, current, spanExchanges)
			interval = {
				start: prior.day,
				end: day,
				fromDay: prior.day,
				toDay: current.day,
				startValue: prior.value,
				endValue: current.value,
				amount,
				exchanges: spanExchanges.length,
				status: amount == null ? '换表缺旧表止数，待核' : ''
			}
		}
		return {
			today,
			latest,
			interval,
			yesterday: M.daily(
				day,
				yesterday,
				current,
				rows.filter((r) => r.kind === 'exchange'),
				firstDay
			)
		}
	}
	async function monthReport(month, today) {
		if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month < '1970-01' || month > today.slice(0, 7))
			M.reject('请选择有效月份')
		const start = month + '-01',
			end = M.nextMonth(month)
		const [firstRead, lastRead, prior, following] = await Promise.all([
			nearest({ kind: 'reading' }, 'asc'),
			nearest({ kind: 'reading' }, 'desc'),
			nearest({ kind: 'reading', _id: cmd.lt(M.morning(start)) }, 'desc'),
			nearest({ kind: 'reading', _id: cmd.gte(M.morning(end)) }, 'asc')
		])
		const rows = await range(prior?._id || start + '_0', following?._id || end + '_1')
		return M.monthLedger(month, today, rows, firstRead?.day, lastRead?.day)
	}
	async function adjacent(key) {
		return Promise.all([
			nearest({ _id: cmd.lt(key) }, 'desc'),
			get(events, key),
			nearest({ _id: cmd.gt(key) }, 'asc')
		])
	}
	async function validateExchangeOrder(row) {
		if (row.kind !== 'exchange') return
		const onDay = await range(row.day + '_0', row.day + '_3')
		for (const other of onDay) {
			if (other.kind !== 'exchange' || other.side === row.side) continue
			if (row.side === 'before' ? row.time >= other.time : row.time <= other.time) {
				M.reject('换表时间与当天已有换表记录的晨读先后顺序冲突')
			}
		}
	}
	async function preview(data, ts) {
		const key = M.eventKey(data, ts)
		const [prev, existing, next] = await adjacent(key)
		const prior = await nearest({ kind: 'reading', _id: cmd.lt(key) }, 'desc')
		let interval = null
		if (data.value != null && data.value !== '') {
			const row = M.buildEvent({ ...data, correct: false }, ts)
			M.validateBetween(row, prev, next)
			if (row.kind === 'reading' && prior) {
				const swaps = (await range(prior._id, key)).filter((r) => r.kind === 'exchange')
				interval = { from: prior.day, to: M.offsetDay(row.day, -1), amount: M.usage(prior, row, swaps) }
			}
		}
		return { prev, existing, next, prior, interval }
	}
	function operationKey(data, user) {
		if (typeof data.operationId !== 'string' || !/^[a-zA-Z0-9_-]{12,90}$/.test(data.operationId))
			M.reject('缺少有效操作号')
		return crypto
			.createHash('sha256')
			.update(String(user._id) + '/' + data.operationId)
			.digest('hex')
			.slice(0, 32)
	}
	async function save(action, data, user, ts) {
		const correct = action === 'boilerCorrect'
		const kind = correct ? data.kind : action === 'boilerExchange' ? 'exchange' : 'reading'
		const row = M.buildEvent({ ...data, kind, correct }, ts)
		const op = operationKey(data, user)
		const fingerprint = JSON.stringify([action, row, data.version ?? null])
		function replay(receipt) {
			if (receipt.fingerprint !== fingerprint) M.reject('原操作号已用于不同内容，请刷新核对', 409)
			return receipt.result
		}
		for (let attempt = 0; attempt < 3; attempt++) {
			const version = await meterRevision()
			const replayed = await get(ops, op)
			if (replayed) return replay(replayed)
			const [prev, old, next] = await adjacent(row._id)
			const duplicate =
				!correct &&
				old &&
				old.value === row.value &&
				old.closing === row.closing &&
				(kind === 'reading' || old.reason === row.reason)
			if (!correct && old && !duplicate)
				M.reject('该时点已有记录（表数 ' + old.value / 10000 + ' m³），请到台账更正', 409)
			if (correct && (!old || old.version !== data.version)) M.reject('该记录已变更，请重新打开后更正', 409)
			M.validateBetween(row, prev, next)
			await validateExchangeOrder(row)
			const { _id, ...fields } = row
			const result = duplicate
				? old
				: {
						...row,
						version: (old?.version || 0) + 1,
						updatedAt: ts,
						actor: String(user.username || user._id)
				  }
			const tx = await db.startTransaction()
			try {
				await tx
					.collection(OPS)
					.add({ _id: REVISION_PREFIX + String(version + 1).padStart(12, '0'), version: version + 1 })
				if (!duplicate) {
					if (old)
						await tx
							.collection(EVENTS)
							.doc(_id)
							.update({ ...fields, version: result.version, updatedAt: ts, actor: result.actor })
					else await tx.collection(EVENTS).add(result)
				}
				await tx
					.collection(OPS)
					.add({ _id: op, fingerprint, actorId: String(user._id), at: ts, before: old, result })
				await tx.commit()
				return result
			} catch (error) {
				await tx.rollback().catch(() => {})
				const receipt = await get(ops, op)
				if (receipt) return replay(receipt)
				if (attempt < 2 && (await meterRevision()) !== version) continue
				throw error
			}
		}
	}
	return async (action, data, user) => {
		const ts = now(),
			today = M.stationMinute(ts).slice(0, 10)
		if (action === 'boilerSummary') return stable(() => summary(today))
		if (action === 'boilerMonth') return stable(() => monthReport(data.month || today.slice(0, 7), today))
		if (action === 'boilerPreview') return stable(() => preview(data, ts))
		if (action === 'boilerReceipt')
			return { result: (await get(ops, operationKey(data, user)))?.result || null }
		return save(action, data, user, ts)
	}
}
module.exports = { service, acl, pagePath }
