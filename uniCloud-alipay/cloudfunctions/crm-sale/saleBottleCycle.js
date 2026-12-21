'use strict'

const bottleCycleStore = require('./bottleCycleStoreLocal')
const bottleCycleReplay = require('./bottleCycleReplayLocal')
const { EVENTS, CHANNELS, normalizeBottleNo, bjtDay } = bottleCycleStore.core

function text(value) {
	return value == null ? '' : String(value).trim()
}

function toNumber(value) {
	if (value === '' || value == null || typeof value === 'boolean') return null
	const n = Number(value)
	return Number.isFinite(n) ? n : null
}

function addedRows(before, after, field) {
	const prior = new Set((before?.[field] || []).map(row => normalizeBottleNo(row?.bottle_no)).filter(Boolean))
	return (after?.[field] || []).filter(row => {
		const no = normalizeBottleNo(row?.bottle_no)
		return Boolean(no) && !prior.has(no)
	})
}

function removedBottleNos(before, after, field) {
	if (!before) return []
	const next = new Set((after?.[field] || []).map(row => normalizeBottleNo(row?.bottle_no)).filter(Boolean))
	const removed = []
	for (const row of before[field] || []) {
		const no = normalizeBottleNo(row?.bottle_no)
		if (no && !next.has(no)) removed.push(no)
	}
	return removed
}

function changedWeightRows(before, after, field) {
	if (!before) return []
	const beforeByNo = new Map()
	for (const row of before[field] || []) {
		const no = normalizeBottleNo(row?.bottle_no)
		if (no) beforeByNo.set(no, row)
	}
	return (after?.[field] || []).filter(row => {
		const no = normalizeBottleNo(row?.bottle_no)
		const prev = no ? beforeByNo.get(no) : null
		if (!prev) return false
		return toNumber(prev.gross) !== toNumber(row.gross) || toNumber(prev.net) !== toNumber(row.net)
	})
}

function hasStructuralSaleChange(before, after) {
	if (!before) return false
	if (!after) return true
	if (before.biz_mode !== after.biz_mode) return true
	if (removedBottleNos(before, after, 'out_items').length > 0) return true
	if (removedBottleNos(before, after, 'back_items').length > 0) return true
	const sameCust = text(before.customer_id) === text(after.customer_id)
		&& text(before.delivery_customer_id || before.customer_id) === text(after.delivery_customer_id || after.customer_id)
	const sameVeh = text(before.vehicle_id) === text(after.vehicle_id)
		&& normalizeBottleNo(before.car_no) === normalizeBottleNo(after.car_no)
	const sameDate = text(before.date).slice(0, 10) === text(after.date).slice(0, 10)
	return !(sameCust && sameVeh && sameDate)
}

function outChannel(row, fromPda) {
	return bottleCycleStore.core.resolveSaleChannel(row, 'sale_out', { fromPda })
}

function backChannel(row, fromPda) {
	return bottleCycleStore.core.resolveSaleChannel(row, 'sale_back', { fromPda })
}

// Strict identity resolution (P0-01): ALWAYS resolve uniquely by bottle_no and reject mismatched caller bottle_id.
async function resolveBottleArchiveStrict(tx, command, row) {
	const no = normalizeBottleNo(row?.bottle_no)
	if (!no) return { ok: false, archive: null, mismatch: false, msg: '缺少钢瓶瓶号' }
	const nums = /^\d+$/.test(no) ? [no, Number(no)] : [no]
	const res = await tx.collection('crm_bottles')
		.where({ bottle_no: command.in(nums) })
		.field({ _id: true, bottle_no: true, tare_weight: true })
		.limit(2)
		.get()
	const list = Array.isArray(res?.data) ? res.data : []
	if (list.length > 1) {
		return { ok: false, archive: null, mismatch: true, msg: `${no} 存在重复钢瓶档案，请先合并后再保存` }
	}
	const archive = list[0] || null
	const inputId = text(row?.bottle_id)
	if (!archive) {
		if (inputId) {
			return { ok: false, archive: null, mismatch: true, msg: `${no} 与传入瓶档 ID(${inputId}) 不匹配或瓶档不存在` }
		}
		return { ok: false, archive: null, mismatch: false, msg: `${no} 缺少有效钢瓶档案` }
	}
	if (inputId && inputId !== archive._id) {
		return { ok: false, archive: null, mismatch: true, msg: `${no} 传入瓶档 ID(${inputId}) 与实际瓶档(${archive._id})不一致，已拒绝写入` }
	}
	return { ok: true, archive, mismatch: false, msg: '' }
}

async function resolveArchiveByBottleNo(tx, command, no) {
	const cleanNo = normalizeBottleNo(no)
	if (!cleanNo) return { archive: null, count: 0 }
	const nums = /^\d+$/.test(cleanNo) ? [cleanNo, Number(cleanNo)] : [cleanNo]
	const res = await tx.collection('crm_bottles')
		.where({ bottle_no: command.in(nums) })
		.field({ _id: true, bottle_no: true, tare_weight: true })
		.limit(2)
		.get()
	const list = Array.isArray(res?.data) ? res.data : []
	return { archive: list.length === 1 ? list[0] : null, count: list.length }
}

async function applySaleCycleInTx(tx, command, before, after, saleId, { fromPda = false, operatorId = '', operatorName = '', fleetBackfillResult = null, nowMs = Date.now(), deadlineMs = 0 } = {}) {
	const policy = await bottleCycleStore.readPolicy(tx)
	if (after?.biz_mode === 'bottle') {
		const vehicle = { vehicle_id: text(after.vehicle_id), plate: normalizeBottleNo(after.car_no) }
		const changedVehicle = before && (text(before.vehicle_id) !== vehicle.vehicle_id || normalizeBottleNo(before.car_no) !== vehicle.plate)
		const prior = new Set((before?.out_items || []).map(row => normalizeBottleNo(row.bottle_no)))
		for (const field of ['out_items', 'back_items']) {
			for (const row of after[field] || []) {
				const { archive, mismatch, msg } = await resolveBottleArchiveStrict(tx, command, row)
				if (mismatch) throw Object.assign(new Error(msg), { code: 422, cycleCode: 422, permanent: true })
				if (policy.enabled || field !== 'out_items' || !archive) continue
				if (prior.has(normalizeBottleNo(row.bottle_no))) {
					if (!changedVehicle) continue
					const original = await bottleCycleStore.findCycleBySourceInTx(tx, archive._id, EVENTS.SALE_OUT, saleId)
					if (original && (original.origin === 'direct_resale_on_truck' || original.loads?.length || original.origin === 'legacy_bootstrap') &&
						bottleCycleStore.core.vehiclesConflict(original.sale_out, vehicle)) {
						throw Object.assign(new Error('原车上的销售不能跨车改单'), { cycleCode: 422 })
					}
				}
				await bottleCycleStore.enforceCrossTruckHardGuardInTx(tx, {
					type: EVENTS.SALE_OUT, bottle_id: archive._id, bottle_no: archive.bottle_no, ...vehicle
				})
			}
		}
	}
	if (!policy.enabled) return []

	// Structural deletion or structural update (delete sale / remove bottle / swap bottle / change customer/vehicle/date):
	// Deterministically replay every affected bottle from authoritative post-mutation source docs inside this tx (P0-02/P0-03/R4-03/R4-08).
	if (before && (before.biz_mode === 'bottle' || after?.biz_mode === 'bottle') && hasStructuralSaleChange(before, after)) {
		const affectedNos = new Set()
		for (const doc of [before, after]) {
			if (!doc || doc.biz_mode !== 'bottle') continue
			for (const row of [...(doc.out_items || []), ...(doc.back_items || [])]) {
				const no = normalizeBottleNo(row?.bottle_no)
				if (no) affectedNos.add(no)
			}
		}
		const results = []
		for (const no of affectedNos) {
			const resolved = await resolveArchiveByBottleNo(tx, command, no)
			if (resolved.count > 1) {
				throw Object.assign(new Error(`钢瓶 ${no} 存在重复档案，禁止跳过闭环重放`), { code: 409, cycleCode: 409, permanent: true })
			}
			if (!resolved.archive) {
				const headRes = await tx.collection(bottleCycleStore.COLLECTIONS.HEADS).where({ bottle_no: no }).limit(1).get()
				if ((headRes?.data || []).length > 0) {
					throw Object.assign(new Error(`钢瓶 ${no} 存在闭环头表但缺少钢瓶档案，已中止并回滚`), { code: 409, cycleCode: 409, permanent: true })
				}
				continue
			}
			results.push(await bottleCycleReplay.rebuildBottleCycleInTx(tx, command, resolved.archive, { policy, nowMs, deadlineMs }))
		}
		return results
	}

	if (!after || after.biz_mode !== 'bottle') return []
	const outAdded = addedRows(before, after, 'out_items')
	const backAdded = addedRows(before, after, 'back_items')
	const outEdited = changedWeightRows(before, after, 'out_items')
	const backEdited = changedWeightRows(before, after, 'back_items')
	if (!outAdded.length && !backAdded.length && !outEdited.length && !backEdited.length) return []

	const resolvedSaleId = text(saleId || after._id || before?._id)
	if (!resolvedSaleId) return []

	const proxyOriginNos = new Set((after.pilot_return_origins || []).map(item => normalizeBottleNo(item?.bottle_no)).filter(Boolean))
	const labelFillingByNo = new Map()
	for (const proof of after.mobile_filling_label_sources || []) {
		const no = normalizeBottleNo(proof?.bottle_no)
		if (no && text(proof?.filling_id)) labelFillingByNo.set(no, text(proof.filling_id))
	}

	const actorId = text(operatorId || after.updated_by || after.created_by)
	const actorName = text(operatorName || after.updated_by_name || after.created_by_name || actorId)
	const customerId = text(after.customer_id)
	const deliveryCustomerId = text(after.delivery_customer_id || after.customer_id)
	const customerName = text(after.delivery_customer_name || after.customer_name)
	const vehicleId = text(after.vehicle_id || fleetBackfillResult?.vehicleId)
	const plate = normalizeBottleNo(after.car_no || fleetBackfillResult?.plate)
	const saleDay = text(after.date).slice(0, 10) || bjtDay(nowMs)
	const baseAt = Number(after.updated_at || after.created_at || nowMs) || nowMs

	const events = []

	// If fleetBackfill auto-created a load batch in this tx, emit TRUCK_LOAD before SALE_OUT (P0-05)
	const backfillBatches = Array.isArray(fleetBackfillResult?.addedBatches) ? fleetBackfillResult.addedBatches : []
	for (const batch of backfillBatches) {
		if (batch.direction !== 'load') continue
		for (const row of batch.bottles || []) {
			events.push({
				type: EVENTS.TRUCK_LOAD,
				bottle_id: text(row.id),
				bottle_no: normalizeBottleNo(row.no),
				vehicle_id: text(batch.vehicleId),
				plate: normalizeBottleNo(batch.plate),
				filling_id: text(row.fillingId),
				source_type: 'vehicle_cargo',
				source_id: text(batch._id),
				channel: CHANNELS.WEB_MANUAL,
				operator_id: actorId,
				operator_name: actorName,
				business_day: saleDay,
				at: Number(batch.at || baseAt) - 1
			})
		}
	}

	for (const [isCorrection, list] of [[false, outAdded], [true, outEdited]]) for (const row of list) {
		const no = normalizeBottleNo(row.bottle_no)
		const resolved = await resolveBottleArchiveStrict(tx, command, row)
		if (resolved.mismatch) {
			throw Object.assign(new Error(resolved.msg), { code: 422, cycleCode: 422, permanent: true })
		}
		const archive = resolved.archive
		const bottleId = text(archive?._id)
		if (!bottleId) {
			if (policy.mode === 'enforced') {
				throw Object.assign(new Error(`${no} 缺少有效钢瓶档案，无法写入闭环出瓶`), { code: 422, cycleCode: 422, permanent: true })
			}
			continue
		}
		const gross = toNumber(row.gross)
		const tare = toNumber(row.tare) ?? toNumber(archive?.tare_weight)
		const net = toNumber(row.net)
		const effectiveGross = gross != null && gross > 0 ? gross : (tare != null && net != null && tare + net > 0 ? tare + net : null)
		if (!(effectiveGross > 0)) {
			if (policy.mode === 'enforced') {
				throw Object.assign(new Error(`${no} 缺少有效出瓶毛重，无法写入闭环`), { code: 422, cycleCode: 422, permanent: true })
			}
			continue
		}
		const channel = isCorrection ? CHANNELS.WEB_MANUAL : outChannel(row, fromPda)
		events.push({
			type: EVENTS.SALE_OUT,
			bottle_id: bottleId,
			bottle_no: no,
			tare_weight: tare,
			gross_weight: effectiveGross,
			net_weight: net,
			customer_id: customerId,
			delivery_customer_id: deliveryCustomerId,
			customer_name: customerName,
			vehicle_id: vehicleId,
			plate,
			filling_id: text(row.filling_id || labelFillingByNo.get(no)),
			label_token: text(row.filling_label_token),
			channel,
			allow_manual_bypass: !isCorrection && channel === CHANNELS.WEB_MANUAL,
			device_id: isCorrection ? '' : text(row.scale_device_id),
			operator_id: actorId,
			operator_name: actorName,
			source_type: 'sale',
			source_id: resolvedSaleId,
			...(isCorrection ? { is_correction: true, correction_id: String(after.updated_at || nowMs) } : {}),
			business_day: saleDay,
			at: Number(isCorrection ? (after.updated_at || nowMs) : (row.weight_sampled_at || row.added_at || baseAt)) || nowMs
		})
	}

	const autoUnloadedSaleBack = backfillBatches.some(b => b.direction === 'unload')
	for (const [isCorrection, list] of [[false, backAdded], [true, backEdited]]) for (const row of list) {
		const no = normalizeBottleNo(row.bottle_no)
		const resolved = await resolveBottleArchiveStrict(tx, command, row)
		if (resolved.mismatch) {
			throw Object.assign(new Error(resolved.msg), { code: 422, cycleCode: 422, permanent: true })
		}
		const archive = resolved.archive
		const bottleId = text(archive?._id)
		if (!bottleId) {
			if (policy.mode === 'enforced') {
				throw Object.assign(new Error(`${no} 缺少有效钢瓶档案，无法写入闭环回瓶`), { code: 422, cycleCode: 422, permanent: true })
			}
			continue
		}
		const channel = isCorrection ? CHANNELS.WEB_MANUAL : backChannel(row, fromPda)
		const deferred = !isCorrection && (row.deferred_back_weigh === true || channel === CHANNELS.PDA_DEFERRED_SCAN)
		const gross = toNumber(row.gross)
		const tare = toNumber(row.tare) ?? toNumber(archive?.tare_weight)
		const net = toNumber(row.net)
		const effectiveGross = deferred
			? null
			: (gross != null && gross > 0 ? gross : (tare != null && net != null && tare + net > 0 ? tare + net : null))
		if (!deferred && !(effectiveGross > 0)) {
			if (policy.mode === 'enforced') {
				throw Object.assign(new Error(`${no} 缺少有效回瓶毛重，无法写入闭环`), { code: 422, cycleCode: 422, permanent: true })
			}
			continue
		}
		events.push({
			type: EVENTS.SALE_BACK,
			bottle_id: bottleId,
			bottle_no: no,
			tare_weight: tare,
			gross_weight: effectiveGross,
			net_weight: deferred ? null : net,
			deferred,
			customer_id: customerId,
			delivery_customer_id: deliveryCustomerId,
			customer_name: customerName,
			is_billing_proxy_return: proxyOriginNos.has(no),
			vehicle_id: vehicleId,
			plate,
			no_truck: !autoUnloadedSaleBack && channel === CHANNELS.WEB_MANUAL && !vehicleId && !plate,
			channel,
			allow_manual_bypass: !isCorrection && channel === CHANNELS.WEB_MANUAL,
			device_id: isCorrection ? '' : text(row.scale_device_id),
			operator_id: actorId,
			operator_name: actorName,
			source_type: 'sale',
			source_id: resolvedSaleId,
			...(isCorrection ? { is_correction: true, correction_id: String(after.updated_at || nowMs) } : {}),
			business_day: saleDay,
			at: Number(isCorrection ? (after.updated_at || nowMs) : (row.weight_sampled_at || row.added_at || baseAt)) || nowMs
		})
	}

	// If fleetBackfill auto-unloaded returned empties in this tx, emit TRUCK_UNLOAD_EMPTY after SALE_BACK (P0-05)
	for (const batch of backfillBatches) {
		if (batch.direction !== 'unload') continue
		for (const row of batch.bottles || []) {
			events.push({
				type: EVENTS.TRUCK_UNLOAD_EMPTY,
				bottle_id: text(row.id),
				bottle_no: normalizeBottleNo(row.no),
				vehicle_id: text(batch.vehicleId),
				plate: normalizeBottleNo(batch.plate),
				source_type: 'vehicle_cargo',
				source_id: text(batch._id),
				channel: CHANNELS.WEB_MANUAL,
				operator_id: actorId,
				operator_name: actorName,
				business_day: saleDay,
				at: Number(batch.at || baseAt) + 1
			})
		}
	}

	if (!events.length) return []
	return bottleCycleStore.applyEventsInTx(tx, events, { policy, command })
}

async function applyDeferredBackWeighCycleInTx(tx, command, sale, weighedRows = [], op = {}, actor = {}, nowMs = Date.now()) {
	if (!sale || !Array.isArray(weighedRows) || !weighedRows.length) return []
	const events = weighedRows.map(row => ({
		type: EVENTS.DEFERRED_BACK_WEIGH,
		bottle_id: text(row.bottle_id),
		bottle_no: normalizeBottleNo(row.bottle_no),
		tare_weight: toNumber(row.tare),
		gross_weight: toNumber(row.station_back_gross),
		net_weight: toNumber(row.station_back_net),
		sale_id: text(sale._id),
		operation_id: text(op.operation_id || row.station_back_operation_id),
		vehicle_id: text(sale.vehicle_id),
		plate: normalizeBottleNo(sale.car_no),
		auto_unloaded: Boolean(sale.cargo_tracked_on_create !== false),
		channel: CHANNELS.PDA_BLE,
		device_id: text(row.station_back_scale_device_id),
		operator_id: text(actor._id || row.station_back_weighed_by),
		operator_name: text(row.station_back_weighed_by_name || actor.nickname || actor.username || actor._id),
		source_type: 'deferred_back_weigh',
		source_id: text(op._id || row.station_back_operation_id),
		sampled_at: Number(row.station_back_sampled_at || nowMs) || nowMs,
		business_day: bjtDay(nowMs),
		at: Number(row.station_back_weighed_at || nowMs) || nowMs
	}))
	return bottleCycleStore.applyEventsInTx(tx, events, { command })
}

module.exports = {
	applySaleCycleInTx,
	applyDeferredBackWeighCycleInTx
}
