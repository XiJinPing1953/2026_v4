function normalizeText(value) {
	return value == null ? '' : String(value).trim()
}

export function padPointNo(value) {
	return String(Math.max(Number(value) || 0, 0)).padStart(2, '0')
}

export function formatBeijingClock(timestamp) {
	const num = Number(timestamp || 0)
	if (!Number.isFinite(num) || num <= 0) return ''
	return new Date(num + 8 * 3600000).toISOString().slice(11, 19)
}

export function isItemCheckedIn(item = {}) {
	const method = normalizeText(item?.entry_method)
	if (method === 'pda_scan' || method === 'camera_scan') return true
	if (method === 'manual_fallback') return Boolean(normalizeText(item?.manual_fallback_reason))
	return false
}

export function summarizeInspectionCheckin(items = []) {
	const list = Array.isArray(items) ? items : []
	let scanCount = 0
	let fallbackCount = 0
	const fallbackItems = []
	for (const item of list) {
		const method = normalizeText(item?.entry_method)
		if (method === 'pda_scan' || method === 'camera_scan') {
			scanCount += 1
		} else if (method === 'manual_fallback') {
			fallbackCount += 1
			fallbackItems.push({
				item_code: normalizeText(item?.item_code),
				point_no: Number(item?.point_no || 0),
				point_zone_code: normalizeText(item?.point_zone_code),
				label: normalizeText(item?.item_label_snapshot || item?.item_label || item?.label),
				reason: normalizeText(item?.manual_fallback_reason)
			})
		}
	}
	return {
		total: list.length,
		scanCount,
		fallbackCount,
		hasCheckinMeta: scanCount > 0 || fallbackCount > 0,
		fallbackItems
	}
}

export function formatItemCheckinBadge(item = {}) {
	const method = normalizeText(item?.entry_method)
	const clock = formatBeijingClock(item?.scanned_at)
	const prefix = Number(item?.point_no) > 0
		? `${padPointNo(item.point_no)}号${item?.point_zone_code ? `(${item.point_zone_code})` : ''} · `
		: ''
	if (method === 'pda_scan') {
		return { kind: 'scan', text: `${prefix}PDA扫码打卡${clock ? ` ${clock}` : ''}` }
	}
	if (method === 'camera_scan') {
		return { kind: 'scan', text: `${prefix}摄像头扫码打卡${clock ? ` ${clock}` : ''}` }
	}
	if (method === 'manual_fallback') {
		const reason = normalizeText(item?.manual_fallback_reason)
		return {
			kind: 'fallback',
			text: `${prefix}标牌异常手动补录${reason ? `：${reason}` : ''}${clock ? ` · ${clock}` : ''}`
		}
	}
	return null
}
