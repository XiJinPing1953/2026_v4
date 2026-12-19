import { forgetSavedReweighOperations } from '@/services/fillingOperations'
import { readPdaStorage } from '@/services/pda/asyncStorage'
import { sameWeighDisplay } from '@/services/pda/weighStatus'
import { createAutoReweighWeight, createFloorReweighWeight, FLOOR_REWEIGH_POLICY } from '@/services/pda/autoReturnWeight'
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import { getUser } from '@/services/auth'
import { canPageAction } from '@/services/pageAcl'
import { previewReweighV1, createReweighV1, correctReweighV1, getReweighOperationV1, retryReweighOperationV1 } from '@/services/api/reweigh'
import { getReturnReweighRoundV1, startReturnReweighRoundV1, endReturnReweighRoundV1, previewReturnReweighV1, registerReturnScanV1, saveReturnReweighV1, getReturnReweighV1, listReturnReweighRoundRecordsV1 } from '@/services/api/reweigh'
import { createPdaBleScaleSession, createEmptyPdaBleScaleSnapshot, ensurePdaBleRuntimePermission, getPdaBleScaleCapabilities } from '@/services/pda/bleScale'
import { createFloorScaleSession } from '@/services/pda/floorScaleSession'
import { createFloorScaleNativeRuntime } from '@/services/pda/floorScaleNativeRuntime'
import { resolvePdaBottleByQrCode } from '@/services/pda/bottle'
import { lookupHebeiReturnBottle } from '@/services/api/hebeiFilling'
import { enterBarcodeSession, leaveBarcodeSession } from '@/services/pda/capture'
import { normalizeBottleNo } from '@/services/pda/shared'
import { cloneReweigh, createReweighId, reweighReceipt, isSameReturnReweighRound } from '@/services/pda/reweighDraft'

import { createReweighWorkStore } from '@/services/pda/reweighWorkStore'

const weightText = (value) => value == null ? '—' : `${Number(value).toFixed(1)} kg`
export function reweighChangeText(preview) {
	const old = preview.filling || {}
	const oldGross = old.reweigh?.gross_weight ?? old.gross_weight ?? old.weight_end
	const oldNet = old.reweigh?.net_weight ?? old.net_weight ?? old.label_net_weight
	const delta = (next, previous) => previous == null || next == null ? '—' : `${Number(next) - Number(previous) >= 0 ? '+' : ''}${(Number(next) - Number(previous)).toFixed(1)} kg`
	return `毛重：${weightText(oldGross)} → ${weightText(preview.gross_weight)}（${delta(preview.gross_weight, oldGross)}）\n标签净重：${weightText(oldNet)} → ${weightText(preview.net_weight)}（${delta(preview.net_weight, oldNet)}）\n本次灌装量：${weightText(old.fill_weight)} → ${weightText(preview.fill_weight)}（${delta(preview.fill_weight, old.fill_weight)}）`
}

function emptyDraft() {
	return { operationId: createReweighId(), bottleNo: '', date: '', preview: null, previousBasis: null, grossWeight: null, capture: null, frozen: null, receipt: null, reason: '现场复秤', remark: '' }
}

export function usePdaReweigh({ mode = 'filling', printing = null, scaleMode = 'hanging' } = {}) {
	const isReturn = mode === 'return'
	const isFloor = scaleMode === 'floor'
	const scaleLabel = isFloor ? '地秤' : '吊秤'
	const page = isFloor ? (isReturn ? 'pda-floor-return-reweigh' : 'pda-floor-reweigh') : isReturn ? 'pda-return-reweigh' : 'pda-reweigh'
	const pagePath = isReturn ? '/pages/pda/return-reweigh' : '/pages/pda/reweigh'
	const previewRequest = isReturn ? previewReturnReweighV1 : previewReweighV1
	const ownerId = String(getUser()?._id || '')
	const ownerMatches = () => ownerId && String(getUser()?._id || '') === ownerId
	const capabilities = getPdaBleScaleCapabilities()
	const nativeSupported = capabilities.transport === 'native' && capabilities.supported
	const current = ref(emptyDraft())
	const hebeiArchive = shallowRef(null)
	const currentHebeiArchive = computed(() => hebeiArchive.value?.operationId === current.value.operationId ? hebeiArchive.value : null)
	const hebeiArchiveHint = computed(() => {
		const result = currentHebeiArchive.value
		const queued = current.value.hebeiDueAt ? '已登记河北上报任务，扫码满15分钟后自动提交。' : ''
		if (!result) return queued
		const detail = result.state === 'failed' && !current.value.frozen ? result.message + '。可重扫本瓶重试。' : result.message
		return queued + detail
	})
	const round = ref(null)
	const pendingRound = ref(null)
	const pendingEndRound = ref(null), localRoundEnded = ref(false), lastEndedRound = ref(null)
	const roundReady = ref(!isReturn)
	const history = shallowRef([])
	const historySyncing = ref(false), historySyncError = ref('')
	let historySyncVersion = 0
	let historySyncMeta = null
	const message = ref(`请连接${scaleLabel}，再按扫描键选瓶。`)
	const error = ref('')
	const storageError = ref('')
	const draftLoading = ref(typeof uni.getStorage === 'function')
	let restorePromise = null
	const busy = ref(false)
	const submitting = ref(false)
	const active = ref(false)
	const scannerReady = ref(false)
	const pendingSession = ref('')
	const snapshot = ref(createEmptyPdaBleScaleSnapshot())
	const autoWeight = isFloor ? createFloorReweighWeight(1500) : createAutoReweighWeight(3000)
	let floorLastFrame = null
	const captureMinimum = ref(0)
	let autoSession = '', autoSequence = 0, autoStartedAt = 0
	let epoch = 0
	let lifecycleVersion = 0
	let stopping = Promise.resolve()
	let deactivated = false
	let unreadable = false
	let boundDevice = null
	const boundKey = isFloor ? 'pda_floor_scale_bound_device_v1' : 'pda_ble_scale_bound_device_v1'
	try { boundDevice = uni.getStorageSync(boundKey) || null; if (typeof boundDevice === 'string') boundDevice = JSON.parse(boundDevice) } catch (_) {}
	const scale = isFloor ? createFloorScaleSession(createFloorScaleNativeRuntime(uni), {
		onWeightFrame: acceptWeightFrame, onInterrupted: invalidateFloorReading
	}) : createPdaBleScaleSession({ preserveMeasurementOnReadTimeout: true, onWeightFrame: acceptWeightFrame, deviceId: boundDevice?.deviceId || '', deviceNamePrefix: 'NVK', divisionStepKg: 0.5, displayDecimals: 1 })
	// Explicit wrappers also work with uni-app's statically injected storage APIs.
	const store = createReweighWorkStore(ownerId, {
		getStorageSync: key => uni.getStorageSync(key),
		getStorage: key => readPdaStorage(uni, key),
		setStorageSync: (key, value) => uni.setStorageSync(key, value),
		removeStorageSync: key => uni.removeStorageSync(key)
	}, () => String(getUser()?._id || ''), isFloor ? (isReturn ? 'floor-return' : 'floor') : mode, { reuseImmutableChunks: nativeSupported })
	// A live floor reading is valid only in its active connection. Persist the
	// selected bottle/basis, but keep weights in memory until a submission freezes
	// them. This also prevents old drafts presenting a previous live measurement.
	function durableDraft(draft) {
		if (!isFloor || draft.frozen || draft.receipt?.saved) return draft
		return { ...draft, grossWeight: null, capture: null,
			preview: draft.preview ? { ...draft.preview, gross_weight: null, net_weight: null, fill_weight: null, label: null } : null }
	}
	function restoreSaved(saved) {
		if (saved) {
			current.value = durableDraft(saved.current); history.value = saved.history
			round.value = saved.metadata?.round || null; pendingRound.value = saved.metadata?.pendingRound || null
			historySyncMeta = saved.metadata?.historySyncMeta || null
			pendingEndRound.value = saved.metadata?.pendingEndRound || null
			localRoundEnded.value = saved.metadata?.localRoundEnded === true || (isFloor && saved.metadata?.floorRoundEnded === true); lastEndedRound.value = saved.metadata?.lastEndedRound || null
			if (!isReturn) { try { forgetSavedReweighOperations([current.value, ...history.value].filter(item => item.receipt?.saved).map(item => item.operationId)) } catch (_) { /* Optional submission-slot cleanup cannot invalidate the durable draft. */ } }
			message.value = localRoundEnded.value && !round.value ? '本轮已结束，历史请到复秤记录查询。点击“开始新一轮”后继续。' : `已恢复当前作业；未完成的称重可连接${scaleLabel}后继续。`
		}
	}
	function restoreFailed(cause) { unreadable = true; storageError.value = cause.message }
	function restoreDraft() {
		if (!draftLoading.value) return Promise.resolve()
		if (!restorePromise) restorePromise = store.loadAsync().then(restoreSaved).catch(restoreFailed).finally(() => { draftLoading.value = false })
		return restorePromise
	}
	if (!draftLoading.value) { try { restoreSaved(store.load()) } catch (cause) { restoreFailed(cause) } }
	const locked = computed(() => draftLoading.value || unreadable || !ownerMatches() || Boolean(current.value.frozen) || Boolean(pendingRound.value) || Boolean(pendingEndRound.value))
	const canCreate = computed(() => canPageAction(pagePath, 'create'))
	const canNext = computed(() => !busy.value && current.value.receipt?.saved === true)
	const entryRoundId = entry => entry.roundId || entry.frozen?.payload?.round_id || ''
	const roundHistory = computed(() => {
		const visibleRoundId = round.value?._id
		if (!visibleRoundId) return []
		const rows = history.value.filter(item => item.operationId !== current.value.operationId)
		if (current.value.receipt?.saved) rows.push(current.value)
		return rows.filter(item => item.receipt?.saved && entryRoundId(item) === visibleRoundId)
	})
	// A remotely changed return round must not hide unfinished older operations.
	const recoveryHistory = computed(() => history.value.filter(item => !item.receipt?.saved && entryRoundId(item) !== round.value?._id))
	function fail(text) { error.value = text; return false }
	function persist() {
		if (draftLoading.value || unreadable) return false
		try { history.value = store.save(durableDraft(current.value), history.value, { round: round.value, pendingRound: pendingRound.value, pendingEndRound: pendingEndRound.value, localRoundEnded: localRoundEnded.value, lastEndedRound: lastEndedRound.value, ...(isReturn ? { historySyncMeta } : {}) }); storageError.value = ''; return true }
		catch (cause) { storageError.value = cause.message; return false }
	}
	function editable() { return nativeSupported && active.value && canCreate.value && !locked.value && !busy.value && Boolean(round.value?._id) && (!isReturn || roundReady.value) && (!isFloor || Boolean(round.value?._id)) }
	function invalidateFloorReading(event = {}) {
		if (event.transient) autoWeight.suspend(); else autoWeight.interrupt(); floorLastFrame = null
		if (!isFloor || !active.value || busy.value || current.value.frozen || (!current.value.capture && current.value.grossWeight == null)) return
		current.value = { ...current.value, grossWeight: null, capture: null,
			preview: current.value.preview ? { ...current.value.preview, gross_weight: null, net_weight: null, fill_weight: null, label: null } : null }
		message.value = '等待地秤有效读数，恢复稳定后可保存。'
	}
	function returnMinimum() { return isReturn ? Number(current.value.preview?.bottle?.tare_weight) * 0.5 : 0 }
	function floorWeightProblem() {
		const gross = current.value.grossWeight, preview = current.value.preview
		const tare = Number(preview?.bottle?.tare_weight), basis = Number(preview?.basis?.gross_weight)
		if (gross == null || !Number.isFinite(gross)) return '请等待有效地秤读数'
		if (!(tare > 0) || !Number.isFinite(tare)) return '钢瓶档案缺少有效皮重，请核对档案'
		if (isReturn && gross < returnMinimum()) return `回瓶毛重须达到档案皮重的50%（至少 ${returnMinimum().toFixed(2)} kg）`
		if (gross <= 0) return '当前毛重须大于零才能保存。'
		if (!isReturn) {
			if (!(Math.round((gross - tare + Number.EPSILON) * 10) / 10 > 0)) return '复秤净重须大于零，当前重量不能保存。'
			if (!(basis > 0) || !Number.isFinite(basis)) return '回瓶依据缺少有效毛重，请重新核对'
			if (!(Math.round((gross - basis + Number.EPSILON) * 10) / 10 > 0)) return '本次灌装量须大于零，当前重量不能保存。'
		}
		return ''
	}
	const weightProblem = computed(() => isFloor && current.value.capture ? floorWeightProblem() : '')
	function floorCanSave() {
		if (!isFloor) return Boolean(current.value.capture)
		const f = floorLastFrame, c = current.value.capture, age = Date.now() - Number(f?.sampled_at), live = scale.getSnapshot()
		return Boolean(c?.stable && autoWeight.stable && !floorWeightProblem() && f && f.session_id === autoSession &&
			f.display_kg === c.gross_kg && f.device_id === c.device_id && age >= 0 && age <= FLOOR_REWEIGH_POLICY.freshMs &&
			live.is_connected && live.is_online && live.qualified_frame !== false)
	}
	const readingReady = computed(() => { snapshot.value.sampled_at; return floorCanSave() })

	function sameWork(version) { return active.value && ownerMatches() && epoch === version }
	function confirm(title, content) {
		return new Promise(resolve => uni.showModal({ title, content, confirmText: '确认', cancelText: '取消', success: result => resolve(Boolean(result.confirm)), fail: () => resolve(false) }))
	}

	function setText(key, value) {
		if (!editable() || !['remark', 'reason'].includes(key)) return
		current.value = { ...current.value, [key]: String(value || '') }; persist()
	}
	function previewArgs(grossWeight = current.value.grossWeight) {
		const draft = current.value
		if (isReturn) return { bottle_no: draft.bottleNo, round_id: draft.roundId || round.value?._id, ...(grossWeight != null ? { gross_weight: grossWeight } : {}) }
		return { bottle_no: draft.bottleNo, ...(draft.date ? { date: draft.date } : {}), ...(draft.preview?.filling?._id ? { filling_id: draft.preview.filling._id } : {}), ...(grossWeight != null ? { gross_weight: grossWeight } : {}) }
	}
	async function selectBottle(bottleNo, fillingId = '', scannedBottleId = '', scannedAt = null) {
		if (!editable()) return false
		const normalized = normalizeBottleNo(bottleNo)
		if (!normalized) return fail('请扫描或输入瓶号')
		if (current.value.bottleNo) return fail(current.value.bottleNo === normalized ? (isFloor ? '已选这瓶，重量会继续实时更新' : '已选这瓶，需要重称请点重新称重') : '请先保存这瓶，或点放弃这瓶')
		if (!snapshot.value.is_connected) return fail(`请先连接${scaleLabel}`)
		busy.value = true; error.value = ''
		const version = ++epoch
		try {
			const result = isReturn && scannedBottleId
				? await registerReturnScanV1({ bottle_no: normalized, round_id: round.value._id, bottle_id: scannedBottleId, scanned_at: scannedAt })
				: await previewRequest({ bottle_no: normalized, ...(isReturn ? { round_id: round.value._id } : fillingId ? { filling_id: fillingId } : {}) })
			if (!sameWork(version)) return false
			if (result?.code !== 0) return fail(result?.msg || (isReturn ? '无法读取此瓶回瓶复秤信息' : '无法核算此瓶，请核对回瓶记录'))
			if (scannedBottleId && result.data.bottle._id !== scannedBottleId) return fail('扫码瓶档已变化，请重新扫码')
			current.value = { ...current.value, bottleNo: result.data.bottle.bottle_no, date: result.data.date, preview: result.data, hebeiDueAt: result.data.hebei_due_at, ...(round.value ? { roundId: round.value._id } : {}) }
			if (!persist()) return false
		} catch (cause) { if (sameWork(version)) fail(cause.message || '瓶档读取失败'); return false }
		finally { busy.value = false }
		return startMeasurement()
	}
	async function checkHebeiArchive(bottle) {
		const operationId = current.value.operationId, lifecycle = lifecycleVersion
		const isResponseCurrent = () => active.value && ownerMatches() && lifecycleVersion === lifecycle &&
			current.value.operationId === operationId && current.value.bottleNo === bottle.bottle_no
		hebeiArchive.value = { operationId, state: 'loading', message: '正在核对河北瓶档' }
		try {
			const result = await lookupHebeiReturnBottle(bottle, { isResponseCurrent })
			if (!isResponseCurrent()) return
			if (result?.code !== 0) throw new Error(result?.msg || '查询失败')
			const record = result.data
			if (record?.bottle_id !== bottle._id || record.bottle_no !== bottle.bottle_no) throw new Error('查询结果与本瓶不符')
			const limit = bottle.max_fill_weight_kg
			const capacity = limit == null ? '限值表无此瓶号' : `表中最大充装量 ${limit} kg`
			const status = record.status ? `（${record.status}）` : ''
			const message = `河北瓶档已匹配${status}，内部编号 ${record.inner_no}，产品编号 ${record.product_no}。 ${capacity}`
			hebeiArchive.value = { operationId, state: 'matched', message }
		} catch (cause) {
			if (isResponseCurrent()) hebeiArchive.value = { operationId, state: 'failed',
				message: `河北瓶档待核：${cause.message || '查询失败'}` }
		}
	}
	async function scan(payload = {}) {
		if (!editable()) return
		const scannedAt = Date.now()
		const operationId = current.value.operationId
		const retryArchive = isReturn && current.value.bottleNo && (!currentHebeiArchive.value || currentHebeiArchive.value.state === 'failed')
		if (current.value.bottleNo && !retryArchive) return fail('请先完成这瓶，或点放弃这瓶')
		if (!snapshot.value.is_connected) return fail(`请先连接${scaleLabel}`)
		if (!retryArchive) busy.value = true
		const version = retryArchive ? epoch : ++epoch
		let result
		try { result = await resolvePdaBottleByQrCode(payload.rawText, { fresh: isReturn }) }
		catch (cause) { if (sameWork(version)) return fail(cause.message || '扫码查瓶失败'); return }
		finally { if (!retryArchive) busy.value = false }
		if (!sameWork(version)) return
		if (result?.code !== 0 || !result.data?.bottle_no) return fail(result?.msg || '钢瓶二维码未匹配')
		const scanned = result.data
		if (!isReturn) return selectBottle(scanned.bottle_no)
		if (!scanned._id) return fail('扫码未取得瓶档编号，请重新扫码')
		if (retryArchive) {
			if (!editable() || (currentHebeiArchive.value && currentHebeiArchive.value.state !== 'failed')) return
			if (current.value.preview?.bottle?._id !== scanned._id || current.value.bottleNo !== scanned.bottle_no) return fail('请重扫当前回瓶')
			error.value = ''
			if (!current.value.hebeiDueAt) {
				let registered
				try {
					registered = await registerReturnScanV1({ bottle_no: scanned.bottle_no, round_id: round.value._id, bottle_id: scanned._id, scanned_at: scannedAt })
				} catch (cause) {
					if (sameWork(version)) fail(cause.message || '扫码登记失败，请重扫本瓶')
					return false
				}
				if (!sameWork(version) || current.value.operationId !== operationId) return false
				if (registered?.code !== 0) return fail(registered?.msg || '河北扫码任务登记失败，请重扫本瓶')
				current.value.hebeiDueAt = registered.data.hebei_due_at
				if (!persist()) return false
			}
		} else if (!await selectBottle(scanned.bottle_no, '', scanned._id, scannedAt)) return false
		if (!active.value || !ownerMatches() || current.value.operationId !== operationId || current.value.preview?.bottle?._id !== scanned._id) return false
		void checkHebeiArchive(current.value.preview.bottle)
		return true
	}
	async function startMeasurement() {
		if (!editable() || !current.value.bottleNo) return false
		if (!snapshot.value.is_connected) return fail(isFloor ? '请先连接地秤' : `请先连接${scaleLabel}，再点击本瓶称重`)
		const version = epoch
		if (current.value.capture && !await confirm('重新称重', '清除这瓶尚未保存的重量，重新称一次。')) return false
		if (!sameWork(version) || locked.value || busy.value) return false
		current.value = { ...current.value, grossWeight: null, capture: null, preview: { ...current.value.preview, gross_weight: null, net_weight: null, fill_weight: null, label: null } }
		if (!persist()) return false
		error.value = ''
		autoWeight.reset(); floorLastFrame = null; captureMinimum.value = 0; autoSession = ''; autoSequence = 0
		pendingSession.value = isFloor ? scale.beginMeasurement(current.value.operationId) : scale.beginMeasurement()
		autoSession = pendingSession.value; autoStartedAt = Date.now()
		message.value = isFloor ? '重量实时更新，稳定后可保存。' : '等待称重，请把瓶子完全吊起。'
		return true
	}
	function acceptWeightFrame(frame) {
		if (!autoSession || frame.session_id !== autoSession || Number(frame.sampled_at) < autoStartedAt) return
		if (!editable() || !current.value.bottleNo) { autoWeight.interrupt(); return }
		const weight = autoWeight.feed(frame, current.value.preview?.bottle?.tare_weight, Date.now())
		if (isFloor) floorLastFrame = weight === null ? null : frame
		captureMinimum.value = Math.max(returnMinimum(), autoWeight.minimumWeight(current.value.preview?.bottle?.tare_weight))
		if (weight === null) { if (isFloor) invalidateFloorReading(); return }
		const stable = !isFloor || autoWeight.stable
		if (isFloor && (snapshot.value.display_kg !== frame.display_kg || current.value.capture?.stable !== stable || snapshot.value.qualified_frame === false)) snapshot.value = scale.getSnapshot()
		if (isFloor && current.value.grossWeight === weight && current.value.capture?.stable === stable && current.value.capture?.device_id === frame.device_id) return
		const capture = { sampled_at: frame.sampled_at, device_id: frame.device_id, stable_seq: ++autoSequence, measurement_id: frame.session_id, stable, raw: frame.raw || '', ...(isFloor ? { scale_type: 'floor', bottle_no: current.value.bottleNo, gross_kg: weight } : {}) }
		pendingSession.value = ''
		const preview = current.value.preview
		const subtract = value => value != null && Number.isFinite(Number(value)) ? Math.round((weight - Number(value)) * 10) / 10 : null
		// Use the selected server basis for live display. Submit still revalidates it and
		// obtains authoritative weights/label; automatic corrections add no network busy state.
		current.value = { ...current.value, grossWeight: weight, capture, preview: {
			...preview, gross_weight: weight, net_weight: subtract(preview?.bottle?.tare_weight),
			...(!isReturn ? { fill_weight: subtract(preview?.basis?.gross_weight), label: null } : {})
		} }
		// No native storage calls in the continuous receive/invalidation path.
		// Frozen submissions still use the verified durable store before sending.
		if (!isFloor) persist()
		message.value = isFloor && floorWeightProblem() || (isReturn && weight < returnMinimum() ? `回瓶毛重须达到档案皮重的50%（至少 ${returnMinimum().toFixed(2)} kg）` : weight <= 0 ? '当前毛重须大于零才能保存。' : stable ? '重量稳定，可以保存。' : '重量实时更新中。')
	}

	const unsubscribe = scale.onSnapshot(next => {
		if (isFloor || !sameWeighDisplay(snapshot.value, next)) snapshot.value = next
		if (isFloor && (!next.is_connected || !next.is_online || next.qualified_frame === false)) invalidateFloorReading({ transient: next.is_connected && next.is_online && next.interruption_transient })
		if (autoSession && (next.session_id !== autoSession || (!isFloor && !next.is_connected))) { autoSession = ''; autoWeight.reset(); captureMinimum.value = 0 }
		if (pendingSession.value && (next.session_id !== pendingSession.value || (!isFloor && !next.is_connected))) { pendingSession.value = ''; message.value = isFloor ? '等待地秤实时读数。' : `${scaleLabel}已断开，请连接后点本瓶称重。` }
	})
	async function connect(forcePick = false) {
		if (!nativeSupported || !active.value || busy.value) return false
		pendingSession.value = ''; busy.value = true; error.value = ''
		const version = ++epoch
		try {
			const permission = await ensurePdaBleRuntimePermission()
			if (!sameWork(version)) return false
			if (permission?.code !== 0) return fail(permission?.msg || '请允许蓝牙权限')
			if (isFloor && snapshot.value.is_connected) { await scale.disconnect(); if (!sameWork(version)) return false }
			if (forcePick || !boundDevice?.deviceId) {
				const found = await scale.discoverDevices()
				if (!sameWork(version)) return false
				if (found?.code !== 0 || !found.data?.length) return fail(found?.msg || `未发现${scaleLabel}`)
				const index = await new Promise(resolve => uni.showActionSheet({ itemList: found.data.map(item => `${item.name || item.localName || scaleLabel} (${item.deviceId.slice(-6)})`), success: result => resolve(result.tapIndex), fail: () => resolve(-1) }))
				if (!sameWork(version) || index < 0) return false
				boundDevice = found.data[index]
				scale.updateProfile({ deviceId: boundDevice.deviceId })
			}
			const result = await scale.connect({ preferredDeviceId: boundDevice.deviceId })
			if (!sameWork(version)) { await scale.stop(); return false }
			if (result?.code !== 0) return fail(`${result?.msg || '连接失败'}；可点击更换${scaleLabel}重新选择`)
			try { uni.setStorageSync(boundKey, boundDevice) } catch (_) {}
			if (isFloor && current.value.bottleNo && !current.value.frozen) {
				autoWeight.reset(); floorLastFrame = null
				autoSession = scale.beginMeasurement(current.value.operationId); pendingSession.value = autoSession; autoStartedAt = Date.now()
			}
			message.value = isFloor && current.value.bottleNo ? '已连接，重量继续实时更新。' : current.value.capture ? `${scaleLabel}已连接，已称重量保留。` : `${scaleLabel}已连接，请扫码选瓶。`
			return true
		} catch (cause) { return fail(cause.message || `${scaleLabel}连接失败`) }
		finally { busy.value = false }
	}
	async function disconnect() { pendingSession.value = ''; await scale.disconnect(); message.value = isFloor ? '地秤已断开，连接后继续读取。' : `${scaleLabel}已断开，已称重量保留。` }
	function stopMeasurement(clearOffset = true) { if (isFloor) scale.endMeasurement?.(clearOffset); autoSession = ''; autoWeight.reset(); captureMinimum.value = 0; pendingSession.value = '' }
	function cancelMeasurement() { stopMeasurement(); message.value = '已停止取重，点本瓶称重可继续。' }
	function applyReceipt(response, operationId, target = current.value, directResponse = false, allowPrint = true) {
		const receipt = reweighReceipt(response, operationId, target?.receipt)
		// A direct pre-write rejection may omit its ID. Queries must explicitly identify the original operation.
		const matched = response?.data?.operation_id === operationId || (directResponse && !response?.data?.operation_id)
		if (!isReturn && response?.code === 0 && response.data?.operation_id === operationId && receipt.saved
			&& ownerMatches() && target?.roundId === round.value?._id && round.value) {
			const bottles = [...new Set([...(round.value.bottle_nos || []), normalizeBottleNo(target.bottleNo)])]
			round.value = { ...round.value, bottle_nos: bottles, bottle_count: bottles.length }
		}
		if (isReturn && matched && receipt.saved) {
			if (!response.msg) receipt.message = '回瓶复秤已保存'
			if (response.data?.round?._id === round.value?._id) round.value = response.data.round
		}
		if (response?.data?.rejected === true && matched && !receipt.saved) {
			receipt.rejected = true
			receipt.status = 'rejected'
			receipt.message = response.msg || response.data.last_error || '本次提交未保存，请重新核对后保存'
		}
		if (current.value.operationId === operationId && current.value.frozen?.payload.operation_id === operationId && receipt.rejected && !current.value.receipt?.saved) {
			current.value = { ...current.value, operationId: createReweighId(), frozen: null, receipt: null }
			fail(receipt.message)
		} else if (current.value.operationId === operationId) current.value = { ...current.value, receipt }
		else history.value = history.value.map(item => item.operationId === operationId ? { ...item, receipt } : item)
		if (current.value.operationId === operationId && receipt.saved) stopMeasurement(false)
		const persisted = persist()
		if (allowPrint && !isReturn && persisted && active.value && ownerMatches()) {
			const entry = current.value.operationId === operationId ? current.value : history.value.find(item => item.operationId === operationId)
			try { printing?.confirmed(entry, response?.data?.operation_id === operationId) } catch (_) { /* Printing never changes save outcome. */ }
		}
		return receipt
	}
	async function sendFrozen() {
		const frozen = current.value.frozen
		if (!frozen || !ownerMatches() || !active.value || !canCreate.value) return false
		if (!persist()) return false
		try {
			const response = await (isReturn ? saveReturnReweighV1 : frozen.mode === 'correct' ? correctReweighV1 : createReweighV1)(cloneReweigh(frozen.payload))
			const receipt = applyReceipt(response, frozen.payload.operation_id, current.value, true)
			if (receipt.rejected) return false
			if (response?.code !== 0) fail(response.msg || '还没确认是否保存成功，请查询保存结果')
			return response?.code === 0
		} catch (cause) { applyReceipt({ msg: cause.message || '网络中断，还没确认是否保存成功' }, frozen.payload.operation_id); return false }
	}
	async function submit() {
		if (isReturn && current.value.grossWeight != null && current.value.grossWeight < returnMinimum()) return fail(`回瓶毛重须达到档案皮重的50%（至少 ${returnMinimum().toFixed(2)} kg）`)
		if (isFloor) {
			const c = current.value.capture
			if (!c || c.scale_type !== 'floor' || !c.stable || !c.measurement_id || c.bottle_no !== current.value.bottleNo ||
				c.gross_kg !== current.value.grossWeight)
				return fail('请先取得当前钢瓶的有效地秤重量')
			if (floorWeightProblem()) return fail(floorWeightProblem())
			if (!floorCanSave()) return fail('请等待当前有效重量稳定后保存')
			current.value = { ...current.value, capture: { ...c, sampled_at: floorLastFrame.sampled_at, raw: floorLastFrame.raw || '' } }
		}
		autoWeight.interrupt()
		if (!editable() || !current.value.capture) return fail('请先完成本瓶稳定称重')
		busy.value = true; submitting.value = true; error.value = ''
		const version = epoch
		try {
			const response = await previewRequest(previewArgs())
			if (!sameWork(version)) return false
			if (response?.code !== 0) return fail(response?.msg || '提交前核算失败')
			const preview = response.data
			const old = current.value.previousBasis || current.value.preview
			if (preview.context_hash !== old?.context_hash) {
				const text = isReturn
					? `档案或原回瓶复秤记录已有变化，请核对后确认。\n皮重：${weightText(old?.bottle?.tare_weight)} → ${weightText(preview.bottle.tare_weight)}\n净重：${weightText(old?.net_weight)} → ${weightText(preview.net_weight)}`
					: `皮重或上次回瓶重量有变化，请核对。\n皮重：${weightText(old?.bottle?.tare_weight)} → ${weightText(preview.bottle.tare_weight)}\n回瓶毛重：${weightText(old?.basis?.gross_weight)} → ${weightText(preview.basis.gross_weight)}\n标签净重：${weightText(old?.net_weight)} → ${weightText(preview.net_weight)}\n本次灌装量：${weightText(old?.fill_weight)} → ${weightText(preview.fill_weight)}`
				if (!await confirm('称重资料有变化', text) || !sameWork(version)) return false
			}
			if (isReturn && isSameReturnReweighRound(preview) && (!await confirm('确认再次回瓶复秤', `此瓶已有回瓶复秤记录。\n毛重：${weightText(preview.previous.gross_weight)} → ${weightText(preview.gross_weight)}\n净重：${weightText(preview.previous.net_weight)} → ${weightText(preview.net_weight)}\n保存后使用本次称重作为回瓶依据，原称重保留。相同瓶号本轮只统计一次。`) || !sameWork(version))) return false
			if (preview.mode === 'correct') {
				if (!String(current.value.reason || '').trim()) return fail('请填写更正原因')
				if (!await confirm('确认更正原灌装记录', `${reweighChangeText(preview)}\n原因：${current.value.reason}\n确认后更新原记录，不新增灌装。`) || !sameWork(version)) return false
			}
			const payload = { operation_id: current.value.operationId, bottle_no: current.value.bottleNo, date: preview.date, gross_weight: current.value.grossWeight, context_hash: preview.context_hash,
				capture_method: 'ble', capture: cloneReweigh(current.value.capture), remark: current.value.remark,
				...(isReturn ? { round_id: current.value.roundId } : { return_after_save: true }),
				...(preview.mode === 'correct' ? { filling_id: preview.filling._id, expected_source_version: preview.filling.source_version, reason: current.value.reason } : {}) }
			current.value = { ...current.value, preview, previousBasis: null, frozen: { mode: preview.mode, payload, ...(!isReturn ? { label: cloneReweigh(preview.label) } : {}) } }
			if (!isReturn) { try { printing?.arm(current.value) } catch (_) {} }
			return await sendFrozen()
		} catch (cause) { return fail(cause.message || '提交前核算失败') }
		finally { submitting.value = false; busy.value = false }
	}
	async function query(operationId = current.value.operationId, retry = false) {
		if (busy.value || !nativeSupported || !active.value || !ownerMatches() || unreadable || !canCreate.value) return false
		const target = current.value.operationId === operationId ? current.value : history.value.find(item => item.operationId === operationId)
		if (!target?.frozen) return false
		busy.value = true; error.value = ''
		try {
			if (!persist()) return false
			const response = await (isReturn ? getReturnReweighV1 : getReweighOperationV1)(operationId)
			const receipt = applyReceipt(response, operationId, target)
			if (receipt.rejected) return false
			if (retry && response?.code === 404 && current.value.operationId === operationId && !target.receipt?.saved) return await sendFrozen()
			if (retry && response?.code === 0 && response.data?.operation_id === operationId && !response.data?.complete && active.value && ownerMatches()) {
				const retried = await (isReturn ? saveReturnReweighV1(cloneReweigh(target.frozen.payload)) : retryReweighOperationV1(operationId))
				const retryReceipt = applyReceipt(retried, operationId, current.value.operationId === operationId ? current.value : history.value.find(item => item.operationId === operationId))
				if (retryReceipt.rejected) return false
			}
			return response?.code === 0
		} catch (cause) { applyReceipt({ msg: cause.message || '查询失败，这笔记录已保留，请重试查询' }, operationId, target); return false }
		finally { busy.value = false }
	}
	async function nextBottle() {
		if (busy.value || unreadable || !ownerMatches() || !active.value) return false
		if (current.value.frozen && !current.value.receipt?.saved) return fail('还没确认是否保存成功，请查询或重试保存')
		const version = epoch
		if (!current.value.frozen && (current.value.bottleNo || current.value.capture) && !await confirm('放弃本瓶草稿', '当前瓶尚未提交，确认放弃已选瓶号和称重结果？')) return false
		if (!sameWork(version)) return false
		const old = current.value
		const previousHistory = history.value
		if (old.frozen) history.value = [...history.value.filter(item => item.operationId !== old.operationId), cloneReweigh(old)]
		current.value = emptyDraft()
		if (!persist()) { current.value = old; history.value = previousHistory; return false }
		epoch += 1; stopMeasurement(!old.receipt?.saved); error.value = ''; message.value = '请扫描下一瓶。'
		return true
	}
	function newLocalRound() {
		return { _id: createReweighId(), created_at: Date.now(), bottle_nos: [], bottle_count: 0 }
	}
	async function restoreRoundHistory({ force = false } = {}) {
		if (!isReturn || !active.value || !ownerMatches() || unreadable || !round.value?._id) return false
		const age = Date.now() - Number(historySyncMeta?.at || 0)
		if (!force && historySyncMeta?.roundId === round.value._id && age >= 0 && age < (historySyncMeta.complete ? 60000 : 15000)) {
			if (!historySyncMeta.complete) historySyncError.value = '本轮历史暂未同步，已保留本机记录；请稍后刷新瓶数重试。'
			return Boolean(historySyncMeta.complete)
		}
		const roundId = round.value._id, lifecycle = lifecycleVersion, version = ++historySyncVersion
		const valid = () => active.value && ownerMatches() && lifecycle === lifecycleVersion && version === historySyncVersion && round.value?._id === roundId
		historySyncing.value = true; historySyncError.value = ''
		try {
			let cursor = ''
			const cursors = new Set(), restored = new Map()
			do {
				const response = await listReturnReweighRoundRecordsV1({ round_id: roundId, cursor, page_size: 50 }, { shouldContinue: valid })
				if (!valid()) return false
				if (response?.code !== 0) throw new Error(response?.msg || '本轮记录补齐失败')
				const data = response.data
				if (!Array.isArray(data?.rows) || (data.has_more && (!data.next_cursor || cursors.has(data.next_cursor)))) throw new Error('本轮记录读取不完整，请刷新统计重试')
				for (const row of data.rows) {
					if (!row.operation_id || row.round_id !== roundId || typeof row.bottle_no !== 'string' || row.status !== 'complete') throw new Error('本轮记录归属或状态不完整，请重试')
					restored.set(row.operation_id, { operationId: row.operation_id, roundId, bottleNo: row.bottle_no, date: row.weighed_at,
						grossWeight: row.gross_weight, capture: row.capture || null, preview: { net_weight: row.net_weight, bottle: { tare_weight: row.tare_weight } },
						receipt: { saved: true, complete: true, fillingId: row.id, operationId: row.operation_id, message: '回瓶复秤已保存' } })
				}
				cursor = data.has_more ? data.next_cursor : ''
				if (cursor) cursors.add(cursor)
			} while (cursor)
			// Merge only after every page succeeds. Do not replace a live draft or a pending local receipt.
			const known = new Set([...history.value.map(item => item.operationId), current.value.operationId])
			const missing = [...restored.values()].filter(item => !known.has(item.operationId))
			const previous = history.value, previousMeta = historySyncMeta
			if (missing.length) {
				history.value = [...history.value, ...missing].sort((a, b) => Number(a.capture?.sampled_at || 0) - Number(b.capture?.sampled_at || 0))
			}
			historySyncMeta = { roundId, at: Date.now(), complete: true }
			if (!persist()) { history.value = previous; historySyncMeta = previousMeta; throw new Error('本轮记录未能缓存，原记录保留') }
			return true
		} catch (cause) {
			if (valid()) {
				historySyncMeta = { roundId, at: Date.now(), complete: false }
				persist()
				const text = String(cause.message || '')
				historySyncError.value = /限流|throttl|too many|rate.?limit/i.test(text)
					? '服务暂时繁忙，本轮历史尚未同步；已保留本机记录，请稍后刷新瓶数重试。'
					: `${text || '本轮历史暂未同步'}；已保留本机记录，请稍后刷新瓶数重试。`
			}
			return false
		} finally { if (version === historySyncVersion) historySyncing.value = false }
	}
	async function refreshRound({ refreshHistory = true } = {}) {
		if (!isReturn) return ownerMatches() && active.value && !unreadable && persist()
		if (!isReturn || busy.value || !active.value || !ownerMatches() || unreadable) return false
		busy.value = true; roundReady.value = false; error.value = ''
		const version = epoch
		try {
			const response = await getReturnReweighRoundV1({ shouldContinue: () => sameWork(version) })
			if (!sameWork(version)) return false
			if (response?.code !== 0) return fail(response?.msg || '本轮统计读取失败，请重试')
			if (!pendingEndRound.value) round.value = response.data?.round || null
			roundReady.value = true
			if (!round.value && !pendingRound.value) message.value = `请先开始本轮回瓶复秤，再连接${scaleLabel}、扫码称重。`
			const saved = persist()
			if (saved) void restoreRoundHistory({ force: refreshHistory })
			return saved
		} catch (cause) { if (sameWork(version)) fail(cause.message || '本轮统计读取失败，请重试'); return false }
		finally { busy.value = false }
	}
	async function startRound() {
		if (pendingEndRound.value) return fail('请先确认上轮结束结果')
		if (!nativeSupported || busy.value || !active.value || !ownerMatches() || unreadable || !canCreate.value) return false
		if (current.value.frozen && !current.value.receipt?.saved) return fail('请先确认本瓶保存完成，再开始新一轮')
		if (current.value.bottleNo && !current.value.receipt?.saved) return fail('请先保存或放弃这瓶，再开始新一轮')
		if (history.value.some(item => item.frozen && !item.receipt?.saved)) return fail('还有记录未确认保存，请先查询保存结果')
		const version = epoch
		if (!isReturn) {
			if (round.value && (!await confirm('开始新一轮罐装复秤', `本轮已保存 ${round.value.bottle_count} 瓶。只重新计算本机本账号的瓶数，已保存记录保留。`) || !sameWork(version) || busy.value)) return false
			const previous = { round: round.value, current: current.value, history: history.value, ended: localRoundEnded.value, last: lastEndedRound.value }
			if (current.value.frozen) history.value = [...history.value.filter(item => item.operationId !== current.value.operationId), cloneReweigh(current.value)]
			round.value = newLocalRound(); current.value = emptyDraft(); localRoundEnded.value = false; lastEndedRound.value = null
			if (!persist()) { round.value = previous.round; current.value = previous.current; history.value = previous.history; localRoundEnded.value = previous.ended; lastEndedRound.value = previous.last; return false }
			stopMeasurement(); epoch += 1
			message.value = '新一轮已开始，同瓶只算一瓶。'
			return true
		}
		if (!pendingRound.value) {
			if (!roundReady.value) return fail('请先刷新本轮统计')
			if (round.value && (!await confirm('开始新一轮回瓶复秤', `本轮已复秤 ${Number(round.value.bottle_count || 0)} 瓶。开始新一轮后计数从 0 开始，已保存的回瓶复秤记录继续保留。`) || !sameWork(version) || busy.value)) return false
			pendingRound.value = { round_id: createReweighId(), expected_round_id: round.value?._id || '' }
		}
		if (!persist()) return false
		busy.value = true; error.value = ''
		try {
			const response = await startReturnReweighRoundV1(cloneReweigh(pendingRound.value))
			if (!sameWork(version)) return false
			if (response?.code !== 0) {
				if (response?.data?.rejected === true) { pendingRound.value = null; roundReady.value = false; persist() }
				return fail(response?.msg || '还没确认新一轮是否开始，请点重试开始本轮')
			}
			if (response.data?.round?._id !== pendingRound.value.round_id) return fail('暂时无法确认本轮，请点重试开始本轮')
			round.value = response.data.round; pendingRound.value = null; roundReady.value = true; localRoundEnded.value = false; lastEndedRound.value = null
			historySyncVersion++; historySyncing.value = false; historySyncError.value = ''
			if (current.value.frozen) history.value = [...history.value.filter(item => item.operationId !== current.value.operationId), cloneReweigh(current.value)]
			current.value = emptyDraft(); pendingSession.value = ''; epoch += 1
			message.value = `本轮已开始，请连接${scaleLabel}并扫描回瓶。`
			return persist()
		} catch (cause) { if (sameWork(version)) fail(`${cause.message || '网络中断'}；还没确认新一轮是否开始，请点重试开始本轮`); return false }
		finally { busy.value = false }
	}
	async function endRound() {
		if ((!round.value && !pendingEndRound.value) || !nativeSupported || busy.value || !active.value || !ownerMatches() || unreadable || !canCreate.value || pendingRound.value) return false
		if (current.value.bottleNo && !current.value.receipt?.saved) return fail('请先保存或放弃这瓶，再结束本轮')
		if (history.value.some(item => item.frozen && !item.receipt?.saved)) return fail('还有记录未确认保存，请先查询保存结果')
		const version = epoch
		if (!pendingEndRound.value && (!await confirm(isReturn ? '结束本轮回瓶复秤' : isFloor ? '结束本轮地秤复秤' : '结束本轮罐装复秤', `本轮已保存 ${round.value.bottle_count} 瓶。结束后保留记录，点击“开始新一轮”后继续称重。`) || !sameWork(version) || busy.value)) return false
		if (isReturn && !pendingEndRound.value) {
			pendingEndRound.value = { round_id: round.value._id }
		}
		if (isReturn && !persist()) return false
		busy.value = true; error.value = ''
		try {
			let nextRound = null
			if (isReturn) {
				const response = await endReturnReweighRoundV1(cloneReweigh(pendingEndRound.value))
				if (!sameWork(version)) return false
				if (response?.code !== 0 || response.data?.ended_round_id !== pendingEndRound.value.round_id) return fail(response?.msg || '结束本轮结果待确认，请重试结束本轮')
				nextRound = response.data.round || null
			}
			const previous = { round: round.value, current: current.value, history: history.value, ended: localRoundEnded.value, last: lastEndedRound.value, pending: pendingEndRound.value }
			if (current.value.frozen) history.value = [...history.value.filter(item => item.operationId !== current.value.operationId), cloneReweigh(current.value)]
			round.value = nextRound; current.value = emptyDraft(); localRoundEnded.value = true; lastEndedRound.value = null; pendingEndRound.value = null
			if (!persist()) {
				round.value = previous.round; current.value = previous.current; history.value = previous.history; localRoundEnded.value = previous.ended; lastEndedRound.value = previous.last; pendingEndRound.value = previous.pending
				return false
			}
			historySyncVersion++; historySyncing.value = false; historySyncError.value = ''
			epoch++; stopMeasurement()
			message.value = nextRound ? '原轮次已结束，已恢复其他页面开始的新轮次。' : '本轮已结束，已保存记录保留。点击“开始新一轮”后继续。'
			return true
		} catch (cause) { if (sameWork(version)) fail(`${cause.message || '网络中断'}；结束结果待确认，请重试结束本轮`); return false }
		finally { busy.value = false }
	}
	async function activate() {
		deactivated = false
		const version = ++lifecycleVersion
		await stopping
		if (version !== lifecycleVersion) return false
		await restoreDraft()
		if (version !== lifecycleVersion) return false
		active.value = true
		if (unreadable) return false
		if (!nativeSupported) return fail('请在 PDA 应用中打开复秤')
		if (isReturn) { roundReady.value = false; await refreshRound({ refreshHistory: false }) }
		else if (!round.value && !localRoundEnded.value && !unreadable && ownerMatches()) {
			round.value = newLocalRound()
			// Legacy frozen submissions predate this local round; never back-count them.
			if (current.value.bottleNo && !current.value.frozen) current.value = { ...current.value, roundId: round.value._id }
			if (!persist()) return false
		}
		if (!active.value || version !== lifecycleVersion || !ownerMatches()) return false
		try {
			const result = await enterBarcodeSession({ page, onResult: scan, activeTarget: { page, target: 'reweigh.bottleNo', label: isReturn ? '回瓶复秤瓶号' : '复秤瓶号', scope: 'reweigh', field: 'bottleNo' } })
			if (!active.value || version !== lifecycleVersion || !ownerMatches()) { await leaveBarcodeSession({ page }); return false }
			scannerReady.value = result?.code === 0
			if (!scannerReady.value) fail(result?.msg || '扫描键暂不可用，请手输瓶号')
		} catch (cause) { fail(cause.message || '扫描头初始化失败') }
	}
	async function deactivate() {
		hebeiArchive.value = null
		if (deactivated) return stopping
		deactivated = true
		if (!isReturn) printing?.close()
		historySyncVersion++; historySyncing.value = false; historySyncError.value = ''
		autoSession = ''; autoWeight.reset(); floorLastFrame = null; captureMinimum.value = 0
		if (isFloor && !current.value.frozen && !current.value.receipt?.saved) message.value = '请连接地秤，等待当前钢瓶的新读数。'
		current.value = durableDraft(current.value)
		active.value = false; epoch += 1; lifecycleVersion += 1; pendingSession.value = ''; scannerReady.value = false
		persist()
		stopping = Promise.allSettled([stopping, scale.stop(), leaveBarcodeSession({ page, reason: 'page-hidden' })])
		await stopping
	}
	onBeforeUnmount(() => { unsubscribe(); void deactivate() })
	return { draftLoading, captureMinimum, current, history, roundHistory, recoveryHistory, historySyncing, historySyncError, message, error, storageError, busy, submitting, active, scannerReady, pendingSession, snapshot, nativeSupported, locked, canCreate, canNext, round, roundReady, pendingRound, pendingEndRound, lastEndedRound, localRoundEnded, startRound, endRound, refreshRound,
		selectBottle, startMeasurement, cancelMeasurement, connect, disconnect, submit, query, nextBottle, activate, deactivate, setText, hebeiArchiveHint,
		readingReady, weightProblem }
}
