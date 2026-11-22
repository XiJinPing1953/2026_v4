import { friendlyDashboardError } from './dashboardError'

const STALE_THRESHOLD_MS = 60 * 1000

function toNumberOrNull(value) {
	if (value == null || value === '') return null
	const num = Number(value)
	return Number.isFinite(num) ? num : null
}

function formatNumber(value, unit, digits = 2) {
	const num = toNumberOrNull(value)
	if (num == null) return `-- ${unit}`
	return `${num.toFixed(digits)} ${unit}`
}

function formatDateTimeCN(value) {
	const num = toNumberOrNull(value)
	const date = num != null ? new Date(num < 1000000000000 ? num * 1000 : num) : new Date(value)
	const ms = date.getTime()
	if (!Number.isFinite(ms)) return '-'
	const cn = new Date(ms + 8 * 3600000)
	return `${cn.getUTCFullYear()}-${String(cn.getUTCMonth() + 1).padStart(2, '0')}-${String(cn.getUTCDate()).padStart(2, '0')} ${String(cn.getUTCHours()).padStart(2, '0')}:${String(cn.getUTCMinutes()).padStart(2, '0')}:${String(cn.getUTCSeconds()).padStart(2, '0')}`
}

function normalizeTimestampMs(value) {
	const num = toNumberOrNull(value)
	if (num == null || num <= 0) return null
	return num < 1000000000000 ? num * 1000 : num
}

/**
 * 推导储罐监控卡片前端展示状态：
 * - 若距最后成功采样超过 60 秒（如模拟 120 秒且请求失败），本地自动由 online 降级为 stale，绝不继续绿标在线；
 * - 明确保留原 PLC 读数、视觉过滤状态（EMA30/突变确认/失效）及估算口径说明；
 * - 区分初次加载中、刷新失败（保留上次采样）、等待采集与异常状态。
 */
export function deriveTankCardState(telemetry = {}, options = {}) {
	const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
	const quickLoading = Boolean(options.quickLoading)
	const quickLoaded = Boolean(options.quickLoaded)
	const quickError = String(options.quickError || '').trim()
	const rawStatus = ['online', 'stale', 'error', 'empty'].includes(telemetry.status) ? telemetry.status : 'empty'
	const sampledAtMs = normalizeTimestampMs(telemetry.sampledAt)
	const sourceSampledAtMs = normalizeTimestampMs(telemetry.sourceSampledAt)
	const ageBaseMs = sampledAtMs || sourceSampledAtMs || 0
	const elapsedMs = ageBaseMs > 0 ? Math.max(0, now - ageBaseMs) : null
	const hasSample = Boolean(
		ageBaseMs > 0 ||
		toNumberOrNull(telemetry.levelKpa) != null ||
		toNumberOrNull(telemetry.correctedLevelKpa) != null ||
		toNumberOrNull(telemetry.pressureMpa) != null
	)

	let effectiveStatus = rawStatus
	if (!quickLoaded && quickLoading && !hasSample && !quickError) {
		effectiveStatus = 'loading'
	} else if (quickError && !hasSample) {
		effectiveStatus = 'error'
	} else if (rawStatus === 'online' && !ageBaseMs) {
		effectiveStatus = 'empty'
	} else if (rawStatus === 'online' && elapsedMs != null && elapsedMs > STALE_THRESHOLD_MS) {
		effectiveStatus = 'stale'
	}

	const levelPercentNum = toNumberOrNull(telemetry.levelPercent)
	const clampedPercent = levelPercentNum == null ? 0 : Math.min(Math.max(levelPercentNum, 0), 100)
	const percentText = levelPercentNum == null ? '--%' : `${Math.round(clampedPercent)}%`
	const fillHeight = levelPercentNum == null ? '0%' : `${clampedPercent}%`

	const statusLabel =
		effectiveStatus === 'loading'
			? '读取中'
			: effectiveStatus === 'online'
				? '在线'
				: effectiveStatus === 'stale'
					? '数据已过期'
					: effectiveStatus === 'error'
						? '异常'
						: '等待采集'

	const statusClass = `tank-status--${effectiveStatus === 'loading' ? 'empty' : effectiveStatus}`

	const sampledAtText = sampledAtMs
		? elapsedMs != null && elapsedMs > STALE_THRESHOLD_MS
			? `最后成功采样 ${formatDateTimeCN(sampledAtMs)}（已超 ${Math.floor(elapsedMs / 1000)} 秒未更新）`
			: `最后成功采样 ${formatDateTimeCN(sampledAtMs)}`
		: sourceSampledAtMs
			? `原PLC采集 ${formatDateTimeCN(sourceSampledAtMs)}`
			: quickLoading && !quickLoaded
				? '正在读取采样时间…'
				: '暂无采样时间'

	const rawText = `PLC原值：液位 ${formatNumber(telemetry.levelKpa, 'kPa')} · 重量 ${formatNumber(telemetry.lngWeightT, '吨', 3)}`

	const displayStatus = String(telemetry.displayStatus || '').trim()
	const filterBasisText =
		displayStatus === 'pending'
			? '视觉过滤：EMA30 突变确认中，暂用已确认读数；估算口径：模型换算，原 PLC 读数未改'
			: displayStatus === 'live' || displayStatus === 'reset'
				? '视觉过滤：EMA30 已滤波（仅显示）；估算口径：模型换算，原 PLC 读数未改'
				: displayStatus === 'invalid' || displayStatus === 'stale'
					? '视觉过滤：滤波快照不可用/过期，已暂停显示液位与估算重量，原 PLC 读数保留'
					: '估算口径：按原 PLC 液位模型换算（未启用显示滤波）'

	let messageText = ''
	if (effectiveStatus === 'loading') {
		messageText = '正在读取储罐实时状态…'
	} else if (quickError) {
		const readableErr = friendlyDashboardError(quickError, '储罐状态刷新失败')
		messageText = hasSample
			? `本次刷新失败：${readableErr}（保留上次采样结果，请点击重试）`
			: readableErr
	} else if (effectiveStatus === 'stale') {
		const seconds = elapsedMs != null ? Math.floor(elapsedMs / 1000) : null
		messageText = seconds != null && seconds > 60
			? `超过 ${seconds} 秒未收到新采样，显示可能已滞后`
			: telemetry.message || '超过60秒未收到新数据'
	} else if (telemetry.message) {
		messageText = telemetry.message
	} else if (effectiveStatus === 'online') {
		messageText = '现场网关在线'
	} else if (effectiveStatus === 'error') {
		messageText = '采集异常'
	} else {
		messageText = '等待现场网关上报'
	}

	return {
		effectiveStatus,
		isStale: effectiveStatus === 'stale',
		hasSample,
		statusLabel,
		statusClass,
		percentText,
		fillHeight,
		levelText: formatNumber(telemetry.correctedLevelKpa, 'kPa'),
		pressureText: formatNumber(telemetry.pressureMpa, 'MPa'),
		weightText: formatNumber(telemetry.estimatedWeightT, '吨', 3),
		sampledAtText,
		rawText,
		filterBasisText,
		messageText
	}
}
