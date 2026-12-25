import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { getUser, syncCurrentUser } from '@/services/auth'
import { findPdaBottleByNo } from '@/services/pda/bottle'
import { getPdaSale } from '@/services/pda/saleRecords'
import { getPdaCustomerById, listPdaCustomers, resolvePdaCustomerPricing } from '@/services/pda/customer'
import {
	applyBottleToSaleRow,
	createPdaBackItem,
	createPdaBottleSaleForm,
	createPdaOutItem,
	previewPdaDepositRows,
	buildMobileSalePayload,
	createMobileSale,
	submitMobileAppend,
	getMobileAppendResult,
	getMobileSaleCreateResult,
	watchMobileSaleContext,
	closeMissingMobileSale,
	setMobileSaleVehicleTicket,
	validatePdaBottleSaleForm,
	syncPdaBackRow
} from '@/services/pda/sale'
import { PDA_BLE_SCALE_DISPLAY_DECIMALS, PDA_BLE_SCALE_DIVISION_STEP_KG, quantizeBleScaleWeightKg } from '@/services/pda/bleScale'
import { normalizePdaScanLocation } from '@/services/pda/location'
import { normalizeBottleNo, normalizeText, toNumber, todayDate } from '@/services/pda/shared'
import { canReleaseMobileSubmission, cloneMobileSale, createMobileSaleDraftStore, createMobileSaleId, mobileSaleReceipt } from '@/services/pda/mobileSaleDraft'

const SCALE_SAMPLE_MAX_AGE_MS = 3000

function hasBleScaleMeasuredWeight(row = {}, type = 'out') {
	const tare = toNumber(row.tare ?? row.tare_weight, null)
	const net = toNumber(row.net ?? row.net_weight, null)
	return (
		['ble_scale', 'web_ble'].includes(normalizeText(row.weightSource ?? row.weight_source)) &&
		toNumber(row.gross ?? row.gross_weight ?? row.grossMeasured ?? row.gross_measured, null) > 0 &&
		tare != null && tare >= 0 && net != null && (type === 'back' || net > 0)
	)
}

export function resolveUsableBleScaleWeight(scaleSnapshot = {}, now = Date.now()) {
	const isOnline = Boolean(scaleSnapshot.is_online ?? scaleSnapshot.isOnline)
	const isConnected = Boolean(scaleSnapshot.is_connected ?? scaleSnapshot.isConnected)
	const isStable = Boolean(scaleSnapshot.is_stable ?? scaleSnapshot.isStable)
	const sampledAt = Number((scaleSnapshot.sampled_at ?? scaleSnapshot.sampledAt) || 0)
	const currentScaleWeightRaw = toNumber(scaleSnapshot.weight_kg ?? scaleSnapshot.weightKg, null)
	const hasCurrentStableWeight = isConnected && isOnline && isStable && currentScaleWeightRaw > 0
		&& sampledAt > 0 && now >= sampledAt && now - sampledAt <= SCALE_SAMPLE_MAX_AGE_MS
		&& sampledAt >= Number(scaleSnapshot.measurement_started_at || 0)
	return {
		weightKg: hasCurrentStableWeight ? currentScaleWeightRaw : null,
		sampledAt,
		source: hasCurrentStableWeight ? 'current' : '',
		hasCurrentStableWeight,
		hasFreshCachedStableWeight: false
	}
}

export function usePdaSaleForm(initialValues = {}, printing = null) {
	// Account defaults seed new sales only; restored drafts and user edits keep their values.
	function createNewForm(values = {}) {
		const defaults = getUser()?.mobile_sale_defaults || {}
		return {
			...createPdaBottleSaleForm(),
			delivery1: normalizeText(defaults.delivery1),
			delivery2: normalizeText(defaults.delivery2),
			vehicleId: normalizeText(defaults.vehicle_id),
			vehicleNo: normalizeText(defaults.vehicle_no),
			...values
		}
	}
	// Capture the settings used to seed this ticket. A later dispatch update must not
	// turn those defaults into an edit, or erase a crew change made by the driver.
	function draftDefaults(form) {
		const fields = ['delivery1', 'delivery2', 'vehicleNo', 'date', 'priceUnit', 'settlementMode',
			'paymentStatus', 'paymentMethod', 'amountReceived', 'roundingAmount', 'applyOffsetCredit', 'offsetEnabled']
		return Object.fromEntries(fields.map(key => [key, form[key]]))
	}
	const newForm = createNewForm()
	let defaultsAtStart = draftDefaults(newForm)
	function hasDraftInput(draft, defaults) {
		if (draft.claimRequested || draft.submission || draft.receipt || draft.customer) return true
		const data = draft.form
		if (data.customerId || data.customerName || data.remark || data.unitPrice === 0 || data.unitPrice || data.depositRows?.length || data.depositRaw || data.depositCount) return true
		if (Object.keys(defaults).some(key => data[key] != null && data[key] !== defaults[key])) return true
		return [...(data.outItems || []), ...(data.backItems || [])].some(row =>
			Object.entries(row).some(([key, value]) => key !== 'rowId' && value != null && value !== ''))
	}
	const form = ref({ ...newForm, ...initialValues })
	if (!Array.isArray(form.value.outItems) || !form.value.outItems.length) form.value.outItems = [createPdaOutItem()]
	if (!Array.isArray(form.value.backItems)) form.value.backItems = []
	if (!Array.isArray(form.value.depositRows)) form.value.depositRows = []

	const selectedCustomer = ref(null)
	const customerKeyword = ref(normalizeText(initialValues.customerName))
	const resolvingBottleKey = ref('')
	const submitting = ref(false)
	const draftStep = ref(1)
	const pdaStep = ref(null)
	const receipt = ref(null)
	const frozenSubmission = ref(null)
	const currentOwner = () => normalizeText(getUser()?._id || getUser()?.id)
	const ownerId = currentOwner()
	// H5 tree shaking resolves direct uni API calls; the runtime uni object may omit them.
	const store = createMobileSaleDraftStore(ownerId, {
		getStorageSync: key => uni.getStorageSync(key),
		setStorageSync: (key, value) => uni.setStorageSync(key, value),
		removeStorageSync: key => uni.removeStorageSync(key)
	}, currentOwner)
	let draftId = createMobileSaleId()
	let vehicleTicket = draftId
	let claimRequested = false
	let claimed = false
	const boundVehicleOnly = ref(![getUser()?.role, getUser()?.role_template].includes('superadmin'))
	const vehicleRevoked = ref(false)
	const termsNotice = ref('')
	const contextIssue = ref('')
	const vehicleNotice = ref('')
	let foreground = false
	let contextEpoch = 0
	let printingOperation = ''
	let recoveryDelay = 4500
	let missingSince = 0
	let recoveryTimer
	let online = true
	let unreadableDraft = false
	const draftStatus = ref({ available: false, restored: false, state: 'ready', message: '' })
	const submissionFrozen = computed(() => Boolean(frozenSubmission.value))
	const submissionLocked = computed(() => unreadableDraft || submitting.value || submissionFrozen.value || draftStatus.value.available)
	let availableDraft = null
	let replacingDraft = false
	let revalidationCandidate = null
	let asyncRevision = 0
	let draftTimer = null
	function invalidateAsyncWork() { asyncRevision += 1 }
	try {
		availableDraft = store.load()
		if (availableDraft && !hasDraftInput(availableDraft, availableDraft.defaultsAtStart || defaultsAtStart)) {
			store.remove()
			availableDraft = null
		}
		draftStatus.value.available = Boolean(availableDraft)
	} catch (error) {
		unreadableDraft = true
		draftStatus.value = { available: false, restored: false, state: 'error', message: `无法读取草稿，原数据已保留，请检查原草稿后再录单：${error.message}` }
	}

	// Defaults belong to a new ticket. A resumed or edited ticket owns its crew.
	let disposed = false
	const crewSyncing = ref(false)
	const crewNotice = ref('')
	function vehicleAccount() {
		return (getUser()?.role_template || getUser()?.role) === 'pda_operator' && !!getUser()?.mobile_sale_defaults?.vehicle_id
	}
	async function refreshCrew() {
		if (crewSyncing.value) return false
		crewSyncing.value = true
		try {
			const result = await syncCurrentUser({ force: true })
			if (disposed || !ownerMatches()) return false
			if (result.code !== 0) throw Error(result.msg)
			crewNotice.value = ''
			return true
		} catch {
			if (!disposed && ownerMatches()) crewNotice.value = '调度人员未刷新，请联网重试或在本单核对实际出车人员。'
			return false
		} finally { crewSyncing.value = false }
	}
	if (vehicleAccount() && !availableDraft && !unreadableDraft) {
		const original = form.value, id = draftId, initialCrew = [original.delivery1, original.delivery2]
		refreshCrew().then(ok => {
			if (!ok || form.value !== original || draftId !== id || frozenSubmission.value || submitting.value || disposed) return
			const defaults = getUser()?.mobile_sale_defaults || {}
			for (const [i, field] of ['delivery1', 'delivery2'].entries()) {
				if (!(field in initialValues) && form.value[field] === initialCrew[i]) {
					form.value[field] = normalizeText(defaults[field])
					defaultsAtStart[field] = form.value[field]
				}
			}
		})
	}
	function resetWithCurrentCrew() {
		if (!vehicleAccount()) { resetDraft(); return true }
		const id = draftId
		return refreshCrew().then(ok => {
			if (!ok || !ownerMatches() || disposed || id !== draftId || submitting.value) return false
			resetDraft()
			return true
		})
	}

	function ownerMatches() { return Boolean(ownerId && currentOwner() === ownerId) }
	function canEdit() { return ownerMatches() && !submissionLocked.value }
	function persistDraft(options = {}) {
		clearTimeout(draftTimer)
		draftTimer = null
		if (unreadableDraft || replacingDraft || draftStatus.value.available) return false
		try {
			const draft = { draftId, vehicleTicket, claimRequested, defaultsAtStart, form: form.value, customer: selectedCustomer.value, step: draftStep.value, ...(pdaStep.value ? { pdaStep: pdaStep.value } : {}), submission: frozenSubmission.value, receipt: receipt.value }
			if (!hasDraftInput(draft, defaultsAtStart)) {
				store.remove()
				draftStatus.value = { ...draftStatus.value, state: 'ready', message: '' }
				return true
			}
			store.save(draft, { force: options.force === true })
			draftStatus.value = { ...draftStatus.value, state: 'saved', message: '草稿已保存到当前浏览器' }
			return true
		} catch (error) {
			draftStatus.value = { ...draftStatus.value, state: 'error', message: `草稿未保存：${error.message}` }
			return false
		}
	}

	function restoreDraft() {
		if (!availableDraft || !ownerMatches()) return false
		invalidateAsyncWork()
		replacingDraft = true
		draftId = availableDraft.draftId || availableDraft.submission?.operationId || createMobileSaleId()
		vehicleTicket = availableDraft.vehicleTicket || draftId
		claimRequested = Boolean(availableDraft.claimRequested)
		claimed = false
		defaultsAtStart = availableDraft.defaultsAtStart || defaultsAtStart
		form.value = cloneMobileSale(availableDraft.form)
		for (const rows of [form.value.outItems, form.value.backItems]) {
			for (const row of rows || []) {
				row.rowId ||= createMobileSaleId('row')
				if (row.scanLocation?.status === 'pending') {
					row.scanLocation = normalizePdaScanLocation({
						...row.scanLocation,
						status: 'failed',
						errorCode: 'interrupted_background',
						errorMessage: '定位未完成（页面中断或切后台）'
					})
				}
			}
		}
		selectedCustomer.value = availableDraft.customer || null
		customerKeyword.value = form.value.customerName || ''
		draftStep.value = Math.max(1, Math.min(3, Number(availableDraft.step) || 1))
		pdaStep.value = [1, 2, 3, 4].includes(availableDraft.pdaStep) ? availableDraft.pdaStep : null
		frozenSubmission.value = availableDraft.submission || null
		receipt.value = availableDraft.receipt || null
		if (frozenSubmission.value && receipt.value?.operationId !== frozenSubmission.value.operationId) {
			receipt.value = mobileSaleReceipt({ msg: '已恢复原提交操作，请查询结果或重试原内容' }, frozenSubmission.value.operationId)
		}
		draftStatus.value = { available: false, restored: true, state: 'saved', message: '已恢复草稿；提交前会重新核对档案' }
		if (printing && form.value.settlementMode !== 'customer_flow' && frozenSubmission.value?.attempted && receipt.value?.sourceSaved == null) printing.arm(frozenSubmission.value.operationId)
		if (printing && !frozenSubmission.value && (!form.value.customerId || selectedCustomer.value?._id !== form.value.customerId)) { draftStep.value = 1; pdaStep.value = 1 }
		availableDraft = null
		replacingDraft = false
		persistDraft()
		return true
	}

	function resetDraft(prefix = 'sale') {
		invalidateAsyncWork()
		replacingDraft = true
		draftId = createMobileSaleId(prefix)
		vehicleTicket = draftId
		claimRequested = claimed = false
		vehicleRevoked.value = false
		contextIssue.value = vehicleNotice.value = termsNotice.value = ''
		form.value = createNewForm()
		defaultsAtStart = draftDefaults(form.value)
		selectedCustomer.value = null
		customerKeyword.value = ''
		frozenSubmission.value = null
		receipt.value = null
		draftStep.value = 1
		pdaStep.value = null
		availableDraft = null
		draftStatus.value.available = false
		revalidationCandidate = null
		replacingDraft = false
		persistDraft()
	}

	async function releaseVehicle() {
		const id = availableDraft?.vehicleTicket || vehicleTicket
		if (printing && (claimRequested || availableDraft?.claimRequested)) {
			try {
				const result = await setMobileSaleVehicleTicket('release', id)
				if (!ownerMatches() || disposed || (result.code !== 0 && !(result.code === 403 && vehicleRevoked.value))) throw Error()
			} catch {
				vehicleNotice.value = '暂时无法结束本车草稿，请联网重试。'
				return false
			}
		}
		claimRequested = claimed = false
		return true
	}
	async function releaseThenReset() {
		return await releaseVehicle() && resetWithCurrentCrew()
	}

	function discardDraft() {
		if (unreadableDraft || !ownerMatches()) return false
		if (availableDraft?.submission || frozenSubmission.value) return false
		return (claimRequested || availableDraft?.claimRequested) ? releaseThenReset() : resetWithCurrentCrew()
	}

	function startNewSale() {
		if (unreadableDraft || !ownerMatches() || submitting.value || draftStatus.value.available) return false
		if (frozenSubmission.value && receipt.value?.sourceSaved !== true) return false
		if (printing && receipt.value?.sourceSaved === true) {
			resetDraft()
			return true
		}
		return claimRequested ? releaseThenReset() : resetWithCurrentCrew()
	}

	// A native submission reopens its receipt directly and keeps its original operation ID.
	if (printing && (availableDraft?.submission || availableDraft?.receipt?.sourceSaved)) restoreDraft()

	// Ordinary edits share one disk write. Submission and page leave still flush synchronously.
	watch([form, selectedCustomer, draftStep, pdaStep, frozenSubmission, receipt], () => {
		clearTimeout(draftTimer)
		draftTimer = setTimeout(persistDraft, 300)
	}, { deep: true })
	if (typeof window !== 'undefined') window.addEventListener('pagehide', persistDraft)
	onBeforeUnmount(() => {
		disposed = true
		clearTimeout(recoveryTimer)
		if (foreground) uni.offNetworkStatusChange?.(networkChanged)
		persistDraft()
		if (typeof window !== 'undefined') window.removeEventListener('pagehide', persistDraft)
	})

	function applyCustomerTerms(customer) {
		selectedCustomer.value = { ...selectedCustomer.value, ...customer }
		form.value.customerName = customer.name
		customerKeyword.value = customer.name
		const pricing = resolvePdaCustomerPricing(customer)
		form.value.priceUnit = pricing.priceUnit || 'kg'
		form.value.settlementMode = pricing.settlementMode || 'sale'
		form.value.mobileBackWeightDeferred = form.value.priceUnit === 'bottle' || customer?.mobile_back_weight_deferred === true
		form.value.mobileHidePriceOnReceipt = customer?.mobile_hide_price_on_receipt === true
		form.value.unitPrice = pricing.ok ? String(pricing.unitPrice) : ''
	}

	function applyContext(data) {
		boundVehicleOnly.value = data.bound
		vehicleRevoked.value = false
		contextIssue.value = data.issue || ''
		vehicleNotice.value = data.pendingVehicleNo ? '本单结束后换车：' + data.pendingVehicleNo : ''
		if (data.bound) {
			if (!draftStatus.value.restored && !form.value.customerId && !claimRequested) {
				for (const field of ['delivery1', 'delivery2']) {
					if (typeof data[field] === 'string' && form.value[field] === defaultsAtStart[field]) {
						form.value[field] = defaultsAtStart[field] = data[field]
					}
				}
			}
			const hasBottles = [...form.value.outItems, ...form.value.backItems].some(row => row.bottleNo)
			const changed = form.value.vehicleNo !== data.vehicleNo || (form.value.vehicleId && form.value.vehicleId !== data.vehicleId)
			if ((form.value.appendSource || hasBottles || claimed) && changed) {
				vehicleRevoked.value = true
				contextIssue.value = '车辆授权已变化，本单只读，已称重量已保留。'
			}
			else {
				form.value.vehicleId = data.vehicleId
				form.value.vehicleNo = defaultsAtStart.vehicleNo = data.vehicleNo
			}
			if (!data.vehicleId) contextIssue.value = '账号尚未绑定车辆，请联系办公室。'
		}
		if (form.value.appendSource) return
		if (data.customer && data.customerId === form.value.customerId) {
			const old = selectedCustomer.value
			if (old?._id === data.customerId && (Number(old.default_unit_price) !== Number(data.customer.default_unit_price)
				|| old.default_price_unit !== data.customer.default_price_unit
				|| !!old.mobile_back_weight_deferred !== !!data.customer.mobile_back_weight_deferred
				|| !!old.mobile_hide_price_on_receipt !== !!data.customer.mobile_hide_price_on_receipt
				|| (old.effective_settlement_customer_id && old.effective_settlement_customer_id !== data.customer.effective_settlement_customer_id))) {
				termsNotice.value = '单价和结算资料已更新'
			}
			applyCustomerTerms(data.customer)
		}
		if (data.customerId && data.issue && !data.customer) {
			selectedCustomer.value = { ...selectedCustomer.value, is_active: false }
			form.value.unitPrice = ''
			pdaStep.value = draftStep.value = 1
		}
	}

	function restartContext() {
		const epoch = ++contextEpoch
		clearTimeout(recoveryTimer)
		if (!printing || !foreground || !online || disposed || !ownerMatches()) return
		if (frozenSubmission.value) {
			if (receipt.value?.sourceSaved !== true && !submitting.value) {
				recoveryTimer = setTimeout(() => {
					if (epoch === contextEpoch) void recoverSubmission()
				}, recoveryDelay)
			}
			return
		}
		if (!canEdit()) return
		const original = form.value, id = draftId, customerId = original.customerId
		const valid = () => epoch === contextEpoch && !disposed && canEdit() && form.value === original && draftId === id && original.customerId === customerId
		// The next customer, ticket, foreground or network event requests its own snapshot.
		// Saving always performs a separate fresh read before freezing the payload.
		return watchMobileSaleContext(customerId, '', valid).then(result => {
			if (!valid()) return
			if (result.code === 0 && result.data?.customerId === customerId) {
				applyContext(result.data)
				return true
			}
			if ([401, 403].includes(result.code)) {
				vehicleRevoked.value = true
				contextIssue.value = '销售权限已变化，本单称重已保留，请联系办公室。'
			}
			return false
		}).catch(() => false)
	}
	function networkChanged(state) { online = state.isConnected !== false; restartContext() }
	function syncDefaultDateIfUntouched() {
		if (form.value.appendSource || frozenSubmission.value || receipt.value || draftStatus.value.available || !canEdit()) return false
		const draft = { draftId, vehicleTicket, claimRequested, defaultsAtStart, form: form.value, customer: selectedCustomer.value, step: draftStep.value, ...(pdaStep.value ? { pdaStep: pdaStep.value } : {}), submission: frozenSubmission.value, receipt: receipt.value }
		if (hasDraftInput(draft, defaultsAtStart)) return false
		const today = todayDate()
		if (!today || form.value.date !== defaultsAtStart.date || form.value.date === today) return false
		form.value.date = today
		defaultsAtStart = { ...defaultsAtStart, date: today }
		return true
	}

	function resetDateToToday() {
		if (form.value.appendSource || !canEdit()) return false
		const today = todayDate()
		if (!today) return false
		form.value.date = today
		defaultsAtStart = { ...defaultsAtStart, date: today }
		persistDraft()
		return true
	}

	function setForeground(value) {
		if (foreground === value) return
		foreground = value
		if (value) {
			syncDefaultDateIfUntouched()
			online = !isOffline()
			uni.onNetworkStatusChange?.(networkChanged)
		}
		else uni.offNetworkStatusChange?.(networkChanged)
		restartContext()
	}
	if (printing) {
		watch(() => form.value.customerId, restartContext, { flush: 'sync' })
		watch([() => form.value, submissionLocked, submitting], restartContext, { flush: 'post' })
	}

	async function claimVehicle() {
		if (!printing || !boundVehicleOnly.value || claimed) return { code: 0 }
		const original = form.value, ticket = vehicleTicket
		claimRequested = true
		// Persist the same ticket before sending. A lost reply can be retried or released.
		if (!persistDraft({ force: true })) return { code: 507, msg: '本机暂时无法保存草稿，请稍后重试' }
		const result = await setMobileSaleVehicleTicket('claim', ticket, original.vehicleId, original.vehicleNo)
		if (original !== form.value || ticket !== vehicleTicket || !ownerMatches() || disposed) return { code: 499, msg: '已离开本单' }
		if (result.code === 0) claimed = true
		else if (result.code === 409 && ![...original.outItems,...original.backItems].some(row => row.bottleNo)) {
			claimRequested = false
			restartContext()
		}
		return result
	}

	async function openAppend(id, current = () => true, refresh = false) {
		const saleForm = form.value
		const currentDraft = draftId
		if (submitting.value || !ownerMatches() || draftStatus.value.available) return { code: 409, msg: '请先处理已有销售草稿，再补录原单' }
		if (refresh && (!canEdit() || saleForm.appendSource?.id !== id)) return { code: 409, msg: '请先确认原补录操作结果' }
		if (!refresh && receipt.value?.sourceSaved !== true && (frozenSubmission.value || saleForm.customerId || hasDraftInput({ form: saleForm }, defaultsAtStart))) {
			return { code: 409, msg: '已有未完成的销售草稿，请先处理这单' }
		}
		const valid = () => current() && !disposed && ownerMatches() && draftId === currentDraft && form.value === saleForm
		const result = await getPdaSale(id, { shouldContinue: valid })
		if (!valid()) return { code: 499, msg: '已离开本单' }
		const doc = result.data
		if (result.code !== 0) return result
		if (!doc?.append_info?.version) return { code: 409, msg: '只能补录本人当天同车的 PDA 销售单' }
		const customerId = doc.delivery_customer_id || doc.customer_id
		if (refresh && (saleForm.customerId !== customerId || saleForm.vehicleId !== doc.vehicle_id)) return { code: 409, msg: '原单客户或车辆已变化，已称明细保留，请核对' }
		if (!refresh) resetDraft('append')
		const customerName = doc.delivery_customer_name || doc.customer_name
		const source = { id: doc._id, version: doc.append_info.version, revision: doc.pda_append_revision || 0,
			out: doc.out_items || [], back: doc.back_items || [] }
		const priceUnit = doc.price_unit === 'bottle' ? 'bottle' : 'kg'
		const deferredBack = priceUnit === 'bottle' || !!doc.mobile_back_weight_deferred
		Object.assign(form.value, { appendSource: source, priceUnit, settlementMode: 'sale',
			mobileBackWeightDeferred: deferredBack, mobileHidePriceOnReceipt: !!doc.mobile_hide_price_on_receipt, date: doc.date, customerName, unitPrice: String(doc.unit_price), vehicleNo: doc.car_no, vehicleId: doc.vehicle_id, delivery1: doc.delivery_man, delivery2: '' })
		selectedCustomer.value = { _id: customerId, name: customerName, mobile_back_weight_deferred: deferredBack,
			mobile_hide_price_on_receipt: !!doc.mobile_hide_price_on_receipt, default_price_unit: priceUnit, default_unit_price: doc.unit_price, effective_settlement_customer_id: doc.customer_id }
		form.value.customerId = customerId
		customerKeyword.value = customerName
		receipt.value = null
		draftStep.value = 2
		if (!refresh) pdaStep.value = 2
		if (!persistDraft()) return { code: 507, msg: '补录草稿未能保存，请重试' }
		return { code: 0 }
	}
	function clearDepositPreview() {
		form.value.depositRows = []
		form.value.depositRaw = ''
		form.value.depositCount = 0
	}

	function applySelectedCustomer(customer) {
		if (!canEdit()) return
		syncDefaultDateIfUntouched()
		termsNotice.value = ''
		selectedCustomer.value = customer || null
		form.value.customerId = normalizeText(customer?._id)
		form.value.customerName = normalizeText(customer?.name)
		customerKeyword.value = normalizeText(customer?.name)
		const pricing = resolvePdaCustomerPricing(customer)
		form.value.priceUnit = pricing.priceUnit || 'kg'
		form.value.settlementMode = pricing.settlementMode || 'sale'
		form.value.mobileBackWeightDeferred = form.value.priceUnit === 'bottle' || customer?.mobile_back_weight_deferred === true
		form.value.mobileHidePriceOnReceipt = customer?.mobile_hide_price_on_receipt === true
		form.value.unitPrice = pricing.ok ? String(pricing.unitPrice) : ''
	}

	async function hydrateSelectedCustomer(customerId = '') {
		if (!canEdit()) return { code: 409, msg: '请先处理现有草稿或提交结果' }
		const id = normalizeText(customerId)
		const revision = asyncRevision
		const previousCustomerId = form.value.customerId
		if (!id) return { code: 400, msg: '客户 ID 必填', data: null }
		const res = await getPdaCustomerById(id)
		if (revision !== asyncRevision || form.value.customerId !== previousCustomerId) return { code: 409, msg: '客户选择已变化，请重新选择' }
		if (res?.code === 0 && res.data && canEdit()) applySelectedCustomer(res.data)
		return res
	}

	async function searchCustomers(keyword = customerKeyword.value) {
		const text = normalizeText(keyword)
		customerKeyword.value = text
		if (text.length < 2) return { code: 0, data: [] }
		return listPdaCustomers({
			keyword: text,
			page: 1,
			pageSize: 12,
			includeDeposit: false,
			isActive: true
		})
	}

	function setCustomerKeyword(keyword = '') {
		if (!canEdit()) return
		syncDefaultDateIfUntouched()
		const text = normalizeText(keyword)
		const currentName = normalizeText(selectedCustomer.value?.name)
		customerKeyword.value = text
		if (!form.value.customerId || text === currentName) return
		selectedCustomer.value = null
		form.value.customerId = ''
		form.value.customerName = ''
		form.value.unitPrice = ''
		clearDepositPreview()
	}

	function clearSelectedCustomer(options = {}) {
		if (!canEdit()) return
		const keepKeyword = normalizeText(options.keepKeyword)
		selectedCustomer.value = null
		form.value.customerId = ''
		form.value.customerName = ''
		form.value.unitPrice = ''
		customerKeyword.value = keepKeyword
		clearDepositPreview()
	}

	function addOutItem() {
		if (!canEdit()) return
		form.value.outItems.push(createPdaOutItem())
	}

	function removeOutItem(index) {
		if (!canEdit()) return
		if (form.value.outItems.length <= 1) {
			form.value.outItems = [createPdaOutItem()]
		} else {
			form.value.outItems.splice(index, 1)
		}
	}

	function addBackItem() {
		if (!canEdit()) return
		form.value.backItems.push(createPdaBackItem())
	}

	function removeBackItem(index) {
		if (!canEdit()) return
		form.value.backItems.splice(index, 1)
	}

	function normalizeOutBottle(index) {
		const row = form.value.outItems[index]
		if (!row) return
		row.bottleNo = normalizeBottleNo(row.bottleNo)
	}

	function normalizeBackBottle(index) {
		const row = form.value.backItems[index]
		if (!row) return
		form.value.backItems[index] = syncPdaBackRow({
			...row,
			bottleNo: normalizeBottleNo(row.bottleNo)
		})
	}

	function syncBackRow(index) {
		const row = form.value.backItems[index]
		if (!row) return
		form.value.backItems[index] = syncPdaBackRow(row)
	}

	async function resolveBottle(type, index) {
		if (!canEdit()) return { code: 409, msg: '当前单据不可编辑' }
		const list = type === 'back' ? form.value.backItems : form.value.outItems
		const row = list[index]
		if (!row) return { code: 404, msg: '行不存在', data: null }
		const key = `${type}:${index}`
		const rowId = row.rowId
		const bottleNo = row.bottleNo
		const customerId = form.value.customerId
		const revision = asyncRevision
		resolvingBottleKey.value = key
		try {
			const res = await findPdaBottleByNo(row.bottleNo)
			if (revision !== asyncRevision || !canEdit() || list !== (type === 'back' ? form.value.backItems : form.value.outItems)
				|| list[index]?.rowId !== rowId || list[index]?.bottleNo !== bottleNo || form.value.customerId !== customerId) {
				return { code: 409, msg: '目标行已变化，请重新查瓶' }
			}
			if (res?.code === 0 && res.data) {
				list[index] = applyBottleToSaleRow(row, res.data, { fillTare: type === 'back' })
			}
			return res
		} finally {
			resolvingBottleKey.value = ''
		}
	}

	function applyBottleSelection(type, index, bottle) {
		if (!canEdit()) return null
		const list = type === 'back' ? form.value.backItems : form.value.outItems
		const row = list[index]
		if (!row || !bottle) return row
		list[index] = applyBottleToSaleRow(row, bottle, { fillTare: type === 'back' })
		return list[index]
	}

	function attachBottleScanLocation(type, index, location, options = {}) {
		const allowed = options.allowDuringPreflight
			? (ownerMatches() && !unreadableDraft && !draftStatus.value.available && !frozenSubmission.value)
			: canEdit()
		if (!allowed) return null
		const list = type === 'back' ? form.value.backItems : form.value.outItems
		const row = list[index]
		if (!row) return null
		if (row.scanLocation?.status === 'ok') return row
		if (options.requirePending && row.scanLocation?.status !== 'pending') return row
		row.scanLocation = normalizePdaScanLocation(location)
		return row
	}

	function applyDeliverySelection(slot, delivery) {
		if (!canEdit()) return
		const name = normalizeText(delivery?.name || delivery)
		if (!name) return
		if (slot === 'delivery2') form.value.delivery2 = name
		else form.value.delivery1 = name
	}

	function applyVehicleSelection(vehicle) {
		if (!canEdit() || (printing && boundVehicleOnly.value)) return
		const plateNo = normalizeText(vehicle?.plate_no || vehicle?.plateNo || vehicle)
		if (!plateNo) return
		form.value.vehicleNo = plateNo
		form.value.vehicleId = normalizeText(vehicle?._id)
	}

	function formatScaleValue(value) {
		const num = toNumber(value, null)
		if (!(num != null)) return ''
		return Number(num).toFixed(PDA_BLE_SCALE_DISPLAY_DECIMALS)
	}

	function applyScaleWeightToRow(type, index, scaleSnapshot = {}, options = {}) {
		if (!canEdit()) return { code: 409, msg: '当前单据不可编辑' }
		if (options.sessionId && options.sessionId !== scaleSnapshot.session_id) return { code: 409, msg: '称重会话已变化，请重新称重' }
		const list = type === 'back' ? form.value.backItems : form.value.outItems
		const row = list[index]
		if (!row) return { code: 404, msg: '行不存在', data: null }
		if (hasBleScaleMeasuredWeight(row, type) && options.force !== true) {
			return {
				code: 208,
				msg: '该瓶已完成称重，如需覆盖请点击重新称重',
				data: {
					alreadyWeighed: true
				}
			}
		}
		const isConnected = Boolean(scaleSnapshot.is_connected ?? scaleSnapshot.isConnected)
		const isOnline = Boolean(scaleSnapshot.is_online ?? scaleSnapshot.isOnline)
		const isStable = Boolean(scaleSnapshot.is_stable ?? scaleSnapshot.isStable)
		const selected = resolveUsableBleScaleWeight(scaleSnapshot)
		const selectedScaleWeight = selected.weightKg
		if (!(selectedScaleWeight > 0)) {
			if (!isConnected) return { code: 400, msg: '吊秤未连接，请先连接吊秤', data: null }
			if (!isOnline) return { code: 400, msg: '等待称重数据，请稍候重试', data: null }
			if (!isStable) return { code: 400, msg: '请保持吊秤稳定后再回填', data: null }
			return { code: 400, msg: '当前重量无效，请重试', data: null }
		}

		const grossMeasured = quantizeBleScaleWeightKg(selectedScaleWeight, PDA_BLE_SCALE_DIVISION_STEP_KG, PDA_BLE_SCALE_DISPLAY_DECIMALS)
		if (!(grossMeasured > 0)) return { code: 400, msg: '秤值量化后无效，请重试', data: null }
		const tareWeight = toNumber(row.tare ?? row.tare_weight, null)
		if (!(tareWeight >= 0)) {
			return { code: 400, msg: '该瓶未维护空瓶重，请先扫码或查瓶补齐瓶档', data: null }
		}
		const netWeight = Number((grossMeasured - tareWeight).toFixed(PDA_BLE_SCALE_DISPLAY_DECIMALS))
		if (type !== 'back' && !(netWeight > 0)) {
			return { code: 400, msg: '出瓶毛重减空瓶重后净重需大于 0，请核对瓶档和称重', data: null }
		}

		const nextCommon = {
			tare: formatScaleValue(tareWeight),
			gross: formatScaleValue(grossMeasured),
			grossMeasured: formatScaleValue(grossMeasured),
			tareSource: 'bottle_profile',
			weightSource: scaleSnapshot.transport === 'web' ? 'web_ble' : 'ble_scale',
			weightSampledAt: selected.sampledAt,
			scaleSessionId: scaleSnapshot.session_id || '',
			scaleStableSeq: Number(scaleSnapshot.stable_seq || 0)
		}

		if (type === 'back') {
			list[index] = syncPdaBackRow({
				...row,
				...nextCommon,
				net: formatScaleValue(netWeight)
			})
		} else {
			list[index] = {
				...row,
				...nextCommon,
				net: formatScaleValue(netWeight)
			}
		}
		persistDraft()
		return {
			code: 0,
			msg: '',
			data: {
				grossMeasured,
				tareWeight,
				netWeight
			}
		}
	}

	function clearScaleWeightFromRow(type, index) {
		if (!canEdit()) return { code: 409, msg: '当前单据不可编辑' }
		const list = type === 'back' ? form.value.backItems : form.value.outItems
		const row = list[index]
		if (!row) return { code: 404, msg: '行不存在', data: null }
		const next = {
			...row,
			gross: '',
			net: '',
			grossMeasured: '',
			tareSource: row.tareSource === 'filling_reweigh' ? 'bottle_profile' : row.tareSource,
			weightSource: '',
			fillingLabelToken: '',
			weightSampledAt: null,
			scaleSessionId: '',
			scaleStableSeq: 0
		}
		list[index] = type === 'back' ? syncPdaBackRow(next) : next
		return { code: 0, msg: '', data: list[index] }
	}

	function isOffline() { return typeof navigator !== 'undefined' && navigator.onLine === false }
	function formBusinessSignature(value) {
		return JSON.stringify(value, (key, item) => (key === 'scanLocation' || key === 'scan_location' ? undefined : item))
	}

	async function revalidateBeforeSubmit() {
		const user = getUser() || {}
		const admin = [user.role, user.role_template].some(role => normalizeText(role).toLowerCase() === 'superadmin')
		if (!admin && !printing) {
			const defaults = user.mobile_sale_defaults || {}
			if (!normalizeText(defaults.vehicle_id) || !normalizeText(defaults.vehicle_no)) return { code: 409, msg: '账号尚未绑定车辆，请联系管理员' }
			if (normalizeText(form.value.vehicleNo) !== normalizeText(defaults.vehicle_no)) return { code: 409, msg: '销售车辆与账号绑定车辆不一致，请使用本车录单' }
		}
		const signature = formBusinessSignature(form.value)
		const snapshot = cloneMobileSale(form.value)
		const rows = [...snapshot.outItems, ...snapshot.backItems].filter((r) => r.bottleNo)
		const [customerRes, depositRes, ...bottleResults] = await Promise.all([
			printing ? watchMobileSaleContext(snapshot.customerId, '', () => ownerMatches() && !disposed) : getPdaCustomerById(snapshot.customerId), previewPdaDepositRows(snapshot),
			...rows.map((row) => findPdaBottleByNo(row.bottleNo, { fresh: true }))
		])
		if (disposed || !ownerMatches() || signature !== formBusinessSignature(form.value)) return { code: 409, msg: '录单内容或账号已变化，请重新核对' }
		if (depositRes?.code !== 0) return { code: depositRes?.code || 503, msg: '暂时无法准备销售单，已保留本次称重，请稍后再保存。' }
		for (const result of [customerRes, ...bottleResults]) {
			if (result?.code !== 0) return result || { code: 503, msg: '档案复核失败，请联网后重试' }
		}
		if (printing) {
			const data = customerRes.data
			if (!data || data.customerId !== snapshot.customerId) return { code: 409, msg: '客户资料正在同步，请稍后再保存' }
			applyContext(data)
			if (contextIssue.value) return { code: 409, msg: contextIssue.value }
			const reservation = await claimVehicle()
			if (reservation.code !== 0) return reservation
		}
		const latestCustomer = printing ? customerRes.data.customer : customerRes.data
		if (!latestCustomer || latestCustomer.is_active === false) return { code: 400, msg: '客户已停用或不可用，请重新选择客户' }
		const pricing = resolvePdaCustomerPricing(latestCustomer)
		if (!pricing.ok) return { code: 400, msg: pricing.msg }
		const changes = []
		if (printing && (snapshot.priceUnit !== form.value.priceUnit ||
			!!snapshot.mobileBackWeightDeferred !== !!form.value.mobileBackWeightDeferred ||
			!!snapshot.mobileHidePriceOnReceipt !== !!form.value.mobileHidePriceOnReceipt)) {
			return { code: 409, msg: '客户计价、回瓶或小票设置已变化，请重新核对后保存' }
		}
		if (!printing && Number(snapshot.unitPrice) !== pricing.unitPrice) changes.push(`客户单价由 ${snapshot.unitPrice} 变为 ${pricing.unitPrice} ${pricing.priceUnit === 'bottle' ? '元/瓶' : '元/kg'}`)
		if (!printing && selectedCustomer.value?.effective_settlement_customer_id && selectedCustomer.value.effective_settlement_customer_id !== latestCustomer.effective_settlement_customer_id) changes.push('客户结算归属已变化')
		const bottles = []
		for (let index = 0; index < rows.length; index++) {
			const row = rows[index]
			const bottle = bottleResults[index].data
			if (!bottle || bottle._id !== row.bottleId || normalizeBottleNo(bottle.bottle_no) !== row.bottleNo || bottle.is_active === false) return { code: 409, msg: `钢瓶 ${row.bottleNo} 档案已变化或停用，请重新选择` }
			if (bottle.tare_weight == null || !Number.isFinite(Number(bottle.tare_weight))) return { code: 400, msg: `钢瓶 ${row.bottleNo} 缺少有效皮重` }
			if (Number(row.tare) !== Number(bottle.tare_weight)) changes.push(`钢瓶 ${row.bottleNo} 皮重由 ${row.tare} 变为 ${bottle.tare_weight} kg，需重新称重`)
			bottles.push({ rowId: row.rowId, bottle })
		}
		if (!Array.isArray(depositRes.data?.depositRows)) return { code: 503, msg: '暂时无法准备销售单，请稍后再保存。' }
		if (changes.length) {
			revalidationCandidate = { signature: formBusinessSignature(form.value), customer: latestCustomer, deposit: depositRes.data, bottles }
			return { code: 409, error_code: 'MOBILE_SALE_REVALIDATION_CHANGED', msg: '现场开单资料有变化，请核对后保存', data: { changes } }
		}
		revalidationCandidate = null
		return { code: 0, customer: latestCustomer, depositRows: depositRes.data.depositRows }
	}

	function applyRevalidationChanges() {
		const candidate = revalidationCandidate
		if (!canEdit() || !candidate || candidate.signature !== formBusinessSignature(form.value)) return false
		applySelectedCustomer(candidate.customer)
		for (const { rowId, bottle } of candidate.bottles) {
			for (const [type, rows] of [['out', form.value.outItems], ['back', form.value.backItems]]) {
				const index = rows.findIndex((row) => row.rowId === rowId)
				if (index >= 0 && Number(rows[index].tare) !== Number(bottle.tare_weight)) {
					clearScaleWeightFromRow(type, index)
					rows[index].tare = String(bottle.tare_weight)
					rows[index].tareSource = 'bottle_profile'
					applyBottleSelection(type, index, bottle)
				}
			}
		}
		form.value.depositRows = candidate.deposit.depositRows
		form.value.depositRaw = candidate.deposit.raw
		form.value.depositCount = candidate.deposit.baseCount
		draftStep.value = 2
		revalidationCandidate = null
		persistDraft()
		return true
	}

	function acceptResponse(res, fromQuery = false) {
		const operationId = frozenSubmission.value?.operationId || receipt.value?.operationId || ''
		const next = mobileSaleReceipt(res, operationId)
		const previous = receipt.value
		receipt.value = previous?.sourceSaved === true && previous.operationId === operationId && next.sourceSaved !== true
			? { ...previous, message: '销售单已保存；最新处理进度暂未查到，请稍后查询原操作' }
			: next
		if (canReleaseMobileSubmission(res, fromQuery)) {
			missingSince = 0
			recoveryDelay = 4500
			draftId = createMobileSaleId()
			frozenSubmission.value = null
		}
		persistDraft()
		if (printing && receipt.value?.sourceSaved === true && receipt.value.operationId === operationId && printingOperation !== operationId) {
			printingOperation = operationId
			const ticket = vehicleTicket, release = claimRequested
			void Promise.resolve(form.value.settlementMode === 'customer_flow' ? undefined : printing.confirmed(receipt.value)).finally(async () => {
				// Let an ordinary rebind proceed as soon as the receipt print attempt ends.
				if (release && ownerMatches()) {
					try { await setMobileSaleVehicleTicket('release', ticket) } catch { /* The saved ticket also expires server-side. */ }
				}
			}).catch(() => {})
		}
		return res
	}

	async function querySubmission() {
		if (submitting.value) return { code: 409, msg: '正在查询或提交，请稍候' }
		if (!ownerMatches()) return { code: 401, msg: '请使用原账号查询提交结果' }
		if (!frozenSubmission.value) return { code: 400, msg: '没有待查询的提交操作' }
		if (isOffline()) return { code: 503, msg: '当前离线，已保留原操作，请联网后查询' }
		const id = frozenSubmission.value.operationId
		const current = () => !disposed && ownerMatches() && frozenSubmission.value?.operationId === id
		submitting.value = true
		try {
			const result = frozenSubmission.value.kind === 'append' ? await getMobileAppendResult(id, current) : await getMobileSaleCreateResult(id, current)
			return current() ? acceptResponse(result, true) : { code: 499 }
		} catch (error) {
			if (!current()) return { code: 499 }
			return acceptResponse({ code: 503, msg: '暂时无法确认结果，原提交内容已保留，请稍后查询', error_code: 'MOBILE_SALE_RESULT_UNKNOWN' }, true)
		} finally { submitting.value = false }
	}

	async function recoverSubmission() {
		const id = frozenSubmission.value?.operationId
		const current = () => foreground && online && !disposed && ownerMatches() && frozenSubmission.value?.operationId === id
		if (!id || !current() || submitting.value) return
		const queried = await querySubmission()
		if (!current() || receipt.value?.sourceSaved === true) return
		recoveryDelay = Math.min(30000, recoveryDelay * 2)
		if (frozenSubmission.value?.kind === 'append') {
			if (queried.error_code === 'SALE_OPERATION_NOT_FOUND') await submit()
			return
		}
		if (queried.error_code !== 'MOBILE_SALE_OPERATION_NOT_FOUND' && queried.error_code !== 'MOBILE_SALE_CLOSED_UNSAVED') return
		if (!missingSince) missingSince = Date.now()
		if (queried.error_code !== 'MOBILE_SALE_CLOSED_UNSAVED' && Date.now() - missingSince < 30000) return
		submitting.value = true
		try {
			const confirmed = queried.error_code === 'MOBILE_SALE_CLOSED_UNSAVED' ? queried : await closeMissingMobileSale(id, current)
			if (!current() || confirmed.data?.operation_id !== id) return
			if (confirmed.data.source_saved === true) { acceptResponse(confirmed, true); return }
			if (confirmed.error_code !== 'MOBILE_SALE_CLOSED_UNSAVED' || confirmed.data.source_saved !== false) return
			acceptResponse(confirmed)
		} catch { return } finally { submitting.value = false }
		// The old operation is permanently closed. Only now may current terms be
		// frozen under a fresh ID. Storage is checked before the new create is sent.
		if (!foreground || !online || disposed || !ownerMatches() || frozenSubmission.value) return
		const result = await submit()
		if (result.code !== 0 && !frozenSubmission.value) vehicleNotice.value = '称重记录已保留，请核对本单提示。'
	}

	async function submit(options = {}) {
		if (unreadableDraft) return { code: 409, msg: '原草稿无法读取，请先检查，避免重复录单' }
		if (submitting.value) return { code: 409, msg: '正在提交，请勿重复操作' }
		if (!ownerMatches()) return { code: 401, msg: '登录账号已变化，请使用原账号恢复草稿' }
		if (draftStatus.value.available) return { code: 409, msg: '请先恢复或处理已有草稿' }
		if (isOffline()) return { code: 503, msg: '当前离线，草稿已保留，请联网后提交' }
		if (frozenSubmission.value && receipt.value?.sourceSaved === true) return querySubmission()
		submitting.value = true
		try {
			if (!frozenSubmission.value) {
				const validation = validatePdaBottleSaleForm(form.value, selectedCustomer.value)
				if (!validation.ok) return { code: 400, msg: validation.msg }
				missingSince = 0
				recoveryDelay = 4500
				if (form.value.appendSource) {
					const source = form.value.appendSource
					const { outRows, backRows } = buildMobileSalePayload(form.value)
					frozenSubmission.value = { kind: 'append', operationId: vehicleTicket, attempted: false,
						payload: { sale_id: source.id, base_version: source.version, outRows, backRows } }
				} else {
					const checked = await revalidateBeforeSubmit()
					if (checked.code !== 0) return checked
					frozenSubmission.value = { operationId: draftId, payload: cloneMobileSale(buildMobileSalePayload({ ...form.value, depositRows: checked.depositRows }, { ...options, vehicleTicket: claimed ? vehicleTicket : '', customer: checked.customer })), attempted: false }
				}
				receipt.value = mobileSaleReceipt({ msg: '正在保存本次提交，请勿另建相同单据' }, frozenSubmission.value.operationId)
			}
			const previouslyAttempted = Boolean(frozenSubmission.value.attempted)
			if (!persistDraft({ force: true })) {
				if (!previouslyAttempted) {
					frozenSubmission.value = null
					receipt.value = mobileSaleReceipt({ code: 507, msg: '草稿存储失败，销售单尚未发送', data: { source_saved: false } }, '')
				}
				return { code: 507, msg: previouslyAttempted ? '存储失败，原提交结果仍待确认；请查询原操作，不能另建单据' : '草稿未能保存，尚未发送销售单；请先恢复浏览器存储后重试' }
			}
			frozenSubmission.value.attempted = true
			if (!persistDraft({ force: true })) {
				if (!previouslyAttempted) {
					frozenSubmission.value = null
					receipt.value = mobileSaleReceipt({ code: 507, msg: '提交凭据未保存，销售单尚未发送', data: { source_saved: false } }, '')
				}
				return { code: 507, msg: previouslyAttempted ? '存储失败，原提交内容仍已冻结；请查询原操作' : '提交凭据未能保存，尚未发送销售单' }
			}
			if (!ownerMatches()) return { code: 401, msg: '账号已变化，原提交未发送' }
			const { operationId, payload } = frozenSubmission.value
			if (!previouslyAttempted && form.value.settlementMode !== 'customer_flow') printing?.arm(operationId)
			const current = () => !disposed && ownerMatches() && frozenSubmission.value?.operationId === operationId
			const send = frozenSubmission.value.kind === 'append' ? submitMobileAppend : createMobileSale
			const result = await send(operationId, cloneMobileSale(payload), current)
			if (!current()) return { code: 499, msg: '已退出本单，原记录保留。' }
			return acceptResponse(result)
		} catch (error) {
			if (disposed || !ownerMatches()) return { code: 499, msg: '已退出本单，原记录保留。' }
			if (!frozenSubmission.value?.attempted) return { code: 503, msg: error?.message || '提交前核对失败，尚未发送销售单' }
			return acceptResponse({ code: 503, error_code: 'MOBILE_SALE_RESULT_UNKNOWN', msg: '提交结果尚未确认。原内容已保留，请查询或重试原操作' })
		} finally { submitting.value = false }
	}

	return {
		crewNotice, crewSyncing, contextIssue, vehicleRevoked, termsNotice, vehicleNotice, boundVehicleOnly, claimVehicle, releaseVehicle, restartContext, setForeground,
		syncDefaultDateIfUntouched, resetDateToToday,
		invalidateAsyncWork,
		openAppend, getDraftId: () => draftId,
		pdaStep,
		draftStep,
		draftStatus,
		receipt,
		submissionFrozen,
		submissionLocked,
		persistDraft,
		restoreDraft,
		discardDraft,
		startNewSale,
		querySubmission,
		recoverSubmission,
		applyRevalidationChanges,
		form,
		selectedCustomer,
		customerKeyword,
		resolvingBottleKey,
		submitting,
		applySelectedCustomer,
		applyBottleSelection,
		attachBottleScanLocation,
		applyDeliverySelection,
		applyVehicleSelection,
		hydrateSelectedCustomer,
		searchCustomers,
		setCustomerKeyword,
		clearSelectedCustomer,
		addOutItem,
		removeOutItem,
		addBackItem,
		removeBackItem,
		normalizeOutBottle,
		normalizeBackBottle,
		applyScaleWeightToRow,
		clearScaleWeightFromRow,
		resolveBottle,
		submit
	}
}
