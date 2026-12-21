'use strict'

const bottleCycleStore = require('./bottleCycleStoreLocal')
const { EVENTS, CHANNELS, STATES, normalizeBottleNo } = bottleCycleStore.core

function text(value) {
	return value == null ? '' : String(value).trim()
}

function first(result) {
	if (!result || result.data === undefined) return null
	return Array.isArray(result.data) ? result.data[0] || null : result.data || null
}

function parseStrictNonNegativeInt(raw) {
	if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 0 ? raw : null
	if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
		const n = Number(raw.trim())
		return Number.isSafeInteger(n) && n >= 0 ? n : null
	}
	return null
}

function createCycleAdminOps({ db, recordLog }) {
	async function cycleAdminResetV1(user, data = {}, requestId = '') {
		if (!user || user.role !== 'superadmin' || user.is_active === false) {
			return { code: 403, msg: '仅超级管理员可执行闭环盘点复位' }
		}
		const bottleNo = normalizeBottleNo(data.bottle_no ?? data.bottleNo)
		const bottleIdInput = text(data.bottle_id ?? data.bottleId)
		const targetState = text(data.target_state ?? data.targetState)
		const reason = text(data.reason)
		const operationId = text(data.operation_id ?? data.operationId) || requestId
		const rawExpectedRevision = data.expected_revision ?? data.expectedRevision
		const parsedExpectedRevision = parseStrictNonNegativeInt(rawExpectedRevision)
		if (!bottleNo && !bottleIdInput) return { code: 400, msg: '请指定待复位钢瓶瓶号或档案编号' }
		if (!reason) return { code: 400, msg: '盘点复位必须填写操作原因' }
		if (parsedExpectedRevision === null) {
			return { code: 400, msg: '盘点复位必须提供合法的非负整数闭环版本号(expected_revision)，请先核对钢瓶现态' }
		}
		if (targetState && !Object.values(STATES).includes(targetState)) {
			return { code: 400, msg: `无效的目标状态：${targetState}` }
		}

		const replayMod = require('./bottleCycleReplayLocal')
		const deadlineMs = replayMod.createTxDeadlineMs()
		const tx = await db.startTransaction()
		const nowMs = Date.now()
		try {
			let bottle = null
			if (bottleIdInput) {
				bottle = first(await tx.collection('crm_bottles').doc(bottleIdInput).get())
			} else {
				const nums = /^\d+$/.test(bottleNo) ? [bottleNo, Number(bottleNo)] : [bottleNo]
				const res = await tx.collection('crm_bottles').where({ bottle_no: db.command.in(nums) }).limit(2).get()
				const list = Array.isArray(res?.data) ? res.data : []
				if (list.length > 1) {
					await tx.rollback()
					return { code: 409, msg: `瓶号 ${bottleNo} 匹配到多个档案，请先合并重复档案` }
				}
				bottle = list[0] || null
			}
			if (!bottle) {
				await tx.rollback()
				return { code: 404, msg: `未找到钢瓶档案：${bottleNo || bottleIdInput}` }
			}
			if (bottleNo && normalizeBottleNo(bottle.bottle_no) !== bottleNo) {
				await tx.rollback()
				return { code: 409, msg: `瓶档编号与瓶号(${bottleNo})不一致` }
			}

			let customerId = text(data.customer_id ?? data.customerId)
			let customerName = text(data.customer_name ?? data.customerName)
			if (targetState === STATES.AT_CUSTOMER) {
				if (!customerId) {
					await tx.rollback()
					return { code: 400, msg: '复位为「在客户」时必须指定客户档案(customer_id)' }
				}
				const customer = first(await tx.collection('crm_customers').doc(customerId).get())
				if (!customer) {
					await tx.rollback()
					return { code: 404, msg: `客户档案不存在：${customerId}` }
				}
				customerName = customerName || text(customer.name || customer.short_name)
			}

			let vehicleId = text(data.vehicle_id ?? data.vehicleId)
			let plate = normalizeBottleNo(data.plate)
			if (targetState === STATES.ON_TRUCK_FULL || targetState === STATES.ON_TRUCK_EMPTY) {
				if (!vehicleId && plate) {
					const vres = await tx.collection('crm_vehicles').where({ plate_no: plate }).limit(2).get()
					const vlist = Array.isArray(vres?.data) ? vres.data : []
					if (vlist.length === 1) vehicleId = vlist[0]._id
				}
				if (!vehicleId) {
					await tx.rollback()
					return { code: 400, msg: '复位为「在车」状态时必须指定有效车辆档案' }
				}
				const vehicle = first(await tx.collection('crm_vehicles').doc(vehicleId).get())
				if (!vehicle) {
					await tx.rollback()
					return { code: 404, msg: `车辆档案不存在：${vehicleId}` }
				}
				plate = normalizeBottleNo(vehicle.plate_no || plate)
			}

			const fillingId = text(data.filling_id ?? data.fillingId)
			const grossWeight = data.gross_weight != null && data.gross_weight !== '' ? Number(data.gross_weight) : null

			const sourceId = `reset_${operationId || nowMs.toString(36)}`
			const result = await bottleCycleStore.applyEventInTx(tx, {
				type: EVENTS.ADMIN_RESET,
				bottle_id: bottle._id,
				bottle_no: normalizeBottleNo(bottle.bottle_no),
				tare_weight: bottle.tare_weight ?? null,
				target_state: targetState,
				vehicle_id: vehicleId,
				plate,
				customer_id: customerId,
				customer_name: customerName,
				filling_id: fillingId,
				gross_weight: Number.isFinite(grossWeight) ? grossWeight : null,
				reason,
				source_type: 'admin_reset',
				source_id: sourceId,
				channel: CHANNELS.ADMIN_RESET,
				operator_id: user._id,
				operator_name: user.nickname || user.username || user._id,
				at: nowMs
			}, {
				command: db.command,
				expectedRevision: parsedExpectedRevision
			})

			// Guaranteed atomic audit log inside the same DB transaction
			if (!result.idempotent) {
				await tx.collection('crm_operation_logs').add({
					_id: `audit_${sourceId}`.slice(0, 64),
					user_id: user._id,
					username: user.username || '',
					role: user.role || '',
					action: 'bottle_cycle_admin_reset_v1',
					detail: {
						bottle_id: bottle._id,
						bottle_no: normalizeBottleNo(bottle.bottle_no),
						target_state: targetState || 'closed_only',
						reason,
						customer_id: customerId,
						vehicle_id: vehicleId,
						plate,
						filling_id: fillingId,
						closed_cycle_id: result.closedCycle?._id || '',
						active_cycle_id: result.activeCycle?._id || '',
						next_revision: result.head?.revision || 0
					},
					request_id: requestId,
					created_at: nowMs
				})
			}

			replayMod.assertTxWithinBudget(deadlineMs, '闭环盘点复位提交')
			await tx.commit()

			return {
				code: 0,
				msg: result.idempotent ? '盘点复位已完成（幂等重放）' : '钢瓶闭环状态已盘点复位',
				data: {
					idempotent: Boolean(result.idempotent),
					head: result.head,
					closed_cycle_id: result.closedCycle?._id || '',
					active_cycle_id: result.activeCycle?._id || ''
				}
			}
		} catch (error) {
			await tx.rollback().catch(() => {})
			return { code: error.cycleCode || error.code || 500, msg: error.message || '盘点复位失败' }
		}
	}

	async function cyclePolicyGetV1(user = null) {
		const policy = await bottleCycleStore.readPolicy(db)
		if (user?.role === 'superadmin' && user?.is_active !== false) {
			return { code: 0, data: policy }
		}
		return {
			code: 0,
			data: {
				enabled: policy.enabled !== false,
				mode: policy.mode || 'shadow',
				cutoff_day: policy.cutoff_day || '',
				bypass_legacy_anomaly_after_cutoff: Boolean(policy.bypass_legacy_anomaly_after_cutoff),
				use_cycle_head_for_reweigh_guard: Boolean(policy.use_cycle_head_for_reweigh_guard),
				require_filling_permit: Boolean(policy.require_filling_permit),
				revision: Number(policy.revision || 0)
			}
		}
	}

	async function cyclePolicyUpdateV1(user, data = {}, requestId = '') {
		const replay = require('./bottleCycleReplayLocal')
		const deadline = replay.createTxDeadlineMs()
		const tx = await db.startTransaction()
		const nowMs = Date.now()
		try {
			const updated = await bottleCycleStore.updatePolicyInTx(tx, user, data, nowMs, db.command)
			await tx.collection('crm_operation_logs').add({
				_id: `audit_policy_rev_${updated.revision}`,
				user_id: user._id,
				username: user.username || '',
				role: user.role || '',
				action: 'bottle_cycle_policy_update_v1',
				detail: {
					enabled: updated.enabled,
					mode: updated.mode,
					cutoff_day: updated.cutoff_day,
					bypass_legacy_anomaly_after_cutoff: updated.bypass_legacy_anomaly_after_cutoff,
					use_cycle_head_for_reweigh_guard: updated.use_cycle_head_for_reweigh_guard,
					require_filling_permit: updated.require_filling_permit,
					revision: updated.revision,
					reason: updated.reason
				},
				request_id: requestId,
				created_at: nowMs
			})
			replay.assertTxWithinBudget(deadline, '策略更新提交')
			await tx.commit()
			return { code: 0, msg: '闭环策略开关已更新', data: updated }
		} catch (error) {
			await tx.rollback().catch(() => {})
			return { code: error.cycleCode || error.code || 500, msg: error.message || '闭环策略更新失败' }
		}
	}

	async function cycleBootstrapRunV1(user, data = {}, requestId = '') {
		if (!user || user.role !== 'superadmin' || user.is_active === false) {
			return { code: 403, msg: '仅超级管理员可执行存量钢瓶接管初始化' }
		}
		const dryRun = data.dry_run !== false && data.dryRun !== false
		const batchSize = Math.min(Math.max(Number(data.batch_size || data.batchSize || 25) || 25, 1), 50)
		const maxBottles = Math.min(Math.max(Number(data.max_bottles || data.maxBottles || 200) || 200, 1), 250)
		if (!Number.isInteger(batchSize) || !Number.isInteger(maxBottles)) return { code: 400, msg: '接管分页和批量大小必须是整数' }
		const cursorBottleId = text(data.cursor_bottle_id || data.cursorBottleId)
		const upgradeShadow = data.upgrade_shadow !== false && data.upgradeShadow !== false
		const planId = text(data.plan_id || data.planId) || `boot_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
		if (data.since_day || data.sinceDay) return { code: 400, msg: '存量接管必须核对完整历史，请移除起始日筛选' }
		const replayMod = require('./bottleCycleReplayLocal')
		const cmd = db.command

		// Advance by scanned archives, including inactive rows. Never infer EOF from an empty active window.
		const scanned = []
		let scanCursor = cursorBottleId
		while (scanned.length <= maxBottles) {
			const limit = Math.min(200, maxBottles + 1 - scanned.length)
			const query = scanCursor ? { _id: cmd.gt(scanCursor) } : {}
			const res = await db.collection('crm_bottles').where(query).orderBy('_id', 'asc').limit(limit).get()
			if (!Array.isArray(res?.data)) return { code: 503, msg: '钢瓶档案读取不完整' }
			for (const b of res.data) {
				if (!b?._id || String(b._id) <= scanCursor) return { code: 503, msg: '钢瓶档案分页游标异常' }
				scanCursor = String(b._id)
				scanned.push(b)
			}
			if (res.data.length < limit) break
		}
		const hasMoreBottles = scanned.length > maxBottles
		if (hasMoreBottles) scanned.pop()
		const nextWindowCursor = scanned.length ? String(scanned[scanned.length - 1]._id) : cursorBottleId
		const windowBottles = scanned.filter(replayMod.isActiveBottle)
		if (!windowBottles.length) {
			return { code: 0, data: {
				dry_run: dryRun, plan_id: planId, window_count: 0, scanned_count: scanned.length,
				summary: { total_active_bottles: 0, ready_count: 0, conflict_count: 0, by_state: {} },
				created_count: 0, upgraded_count: 0, skipped_count: 0, stale_skipped_count: 0,
				conflict_count: 0, conflicts: [], has_more: hasMoreBottles,
				next_cursor_bottle_id: hasMoreBottles ? nextWindowCursor : ''
			} }
		}

		const windowIds = windowBottles.map(b => String(b._id))
		const windowNosRaw = [...new Set(windowBottles.map(b => normalizeBottleNo(b.bottle_no)).filter(Boolean))]
		const expandNos = (list) => {
			const out = []
			for (const n of list) {
				out.push(n)
				if (/^\d+$/.test(n)) out.push(Number(n))
			}
			return out
		}
		const readChunked = async (table, values, buildWhere) => {
			const all = []
			const seen = new Set()
			for (let i = 0; i < values.length; i += 40) {
				const slice = values.slice(i, i + 40)
				if (!slice.length) continue
				const rows = await replayMod.readAllCompleteInTx(db, cmd, table, buildWhere(slice), { pageSize: 200, maxPages: 250 })
				for (const row of rows) {
					const id = String(row?._id || '')
					if (id && seen.has(id)) continue
					if (id) seen.add(id)
					all.push(row)
				}
			}
			return all
		}

		const readAllSmall = async (table) => replayMod.readAllCompleteInTx(db, cmd, table, {}, { pageSize: 200, maxPages: 250 })
		const windowHeadIds = windowIds.map(id => bottleCycleStore.core.bottleHeadId(id))
		const [vehicles, vehicleHeads, vehicleClaims, returnHeads, fillings, sales, cargoBatches, existingHeads] = await Promise.all([
			readAllSmall('crm_vehicles'),
			readAllSmall('crm_vehicle_cargo_heads'),
			readChunked('crm_vehicle_cargo_bottles', windowIds, ids => ({ _id: cmd.in(ids) })),
			readChunked('crm_return_reweigh_state', windowNosRaw, nos => ({ bottle_no: cmd.in(expandNos(nos)) })),
			readChunked('crm_fillings', windowNosRaw, nos => ({ bottle_no: cmd.in(expandNos(nos)) })),
				readChunked('crm_sale_records', windowNosRaw, nos => {
				const expanded = expandNos(nos)
				const bottleMatch = cmd.or([{ 'out_items.bottle_no': cmd.in(expanded) }, { 'back_items.bottle_no': cmd.in(expanded) }])
				return cmd.and([{ biz_mode: 'bottle' }, bottleMatch])
			}),
			readChunked('crm_vehicle_cargo_batches', windowIds, ids => {
				const idSet = new Set(ids)
				const nos = windowBottles.filter(b => idSet.has(String(b._id))).map(b => normalizeBottleNo(b.bottle_no)).filter(Boolean)
				return cmd.or([{ 'bottles.id': cmd.in(ids) }, { 'bottles.no': cmd.in(expandNos(nos)) }])
			}),
			readChunked(bottleCycleStore.COLLECTIONS.HEADS, windowHeadIds, hids => ({ _id: cmd.in(hids) }))
		])
		const returnRecordIds = [...new Set(returnHeads.map(rh => text(rh?.record_id)).filter(Boolean))]
		const returnReweighs = returnRecordIds.length
			? await readChunked('crm_return_reweighs', returnRecordIds, rids => ({ _id: cmd.in(rids) }))
			: []

		const vehiclesById = new Map(vehicles.map(v => [String(v._id), v]))
		// Full normalized duplicate check across all active archives (catches cross-window case/space/zero variants).
		const counts = new Map()
		let dupCursor = ''
		for (let page = 0; page < 500; page += 1) {
			const q = dupCursor ? { _id: cmd.gt(dupCursor) } : {}
			const res = await db.collection('crm_bottles').where(q).field({ _id: true, bottle_no: true, is_active: true, status: true }).orderBy('_id', 'asc').limit(200).get()
			if (!Array.isArray(res?.data)) return { code: 503, msg: '钢瓶档案全量重档核验未读全' }
			for (const b of res.data) {
				if (!b?._id || String(b._id) <= dupCursor) return { code: 503, msg: '钢瓶档案全量重档游标异常' }
				dupCursor = String(b._id)
				if (!replayMod.isActiveBottle(b)) continue
				const no = normalizeBottleNo(b.bottle_no)
				if (no) counts.set(no, (counts.get(no) || 0) + 1)
			}
			if (res.data.length < 200) break
			if (page === 499) return { code: 503, msg: '钢瓶档案数量超过单次查重上限' }
		}
		const duplicateNos = new Set(windowNosRaw.filter(no => counts.get(no) !== 1))
		const plan = replayMod.planStockBootstrap({
			duplicateNos,
			bottles: windowBottles, vehicleHeads, vehicleClaims, vehiclesById, returnHeads, returnReweighs, fillings, sales, cargoBatches, existingHeads
		})
		const sortedReady = [...plan.ready].sort((a, b) => {
			const sa = String(a.bottle_id)
			const sb = String(b.bottle_id)
			return sa < sb ? -1 : (sa > sb ? 1 : 0)
		})

		if (dryRun) {
			return {
				code: 0,
				msg: '存量接管预览完成（只读，未写入）',
				data: {
					dry_run: true,
					plan_id: planId,
					summary: plan.summary, scanned_count: scanned.length,
					window_count: windowBottles.length,
					has_more: hasMoreBottles,
					next_cursor_bottle_id: hasMoreBottles ? nextWindowCursor : '',
					conflicts: plan.conflicts
				}
			}
		}

		const createdAll = []
		const upgradedAll = []
		const skippedAll = []
		const staleSkippedAll = []
		let lastCommittedCursor = cursorBottleId
		for (let i = 0, batchIndex = 0; i < sortedReady.length; i += batchSize, batchIndex += 1) {
			const chunk = sortedReady.slice(i, i + batchSize)
			const batchNow = Date.now()
			const deadlineMs = replayMod.createTxDeadlineMs()
			const tx = await db.startTransaction()
			try {
				const res = await replayMod.applyStockBootstrapBatchInTx(tx, cmd, chunk, { upgradeShadow, nowMs: batchNow, deadlineMs })
				if (res.created.length + res.upgraded.length + res.skipped.length + res.staleSkipped.length !== chunk.length) {
					throw Object.assign(new Error('接管批次数量核对失败'), { cycleCode: 409 })
				}
				if (res.created.length > 0 || res.upgraded.length > 0) {
					const memberDigest = bottleCycleStore.core.hashHex(
						['bootstrap-batch-members', planId, chunk.map(c => `${c.bottle_id}:${c.state}:${c.cycle._id}`)],
						32
					)
					const auditId = `audit_boot_${bottleCycleStore.core.hashHex(['bootstrap-batch', planId, memberDigest], 32)}`
					const existingAudit = first(await tx.collection('crm_operation_logs').doc(auditId).get())
					if (existingAudit && existingAudit.detail?.member_digest !== memberDigest) {
						throw Object.assign(new Error('存量接管审计键摘要冲突，拒绝跳过日志'), { code: 409, cycleCode: 409 })
					}
					if (!existingAudit) {
						await tx.collection('crm_operation_logs').add({
							_id: auditId,
							user_id: user._id,
							username: user.username || '',
							role: user.role || '',
							action: 'bottle_cycle_bootstrap_batch_v1',
							detail: {
								plan_id: planId,
								batch_index: batchIndex,
								member_digest: memberDigest,
								bottle_count: chunk.length,
								cursor_start: chunk[0].bottle_id,
								cursor_end: chunk[chunk.length - 1].bottle_id,
								created_count: res.created.length,
								upgraded_count: res.upgraded.length,
								skipped_count: res.skipped.length,
								stale_skipped_count: (res.staleSkipped || []).length
							},
							request_id: requestId,
							created_at: batchNow
						})
					}
				}
				replayMod.assertTxWithinBudget(deadlineMs, '存量接管批次提交')
				await tx.commit()
				createdAll.push(...res.created)
				upgradedAll.push(...res.upgraded)
				skippedAll.push(...res.skipped)
				staleSkippedAll.push(...(res.staleSkipped || []))
				lastCommittedCursor = chunk[chunk.length - 1].bottle_id
			} catch (error) {
				await tx.rollback().catch(() => {})
				return {
					code: error.cycleCode || error.code || 500,
					msg: `存量接管在第 ${i + 1} 瓶批次失败并回滚：${error.message}`,
					data: {
						plan_id: planId,
						created_count: createdAll.length,
						upgraded_count: upgradedAll.length,
						skipped_count: skippedAll.length,
						stale_skipped_count: staleSkippedAll.length,
						next_cursor_bottle_id: lastCommittedCursor,
						has_more: true
					}
				}
			}
		}

		return {
			code: 0,
			msg: `存量接管本批完成：新建 ${createdAll.length} 瓶，升级 shadow ${upgradedAll.length} 瓶，已接管跳过 ${skippedAll.length} 瓶，并发变化跳过 ${staleSkippedAll.length} 瓶，冲突跳过 ${plan.conflicts.length} 瓶`,
			data: {
				dry_run: false,
				plan_id: planId,
				summary: plan.summary, scanned_count: scanned.length, window_count: windowBottles.length,
				created_count: createdAll.length,
				upgraded_count: upgradedAll.length,
				skipped_count: skippedAll.length,
				stale_skipped_count: staleSkippedAll.length,
				conflict_count: plan.conflicts.length,
				has_more: hasMoreBottles,
				next_cursor_bottle_id: hasMoreBottles ? nextWindowCursor : '',
				conflicts: plan.conflicts
			}
		}
	}

	return { cycleAdminResetV1, cyclePolicyGetV1, cyclePolicyUpdateV1, cycleBootstrapRunV1 }
}

module.exports = { createCycleAdminOps }
