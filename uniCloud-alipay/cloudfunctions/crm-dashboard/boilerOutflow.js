'use strict'

const { readComplete, FinancialReadError } = require('./financialReadLocal')
const { morning, offsetDay, usage } = require('./boilerMeterLocal')

const EVENTS = 'crm_boiler_meter_events'
const RATE = 1.49 // m³ per kg of LNG
// A meter unit is 0.0001 m³. At 1.49 m³/kg, 149 meter units equal 10 grams.
function kilograms(units) {
	return (Math.floor(units / 149) * 10 + Math.round((units % 149) * 10 / 149)) / 1000
}

async function revision(db) {
	const res = await db.collection('crm_boiler_meter_operations').where({ _id: db.command.gte('rev_') })
		.orderBy('_id', 'desc').limit(1).field({ version: true }).get()
	if (!Array.isArray(res.data) || (res.data.length && !Number.isSafeInteger(res.data[0].version)))
		throw new FinancialReadError('invalid_meter_revision', { source: EVENTS })
	return res.data[0]?.version || 0
}

// Include the two bracketing readings so a day inside a multi-day interval can
// point to the complete measured interval without charging any part to that day.
async function readIntervals(db, range) {
	const command = db.command, table = db.collection(EVENTS)
	const start = morning(range.start), end = morning(offsetDay(range.end, 1))
	async function nearest(condition, direction) {
		const res = await table.where({ kind: 'reading', _id: condition }).orderBy('_id', direction)
			.limit(1).field({ _id: true }).get()
		if (!Array.isArray(res.data)) throw new FinancialReadError('invalid_meter_boundary', { source: EVENTS })
		return res.data[0]?._id
	}
	const [before, after] = await Promise.all([nearest(command.lte(start), 'desc'), nearest(command.gte(end), 'asc')])
	const where = command.and([{ _id: command.gte(before || start) }, { _id: command.lte(after || end) }])
	const rows = await readComplete(table, where, {
		command, source: EVENTS, field: { kind: true, day: true, value: true, closing: true }
	})
	if (!before && !after && !rows.length) return null
	const intervals = []
	let previous = null, exchanges = []
	for (const row of rows) {
		if (!Number.isSafeInteger(row.value) || row.value < 0 ||
			row.closing != null && (!Number.isSafeInteger(row.closing) || row.closing < 0))
			throw new FinancialReadError('invalid_meter_value', { source: EVENTS })
		if (row.kind === 'exchange') { exchanges.push(row); continue }
		if (row.kind !== 'reading' || row._id !== morning(row.day))
			throw new FinancialReadError('invalid_meter_event', { source: EVENTS })
		if (previous) intervals.push({ start: previous.day, end: offsetDay(row.day, -1), units: usage(previous, row, exchanges) })
		previous = row
		exchanges = []
	}
	return intervals
}

function summarizeIntervals(intervals, range) {
	let units = 0, count = 0, days = 0, candidate = null, run = null
	const daysBetween = (start, end) => (Date.parse(end) - Date.parse(start)) / 86400000 + 1
	let overlapping = null
	for (const interval of intervals) {
		if (interval.end < range.start || interval.start > range.end) continue
		if (interval.units == null) { run = null; continue }
		if (interval.start < range.start || interval.end > range.end) {
			overlapping = { start: interval.start, end: interval.end }
			continue
		}
		units += interval.units
		if (!Number.isSafeInteger(units)) throw new FinancialReadError('quantity_overflow', { source: EVENTS })
		count++
		days += daysBetween(interval.start, interval.end)
		run = { start: run?.start || interval.start, end: interval.end }
		if (!candidate || daysBetween(run.start, run.end) >= daysBetween(candidate.start, candidate.end)) candidate = run
	}
	const complete = days === daysBetween(range.start, range.end)
	const weight = kilograms(units)
	return { key: 'boiler', label: '站内锅炉自用', count_unit: '段', rate: RATE, complete,
		weight_kg: complete ? weight : null, count: complete ? count : null,
		known_weight_kg: weight, known_count: count, known_volume_m3: units / 10000,
		measured_range: complete ? null : candidate || overlapping }
}

function includeBoiler(outflow, boiler) {
	const known = outflow.complete ? (Math.round(outflow.weight_kg * 1000) + Math.round(boiler.known_weight_kg * 1000)) : null
	if (known != null && !Number.isSafeInteger(known)) throw new FinancialReadError('quantity_overflow', { source: EVENTS })
	const complete = outflow.complete && boiler.complete
	const issues = outflow.issues.slice()
	if (!boiler.complete) issues.push({ code: 'boiler_coverage_incomplete', channel_key: 'boiler',
		message: '锅炉晨读未覆盖整个统计期，或换表缺少旧表止数。仅完整抄表区间计入已核小计。' })
	return { channels: [...outflow.channels, boiler], issues, complete, weight_kg: complete ? known / 1000 : null,
		known_weight_kg: known == null ? null : known / 1000 }
}

// Cached clients require four channels. Put the metered use in their existing
// "other" group while keeping exactly the same authoritative total and loss.
function legacyChannels(outflow) {
	const boiler = outflow.channels.find(row => row.key === 'boiler')
	const channels = outflow.channels.filter(row => row.key !== 'boiler').map(row => {
		if (row.key !== 'other') return row
		const complete = row.complete && boiler.complete
		return { ...row, complete, label: '其他出罐及锅炉自用',
			weight_kg: complete ? (Math.round(row.weight_kg * 1000) + Math.round(boiler.weight_kg * 1000)) / 1000 : null,
			count: complete ? row.count + boiler.count : null }
	})
	return { ...outflow, channels }
}

module.exports = { revision, readIntervals, summarizeIntervals, includeBoiler, legacyChannels }
