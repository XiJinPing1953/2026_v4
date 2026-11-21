'use strict'

// A morning reading is the boundary between two usage days. A meter exchange
// is ordered explicitly before or after that morning, regardless of clock time.
const DAY = 86400000
const SCALE = 10000
const morning = (day) => day + '_1'
const stationMinute = (now = Date.now()) => new Date(now + 8 * 3600000).toISOString().slice(0, 16)
const offsetDay = (day, delta) => new Date(Date.parse(day + 'T00:00:00Z') + delta * DAY).toISOString().slice(0, 10)
const nextMonth = (month) => new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 1)).toISOString().slice(0, 10)
function reject(message, code = 400) {
	throw Object.assign(new Error(message), { boilerCode: code })
}
function checkDay(day, today) {
	if (
		typeof day !== 'string' ||
		!/^\d{4}-\d\d-\d\d$/.test(day) ||
		day < '1970-01-01' ||
		!Number.isFinite(Date.parse(day)) ||
		offsetDay(day, 0) !== day ||
		day > today
	)
		reject('请选择有效的抄表日期，最晚可选今天')
	return day
}
function units(value) {
	const s = String(value ?? '').trim()
	if (!/^\d{1,10}(\.\d{1,4})?$/.test(s)) reject('表数须为非负数字，最多 10 位整数、4 位小数')
	const [whole, fraction = ''] = s.split('.')
	return Number(whole) * SCALE + Number(fraction.padEnd(4, '0'))
}
function eventKey(data, now) {
	const day = checkDay(data.day, stationMinute(now).slice(0, 10))
	if (data.kind === 'reading') return morning(day)
	if (
		data.kind !== 'exchange' ||
		!['before', 'after'].includes(data.side) ||
		!/^([01]\d|2[0-3]):[0-5]\d$/.test(data.time || '') ||
		day + 'T' + data.time > stationMinute(now)
	)
		reject('请核对换表时间及与当天晨读的先后顺序')
	return day + (data.side === 'before' ? '_0_' : '_2_') + data.time.replace(':', '')
}
function buildEvent(data, now) {
	const key = eventKey(data, now)
	const exchange = data.kind === 'exchange'
	const reason = String(data.reason || '').trim()
	if ((exchange || data.correct) && (!reason || reason.length > 200)) reject('请填写原因（1 至 200 字）')
	const closing =
		exchange && data.closing != null && String(data.closing).trim() !== '' ? units(data.closing) : null
	return {
		_id: key,
		day: data.day,
		kind: data.kind,
		value: units(data.value),
		closing,
		time: exchange ? data.time : '',
		side: exchange ? data.side : '',
		reason
	}
}
function validateBetween(row, prev, next) {
	const entering = row.kind === 'exchange' ? row.closing : row.value
	const ceiling = next?.kind === 'exchange' ? next.closing : next?.value
	if (prev && entering != null && entering < prev.value) reject('表数低于前一笔读数，请核对；实际换表请登记换表')
	if (ceiling != null && row.value > ceiling) reject('表数高于后一笔读数，请核对')
}
function addVolume(total, difference) {
	const result = total + difference
	if (difference < 0 || !Number.isSafeInteger(result)) reject('用量超出可核对范围，请检查原始读数')
	return result
}
function usage(from, to, exchanges) {
	let start = from.value,
		total = 0
	for (const swap of exchanges) {
		if (swap.closing == null) return null
		total = addVolume(total, swap.closing - start)
		start = swap.value
	}
	return addVolume(total, to.value - start)
}
function daily(day, from, to, exchanges, firstDay) {
	const tomorrow = offsetDay(day, 1)
	let status = '',
		amount = null
	if (!firstDay || day < firstDay) status = '尚无起始晨读'
	else if (!from || !to) status = '缺少 ' + [!from && day, !to && tomorrow].filter(Boolean).join('、') + ' 晨读'
	else {
		amount = usage(from, to, exchanges)
		status = amount == null ? '换表缺旧表止数，待核' : ''
	}
	return { day, start: from?.value ?? null, end: to?.value ?? null, amount, status, exchanges: exchanges.length }
}
function monthLedger(month, today, rows, firstDay, latestDay) {
	const start = month + '-01',
		boundary = nextMonth(month)
	const current = month === today.slice(0, 7)
	const end = current ? today : boundary
	const byDay = new Map(),
		intervals = [],
		exchanges = []
	let prev = null,
		between = []
	let known = 0,
		knownIntervals = 0
	for (const row of rows) {
		if (row.kind === 'exchange') {
			between.push(row)
			exchanges.push(row)
			continue
		}
		byDay.set(row.day, row)
		if (prev && row.day > start && prev.day < end) {
			const amount = usage(prev, row, between)
			const inside = prev.day >= start && row.day <= end
			if (inside && amount != null) {
				known = addVolume(known, amount)
				knownIntervals++
			}
			if (offsetDay(prev.day, 1) !== row.day)
				intervals.push({ start: prev.day, end: offsetDay(row.day, -1), amount, inside })
		}
		prev = row
		between = []
	}
	const days = []
	const from = firstDay && firstDay > start ? firstDay : start
	if (firstDay)
		for (let day = from; day < end; day = offsetDay(day, 1)) {
			const next = offsetDay(day, 1)
			days.push(
				daily(
					day,
					byDay.get(day),
					byDay.get(next),
					exchanges.filter((x) => x._id > morning(day) && x._id < morning(next)),
					firstDay
				)
			)
		}
	const through = latestDay && latestDay < end ? latestDay : end
	const coverageStart = current ? from : start
	const complete = Boolean(
		through > coverageStart &&
			byDay.has(coverageStart) &&
			byDay.has(current ? through : end) &&
			exchanges
				.filter((x) => x._id > morning(coverageStart) && x._id < morning(current ? through : end))
				.every((x) => x.closing != null)
	)
	const records = rows.filter((r) => r.day >= start && r.day < boundary).reverse()
	return {
		month,
		current,
		days: days.reverse(),
		records,
		intervals,
		known,
		knownIntervals,
		complete,
		from: coverageStart,
		through: through > coverageStart ? offsetDay(through, -1) : null,
		pendingDays: days.filter((d) => d.amount == null).length,
		firstDay
	}
}
module.exports = {
	morning,
	stationMinute,
	nextMonth,
	offsetDay,
	checkDay,
	units,
	eventKey,
	buildEvent,
	validateBetween,
	usage,
	daily,
	monthLedger,
	reject
}
