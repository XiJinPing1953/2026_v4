'use strict'

const { createHash } = require('crypto')

function loadStore() {
	try {
		return require('./bottleCycleStore')
	} catch (error) {
		if (error && error.code === 'MODULE_NOT_FOUND') return require('./bottleCycleStoreLocal')
		throw error
	}
}

const store = loadStore()
const core = store.core
const { EVENTS, CHANNELS, STATES, CYCLE_STATUS, normalizeBottleNo, bjtDay, roundKg, bottleHeadId, deterministicCycleId } = core

const STAGE_ORDER = Object.freeze({
	[EVENTS.RETURN_REWEIGH]: 10,
	[EVENTS.FILL_PERMIT]: 15,
	[EVENTS.FILL_REWEIGH]: 20,
	[EVENTS.TRUCK_LOAD]: 30,
	[EVENTS.SALE_OUT]: 40,
	[EVENTS.SALE_BACK]: 50,
	[EVENTS.DEFERRED_BACK_WEIGH]: 60,
	[EVENTS.TRUCK_UNLOAD_FULL]: 65,
	[EVENTS.TRUCK_UNLOAD_EMPTY]: 70
})

function text(value) {
	return value == null ? '' : String(value).trim()
}

function toNumber(value) {
	if (value === '' || value == null || typeof value === 'boolean') return null
	const n = Number(value)
	return Number.isFinite(n) ? n : null
}

function parseTimestamp(doc, fallback = 1) {
	const candidates = [
		doc?.measured_at,
		doc?.reweigh?.measured_at,
		doc?.capture?.sampled_at,
		doc?.ended_at,
		doc?.at,
		doc?.created_at,
		doc?.updated_at
	]
	for (const c of candidates) {
		const n = toNumber(c)
		if (n != null && n > 0) return Math.round(n)
	}
	const day = text(doc?.date || doc?.businessDate || doc?.filling_time).slice(0, 10)
	if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
		const ms = Date.parse(`${day}T08:00:00+08:00`)
		if (Number.isFinite(ms)) return ms
	}
	return fallback
}

function isInventoryLinkedFilling(doc) {
	if (!doc) return false
	const type = text(doc.record_type || 'normal_fill')
	return type === 'normal_fill' || type === 'normal' || type === 'bottle_fill' || type === 'reweigh_fill'
}

function resolveSaleOutChannel(row, sale = null) {
	return core.resolveSaleChannel(row, 'sale_out', { sale })
}

function resolveSaleBackChannel(row, sale = null) {
	return core.resolveSaleChannel(row, 'sale_back', { sale })
}

function physicalCargoTime(row, recordedAt) {
	return toNumber(row?.physicalAt) > 0 ? Math.round(Number(row.physicalAt)) : recordedAt
}

function extractBottleTimelineEvents({
	bottle,
	returnReweighs = [],
	fillings = [],
	cargoBatches = [],
	sales = [],
	sinceAt = 0
} = {}) {
	const bottleId = text(bottle?._id)
	const bottleNo = normalizeBottleNo(bottle?.bottle_no)
	const tareWeight = roundKg(bottle?.tare_weight)
	if (!bottleId || !bottleNo) return []

	const events = []

	// Pre-index sale_out timestamps & explicit unload saleIds BEFORE event filtering so retroactive cargo backfills align with physical order (P0-01)
	const saleOutAtBySaleId = new Map()
	const explicitUnloadSaleIds = new Set()
	for (const sale of sales || []) {
		if (!sale || sale.biz_mode !== 'bottle') continue
		const sid = text(sale._id)
		const baseAt = parseTimestamp(sale)
		for (const row of sale.out_items || []) {
			if (normalizeBottleNo(row?.bottle_no) === bottleNo) {
				const outAt = Math.round(toNumber(row.weight_sampled_at || row.added_at) || baseAt)
				saleOutAtBySaleId.set(sid, outAt)
			}
		}
	}
	for (const batch of cargoBatches || []) {
		if (!batch || !Array.isArray(batch.bottles) || text(batch.direction) !== 'unload') continue
		const matched = batch.bottles.find(row => text(row?.id) === bottleId || normalizeBottleNo(row?.no) === bottleNo)
		if (!matched) continue
		const linkedSaleId = text(batch.sourceSaleId || batch.saleId)
		if (linkedSaleId) explicitUnloadSaleIds.add(linkedSaleId)
	}

	// Split every sale into individual SALE_OUT / SALE_BACK / DEFERRED_BACK_WEIGH events FIRST, then apply sinceAt per event (P0-01)
	const emittedDeferredSaleIds = new Set()
	for (const sale of sales || []) {
		if (!sale || sale.biz_mode !== 'bottle') continue
		const saleId = text(sale._id)
		const saleDay = text(sale.date).slice(0, 10)
		const baseAt = parseTimestamp(sale)
		const customerId = text(sale.customer_id)
		const deliveryCustomerId = text(sale.delivery_customer_id || sale.customer_id)
		const customerName = text(sale.delivery_customer_name || sale.customer_name)
		const vehicleId = text(sale.vehicle_id)
		const plate = normalizeBottleNo(sale.car_no)
		const proxyOriginNos = new Set((sale.pilot_return_origins || []).map(item => normalizeBottleNo(item?.bottle_no)).filter(Boolean))

		for (const row of sale.out_items || []) {
			if (normalizeBottleNo(row?.bottle_no) !== bottleNo) continue
			const tare = toNumber(row.tare) ?? tareWeight
			const gross = toNumber(row.gross)
			const net = toNumber(row.net)
			const effectiveGross = gross != null && gross > 0 ? gross : (tare != null && net != null && tare + net > 0 ? roundKg(tare + net) : null)
			if (!(effectiveGross > 0)) continue
			const channel = resolveSaleOutChannel(row, sale)
			const at = Math.round(toNumber(row.weight_sampled_at || row.added_at) || baseAt)
			if (sinceAt > 0 && at < sinceAt) continue
			events.push({
				type: EVENTS.SALE_OUT,
				bottle_id: bottleId,
				bottle_no: bottleNo,
				tare_weight: tare,
				gross_weight: effectiveGross,
				net_weight: net,
				customer_id: customerId,
				delivery_customer_id: deliveryCustomerId,
				customer_name: customerName,
				vehicle_id: vehicleId,
				plate,
				filling_id: text(row.filling_id),
				label_token: text(row.filling_label_token),
				channel,
				allow_manual_bypass: channel === CHANNELS.WEB_MANUAL,
				device_id: text(row.scale_device_id),
				operator_id: text(sale.created_by),
				operator_name: text(sale.created_by_name),
				source_type: 'sale',
				source_id: saleId,
				business_day: saleDay || bjtDay(at),
				at
			})
		}

		for (const row of sale.back_items || []) {
			if (normalizeBottleNo(row?.bottle_no) !== bottleNo) continue
			const channel = resolveSaleBackChannel(row, sale)
			const deferred = row.deferred_back_weigh === true || channel === CHANNELS.PDA_DEFERRED_SCAN
			const tare = toNumber(row.tare) ?? tareWeight
			const gross = toNumber(row.gross)
			const net = toNumber(row.net)
			const effectiveGross = deferred
				? null
				: (gross != null && gross > 0 ? gross : (tare != null && net != null && tare + net > 0 ? roundKg(tare + net) : null))
			if (!deferred && !(effectiveGross > 0)) continue
			const at = Math.round(toNumber(row.weight_sampled_at || row.added_at) || baseAt)
			if (!(sinceAt > 0 && at < sinceAt)) {
				events.push({
					type: EVENTS.SALE_BACK,
					bottle_id: bottleId,
					bottle_no: bottleNo,
					tare_weight: tare,
					gross_weight: effectiveGross,
					net_weight: deferred ? null : net,
					deferred,
					customer_id: customerId,
					delivery_customer_id: deliveryCustomerId,
					customer_name: customerName,
					is_billing_proxy_return: proxyOriginNos.has(bottleNo),
					vehicle_id: vehicleId,
					plate,
					no_truck: channel === CHANNELS.WEB_MANUAL && !vehicleId && !plate && !explicitUnloadSaleIds.has(saleId),
					channel,
					allow_manual_bypass: channel === CHANNELS.WEB_MANUAL,
					device_id: text(row.scale_device_id),
					operator_id: text(sale.created_by),
					operator_name: text(sale.created_by_name),
					source_type: 'sale',
					source_id: saleId,
					business_day: saleDay || bjtDay(at),
					at
				})
			}

			const stationBackGross = toNumber(row.station_back_gross)
			if (deferred && stationBackGross != null && stationBackGross > 0) {
				const defAt = Math.round(toNumber(row.station_back_weighed_at || row.station_back_sampled_at) || (at + 1000))
				if (!(sinceAt > 0 && defAt < sinceAt)) {
					emittedDeferredSaleIds.add(saleId)
					events.push({
						type: EVENTS.DEFERRED_BACK_WEIGH,
						bottle_id: bottleId,
						bottle_no: bottleNo,
						tare_weight: tare,
						gross_weight: stationBackGross,
						net_weight: toNumber(row.station_back_net),
						sale_id: saleId,
						operation_id: text(row.station_back_operation_id),
						vehicle_id: vehicleId,
						plate,
						auto_unloaded: row.station_back_auto_unloaded !== false,
						channel: CHANNELS.PDA_BLE,
						device_id: text(row.station_back_scale_device_id),
						operator_id: text(row.station_back_weighed_by),
						operator_name: text(row.station_back_weighed_by_name),
						source_type: 'deferred_back_weigh',
						source_id: text(row.station_back_operation_id || `def_${saleId}`),
						sampled_at: toNumber(row.station_back_sampled_at) || defAt,
						business_day: bjtDay(defAt),
						at: defAt
					})
				}
			}
		}
	}

	for (const rr of returnReweighs || []) {
		if (!rr || rr.revoked === true || rr.status === 'revoked') continue
		if (normalizeBottleNo(rr.bottle_no) !== bottleNo) continue
		const gross = toNumber(rr.gross_weight)
		if (!(gross > 0)) continue
		const at = parseTimestamp(rr)
		if (sinceAt > 0 && at < sinceAt) continue
		events.push({
			type: EVENTS.RETURN_REWEIGH,
			bottle_id: bottleId,
			bottle_no: bottleNo,
			tare_weight: toNumber(rr.tare_weight) ?? tareWeight,
			gross_weight: gross,
			net_weight: toNumber(rr.net_weight),
			round_id: text(rr.round_id),
			source_type: 'return_reweigh',
			source_id: text(rr._id),
			channel: text(rr.capture_method) === 'manual' ? CHANNELS.WEB_MANUAL : CHANNELS.PDA_BLE,
			device_id: text(rr.capture?.device_id || rr.device_id),
			operator_id: text(rr.operator_id || rr.created_by),
			operator_name: text(rr.operator_name || rr.operator),
			business_day: text(rr.date).slice(0, 10) || bjtDay(at),
			at
		})
	}

	for (const fill of fillings || []) {
		if (!fill || !isInventoryLinkedFilling(fill)) continue
		if (normalizeBottleNo(fill.bottle_no) !== bottleNo) continue
		const gross = toNumber(fill.weight_end ?? fill.reweigh?.gross_weight)
		const fillWeight = toNumber(fill.fill_weight ?? fill.actual_net_weight)
		const preGross = toNumber(fill.weight_start ?? fill.reweigh?.basis?.gross_weight)
		const effectiveGross = gross != null && gross > 0
			? gross
			: (preGross != null && fillWeight != null && preGross + fillWeight > 0 ? roundKg(preGross + fillWeight) : (tareWeight != null && fillWeight != null ? roundKg(tareWeight + fillWeight) : null))
		if (!(effectiveGross > 0)) continue
		const at = parseTimestamp(fill)
		if (sinceAt > 0 && at < sinceAt) continue
		const method = text(fill.reweigh?.capture_method || fill.scale_read_mode)
		events.push({
			type: EVENTS.FILL_REWEIGH,
			bottle_id: bottleId,
			bottle_no: bottleNo,
			tare_weight: toNumber(fill.reweigh?.tare_weight) ?? tareWeight,
			gross_weight: effectiveGross,
			pre_fill_gross: preGross,
			fill_weight: fillWeight,
			is_supplement: fill.is_supplement === true,
			source_type: 'filling',
			source_id: text(fill._id),
			channel: method === 'manual' || fill.entry_source !== 'pda_reweigh' ? CHANNELS.WEB_MANUAL : CHANNELS.PDA_BLE,
			device_id: text(fill.reweigh?.capture?.device_id),
			operator_id: text(fill.operator_id || fill.created_by),
			operator_name: text(fill.operator || fill.created_by_name),
			business_day: text(fill.date).slice(0, 10) || bjtDay(at),
			at
		})
	}

	for (const batch of cargoBatches || []) {
		if (!batch || !Array.isArray(batch.bottles)) continue
		const matched = batch.bottles.find(row => text(row?.id) === bottleId || normalizeBottleNo(row?.no) === bottleNo)
		if (!matched) continue
		const dir = text(batch.direction)
		if (dir !== 'load' && dir !== 'unload') continue

		const linkedSaleId = text(batch.sourceSaleId || batch.saleId)
		// Only deduplicate deferred_back_weigh auto-unload when that sale's DEFERRED_BACK_WEIGH event survived sinceAt filtering (P0-01)
		if (dir === 'unload' && text(batch.source) === 'deferred_back_weigh' && linkedSaleId && emittedDeferredSaleIds.has(linkedSaleId)) {
			continue
		}

		const recordedAt = parseTimestamp(batch)
		// Retroactive sale-linked load backfill (12-21) OR missed-unload backfill (12-18 physicalAt) aligns with physical order!
		let occurredAt = physicalCargoTime(matched, recordedAt)
		if (dir === 'load' && linkedSaleId && saleOutAtBySaleId.has(linkedSaleId)) {
			occurredAt = Math.min(occurredAt, saleOutAtBySaleId.get(linkedSaleId) - 1)
		}
		if (sinceAt > 0 && occurredAt < sinceAt) continue

		const resolvedKind = core.resolveBatchRowKind(batch, matched, bottleId)
		const isFullUnload = dir === 'unload' && resolvedKind === 'full'
		const type = dir === 'load'
			? EVENTS.TRUCK_LOAD
			: (isFullUnload ? EVENTS.TRUCK_UNLOAD_FULL : EVENTS.TRUCK_UNLOAD_EMPTY)
		events.push({
			type,
			bottle_id: bottleId,
			bottle_no: bottleNo,
			tare_weight: tareWeight,
			vehicle_id: text(batch.vehicleId),
			plate: normalizeBottleNo(batch.plate),
			filling_id: text(matched.fillingId),
			source_type: 'vehicle_cargo',
			source_id: text(batch._id),
			channel: batch.actorId === 'approved-station-backfill' || batch.receiptCorrection ? CHANNELS.WEB_MANUAL : CHANNELS.PDA_CARGO,
			operator_id: text(batch.actorId),
			operator_name: text(batch.operator),
			business_day: text(batch.businessDate).slice(0, 10) || bjtDay(occurredAt),
			at: occurredAt,
			recorded_at: recordedAt
		})
	}

	events.sort((a, b) => {
		if (a.at !== b.at) return a.at - b.at
		const sa = STAGE_ORDER[a.type] || 99
		const sb = STAGE_ORDER[b.type] || 99
		if (sa !== sb) return sa - sb
		if (a.type === EVENTS.FILL_REWEIGH && b.type === EVENTS.FILL_REWEIGH && Boolean(a.is_supplement) !== Boolean(b.is_supplement)) {
			return a.is_supplement ? 1 : -1
		}
		return String(a.source_id || '').localeCompare(String(b.source_id || ''))
	})

	return events
}

function replayBottleTimeline({ events = [], policy = { mode: 'shadow' }, useEffectivePolicy = false, initialHead = null, initialActiveCycle = null, preservedCycles = [] } = {}) {
	let head = initialHead ? JSON.parse(JSON.stringify(initialHead)) : null
	let activeCycle = initialActiveCycle ? JSON.parse(JSON.stringify(initialActiveCycle)) : null
	const cyclesById = new Map()
	for (const c of preservedCycles || []) {
		if (c?._id) cyclesById.set(c._id, JSON.parse(JSON.stringify(c)))
	}
	if (activeCycle?._id) cyclesById.set(activeCycle._id, activeCycle)
	const warnings = []
	const errors = []

	for (const event of events) {
		const effectivePolicy = useEffectivePolicy
			? store.resolveEffectivePolicy({ policy, head, event })
			: policy
		const plan = core.transition(head, activeCycle, event, effectivePolicy)
		if (!plan.ok) {
			errors.push({
				event_type: event.type,
				source_type: event.source_type,
				source_id: event.source_id,
				business_day: event.business_day,
				at: event.at,
				from_state: head?.state || '',
				code: plan.code,
				error_code: plan.error_code,
				msg: plan.msg
			})
			continue
		}
		if (Array.isArray(plan.warnings) && plan.warnings.length) {
			for (const w of plan.warnings) {
				warnings.push({ event_type: event.type, source_id: event.source_id, msg: w })
			}
		}
		if (plan.noop) {
			// Mirror online store behavior for retroactive web-backfill unload (exact targetCycleId match first, R4-02)
			if (plan.retroactiveUnload && plan.retroactiveUnloadEvidence) {
				const explicitId = text(plan.retroactiveUnloadTargetCycleId || head?.pending_missed_unload?.cycle_id)
				let target = explicitId ? cyclesById.get(explicitId) : null
				if (explicitId) {
					if (!core.matchRetroactiveUnloadCycle(target, event, explicitId)) target = null
				} else {
					target = head?.last_closed_cycle_id ? cyclesById.get(head.last_closed_cycle_id) : null
					if (!core.matchRetroactiveUnloadCycle(target, event)) target = null
				}
				if (target) {
					const merged = core.mergeRetroactiveUnload(target, plan.retroactiveUnloadEvidence, event.at)
					cyclesById.set(merged._id, merged)
					if (head && head.pending_missed_unload?.cycle_id === target._id) {
						head = { ...head, pending_missed_unload: null }
					}
				}
			}
			continue
		}
		if (plan.closeCycle) cyclesById.set(plan.closeCycle._id, plan.closeCycle)
		if (plan.patchCycle) cyclesById.set(plan.patchCycle._id, plan.patchCycle)
		if (plan.openCycle) cyclesById.set(plan.openCycle._id, plan.openCycle)
		head = plan.nextHead || head
		activeCycle = head?.active_cycle_id ? (cyclesById.get(head.active_cycle_id) || null) : null
	}

	const cycles = [...cyclesById.values()].sort((a, b) => Number(a.opened_at || 0) - Number(b.opened_at || 0))
	return {
		ok: errors.length === 0,
		head,
		activeCycle,
		cycles,
		warnings,
		errors,
		eventCount: events.length
	}
}

function monotonicMs() {
	return typeof process?.hrtime?.bigint === 'function'
		? Number(process.hrtime.bigint() / 1000000n)
		: Date.now()
}

function createTxDeadlineMs(budgetMs = 8000) {
	return monotonicMs() + Math.max(1000, Number(budgetMs || 8000))
}

function assertTxWithinBudget(deadlineMs, stage = '数据库事务') {
	if (Number(deadlineMs) > 0 && monotonicMs() >= Number(deadlineMs)) {
		throw Object.assign(
			new Error(`${stage}超出事务时间预算，已安全回滚`),
			{ code: 503, cycleCode: 503, error_code: 'BOTTLE_CYCLE_REPLAY_TIMEOUT' }
		)
	}
}

// Strict complete keyset-paginated reader inside tx (NEVER silently truncate or swallow malformed responses)
async function readAllCompleteInTx(tx, command, table, where = {}, { pageSize = 200, maxPages = 200, deadlineMs = Infinity } = {}) {
	const col = tx.collection(table)
	const rows = []
	let cursor = ''
	const hasWhere = where && (typeof where !== 'object' || where.constructor?.name !== 'Object' || Object.keys(where).length > 0)
	for (let page = 0; page < maxPages; page += 1) {
		if (monotonicMs() >= deadlineMs) {
			throw Object.assign(new Error(`单瓶重放读取 ${table} 超出事务时间预算，已安全回滚`), { code: 503, cycleCode: 503, error_code: 'BOTTLE_CYCLE_REPLAY_TIMEOUT' })
		}
		const query = cursor
			? (hasWhere ? command.and([where, { _id: command.gt(cursor) }]) : { _id: command.gt(cursor) })
			: (hasWhere ? where : {})
		const res = await col.where(query).orderBy('_id', 'asc').limit(pageSize).get()
		if (!Array.isArray(res?.data)) {
			throw Object.assign(new Error(`单瓶重放读取 ${table} 返回异常，已中止覆盖`), { code: 503, cycleCode: 503, error_code: 'BOTTLE_CYCLE_REPLAY_INCOMPLETE' })
		}
		if (!res.data.length) return rows
		for (const doc of res.data) {
			if (!doc?._id || (cursor && String(doc._id) <= cursor)) {
				throw Object.assign(new Error(`单瓶重放分页游标异常(${table})，已中止覆盖`), { code: 503, cycleCode: 503, error_code: 'BOTTLE_CYCLE_REPLAY_INCOMPLETE' })
			}
			cursor = String(doc._id)
			rows.push(doc)
		}
		if (res.data.length < pageSize) return rows
	}
	// Exact-boundary probe: if collection had exactly maxPages * pageSize rows, confirm no extra row exists instead of false-positive 503 (R5-08).
	if (monotonicMs() >= deadlineMs) {
		throw Object.assign(new Error(`单瓶重放读取 ${table} 超出事务时间预算，已安全回滚`), { code: 503, cycleCode: 503, error_code: 'BOTTLE_CYCLE_REPLAY_TIMEOUT' })
	}
	const probeQuery = hasWhere ? command.and([where, { _id: command.gt(cursor) }]) : { _id: command.gt(cursor) }
	const probeRes = await col.where(probeQuery).orderBy('_id', 'asc').limit(1).get()
	if (Array.isArray(probeRes?.data) && probeRes.data.length === 0) return rows
	throw Object.assign(new Error(`单瓶重放读取 ${table} 超出安全分页上限，拒绝截断覆盖`), { code: 503, cycleCode: 503, error_code: 'BOTTLE_CYCLE_REPLAY_INCOMPLETE' })
}

const SALE_REF_TABLE = 'crm_sale_bottle_refs'
const SALE_REF_CHECKPOINT = 'coverage_v1'
const saleRefHash = (value) => createHash('sha256').update(String(value)).digest('hex').slice(0, 32)
const saleRefKey = (no, id) => saleRefHash(no) + saleRefHash(id)
const firstDoc = (res) => (Array.isArray(res?.data) ? (res.data[0] || null) : (res?.data || null))

function saleMatchesBottleNos(sale, targetSet) {
	if (!sale || sale.biz_mode !== 'bottle') return false
	for (const field of ['out_items', 'back_items']) {
		const items = sale[field]
		if (!Array.isArray(items)) continue
		for (const row of items) {
			if (targetSet.has(normalizeBottleNo(row?.bottle_no))) return true
		}
	}
	return false
}

// Alipay Cloud silently drops matches on nested-array dot-path queries (`out_items.bottle_no` / `back_items.bottle_no`).
// Read via `crm_sale_bottle_refs` primary-key range when `coverage_v1` is ready, falling back only when the ref table is absent (e.g. legacy mocks).
async function readSalesByBottleNosInTx(tx, command, bottleNos = [], { deadlineMs = Infinity } = {}) {
	const normalized = [...new Set((bottleNos || []).map(normalizeBottleNo).filter(Boolean))]
	if (!normalized.length) return []
	const targetSet = new Set(normalized)

	let checkpoint = null
	try {
		checkpoint = firstDoc(await tx.collection(SALE_REF_TABLE).doc(SALE_REF_CHECKPOINT).get())
	} catch (_) {
		checkpoint = null
	}

	if (checkpoint?.phase === 'ready') {
		const refsCol = tx.collection(SALE_REF_TABLE)
		const saleIds = new Set()
		for (const no of normalized) {
			const prefix = saleRefHash(no)
			let cursor = prefix
			for (let page = 0; page < 250; page += 1) {
				if (monotonicMs() >= deadlineMs) {
					throw Object.assign(new Error('单瓶重放读取销售索引超出事务时间预算，已安全回滚'), { code: 503, cycleCode: 503, error_code: 'BOTTLE_CYCLE_REPLAY_TIMEOUT' })
				}
				const range = command.and([{ _id: command.gt(cursor) }, { _id: command.lt(`${prefix}g`) }])
				const res = await refsCol.where(range).orderBy('_id', 'asc').limit(100).get()
				if (!Array.isArray(res?.data)) {
					throw Object.assign(new Error('单瓶销售索引读取不完整，已中止覆盖'), { code: 503, cycleCode: 503, error_code: 'BOTTLE_CYCLE_REPLAY_INCOMPLETE' })
				}
				const links = res.data
				if (!links.length) break
				for (const link of links) {
					if (link.bottle_no !== no || !link.sale_id || link._id !== saleRefKey(no, link.sale_id) || String(link._id) <= cursor) {
						throw Object.assign(new Error(`单瓶销售索引异常(${no})，请核查`), { code: 503, cycleCode: 503, error_code: 'BOTTLE_CYCLE_REPLAY_INCOMPLETE' })
					}
					cursor = String(link._id)
					saleIds.add(String(link.sale_id))
				}
				if (links.length < 100) break
				if (page === 249) {
					throw Object.assign(new Error(`单瓶销售索引(${no})超出安全分页上限`), { code: 503, cycleCode: 503, error_code: 'BOTTLE_CYCLE_REPLAY_INCOMPLETE' })
				}
			}
		}

		const idList = [...saleIds]
		const salesById = new Map()
		const saleCol = tx.collection('crm_sale_records')
		for (let i = 0; i < idList.length; i += 100) {
			if (monotonicMs() >= deadlineMs) {
				throw Object.assign(new Error('单瓶重放水合销售原单超出事务时间预算，已安全回滚'), { code: 503, cycleCode: 503, error_code: 'BOTTLE_CYCLE_REPLAY_TIMEOUT' })
			}
			const batch = idList.slice(i, i + 100)
			const res = await saleCol.where({ _id: command.in(batch) }).limit(batch.length).get()
			if (!Array.isArray(res?.data)) {
				throw Object.assign(new Error('单瓶销售原单读取不完整，已中止覆盖'), { code: 503, cycleCode: 503, error_code: 'BOTTLE_CYCLE_REPLAY_INCOMPLETE' })
			}
			const rows = [...res.data]
			if (rows.length !== batch.length) {
				const loaded = new Set(rows.map(r => String(r._id)))
				for (const missingId of batch.filter(id => !loaded.has(id))) {
					const single = firstDoc(await saleCol.doc(missingId).get())
					if (single) rows.push(single)
				}
			}
			for (const row of rows) {
				if (saleMatchesBottleNos(row, targetSet)) salesById.set(String(row._id), row)
			}
		}
		return [...salesById.values()].sort((a, b) => (String(a._id) < String(b._id) ? -1 : (String(a._id) > String(b._id) ? 1 : 0)))
	}

	const expanded = []
	for (const no of normalized) {
		expanded.push(no)
		if (/^\d+$/.test(no)) expanded.push(Number(no))
	}
	const all = []
	const seen = new Set()
	for (let i = 0; i < normalized.length; i += 40) {
		const slice = normalized.slice(i, i + 40)
		const sliceExp = []
		for (const no of slice) {
			sliceExp.push(no)
			if (/^\d+$/.test(no)) sliceExp.push(Number(no))
		}
		const rows = await readAllCompleteInTx(
			tx,
			command,
			'crm_sale_records',
			command.and([
				{ biz_mode: 'bottle' },
				command.or([{ 'out_items.bottle_no': command.in(sliceExp) }, { 'back_items.bottle_no': command.in(sliceExp) }])
			]),
			{ deadlineMs }
		)
		for (const row of rows) {
			const id = String(row?._id || '')
			if (id && seen.has(id)) continue
			if (id) seen.add(id)
			if (saleMatchesBottleNos(row, targetSet)) all.push(row)
		}
	}
	return all
}

function canonicalCycleFingerprint(cycle) {
	if (!cycle) return ''
	const copy = { ...cycle }
	delete copy.revision
	delete copy.updated_at
	return core.canonicalJson(copy)
}

async function rebuildBottleCycleInTx(tx, command, bottle, { policy = null, nowMs = Date.now(), preserveBootstrap = true, txBudgetMs = 8000, deadlineMs: outerDeadlineMs = 0 } = {}) {
	const deadlineMs = Number(outerDeadlineMs) > 0
		? Number(outerDeadlineMs)
		: (monotonicMs() + Math.max(1000, Number(txBudgetMs || 8000)))
	const checkBudget = (stage) => {
		if (monotonicMs() >= deadlineMs) {
			throw Object.assign(new Error(`单瓶重放在「${stage}」阶段超出事务时间预算，已安全回滚`), { code: 503, cycleCode: 503, error_code: 'BOTTLE_CYCLE_REPLAY_TIMEOUT' })
		}
	}
	const resolvedPolicy = policy ? core.normalizePolicy(policy) : await store.readPolicy(tx)
	if (resolvedPolicy.enabled === false) return { ok: true, disabled: true, head: null, cycles: [] }
	const bottleId = text(bottle?._id)
	const bottleNo = normalizeBottleNo(bottle?.bottle_no)
	if (!bottleId || !bottleNo) {
		throw Object.assign(new Error('单瓶重放缺少有效钢瓶档案'), { code: 400, cycleCode: 400, error_code: 'BOTTLE_CYCLE_INVALID_BOTTLE' })
	}

	const nums = /^\d+$/.test(bottleNo) ? [bottleNo, Number(bottleNo)] : [bottleNo]

	// Strictly sequential per-bottle indexed & complete-paginated reads under transaction time budget (P0-08)
	const existingHead = await store.readBottleHead(tx, bottleId)
	const existingCycles = await readAllCompleteInTx(tx, command, store.COLLECTIONS.CYCLES, { bottle_id: bottleId }, { deadlineMs })
	const returnReweighs = await readAllCompleteInTx(tx, command, 'crm_return_reweighs', { bottle_no: command.in(nums) }, { deadlineMs })
	const fillings = await readAllCompleteInTx(tx, command, 'crm_fillings', { bottle_no: command.in(nums) }, { deadlineMs })
	const cargoBatches = await readAllCompleteInTx(
		tx,
		command,
		'crm_vehicle_cargo_batches',
		command.or([{ 'bottles.id': bottleId }, { 'bottles.no': command.in(nums) }]),
		{ deadlineMs }
	)
	const sales = await readSalesByBottleNosInTx(tx, command, [bottleNo], { deadlineMs })

	// Restore latest authoritative anchor (admin_reset / legacy_bootstrap) strictly from immutable anchor_snapshot (P0-01)
	const sortedExisting = [...existingCycles].sort((a, b) => Number(a.opened_at || 0) - Number(b.opened_at || 0))
	let anchorIndex = -1
	for (let i = sortedExisting.length - 1; i >= 0; i -= 1) {
		if (sortedExisting[i].origin === 'admin_reset' || sortedExisting[i].origin === 'legacy_bootstrap') {
			anchorIndex = i
			break
		}
	}

	let initialHead = null
	let initialActiveCycle = null
	let preservedCycles = []
	let sinceAt = 0
	let anchorEventKeySet = new Set()
	if (anchorIndex >= 0) {
		const anchor = sortedExisting[anchorIndex]
		preservedCycles = sortedExisting.slice(0, anchorIndex)
		const restored = core.restoreCycleFromAnchor(anchor, {
			bottleId,
			bottleNo,
			existingRevision: Number(existingHead?.revision || 1)
		})
		sinceAt = restored.sinceAt
		anchorEventKeySet = new Set(restored.anchorEventKeys || [])
		if (restored.closedOnly && restored.preservedAnchor) {
			preservedCycles.push(restored.preservedAnchor)
		}
		initialActiveCycle = restored.initialActiveCycle
		initialHead = restored.initialHead
	}

	const rawEvents = extractBottleTimelineEvents({ bottle, returnReweighs, fillings, cargoBatches, sales, sinceAt })
	const events = anchorEventKeySet.size
		? rawEvents.filter(ev => !anchorEventKeySet.has(core.eventIdempotencyKey(ev)))
		: rawEvents
	// Replay with real effective policy per event so enforced post-cutoff edits/deletes cannot bypass cross-truck or transition rules (P0-02)
	const replayed = replayBottleTimeline({
		events,
		policy: resolvedPolicy,
		useEffectivePolicy: true,
		initialHead,
		initialActiveCycle,
		preservedCycles
	})

	if (!replayed.ok) {
		const firstErr = replayed.errors[0] || {}
		const errCode = Number(firstErr.code) || 422
		throw Object.assign(
			new Error(`单瓶(${bottleNo})闭环重放校验失败：${firstErr.msg || '状态冲突'}`),
			{ code: errCode, cycleCode: errCode, error_code: firstErr.error_code || 'BOTTLE_CYCLE_REPLAY_FAILED', details: replayed.errors }
		)
	}

	let nextHead = replayed.head
	if (nextHead) {
		const prevRev = Number(existingHead?.revision || 0)
		nextHead.revision = prevRev + 1
		nextHead.updated_at = Math.max(Number(nextHead.updated_at || 0), nowMs)
		if (preserveBootstrap && existingHead?.bootstrap_complete && nextHead.state) {
			nextHead.bootstrap_complete = true
		}
	}

	const existingById = new Map(existingCycles.map(c => [c._id, c]))
	const rebuiltById = new Map(replayed.cycles.map(c => [c._id, c]))

	// 1. Remove cycles whose source records were genuinely deleted using revision CAS (P0-08)
	let removedCycleCount = 0
	for (const old of existingCycles) {
		if (!rebuiltById.has(old._id)) {
			checkBudget('删除废弃轮次')
			await store.deleteWithRevision(tx, store.COLLECTIONS.CYCLES, old._id, old.revision)
			removedCycleCount += 1
		}
	}
	// 2. Only update cycles that actually changed (deterministic canonicalJson diff + revision CAS)
	let updatedCycleCount = 0
	for (const cyc of replayed.cycles) {
		const old = existingById.get(cyc._id)
		if (old) {
			if (canonicalCycleFingerprint(old) === canonicalCycleFingerprint(cyc)) continue
			checkBudget('更新变更轮次')
			cyc.revision = Number(old.revision || 0) + 1
			await store.updateWithRevision(tx, store.COLLECTIONS.CYCLES, cyc._id, old.revision, cyc, command)
			updatedCycleCount += 1
		} else {
			checkBudget('写入新轮次')
			await tx.collection(store.COLLECTIONS.CYCLES).add(cyc)
			updatedCycleCount += 1
		}
	}
	// 3. Upsert or remove head with optimistic revision CAS
	checkBudget('更新闭环头表')
	const headDocId = bottleHeadId(bottleId)
	if (nextHead) {
		if (existingHead) {
			await store.updateWithRevision(tx, store.COLLECTIONS.HEADS, headDocId, existingHead.revision, nextHead, command)
		} else {
			await tx.collection(store.COLLECTIONS.HEADS).add(nextHead)
		}
	} else if (existingHead) {
		await store.deleteWithRevision(tx, store.COLLECTIONS.HEADS, headDocId, existingHead.revision)
	}

	return {
		ok: true,
		head: nextHead,
		cycles: replayed.cycles,
		removedCycleCount,
		updatedCycleCount,
		eventCount: events.length
	}
}

function latestInventoryFill(rows) {
	let latest = null
	for (const row of rows) {
		if (!isInventoryLinkedFilling(row)) continue
		const delta = parseTimestamp(row) - parseTimestamp(latest)
		if (!latest || delta > 0 || (delta === 0 && text(row._id) > text(latest._id))) latest = row
	}
	return latest
}

function isActiveBottle(b) {
	return b && b.is_active !== false && !['scrapped', 'lost'].includes(b.status)
}

function planStockBootstrap({
	duplicateNos = new Set(),
	bottles = [],
	vehicleHeads = [],
	vehicleClaims = [],
	vehiclesById = new Map(),
	returnHeads = [],
	returnReweighs = [],
	fillings = [],
	sales = [],
	cargoBatches = [],
	existingHeads = [],
	nowMs = Date.now()
} = {}) {
	const ready = []
	const conflicts = []
	const existingHeadByBottleId = new Map()
	for (const eh of existingHeads || []) {
		if (text(eh?.bottle_id)) existingHeadByBottleId.set(text(eh.bottle_id), eh)
	}

	const headVehiclesByBottle = new Map()
	for (const vh of vehicleHeads || []) {
		const vid = text(vh?._id)
		const plate = normalizeBottleNo(vehiclesById.get?.(vid)?.plate_no || vh?.plate || '')
		for (const row of vh?.bottles || []) {
			const bid = text(row?.id)
			if (!bid) continue
			if (!headVehiclesByBottle.has(bid)) headVehiclesByBottle.set(bid, [])
			headVehiclesByBottle.get(bid).push({ vehicleId: vid, plate, kind: text(row.kind || 'full'), saleId: text(row.saleId), fillingId: text(row.fillingId) })
		}
	}

	const claimByBottle = new Map()
	for (const claim of vehicleClaims || []) {
		if (text(claim?._id)) claimByBottle.set(text(claim._id), claim)
	}

	const returnRecordById = new Map()
	for (const rr of returnReweighs || []) {
		if (text(rr?._id)) returnRecordById.set(text(rr._id), rr)
	}
	const returnHeadByBottleNo = new Map()
	for (const rh of returnHeads || []) {
		const no = normalizeBottleNo(rh?.bottle_no || String(rh?._id || '').replace(/^ret_/, ''))
		if (no) returnHeadByBottleNo.set(no, rh)
	}

	const latestFillingByNo = new Map()
	for (const f of fillings || []) {
		if (!isInventoryLinkedFilling(f)) continue
		const no = normalizeBottleNo(f.bottle_no)
		if (!no) continue
		const prev = latestFillingByNo.get(no)
		latestFillingByNo.set(no, latestInventoryFill([prev, f]))
	}

	// Blocker 6.1: Track latest sale out/back & empty unload timestamps per bottle_no so consumed historical fillings are NEVER misclassified as AT_STATION_FULL!
	const latestPostFillConsumeAtByNo = new Map()
	const bumpConsume = (no, ts) => {
		if (!no || !(ts > 0)) return
		if ((latestPostFillConsumeAtByNo.get(no) || 0) < ts) latestPostFillConsumeAtByNo.set(no, ts)
	}
	const pendingDeferredByNo = new Map()
	for (const sale of sales || []) {
		if (!sale || sale.biz_mode !== 'bottle') continue
		const baseAt = parseTimestamp(sale)
		for (const row of sale.out_items || []) {
			const no = normalizeBottleNo(row?.bottle_no)
			bumpConsume(no, Math.round(toNumber(row?.weight_sampled_at || row?.added_at) || baseAt))
		}
		for (const row of sale.back_items || []) {
			const no = normalizeBottleNo(row?.bottle_no)
			bumpConsume(no, Math.round(toNumber(row?.station_back_weighed_at || row?.weight_sampled_at || row?.added_at) || baseAt))
			if (row?.deferred_back_weigh === true && !(toNumber(row?.station_back_gross) > 0)) {
				if (!no) continue
				if (!pendingDeferredByNo.has(no)) pendingDeferredByNo.set(no, [])
				pendingDeferredByNo.get(no).push({ sale, row })
			}
		}
	}
	for (const batch of cargoBatches || []) {
		if (!batch || batch.direction !== 'unload') continue
		const at = parseTimestamp(batch)
		for (const row of batch.bottles || []) {
			if (core.resolveBatchRowKind(batch, row, row?.id) === 'empty') bumpConsume(normalizeBottleNo(row?.no), physicalCargoTime(row, at))
		}
	}

	const day = bjtDay(nowMs)
	const active = (bottles || []).filter(isActiveBottle)
	const counts = new Map()
	for (const b of active) {
		const no = normalizeBottleNo(b.bottle_no)
		counts.set(no, (counts.get(no) || 0) + 1)
	}
	for (const bottle of active) {
		const bottleId = text(bottle._id)
		const bottleNo = normalizeBottleNo(bottle.bottle_no)
		if (!bottleId || !bottleNo || counts.get(bottleNo) !== 1 || duplicateNos.has(bottleNo)) {
			conflicts.push({ bottle_id: bottleId, bottle_no: bottleNo, reasons: [!bottleId || !bottleNo ? 'invalid_bottle_identity' : 'duplicate_bottle_no'] })
			continue
		}

		const truckEntries = headVehiclesByBottle.get(bottleId) || []
		const claim = claimByBottle.get(bottleId) || null
		const deferredList = pendingDeferredByNo.get(bottleNo) || []
		const retHead = returnHeadByBottleNo.get(bottleNo) || null
		const retRec = retHead?.record_id ? (returnRecordById.get(retHead.record_id) || null) : null
		const latestFill = latestFillingByNo.get(bottleNo) || null
		const latestFillAt = latestFill ? parseTimestamp(latestFill, 0) : 0
		const latestConsumeAt = latestPostFillConsumeAtByNo.get(bottleNo) || 0
		const latestFillIsUnconsumed = Boolean(latestFill) && !(latestConsumeAt > latestFillAt)
		const ownerId = text(bottle.current_customer_id)
		const ownerName = text(bottle.current_customer_name)

		const bottleConflicts = []
		if (truckEntries.length > 1) bottleConflicts.push('multi_truck_conflict')
		const truckEntry = truckEntries[0] || null
		if ((truckEntry && !claim) || (!truckEntry && claim) || (truckEntry && claim && text(claim.vehicleId) !== truckEntry.vehicleId)) {
			bottleConflicts.push('claim_head_mismatch')
		}
		if (truckEntry && claim && claim.kind && truckEntry.kind && text(claim.kind) !== text(truckEntry.kind)) {
			bottleConflicts.push('claim_kind_mismatch')
		}
		if (truckEntry && ownerId) {
			bottleConflicts.push('customer_vs_truck_conflict')
		}
		if (deferredList.length > 0) {
			// R5-03: Any bottle with an unweighed deferred back-weigh MUST enter conflicts and NEVER be marked ready/bootstrap_complete!
			bottleConflicts.push('pending_deferred_back_weigh')
			if (deferredList.length > 1) {
				bottleConflicts.push('deferred_sale_conflict')
			}
			if (ownerId && !truckEntry) {
				bottleConflicts.push('customer_vs_deferred_conflict')
			}
			if (truckEntry && truckEntry.kind !== 'empty') {
				bottleConflicts.push('truck_full_vs_deferred_conflict')
			}
			const deferredVid = text(deferredList[0].sale?.vehicle_id)
			if (truckEntry && deferredVid && deferredVid !== truckEntry.vehicleId) {
				bottleConflicts.push('deferred_vehicle_mismatch')
			}
		}
		if (retHead && retHead.consumed_filling_id && latestFill && latestFill._id !== retHead.consumed_filling_id && parseTimestamp(latestFill) > parseTimestamp(retRec)) {
			bottleConflicts.push('filling_basis_conflict')
		}

		if (bottleConflicts.length) {
			conflicts.push({
				bottle_id: bottleId,
				bottle_no: bottleNo,
				reasons: bottleConflicts,
				truckEntries,
				claim,
				ownerId
			})
			continue
		}

		let state = STATES.AT_STATION_UNLOADED
		let vehicleId = ''
		let plate = ''
		let customerId = ''
		let customerName = ''
		let fillingId = ''

		if (truckEntry) {
			state = truckEntry.kind === 'empty' ? STATES.ON_TRUCK_EMPTY : STATES.ON_TRUCK_FULL
			vehicleId = truckEntry.vehicleId
			plate = truckEntry.plate
			fillingId = truckEntry.fillingId || (state === STATES.ON_TRUCK_FULL && latestFillIsUnconsumed ? text(latestFill?._id) : '')
		} else if (ownerId) {
			state = STATES.AT_CUSTOMER
			customerId = ownerId
			customerName = ownerName
		} else if (retHead && !retHead.consumed_filling_id && retRec) {
			state = STATES.AT_STATION_WEIGHED_EMPTY
		} else if (latestFillIsUnconsumed && (bottle.status === 'filled' || (retHead && retHead.consumed_filling_id === latestFill._id))) {
			state = STATES.AT_STATION_FULL
			fillingId = text(latestFill._id)
		} else {
			state = STATES.AT_STATION_UNLOADED
		}

		const sourceId = `bootstrap_${day}_${bottleId}`
		const cycleId = deterministicCycleId(bottleId, 'legacy_bootstrap', sourceId)
		const cycle = {
			_id: cycleId,
			schema_version: core.CYCLE_ENGINE_VERSION,
			bottle_id: bottleId,
			bottle_no: bottleNo,
			tare_weight: roundKg(bottle.tare_weight),
			origin: 'legacy_bootstrap',
			previous_cycle_id: '',
			next_cycle_id: '',
			status: CYCLE_STATUS.OPEN,
			state,
			opened_at: nowMs,
			opened_day: day,
			first_fill_day: (state === STATES.AT_STATION_FULL || state === STATES.ON_TRUCK_FULL) && latestFillIsUnconsumed ? text(latestFill?.date).slice(0, 10) : '',
			closed_at: null,
			closed_day: '',
			report_day: day,
			close_reason: '',
			direct_resale_from: null,
			current_vehicle_id: vehicleId,
			current_plate: plate,
			current_customer_id: customerId,
			current_customer_name: customerName,
			return_reweigh: retRec && state === STATES.AT_STATION_WEIGHED_EMPTY ? {
				source_id: text(retRec._id),
				gross_weight: roundKg(retRec.gross_weight),
				tare_weight: roundKg(retRec.tare_weight ?? bottle.tare_weight),
				net_weight: roundKg(retRec.net_weight),
				channel: 'legacy_bootstrap',
				at: parseTimestamp(retRec, nowMs),
				business_day: text(retRec.date).slice(0, 10) || day
			} : null,
			return_reweigh_history: [],
			permit: null,
			fillings: (state === STATES.AT_STATION_FULL || state === STATES.ON_TRUCK_FULL) && latestFillIsUnconsumed && latestFill ? [{
				source_id: text(latestFill._id),
				gross_weight: roundKg(latestFill.weight_end ?? latestFill.reweigh?.gross_weight),
				pre_fill_gross: roundKg(latestFill.weight_start ?? latestFill.reweigh?.basis?.gross_weight),
				fill_weight: roundKg(latestFill.fill_weight),
				channel: 'legacy_bootstrap',
				business_day: text(latestFill.date).slice(0, 10) || day,
				at: parseTimestamp(latestFill, nowMs),
				is_supplement: false
			}] : [],
			loads: state === STATES.ON_TRUCK_FULL ? [{
				source_id: sourceId,
				vehicle_id: vehicleId,
				plate,
				filling_id: fillingId,
				channel: 'legacy_bootstrap',
				at: nowMs,
				business_day: day
			}] : [],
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
			event_keys: [`bootstrap:${sourceId}`],
			metrics: null,
			revision: 1,
			created_at: nowMs,
			updated_at: nowMs
		}
		cycle.metrics = core.computeCycleMetrics(cycle)
		cycle.anchor_snapshot = core.buildAnchorSnapshot(cycle)

		const existingHeadAtPlan = existingHeadByBottleId.get(bottleId) || null
		const head = {
			_id: bottleHeadId(bottleId),
			schema_version: core.CYCLE_ENGINE_VERSION,
			bottle_id: bottleId,
			bottle_no: bottleNo,
			state,
			active_cycle_id: cycleId,
			last_closed_cycle_id: '',
			vehicle_id: vehicleId,
			plate,
			customer_id: customerId,
			customer_name: customerName,
			filling_id: fillingId,
			bootstrap_complete: true,
			pending_missed_unload: null,
			state_entered_at: nowMs,
			last_event_type: 'legacy_bootstrap',
			last_event_key: `bootstrap:${sourceId}`,
			last_event_at: nowMs,
			revision: 1,
			updated_at: nowMs
		}
		const expected_source = {
			bottle_status: text(bottle.status),
			current_customer_id: ownerId,
			vehicle_id: truckEntry ? truckEntry.vehicleId : '',
			truck_kind: truckEntry ? truckEntry.kind : '',
			expected_head_revision: existingHeadAtPlan ? Number(existingHeadAtPlan.revision || 0) : null,
			expected_return_head_record_id: text(retHead?.record_id),
			expected_return_head_consumed_filling_id: text(retHead?.consumed_filling_id),
			expected_latest_filling_id: text(latestFill?._id)
		}

		ready.push({ bottle_id: bottleId, bottle_no: bottleNo, state, head, cycle, expected_source })
	}

	const byState = {}
	for (const item of ready) byState[item.state] = (byState[item.state] || 0) + 1
	return {
		ready,
		conflicts,
		summary: {
			total_active_bottles: ready.length + conflicts.length,
			ready_count: ready.length,
			conflict_count: conflicts.length,
			by_state: byState
		}
	}
}

// Idempotent transactional stock bootstrap executor: verifies full source snapshot freshness (R5-03), enforces shared tx deadline (R5-08), preserves verified & admin-closed heads.
async function applyStockBootstrapBatchInTx(tx, command, readyItems = [], { upgradeShadow = true, nowMs = Date.now(), deadlineMs = 0 } = {}) {
	const created = []
	const upgraded = []
	const skipped = []
	const staleSkipped = []
	const headIds = readyItems.map(item => item.head._id)
	assertTxWithinBudget(deadlineMs, '存量接管读取头表')
	const existingHeads = await store.readDocsByIds(tx, store.COLLECTIONS.HEADS, headIds, command)
	const firstRow = res => (Array.isArray(res?.data) ? res.data[0] : res?.data) || null
	for (const item of readyItems) {
		assertTxWithinBudget(deadlineMs, `存量接管校验(${item.bottle_no})`)
		const existingHead = existingHeads.get(item.head._id) || null
		// Never auto-overwrite verified heads or explicit admin_reset(closed_only) heads!
		if (existingHead) {
			if (existingHead.bootstrap_complete === true || !upgradeShadow) {
				skipped.push({ bottle_id: item.bottle_id, bottle_no: item.bottle_no, reason: 'already_exists' })
				continue
			}
			if (existingHead.last_event_type === 'admin_reset' && !existingHead.state) {
				skipped.push({ bottle_id: item.bottle_id, bottle_no: item.bottle_no, reason: 'admin_closed_preserved' })
				continue
			}
		}
		// R5-03: Verify full plan freshness inside tx (head rev, bottle status, customer, vehicle claim, return-reweigh state, latest filling) so concurrent writes NEVER get overwritten!
		if (item.expected_source) {
			const liveHeadRev = existingHead ? Number(existingHead.revision || 0) : null
			if (item.expected_source.expected_head_revision !== liveHeadRev) {
				staleSkipped.push({ bottle_id: item.bottle_id, bottle_no: item.bottle_no, reason: 'head_changed_since_plan' })
				continue
			}
			const liveBottle = firstRow(await tx.collection('crm_bottles').doc(item.bottle_id).get())
			if (!isActiveBottle(liveBottle) || normalizeBottleNo(liveBottle.bottle_no) !== item.bottle_no) {
				staleSkipped.push({ bottle_id: item.bottle_id, bottle_no: item.bottle_no, reason: 'bottle_unavailable_since_plan' })
				continue
			}
			if (text(liveBottle.status) !== text(item.expected_source.bottle_status)) {
				staleSkipped.push({ bottle_id: item.bottle_id, bottle_no: item.bottle_no, reason: 'bottle_status_changed_since_plan' })
				continue
			}
			if (text(liveBottle.current_customer_id) !== text(item.expected_source.current_customer_id)) {
				staleSkipped.push({ bottle_id: item.bottle_id, bottle_no: item.bottle_no, reason: 'customer_changed_since_plan' })
				continue
			}
			const liveClaim = firstRow(await tx.collection('crm_vehicle_cargo_bottles').doc(item.bottle_id).get())
			if (text(liveClaim?.vehicleId) !== text(item.expected_source.vehicle_id) || (liveClaim && item.expected_source.truck_kind && text(liveClaim.kind || 'full') !== text(item.expected_source.truck_kind))) {
				staleSkipped.push({ bottle_id: item.bottle_id, bottle_no: item.bottle_no, reason: 'truck_claim_changed_since_plan' })
				continue
			}
			const nums = /^\d+$/.test(item.bottle_no) ? [item.bottle_no, Number(item.bottle_no)] : [item.bottle_no]
			const liveRetRes = await tx.collection('crm_return_reweigh_state').where({ bottle_no: command.in(nums) }).limit(2).get()
			const liveRetHead = Array.isArray(liveRetRes?.data) ? (liveRetRes.data[0] || null) : null
			if (text(liveRetHead?.record_id) !== text(item.expected_source.expected_return_head_record_id)
				|| text(liveRetHead?.consumed_filling_id) !== text(item.expected_source.expected_return_head_consumed_filling_id)) {
				staleSkipped.push({ bottle_id: item.bottle_id, bottle_no: item.bottle_no, reason: 'return_reweigh_changed_since_plan' })
				continue
			}
			const liveFills = await readAllCompleteInTx(tx, command, 'crm_fillings', { bottle_no: command.in(nums) }, { deadlineMs: deadlineMs || Infinity })
			const liveLatestFillId = text(latestInventoryFill(liveFills)?._id)
			if (liveLatestFillId !== text(item.expected_source.expected_latest_filling_id)) {
				staleSkipped.push({ bottle_id: item.bottle_id, bottle_no: item.bottle_no, reason: 'filling_changed_since_plan' })
				continue
			}
		}
		if (existingHead) {
			// Upgrade unverified shadow head atomically into a verified bootstrap anchor
			let prevCycleId = text(existingHead.last_closed_cycle_id)
			if (existingHead.active_cycle_id) {
				const shadowActive = await store.readActiveCycle(tx, existingHead)
				if (shadowActive && shadowActive.status === CYCLE_STATUS.OPEN) {
					const closedShadow = {
						...shadowActive,
						status: CYCLE_STATUS.ADMIN_CLOSED,
						close_reason: 'upgraded_by_stock_bootstrap',
						closed_at: nowMs,
						closed_day: bjtDay(nowMs),
						next_cycle_id: item.cycle._id,
						revision: Number(shadowActive.revision || 0) + 1,
						updated_at: Math.max(Number(shadowActive.updated_at || 0), nowMs)
					}
					closedShadow.metrics = core.computeCycleMetrics(closedShadow)
					await store.updateWithRevision(tx, store.COLLECTIONS.CYCLES, closedShadow._id, shadowActive.revision, closedShadow, command)
				}
				prevCycleId = existingHead.active_cycle_id
			}
			const nextCycle = {
				...item.cycle,
				previous_cycle_id: prevCycleId
			}
			nextCycle.anchor_snapshot = core.buildAnchorSnapshot(nextCycle)
			const nextHead = {
				...item.head,
				last_closed_cycle_id: prevCycleId,
				revision: Number(existingHead.revision || 0) + 1,
				updated_at: Math.max(Number(existingHead.updated_at || 0), nowMs)
			}
			await tx.collection(store.COLLECTIONS.CYCLES).add(nextCycle)
			await store.updateWithRevision(tx, store.COLLECTIONS.HEADS, nextHead._id, existingHead.revision, nextHead, command)
			upgraded.push({ bottle_id: item.bottle_id, bottle_no: item.bottle_no, state: item.state, cycle_id: nextCycle._id })
			continue
		}
		await tx.collection(store.COLLECTIONS.CYCLES).add(item.cycle)
		await tx.collection(store.COLLECTIONS.HEADS).add(item.head)
		created.push({ bottle_id: item.bottle_id, bottle_no: item.bottle_no, state: item.state, cycle_id: item.cycle._id })
	}
	return { created, upgraded, skipped, staleSkipped }
}

module.exports = {
	STAGE_ORDER,
	monotonicMs,
	createTxDeadlineMs,
	assertTxWithinBudget,
	extractBottleTimelineEvents,
	replayBottleTimeline,
	readAllCompleteInTx,
	readSalesByBottleNosInTx,
	rebuildBottleCycleInTx,
	isActiveBottle,
	planStockBootstrap,
	applyStockBootstrapBatchInTx
}
