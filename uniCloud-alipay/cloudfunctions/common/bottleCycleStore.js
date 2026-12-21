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

const COLLECTIONS = Object.freeze({
	HEADS: 'crm_bottle_cycle_heads',
	CYCLES: 'crm_bottle_cycles',
	CONFIG: 'crm_bottle_cycle_config'
})

const ACTIVE_CONFIG_ID = 'active'

function first(result) {
	if (!result || result.data === undefined) throw new Error('查询闭环数据结果不完整')
	return Array.isArray(result.data) ? result.data[0] || null : result.data || null
}

function stripId(doc) {
	if (!doc || typeof doc !== 'object') return {}
	const copy = { ...doc }
	delete copy._id
	return copy
}

function makeCycleError(plan) {
	const err = new Error(plan.msg || '钢瓶闭环状态冲突')
	err.code = plan.code || 422
	err.cycleCode = err.code
	err.error_code = plan.error_code || 'BOTTLE_CYCLE_CONFLICT'
	err.permanent = err.code >= 400 && err.code < 500 && err.code !== 409
	return err
}

function makeConflictError(message) {
	const err = new Error(message || '钢瓶闭环记录已并发变化，请重试')
	err.code = 409
	err.cycleCode = 409
	err.error_code = 'BOTTLE_CYCLE_WRITE_CONFLICT'
	return err
}

async function readDoc(dbOrTx, table, id) {
	return first(await dbOrTx.collection(table).doc(id).get())
}

async function readPolicy(dbOrTx) {
	const raw = await readDoc(dbOrTx, COLLECTIONS.CONFIG, ACTIVE_CONFIG_ID)
	return {
		...core.normalizePolicy(raw),
		revision: Number(raw?.revision || 0),
		updated_at: Number(raw?.updated_at || 0),
		updated_by: String(raw?.updated_by || ''),
		updated_by_name: String(raw?.updated_by_name || ''),
		reason: String(raw?.reason || '')
	}
}

async function readBottleHead(dbOrTx, bottleId) {
	return readDoc(dbOrTx, COLLECTIONS.HEADS, core.bottleHeadId(bottleId))
}

async function readActiveCycle(dbOrTx, head) {
	if (!head || !head.active_cycle_id) return null
	return readDoc(dbOrTx, COLLECTIONS.CYCLES, head.active_cycle_id)
}

function isPlainObject(value) {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function buildAlipaySafePatch(doc, cmd) {
	const raw = stripId(doc)
	if (!cmd || typeof cmd.set !== 'function') return raw
	const safe = {}
	for (const [key, value] of Object.entries(raw)) {
		// Alipay uniCloud deep-merges plain objects on update and rejects writing nested fields onto null.
		safe[key] = isPlainObject(value) ? cmd.set(value) : value
	}
	return safe
}

async function updateWithRevision(tx, table, id, expectedRevision, nextDoc, cmd = null) {
	const res = await tx.collection(table)
		.where({ _id: id, revision: expectedRevision })
		.update(buildAlipaySafePatch(nextDoc, cmd))
	if (Number(res?.updated) !== 1) {
		throw makeConflictError(`闭环记录 ${table}/${id} 并发冲突，请刷新重试`)
	}
}

async function deleteWithRevision(tx, table, id, expectedRevision) {
	const res = await tx.collection(table)
		.where({ _id: id, revision: expectedRevision })
		.remove()
	if (Number(res?.deleted) !== 1) {
		throw makeConflictError(`闭环记录 ${table}/${id} 删除并发冲突，请刷新重试`)
	}
}

function resolveEffectivePolicy({ policy: rawPolicy, head = null, event = null } = {}) {
	const policy = core.normalizePolicy(rawPolicy)
	if (!policy.enabled || policy.mode !== 'enforced') return policy
	if (event?.type === core.EVENTS.ADMIN_RESET) return policy
	// Enforced mode MUST require a valid cutoff_day; never silently enforce globally without cutoff_day (P0-05).
	if (!policy.cutoff_day) return { ...policy, mode: 'shadow' }
	const businessDay = core.normalizeDay(event?.business_day, event?.at || Date.now())
	if (!businessDay || businessDay < policy.cutoff_day) {
		return { ...policy, mode: 'shadow' }
	}
	const isCleanNewEntry = !head && event?.type === core.EVENTS.RETURN_REWEIGH
	if (isCleanNewEntry || head?.bootstrap_complete === true) {
		return policy
	}
	return { ...policy, mode: 'shadow' }
}

async function findRetroactiveUnloadTargetInTx(tx, bottleId, head, rawEvent, targetCycleId = '', cache = null) {
	const explicitId = String(targetCycleId || head?.pending_missed_unload?.cycle_id || '').trim()
	if (explicitId) {
		const target = cache && cache.cycles.has(explicitId)
			? cache.cycles.get(explicitId)
			: await readDoc(tx, COLLECTIONS.CYCLES, explicitId)
		return core.matchRetroactiveUnloadCycle(target, rawEvent, explicitId) ? target : null
	}
	if (head?.last_closed_cycle_id) {
		const lastClosed = cache && cache.cycles.has(head.last_closed_cycle_id)
			? cache.cycles.get(head.last_closed_cycle_id)
			: await readDoc(tx, COLLECTIONS.CYCLES, head.last_closed_cycle_id)
		if (core.matchRetroactiveUnloadCycle(lastClosed, rawEvent)) return lastClosed
	}
	return null
}

async function readDocsByIds(dbOrTx, table, ids = [], cmd = null) {
	const unique = [...new Set((ids || []).map(id => String(id || '').trim()).filter(Boolean))]
	const map = new Map()
	if (!unique.length) return map
	if (cmd && typeof cmd.in === 'function') {
		for (let i = 0; i < unique.length; i += 50) {
			const chunk = unique.slice(i, i + 50)
			const res = await dbOrTx.collection(table).where({ _id: cmd.in(chunk) }).limit(chunk.length).get()
			for (const doc of Array.isArray(res?.data) ? res.data : []) {
				if (doc?._id) map.set(doc._id, doc)
			}
		}
		return map
	}
	for (const id of unique) {
		const doc = await readDoc(dbOrTx, table, id)
		if (doc?._id) map.set(doc._id, doc)
	}
	return map
}

async function findCycleBySourceInTx(tx, bottleId, eventType, sourceId) {
	const bid = String(bottleId || '').trim()
	const sid = String(sourceId || '').trim()
	if (!bid || !sid) return null
	const field = eventType === core.EVENTS.SALE_OUT
		? 'sale_out.source_id'
		: eventType === core.EVENTS.SALE_BACK
			? 'sale_back.source_id'
			: ''
	if (field) {
		const res = await tx.collection(COLLECTIONS.CYCLES).where({ bottle_id: bid, [field]: sid }).limit(5).get()
		const list = Array.isArray(res?.data) ? res.data : []
		const matched = list.find(doc =>
			eventType === core.EVENTS.SALE_OUT
				? doc?.sale_out?.source_id === sid
				: (doc?.sale_back?.source_id === sid && !doc?.sale_back?.deferred)
		)
		if (matched) return matched
	}
	// Fallback scan for single bottle (covers mock DBs without dot-path matching)
	const allRes = await tx.collection(COLLECTIONS.CYCLES).where({ bottle_id: bid }).limit(200).get()
	const rows = Array.isArray(allRes?.data) ? allRes.data : []
	rows.sort((a, b) => Number(b?.updated_at || 0) - Number(a?.updated_at || 0))
	return rows.find(doc => {
		if (eventType === core.EVENTS.SALE_OUT) return doc?.sale_out?.source_id === sid
		if (eventType === core.EVENTS.SALE_BACK) return doc?.sale_back?.source_id === sid && !doc?.sale_back?.deferred
		if (eventType === core.EVENTS.FILL_REWEIGH) return Array.isArray(doc?.fillings) && doc.fillings.some(f => f?.source_id === sid)
		return false
	}) || null
}

async function enforceCrossTruckHardGuardInTx(tx, rawEvent, head) {
	if (rawEvent?.type !== core.EVENTS.SALE_OUT || rawEvent?.is_correction === true) return
	const bottleId = String(rawEvent?.bottle_id || '').trim()
	if (!bottleId) return
	const evVehicleId = String(rawEvent?.vehicle_id || '').trim()
	const evPlate = core.normalizeBottleNo(rawEvent?.plate)
	if (!evVehicleId && !evPlate) return
	// 1. Check authoritative live vehicle cargo claim even when cycle engine is disabled (emergency rollback).
	const claim = await readDoc(tx, 'crm_vehicle_cargo_bottles', bottleId)
	const vehicle = claim?.vehicleId && evPlate ? await readDoc(tx, 'crm_vehicles', claim.vehicleId) : null
	if (claim?.vehicleId && ((evVehicleId && claim.vehicleId !== evVehicleId) ||
		(evPlate && vehicle?.plate_no && core.normalizeBottleNo(vehicle.plate_no) !== evPlate))) {
		throw makeCycleError({
			code: 422,
			error_code: 'BOTTLE_CYCLE_RESALE_VEHICLE_MISMATCH',
			msg: `${rawEvent.bottle_no || bottleId} 当前占用在其他车辆(${claim.vehicleId})车上，禁止跨车直接销售或转售`
		})
	}
	// 2. Check existing cycle head when on truck.
	const liveHead = head !== undefined ? head : await readBottleHead(tx, bottleId)
	if (liveHead && (liveHead.state === core.STATES.ON_TRUCK_EMPTY || liveHead.state === core.STATES.ON_TRUCK_FULL) && core.vehiclesConflict(liveHead, rawEvent)) {
		throw makeCycleError({
			code: 422,
			error_code: 'BOTTLE_CYCLE_RESALE_VEHICLE_MISMATCH',
			msg: `${rawEvent.bottle_no || bottleId} 当前在「${liveHead.plate || liveHead.vehicle_id || '其他车辆'}」车上，禁止由「${evPlate || evVehicleId}」跨车直接销售或转售`
		})
	}
}

async function applyEventInTx(tx, rawEvent, options = {}) {
	if (!tx || typeof tx.collection !== 'function') {
		throw Object.assign(new Error('闭环写入必须在数据库事务内执行'), { code: 500, error_code: 'BOTTLE_CYCLE_TX_REQUIRED' })
	}
	const policy = options.policy ? core.normalizePolicy(options.policy) : await readPolicy(tx)
	if (policy.enabled === false && rawEvent?.type !== core.EVENTS.ADMIN_RESET) {
		// R5-01: Keep explicit cross-truck hard block active even when cycle engine is disabled during emergency rollback.
		await enforceCrossTruckHardGuardInTx(tx, rawEvent)
		return {
			ok: true,
			idempotent: false,
			noop: true,
			disabled: true,
			mode: policy.mode,
			warnings: [],
			head: null,
			closedCycle: null,
			activeCycle: null
		}
	}
	const bottleId = String(rawEvent?.bottle_id || '').trim()
	if (!bottleId) {
		throw makeCycleError({ code: 400, error_code: 'BOTTLE_CYCLE_INVALID_EVENT', msg: '钢瓶闭环事件缺少瓶档 ID' })
	}
	const cache = options._txCache || null
	const headId = core.bottleHeadId(bottleId)
	const head = cache && cache.heads.has(headId) ? cache.heads.get(headId) : await readBottleHead(tx, bottleId)
	if (options.expectedRevision != null && Number(head?.revision || 0) !== Number(options.expectedRevision)) {
		throw makeConflictError('钢瓶闭环头表版本已变化，请刷新后重试')
	}
	const activeCycle = head?.active_cycle_id
		? (cache && cache.cycles.has(head.active_cycle_id) ? cache.cycles.get(head.active_cycle_id) : await readActiveCycle(tx, head))
		: null

	const cmd = options.command || null
	const effectivePolicy = resolveEffectivePolicy({ policy, head, event: rawEvent })

	async function syncResaleSuccessorIfNeeded(updatedCycle) {
		if (!updatedCycle || updatedCycle.close_reason !== 'direct_resale_on_truck' || !updatedCycle.next_cycle_id) return null
		const nextCycle = cache && cache.cycles.has(updatedCycle.next_cycle_id)
			? cache.cycles.get(updatedCycle.next_cycle_id)
			: await readDoc(tx, COLLECTIONS.CYCLES, updatedCycle.next_cycle_id)
		if (!nextCycle) return null
		const patchedNext = core.propagateBackCorrectionToResaleCycle(nextCycle, updatedCycle.sale_back, rawEvent)
		if (!patchedNext) return null
		await updateWithRevision(tx, COLLECTIONS.CYCLES, patchedNext._id, nextCycle.revision, patchedNext, cmd)
		if (cache) cache.cycles.set(patchedNext._id, patchedNext)
		return patchedNext
	}

	// Dedicated historical correction path for SALE_OUT / SALE_BACK when active cycle no longer owns source_id.
	if (rawEvent?.is_correction === true && [core.EVENTS.SALE_OUT, core.EVENTS.SALE_BACK].includes(rawEvent.type)) {
		const sid = String(rawEvent.source_id || '').trim()
		const activeMatches = rawEvent.type === core.EVENTS.SALE_OUT
			? activeCycle?.sale_out?.source_id === sid
			: (activeCycle?.sale_back?.source_id === sid && !activeCycle?.sale_back?.deferred)
		if (!activeMatches) {
			const historical = await findCycleBySourceInTx(tx, bottleId, rawEvent.type, sid)
			if (!historical) {
				if (effectivePolicy.mode !== 'enforced') {
					return {
						ok: true,
						idempotent: false,
						noop: true,
						mode: effectivePolicy.mode,
						warnings: [`${rawEvent.bottle_no || bottleId} 未找到对应的历史闭环轮次，已跳过改重同步`],
						head,
						closedCycle: null,
						activeCycle
					}
				}
				throw makeCycleError({
					code: 422,
					error_code: 'BOTTLE_CYCLE_CORRECTION_TARGET_NOT_FOUND',
					msg: `${rawEvent.bottle_no || bottleId} 未找到原销售单对应的闭环轮次，无法原地更正重量`
				})
			}
			const corrPlan = core.applyHistoricalCorrection(historical, rawEvent)
			if (!corrPlan.ok) throw makeCycleError(corrPlan)
			if (corrPlan.noop) {
				return { ok: true, idempotent: true, noop: true, mode: effectivePolicy.mode, warnings: [], head, closedCycle: null, activeCycle: historical }
			}
			await updateWithRevision(tx, COLLECTIONS.CYCLES, corrPlan.patchCycle._id, historical.revision, corrPlan.patchCycle, cmd)
			if (cache) cache.cycles.set(corrPlan.patchCycle._id, corrPlan.patchCycle)
			if (rawEvent.type === core.EVENTS.SALE_BACK) {
				await syncResaleSuccessorIfNeeded(corrPlan.patchCycle)
			}
			return {
				ok: true,
				idempotent: false,
				noop: false,
				historicalCorrection: true,
				mode: effectivePolicy.mode,
				warnings: [],
				head,
				closedCycle: null,
				activeCycle: corrPlan.patchCycle
			}
		}
	}

	const plan = core.transition(head, activeCycle, rawEvent, effectivePolicy)
	if (!plan.ok) throw makeCycleError(plan)
	if (plan.noop) {
		if (plan.retroactiveUnload && plan.retroactiveUnloadEvidence) {
			const prevCycle = await findRetroactiveUnloadTargetInTx(tx, bottleId, head, rawEvent, plan.retroactiveUnloadTargetCycleId, cache)
			if (!prevCycle) {
				if (effectivePolicy.mode === 'enforced') {
					throw makeCycleError({
						code: 422,
						error_code: 'BOTTLE_CYCLE_RETROACTIVE_UNLOAD_TARGET_NOT_FOUND',
						msg: `${rawEvent.bottle_no || bottleId} 未找到对应的漏扫卸车轮次，无法执行事后补卸`
					})
				}
			} else {
				const patchedPrev = core.mergeRetroactiveUnload(prevCycle, plan.retroactiveUnloadEvidence, Number(rawEvent?.at || Date.now()))
				patchedPrev.revision = Number(prevCycle.revision || 0) + 1
				await updateWithRevision(tx, COLLECTIONS.CYCLES, patchedPrev._id, prevCycle.revision, patchedPrev, cmd)
				if (cache) cache.cycles.set(patchedPrev._id, patchedPrev)
				if (head && head.pending_missed_unload?.cycle_id === prevCycle._id) {
					const clearedHead = {
						...head,
						pending_missed_unload: null,
						revision: Number(head.revision || 0) + 1,
						updated_at: Math.max(Number(head.updated_at || 0), Number(rawEvent?.at || Date.now()))
					}
					await updateWithRevision(tx, COLLECTIONS.HEADS, clearedHead._id, head.revision, clearedHead, cmd)
					if (cache) cache.heads.set(clearedHead._id, clearedHead)
				}
			}
		}
		return {
			ok: true,
			idempotent: Boolean(plan.idempotent),
			noop: true,
			retroactiveUnload: Boolean(plan.retroactiveUnload),
			mode: plan.mode,
			warnings: plan.warnings || [],
			head,
			closedCycle: null,
			activeCycle
		}
	}

	if (plan.closeCycle) {
		if (!activeCycle) throw makeConflictError('待关闭的活跃轮次缺失')
		await updateWithRevision(tx, COLLECTIONS.CYCLES, plan.closeCycle._id, activeCycle.revision, plan.closeCycle, cmd)
		if (cache) cache.cycles.set(plan.closeCycle._id, plan.closeCycle)
	}
	if (plan.patchCycle) {
		if (!activeCycle) throw makeConflictError('待更新的活跃轮次缺失')
		await updateWithRevision(tx, COLLECTIONS.CYCLES, plan.patchCycle._id, activeCycle.revision, plan.patchCycle, cmd)
		if (cache) cache.cycles.set(plan.patchCycle._id, plan.patchCycle)
		if (rawEvent?.is_correction === true && rawEvent?.type === core.EVENTS.SALE_BACK) {
			await syncResaleSuccessorIfNeeded(plan.patchCycle)
		}
	}
	if (plan.openCycle) {
		await tx.collection(COLLECTIONS.CYCLES).add(plan.openCycle)
		if (cache) cache.cycles.set(plan.openCycle._id, plan.openCycle)
	}
	if (plan.nextHead) {
		if (head) {
			await updateWithRevision(tx, COLLECTIONS.HEADS, plan.nextHead._id, head.revision, plan.nextHead, cmd)
		} else {
			await tx.collection(COLLECTIONS.HEADS).add(plan.nextHead)
		}
		if (cache) cache.heads.set(plan.nextHead._id, plan.nextHead)
	}

	return {
		ok: true,
		idempotent: false,
		noop: false,
		mode: plan.mode,
		warnings: plan.warnings || [],
		head: plan.nextHead,
		closedCycle: plan.closeCycle || null,
		activeCycle: plan.openCycle || plan.patchCycle || null
	}
}

async function applyEventsInTx(tx, events = [], options = {}) {
	if (!Array.isArray(events)) {
		throw Object.assign(new Error('闭环事件列表无效'), { code: 400, error_code: 'BOTTLE_CYCLE_INVALID_EVENT' })
	}
	if (!events.length) return []
	const policy = options.policy ? core.normalizePolicy(options.policy) : await readPolicy(tx)
	if (policy.enabled === false) {
		// R5-01: Keep explicit cross-truck hard block active even when cycle engine is disabled during emergency rollback.
		for (const event of events) {
			await enforceCrossTruckHardGuardInTx(tx, event)
		}
		return events.map(() => ({ ok: true, idempotent: false, noop: true, disabled: true, mode: policy.mode, warnings: [], head: null, closedCycle: null, activeCycle: null }))
	}
	const cmd = options.command || null
	let _txCache = options._txCache || null
	if (!_txCache && events.length > 1) {
		const headIds = [...new Set(events.map(e => String(e?.bottle_id || '').trim()).filter(Boolean).map(core.bottleHeadId))]
		const heads = await readDocsByIds(tx, COLLECTIONS.HEADS, headIds, cmd)
		// Mark queried-but-missing heads as null so applyEventInTx skips redundant single-doc reads.
		for (const hid of headIds) {
			if (!heads.has(hid)) heads.set(hid, null)
		}
		const cycleIds = [...new Set([...heads.values()].map(h => h?.active_cycle_id).filter(Boolean))]
		const cycles = await readDocsByIds(tx, COLLECTIONS.CYCLES, cycleIds, cmd)
		for (const cid of cycleIds) {
			if (!cycles.has(cid)) cycles.set(cid, null)
		}
		_txCache = { heads, cycles }
	}
	const results = []
	for (const event of events) {
		results.push(await applyEventInTx(tx, event, { ...options, policy, _txCache }))
	}
	return results
}

async function updatePolicyInTx(tx, user, patch = {}, nowMs = Date.now(), cmd = null) {
	if (!user || user.role !== 'superadmin' || user.is_active === false) {
		const err = new Error('仅超级管理员可以调整钢瓶闭环策略开关')
		err.code = 403
		err.error_code = 'BOTTLE_CYCLE_FORBIDDEN'
		throw err
	}
	const reason = String(patch.reason || '').trim()
	if (!reason) {
		const err = new Error('修改钢瓶闭环策略开关必须填写变更原因')
		err.code = 400
		err.error_code = 'BOTTLE_CYCLE_REASON_REQUIRED'
		throw err
	}
	const currentRaw = await readDoc(tx, COLLECTIONS.CONFIG, ACTIVE_CONFIG_ID)
	const currentRevision = Number(currentRaw?.revision || 0)
	if (patch.expected_revision != null && Number(patch.expected_revision) !== currentRevision) {
		throw makeConflictError('钢瓶闭环策略已变化，请刷新后再修改')
	}
	const rawMerged = {
		...(currentRaw || {}),
		...patch
	}
	if (patch.cutoff_day !== undefined && String(patch.cutoff_day || '').trim() && !core.isValidCalendarDay(String(patch.cutoff_day).trim().slice(0, 10))) {
		const err = new Error(`无效的切换截止日期：${patch.cutoff_day}`)
		err.code = 400
		err.error_code = 'BOTTLE_CYCLE_INVALID_CUTOFF_DAY'
		throw err
	}
	const boolFields = ['enabled', 'bypass_legacy_anomaly_after_cutoff', 'use_cycle_head_for_reweigh_guard', 'require_filling_permit']
	for (const field of boolFields) {
		if (patch[field] !== undefined && typeof patch[field] !== 'boolean') {
			const err = new Error(`策略开关 ${field} 必须是布尔值`)
			err.code = 400
			err.error_code = 'BOTTLE_CYCLE_INVALID_BOOLEAN'
			throw err
		}
	}
	const merged = core.normalizePolicy(rawMerged)
	if (merged.mode === 'enforced' && !merged.cutoff_day) {
		const err = new Error('开启强制闭环模式 (enforced) 前必须设置有效的切换截止日 (cutoff_day)')
		err.code = 400
		err.error_code = 'BOTTLE_CYCLE_CUTOFF_REQUIRED'
		throw err
	}
	const nextRevision = currentRevision + 1
	const nextDoc = {
		_id: ACTIVE_CONFIG_ID,
		schema_version: core.CYCLE_ENGINE_VERSION,
		...merged,
		revision: nextRevision,
		reason,
		updated_at: Math.round(Number(nowMs) || Date.now()),
		updated_by: String(user._id || ''),
		updated_by_name: String(user.nickname || user.username || user._id || '')
	}
	if (currentRaw) {
		await updateWithRevision(tx, COLLECTIONS.CONFIG, ACTIVE_CONFIG_ID, currentRevision, nextDoc, cmd)
	} else {
		await tx.collection(COLLECTIONS.CONFIG).add(nextDoc)
	}
	await tx.collection(COLLECTIONS.CONFIG).add({
		_id: `history-${nextRevision}`,
		kind: 'history',
		previous_policy: core.normalizePolicy(currentRaw),
		next_policy: merged,
		revision: nextRevision,
		reason,
		updated_at: nextDoc.updated_at,
		updated_by: nextDoc.updated_by,
		updated_by_name: nextDoc.updated_by_name
	})
	return nextDoc
}

async function filterLegacyBottleNosByCutover(dbOrTx, command, bottleNos = [], businessDay = '', { isSupportedPhysicalFlow = true, policy: passedPolicy = null } = {}) {
	const uniqueNos = [...new Set((bottleNos || []).map(core.normalizeBottleNo).filter(Boolean))]
	const policy = passedPolicy ? core.normalizePolicy(passedPolicy) : await readPolicy(dbOrTx)
	if (!uniqueNos.length || !isSupportedPhysicalFlow || !policy.enabled || !policy.bypass_legacy_anomaly_after_cutoff || !policy.cutoff_day) {
		return { legacyBottleNos: uniqueNos, bypassedBottleNos: [], policy }
	}
	const day = String(businessDay || '').trim().slice(0, 10)
	if (!day || day < policy.cutoff_day) {
		return { legacyBottleNos: uniqueNos, bypassedBottleNos: [], policy }
	}
	const headByNo = new Map()
	for (let i = 0; i < uniqueNos.length; i += 50) {
		const chunk = uniqueNos.slice(i, i + 50)
		const where = command && typeof command.in === 'function'
			? { bottle_no: command.in(chunk) }
			: { bottle_no: chunk[0] }
		const res = await dbOrTx.collection(COLLECTIONS.HEADS).where(where).limit(chunk.length * 2).get()
		for (const doc of Array.isArray(res?.data) ? res.data : []) {
			const no = core.normalizeBottleNo(doc?.bottle_no)
			if (headByNo.has(no)) throw makeConflictError(`${no} 存在多个闭环头，禁止旁路旧核查`)
			if (no) headByNo.set(no, doc)
		}
	}
	const legacyBottleNos = []
	const bypassedBottleNos = []
	for (const no of uniqueNos) {
		const head = headByNo.get(no) || null
		if (core.shouldBypassLegacyAnomalyForBottle({ policy, businessDay: day, head, isSupportedPhysicalFlow })) {
			bypassedBottleNos.push(no)
		} else {
			legacyBottleNos.push(no)
		}
	}
	return { legacyBottleNos, bypassedBottleNos, policy }
}

module.exports = {
	COLLECTIONS,
	ACTIVE_CONFIG_ID,
	core,
	readPolicy,
	readBottleHead,
	readActiveCycle,
	readDocsByIds,
	findCycleBySourceInTx,
	buildAlipaySafePatch,
	updateWithRevision,
	deleteWithRevision,
	resolveEffectivePolicy,
	filterLegacyBottleNosByCutover,
	enforceCrossTruckHardGuardInTx,
	applyEventInTx,
	applyEventsInTx,
	updatePolicyInTx
}
