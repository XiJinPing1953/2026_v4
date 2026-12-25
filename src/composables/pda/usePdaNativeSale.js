import { sameWeighDisplay } from '@/services/pda/weighStatus'
import { parseFillingLabel, resolveFillingLabel, resolveLatestFillingByBottle } from '@/services/pda/fillingLabel'
import { driverBottleCheck } from '@/services/pda/driverSaleFeedback'
import { usePdaSalePrinter } from '@/composables/pda/usePdaSalePrinter'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { usePdaSaleForm } from '@/composables/pda/usePdaSaleForm'
import { getUser } from '@/services/auth'
import { canPageAction } from '@/services/pageAcl'
import { findPdaBottleByNo, resolvePdaBottleByQrCode } from '@/services/pda/bottle'
import { resolvePdaCustomerByQrCode, resolvePdaCustomerPricing } from '@/services/pda/customer'
import { createAutoReweighWeight } from '@/services/pda/autoReturnWeight'
import { createPdaBleScaleSession, createEmptyPdaBleScaleSnapshot, ensurePdaBleRuntimePermission } from '@/services/pda/bleScale'
import { enterBarcodeSession, leaveBarcodeSession } from '@/services/pda/capture'
import {
	PDA_FILLING_LABEL_LOCATION_SOURCE,
	PDA_LOCATION_ERROR_INTERRUPTED_BACKGROUND,
	PDA_LOCATION_ERROR_INTERRUPTED_CONTEXT_CHANGED,
	PDA_MANUAL_LOCATION_SOURCE,
	PDA_SCAN_LOCATION_SOURCE,
	createPdaScanLocationFailure,
	createPdaScanLocationPending,
	normalizePdaScanLocation
} from '@/services/pda/location'
import { validatePdaBottleSaleForm } from '@/services/pda/sale'
import { normalizeBottleNo, todayDate } from '@/services/pda/shared'

export function isNativeSaleRowWeighed(row, type) {
	return Boolean(row?.bottleId && row?.bottleNo && row?.weightSource && Number(row.gross) > 0
		&& row.tare !== '' && row.tare != null && Number(row.tare) >= 0
		&& row.net !== '' && row.net != null && Number.isFinite(Number(row.net))
		&& (type === 'back' || Number(row.net) > 0)
		&& Math.abs(Number(row.gross) - Number(row.tare) - Number(row.net)) < 0.001)
}

export function usePdaNativeSale({ locate, stopLocation }) {
	const active = ref(false)
	const printer = usePdaSalePrinter(() => active.value)
	const sale = usePdaSaleForm({}, printer)
	const { form, selectedCustomer, submissionLocked } = sale
	const ownerId = String(getUser()?._id || getUser()?.id || '')
	const ownerMatches = () => ownerId && String(getUser()?._id || getUser()?.id || '') === ownerId
	const canCreate = computed(() => canPageAction('/pages/pda/sale-create', 'create'))
	const busy = ref(false)
	const error = ref('')
	const message = ref('请先选择客户')
	const currentId = ref('')
	const changes = ref([])
	const snapshot = ref(createEmptyPdaBleScaleSnapshot())
	const step = computed(() => sale.pdaStep.value || (sale.draftStep.value === 3 ? 4 : sale.draftStep.value))
	const direction = computed(() => step.value === 3 ? 'back' : 'out')
	const rowsFor = type => type === 'back' ? form.value.backItems : form.value.outItems
	const populated = type => rowsFor(type).filter(row => normalizeBottleNo(row.bottleNo))
	const outRows = computed(() => populated('out'))
	const backRows = computed(() => populated('back'))
	const rows = computed(() => populated(direction.value))
	const current = computed(() => rows.value.find(row => row.rowId === currentId.value) || null)
	const weighed = row => isNativeSaleRowWeighed(row, direction.value)
	const locked = computed(() => submissionLocked.value || sale.vehicleRevoked.value || !ownerMatches() || !canCreate.value)
	let epoch = 0
	let lifecycle = 0
	let busyOwner = null
	let locationSession = 0
	let locationContextGeneration = 0
	let stopping = Promise.resolve()
	let permissionTicket = null
	let measurement = null
	let boundDevice = null
	function beginBusy(owner = Symbol('busy')) {
		busyOwner = owner
		busy.value = true
		return owner
	}
	function endBusy(owner) {
		if (busyOwner === owner) {
			busyOwner = null
			busy.value = false
		}
	}
	function releaseBusy() {
		busyOwner = null
		busy.value = false
	}
	const autoWeight = createAutoReweighWeight()
	const captureMinimum = ref(0)
	try {
		boundDevice = uni.getStorageSync('pda_ble_scale_bound_device_v1') || null
		if (typeof boundDevice === 'string') boundDevice = JSON.parse(boundDevice)
	} catch (_) {}
	const scale = createPdaBleScaleSession({ preserveMeasurementOnReadTimeout: true, deviceId: boundDevice?.deviceId || '', deviceNamePrefix: 'NVK', divisionStepKg: 0.5, displayDecimals: 1, onWeightFrame: acceptFrame })
	const editable = () => active.value && !locked.value && !busy.value
	const fail = text => { error.value = text; return false }
	const context = () => ({ epoch, customerId: form.value.customerId, vehicleNo: form.value.vehicleNo, step: step.value })
	const same = ticket => active.value && ownerMatches() && ticket.epoch === epoch && ticket.vehicleNo === form.value.vehicleNo && ticket.customerId === form.value.customerId && ticket.step === step.value
	const confirm = (title, content) => new Promise(resolve => uni.showModal({ title, content, success: result => resolve(Boolean(result.confirm)), fail: () => resolve(false) }))
	function freeze() { measurement = null; autoWeight.reset(); captureMinimum.value = 0 }
	function invalidate() { epoch++; freeze(); sale.invalidateAsyncWork() }
	function selectStep(next) {
		invalidate()
		sale.pdaStep.value = next
		sale.draftStep.value = next === 4 ? 3 : next === 1 ? 1 : 2
		currentId.value = populated(next === 3 ? 'back' : 'out').find(row => !isNativeSaleRowWeighed(row, next === 3 ? 'back' : 'out'))?.rowId || ''
		error.value = ''
		const isBottleSale = form.value.priceUnit === 'bottle'
		message.value = next === 2
			? (isBottleSale ? '扫瓶码或手输瓶号登记出瓶' : '扫描出瓶，称好后再扫下一瓶')
			: next === 3
				? (isBottleSale ? '扫瓶码或手输瓶号登记回瓶' : '扫描回瓶，称好后再扫下一瓶')
				: ''
	}
	function beginRow(row) {
		freeze()
		currentId.value = row.rowId
		const sessionId = scale.beginMeasurement()
		measurement = { ...context(), rowId: row.rowId, bottleNo: row.bottleNo, type: direction.value, sessionId, startedAt: Date.now(), sequence: 0 }
		message.value = `${row.bottleNo} 号瓶：等待称重`
	}
	function acceptFrame(frame) {
		const target = measurement
		if (!target || !same(target) || locked.value || sale.contextIssue.value || busy.value || frame.session_id !== target.sessionId
			|| frame.sampled_at < target.startedAt || !snapshot.value.is_connected) return
		const index = rowsFor(target.type).findIndex(row => row.rowId === target.rowId && row.bottleNo === target.bottleNo)
		if (index < 0 || currentId.value !== target.rowId) return freeze()
		const weight = autoWeight.feed(frame, rowsFor(target.type)[index].tare)
		captureMinimum.value = autoWeight.minimumWeight(rowsFor(target.type)[index].tare)
		if (weight === null) return
		const result = sale.applyScaleWeightToRow(target.type, index, {
			...snapshot.value, frame_raw: frame.raw || '', session_id: target.sessionId, weight_kg: weight, sampled_at: frame.sampled_at,
			is_online: true, is_stable: true, stable_seq: ++target.sequence, measurement_started_at: target.startedAt
		}, { sessionId: target.sessionId })
		if (result.code !== 0) return fail(target.type === 'out' && Number(weight) <= Number(rowsFor(target.type)[index].tare)
			? '重量偏小，请检查是否完全吊起；仍偏小请核对皮重' : result.msg)
		freeze()
		error.value = ''
		message.value = `${target.bottleNo} 号瓶已锁重，可扫下一瓶`
	}
	const unsubscribe = scale.onSnapshot(next => {
		if (!sameWeighDisplay(snapshot.value, next)) snapshot.value = next
		if (measurement && (!next.is_connected || next.session_id !== measurement.sessionId)) {
			freeze()
			message.value = '吊秤已断开，已称重量保留；连接后可点重新称重'
		}
	})
	const isLocationFrozen = () => !ownerMatches() || !canCreate.value || sale.vehicleRevoked.value || sale.submissionFrozen.value || sale.draftStatus.value.available
	function markPendingLocationsFailed(errorCode, errorMessage) {
		if (isLocationFrozen()) return
		for (const type of ['out', 'back']) {
			const list = rowsFor(type)
			for (let index = 0; index < list.length; index++) {
				const row = list[index]
				if (row?.scanLocation?.status === 'pending') {
					sale.attachBottleScanLocation(type, index, createPdaScanLocationFailure(
						{ code: errorCode, message: errorMessage, source: row.scanLocation.source },
						row.scanLocation.capturedAt,
						row.scanLocation.source
					), { requirePending: true, allowDuringPreflight: true })
				}
			}
		}
	}
	watch(() => form.value.customerId, () => {
		locationContextGeneration++
		markPendingLocationsFailed(PDA_LOCATION_ERROR_INTERRUPTED_CONTEXT_CHANGED, '定位未完成（客户或车辆已变更）')
		invalidate(); currentId.value = ''
	}, { flush: 'sync' })
	watch(() => [form.value.vehicleId, form.value.vehicleNo], () => {
		locationContextGeneration++
		markPendingLocationsFailed(PDA_LOCATION_ERROR_INTERRUPTED_CONTEXT_CHANGED, '定位未完成（客户或车辆已变更）')
	}, { flush: 'sync' })
	watch(submissionLocked, value => { if (value) freeze() }, { flush: 'sync' })

	async function chooseBottle(value, scanned = false) {
		if (!editable() || ![2, 3].includes(step.value) || sale.contextIssue.value) return false
		const unfinished = rows.value.find(row => !weighed(row))
		if (unfinished) { currentId.value = unfinished.rowId; return fail(`请先称好 ${unfinished.bottleNo} 号瓶；不需要这瓶时可删除`) }
		let label = null
		try { label = scanned && direction.value === 'out' ? parseFillingLabel(value) : null } catch (cause) { return fail(cause.message) }
		const isBottleSale = form.value.priceUnit === 'bottle'
		const deferred = direction.value === 'back' && form.value.mobileBackWeightDeferred
		if (deferred && !scanned && !isBottleSale) return fail('回站补称的回瓶请扫码登记')
		if (direction.value === 'out' && form.value.priceUnit === 'm3' && !label) return fail('流量单请扫描灌装复秤码')
		if (!deferred && !label && !(direction.value === 'out' && isBottleSale) && !snapshot.value.is_connected && !rows.value.some(weighed)) return fail('请先连接吊秤')
		autoWeight.interrupt()
		const ticket = context()
		const locationSource = scanned
			? (label ? PDA_FILLING_LABEL_LOCATION_SOURCE : PDA_SCAN_LOCATION_SOURCE)
			: PDA_MANUAL_LOCATION_SOURCE
		const locationStartedAt = Date.now()
		const locationSessionAtStart = locationSession
		const contextGenerationAtStart = locationContextGeneration
		const draftIdAtStart = sale.getDraftId()
		const vehicleIdAtStart = form.value.vehicleId
		let boundLocationRow = null
		let lookupAborted = false
		const shouldContinueLocation = () => {
			if (lookupAborted) return false
			if (
				!active.value
				|| isLocationFrozen()
				|| locationSessionAtStart !== locationSession
				|| contextGenerationAtStart !== locationContextGeneration
				|| sale.getDraftId() !== draftIdAtStart
				|| form.value.customerId !== ticket.customerId
				|| form.value.vehicleId !== vehicleIdAtStart
				|| form.value.vehicleNo !== ticket.vehicleNo
			) {
				return false
			}
			if (boundLocationRow) {
				const target = rowsFor(boundLocationRow.type).find(
					row => row.rowId === boundLocationRow.rowId
						&& normalizeBottleNo(row.bottleNo) === normalizeBottleNo(boundLocationRow.bottleNo)
				)
				if (!target || target.scanLocation?.status !== 'pending') return false
			}
			return true
		}
		let locationPromise
		try {
			locationPromise = Promise.resolve(locate({
				source: locationSource,
				capturedAt: locationStartedAt,
				shouldContinue: shouldContinueLocation
			})).catch((cause) => createPdaScanLocationFailure(cause, locationStartedAt, locationSource))
		} catch (cause) {
			locationPromise = Promise.resolve(createPdaScanLocationFailure(cause, locationStartedAt, locationSource))
		}
		const busyToken = beginBusy()
		error.value = ''
		try {
			let confirmed = null
			if (label) {
				const verified = await resolveFillingLabel(label, { shouldContinue: () => same(ticket) })
				if (!same(ticket)) return false
				if (verified?.code !== 0) return fail(verified?.msg || '无法核对充装信息，请重试或现场称重')
				confirmed = verified.data
			}
			const result = await (scanned ? resolvePdaBottleByQrCode(value) : findPdaBottleByNo(value))
			if (!same(ticket)) return false
			if (result?.code !== 0 || !result.data) return fail(result?.msg || '没有找到这个瓶号')
			const bottle = result.data
			if (bottle.is_active === false) return fail('这只瓶已停用，请核查瓶号')
			if (bottle.tare_weight == null || !Number.isFinite(Number(bottle.tare_weight)) || Number(bottle.tare_weight) < 0) return fail('这只瓶没有有效皮重，请先维护钢瓶档案')
			if (deferred && !(Number(bottle.tare_weight) > 0)) return fail('回站补称需要有效的档案皮重')
			const original = form.value.appendSource
			if (original && [...original.out, ...original.back].some(row => normalizeBottleNo(row.bottle_no) === normalizeBottleNo(bottle.bottle_no))) return fail(bottle.bottle_no + ' 号瓶已在原单，不能重复补录')
			const opposite = direction.value === 'out' ? 'back' : 'out'
			if (populated(opposite).some(row => normalizeBottleNo(row.bottleNo) === normalizeBottleNo(bottle.bottle_no))) {
				return fail(`${bottle.bottle_no} 号瓶已记为${opposite === 'out' ? '出瓶' : '回瓶'}，本单不能重复登记`)
			}
			const existing = rows.value.find(row => normalizeBottleNo(row.bottleNo) === normalizeBottleNo(bottle.bottle_no))
			if (existing) {
				if (existing.rowId !== currentId.value) freeze()
				currentId.value = existing.rowId
				message.value = (deferred || isBottleSale) ? `${existing.bottleNo} 号瓶已登记` : `${existing.bottleNo} 号：这瓶已称过，需要修改请点重新称重`
				return true
			}
			let tempBypassOut = false
			if (direction.value === 'out' && isBottleSale && !confirmed) {
				const latest = await resolveLatestFillingByBottle({ bottle_no: bottle.bottle_no, bottle_id: bottle._id }, { shouldContinue: () => same(ticket) })
				if (!same(ticket) || latest?.code === 499) return false
				if (latest?.code === 0 && latest.data) {
					if (latest.data.temporary_bypass === true) {
						tempBypassOut = true
					} else {
						if (Number(latest.data.tare_weight) !== Number(bottle.tare_weight)) {
							return fail(`${bottle.bottle_no} 号瓶档案皮重与灌装复秤记录不一致，请先核对档案或联系办公室电脑端补录`)
						}
						confirmed = latest.data
					}
				} else {
					return fail(latest?.msg || `${bottle.bottle_no} 号瓶缺少本轮有效灌装复秤记录，请先在站内完成灌装复秤，或联系办公室电脑端补录`)
				}
			}
			if (!deferred && !confirmed && !tempBypassOut && !snapshot.value.is_connected) {
				return fail('请先连接吊秤')
			}
			const reservation = await sale.claimVehicle()
			if (!same(ticket) || sale.contextIssue.value) return false
			if (reservation.code !== 0) return fail(reservation.msg || '本车资料正在同步')
			freeze()
			const type = direction.value
			let index = rowsFor(type).findIndex(row => !row.bottleNo)
			if (index < 0) { type === 'back' ? sale.addBackItem() : sale.addOutItem(); index = rowsFor(type).length - 1 }
			const row = sale.applyBottleSelection(type, index, bottle)
			if (!row) return false
			if (deferred) {
				const tare = String(bottle.tare_weight)
				rowsFor(type)[index] = { ...row, tare, gross: tare, net: '0', grossMeasured: '', weightSource: 'deferred_back_scan' }
			} else if (tempBypassOut) {
				const tareNum = Number(bottle.tare_weight)
				const grossNum = Math.round((tareNum + 0.5) * 10) / 10
				rowsFor(type)[index] = { ...row, tare: String(tareNum), gross: String(grossNum), net: '0.5', grossMeasured: '', tareSource: 'bottle_profile', weightSource: 'temporary_bottle_bypass', fillingLabelToken: '', weightSampledAt: null, scaleSessionId: '', scaleStableSeq: 0 }
			} else if (confirmed) {
				rowsFor(type)[index] = { ...row, gross:String(confirmed.gross_weight), tare:String(confirmed.tare_weight), net:String(confirmed.net_weight), grossMeasured:String(confirmed.gross_weight), tareSource:'filling_reweigh', weightSource:'filling_reweigh', fillingLabelToken:confirmed.label_token, weightSampledAt:null, scaleSessionId:'', scaleStableSeq:0 }
			}
			const locationTicket = {
				session: locationSessionAtStart,
				contextGeneration: contextGenerationAtStart,
				draftId: sale.getDraftId(),
				customerId: form.value.customerId,
				vehicleId: form.value.vehicleId,
				vehicleNo: form.value.vehicleNo,
				type,
				rowId: row.rowId,
				bottleNo: row.bottleNo,
				source: locationSource,
				capturedAt: locationStartedAt
			}
			boundLocationRow = { type, rowId: row.rowId, bottleNo: row.bottleNo }
			sale.attachBottleScanLocation(type, index, createPdaScanLocationPending({
				source: locationSource,
				capturedAt: locationStartedAt
			}))
			void recordLocation(locationTicket, locationPromise)
			if (deferred) {
				currentId.value = row.rowId
				message.value = row.bottleNo + ' 号瓶已登记，待回站补称'
			} else if (tempBypassOut) {
				currentId.value = row.rowId
				message.value = `${row.bottleNo} 号瓶已登记出瓶（临时放行，待补录复秤）`
			} else if (confirmed) {
				currentId.value = row.rowId
				message.value = isBottleSale ? `${row.bottleNo} 号瓶已登记出瓶` : `${row.bottleNo} 号瓶：已用充装复秤重量`
			} else {
				if (!snapshot.value.is_connected) { currentId.value = row.rowId; return fail('吊秤已断开，请连接后重新称重') }
				beginRow(rowsFor(type)[index])
			}
			return true
		} catch (cause) { if (same(ticket)) fail(cause.message || '查瓶失败，请重试'); return false }
		finally {
			if (!boundLocationRow) lookupAborted = true
			endBusy(busyToken)
		}
	}
	function canAttachLocation(locationTicket) {
		return active.value
			&& !isLocationFrozen()
			&& locationTicket.session === locationSession
			&& locationTicket.contextGeneration === locationContextGeneration
			&& sale.getDraftId() === locationTicket.draftId
			&& form.value.customerId === locationTicket.customerId
			&& form.value.vehicleId === locationTicket.vehicleId
			&& form.value.vehicleNo === locationTicket.vehicleNo
	}
	async function recordLocation(locationTicket, locationPromise) {
		try {
			const raw = await locationPromise
			if (!canAttachLocation(locationTicket)) return
			const index = rowsFor(locationTicket.type).findIndex(
				row => row.rowId === locationTicket.rowId && normalizeBottleNo(row.bottleNo) === normalizeBottleNo(locationTicket.bottleNo)
			)
			if (index < 0) return
			const normalized = normalizePdaScanLocation({
				...(raw && typeof raw === 'object' ? raw : {}),
				source: raw?.source || locationTicket.source,
				capturedAt: raw?.capturedAt ?? raw?.captured_at ?? locationTicket.capturedAt
			})
			sale.attachBottleScanLocation(locationTicket.type, index, normalized, {
				allowDuringPreflight: true,
				requirePending: true
			})
		} catch (cause) {
			if (!canAttachLocation(locationTicket)) return
			const index = rowsFor(locationTicket.type).findIndex(
				row => row.rowId === locationTicket.rowId && normalizeBottleNo(row.bottleNo) === normalizeBottleNo(locationTicket.bottleNo)
			)
			if (index < 0) return
			sale.attachBottleScanLocation(
				locationTicket.type,
				index,
				createPdaScanLocationFailure(cause, locationTicket.capturedAt, locationTicket.source),
				{ allowDuringPreflight: true, requirePending: true }
			)
		}
	}
	function selectCustomer(customer) {
		if (!editable() || step.value !== 1) return false
		if (!customer || customer.is_active === false) return fail('客户已停用或不可用')
		sale.applySelectedCustomer(customer)
		error.value = ''; message.value = `已选择 ${customer.name}`
		return true
	}
	async function scan(payload) {
		if (!editable()) return
		if ([2, 3].includes(step.value)) return chooseBottle(payload.rawText, true)
		if (step.value !== 1) return
		const ticket = context()
		const busyToken = beginBusy()
		error.value = ''
		try {
			const result = await resolvePdaCustomerByQrCode(payload.rawText)
			if (!same(ticket)) return
			if (result?.code !== 0 || !result.data || result.data.is_active === false) return fail(result?.msg || '没有找到客户，请输入名称搜索')
			sale.applySelectedCustomer(result.data)
			message.value = `已选择 ${result.data.name}`
		} catch (cause) { if (same(ticket)) fail(cause.message || '扫码查客户失败') }
		finally { endBusy(busyToken) }
	}
	async function reweigh(row) {
		if (!editable() || !rows.value.some(item => item.rowId === row.rowId)) return false
		const unfinished = measurement && rows.value.find(item => item.rowId === measurement.rowId && !weighed(item) && item.rowId !== row.rowId)
		if (unfinished) return fail(`请先称好 ${unfinished.bottleNo} 号瓶`)
		if (!snapshot.value.is_connected) return fail('请先连接吊秤')
		const index = rowsFor(direction.value).findIndex(item => item.rowId === row.rowId)
		if (sale.clearScaleWeightFromRow(direction.value, index).code !== 0) return false
		error.value = ''; beginRow(rowsFor(direction.value)[index])
		return true
	}
	async function remove(row) {
		if (!editable()) return false
		const ticket = context()
		const busyToken = beginBusy()
		try {
			if (!await confirm('删除这只瓶？', `删除 ${row.bottleNo} 号瓶的本单记录，其他瓶保留。`) || !same(ticket) || locked.value) return false
			const index = rowsFor(direction.value).findIndex(item => item.rowId === row.rowId)
			if (index < 0) return false
			const last = outRows.value.length + backRows.value.length === 1
			if (last && (!await sale.releaseVehicle() || !same(ticket))) return false
			if (currentId.value === row.rowId) { freeze(); currentId.value = '' }
			direction.value === 'back' ? sale.removeBackItem(index) : sale.removeOutItem(index)
			if (last) sale.restartContext()
			error.value = ''; message.value = '已删除，可继续扫码'
			return true
		} finally { endBusy(busyToken) }
	}
	async function go(next) {
		if (!editable() || next < (form.value.appendSource ? 2 : 1) || next > 4) return false
		sale.syncDefaultDateIfUntouched()
		if (next < step.value) { selectStep(next); return true }
		if (next !== step.value + 1) return false
		if ((next === 2 && form.value.customerId) || next === 4) {
			const requestedStep = step.value, customerId = form.value.customerId, generation = epoch
			const refreshed = await sale.restartContext()
			if (!editable() || epoch !== generation || step.value !== requestedStep || form.value.customerId !== customerId) return false
			if (sale.contextIssue.value) return fail(sale.contextIssue.value)
			if (!refreshed) return fail('暂时无法核对销售资料，请联网后重试')
		}
		if (sale.contextIssue.value) return false
		if (step.value === 1) {
			if (!form.value.customerId || selectedCustomer.value?._id !== form.value.customerId || selectedCustomer.value?.is_active === false) return fail('请先选择客户')
			const pricing = resolvePdaCustomerPricing(selectedCustomer.value)
			if (!pricing.ok) return fail(pricing.msg)
		} else {
			const unfinished = rows.value.find(row => !weighed(row))
			if (unfinished) { currentId.value = unfinished.rowId; return fail(`${unfinished.bottleNo} 号瓶还没称好，请称好或删除这瓶`) }
		}
		if (next === 4) {
			const validation = validatePdaBottleSaleForm(form.value, selectedCustomer.value)
			if (!validation.ok) return fail(validation.msg)
		}
		selectStep(next)
		return true
	}
	async function connect(forcePick = false) {
		if (!editable()) return false
		freeze()
		const busyToken = beginBusy()
		error.value = ''
		const ticket = context()
		try {
			await stopping
			if (!same(ticket)) return false
			permissionTicket = ticket
			const permission = await ensurePdaBleRuntimePermission()
			if (permissionTicket === ticket) permissionTicket = null
			if (!same(ticket)) return false
			if (permission?.code !== 0) return fail(permission?.msg || '请允许蓝牙权限')
			let selectedDevice = boundDevice
			if (forcePick || !selectedDevice?.deviceId) {
				const found = await scale.discoverDevices()
				if (!same(ticket)) return false
				if (found?.code !== 0 || !found.data?.length) return fail(found?.msg || '没有找到吊秤，请检查电源')
				const itemList = found.data.map(device => {
					const last = device.deviceId.toUpperCase() === boundDevice?.deviceId?.toUpperCase()
					const suffix = device.deviceId.replace(/[:-]/g, '').slice(-6).toUpperCase()
					return `${last ? '上次 · ' : ''}${device.name || device.localName || 'NVK 吊秤'} (${suffix})`
				})
				const index = await new Promise(resolve => uni.showActionSheet({ itemList, success: result => resolve(result.tapIndex), fail: () => resolve(-1) }))
				if (!same(ticket) || index < 0) return false
				selectedDevice = found.data[index]
			}
			const result = await scale.connect({ preferredDeviceId: selectedDevice.deviceId })
			if (!same(ticket)) { await scale.stop(); return false }
			if (result?.code !== 0) return fail(`${result?.msg || '连接失败'}；可点更换吊秤重新选择`)
			boundDevice = selectedDevice
			scale.updateProfile({ deviceId: boundDevice.deviceId })
			try { uni.setStorageSync('pda_ble_scale_bound_device_v1', boundDevice) } catch (_) {}
			message.value = '吊秤已连接，请扫码；未称好的瓶可点重新称重'
			return true
		} catch (cause) { if (same(ticket)) fail(cause.message || '连接失败'); return false }
		finally {
			if (permissionTicket === ticket) permissionTicket = null
			if (!ticket.cancelled) endBusy(busyToken)
		}
	}
	async function disconnect() {
		if (!editable()) return
		freeze()
		const busyToken = beginBusy()
		stopping = Promise.allSettled([stopping, scale.stop()])
		try { await stopping; message.value = '吊秤已断开，已称重量保留' }
		finally { endBusy(busyToken) }
	}
	async function save(retry = false) {
		if (!active.value || !ownerMatches() || !canCreate.value || busy.value || sale.submitting.value || printer.busy.value) return false
		if (!retry && (step.value !== 4 || locked.value)) return false
		freeze(); error.value = ''
		const ticket = context()
		if (!retry && !form.value.appendSource && !sale.submissionFrozen.value) {
			const today = todayDate()
			if (form.value.date && today && form.value.date !== today) {
				const busyToken = beginBusy()
				let confirmedDate = false
				try {
					confirmedDate = await confirm(
						'销售日期不是今天',
						`当前销售日期为 ${form.value.date}，今天是 ${today}。如果这是今天现场送气，请点取消并改为今天；确认要按 ${form.value.date} 保存吗？`
					)
				} finally { endBusy(busyToken) }
				if (!confirmedDate || !same(ticket)) return false
			}
		}
		let result = await sale.submit()
		if (!active.value || !ownerMatches()) return false
		if (result?.error_code === 'MOBILE_SALE_PRICING_CHANGED' && result.data?.source_saved === false && same(ticket)) {
			result = await sale.submit()
		}
		if (result?.error_code === 'MOBILE_SALE_REVALIDATION_CHANGED') changes.value = result.data?.changes || []
		const warnings = result?.data?.warning_items || result?.data?.warnings || []
		if (result?.code === 409 && result?.data?.confirmable === true && warnings.length) {
			const busyToken = beginBusy()
			try {
				if (await confirm('核对本次瓶号', driverBottleCheck(warnings)) && same(ticket)) result = await sale.submit({ confirmedWarnings: true })
			} finally { endBusy(busyToken) }
		}
		if (result?.code !== 0) fail(result?.msg || '保存结果待确认，请查询结果')
		return result?.code === 0
	}
	function applyChanges() {
		if (!editable() || !sale.applyRevalidationChanges()) return
		changes.value = []; selectStep(2)
	}
	async function query() {
		if (!active.value || !ownerMatches() || !canCreate.value || busy.value) return
		error.value = ''
		const result = await sale.querySubmission()
		if (active.value && result?.code !== 0) fail(result?.msg || '暂时查不到结果，请稍后重试')
	}
	function restore() {
		if (!active.value || busy.value || !sale.restoreDraft()) return false
		selectStep(step.value)
		message.value = '已恢复记录；未称好的瓶请连接后重新称重'
		return true
	}
	async function discard() {
		if (!active.value || busy.value) return
		const ticket = context()
		const busyToken = beginBusy()
		try {
			if (await confirm('放弃未提交的草稿？', '草稿中的客户和称重记录将清空。') && same(ticket)) {
				if (await sale.discardDraft()) selectStep(1)
				else fail('这单已有提交记录，请继续这单并查询保存结果')
			}
		} finally { endBusy(busyToken) }
	}
	async function startAppend(id, refresh = false) {
		if (!active.value || !ownerMatches() || !canCreate.value || busy.value || printer.busy.value) return false
		const session = lifecycle
		const current = () => active.value && ownerMatches() && lifecycle === session
		const busyToken = beginBusy()
		try {
			const result = await sale.openAppend(id, current, refresh)
			if (!current()) return false
			if (result.code !== 0) return fail(result.msg)
			changes.value = []
			selectStep(refresh ? step.value : 2)
			return true
		} catch (cause) { if (current()) fail(cause.message || '原单读取失败，请重试'); return false }
		finally { endBusy(busyToken) }
	}
	async function nextSale() {
		if (!active.value || busy.value || printer.busy.value || !await sale.startNewSale()) return false
		changes.value = []; selectStep(1)
		return true
	}
	async function activate() {
		const version = ++lifecycle
		await stopping
		if (version !== lifecycle) return false
		active.value = true
		sale.setForeground(true)
		void printer.resume()
		try {
			const result = await enterBarcodeSession({ page: 'pda-native-sale', onResult: scan, activeTarget: { page: 'pda-native-sale', target: 'sale.scan', label: '客户或钢瓶', scope: 'sale' } })
			if (!active.value || version !== lifecycle) { await leaveBarcodeSession({ page: 'pda-native-sale' }); return false }
			if (result?.code !== 0) fail(result?.msg || '扫描头未就绪，可输入名称或瓶号')
		} catch (cause) { if (active.value) fail(cause.message || '扫描头初始化失败') }
	}
	async function deactivate() {
		stopLocation?.()
		if (permissionTicket) {
			// No GATT operation has started for this attempt. A late permission reply
			// must neither connect nor release the busy flag of the next page visit.
			permissionTicket.cancelled = true
			permissionTicket = null
		}
		releaseBusy()
		sale.setForeground(false)
		locationSession++
		markPendingLocationsFailed(PDA_LOCATION_ERROR_INTERRUPTED_BACKGROUND, '定位未完成（页面已切后台）')
		printer.close(); active.value = false; lifecycle++; invalidate(); sale.persistDraft()
		stopping = Promise.allSettled([stopping, scale.stop(), leaveBarcodeSession({ page: 'pda-native-sale', reason: 'page-hidden' })])
		await stopping
	}
	onBeforeUnmount(() => { unsubscribe(); void deactivate() })
	return { printer, captureMinimum, sale, step, direction, outRows, backRows, rows, current, currentId, snapshot, busy, locked, error, message, changes, weighed,
		chooseBottle, selectCustomer, go, connect, disconnect, reweigh, remove, save, query, restore, discard, startAppend, nextSale, applyChanges, activate, deactivate }
}
