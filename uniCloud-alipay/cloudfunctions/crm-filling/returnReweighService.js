'use strict'
const { createTxDeadlineMs, assertTxWithinBudget } = require('./bottleCycleReplayLocal')

const { fingerprint } = require('./fillingPayloadLocal')
const { bottleKey, maxFillWeightKg, outgoingFacts, manualFacts, returnWeights, canRecordReturn } = require('./returnReweighRules')
const { touchBottleSources } = require('./bottleSourceGuardLocal')
const bottleCycleStore = require('./bottleCycleStoreLocal')
const { EVENTS: CYCLE_EVENTS, CHANNELS: CYCLE_CHANNELS } = bottleCycleStore.core
const text = value => String(value == null ? '' : value).trim()
const normalize = value => text(value).toUpperCase().replace(/\s+/g, '')
const validId = value => /^[A-Za-z0-9_-]{12,128}$/.test(text(value))
const recordKey = id => `return_${fingerprint(id)}`
const ownerKey = id => `owner_${fingerprint(id)}`
const POST_FILL_CHECK_DELAY_MS = 15 * 60 * 1000
const returnJobs = 'crm_hebei_return_jobs'
const scanKey = (round_id, bottle_no) => fingerprint({ round_id, bottle_no })
const localDateTime = ms => new Date(ms + 28800000).toISOString().slice(0, 19).replace('T', ' ')
const one = result => Array.isArray(result.data) ? result.data[0] : result.data
const rejected = (msg, code = 409) => ({ code, msg, data: { rejected: true } })
const publicRound = row => row ? { _id: row._id, created_at: row.created_at, bottle_count: (row.bottle_ids || []).length } : null
const publicRecord = row => ({ _id: row._id, round_id: row.round_id, bottle_no: row.bottle_no, date: row.date, gross_weight: row.gross_weight,
	tare_weight: row.tare_weight, net_weight: row.net_weight, created_at: row.created_at,
	planned_post_fill_check_at: row.planned_post_fill_check_at ?? null })

function createReturnReweighService({ db, readInputs, now = Date.now }) {
	async function currentRound(user, database = db) {
		const state = one(await database.collection('crm_return_reweigh_state').doc(ownerKey(user._id)).get())
		return state?.round_id ? one(await database.collection('crm_return_reweigh_rounds').doc(state.round_id).get()) || null : null
	}
	async function roundStatus(user) { return { code: 0, data: { round: publicRound(await currentRound(user)) } } }
	async function startRound(user, data) {
		if (!validId(data.round_id)) return rejected('缺少有效轮次编号', 400)
		const deadline = createTxDeadlineMs()
		const tx = await db.startTransaction(); let committing = false
		try {
			const rounds = tx.collection('crm_return_reweigh_rounds'), states = tx.collection('crm_return_reweigh_state')
			const old = one(await rounds.doc(data.round_id).get())
			if (old) {
				await tx.rollback()
				if (old.created_by !== user._id) return rejected('无权访问该轮次', 403)
				return { code: 0, data: { round: publicRound(old) } }
			}
			const owner = one(await states.doc(ownerKey(user._id)).get())
			if (text(owner?.round_id) !== text(data.expected_round_id)) { await tx.rollback(); return rejected('当前轮次已变化，请刷新本轮统计后重试') }
			const row = { _id: data.round_id, created_by: user._id, created_at: now(), updated_at: now(), bottle_ids: [] }
			await rounds.add(row)
			if (owner) await states.doc(owner._id).update({ round_id: row._id, updated_at: now() })
			else await states.add({ _id: ownerKey(user._id), kind: 'owner', owner_id: user._id, round_id: row._id, updated_at: now() })
			assertTxWithinBudget(deadline, '回瓶复秤')
			committing = true; await tx.commit()
			return { code: 0, data: { round: publicRound(row) } }
		} catch (error) {
			await tx.rollback().catch(() => {})
			console.warn('[return-reweigh] start round transaction:', error.message)
			// A lost commit acknowledgement remains retryable with the same round ID.
			return { code: 503, msg: committing ? '轮次创建结果待确认，请用原编号重试' : '轮次暂未完成，请重试原编号' }
		}
	}
	async function endRound(user, data) {
		if (!validId(data.round_id)) return rejected('缺少有效轮次编号', 400)
		const deadline = createTxDeadlineMs()
		const tx = await db.startTransaction(); let committing = false
		try {
			const row = one(await tx.collection('crm_return_reweigh_rounds').doc(data.round_id).get())
			if (!row || row.created_by !== user._id) { await tx.rollback(); return rejected('无权结束该轮次', 403) }
			const current = await currentRound(user, tx)
			// The round ID is the immutable retry key. Replaying an old end must
			// never clear a newer round started by another page/device.
			if (current?._id !== row._id) {
				await tx.rollback()
				return { code: 0, data: { ended_round_id: row._id, round: publicRound(current) } }
			}
			// Uses the same owner document as save/start, so a late save and an
			// end cannot both commit against the old active round.
			await tx.collection('crm_return_reweigh_state').doc(ownerKey(user._id)).update({ round_id: '', updated_at: now() })
			assertTxWithinBudget(deadline, '回瓶复秤')
			committing = true; await tx.commit()
			return { code: 0, data: { ended_round_id: row._id, round: null } }
		} catch (error) {
			await tx.rollback().catch(() => {})
			console.warn('[return-reweigh] end round transaction:', error.message)
			return { code: 503, msg: committing ? '结束本轮结果待确认，请用原轮次重试' : '本轮暂未结束，请重试原轮次' }
		}
	}
	async function context(user, data, database = db) {
		const round = await currentRound(user, database)
		if (!round || round._id !== data.round_id || round.created_by !== user._id) return rejected('当前轮次已变化，请刷新本轮统计')
		const no = normalize(data.bottle_no)
		if (!no) return rejected('请选择钢瓶', 400)
		const inputs = await readInputs(no, database)
		const allowed = canRecordReturn(inputs)
		if (!allowed.ok) return rejected(allowed.msg)
		const bottle = { _id: inputs.bottle._id, bottle_no: no, tare_weight: Number(inputs.bottle.tare_weight),
			max_fill_weight_kg: maxFillWeightKg(inputs.bottle.bottle_no) }
		let weights = { gross_weight: null, net_weight: null }
		if (data.gross_weight != null && data.gross_weight !== '') {
			const result = returnWeights(data.gross_weight, bottle.tare_weight)
			if (!result.ok) return rejected(result.msg, 400)
			weights = result.data
		}
		return { code: 0, inputs, round, data: { mode: 'create', bottle, round: publicRound(round),
			date: localDateTime(now()), ...weights,
			previous: inputs.returnRecord ? publicRecord(inputs.returnRecord) : null,
			context_hash: fingerprint({ bottle: inputs.bottle, head: inputs.returnHead,
				outgoing: outgoingFacts(inputs), manual: manualFacts(inputs), fillings: inputs.fillings, round_id: round._id }) } }
	}
	async function preview(user, data) {
		try { const result = await context(user, data); delete result.inputs; delete result.round; return result }
		catch (error) { return rejected(error.message || '回瓶复秤预览失败') }
	}
	async function registerScan(user, data) {
		const receivedAt = now()
		const result = await preview(user, data)
		if (result.code !== 0) return result
		const bottle = result.data.bottle
		if (bottle._id !== data.bottle_id) return rejected('扫码瓶档已变化，请重新扫码')
		if (bottle.max_fill_weight_kg == null) return result
		const id = scanKey(data.round_id, bottle.bottle_no)
		const jobs = db.collection(returnJobs)
		const prior = one(await jobs.doc(id).get())
		if (prior && prior.bottle_id !== bottle._id) return rejected('本轮扫码任务的瓶档已变化')
		let job = prior
		if (!job) {
			// Use the physical scan time when the PDA clock agrees with the server.
			const scannedAt = Number.isSafeInteger(data.scanned_at) && Math.abs(data.scanned_at - receivedAt) <= 60000
				? data.scanned_at : receivedAt
			const dueAt = scannedAt + POST_FILL_CHECK_DELAY_MS
			job = { _id: id, round_id: data.round_id, bottle_no: bottle.bottle_no, bottle_id: bottle._id,
				quantity_kg: bottle.max_fill_weight_kg, scanned_at: scannedAt, due_at: dueAt,
				state: 'pending', next_at: dueAt, created_at: receivedAt, created_by: user._id }
			try { await jobs.add(job) }
			catch (error) {
				job = one(await jobs.doc(id).get())
				if (!job || job.bottle_id !== bottle._id) throw error
			}
		}
		return { ...result, data: { ...result.data, hebei_due_at: job.due_at } }
	}
	async function receipt(record) {
		const round = one(await db.collection('crm_return_reweigh_rounds').doc(record.round_id).get())
		const msg = record.planned_post_fill_check_at
			? `回瓶复秤已保存，预计充后检查时间 ${localDateTime(record.planned_post_fill_check_at)}` : '回瓶复秤已保存'
		return { code: 0, msg, data: { ...publicRecord(record), operation_id: record.operation_id,
			saved_total: 1, complete: true, status: 'complete', round: publicRound(round) } }
	}
	async function existing(user, data, database = db) {
		const record = one(await database.collection('crm_return_reweighs').doc(recordKey(data.operation_id)).get())
		if (!record) return null
		if (record.created_by !== user._id) return rejected('无权访问该回瓶复秤操作', 403)
		if (record.input_hash !== fingerprint(data)) return rejected('同一操作编号不能用于不同内容')
		return { record }
	}
	async function status(user, data) {
		if (!validId(data.operation_id)) return { code: 400, msg: '操作编号无效' }
		const record = one(await db.collection('crm_return_reweighs').doc(recordKey(data.operation_id)).get())
		if (!record) return { code: 404, msg: '未找到结果，请用原操作编号重试保存' }
		if (record.created_by !== user._id) return { code: 403, msg: '无权访问该回瓶复秤操作' }
		return receipt(record)
	}
	async function save(user, data) {
		if (!validId(data.operation_id)) return rejected('操作编号无效', 400)
		const previous = await existing(user, data)
		if (previous) return previous.record ? receipt(previous.record) : previous
		const capture = data.capture
		if (data.capture_method !== 'ble' || !capture || capture.stable !== true || !(Number(capture.sampled_at) > 0) ||
			Number(capture.sampled_at) > now() + 60000 || !text(capture.measurement_id) || !(Number(capture.stable_seq) > 0)) return rejected('请使用本瓶蓝牙吊秤稳定读数', 400)
		const deadline = createTxDeadlineMs()
		const tx = await db.startTransaction(); let committing = false
		const started = now()
		try {
			const duplicate = await existing(user, data, tx)
			if (duplicate) { await tx.rollback(); return duplicate.record ? receipt(duplicate.record) : duplicate }
			const result = await context(user, data, tx)
			if (result.code !== 0) { await tx.rollback(); return result }
			if (!data.context_hash || data.context_hash !== result.data.context_hash) { await tx.rollback(); return rejected('瓶档或本轮记录已变化，请重新预览确认') }
			if (!(result.data.gross_weight > 0)) { await tx.rollback(); return rejected('请先完成稳定称重', 400) }
			await touchBottleSources(tx, db.command, [result.data.bottle.bottle_no], now())
			const { inputs, round } = result, time = now(), no = result.data.bottle.bottle_no
			const ids = [...(round.bottle_ids || [])]
			if (!ids.includes(inputs.bottle._id)) ids.push(inputs.bottle._id)
			if (ids.length > 1000) { await tx.rollback(); return rejected('本轮已达1000瓶，请开始新一轮') }
			const scan = result.data.bottle.max_fill_weight_kg == null ? null :
				one(await tx.collection(returnJobs).doc(scanKey(round._id, no)).get())
			const row = { _id: recordKey(data.operation_id), operation_id: data.operation_id, input_hash: fingerprint(data),
				round_id: round._id, bottle_id: inputs.bottle._id, bottle_no: no,
				date: result.data.date, gross_weight: result.data.gross_weight, tare_weight: result.data.tare_weight, net_weight: result.data.net_weight,
				planned_post_fill_check_at: scan?.bottle_id === inputs.bottle._id ? scan.due_at : Number(capture.sampled_at) + POST_FILL_CHECK_DELAY_MS,
				created_at: time, created_by: user._id, created_by_name: user.username || '',
				previous_record_id: inputs.returnRecord?._id || '', remark: text(data.remark).slice(0, 1000),
				capture: { gross_weight: result.data.gross_weight, stable: true, sampled_at: Number(capture.sampled_at),
					stable_seq: Number(capture.stable_seq), measurement_id: text(capture.measurement_id).slice(0, 160),
					device_id: text(capture.device_id).slice(0, 160), raw: text(capture.raw).slice(0, 2000) },
				sales_snapshot_version: 2, outgoing_facts: outgoingFacts(inputs), manual_facts: manualFacts(inputs), baseline_filling_ids: inputs.fillings.map(row => row._id) }
			await tx.collection('crm_return_reweighs').add(row)
			const state = { kind: 'bottle', bottle_no: no, record_id: row._id, consumed_filling_id: '', updated_at: time }
			if (inputs.returnHead) await tx.collection('crm_return_reweigh_state').doc(inputs.returnHead._id).update(state)
			else await tx.collection('crm_return_reweigh_state').add({ _id: bottleKey(no), ...state })
			await tx.collection('crm_return_reweigh_rounds').doc(round._id).update({ bottle_ids: db.command.set(ids), updated_at: time })
			// Serialize with starting a new round; no late save can enter a closed round.
			await tx.collection('crm_return_reweigh_state').doc(ownerKey(user._id)).update({ updated_at: time })
			await bottleCycleStore.applyEventInTx(tx, {
				type: CYCLE_EVENTS.RETURN_REWEIGH,
				bottle_id: inputs.bottle._id,
				bottle_no: no,
				tare_weight: result.data.tare_weight,
				gross_weight: result.data.gross_weight,
				net_weight: result.data.net_weight,
				round_id: round._id,
				source_type: 'return_reweigh',
				source_id: row._id,
				channel: CYCLE_CHANNELS.PDA_BLE,
				device_id: row.capture.device_id,
				operator_id: user._id,
				operator_name: user.nickname || user.username || '',
				business_day: row.date.slice(0, 10),
				at: Number(capture.sampled_at) || time
			}, { command: db.command })
			if (now() - started >= 8000) throw new Error('回瓶复秤事务接近时限，已停止提交')
			assertTxWithinBudget(deadline, '回瓶复秤')
			committing = true; await tx.commit()
			return receipt(row)
		} catch (error) {
			await tx.rollback().catch(() => {})
			if (error && error.cycleCode) return rejected(error.message, error.cycleCode)
			console.warn('[return-reweigh] save transaction:', error.message)
			// Conflicts, timeouts and commit uncertainty retain the immutable request.
			return { code: 503, msg: committing ? '回瓶复秤保存结果待确认，请查询原操作' : '回瓶复秤暂未完成，请用原操作重试' }
		}
	}
	return { preview, registerScan, save, status, roundStatus, startRound, endRound }
}

module.exports = { createReturnReweighService, recordKey, ownerKey }
