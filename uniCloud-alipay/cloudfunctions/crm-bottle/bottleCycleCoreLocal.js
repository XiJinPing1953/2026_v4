'use strict'

const { createHash } = require('crypto')

const CYCLE_ENGINE_VERSION = 'bottle-cycle-2026-12-21-v1'
const BJT_OFFSET_MS = 8 * 3600000

const STATES = Object.freeze({
	AT_STATION_UNLOADED: 'at_station_unloaded',
	AT_STATION_WEIGHED_EMPTY: 'at_station_weighed_empty',
	AT_STATION_PERMITTED: 'at_station_permitted',
	AT_STATION_FULL: 'at_station_full',
	ON_TRUCK_FULL: 'on_truck_full',
	AT_CUSTOMER: 'at_customer',
	ON_TRUCK_EMPTY: 'on_truck_empty'
})

const STATE_LABELS = Object.freeze({
	[STATES.AT_STATION_UNLOADED]: '在站已卸车(待回瓶复秤)',
	[STATES.AT_STATION_WEIGHED_EMPTY]: '在站已回秤(待充装)',
	[STATES.AT_STATION_PERMITTED]: '在站已许可充装',
	[STATES.AT_STATION_FULL]: '在站重瓶(待装车)',
	[STATES.ON_TRUCK_FULL]: '在车重瓶(待出瓶)',
	[STATES.AT_CUSTOMER]: '在客户(使用中)',
	[STATES.ON_TRUCK_EMPTY]: '在车空瓶(待卸车)'
})

const EVENTS = Object.freeze({
	RETURN_REWEIGH: 'return_reweigh',
	FILL_PERMIT: 'fill_permit',
	FILL_REWEIGH: 'fill_reweigh',
	TRUCK_LOAD: 'truck_load',
	TRUCK_UNLOAD_FULL: 'truck_unload_full',
	SALE_OUT: 'sale_out',
	SALE_BACK: 'sale_back',
	DEFERRED_BACK_WEIGH: 'deferred_back_weigh',
	TRUCK_UNLOAD_EMPTY: 'truck_unload_empty',
	ADMIN_RESET: 'admin_reset'
})

const CHANNELS = Object.freeze({
	PDA_BLE: 'pda_ble',
	PDA_LABEL: 'pda_label',
	PDA_DEFERRED_SCAN: 'pda_deferred_scan',
	PDA_CARGO: 'pda_cargo',
	WEB_MANUAL: 'web_manual',
	RFID_PERMIT: 'rfid_permit',
	ADMIN_RESET: 'admin_reset',
	UNKNOWN: 'unknown'
})

const OUT_LOSS_QUALITY = Object.freeze({
	MEASURED_BLE: 'measured_ble',
	CARRIED_LABEL: 'carried_label',
	WEB_MANUAL: 'web_manual',
	ADMIN_OVERRIDE: 'admin_override',
	INCOMPLETE: 'incomplete'
})

const RETURN_LOSS_QUALITY = Object.freeze({
	MEASURED_CUSTOMER_BLE: 'measured_customer_ble',
	MEASURED_DEFERRED_STATION: 'measured_deferred_station',
	WEB_MANUAL: 'web_manual',
	ADMIN_OVERRIDE: 'admin_override',
	INCOMPLETE: 'incomplete'
})

const CYCLE_STATUS = Object.freeze({
	OPEN: 'open',
	CLOSED: 'closed',
	INTERRUPTED: 'interrupted',
	ADMIN_CLOSED: 'admin_closed'
})

const DEFAULT_POLICY = Object.freeze({
	enabled: true,
	mode: 'shadow',
	cutoff_day: '',
	bypass_legacy_anomaly_after_cutoff: false,
	use_cycle_head_for_reweigh_guard: false,
	require_filling_permit: false
})

const VALID_STATE_SET = new Set(Object.values(STATES))
const VALID_EVENT_SET = new Set(Object.values(EVENTS))
const VALID_CHANNEL_SET = new Set(Object.values(CHANNELS))

function text(value) {
	return value == null ? '' : String(value).trim()
}

function normalizeBottleNo(value) {
	return text(value).toUpperCase().replace(/\s+/g, '')
}

function toNumber(value) {
	if (value === '' || value == null || typeof value === 'boolean') return null
	const n = Number(value)
	return Number.isFinite(n) ? n : null
}

function roundKg(value) {
	const n = toNumber(value)
	if (n == null) return null
	const rounded = Math.round((n + Number.EPSILON) * 1000) / 1000
	return Object.is(rounded, -0) ? 0 : rounded
}

function diffKg(a, b) {
	const na = toNumber(a)
	const nb = toNumber(b)
	if (na == null || nb == null) return null
	return roundKg(na - nb)
}

function bjtDay(timestampMs) {
	const ms = toNumber(timestampMs)
	if (!(ms > 0)) return ''
	return new Date(ms + BJT_OFFSET_MS).toISOString().slice(0, 10)
}

function isValidCalendarDay(raw) {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false
	const ms = Date.parse(`${raw}T00:00:00+08:00`)
	if (!Number.isFinite(ms)) return false
	return bjtDay(ms) === raw
}

function normalizeDay(value, fallbackMs = null) {
	const raw = text(value).slice(0, 10)
	if (isValidCalendarDay(raw)) return raw
	return fallbackMs != null ? bjtDay(fallbackMs) : ''
}

function hashHex(parts, length = 32) {
	return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, length)
}

function bottleHeadId(bottleId) {
	const id = text(bottleId)
	if (!id) throw new Error('缺少钢瓶档案编号')
	return `head_${id}`
}

function deterministicCycleId(bottleId, originSourceType, originSourceId) {
	return `cyc_${hashHex(['bottle-cycle', text(bottleId), text(originSourceType), text(originSourceId)], 32)}`
}

function eventIdempotencyKey(event) {
	return [
		text(event?.type),
		text(event?.source_type),
		text(event?.source_id),
		text(event?.bottle_id),
		event?.is_correction ? `corr:${text(event?.correction_id || event?.at)}` : ''
	].filter(Boolean).join(':')
}

function normalizePolicy(raw = null) {
	const enabled = raw?.enabled !== false
	const mode = text(raw?.mode) === 'enforced' ? 'enforced' : 'shadow'
	const cutoffDay = normalizeDay(raw?.cutoff_day)
	const temporaryBypassBottleNos = Array.isArray(raw?.temporary_bypass_bottle_nos)
		? [...new Set(raw.temporary_bypass_bottle_nos.map(normalizeBottleNo).filter(Boolean))]
		: []
	return {
		enabled,
		mode,
		cutoff_day: cutoffDay,
		bypass_legacy_anomaly_after_cutoff: enabled && mode === 'enforced' && raw?.bypass_legacy_anomaly_after_cutoff === true && Boolean(cutoffDay),
		use_cycle_head_for_reweigh_guard: enabled && mode === 'enforced' && raw?.use_cycle_head_for_reweigh_guard === true,
		require_filling_permit: raw?.require_filling_permit === true,
		temporary_bypass_bottle_nos: temporaryBypassBottleNos,
		is_historical_replay: raw?.is_historical_replay === true
	}
}

function isTemporaryBypassBottle(rawPolicy, bottleNo) {
	const no = normalizeBottleNo(bottleNo)
	if (!no) return false
	return normalizePolicy(rawPolicy).temporary_bypass_bottle_nos.includes(no)
}

function shouldUseNewBottleGuard({ policy: rawPolicy, businessDay, head, isSupportedPhysicalFlow = true } = {}) {
	const policy = normalizePolicy(rawPolicy)
	const day = normalizeDay(businessDay)
	if (!policy.enabled || policy.mode !== 'enforced') return false
	if (!policy.use_cycle_head_for_reweigh_guard) return false
	if (!policy.cutoff_day || !day || day < policy.cutoff_day) return false
	if (head?.bootstrap_complete !== true) return false
	return Boolean(isSupportedPhysicalFlow)
}

function shouldBypassLegacyAnomalyForBottle({ policy: rawPolicy, businessDay, head, isSupportedPhysicalFlow = true } = {}) {
	const policy = normalizePolicy(rawPolicy)
	if (!policy.bypass_legacy_anomaly_after_cutoff) return false
	return shouldUseNewBottleGuard({ policy, businessDay, head, isSupportedPhysicalFlow })
}

function shouldBypassLegacyAnomaly(rawPolicy, businessDay) {
	const policy = normalizePolicy(rawPolicy)
	const day = normalizeDay(businessDay)
	if (!policy.bypass_legacy_anomaly_after_cutoff || !policy.cutoff_day || !day) return false
	return day >= policy.cutoff_day
}

function shouldUseCycleHeadGuard(rawPolicy) {
	return normalizePolicy(rawPolicy).use_cycle_head_for_reweigh_guard
}

function vehiclesConflict(head, event) {
	const hv = text(head?.vehicle_id)
	const ev = text(event?.vehicle_id)
	if (hv && ev && hv !== ev) return true
	const hp = normalizeBottleNo(head?.plate)
	const ep = normalizeBottleNo(event?.plate)
	if (hp && ep && hp !== ep) return true
	return false
}

function sameVehicleStrict(head, event) {
	if (vehiclesConflict(head, event)) return false
	const hv = text(head?.vehicle_id)
	const ev = text(event?.vehicle_id)
	if (hv && ev) return hv === ev
	const hp = normalizeBottleNo(head?.plate)
	const ep = normalizeBottleNo(event?.plate)
	if (hp && ep) return hp === ep
	return false
}

function clone(value) {
	return value == null ? value : JSON.parse(JSON.stringify(value))
}

function canonicalizeValue(value) {
	if (Array.isArray(value)) return value.map(canonicalizeValue)
	if (value && typeof value === 'object') {
		const sorted = {}
		for (const key of Object.keys(value).sort()) {
			if (value[key] !== undefined) sorted[key] = canonicalizeValue(value[key])
		}
		return sorted
	}
	return value
}

function canonicalJson(value) {
	return JSON.stringify(canonicalizeValue(value))
}

function resolveBatchRowKind(batch, row, bottleId = '') {
	const bid = text(bottleId || row?.id)
	return text(row?.kind || (bid && batch?.bottleKinds?.[bid]) || '')
}

function buildAnchorSnapshot(cycle, { closedOnly = false } = {}) {
	if (!cycle) return null
	if (closedOnly) {
		return {
			closed_only: true,
			origin: text(cycle.origin || 'admin_reset'),
			state: '',
			opened_at: Number(cycle.opened_at || 0),
			opened_day: text(cycle.opened_day),
			tare_weight: roundKg(cycle.tare_weight),
			previous_cycle_id: text(cycle.previous_cycle_id),
			admin_reset: clone(cycle.admin_reset || null),
			event_keys: clone(Array.isArray(cycle.event_keys) ? cycle.event_keys : [])
		}
	}
	return {
		closed_only: false,
		origin: text(cycle.origin),
		state: text(cycle.state),
		opened_at: Number(cycle.opened_at || 0),
		opened_day: text(cycle.opened_day),
		first_fill_day: text(cycle.first_fill_day),
		tare_weight: roundKg(cycle.tare_weight),
		previous_cycle_id: text(cycle.previous_cycle_id),
		current_vehicle_id: text(cycle.current_vehicle_id),
		current_plate: normalizeBottleNo(cycle.current_plate),
		current_customer_id: text(cycle.current_customer_id),
		current_customer_name: text(cycle.current_customer_name),
		return_reweigh: clone(cycle.return_reweigh || null),
		fillings: clone(Array.isArray(cycle.fillings) ? cycle.fillings : []),
		loads: clone(Array.isArray(cycle.loads) ? cycle.loads : []),
		sale_back: clone(cycle.sale_back || null),
		admin_reset: clone(cycle.admin_reset || null),
		event_keys: clone(Array.isArray(cycle.event_keys) ? cycle.event_keys : [])
	}
}

function restoreCycleFromAnchor(anchor, { bottleId, bottleNo, existingRevision = 1 } = {}) {
	if (!anchor) return null
	const snap = anchor.anchor_snapshot && typeof anchor.anchor_snapshot === 'object' ? anchor.anchor_snapshot : null
	const isClosedOnly = snap ? snap.closed_only === true : (anchor.origin === 'admin_reset' && !anchor.state)
	const openedAt = Number(snap?.opened_at || anchor.opened_at || 0)
	const bid = text(bottleId || anchor.bottle_id)
	const bno = normalizeBottleNo(bottleNo || anchor.bottle_no)
	if (isClosedOnly) {
		const preservedAnchor = clone(anchor)
		return {
			closedOnly: true,
			sinceAt: openedAt,
			anchorEventKeys: clone(snap?.event_keys || anchor.event_keys || []),
			preservedAnchor,
			initialActiveCycle: null,
			initialHead: {
				_id: bottleHeadId(bid),
				schema_version: CYCLE_ENGINE_VERSION,
				bottle_id: bid,
				bottle_no: bno,
				state: '',
				active_cycle_id: '',
				last_closed_cycle_id: anchor._id,
				vehicle_id: '',
				plate: '',
				customer_id: '',
				customer_name: '',
				filling_id: '',
				bootstrap_complete: false,
				pending_missed_unload: null,
				state_entered_at: openedAt,
				last_event_type: 'admin_reset',
				last_event_key: (snap?.event_keys || anchor.event_keys || [])[0] || '',
				last_event_at: openedAt,
				revision: Number(existingRevision || 1),
				updated_at: openedAt
			}
		}
	}
	if (!snap && (anchor.sale_out || anchor.close_return_reweigh || anchor.unload || anchor.deferred_back_weigh || (anchor.event_keys || []).length > 1)) {
		throw Object.assign(new Error(`锚点轮次 ${anchor._id} 缺少不可变快照且已发生推进，禁止盲目覆盖重放`), { code: 409, cycleCode: 409, error_code: 'BOTTLE_CYCLE_LEGACY_ANCHOR_NO_SNAPSHOT' })
	}
	const fillings = clone(snap ? (snap.fillings || []) : (anchor.fillings || []))
	const state = text(snap ? snap.state : anchor.state)
	const vehicleId = text(snap ? snap.current_vehicle_id : anchor.current_vehicle_id)
	const plate = normalizeBottleNo(snap ? snap.current_plate : anchor.current_plate)
	const customerId = text(snap ? snap.current_customer_id : anchor.current_customer_id)
	const customerName = text(snap ? snap.current_customer_name : anchor.current_customer_name)
	const eventKeys = clone(snap ? (snap.event_keys || []) : (anchor.event_keys || []).slice(0, 1))
	const cleanAnchor = {
		_id: anchor._id,
		schema_version: anchor.schema_version || CYCLE_ENGINE_VERSION,
		bottle_id: bid,
		bottle_no: bno,
		tare_weight: roundKg(snap ? snap.tare_weight : anchor.tare_weight),
		origin: text(snap ? snap.origin : anchor.origin),
		previous_cycle_id: text(snap ? snap.previous_cycle_id : anchor.previous_cycle_id),
		next_cycle_id: '',
		status: CYCLE_STATUS.OPEN,
		state,
		opened_at: openedAt,
		opened_day: text(snap ? snap.opened_day : anchor.opened_day),
		first_fill_day: text(snap ? snap.first_fill_day : anchor.first_fill_day),
		closed_at: null,
		closed_day: '',
		report_day: text(snap ? (snap.first_fill_day || snap.opened_day) : (anchor.first_fill_day || anchor.opened_day)),
		close_reason: '',
		direct_resale_from: null,
		current_vehicle_id: vehicleId,
		current_plate: plate,
		current_customer_id: customerId,
		current_customer_name: customerName,
		return_reweigh: clone(snap ? snap.return_reweigh : anchor.return_reweigh),
		return_reweigh_history: [],
		permit: null,
		fillings,
		loads: clone(snap ? (snap.loads || []) : (anchor.loads || [])),
		full_unloads: [],
		sale_out: null,
		sale_back: clone(snap ? snap.sale_back : anchor.sale_back),
		deferred_back_weigh: null,
		unload: null,
		close_return_reweigh: null,
		bypasses: [],
		transition_anomalies: [],
		admin_reset: clone(snap ? snap.admin_reset : anchor.admin_reset),
		anchor_snapshot: snap ? clone(snap) : buildAnchorSnapshot(anchor),
		event_keys: eventKeys,
		metrics: null,
		revision: Number(anchor.revision || 1),
		created_at: Number(anchor.created_at || openedAt),
		updated_at: openedAt
	}
	cleanAnchor.metrics = computeCycleMetrics(cleanAnchor)
	const initialHead = {
		_id: bottleHeadId(bid),
		schema_version: CYCLE_ENGINE_VERSION,
		bottle_id: bid,
		bottle_no: bno,
		state,
		active_cycle_id: cleanAnchor._id,
		last_closed_cycle_id: cleanAnchor.previous_cycle_id || '',
		vehicle_id: vehicleId,
		plate,
		customer_id: customerId,
		customer_name: customerName,
		filling_id: fillings.length ? text(fillings[fillings.length - 1]?.source_id) : '',
		bootstrap_complete: true,
		state_entered_at: openedAt,
		last_event_type: cleanAnchor.origin,
		last_event_key: eventKeys[0] || '',
		last_event_at: openedAt,
		revision: Number(existingRevision || 1),
		updated_at: openedAt
	}
	return {
		closedOnly: false,
		sinceAt: openedAt,
		anchorEventKeys: clone(eventKeys),
		preservedAnchor: null,
		initialActiveCycle: cleanAnchor,
		initialHead: { ...initialHead, pending_missed_unload: null }
	}
}

function resolveSaleChannel(row, direction = 'sale_out', { sale = null, fromPda = false } = {}) {
	const src = text(row?.weight_source).toLowerCase()
	if (direction === 'sale_back' && (row?.deferred_back_weigh === true || src === 'deferred_back_scan')) {
		return CHANNELS.PDA_DEFERRED_SCAN
	}
	if (direction === 'sale_out' && src === 'filling_reweigh') {
		return CHANNELS.PDA_LABEL
	}
	if (direction === 'sale_out' && src === 'temporary_bottle_bypass') {
		return CHANNELS.UNKNOWN
	}
	if (src === 'web_manual' || src === 'manual') {
		return CHANNELS.WEB_MANUAL
	}
	const hasDevice = Boolean(text(row?.scale_device_id || row?.device_id))
	const hasSessionProof = Boolean(text(row?.scale_session_id)) && Number(row?.scale_stable_seq || 0) > 0
	const hasSampledAt = Number(row?.weight_sampled_at || row?.sampled_at || 0) > 0
	if ((hasDevice || hasSessionProof) && hasSampledAt && (!src || src === 'ble_scale' || src === 'web_ble')) {
		return CHANNELS.PDA_BLE
	}
	if (src === 'ble_scale' || src === 'web_ble') {
		// Bare BLE tag without hardware device + sampling timestamp proof must NOT enter hardware rankings (P1-A).
		return CHANNELS.UNKNOWN
	}
	const isPdaSource = Boolean(fromPda || sale?.mobile_create_operation_key || text(sale?.source) === 'mobile-sale-v1')
	if (isPdaSource) {
		return CHANNELS.UNKNOWN
	}
	return CHANNELS.WEB_MANUAL
}

function resolvePendingMissedUnload(head, vehicleId = '', plate = '') {
	const pending = head?.pending_missed_unload
	if (!pending || typeof pending !== 'object') return null
	const cycleId = text(pending.cycle_id)
	const physicalAt = toNumber(pending.physical_arrived_at)
	if (!cycleId || !(physicalAt > 0)) return null
	const candidate = { vehicle_id: text(vehicleId), plate: normalizeBottleNo(plate) }
	if (!sameVehicleStrict(pending, candidate)) return null
	return {
		cycle_id: cycleId,
		vehicle_id: text(pending.vehicle_id),
		plate: normalizeBottleNo(pending.plate),
		physical_arrived_at: physicalAt,
		return_reweigh_source_id: text(pending.return_reweigh_source_id)
	}
}

function matchRetroactiveUnloadCycle(cycle, event, targetCycleId = '') {
	if (!cycle || cycle.status === CYCLE_STATUS.OPEN) return false
	if (targetCycleId && cycle._id !== targetCycleId) return false
	if (cycle.unload && cycle.unload.auto_from_return_reweigh !== true) return false
	// Strict matching (R5-02): ONLY match cycles that actually recorded missed-unload evidence;
	// never match ordinary closed cycles (such as direct_resale_on_truck) just because cycle.unload is null.
	const isMissedScanCycle = cycle.unload?.auto_from_return_reweigh === true
		|| cycle.unload?.missed_unload_scan === true
		|| (Array.isArray(cycle.transition_anomalies) && cycle.transition_anomalies.some(a => a?.code === 'missed_truck_unload_scan'))
	if (!isMissedScanCycle) return false
	const cycleVehicleId = text(cycle.unload?.vehicle_id || cycle.sale_back?.vehicle_id || cycle.current_vehicle_id)
	const cyclePlate = normalizeBottleNo(cycle.unload?.plate || cycle.sale_back?.plate || cycle.current_plate)
	if (!cycleVehicleId && !cyclePlate) return false
	const eventVehicleId = text(event?.vehicle_id)
	const eventPlate = normalizeBottleNo(event?.plate)
	if (cycleVehicleId && eventVehicleId && cycleVehicleId !== eventVehicleId) return false
	if (cyclePlate && eventPlate && cyclePlate !== eventPlate) return false
	return Boolean((cycleVehicleId && eventVehicleId && cycleVehicleId === eventVehicleId) || (cyclePlate && eventPlate && cyclePlate === eventPlate))
}

function mergeRetroactiveUnload(cycle, evidence, eventAt) {
	if (!cycle || !evidence) return null
	const patched = clone(cycle)
	const wasMissedScan = patched.unload?.auto_from_return_reweigh === true || patched.unload?.missed_unload_scan === true
	patched.unload = {
		...evidence,
		...(wasMissedScan ? { missed_unload_scan: true, auto_from_return_reweigh: false, reconciled_from_return_reweigh: true } : {})
	}
	patched.updated_at = Math.max(Number(patched.updated_at || 0), Number(eventAt || 0))
	patched.metrics = computeCycleMetrics(patched)
	return patched
}

function stateLabel(state) {
	return STATE_LABELS[state] || state || '未建环'
}

function durationMs(startAt, endAt) {
	const s = toNumber(startAt)
	const e = toNumber(endAt)
	if (!(s > 0) || !(e > 0)) return null
	return e >= s ? Math.round(e - s) : null
}

function computeCycleMetrics(cycle) {
	if (!cycle) return null
	const tare = roundKg(cycle.tare_weight)
	const preFillGross = roundKg(cycle.return_reweigh?.gross_weight)
	const fillings = Array.isArray(cycle.fillings) ? cycle.fillings : []
	const firstFill = fillings[0] || null
	const lastFill = fillings.length ? fillings[fillings.length - 1] : null
	const postFillGross = roundKg(lastFill?.gross_weight)

	let fillNetTotal = null
	if (fillings.length) {
		let total = 0
		let allValid = true
		for (const fill of fillings) {
			const w = toNumber(fill?.fill_weight)
			if (w == null) { allValid = false; break }
			total += w
		}
		if (allValid) fillNetTotal = roundKg(total)
	}

	let supplementStandingLoss = 0
	if (fillings.length > 1) {
		let sumDiff = 0
		let known = true
		for (let i = 1; i < fillings.length; i += 1) {
			const prevEnd = toNumber(fillings[i - 1]?.gross_weight)
			const nextPre = toNumber(fillings[i]?.pre_fill_gross)
			if (prevEnd == null || nextPre == null) { known = false; break }
			sumDiff += (prevEnd - nextPre)
		}
		supplementStandingLoss = known ? roundKg(sumDiff) : null
	}

	const returnHistory = Array.isArray(cycle.return_reweigh_history) ? cycle.return_reweigh_history : []
	const firstReturnGross = returnHistory.length ? roundKg(returnHistory[0]?.gross_weight) : preFillGross
	const stationStandingLoss = returnHistory.length && firstReturnGross != null && preFillGross != null
		? diffKg(firstReturnGross, preFillGross)
		: 0

	const saleOut = cycle.sale_out || null
	const outGross = roundKg(saleOut?.gross_weight)
	const isDirectResale = cycle.origin === 'direct_resale_on_truck'
	const resaleBasisGross = isDirectResale ? roundKg(cycle.direct_resale_from?.previous_back_gross) : null
	const outLoss = isDirectResale
		? diffKg(resaleBasisGross, outGross)
		: diffKg(postFillGross, outGross)

	const hasAdminReset = Boolean(cycle.admin_reset)
	const fillManualCorrected = fillings.some(f => f?.manual_corrected === true || f?.channel === CHANNELS.WEB_MANUAL)
	const resaleUpstreamManual = isDirectResale && cycle.direct_resale_from?.manual_corrected === true
	let outLossQuality = OUT_LOSS_QUALITY.INCOMPLETE
	if (hasAdminReset) {
		outLossQuality = OUT_LOSS_QUALITY.ADMIN_OVERRIDE
	} else if (outGross != null && saleOut && (isDirectResale ? resaleBasisGross != null : postFillGross != null)) {
		if (saleOut.manual_corrected === true || saleOut.channel === CHANNELS.WEB_MANUAL || (!isDirectResale && fillManualCorrected) || resaleUpstreamManual) {
			outLossQuality = OUT_LOSS_QUALITY.WEB_MANUAL
		} else if (saleOut.channel === CHANNELS.PDA_BLE) {
			outLossQuality = OUT_LOSS_QUALITY.MEASURED_BLE
		} else if (saleOut.channel === CHANNELS.PDA_LABEL) {
			outLossQuality = OUT_LOSS_QUALITY.CARRIED_LABEL
		}
	}

	const saleBack = cycle.sale_back || null
	const deferredWeigh = cycle.deferred_back_weigh || null
	const effectiveBackGross = saleBack?.deferred
		? roundKg(deferredWeigh?.gross_weight)
		: roundKg(saleBack?.gross_weight)

	const customerUsage = diffKg(outGross, effectiveBackGross)
	const closeReturn = cycle.close_return_reweigh || null
	const nextReturnGross = roundKg(closeReturn?.gross_weight)
	const returnLoss = diffKg(effectiveBackGross, nextReturnGross)

	let returnLossQuality = RETURN_LOSS_QUALITY.INCOMPLETE
	if (hasAdminReset) {
		returnLossQuality = RETURN_LOSS_QUALITY.ADMIN_OVERRIDE
	} else if (effectiveBackGross != null && nextReturnGross != null && saleBack) {
		if (saleBack.manual_corrected === true || saleBack.channel === CHANNELS.WEB_MANUAL) {
			returnLossQuality = RETURN_LOSS_QUALITY.WEB_MANUAL
		} else if (saleBack.deferred) {
			returnLossQuality = deferredWeigh?.channel === CHANNELS.WEB_MANUAL
				? RETURN_LOSS_QUALITY.WEB_MANUAL
				: RETURN_LOSS_QUALITY.MEASURED_DEFERRED_STATION
		} else if (saleBack.channel === CHANNELS.PDA_BLE) {
			returnLossQuality = RETURN_LOSS_QUALITY.MEASURED_CUSTOMER_BLE
		}
	}

	const loads = Array.isArray(cycle.loads) ? cycle.loads : []
	const firstLoadAfterLastFill = lastFill?.at
		? (loads.find(row => Number(row?.at || 0) >= Number(lastFill.at)) || loads[0] || null)
		: (loads[0] || null)
	const latestLoad = loads.length ? loads[loads.length - 1] : null
	const unloadAt = cycle.unload?.at ?? deferredWeigh?.at ?? null

	const durations = {
		fill_to_load_ms: durationMs(lastFill?.at, firstLoadAfterLastFill?.at),
		load_to_sale_out_ms: durationMs(latestLoad?.at, saleOut?.at),
		fill_to_sale_out_ms: durationMs(lastFill?.at, saleOut?.at),
		customer_hold_ms: durationMs(saleOut?.at, saleBack?.at),
		sale_back_to_unload_ms: durationMs(saleBack?.at, unloadAt),
		unload_to_next_reweigh_ms: durationMs(unloadAt, closeReturn?.at),
		full_cycle_ms: durationMs(cycle.return_reweigh?.at, closeReturn?.at)
	}

	const bypasses = Array.isArray(cycle.bypasses) ? cycle.bypasses : []
	const anomalies = Array.isArray(cycle.transition_anomalies) ? cycle.transition_anomalies : []
	const isCleanHardwareCycle = cycle.status === CYCLE_STATUS.CLOSED
		&& cycle.close_reason !== 'direct_resale_on_truck'
		&& !hasAdminReset
		&& bypasses.length === 0
		&& anomalies.length === 0
		&& ['normal_loop', 'initial_return_reweigh'].includes(cycle.origin)
		&& outLossQuality === OUT_LOSS_QUALITY.MEASURED_BLE
		&& [RETURN_LOSS_QUALITY.MEASURED_CUSTOMER_BLE, RETURN_LOSS_QUALITY.MEASURED_DEFERRED_STATION].includes(returnLossQuality)

	return {
		tare_weight_kg: tare,
		pre_fill_gross_kg: preFillGross,
		station_standing_loss_kg: stationStandingLoss,
		post_fill_gross_kg: postFillGross,
		fill_count: fillings.length,
		fill_net_total_kg: fillNetTotal,
		station_supplement_standing_loss_kg: supplementStandingLoss,
		is_direct_resale: isDirectResale,
		resale_basis_gross_kg: resaleBasisGross,
		out_gross_kg: outGross,
		out_loss_kg: outLoss,
		out_loss_quality: outLossQuality,
		customer_usage_kg: customerUsage,
		back_gross_kg: effectiveBackGross,
		next_return_reweigh_gross_kg: nextReturnGross,
		return_loss_kg: returnLoss,
		return_loss_quality: returnLossQuality,
		load_count: loads.length,
		full_unload_count: Array.isArray(cycle.full_unloads) ? cycle.full_unloads.length : 0,
		durations_ms: durations,
		is_clean_hardware_cycle: isCleanHardwareCycle
	}
}

function reject(msg, code = 422, errorCode = 'BOTTLE_CYCLE_CONFLICT') {
	return { ok: false, code, error_code: errorCode, msg }
}

function validateBaseEvent(rawEvent) {
	if (!rawEvent || typeof rawEvent !== 'object' || Array.isArray(rawEvent)) {
		return reject('钢瓶闭环事件格式无效', 400, 'BOTTLE_CYCLE_INVALID_EVENT')
	}
	const type = text(rawEvent.type)
	if (!VALID_EVENT_SET.has(type)) return reject(`不支持的钢瓶闭环事件类型：${type || '空'}`, 400, 'BOTTLE_CYCLE_INVALID_EVENT')
	const bottleId = text(rawEvent.bottle_id)
	const bottleNo = normalizeBottleNo(rawEvent.bottle_no)
	const sourceType = text(rawEvent.source_type)
	const sourceId = text(rawEvent.source_id)
	const at = toNumber(rawEvent.at)
	if (!bottleId || !bottleNo) return reject('钢瓶闭环事件缺少瓶档 ID 或瓶号', 400, 'BOTTLE_CYCLE_INVALID_EVENT')
	if (!sourceType || !sourceId) return reject('钢瓶闭环事件缺少源单类型或源单编号', 400, 'BOTTLE_CYCLE_INVALID_EVENT')
	if (!(at > 0)) return reject('钢瓶闭环事件缺少有效时间戳', 400, 'BOTTLE_CYCLE_INVALID_EVENT')
	const channel = text(rawEvent.channel)
	if (channel && !VALID_CHANNEL_SET.has(channel)) {
		return reject(`不支持的业务来源通道：${channel}`, 400, 'BOTTLE_CYCLE_INVALID_EVENT')
	}
	return {
		ok: true,
		event: {
			...rawEvent,
			type,
			bottle_id: bottleId,
			bottle_no: bottleNo,
			source_type: sourceType,
			source_id: sourceId,
			at: Math.round(at),
			business_day: normalizeDay(rawEvent.business_day, at),
			channel,
			tare_weight: roundKg(rawEvent.tare_weight),
			gross_weight: roundKg(rawEvent.gross_weight),
			net_weight: roundKg(rawEvent.net_weight),
			fill_weight: roundKg(rawEvent.fill_weight),
			pre_fill_gross: roundKg(rawEvent.pre_fill_gross),
			vehicle_id: text(rawEvent.vehicle_id),
			plate: normalizeBottleNo(rawEvent.plate),
			customer_id: text(rawEvent.customer_id),
			customer_name: text(rawEvent.customer_name),
			delivery_customer_id: text(rawEvent.delivery_customer_id),
			operator_id: text(rawEvent.operator_id),
			operator_name: text(rawEvent.operator_name),
			device_id: text(rawEvent.device_id),
			filling_id: text(rawEvent.filling_id),
			label_token: text(rawEvent.label_token),
			reason: text(rawEvent.reason)
		}
	}
}

function createCycleDoc(event, { origin, state, previousCycleId = '', tareWeight = null }) {
	const id = deterministicCycleId(event.bottle_id, event.source_type, event.source_id)
	return {
		_id: id,
		schema_version: CYCLE_ENGINE_VERSION,
		bottle_id: event.bottle_id,
		bottle_no: event.bottle_no,
		tare_weight: tareWeight ?? event.tare_weight ?? null,
		origin,
		previous_cycle_id: previousCycleId,
		next_cycle_id: '',
		status: CYCLE_STATUS.OPEN,
		state,
		opened_at: event.at,
		opened_day: event.business_day,
		first_fill_day: '',
		closed_at: null,
		closed_day: '',
		report_day: event.business_day,
		close_reason: '',
		direct_resale_from: null,
		current_vehicle_id: '',
		current_plate: '',
		current_customer_id: '',
		current_customer_name: '',
		return_reweigh: null,
		return_reweigh_history: [],
		permit: null,
		fillings: [],
		loads: [],
		full_unloads: [],
		sale_out: null,
		sale_back: null,
		deferred_back_weigh: null,
		unload: null,
		close_return_reweigh: null,
		bypasses: [],
		transition_anomalies: [],
		admin_reset: null,
		anchor_snapshot: null,
		event_keys: [],
		metrics: null,
		revision: 1,
		created_at: event.at,
		updated_at: event.at
	}
}

function buildNextHead(previousHead, event, eventKey, { state, activeCycleId, lastClosedCycleId, vehicleId = '', plate = '', customerId = '', customerName = '', fillingId = '', bootstrapComplete = undefined, pendingMissedUnload = undefined }) {
	const prevRev = Number(previousHead?.revision || 0)
	const prevState = previousHead?.state || ''
	const stateChanged = state !== prevState
	const prevEnteredAt = toNumber(previousHead?.state_entered_at) || toNumber(previousHead?.last_event_at) || event.at
	const resolvedBootstrap = typeof bootstrapComplete === 'boolean'
		? bootstrapComplete
		: Boolean(previousHead?.bootstrap_complete)
	const resolvedPendingMissed = pendingMissedUnload !== undefined
		? pendingMissedUnload
		: (previousHead?.pending_missed_unload ? clone(previousHead.pending_missed_unload) : null)
	return {
		_id: bottleHeadId(event.bottle_id),
		schema_version: CYCLE_ENGINE_VERSION,
		bottle_id: event.bottle_id,
		bottle_no: event.bottle_no,
		state,
		active_cycle_id: activeCycleId,
		last_closed_cycle_id: lastClosedCycleId ?? text(previousHead?.last_closed_cycle_id),
		vehicle_id: vehicleId,
		plate,
		customer_id: customerId,
		customer_name: customerName,
		filling_id: fillingId,
		bootstrap_complete: resolvedBootstrap,
		pending_missed_unload: resolvedPendingMissed,
		state_entered_at: stateChanged ? event.at : prevEnteredAt,
		last_event_type: event.type,
		last_event_key: eventKey,
		last_event_at: event.at,
		revision: prevRev + 1,
		updated_at: event.at
	}
}

function appendUnique(list, item) {
	if (!Array.isArray(list)) return [item]
	if (!list.includes(item)) list.push(item)
	return list
}

function recordAnomaly(cycle, code, detail) {
	cycle.transition_anomalies = Array.isArray(cycle.transition_anomalies) ? cycle.transition_anomalies : []
	cycle.transition_anomalies.push({ code, ...detail })
}

function recordBypass(cycle, type, detail) {
	cycle.bypasses = Array.isArray(cycle.bypasses) ? cycle.bypasses : []
	cycle.bypasses.push({ type, ...detail })
}

function finalizeCycleForWrite(cycle, event, eventKey, isExisting) {
	if (eventKey) appendUnique(cycle.event_keys, eventKey)
	if (event.tare_weight != null && cycle.tare_weight == null) cycle.tare_weight = event.tare_weight
	if (!cycle.first_fill_day && cycle.fillings.length) {
		cycle.first_fill_day = normalizeDay(cycle.fillings[0].business_day, cycle.fillings[0].at)
	}
	cycle.report_day = cycle.closed_day || cycle.first_fill_day || cycle.opened_day || event.business_day || ''
	cycle.updated_at = Math.max(Number(cycle.updated_at || 0), event.at)
	if (isExisting) cycle.revision = Number(cycle.revision || 0) + 1
	cycle.metrics = computeCycleMetrics(cycle)
	return cycle
}

function transition(head, activeCycle, rawEvent, rawPolicy = DEFAULT_POLICY) {
	const validated = validateBaseEvent(rawEvent)
	if (!validated.ok) return validated
	const event = validated.event
	const policy = normalizePolicy(rawPolicy)
	const isEnforced = policy.mode === 'enforced'
	const eventKey = eventIdempotencyKey(event)

	if (head && head.bottle_id && head.bottle_id !== event.bottle_id) {
		return reject('钢瓶闭环头表与事件瓶档不一致', 409, 'BOTTLE_CYCLE_HEAD_MISMATCH')
	}
	if (head && head.bottle_no && normalizeBottleNo(head.bottle_no) !== event.bottle_no) {
		return reject(`钢瓶闭环头表瓶号(${head.bottle_no})与事件瓶号(${event.bottle_no})不一致`, 409, 'BOTTLE_CYCLE_BOTTLE_NO_MISMATCH')
	}
	if (head && head.active_cycle_id && activeCycle && activeCycle._id !== head.active_cycle_id) {
		return reject('钢瓶活跃轮次引用不一致，请刷新核对', 409, 'BOTTLE_CYCLE_POINTER_MISMATCH')
	}
	if (head && head.active_cycle_id && !activeCycle) {
		return reject('钢瓶活跃轮次记录缺失，请先核查', 409, 'BOTTLE_CYCLE_MISSING_ACTIVE')
	}

	// Idempotent replay check: same source event already applied.
	if (head?.last_event_key === eventKey || (Array.isArray(activeCycle?.event_keys) && activeCycle.event_keys.includes(eventKey))) {
		return { ok: true, idempotent: true, noop: true, mode: policy.mode, warnings: [] }
	}

	const currentState = head?.state || ''
	const currentCycle = activeCycle ? clone(activeCycle) : null
	const warnings = []

	// 1. Admin controlled reset / inventory correction (allowed from any state)
	if (event.type === EVENTS.ADMIN_RESET) {
		const targetState = text(event.target_state)
		if (targetState && !VALID_STATE_SET.has(targetState)) {
			return reject(`无效的盘点复位目标状态：${targetState}`, 400, 'BOTTLE_CYCLE_INVALID_TARGET_STATE')
		}
		if (!event.reason || !event.operator_id) {
			return reject('管理员盘点复位必须填写原因并记录操作人', 400, 'BOTTLE_CYCLE_ADMIN_RESET_REQUIRED')
		}
		if (targetState === STATES.AT_CUSTOMER && !event.customer_id) {
			return reject('复位为「在客户」时必须指定客户档案(customer_id)', 400, 'BOTTLE_CYCLE_ADMIN_RESET_MISSING_CUSTOMER')
		}
		if ((targetState === STATES.ON_TRUCK_FULL || targetState === STATES.ON_TRUCK_EMPTY) && (!event.vehicle_id || !event.plate)) {
			return reject('复位为「在车」状态时必须指定车辆档案与车牌', 400, 'BOTTLE_CYCLE_ADMIN_RESET_MISSING_VEHICLE')
		}
		if (targetState === STATES.AT_STATION_FULL && !event.filling_id && !(event.gross_weight > 0)) {
			return reject('复位为「在站重瓶」时必须提供灌装单编号或有效毛重依据', 400, 'BOTTLE_CYCLE_ADMIN_RESET_MISSING_FILLING')
		}
		let closeCycle = null
		if (currentCycle && currentCycle.status === CYCLE_STATUS.OPEN) {
			currentCycle.status = CYCLE_STATUS.ADMIN_CLOSED
			currentCycle.closed_at = event.at
			currentCycle.closed_day = event.business_day
			currentCycle.admin_reset = {
				source_id: event.source_id,
				reason: event.reason,
				operator_id: event.operator_id,
				operator_name: event.operator_name,
				from_state: currentState,
				to_state: targetState || 'closed_only',
				at: event.at
			}
			closeCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
		}
		if (!targetState) {
			const closedAnchor = createCycleDoc(event, {
				origin: 'admin_reset',
				state: '',
				previousCycleId: closeCycle ? closeCycle._id : text(head?.last_closed_cycle_id),
				tareWeight: event.tare_weight ?? currentCycle?.tare_weight ?? null
			})
			closedAnchor.status = CYCLE_STATUS.ADMIN_CLOSED
			closedAnchor.closed_at = event.at
			closedAnchor.closed_day = event.business_day
			closedAnchor.close_reason = 'admin_closed_only'
			closedAnchor.admin_reset = {
				source_id: event.source_id,
				reason: event.reason,
				operator_id: event.operator_id,
				operator_name: event.operator_name,
				from_state: currentState,
				to_state: 'closed_only',
				at: event.at
			}
			if (closeCycle) closeCycle.next_cycle_id = closedAnchor._id
			const openCycle = finalizeCycleForWrite(closedAnchor, event, eventKey, false)
			openCycle.anchor_snapshot = buildAnchorSnapshot(openCycle, { closedOnly: true })
			const nextHead = buildNextHead(head, event, eventKey, {
				state: '',
				activeCycleId: '',
				lastClosedCycleId: openCycle._id,
				bootstrapComplete: false
			})
			return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle, openCycle, patchCycle: null, nextHead }
		}
		const opened = createCycleDoc(event, {
			origin: 'admin_reset',
			state: targetState,
			previousCycleId: closeCycle ? closeCycle._id : text(head?.last_closed_cycle_id),
			tareWeight: event.tare_weight ?? currentCycle?.tare_weight ?? null
		})
		opened.admin_reset = {
			source_id: event.source_id,
			reason: event.reason,
			operator_id: event.operator_id,
			operator_name: event.operator_name,
			from_state: currentState,
			to_state: targetState,
			at: event.at
		}
		if (targetState === STATES.ON_TRUCK_FULL || targetState === STATES.ON_TRUCK_EMPTY) {
			opened.current_vehicle_id = event.vehicle_id
			opened.current_plate = event.plate
		}
		if (targetState === STATES.AT_CUSTOMER) {
			opened.current_customer_id = event.customer_id
			opened.current_customer_name = event.customer_name
		}
		if (targetState === STATES.AT_STATION_FULL) {
			opened.fillings.push({
				source_id: event.filling_id || event.source_id,
				gross_weight: event.gross_weight,
				pre_fill_gross: event.pre_fill_gross,
				fill_weight: event.fill_weight,
				channel: CHANNELS.ADMIN_RESET,
				operator_id: event.operator_id,
				operator_name: event.operator_name,
				business_day: event.business_day,
				at: event.at,
				is_supplement: false
			})
		}
		if (closeCycle) closeCycle.next_cycle_id = opened._id
		const openCycle = finalizeCycleForWrite(opened, event, eventKey, false)
		openCycle.anchor_snapshot = buildAnchorSnapshot(openCycle)
		const nextHead = buildNextHead(head, event, eventKey, {
			state: targetState,
			activeCycleId: openCycle._id,
			lastClosedCycleId: closeCycle ? closeCycle._id : text(head?.last_closed_cycle_id),
			vehicleId: opened.current_vehicle_id,
			plate: opened.current_plate,
			customerId: opened.current_customer_id,
			customerName: opened.current_customer_name,
			fillingId: targetState === STATES.AT_STATION_FULL ? (event.filling_id || '') : '',
			bootstrapComplete: true
		})
		return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle, openCycle, patchCycle: null, nextHead }
	}

	// 2. Return Reweigh (站内回瓶复秤：闭合上一轮算回站损耗 + 开启本轮灌前基准)
	if (event.type === EVENTS.RETURN_REWEIGH) {
		if (!(event.gross_weight > 0)) return reject('回瓶复秤毛重必须大于零', 400, 'BOTTLE_CYCLE_INVALID_WEIGHT')
		const weighProof = {
			source_id: event.source_id,
			gross_weight: event.gross_weight,
			tare_weight: event.tare_weight,
			net_weight: event.net_weight ?? diffKg(event.gross_weight, event.tare_weight),
			round_id: text(event.round_id),
			channel: event.channel || CHANNELS.PDA_BLE,
			device_id: event.device_id,
			operator_id: event.operator_id,
			operator_name: event.operator_name,
			at: event.at,
			business_day: event.business_day
		}

		// Case A: Re-weighing the same empty bottle before any filling happens in current cycle.
		if (currentState === STATES.AT_STATION_WEIGHED_EMPTY && currentCycle && currentCycle.fillings.length === 0) {
			if (currentCycle.return_reweigh) currentCycle.return_reweigh_history.push(currentCycle.return_reweigh)
			currentCycle.return_reweigh = weighProof
			const patchCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
			const nextHead = buildNextHead(head, event, eventKey, {
				state: STATES.AT_STATION_WEIGHED_EMPTY,
				activeCycleId: patchCycle._id
			})
			return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle: null, openCycle: null, patchCycle, nextHead }
		}

		// Case B: Normal closure of prior unloaded cycle (S7 -> S1), OR direct arrival at floor scale from ON_TRUCK_EMPTY (S6 -> S1 with missed_truck_unload_scan alert for dispatch)
		const isDeferredMissingWeigh = currentCycle?.sale_back?.deferred === true && !currentCycle?.deferred_back_weigh
		if (isDeferredMissingWeigh) {
			return reject(`${event.bottle_no} 尚有未完成的延期回站补称，请先完成回站称重再做充前回瓶复秤`, 422, 'BOTTLE_CYCLE_DEFERRED_WEIGH_PENDING')
		}
		if (currentCycle && [STATES.AT_STATION_UNLOADED, STATES.ON_TRUCK_EMPTY].includes(currentState)) {
			let nextPendingMissed = null
			if (currentState === STATES.ON_TRUCK_EMPTY) {
				const missedVehicleId = text(head?.vehicle_id || currentCycle.current_vehicle_id || currentCycle.sale_back?.vehicle_id)
				const missedPlate = normalizeBottleNo(head?.plate || currentCycle.current_plate || currentCycle.sale_back?.plate)
				currentCycle.unload = {
					source_id: event.source_id,
					vehicle_id: missedVehicleId,
					plate: missedPlate,
					operator_id: event.operator_id,
					operator_name: event.operator_name,
					channel: event.channel || CHANNELS.PDA_BLE,
					at: event.at,
					business_day: event.business_day,
					auto_from_deferred: false,
					auto_from_return_reweigh: true,
					missed_unload_scan: true
				}
				currentCycle.current_vehicle_id = ''
				currentCycle.current_plate = ''
				recordAnomaly(currentCycle, 'missed_truck_unload_scan', {
					vehicle_id: missedVehicleId,
					plate: missedPlate,
					at: event.at
				})
				warnings.push(`${event.bottle_no} 未扫空瓶卸车即到达回瓶复秤台，已直接接管闭环并记录车辆漏扫卸车异常(${missedPlate || missedVehicleId || '未知车辆'})`)
				nextPendingMissed = {
					cycle_id: currentCycle._id,
					vehicle_id: missedVehicleId,
					plate: missedPlate,
					physical_arrived_at: event.at,
					return_reweigh_source_id: event.source_id
				}
			}
			const opened = createCycleDoc(event, {
				origin: 'normal_loop',
				state: STATES.AT_STATION_WEIGHED_EMPTY,
				previousCycleId: currentCycle._id,
				tareWeight: event.tare_weight ?? currentCycle.tare_weight
			})
			opened.return_reweigh = weighProof
			const openCycle = finalizeCycleForWrite(opened, event, eventKey, false)

			currentCycle.close_return_reweigh = weighProof
			currentCycle.next_cycle_id = openCycle._id
			currentCycle.status = CYCLE_STATUS.CLOSED
			currentCycle.closed_at = event.at
			currentCycle.closed_day = event.business_day
			const closeCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)

			const nextHead = buildNextHead(head, event, eventKey, {
				state: STATES.AT_STATION_WEIGHED_EMPTY,
				activeCycleId: openCycle._id,
				lastClosedCycleId: closeCycle._id,
				bootstrapComplete: isDeferredMissingWeigh ? Boolean(head?.bootstrap_complete) : true,
				pendingMissedUnload: nextPendingMissed
			})
			return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle, openCycle, patchCycle: null, nextHead }
		}

		// Case C: Brand new bottle entering the loop for the first time
		if (!currentState) {
			const opened = createCycleDoc(event, {
				origin: 'initial_return_reweigh',
				state: STATES.AT_STATION_WEIGHED_EMPTY,
				previousCycleId: text(head?.last_closed_cycle_id),
				tareWeight: event.tare_weight
			})
			opened.return_reweigh = weighProof
			const openCycle = finalizeCycleForWrite(opened, event, eventKey, false)
			const nextHead = buildNextHead(head, event, eventKey, {
				state: STATES.AT_STATION_WEIGHED_EMPTY,
				activeCycleId: openCycle._id,
				bootstrapComplete: true
			})
			return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle: null, openCycle, patchCycle: null, nextHead }
		}

		// Case D: Unexpected state
		const msg = `${event.bottle_no} 当前状态为「${stateLabel(currentState)}」，不能直接做回瓶复秤`
		if (isEnforced) return reject(msg, 422, 'BOTTLE_CYCLE_INVALID_TRANSITION')
		warnings.push(msg)
		let closeCycle = null
		const opened = createCycleDoc(event, {
			origin: 'shadow_return_reweigh',
			state: STATES.AT_STATION_WEIGHED_EMPTY,
			previousCycleId: currentCycle ? currentCycle._id : text(head?.last_closed_cycle_id),
			tareWeight: event.tare_weight ?? currentCycle?.tare_weight
		})
		opened.return_reweigh = weighProof
		recordAnomaly(opened, 'return_reweigh_from_unexpected_state', { from_state: currentState, at: event.at })
		const openCycle = finalizeCycleForWrite(opened, event, eventKey, false)
		if (currentCycle) {
			currentCycle.status = CYCLE_STATUS.INTERRUPTED
			currentCycle.closed_at = event.at
			currentCycle.closed_day = event.business_day
			currentCycle.next_cycle_id = openCycle._id
			recordAnomaly(currentCycle, 'interrupted_by_return_reweigh', { from_state: currentState, at: event.at })
			closeCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
		}
		const nextHead = buildNextHead(head, event, eventKey, {
			state: STATES.AT_STATION_WEIGHED_EMPTY,
			activeCycleId: openCycle._id,
			lastClosedCycleId: closeCycle ? closeCycle._id : text(head?.last_closed_cycle_id)
		})
		return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle, openCycle, patchCycle: null, nextHead }
	}

	// 3. Fill Permit (预留：固定 RFID / PLC 充装许可)
	if (event.type === EVENTS.FILL_PERMIT) {
		const allowed = [STATES.AT_STATION_WEIGHED_EMPTY, STATES.AT_STATION_PERMITTED]
		if (!currentCycle || !allowed.includes(currentState)) {
			const msg = `${event.bottle_no} 当前状态为「${stateLabel(currentState)}」，未完成回瓶复秤不能发放充装许可`
			if (isEnforced) return reject(msg, 422, 'BOTTLE_CYCLE_PERMIT_BLOCKED')
			warnings.push(msg)
			if (!currentCycle) return { ok: true, idempotent: false, noop: true, mode: policy.mode, warnings }
			recordAnomaly(currentCycle, 'permit_from_unexpected_state', { from_state: currentState, at: event.at })
		}
		currentCycle.permit = {
			source_id: event.source_id,
			gateway_id: text(event.gateway_id),
			rfid_tag: text(event.rfid_tag),
			channel: event.channel || CHANNELS.RFID_PERMIT,
			at: event.at
		}
		currentCycle.state = STATES.AT_STATION_PERMITTED
		const patchCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
		const nextHead = buildNextHead(head, event, eventKey, {
			state: STATES.AT_STATION_PERMITTED,
			activeCycleId: patchCycle._id
		})
		return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle: null, openCycle: null, patchCycle, nextHead }
	}

	// 4. Fill Reweigh (罐装复秤：初灌 / 复秤更正 / 站内二次补灌)
	if (event.type === EVENTS.FILL_REWEIGH) {
		if (!(event.gross_weight > 0)) return reject('罐装复秤毛重必须大于零', 400, 'BOTTLE_CYCLE_INVALID_WEIGHT')
		const isCorrection = Boolean(event.is_correction)
		const isSupplement = Boolean(event.is_supplement)

		// 4a. Correction of an existing filling (strictly isolated: NEVER opens a new cycle)
		if (isCorrection) {
			const target = currentCycle ? currentCycle.fillings.find(row => row.source_id === event.source_id) : null
			if (!target) {
				if (!isEnforced && !currentCycle) {
					warnings.push(`${event.bottle_no} 无活跃轮次可更正原灌装，已跳过`)
					return { ok: true, idempotent: false, noop: true, mode: policy.mode, warnings }
				}
				return reject(`${event.bottle_no} 当前轮次未找到可更正的罐装记录`, 422, 'BOTTLE_CYCLE_FILL_NOT_FOUND')
			}
			if (currentState !== STATES.AT_STATION_FULL) {
				return reject(`${event.bottle_no} 已进入「${stateLabel(currentState)}」，不能直接更正原灌装复秤`, 422, 'BOTTLE_CYCLE_CORRECTION_AFTER_LOAD')
			}
			const preGross = target.pre_fill_gross ?? currentCycle.return_reweigh?.gross_weight ?? null
			const fillWeight = event.fill_weight ?? diffKg(event.gross_weight, preGross)
			if (!(fillWeight > 0)) return reject('更正后的灌装净增量必须大于零', 400, 'BOTTLE_CYCLE_INVALID_WEIGHT')
			if (target.original_gross_weight == null) target.original_gross_weight = target.gross_weight
			if (target.original_channel == null) target.original_channel = target.channel || CHANNELS.PDA_BLE
			target.gross_weight = event.gross_weight
			target.fill_weight = fillWeight
			target.channel = event.channel || target.channel || CHANNELS.PDA_BLE
			target.device_id = event.channel === CHANNELS.WEB_MANUAL ? '' : (event.device_id || target.device_id || '')
			if (event.channel === CHANNELS.WEB_MANUAL) target.manual_corrected = true
			target.corrected_at = event.at
			target.correction_reason = event.reason
			target.label_token = event.label_token || target.label_token
			const patchCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
			const nextHead = buildNextHead(head, event, eventKey, {
				state: STATES.AT_STATION_FULL,
				activeCycleId: patchCycle._id,
				fillingId: target.source_id
			})
			return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle: null, openCycle: null, patchCycle, nextHead }
		}

		// 4b. Normal fill or station supplement fill
		const allowedInitial = policy.require_filling_permit
			? [STATES.AT_STATION_PERMITTED]
			: [STATES.AT_STATION_WEIGHED_EMPTY, STATES.AT_STATION_PERMITTED]
		const stateOk = currentCycle && (allowedInitial.includes(currentState) || (isSupplement && currentState === STATES.AT_STATION_FULL))

		if (!stateOk) {
			const msg = policy.require_filling_permit && currentState === STATES.AT_STATION_WEIGHED_EMPTY
				? `${event.bottle_no} 尚未通过充装许可放行，不能保存罐装复秤`
				: `${event.bottle_no} 当前状态为「${stateLabel(currentState)}」，请先完成回瓶复秤再做罐装复秤`
			if (isEnforced) return reject(msg, 422, 'BOTTLE_CYCLE_INVALID_TRANSITION')
			warnings.push(msg)
			let closeCycle = null
			const opened = createCycleDoc(event, {
				origin: 'shadow_fill_without_return',
				state: STATES.AT_STATION_FULL,
				previousCycleId: currentCycle ? currentCycle._id : text(head?.last_closed_cycle_id),
				tareWeight: event.tare_weight ?? currentCycle?.tare_weight
			})
			const preGross = event.pre_fill_gross ?? null
			const fillWeight = event.fill_weight ?? diffKg(event.gross_weight, preGross)
			opened.fillings.push({
				source_id: event.source_id,
				gross_weight: event.gross_weight,
				pre_fill_gross: preGross,
				fill_weight: fillWeight,
				label_token: event.label_token,
				channel: event.channel || CHANNELS.PDA_BLE,
				device_id: event.device_id,
				operator_id: event.operator_id,
				operator_name: event.operator_name,
				business_day: event.business_day,
				at: event.at,
				is_supplement: false
			})
			recordAnomaly(opened, 'fill_reweigh_from_unexpected_state', { from_state: currentState || 'none', at: event.at })
			const openCycle = finalizeCycleForWrite(opened, event, eventKey, false)
			if (currentCycle) {
				currentCycle.status = CYCLE_STATUS.INTERRUPTED
				currentCycle.closed_at = event.at
				currentCycle.closed_day = event.business_day
				currentCycle.next_cycle_id = openCycle._id
				recordAnomaly(currentCycle, 'interrupted_by_fill_reweigh', { from_state: currentState, at: event.at })
				closeCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
			}
			const nextHead = buildNextHead(head, event, eventKey, {
				state: STATES.AT_STATION_FULL,
				activeCycleId: openCycle._id,
				lastClosedCycleId: closeCycle ? closeCycle._id : text(head?.last_closed_cycle_id),
				fillingId: event.source_id
			})
			return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle, openCycle, patchCycle: null, nextHead }
		}

		const prevFill = currentCycle.fillings.length ? currentCycle.fillings[currentCycle.fillings.length - 1] : null
		const preGross = isSupplement
			? (event.pre_fill_gross ?? prevFill?.gross_weight ?? null)
			: (event.pre_fill_gross ?? currentCycle.return_reweigh?.gross_weight ?? null)
		const fillWeight = event.fill_weight ?? diffKg(event.gross_weight, preGross)
		if (!(fillWeight > 0)) {
			return reject(`${event.bottle_no} 灌后毛重必须大于灌前毛重`, 400, 'BOTTLE_CYCLE_INVALID_WEIGHT')
		}
		currentCycle.fillings.push({
			source_id: event.source_id,
			gross_weight: event.gross_weight,
			pre_fill_gross: preGross,
			fill_weight: fillWeight,
			label_token: event.label_token,
			channel: event.channel || CHANNELS.PDA_BLE,
			device_id: event.device_id,
			operator_id: event.operator_id,
			operator_name: event.operator_name,
			business_day: event.business_day,
			at: event.at,
			is_supplement: isSupplement
		})
		currentCycle.state = STATES.AT_STATION_FULL
		const patchCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
		const nextHead = buildNextHead(head, event, eventKey, {
			state: STATES.AT_STATION_FULL,
			activeCycleId: patchCycle._id,
			fillingId: event.source_id
		})
		return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle: null, openCycle: null, patchCycle, nextHead }
	}

	// 5. Truck Load (装车扫码：S3 -> S4，支持重瓶退站卸车后的二次装车)
	if (event.type === EVENTS.TRUCK_LOAD) {
		if (!event.vehicle_id || !event.plate) return reject('装车事件缺少车辆档案或车牌', 400, 'BOTTLE_CYCLE_INVALID_VEHICLE')
		const loadEntry = {
			source_id: event.source_id,
			vehicle_id: event.vehicle_id,
			plate: event.plate,
			filling_id: event.filling_id || text(head?.filling_id),
			operator_id: event.operator_id,
			operator_name: event.operator_name,
			channel: event.channel || CHANNELS.PDA_CARGO,
			at: event.at,
			business_day: event.business_day
		}
		if (currentCycle && currentState === STATES.AT_STATION_FULL) {
			const expectedFillingId = text(head?.filling_id)
			if (event.filling_id && expectedFillingId && event.filling_id !== expectedFillingId) {
				const msg = `${event.bottle_no} 装车绑定的灌装单与当前最新灌装复秤记录不一致`
				if (isEnforced) return reject(msg, 422, 'BOTTLE_CYCLE_STALE_FILLING')
				warnings.push(msg)
				recordAnomaly(currentCycle, 'truck_load_stale_filling', { expected_filling_id: expectedFillingId, actual_filling_id: event.filling_id, at: event.at })
			}
			currentCycle.loads.push(loadEntry)
			currentCycle.current_vehicle_id = event.vehicle_id
			currentCycle.current_plate = event.plate
			currentCycle.state = STATES.ON_TRUCK_FULL
			const patchCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
			const nextHead = buildNextHead(head, event, eventKey, {
				state: STATES.ON_TRUCK_FULL,
				activeCycleId: patchCycle._id,
				vehicleId: event.vehicle_id,
				plate: event.plate,
				fillingId: loadEntry.filling_id || text(head?.filling_id)
			})
			return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle: null, openCycle: null, patchCycle, nextHead }
		}

		const msg = currentState === STATES.ON_TRUCK_FULL
			? `${event.bottle_no} 已在 ${head.plate || '其他车辆'} 车上，不能重复装车`
			: `${event.bottle_no} 当前状态为「${stateLabel(currentState)}」，没有站内已复秤重瓶可供装车`
		const tempBypassLoad = currentState !== STATES.ON_TRUCK_FULL && isTemporaryBypassBottle(policy, event.bottle_no)
		if (isEnforced && !tempBypassLoad) return reject(msg, 422, 'BOTTLE_CYCLE_INVALID_TRANSITION')
		warnings.push(msg)

		// Shadow bootstrap (or explicit temporary single-bottle bypass)
		let closeCycle = null
		const opened = createCycleDoc(event, {
			origin: tempBypassLoad ? 'temporary_bypass_truck_load' : 'shadow_truck_load',
			state: STATES.ON_TRUCK_FULL,
			previousCycleId: currentCycle ? currentCycle._id : text(head?.last_closed_cycle_id),
			tareWeight: event.tare_weight ?? currentCycle?.tare_weight
		})
		if (event.post_fill_gross != null || event.filling_id) {
			opened.fillings.push({
				source_id: event.filling_id || '',
				gross_weight: roundKg(event.post_fill_gross),
				pre_fill_gross: roundKg(event.pre_fill_gross),
				fill_weight: roundKg(event.fill_weight),
				business_day: normalizeDay(event.filling_day, event.at),
				at: toNumber(event.filling_at) || event.at,
				channel: 'legacy_bootstrap',
				is_supplement: false
			})
		}
		opened.loads.push(loadEntry)
		opened.current_vehicle_id = event.vehicle_id
		opened.current_plate = event.plate
		if (tempBypassLoad) {
			recordBypass(opened, 'temporary_bypass_truck_load', { from_state: currentState || 'none', at: event.at })
		} else {
			recordAnomaly(opened, 'truck_load_from_unexpected_state', { from_state: currentState || 'none', at: event.at })
		}
		const openCycle = finalizeCycleForWrite(opened, event, eventKey, false)
		if (currentCycle) {
			currentCycle.status = CYCLE_STATUS.INTERRUPTED
			currentCycle.closed_at = event.at
			currentCycle.closed_day = event.business_day
			currentCycle.next_cycle_id = openCycle._id
			recordAnomaly(currentCycle, 'interrupted_by_truck_load', { from_state: currentState, at: event.at })
			closeCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
		}
		const nextHead = buildNextHead(head, event, eventKey, {
			state: STATES.ON_TRUCK_FULL,
			activeCycleId: openCycle._id,
			lastClosedCycleId: closeCycle ? closeCycle._id : text(head?.last_closed_cycle_id),
			vehicleId: event.vehicle_id,
			plate: event.plate,
			fillingId: loadEntry.filling_id
		})
		return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle, openCycle, patchCycle: null, nextHead }
	}

	// 6. Truck Unload Full (重瓶退站卸车：S4 -> S3，保留原灌装轮次供次日再装车)
	if (event.type === EVENTS.TRUCK_UNLOAD_FULL) {
		if (!event.vehicle_id || !event.plate) return reject('重瓶退站卸车缺少车辆档案或车牌', 400, 'BOTTLE_CYCLE_INVALID_VEHICLE')
		const vehicleMatched = !head?.vehicle_id || head.vehicle_id === event.vehicle_id
		if (currentCycle && currentState === STATES.ON_TRUCK_FULL && vehicleMatched) {
			currentCycle.full_unloads.push({
				source_id: event.source_id,
				vehicle_id: event.vehicle_id,
				plate: event.plate,
				operator_id: event.operator_id,
				operator_name: event.operator_name,
				reason: event.reason || '未售重瓶退站卸车',
				at: event.at,
				business_day: event.business_day
			})
			currentCycle.current_vehicle_id = ''
			currentCycle.current_plate = ''
			currentCycle.state = STATES.AT_STATION_FULL
			const patchCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
			const nextHead = buildNextHead(head, event, eventKey, {
				state: STATES.AT_STATION_FULL,
				activeCycleId: patchCycle._id,
				fillingId: text(head?.filling_id)
			})
			return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle: null, openCycle: null, patchCycle, nextHead }
		}

		const msg = !vehicleMatched
			? `${event.bottle_no} 当前在 ${head.plate} 车上，不能由 ${event.plate} 执行重瓶退站卸车`
			: `${event.bottle_no} 当前状态为「${stateLabel(currentState)}」，不是本车在车重瓶`
		if (isEnforced) return reject(msg, 422, 'BOTTLE_CYCLE_INVALID_TRANSITION')
		warnings.push(msg)
		if (!currentCycle) return { ok: true, idempotent: false, noop: true, mode: policy.mode, warnings }
		recordAnomaly(currentCycle, 'truck_unload_full_from_unexpected_state', { from_state: currentState, vehicle_id: event.vehicle_id, at: event.at })
		currentCycle.full_unloads.push({
			source_id: event.source_id,
			vehicle_id: event.vehicle_id,
			plate: event.plate,
			operator_id: event.operator_id,
			operator_name: event.operator_name,
			reason: event.reason || '未售重瓶退站卸车',
			at: event.at,
			business_day: event.business_day
		})
		currentCycle.current_vehicle_id = ''
		currentCycle.current_plate = ''
		currentCycle.state = STATES.AT_STATION_FULL
		const patchCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
		const nextHead = buildNextHead(head, event, eventKey, {
			state: STATES.AT_STATION_FULL,
			activeCycleId: patchCycle._id,
			fillingId: text(head?.filling_id)
		})
		return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle: null, openCycle: null, patchCycle, nextHead }
	}

	// 7. Sale Out (销售出瓶：S4 -> S5，同时支持电脑手工补录兜底不卡死)
	if (event.type === EVENTS.SALE_OUT) {
		if (!(event.gross_weight > 0)) return reject('销售出瓶毛重必须大于零', 400, 'BOTTLE_CYCLE_INVALID_WEIGHT')
		if (!event.customer_id) return reject('销售出瓶缺少送达客户', 400, 'BOTTLE_CYCLE_INVALID_CUSTOMER')
		const channel = event.channel || CHANNELS.PDA_BLE
		const isWebManual = channel === CHANNELS.WEB_MANUAL
		const outEntry = {
			source_id: event.source_id,
			sale_date: event.business_day,
			customer_id: event.customer_id,
			customer_name: event.customer_name,
			delivery_customer_id: event.delivery_customer_id || event.customer_id,
			vehicle_id: event.vehicle_id,
			plate: event.plate,
			gross_weight: event.gross_weight,
			tare_weight: event.tare_weight,
			net_weight: event.net_weight ?? diffKg(event.gross_weight, event.tare_weight),
			channel,
			filling_id: event.filling_id || text(head?.filling_id),
			label_token: event.label_token,
			device_id: event.device_id,
			operator_id: event.operator_id,
			operator_name: event.operator_name,
			at: event.at
		}

		// 7a. Correction of an existing sale_out weight (strictly isolated: NEVER falls through to normal transition or web bypass)
		if (event.is_correction) {
			if (!currentCycle || currentCycle.sale_out?.source_id !== event.source_id) {
				return reject(`${event.bottle_no} 当前活跃轮次未匹配到原出瓶单，请改用历史轮次原地修正`, 422, 'BOTTLE_CYCLE_CORRECTION_TARGET_NOT_FOUND')
			}
			if (currentCycle.sale_out.original_gross_weight == null) {
				currentCycle.sale_out.original_gross_weight = currentCycle.sale_out.gross_weight
			}
			if (currentCycle.sale_out.original_channel == null) {
				currentCycle.sale_out.original_channel = currentCycle.sale_out.channel || CHANNELS.PDA_BLE
			}
			currentCycle.sale_out.gross_weight = outEntry.gross_weight
			currentCycle.sale_out.net_weight = outEntry.net_weight
			currentCycle.sale_out.channel = outEntry.channel
			currentCycle.sale_out.device_id = outEntry.channel === CHANNELS.WEB_MANUAL ? '' : (outEntry.device_id || currentCycle.sale_out.device_id || '')
			if (outEntry.channel === CHANNELS.WEB_MANUAL) currentCycle.sale_out.manual_corrected = true
			currentCycle.sale_out.corrected_at = event.at
			const patchCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
			const nextHead = buildNextHead(head, event, eventKey, {
				state: currentState,
				activeCycleId: patchCycle._id,
				vehicleId: head?.vehicle_id || '',
				plate: head?.plate || '',
				customerId: head?.customer_id || '',
				customerName: head?.customer_name || '',
				fillingId: head?.filling_id || ''
			})
			return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle: null, openCycle: null, patchCycle, nextHead }
		}

		// Normal path: bottle is loaded on this truck (enforce explicit vehicle & plate match in ALL modes, including shadow/web_manual: P0-02/R7-02)
		const vehicleMatches = !vehiclesConflict(head, event)
		if (currentCycle && currentState === STATES.ON_TRUCK_FULL) {
			if (!vehicleMatches) {
				const msg = `${event.bottle_no} 当前装在 ${head.plate || head.vehicle_id} 车上，与本单车辆 ${event.plate || event.vehicle_id} 不一致`
				if (isEnforced || !policy?.is_historical_replay) {
					return reject(msg, 422, 'BOTTLE_CYCLE_VEHICLE_MISMATCH')
				}
				warnings.push(msg)
			}
			if (isWebManual) {
				recordBypass(currentCycle, 'web_manual_sale_out', {
					from_state: currentState,
					expected_vehicle_id: head.vehicle_id || '',
					actual_vehicle_id: event.vehicle_id || '',
					at: event.at
				})
			}
			currentCycle.sale_out = outEntry
			currentCycle.current_vehicle_id = ''
			currentCycle.current_plate = ''
			currentCycle.current_customer_id = outEntry.delivery_customer_id
			currentCycle.current_customer_name = event.customer_name
			currentCycle.state = STATES.AT_CUSTOMER
			const patchCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
			const nextHead = buildNextHead(head, event, eventKey, {
				state: STATES.AT_CUSTOMER,
				activeCycleId: patchCycle._id,
				customerId: outEntry.delivery_customer_id,
				customerName: event.customer_name,
				fillingId: outEntry.filling_id
			})
			return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle: null, openCycle: null, patchCycle, nextHead }
		}

		// 7b. Direct on-truck resale (同车回收余气瓶直接转售给下一客户：S6 -> 闭合上轮 + 开启转售新轮 S5)
		// Strictly require SAME vehicle/plate on both head and sale_out even for web_manual AND even in shadow mode when explicit vehicles conflict (R4-01)!
		const sameTruckForResale = sameVehicleStrict(head, event)
		if (currentCycle && currentState === STATES.ON_TRUCK_EMPTY) {
			if (!sameTruckForResale) {
				const msg = `${event.bottle_no} 当前回收在「${head?.plate || head?.vehicle_id || '未知车辆'}」车上，不能由「${event.plate || event.vehicle_id || '未指定车辆'}」跨车直接转售`
				if (isEnforced || (!policy?.is_historical_replay && vehiclesConflict(head, event))) {
					return reject(msg, 422, 'BOTTLE_CYCLE_RESALE_VEHICLE_MISMATCH')
				}
				warnings.push(msg)
			} else {
				// R5-03: Unweighed deferred return can NEVER be directly resold in either shadow or enforced mode!
				if (currentCycle.sale_back?.deferred === true && !currentCycle.deferred_back_weigh) {
					return reject(`${event.bottle_no} 延期回瓶尚未完成称重，不能直接在车上转售`, 422, 'BOTTLE_CYCLE_DEFERRED_RESALE_BLOCKED')
				}
				const opened = createCycleDoc(event, {
					origin: 'direct_resale_on_truck',
					state: STATES.AT_CUSTOMER,
					previousCycleId: currentCycle._id,
					tareWeight: event.tare_weight ?? currentCycle.tare_weight
				})
				opened.direct_resale_from = {
					previous_cycle_id: currentCycle._id,
					previous_sale_back_id: currentCycle.sale_back?.source_id || '',
					previous_back_gross: currentCycle.sale_back?.deferred
						? (currentCycle.deferred_back_weigh?.gross_weight ?? null)
						: (currentCycle.sale_back?.gross_weight ?? null),
					manual_corrected: Boolean(currentCycle.sale_back?.manual_corrected || currentCycle.sale_back?.channel === CHANNELS.WEB_MANUAL),
					vehicle_id: head.vehicle_id,
					plate: head.plate || event.plate,
					at: event.at
				}
				opened.sale_out = outEntry
				opened.current_customer_id = outEntry.delivery_customer_id
				opened.current_customer_name = event.customer_name
				if (isWebManual) {
					recordBypass(opened, 'web_manual_direct_resale_out', { from_state: currentState, at: event.at })
				}
				const openCycle = finalizeCycleForWrite(opened, event, eventKey, false)

				currentCycle.status = CYCLE_STATUS.CLOSED
				currentCycle.close_reason = 'direct_resale_on_truck'
				currentCycle.closed_at = event.at
				currentCycle.closed_day = event.business_day
				currentCycle.current_vehicle_id = ''
				currentCycle.current_plate = ''
				currentCycle.next_cycle_id = openCycle._id
				const closeCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)

				const nextHead = buildNextHead(head, event, eventKey, {
					state: STATES.AT_CUSTOMER,
					activeCycleId: openCycle._id,
					lastClosedCycleId: closeCycle._id,
					customerId: outEntry.delivery_customer_id,
					customerName: event.customer_name,
					fillingId: ''
				})
				return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle, openCycle, patchCycle: null, nextHead }
			}
		}

		// Office computer fallback (电脑手工补录): never brick delivery if truck load was skipped or bottle had no cycle yet
		if (isWebManual && (currentState === STATES.AT_STATION_FULL || !currentState || event.allow_manual_bypass === true)) {
			if (currentCycle && currentState === STATES.AT_STATION_FULL) {
				recordBypass(currentCycle, 'web_manual_sale_out_skipped_load', {
					from_state: currentState,
					actual_vehicle_id: event.vehicle_id || '',
					at: event.at
				})
				currentCycle.sale_out = outEntry
				currentCycle.current_customer_id = outEntry.delivery_customer_id
				currentCycle.current_customer_name = event.customer_name
				currentCycle.state = STATES.AT_CUSTOMER
				const patchCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
				const nextHead = buildNextHead(head, event, eventKey, {
					state: STATES.AT_CUSTOMER,
					activeCycleId: patchCycle._id,
					customerId: outEntry.delivery_customer_id,
					customerName: event.customer_name,
					fillingId: outEntry.filling_id
				})
				return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle: null, openCycle: null, patchCycle, nextHead }
			}
			let closeCycle = null
			const opened = createCycleDoc(event, {
				origin: 'web_manual_bootstrap',
				state: STATES.AT_CUSTOMER,
				previousCycleId: currentCycle ? currentCycle._id : text(head?.last_closed_cycle_id),
				tareWeight: event.tare_weight ?? currentCycle?.tare_weight
			})
			opened.sale_out = outEntry
			opened.current_customer_id = outEntry.delivery_customer_id
			opened.current_customer_name = event.customer_name
			recordBypass(opened, 'web_manual_sale_out', { from_state: currentState || 'none', at: event.at })
			const openCycle = finalizeCycleForWrite(opened, event, eventKey, false)
			if (currentCycle) {
				currentCycle.status = CYCLE_STATUS.INTERRUPTED
				currentCycle.closed_at = event.at
				currentCycle.closed_day = event.business_day
				currentCycle.next_cycle_id = openCycle._id
				recordAnomaly(currentCycle, 'interrupted_by_web_manual_sale_out', { from_state: currentState, at: event.at })
				closeCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
			}
			const nextHead = buildNextHead(head, event, eventKey, {
				state: STATES.AT_CUSTOMER,
				activeCycleId: openCycle._id,
				lastClosedCycleId: closeCycle ? closeCycle._id : text(head?.last_closed_cycle_id),
				customerId: outEntry.delivery_customer_id,
				customerName: event.customer_name,
				fillingId: outEntry.filling_id
			})
			return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle, openCycle, patchCycle: null, nextHead }
		}

		const msg = currentState === STATES.ON_TRUCK_FULL && !vehicleMatches
			? `${event.bottle_no} 当前装在 ${head.plate} 车上，与本单车辆 ${event.plate || event.vehicle_id} 不一致`
			: `${event.bottle_no} 当前状态为「${stateLabel(currentState)}」，不能直接办理销售出瓶`
		const tempBypassSaleOut = currentState !== STATES.AT_CUSTOMER
			&& !(currentState === STATES.ON_TRUCK_FULL && !vehicleMatches)
			&& isTemporaryBypassBottle(policy, event.bottle_no)
		if (isEnforced && !tempBypassSaleOut) return reject(msg, 422, 'BOTTLE_CYCLE_INVALID_TRANSITION')
		warnings.push(msg)

		// Shadow mode or explicit temporary single-bottle bypass fallback
		if (currentCycle && currentState === STATES.AT_STATION_FULL) {
			if (tempBypassSaleOut) {
				recordBypass(currentCycle, 'temporary_bypass_sale_out', { from_state: currentState, vehicle_id: event.vehicle_id, at: event.at })
			} else {
				recordAnomaly(currentCycle, 'sale_out_skipped_truck_load', { from_state: currentState, vehicle_id: event.vehicle_id, at: event.at })
			}
			currentCycle.sale_out = outEntry
			currentCycle.current_customer_id = outEntry.delivery_customer_id
			currentCycle.current_customer_name = event.customer_name
			currentCycle.state = STATES.AT_CUSTOMER
			const patchCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
			const nextHead = buildNextHead(head, event, eventKey, {
				state: STATES.AT_CUSTOMER,
				activeCycleId: patchCycle._id,
				customerId: outEntry.delivery_customer_id,
				customerName: event.customer_name,
				fillingId: outEntry.filling_id
			})
			return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle: null, openCycle: null, patchCycle, nextHead }
		}
		let closeCycle = null
		const opened = createCycleDoc(event, {
			origin: tempBypassSaleOut ? 'temporary_bypass_sale_out' : 'shadow_sale_out',
			state: STATES.AT_CUSTOMER,
			previousCycleId: currentCycle ? currentCycle._id : text(head?.last_closed_cycle_id),
			tareWeight: event.tare_weight ?? currentCycle?.tare_weight
		})
		opened.sale_out = outEntry
		opened.current_customer_id = outEntry.delivery_customer_id
		opened.current_customer_name = event.customer_name
		if (tempBypassSaleOut) {
			recordBypass(opened, 'temporary_bypass_sale_out', { from_state: currentState || 'none', at: event.at })
		} else {
			recordAnomaly(opened, 'sale_out_from_unexpected_state', { from_state: currentState || 'none', at: event.at })
		}
		const openCycle = finalizeCycleForWrite(opened, event, eventKey, false)
		if (currentCycle) {
			currentCycle.status = CYCLE_STATUS.INTERRUPTED
			currentCycle.closed_at = event.at
			currentCycle.closed_day = event.business_day
			currentCycle.next_cycle_id = openCycle._id
			recordAnomaly(currentCycle, 'interrupted_by_sale_out', { from_state: currentState, at: event.at })
			closeCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
		}
		const nextHead = buildNextHead(head, event, eventKey, {
			state: STATES.AT_CUSTOMER,
			activeCycleId: openCycle._id,
			lastClosedCycleId: closeCycle ? closeCycle._id : text(head?.last_closed_cycle_id),
			customerId: outEntry.delivery_customer_id,
			customerName: event.customer_name,
			fillingId: outEntry.filling_id
		})
		return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle, openCycle, patchCycle: null, nextHead }
	}

	// 8. Sale Back (销售回瓶：S5 -> S6，支持普通吊秤、延期回站扫码、结算户代收、老瓶首次入环、电脑补录)
	if (event.type === EVENTS.SALE_BACK) {
		const deferred = Boolean(event.deferred)
		if (!deferred && !(event.gross_weight > 0)) {
			return reject('非延期回瓶必须提供大于零的回瓶毛重', 400, 'BOTTLE_CYCLE_INVALID_WEIGHT')
		}
		if (!event.customer_id) return reject('销售回瓶缺少客户档案', 400, 'BOTTLE_CYCLE_INVALID_CUSTOMER')
		const channel = event.channel || (deferred ? CHANNELS.PDA_DEFERRED_SCAN : CHANNELS.PDA_BLE)
		const isWebManual = channel === CHANNELS.WEB_MANUAL
		const noTruckDirectStation = isWebManual && Boolean(event.no_truck)
		const nextState = noTruckDirectStation ? STATES.AT_STATION_UNLOADED : STATES.ON_TRUCK_EMPTY
		const deliveryCustomerId = event.delivery_customer_id || event.customer_id
		const backEntry = {
			source_id: event.source_id,
			sale_date: event.business_day,
			customer_id: event.customer_id,
			customer_name: event.customer_name,
			delivery_customer_id: deliveryCustomerId,
			is_billing_proxy_return: Boolean(event.is_billing_proxy_return),
			vehicle_id: event.vehicle_id,
			plate: event.plate,
			gross_weight: deferred ? null : event.gross_weight,
			tare_weight: event.tare_weight,
			net_weight: deferred ? null : (event.net_weight ?? diffKg(event.gross_weight, event.tare_weight)),
			deferred,
			channel,
			device_id: event.device_id,
			operator_id: event.operator_id,
			operator_name: event.operator_name,
			at: event.at
		}

		// 8a. Correction of an existing non-deferred sale_back weight (strictly isolated: NEVER falls through)
		if (event.is_correction) {
			if (deferred || !currentCycle || currentCycle.sale_back?.source_id !== event.source_id || currentCycle.sale_back.deferred) {
				return reject(`${event.bottle_no} 当前活跃轮次未匹配到可更正的原回瓶单，请改用历史轮次原地修正`, 422, 'BOTTLE_CYCLE_CORRECTION_TARGET_NOT_FOUND')
			}
			if (currentCycle.sale_back.original_gross_weight == null) {
				currentCycle.sale_back.original_gross_weight = currentCycle.sale_back.gross_weight
			}
			if (currentCycle.sale_back.original_channel == null) {
				currentCycle.sale_back.original_channel = currentCycle.sale_back.channel || CHANNELS.PDA_BLE
			}
			currentCycle.sale_back.gross_weight = backEntry.gross_weight
			currentCycle.sale_back.net_weight = backEntry.net_weight
			currentCycle.sale_back.channel = backEntry.channel
			currentCycle.sale_back.device_id = backEntry.channel === CHANNELS.WEB_MANUAL ? '' : (backEntry.device_id || currentCycle.sale_back.device_id || '')
			if (backEntry.channel === CHANNELS.WEB_MANUAL) currentCycle.sale_back.manual_corrected = true
			currentCycle.sale_back.corrected_at = event.at
			const patchCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
			const nextHead = buildNextHead(head, event, eventKey, {
				state: currentState,
				activeCycleId: patchCycle._id,
				vehicleId: head?.vehicle_id || '',
				plate: head?.plate || '',
				customerId: head?.customer_id || '',
				customerName: head?.customer_name || '',
				fillingId: head?.filling_id || ''
			})
			return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle: null, openCycle: null, patchCycle, nextHead }
		}

		// Case A: Normal return from customer (including billing-group proxy return)
		if (currentCycle && currentState === STATES.AT_CUSTOMER) {
			const ownerMatches = !head.customer_id || head.customer_id === deliveryCustomerId || Boolean(event.is_billing_proxy_return)
			if (!ownerMatches) {
				const msg = `${event.bottle_no} 当前登记在「${head.customer_name || head.customer_id}」名下，与本次回瓶客户不符`
				if (isEnforced && !(isWebManual && event.allow_manual_bypass === true)) {
					return reject(msg, 422, 'BOTTLE_CYCLE_CUSTOMER_MISMATCH')
				}
				warnings.push(msg)
				recordAnomaly(currentCycle, 'sale_back_customer_mismatch', { expected_customer_id: head.customer_id, actual_customer_id: deliveryCustomerId, at: event.at })
			}
			if (isWebManual) {
				recordBypass(currentCycle, noTruckDirectStation ? 'web_manual_direct_station_back' : 'web_manual_sale_back', {
					from_state: currentState,
					at: event.at
				})
			}
			currentCycle.sale_back = backEntry
			currentCycle.current_customer_id = ''
			currentCycle.current_customer_name = ''
			currentCycle.current_vehicle_id = noTruckDirectStation ? '' : event.vehicle_id
			currentCycle.current_plate = noTruckDirectStation ? '' : event.plate
			if (noTruckDirectStation) {
				currentCycle.unload = {
					source_id: event.source_id,
					vehicle_id: '',
					plate: '',
					operator_id: event.operator_id,
					operator_name: event.operator_name,
					at: event.at,
					business_day: event.business_day,
					auto_from_deferred: false,
					direct_station_return: true
				}
			}
			currentCycle.state = nextState
			const patchCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
			const nextHead = buildNextHead(head, event, eventKey, {
				state: nextState,
				activeCycleId: patchCycle._id,
				vehicleId: currentCycle.current_vehicle_id,
				plate: currentCycle.current_plate
			})
			return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle: null, openCycle: null, patchCycle, nextHead }
		}

		// Case B: Legacy customer bottle returning for the very first time (no cycle head yet)
		if (!currentState) {
			const opened = createCycleDoc(event, {
				origin: 'legacy_customer_return',
				state: nextState,
				previousCycleId: text(head?.last_closed_cycle_id),
				tareWeight: event.tare_weight
			})
			opened.sale_back = backEntry
			opened.current_vehicle_id = noTruckDirectStation ? '' : event.vehicle_id
			opened.current_plate = noTruckDirectStation ? '' : event.plate
			if (noTruckDirectStation) {
				opened.unload = {
					source_id: event.source_id,
					vehicle_id: '',
					plate: '',
					operator_id: event.operator_id,
					operator_name: event.operator_name,
					at: event.at,
					business_day: event.business_day,
					auto_from_deferred: false,
					direct_station_return: true
				}
			}
			const openCycle = finalizeCycleForWrite(opened, event, eventKey, false)
			const nextHead = buildNextHead(head, event, eventKey, {
				state: nextState,
				activeCycleId: openCycle._id,
				vehicleId: opened.current_vehicle_id,
				plate: opened.current_plate
			})
			return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle: null, openCycle, patchCycle: null, nextHead }
		}

		const msg = `${event.bottle_no} 当前状态为「${stateLabel(currentState)}」，不能直接办理销售回瓶`
		if (isEnforced && !(isWebManual && event.allow_manual_bypass === true)) {
			return reject(msg, 422, 'BOTTLE_CYCLE_INVALID_TRANSITION')
		}
		warnings.push(msg)
		let closeCycle = null
		const opened = createCycleDoc(event, {
			origin: isWebManual ? 'web_manual_bootstrap' : 'shadow_sale_back',
			state: nextState,
			previousCycleId: currentCycle ? currentCycle._id : text(head?.last_closed_cycle_id),
			tareWeight: event.tare_weight ?? currentCycle?.tare_weight
		})
		opened.sale_back = backEntry
		opened.current_vehicle_id = noTruckDirectStation ? '' : event.vehicle_id
		opened.current_plate = noTruckDirectStation ? '' : event.plate
		if (isWebManual) recordBypass(opened, 'web_manual_sale_back', { from_state: currentState, at: event.at })
		else recordAnomaly(opened, 'sale_back_from_unexpected_state', { from_state: currentState, at: event.at })
		const openCycle = finalizeCycleForWrite(opened, event, eventKey, false)
		if (currentCycle) {
			currentCycle.status = CYCLE_STATUS.INTERRUPTED
			currentCycle.closed_at = event.at
			currentCycle.closed_day = event.business_day
			currentCycle.next_cycle_id = openCycle._id
			recordAnomaly(currentCycle, 'interrupted_by_sale_back', { from_state: currentState, at: event.at })
			closeCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
		}
		const nextHead = buildNextHead(head, event, eventKey, {
			state: nextState,
			activeCycleId: openCycle._id,
			lastClosedCycleId: closeCycle ? closeCycle._id : text(head?.last_closed_cycle_id),
			vehicleId: opened.current_vehicle_id,
			plate: opened.current_plate
		})
		return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle, openCycle, patchCycle: null, nextHead }
	}

	// 9. Deferred Back Weigh (司机回站补称并自动卸车：S6 -> S7，不替代充前回瓶复秤！)
	if (event.type === EVENTS.DEFERRED_BACK_WEIGH) {
		if (!(event.gross_weight > 0)) return reject('延期回站补称毛重必须大于零', 400, 'BOTTLE_CYCLE_INVALID_WEIGHT')
		const allowedStates = [STATES.ON_TRUCK_EMPTY, STATES.AT_STATION_UNLOADED]
		const saleMatches = !currentCycle?.sale_back?.source_id || !event.sale_id || currentCycle.sale_back.source_id === text(event.sale_id)
		const deferredOk = currentCycle && allowedStates.includes(currentState) && currentCycle.sale_back?.deferred === true && saleMatches && !currentCycle.deferred_back_weigh
		if (!deferredOk) {
			const msg = currentCycle?.deferred_back_weigh
				? `${event.bottle_no} 本轮延期回站称重已完成，请勿重复补称`
				: `${event.bottle_no} 当前状态为「${stateLabel(currentState)}」，无匹配的待补称延期回瓶记录`
			if (isEnforced) return reject(msg, 422, 'BOTTLE_CYCLE_INVALID_TRANSITION')
			warnings.push(msg)
			if (!currentCycle) {
				// Legacy deferred return that occurred before cycle tracking launched: bootstrap at S7 so next return_reweigh still computes station double-weigh loss.
				const opened = createCycleDoc(event, {
					origin: 'legacy_deferred_back_weigh',
					state: STATES.AT_STATION_UNLOADED,
					previousCycleId: text(head?.last_closed_cycle_id),
					tareWeight: event.tare_weight
				})
				opened.sale_back = {
					source_id: text(event.sale_id),
					sale_date: event.business_day,
					vehicle_id: event.vehicle_id,
					plate: event.plate,
					gross_weight: null,
					tare_weight: event.tare_weight,
					net_weight: null,
					deferred: true,
					channel: CHANNELS.PDA_DEFERRED_SCAN,
					at: event.at
				}
				opened.deferred_back_weigh = {
					source_id: event.source_id,
					sale_id: text(event.sale_id),
					operation_id: text(event.operation_id),
					gross_weight: event.gross_weight,
					tare_weight: event.tare_weight,
					net_weight: event.net_weight ?? diffKg(event.gross_weight, event.tare_weight),
					vehicle_id: event.vehicle_id,
					plate: event.plate,
					channel: event.channel || CHANNELS.PDA_BLE,
					device_id: event.device_id,
					operator_id: event.operator_id,
					operator_name: event.operator_name,
					sampled_at: toNumber(event.sampled_at) || event.at,
					at: event.at,
					business_day: event.business_day
				}
				opened.unload = {
					source_id: event.source_id,
					vehicle_id: event.vehicle_id,
					plate: event.plate,
					operator_id: event.operator_id,
					operator_name: event.operator_name,
					at: event.at,
					business_day: event.business_day,
					auto_from_deferred: true
				}
				recordAnomaly(opened, 'deferred_back_weigh_without_prior_cycle', { at: event.at })
				const openCycle = finalizeCycleForWrite(opened, event, eventKey, false)
				const nextHead = buildNextHead(head, event, eventKey, {
					state: STATES.AT_STATION_UNLOADED,
					activeCycleId: openCycle._id
				})
				return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle: null, openCycle, patchCycle: null, nextHead }
			}
			recordAnomaly(currentCycle, 'deferred_back_weigh_mismatch', { from_state: currentState, at: event.at })
		}
		currentCycle.deferred_back_weigh = {
			source_id: event.source_id,
			sale_id: text(event.sale_id || currentCycle.sale_back?.source_id),
			operation_id: text(event.operation_id),
			gross_weight: event.gross_weight,
			tare_weight: event.tare_weight ?? currentCycle.tare_weight,
			net_weight: event.net_weight ?? diffKg(event.gross_weight, event.tare_weight ?? currentCycle.tare_weight),
			vehicle_id: event.vehicle_id || currentCycle.current_vehicle_id,
			plate: event.plate || currentCycle.current_plate,
			channel: event.channel || CHANNELS.PDA_BLE,
			device_id: event.device_id,
			operator_id: event.operator_id,
			operator_name: event.operator_name,
			sampled_at: toNumber(event.sampled_at) || event.at,
			at: event.at,
			business_day: event.business_day
		}
		if (!currentCycle.unload) {
			currentCycle.unload = {
				source_id: event.source_id,
				vehicle_id: event.vehicle_id || currentCycle.current_vehicle_id,
				plate: event.plate || currentCycle.current_plate,
				operator_id: event.operator_id,
				operator_name: event.operator_name,
				at: event.at,
				business_day: event.business_day,
				auto_from_deferred: event.auto_unloaded !== false
			}
		}
		currentCycle.current_vehicle_id = ''
		currentCycle.current_plate = ''
		currentCycle.state = STATES.AT_STATION_UNLOADED
		const patchCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
		const nextHead = buildNextHead(head, event, eventKey, {
			state: STATES.AT_STATION_UNLOADED,
			activeCycleId: patchCycle._id
		})
		return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle: null, openCycle: null, patchCycle, nextHead }
	}

	// 10. Truck Unload Empty (常规空瓶卸车扫码：S6 -> S7)
	if (event.type === EVENTS.TRUCK_UNLOAD_EMPTY) {
		if (!event.vehicle_id || !event.plate) return reject('空瓶卸车事件缺少车辆档案或车牌', 400, 'BOTTLE_CYCLE_INVALID_VEHICLE')
		const vehicleMatched = !head?.vehicle_id || head.vehicle_id === event.vehicle_id
		if (currentCycle && currentState === STATES.ON_TRUCK_EMPTY && vehicleMatched) {
			currentCycle.unload = {
				source_id: event.source_id,
				vehicle_id: event.vehicle_id,
				plate: event.plate,
				operator_id: event.operator_id,
				operator_name: event.operator_name,
				channel: event.channel || CHANNELS.PDA_CARGO,
				at: event.at,
				business_day: event.business_day,
				auto_from_deferred: false
			}
			currentCycle.current_vehicle_id = ''
			currentCycle.current_plate = ''
			currentCycle.state = STATES.AT_STATION_UNLOADED
			const patchCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
			const nextHead = buildNextHead(head, event, eventKey, {
				state: STATES.AT_STATION_UNLOADED,
				activeCycleId: patchCycle._id
			})
			return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle: null, openCycle: null, patchCycle, nextHead }
		}

		// Retroactive missed-unload backfill (12-18 pattern: driver forgot unload, station already weighed/filled, office OR mobile backfills unload later).
		// Unified across WEB_MANUAL and PDA_CARGO (R5-02): require verified pending_missed_unload evidence matching this vehicle!
		// Never regress an already-progressed bottle backward to AT_STATION_UNLOADED!
		const progressedStates = [
			STATES.AT_STATION_UNLOADED,
			STATES.AT_STATION_WEIGHED_EMPTY,
			STATES.AT_STATION_PERMITTED,
			STATES.AT_STATION_FULL,
			STATES.ON_TRUCK_FULL,
			STATES.AT_CUSTOMER
		]
		const matchedPendingMissed = resolvePendingMissedUnload(head, event.vehicle_id, event.plate)
		const canRetroactiveBackfill = currentCycle
			&& progressedStates.includes(currentState)
			&& (event.channel === CHANNELS.WEB_MANUAL || event.channel === CHANNELS.PDA_CARGO)
			&& Boolean(matchedPendingMissed || (event.channel === CHANNELS.WEB_MANUAL && text(event.retroactive_target_cycle_id)))
		if (canRetroactiveBackfill) {
			const targetCycleId = matchedPendingMissed?.cycle_id || text(event.retroactive_target_cycle_id)
			const physicalAt = matchedPendingMissed?.physical_arrived_at || toNumber(event.physical_arrived_at) || event.at
			const retroactiveUnloadEvidence = {
				source_id: event.source_id,
				vehicle_id: event.vehicle_id,
				plate: event.plate,
				operator_id: event.operator_id,
				operator_name: event.operator_name,
				channel: event.channel || CHANNELS.PDA_CARGO,
				at: physicalAt,
				recorded_at: event.at,
				business_day: normalizeDay(event.business_day, physicalAt),
				auto_from_deferred: false,
				retroactive_web_backfill: event.channel === CHANNELS.WEB_MANUAL,
				retroactive_backfill: true
			}
			warnings.push(`${event.bottle_no} 已推进至「${stateLabel(currentState)}」，事后补卸仅归并历史漏扫轮次证据，不回退现态`)
			return {
				ok: true,
				idempotent: false,
				noop: true,
				retroactiveUnload: true,
				retroactiveUnloadTargetCycleId: targetCycleId,
				retroactiveUnloadEvidence,
				mode: policy.mode,
				warnings
			}
		}

		const msg = !vehicleMatched
			? `${event.bottle_no} 当前在 ${head.plate} 车上，不能由 ${event.plate} 办理卸车`
			: `${event.bottle_no} 当前状态为「${stateLabel(currentState)}」，不是本车回收空瓶`
		if (isEnforced) return reject(msg, 422, 'BOTTLE_CYCLE_INVALID_TRANSITION')
		warnings.push(msg)

		let closeCycle = null
		const opened = createCycleDoc(event, {
			origin: 'shadow_unload_empty',
			state: STATES.AT_STATION_UNLOADED,
			previousCycleId: currentCycle ? currentCycle._id : text(head?.last_closed_cycle_id),
			tareWeight: event.tare_weight ?? currentCycle?.tare_weight
		})
		opened.unload = {
			source_id: event.source_id,
			vehicle_id: event.vehicle_id,
			plate: event.plate,
			operator_id: event.operator_id,
			operator_name: event.operator_name,
			channel: event.channel || CHANNELS.PDA_CARGO,
			at: event.at,
			business_day: event.business_day,
			auto_from_deferred: false
		}
		recordAnomaly(opened, 'truck_unload_empty_from_unexpected_state', { from_state: currentState || 'none', at: event.at })
		const openCycle = finalizeCycleForWrite(opened, event, eventKey, false)
		if (currentCycle) {
			currentCycle.status = CYCLE_STATUS.INTERRUPTED
			currentCycle.closed_at = event.at
			currentCycle.closed_day = event.business_day
			currentCycle.next_cycle_id = openCycle._id
			recordAnomaly(currentCycle, 'interrupted_by_truck_unload_empty', { from_state: currentState, at: event.at })
			closeCycle = finalizeCycleForWrite(currentCycle, event, eventKey, true)
		}
		const nextHead = buildNextHead(head, event, eventKey, {
			state: STATES.AT_STATION_UNLOADED,
			activeCycleId: openCycle._id,
			lastClosedCycleId: closeCycle ? closeCycle._id : text(head?.last_closed_cycle_id)
		})
		return { ok: true, idempotent: false, noop: false, mode: policy.mode, warnings, closeCycle, openCycle, patchCycle: null, nextHead }
	}

	return reject(`未处理的钢瓶闭环事件：${event.type}`, 400, 'BOTTLE_CYCLE_UNHANDLED_EVENT')
}

function applyHistoricalCorrection(targetCycle, rawEvent) {
	const validated = validateBaseEvent(rawEvent)
	if (!validated.ok) return validated
	const event = validated.event
	if (!event.is_correction) return reject('历史轮次仅支持更正事件', 400, 'BOTTLE_CYCLE_INVALID_EVENT')
	if (!targetCycle || targetCycle.bottle_id !== event.bottle_id) {
		return reject('历史轮次与钢瓶档案不匹配', 409, 'BOTTLE_CYCLE_CORRECTION_TARGET_NOT_FOUND')
	}
	const eventKey = eventIdempotencyKey(event)
	if (Array.isArray(targetCycle.event_keys) && targetCycle.event_keys.includes(eventKey)) {
		return { ok: true, idempotent: true, noop: true, patchCycle: null }
	}
	const copy = clone(targetCycle)
	if (event.type === EVENTS.SALE_OUT) {
		if (!copy.sale_out || copy.sale_out.source_id !== event.source_id) {
			return reject('历史轮次出瓶源单编号不匹配', 422, 'BOTTLE_CYCLE_CORRECTION_TARGET_NOT_FOUND')
		}
		if (!(event.gross_weight > 0)) return reject('销售出瓶毛重必须大于零', 400, 'BOTTLE_CYCLE_INVALID_WEIGHT')
		const ch = event.channel || CHANNELS.WEB_MANUAL
		if (copy.sale_out.original_gross_weight == null) copy.sale_out.original_gross_weight = copy.sale_out.gross_weight
		if (copy.sale_out.original_channel == null) copy.sale_out.original_channel = copy.sale_out.channel || CHANNELS.PDA_BLE
		copy.sale_out.gross_weight = event.gross_weight
		copy.sale_out.net_weight = event.net_weight ?? diffKg(event.gross_weight, event.tare_weight ?? copy.tare_weight)
		copy.sale_out.channel = ch
		copy.sale_out.device_id = ch === CHANNELS.WEB_MANUAL ? '' : (event.device_id || copy.sale_out.device_id || '')
		if (ch === CHANNELS.WEB_MANUAL) copy.sale_out.manual_corrected = true
		copy.sale_out.corrected_at = event.at
		const patchCycle = finalizeCycleForWrite(copy, event, eventKey, true)
		return { ok: true, idempotent: false, noop: false, patchCycle }
	}
	if (event.type === EVENTS.SALE_BACK) {
		if (!copy.sale_back || copy.sale_back.source_id !== event.source_id || copy.sale_back.deferred) {
			return reject('历史轮次回瓶源单编号不匹配或为延期回瓶', 422, 'BOTTLE_CYCLE_CORRECTION_TARGET_NOT_FOUND')
		}
		if (!(event.gross_weight > 0)) return reject('非延期回瓶毛重必须大于零', 400, 'BOTTLE_CYCLE_INVALID_WEIGHT')
		const ch = event.channel || CHANNELS.WEB_MANUAL
		if (copy.sale_back.original_gross_weight == null) copy.sale_back.original_gross_weight = copy.sale_back.gross_weight
		if (copy.sale_back.original_channel == null) copy.sale_back.original_channel = copy.sale_back.channel || CHANNELS.PDA_BLE
		copy.sale_back.gross_weight = event.gross_weight
		copy.sale_back.net_weight = event.net_weight ?? diffKg(event.gross_weight, event.tare_weight ?? copy.tare_weight)
		copy.sale_back.channel = ch
		copy.sale_back.device_id = ch === CHANNELS.WEB_MANUAL ? '' : (event.device_id || copy.sale_back.device_id || '')
		if (ch === CHANNELS.WEB_MANUAL) copy.sale_back.manual_corrected = true
		copy.sale_back.corrected_at = event.at
		const patchCycle = finalizeCycleForWrite(copy, event, eventKey, true)
		return { ok: true, idempotent: false, noop: false, patchCycle }
	}
	return reject(`不支持的历史轮次更正事件：${event.type}`, 400, 'BOTTLE_CYCLE_INVALID_EVENT')
}

function propagateBackCorrectionToResaleCycle(nextCycle, prevSaleBack, rawEvent) {
	if (!nextCycle || nextCycle.origin !== 'direct_resale_on_truck' || !nextCycle.direct_resale_from) return null
	const copy = clone(nextCycle)
	const newGross = roundKg(prevSaleBack?.gross_weight)
	if (newGross == null) return null
	if (copy.direct_resale_from.original_previous_back_gross == null) {
		copy.direct_resale_from.original_previous_back_gross = copy.direct_resale_from.previous_back_gross
	}
	copy.direct_resale_from.previous_back_gross = newGross
	if (prevSaleBack?.manual_corrected === true || rawEvent?.channel === CHANNELS.WEB_MANUAL) {
		copy.direct_resale_from.manual_corrected = true
	}
	copy.direct_resale_from.updated_at = Number(rawEvent?.at || Date.now())
	copy.updated_at = Math.max(Number(copy.updated_at || 0), Number(rawEvent?.at || Date.now()))
	copy.revision = Number(copy.revision || 0) + 1
	copy.metrics = computeCycleMetrics(copy)
	return copy
}

module.exports = {
	CYCLE_ENGINE_VERSION,
	STATES,
	STATE_LABELS,
	EVENTS,
	CHANNELS,
	OUT_LOSS_QUALITY,
	RETURN_LOSS_QUALITY,
	CYCLE_STATUS,
	DEFAULT_POLICY,
	isValidCalendarDay,
	normalizeDay,
	normalizeBottleNo,
	normalizePolicy,
	isTemporaryBypassBottle,
	shouldUseNewBottleGuard,
	shouldBypassLegacyAnomalyForBottle,
	shouldBypassLegacyAnomaly,
	shouldUseCycleHeadGuard,
	bottleHeadId,
	deterministicCycleId,
	eventIdempotencyKey,
	hashHex,
	roundKg,
	diffKg,
	bjtDay,
	canonicalJson,
	resolveBatchRowKind,
	resolveSaleChannel,
	resolvePendingMissedUnload,
	vehiclesConflict,
	sameVehicleStrict,
	buildAnchorSnapshot,
	restoreCycleFromAnchor,
	matchRetroactiveUnloadCycle,
	mergeRetroactiveUnload,
	computeCycleMetrics,
	applyHistoricalCorrection,
	propagateBackCorrectionToResaleCycle,
	transition
}
