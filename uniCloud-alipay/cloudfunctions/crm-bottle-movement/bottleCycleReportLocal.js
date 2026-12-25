'use strict'

function loadCore() {
	try {
		return require('./bottleCycleCore')
	} catch (error) {
		if (error && error.code === 'MODULE_NOT_FOUND') return require('./bottleCycleCoreLocal')
		throw error
	}
}

const core = loadCore()
const { STATES, STATE_LABELS, OUT_LOSS_QUALITY, RETURN_LOSS_QUALITY, CYCLE_STATUS, roundKg, computeCycleMetrics } = core

const DEFAULT_STUCK_THRESHOLDS_HOURS = Object.freeze({
	[STATES.AT_STATION_UNLOADED]: 48,
	[STATES.AT_STATION_WEIGHED_EMPTY]: 48,
	[STATES.AT_STATION_PERMITTED]: 24,
	[STATES.AT_STATION_FULL]: 72,
	[STATES.ON_TRUCK_FULL]: 72,
	[STATES.ON_TRUCK_EMPTY]: 48
})

function num(value) {
	const n = Number(value)
	return Number.isFinite(n) ? n : null
}

function createLossBucket() {
	return { count: 0, net_loss_kg: 0, loss_kg: 0, swell_kg: 0, abs_loss_kg: 0 }
}

function addToLossBucket(bucket, value) {
	const v = num(value)
	if (v == null) return
	bucket.count += 1
	bucket.net_loss_kg = roundKg(bucket.net_loss_kg + v)
	bucket.abs_loss_kg = roundKg(bucket.abs_loss_kg + Math.abs(v))
	if (v > 0) bucket.loss_kg = roundKg(bucket.loss_kg + v)
	else if (v < 0) bucket.swell_kg = roundKg(bucket.swell_kg + Math.abs(v))
}

function finalizeBucket(bucket) {
	return {
		count: bucket.count,
		net_loss_kg: roundKg(bucket.net_loss_kg),
		loss_kg: roundKg(bucket.loss_kg),
		swell_kg: roundKg(bucket.swell_kg),
		abs_loss_kg: roundKg(bucket.abs_loss_kg),
		avg_loss_kg: bucket.count > 0 ? roundKg(bucket.net_loss_kg / bucket.count) : null
	}
}

function getOrCreateRank(map, key, label) {
	if (!map.has(key)) {
		map.set(key, {
			key,
			label: label || key,
			cycle_ids: new Set(),
			out_ble: createLossBucket(),
			out_label_count: 0,
			return_ble: createLossBucket(),
			return_deferred: createLossBucket(),
			web_manual_count: 0
		})
	}
	return map.get(key)
}

function trackCycle(rank, cycleId) {
	if (rank && cycleId) rank.cycle_ids.add(cycleId)
}

function formatRankRows(map, limit = 20) {
	return [...map.values()]
		.map(row => {
			const outBle = finalizeBucket(row.out_ble)
			const retBle = finalizeBucket(row.return_ble)
			const retDef = finalizeBucket(row.return_deferred)
			const measuredTotalCount = outBle.count + retBle.count + retDef.count
			const measuredNetKg = roundKg((outBle.net_loss_kg || 0) + (retBle.net_loss_kg || 0) + (retDef.net_loss_kg || 0))
			const measuredAbsKg = roundKg((outBle.abs_loss_kg || 0) + (retBle.abs_loss_kg || 0) + (retDef.abs_loss_kg || 0))
			return {
				key: row.key,
				label: row.label,
				cycle_count: row.cycle_ids.size,
				measured_count: measuredTotalCount,
				measured_net_loss_kg: measuredNetKg,
				measured_abs_loss_kg: measuredAbsKg,
				out_ble: outBle,
				out_label_count: row.out_label_count,
				return_ble: retBle,
				return_deferred: retDef,
				web_manual_count: row.web_manual_count
			}
		})
		.sort((a, b) => b.measured_abs_loss_kg - a.measured_abs_loss_kg || b.cycle_count - a.cycle_count || a.key.localeCompare(b.key))
		.slice(0, limit)
}

function cycleBadge(cycle, metrics) {
	if (cycle.admin_reset) return { code: 'admin_override', label: '人工复位', kind: 'warning' }
	if ((cycle.bypasses || []).length > 0 || metrics.out_loss_quality === OUT_LOSS_QUALITY.WEB_MANUAL || metrics.return_loss_quality === RETURN_LOSS_QUALITY.WEB_MANUAL) {
		return { code: 'web_manual', label: '电脑补录/人工改重', kind: 'warning' }
	}
	if ((cycle.transition_anomalies || []).length > 0 || cycle.status === CYCLE_STATUS.INTERRUPTED) {
		return { code: 'anomaly', label: '待核异常', kind: 'danger' }
	}
	if (cycle.origin === 'direct_resale_on_truck' || cycle.close_reason === 'direct_resale_on_truck') {
		return { code: 'direct_resale', label: '同车转售', kind: 'info' }
	}
	if (metrics.return_loss_quality === RETURN_LOSS_QUALITY.MEASURED_DEFERRED_STATION) {
		return { code: 'deferred_double', label: '延期双称', kind: 'info' }
	}
	if (metrics.out_loss_quality === OUT_LOSS_QUALITY.CARRIED_LABEL) {
		return { code: 'label_carried', label: '标签出瓶', kind: 'neutral' }
	}
	if (metrics.is_clean_hardware_cycle) return { code: 'clean_ble', label: '全硬件闭环', kind: 'success' }
	return { code: 'in_progress', label: STATE_LABELS[cycle.state] || '流转中', kind: 'neutral' }
}

function formatCycleSteps(cycle) {
	if (!cycle) return []
	const steps = []
	if (cycle.direct_resale_from) {
		steps.push({
			step: 'direct_resale_basis',
			label: `同车转售起秤 · ${cycle.direct_resale_from.plate || '-'}`,
			at: cycle.direct_resale_from.at || null,
			gross_kg: roundKg(cycle.direct_resale_from.previous_back_gross),
			meta: cycle.direct_resale_from.previous_sale_back_id || '',
			source_id: cycle.direct_resale_from.previous_cycle_id || ''
		})
	}
	if (cycle.return_reweigh) {
		steps.push({
			step: 'return_reweigh',
			label: '充前回瓶复秤',
			at: cycle.return_reweigh.at || null,
			gross_kg: roundKg(cycle.return_reweigh.gross_weight),
			meta: cycle.return_reweigh.device_id || '',
			source_id: cycle.return_reweigh.source_id || ''
		})
	}
	if (cycle.permit) {
		steps.push({
			step: 'fill_permit',
			label: '充装许可',
			at: cycle.permit.at || null,
			gross_kg: null,
			meta: cycle.permit.gateway_id || '',
			source_id: cycle.permit.source_id || ''
		})
	}
	for (let i = 0; i < (cycle.fillings || []).length; i += 1) {
		const f = cycle.fillings[i]
		steps.push({
			step: i === 0 ? 'fill_reweigh' : 'fill_supplement',
			label: i === 0 ? '罐装复秤' : `二次补灌 #${i + 1}`,
			at: f.at || null,
			gross_kg: roundKg(f.gross_weight),
			delta_kg: roundKg(f.fill_weight),
			meta: f.device_id || '',
			source_id: f.source_id || ''
		})
	}
	const loads = Array.isArray(cycle.loads) ? cycle.loads : []
	const unloads = Array.isArray(cycle.full_unloads) ? cycle.full_unloads : []
	const cargoMoves = [
		...loads.map(row => ({ kind: 'load', ...row })),
		...unloads.map(row => ({ kind: 'unload_full', ...row }))
	].sort((a, b) => Number(a.at || 0) - Number(b.at || 0))
	for (const move of cargoMoves) {
		steps.push({
			step: move.kind === 'load' ? 'truck_load' : 'truck_unload_full',
			label: move.kind === 'load' ? `装车 · ${move.plate || '-'}` : `重瓶退站 · ${move.plate || '-'}`,
			at: move.at || null,
			gross_kg: null,
			meta: move.operator_name || '',
			source_id: move.source_id || ''
		})
	}
	if (cycle.sale_out) {
		const m = cycle.metrics || computeCycleMetrics(cycle)
		steps.push({
			step: 'sale_out',
			label: `出瓶 · ${cycle.sale_out.customer_name || '-'}`,
			at: cycle.sale_out.at || null,
			gross_kg: roundKg(cycle.sale_out.gross_weight),
			delta_kg: m?.out_loss_kg ?? null,
			meta: cycle.sale_out.channel || '',
			source_id: cycle.sale_out.source_id || ''
		})
	}
	if (cycle.sale_back) {
		steps.push({
			step: 'sale_back',
			label: cycle.sale_back.deferred ? `延期回瓶 · ${cycle.sale_back.customer_name || '-'}` : `回瓶 · ${cycle.sale_back.customer_name || '-'}`,
			at: cycle.sale_back.at || null,
			gross_kg: cycle.sale_back.deferred ? null : roundKg(cycle.sale_back.gross_weight),
			meta: cycle.sale_back.channel || '',
			source_id: cycle.sale_back.source_id || ''
		})
	}
	if (cycle.deferred_back_weigh) {
		const autoUnloaded = cycle.unload?.auto_from_deferred === true
		steps.push({
			step: 'deferred_back_weigh',
			label: autoUnloaded ? '回站补称(自动卸车)' : '回站补称',
			at: cycle.deferred_back_weigh.at || null,
			gross_kg: roundKg(cycle.deferred_back_weigh.gross_weight),
			meta: cycle.deferred_back_weigh.device_id || '',
			source_id: cycle.deferred_back_weigh.source_id || ''
		})
		if (cycle.unload && !autoUnloaded) {
			steps.push({
				step: 'truck_unload_empty',
				label: cycle.unload.direct_station_return ? '客户自送回站' : `空瓶卸车 · ${cycle.unload.plate || '-'}`,
				at: cycle.unload.at || null,
				gross_kg: null,
				meta: cycle.unload.operator_name || '',
				source_id: cycle.unload.source_id || ''
			})
		}
	} else if (cycle.unload) {
		const unloadLabel = cycle.unload.direct_station_return
			? '客户自送回站'
			: cycle.unload.missed_unload_scan
				? `漏扫卸车(复秤台直接接管) · ${cycle.unload.plate || '-'}`
				: `空瓶卸车 · ${cycle.unload.plate || '-'}`
		steps.push({
			step: 'truck_unload_empty',
			label: unloadLabel,
			at: cycle.unload.at || null,
			gross_kg: null,
			meta: cycle.unload.operator_name || '',
			source_id: cycle.unload.source_id || ''
		})
	}
	if (cycle.close_reason === 'direct_resale_on_truck') {
		steps.push({
			step: 'direct_resale_close',
			label: '同车转售闭合(未回站)',
			at: cycle.closed_at || null,
			gross_kg: null,
			meta: '',
			source_id: cycle.next_cycle_id || ''
		})
	}
	if (cycle.close_return_reweigh) {
		const m = cycle.metrics || computeCycleMetrics(cycle)
		steps.push({
			step: 'close_return_reweigh',
			label: '下轮回瓶复秤(闭合)',
			at: cycle.close_return_reweigh.at || null,
			gross_kg: roundKg(cycle.close_return_reweigh.gross_weight),
			delta_kg: m?.return_loss_kg ?? null,
			meta: cycle.close_return_reweigh.device_id || '',
			source_id: cycle.close_return_reweigh.source_id || ''
		})
	}
	return steps
}

function summarizeCycles(cycles = [], { rankLimit = 20 } = {}) {
	const outBle = createLossBucket()
	const outWeb = createLossBucket()
	let outLabelCount = 0

	const retCustomerBle = createLossBucket()
	const retDeferredStation = createLossBucket()
	const retWeb = createLossBucket()

	let fillNetTotalKg = 0
	let fillCycleCount = 0
	let supplementStandingLossKg = 0
	let customerUsageTotalKg = 0
	let holdMsTotal = 0
	let holdCount = 0

	let closedCount = 0
	let openCount = 0
	let cleanHardwareCount = 0
	let adminOverrideCount = 0
	let bypassCount = 0
	let anomalyCount = 0
	let missedUnloadScanCount = 0
	let missedUnloadPendingCount = 0
	let missedUnloadResolvedCount = 0
	let bypassOutCount = 0
	let missingFillOutCount = 0

	const byPlate = new Map()
	const byDevice = new Map()
	const byBottle = new Map()
	const byDay = new Map()
	const missedUnloadByPlate = new Map()
	const bypassOutItems = []

	const BYPASS_OUT_LABELS = {
		web_manual_sale_out: '电脑旁路出瓶',
		web_manual_sale_out_skipped_load: '电脑出瓶(跳装车)',
		web_manual_direct_resale_out: '电脑同车转售',
		temporary_bypass_sale_out: '临时放行出瓶(待补复秤)',
		temporary_bypass_truck_load: '临时放行装车',
		sale_out_from_unexpected_state: '异常态出瓶',
		sale_out_skipped_truck_load: '跳装车出瓶',
		truck_load_from_unexpected_state: '未复秤装车'
	}

	for (const raw of cycles) {
		const m = raw.metrics || computeCycleMetrics(raw)
		if (!m) continue

		const isInterrupted = raw.status === CYCLE_STATUS.INTERRUPTED
		if (raw.status === CYCLE_STATUS.CLOSED) closedCount += 1
		else if (raw.status === CYCLE_STATUS.OPEN) openCount += 1
		if (m.is_clean_hardware_cycle) cleanHardwareCount += 1
		if (raw.admin_reset) adminOverrideCount += 1
		if ((raw.bypasses || []).length > 0) bypassCount += 1
		if ((raw.transition_anomalies || []).length > 0 || isInterrupted) anomalyCount += 1
		const missedScan = (raw.transition_anomalies || []).find(a => a?.code === 'missed_truck_unload_scan') || (raw.unload?.missed_unload_scan ? raw.unload : null)
		if (missedScan) {
			missedUnloadScanCount += 1
			const isResolved = Boolean(raw.unload && (raw.unload.reconciled_from_return_reweigh === true || raw.unload.auto_from_return_reweigh === false))
			if (isResolved) missedUnloadResolvedCount += 1
			else missedUnloadPendingCount += 1
			const plateKey = String(missedScan.plate || raw.unload?.plate || raw.sale_back?.plate || '未知车辆').trim() || '未知车辆'
			const entry = missedUnloadByPlate.get(plateKey) || { plate: plateKey, count: 0, pending_count: 0, resolved_count: 0 }
			entry.count += 1
			if (isResolved) entry.resolved_count += 1
			else entry.pending_count += 1
			missedUnloadByPlate.set(plateKey, entry)
		}

		// Interrupted/superseded cycles must not double-count station filling volume.
		if (!isInterrupted && m.fill_net_total_kg != null) {
			fillNetTotalKg = roundKg(fillNetTotalKg + m.fill_net_total_kg)
			fillCycleCount += 1
		}
		if (!isInterrupted && m.station_supplement_standing_loss_kg != null && m.station_supplement_standing_loss_kg !== 0) {
			supplementStandingLossKg = roundKg(supplementStandingLossKg + m.station_supplement_standing_loss_kg)
		}
		if (m.customer_usage_kg != null) {
			customerUsageTotalKg = roundKg(customerUsageTotalKg + m.customer_usage_kg)
		}
		if (m.durations_ms?.customer_hold_ms != null) {
			holdMsTotal += m.durations_ms.customer_hold_ms
			holdCount += 1
		}

		const cycleId = String(raw._id || '')
		const outPlate = raw.sale_out?.plate || raw.loads?.[raw.loads.length - 1]?.plate || ''
		const backPlate = raw.sale_back?.plate || raw.deferred_back_weigh?.plate || raw.unload?.plate || ''
		const bottleNo = raw.bottle_no || ''
		const dayKey = raw.report_day || raw.closed_day || raw.first_fill_day || raw.opened_day || ''

		const bypassOutReasons = []
		const hasMissingFillOut = Boolean(raw.sale_out && !(raw.fillings || []).length && raw.origin !== 'direct_resale_on_truck')
		if (hasMissingFillOut) bypassOutReasons.push('缺本轮灌装复秤')
		for (const item of [...(raw.bypasses || []), ...(raw.transition_anomalies || [])]) {
			const label = BYPASS_OUT_LABELS[item?.type || item?.code]
			if (label && !bypassOutReasons.includes(label)) bypassOutReasons.push(label)
		}
		if (bypassOutReasons.length) {
			bypassOutCount += 1
			if (hasMissingFillOut) missingFillOutCount += 1
			bypassOutItems.push({
				cycle_id: cycleId,
				bottle_no: bottleNo,
				day: raw.sale_out?.sale_date || dayKey || '',
				plate: outPlate || raw.current_plate || '',
				customer_name: raw.sale_out?.customer_name || raw.current_customer_name || '',
				origin: raw.origin || '',
				missing_fill: hasMissingFillOut,
				reasons: bypassOutReasons,
				reason_text: bypassOutReasons.join('、'),
				at: Number(raw.sale_out?.at || raw.updated_at || 0)
			})
		}

		const outPlateRank = outPlate ? getOrCreateRank(byPlate, outPlate, outPlate) : null
		const backPlateRank = backPlate ? getOrCreateRank(byPlate, backPlate, backPlate) : null
		const bottleRank = bottleNo ? getOrCreateRank(byBottle, bottleNo, `${bottleNo} 号瓶`) : null
		const dayRank = dayKey ? getOrCreateRank(byDay, dayKey, dayKey) : null
		if (outPlateRank) trackCycle(outPlateRank, cycleId)
		if (backPlateRank) trackCycle(backPlateRank, cycleId)
		if (bottleRank) trackCycle(bottleRank, cycleId)
		if (dayRank) trackCycle(dayRank, cycleId)

		if (m.out_loss_quality === OUT_LOSS_QUALITY.MEASURED_BLE) {
			addToLossBucket(outBle, m.out_loss_kg)
			if (outPlateRank) addToLossBucket(outPlateRank.out_ble, m.out_loss_kg)
			if (bottleRank) addToLossBucket(bottleRank.out_ble, m.out_loss_kg)
			if (dayRank) addToLossBucket(dayRank.out_ble, m.out_loss_kg)
			const dev = raw.sale_out?.device_id
			if (dev) {
				const dr = getOrCreateRank(byDevice, dev, dev)
				trackCycle(dr, cycleId)
				addToLossBucket(dr.out_ble, m.out_loss_kg)
			}
		} else if (m.out_loss_quality === OUT_LOSS_QUALITY.CARRIED_LABEL) {
			outLabelCount += 1
			if (outPlateRank) outPlateRank.out_label_count += 1
			if (bottleRank) bottleRank.out_label_count += 1
			if (dayRank) dayRank.out_label_count += 1
		} else if (m.out_loss_quality === OUT_LOSS_QUALITY.WEB_MANUAL) {
			addToLossBucket(outWeb, m.out_loss_kg)
			if (outPlateRank) outPlateRank.web_manual_count += 1
			if (bottleRank) bottleRank.web_manual_count += 1
			if (dayRank) dayRank.web_manual_count += 1
		}

		if (m.return_loss_quality === RETURN_LOSS_QUALITY.MEASURED_CUSTOMER_BLE) {
			addToLossBucket(retCustomerBle, m.return_loss_kg)
			if (backPlateRank) addToLossBucket(backPlateRank.return_ble, m.return_loss_kg)
			if (bottleRank) addToLossBucket(bottleRank.return_ble, m.return_loss_kg)
			if (dayRank) addToLossBucket(dayRank.return_ble, m.return_loss_kg)
			const dev = raw.sale_back?.device_id
			if (dev) {
				const dr = getOrCreateRank(byDevice, dev, dev)
				trackCycle(dr, cycleId)
				addToLossBucket(dr.return_ble, m.return_loss_kg)
			}
		} else if (m.return_loss_quality === RETURN_LOSS_QUALITY.MEASURED_DEFERRED_STATION) {
			addToLossBucket(retDeferredStation, m.return_loss_kg)
			if (backPlateRank) addToLossBucket(backPlateRank.return_deferred, m.return_loss_kg)
			if (bottleRank) addToLossBucket(bottleRank.return_deferred, m.return_loss_kg)
			if (dayRank) addToLossBucket(dayRank.return_deferred, m.return_loss_kg)
			const dev = raw.deferred_back_weigh?.device_id
			if (dev) {
				const dr = getOrCreateRank(byDevice, dev, dev)
				trackCycle(dr, cycleId)
				addToLossBucket(dr.return_deferred, m.return_loss_kg)
			}
		} else if (m.return_loss_quality === RETURN_LOSS_QUALITY.WEB_MANUAL) {
			addToLossBucket(retWeb, m.return_loss_kg)
			if (backPlateRank) backPlateRank.web_manual_count += 1
			if (bottleRank) bottleRank.web_manual_count += 1
			if (dayRank) dayRank.web_manual_count += 1
		}
	}

	const returnCombinedMeasured = createLossBucket()
	for (const raw of cycles) {
		const m = raw.metrics || computeCycleMetrics(raw)
		if (m && [RETURN_LOSS_QUALITY.MEASURED_CUSTOMER_BLE, RETURN_LOSS_QUALITY.MEASURED_DEFERRED_STATION].includes(m.return_loss_quality)) {
			addToLossBucket(returnCombinedMeasured, m.return_loss_kg)
		}
	}

	return {
		totals: {
			cycle_count: cycles.length,
			closed_count: closedCount,
			open_count: openCount,
			clean_hardware_count: cleanHardwareCount,
			admin_override_count: adminOverrideCount,
			bypass_count: bypassCount,
			anomaly_count: anomalyCount,
			missed_unload_scan_count: missedUnloadScanCount,
			missed_unload_pending_count: missedUnloadPendingCount,
			missed_unload_resolved_count: missedUnloadResolvedCount,
			bypass_out_count: bypassOutCount,
			missing_fill_out_count: missingFillOutCount
		},
		segments: {
			filling: {
				cycle_count: fillCycleCount,
				fill_net_total_kg: roundKg(fillNetTotalKg),
				supplement_standing_loss_kg: roundKg(supplementStandingLossKg)
			},
			out_loss: {
				measured_ble: finalizeBucket(outBle),
				carried_label_count: outLabelCount,
				web_manual: finalizeBucket(outWeb)
			},
			customer_usage: {
				total_kg: roundKg(customerUsageTotalKg),
				avg_hold_days: holdCount > 0 ? roundKg(holdMsTotal / holdCount / 86400000) : null
			},
			return_loss: {
				measured_all: finalizeBucket(returnCombinedMeasured),
				measured_customer_ble: finalizeBucket(retCustomerBle),
				measured_deferred_station: finalizeBucket(retDeferredStation),
				web_manual: finalizeBucket(retWeb)
			}
		},
		rankings: {
			by_plate: formatRankRows(byPlate, rankLimit),
			by_device: formatRankRows(byDevice, rankLimit),
			by_bottle: formatRankRows(byBottle, rankLimit),
			by_day: [...byDay.values()]
				.map(row => ({
					day: row.key,
					cycle_count: row.cycle_ids.size,
					out_ble: finalizeBucket(row.out_ble),
					return_ble: finalizeBucket(row.return_ble),
					return_deferred: finalizeBucket(row.return_deferred),
					out_label_count: row.out_label_count,
					web_manual_count: row.web_manual_count
				}))
				.sort((a, b) => b.day.localeCompare(a.day)),
			missed_unload_by_plate: [...missedUnloadByPlate.values()]
				.sort((a, b) => b.pending_count - a.pending_count || b.count - a.count || a.plate.localeCompare(b.plate))
				.slice(0, rankLimit),
			bypass_out_items: bypassOutItems
				.sort((a, b) => b.day.localeCompare(a.day) || b.at - a.at || String(a.bottle_no).localeCompare(String(b.bottle_no)))
				.slice(0, 50)
		}
	}
}

function buildStuckRadar(heads = [], { nowMs = Date.now(), thresholdsHours = DEFAULT_STUCK_THRESHOLDS_HOURS, limit = 100 } = {}) {
	const stateCounts = {}
	for (const s of Object.values(STATES)) stateCounts[s] = 0
	const stuckItems = []
	for (const head of heads) {
		const state = head?.state || ''
		if (!state) continue
		stateCounts[state] = (stateCounts[state] || 0) + 1
		const threshold = Number(thresholdsHours[state])
		if (!(threshold > 0)) continue
		const enteredAt = Number(head.state_entered_at || head.last_event_at || head.updated_at || 0)
		if (!(enteredAt > 0)) continue
		const elapsedHours = (nowMs - enteredAt) / 3600000
		if (elapsedHours >= threshold) {
			stuckItems.push({
				bottle_id: head.bottle_id,
				bottle_no: head.bottle_no,
				state,
				state_label: STATE_LABELS[state] || state,
				active_cycle_id: head.active_cycle_id || '',
				plate: head.plate || '',
				customer_name: head.customer_name || '',
				elapsed_hours: Math.round(elapsedHours * 10) / 10,
				threshold_hours: threshold,
				last_event_at: enteredAt
			})
		}
	}
	stuckItems.sort((a, b) => b.elapsed_hours - a.elapsed_hours || String(a.bottle_no).localeCompare(String(b.bottle_no)))
	return {
		total_tracked: Object.values(stateCounts).reduce((s, n) => s + n, 0),
		state_counts: stateCounts,
		stuck_count: stuckItems.length,
		stuck_items: stuckItems.slice(0, limit)
	}
}

function toListRow(cycle, { includeSteps = true } = {}) {
	const m = cycle.metrics || computeCycleMetrics(cycle)
	const badge = cycleBadge(cycle, m)
	const outPlate = cycle.sale_out?.plate || cycle.loads?.[cycle.loads.length - 1]?.plate || ''
	const backPlate = cycle.sale_back?.plate || cycle.deferred_back_weigh?.plate || cycle.unload?.plate || ''
	return {
		_id: cycle._id,
		bottle_id: cycle.bottle_id,
		bottle_no: cycle.bottle_no,
		status: cycle.status,
		state: cycle.state,
		state_label: STATE_LABELS[cycle.state] || cycle.state,
		origin: cycle.origin,
		close_reason: cycle.close_reason || '',
		opened_day: cycle.opened_day || '',
		first_fill_day: cycle.first_fill_day || '',
		closed_day: cycle.closed_day || '',
		report_day: cycle.report_day || cycle.closed_day || cycle.first_fill_day || cycle.opened_day || '',
		plate: outPlate || backPlate || cycle.current_plate || '',
		out_plate: outPlate,
		back_plate: backPlate,
		customer_name: cycle.sale_out?.customer_name || cycle.sale_back?.customer_name || cycle.current_customer_name || '',
		badge,
		metrics: m,
		steps: includeSteps ? formatCycleSteps(cycle) : [],
		updated_at: cycle.updated_at || 0
	}
}

module.exports = {
	DEFAULT_STUCK_THRESHOLDS_HOURS,
	summarizeCycles,
	buildStuckRadar,
	formatCycleSteps,
	cycleBadge,
	toListRow
}
