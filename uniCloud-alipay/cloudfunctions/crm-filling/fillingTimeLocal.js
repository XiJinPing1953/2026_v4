'use strict'
const text = value => String(value ?? '').trim()
// Source business dates, never edit/creation timestamps, determine the cycle.
// Sales normally have day precision; fillings also support yyyy-mm-dd-hh.
function businessTime(value) {
	const date = text(value)
	const match = date.match(/^(\d{4}-\d{2}-\d{2})(?:(?:-|[ T])(\d{2})(?::(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?([zZ]|[+-]\d{2}:?\d{2})?)?$/)
	if (!match) return null
	const [, day, hour, minute, second, fraction, zone] = match
	const midnight = Date.parse(`${day}T00:00:00+08:00`)
	if (!Number.isFinite(midnight) || new Date(midnight + 28800000).toISOString().slice(0, 10) !== day || Number(hour || 0) > 23 || Number(minute || 0) > 59 || Number(second || 0) > 59) return null
	const start = hour == null ? midnight : Date.parse(`${day}T${hour}:${minute || '00'}:${second || '00'}${fraction ? `.${fraction}` : ''}${zone || '+08:00'}`)
	if (!Number.isFinite(start)) return null
	const span = hour == null ? 86400000 : minute == null ? 3600000 : second == null ? 60000 : fraction == null ? 1000 : 1
	return { date, day, start, end: start + span - 1, precision: hour == null ? 'day' : minute == null ? 'hour' : second == null ? 'minute' : 'second' }
}

module.exports = { businessTime }
