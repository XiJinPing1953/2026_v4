import { createSaleV2, getCustomerDepositV1 } from '@/services/sale'
import { callCloud } from '@/services/api'
import { normalizeSaleDraft } from '@/services/models/sale'
import { createMobileSaleId } from './mobileSaleDraft'
import { resolvePdaCustomerPricing } from './customer'
import { normalizePdaScanLocation } from './location'
import { buildDepositPreviewRows, normalizeBottleNo, normalizeText, todayDate, toNumber } from './shared'

const PDA_SALE_WEIGHT_DECIMALS = 1

function formatPdaSaleWeight(value) {
	const num = toNumber(value, null)
	if (num == null) return ''
	return Number(num).toFixed(PDA_SALE_WEIGHT_DECIMALS)
}

export function createPdaOutItem() {
	return {
		rowId: createMobileSaleId('row'),
		bottleNo: '',
		bottleId: '',
		gross: '',
		tare: '',
		net: '',
		grossMeasured: '',
		tareSource: '',
		weightSource: '',
		weightSampledAt: null,
		scanLocation: null
	}
}

export function createPdaBackItem() {
	return {
		rowId: createMobileSaleId('row'),
		bottleNo: '',
		bottleId: '',
		gross: '',
		tare: '',
		net: '',
		grossMeasured: '',
		tareSource: '',
		weightSource: '',
		weightSampledAt: null,
		scanLocation: null
	}
}

function buildNormalizedRowLocation(row = {}) {
	return normalizePdaScanLocation(row.scanLocation || row.scan_location)
}

export function createPdaBottleSaleForm() {
	return {
		date: todayDate(),
		customerId: '',
		customerName: '',
		delivery1: '',
		delivery2: '',
		vehicleNo: '',
		remark: '',
		mobileBackWeightDeferred: false,
		mobileHidePriceOnReceipt: false,
		priceUnit: 'kg',
		unitPrice: '',
		settlementMode: 'sale',
		paymentStatus: 'unpaid',
		paymentMethod: 'on_account',
		amountReceived: '0',
		roundingAmount: '0',
		applyOffsetCredit: false,
		offsetEnabled: false,
		outItems: [createPdaOutItem()],
		backItems: [],
		depositRows: [],
		depositRaw: '',
		depositCount: 0
	}
}

function normalizeOutRow(row = {}) {
	const bottleNo = normalizeBottleNo(row.bottleNo || row.bottle_no)
	const gross = toNumber(row.gross ?? row.gross_weight ?? row.grossMeasured ?? row.gross_measured, null)
	const tare = toNumber(row.tare ?? row.tare_weight, null)
	const net = toNumber(row.net ?? row.net_weight, null)
	if (!bottleNo || !(gross > 0) || !(tare >= 0) || !(net > 0)) return null
	const normalized = {
		bottleNo,
		bottleId: normalizeText(row.bottleId || row.bottle_id),
		gross: toNumber(formatPdaSaleWeight(gross), gross),
		tare: toNumber(formatPdaSaleWeight(tare), tare),
		net: toNumber(formatPdaSaleWeight(net), net)
	}
	const scanLocation = buildNormalizedRowLocation(row)
	if (scanLocation) normalized.scanLocation = scanLocation
	return normalized
}

function normalizeBackRow(row = {}) {
	const bottleNo = normalizeBottleNo(row.bottleNo || row.bottle_no)
	if (!bottleNo) return null
	const gross = toNumber(row.gross ?? row.gross_weight, null)
	const tare = toNumber(row.tare ?? row.tare_weight, null)
	const net = toNumber(row.net ?? row.net_weight, null)
	if (!(gross > 0) || tare == null || !(tare >= 0) || net == null) return null
	const normalized = {
		bottleNo,
		bottleId: normalizeText(row.bottleId || row.bottle_id),
		gross: toNumber(formatPdaSaleWeight(gross), gross),
		tare: toNumber(formatPdaSaleWeight(tare), tare),
		net: toNumber(formatPdaSaleWeight(net), net)
	}
	const scanLocation = buildNormalizedRowLocation(row)
	if (scanLocation) normalized.scanLocation = scanLocation
	return normalized
}

function normalizeDepositRows(rows = []) {
	return rows
		.map((row) => normalizeBottleNo(row?.bottle_no || row?.bottleNo))
		.filter(Boolean)
		.map((bottleNo) => ({ bottle_no: bottleNo }))
}

export function syncPdaBackRow(row = {}) {
	const next = {
		...row,
		rowId: row.rowId || createMobileSaleId('row'),
		bottleNo: normalizeBottleNo(row.bottleNo || row.bottle_no),
		bottleId: normalizeText(row.bottleId || row.bottle_id),
		gross: normalizeText(row.gross ?? row.gross_weight),
		tare: normalizeText(row.tare ?? row.tare_weight),
		net: normalizeText(row.net ?? row.net_weight),
		grossMeasured: normalizeText(row.grossMeasured ?? row.gross_measured),
		tareSource: normalizeText(row.tareSource ?? row.tare_source),
		weightSource: normalizeText(row.weightSource ?? row.weight_source),
		weightSampledAt: row.weightSampledAt ?? row.weight_sampled_at ?? null,
		scanLocation: buildNormalizedRowLocation(row)
	}
	const gross = toNumber(next.gross, null)
	const tare = toNumber(next.tare, null)
	if (gross != null && tare != null) {
		next.net = formatPdaSaleWeight(gross - tare)
	}
	return next
}

export function applyBottleToSaleRow(row = {}, bottle = {}, options = {}) {
	const tareWeight = toNumber(bottle?.tare_weight, null)
	const nextBottleNo = normalizeBottleNo(bottle?.bottle_no || row.bottleNo || row.bottle_no)
	const currentBottleNo = normalizeBottleNo(row.bottleNo || row.bottle_no)
	const bottleChanged = Boolean(currentBottleNo && nextBottleNo && currentBottleNo !== nextBottleNo)
	const hasCurrentTare = normalizeText(row.tare ?? row.tare_weight)
	const currentTareSource = normalizeText(row.tareSource ?? row.tare_source)
	const shouldClearMeasuredWeight = bottleChanged
	const next = {
		...row,
		rowId: row.rowId || createMobileSaleId('row'),
		bottleNo: nextBottleNo,
		bottleId: normalizeText(bottle?._id || row.bottleId || row.bottle_id),
		gross: shouldClearMeasuredWeight ? '' : normalizeText(row.gross ?? row.gross_weight),
		net: bottleChanged ? '' : normalizeText(row.net ?? row.net_weight),
		grossMeasured: shouldClearMeasuredWeight ? '' : normalizeText(row.grossMeasured ?? row.gross_measured),
		weightSource: shouldClearMeasuredWeight ? '' : normalizeText(row.weightSource ?? row.weight_source),
		weightSampledAt: shouldClearMeasuredWeight ? null : row.weightSampledAt ?? row.weight_sampled_at ?? null,
		scanLocation: bottleChanged ? null : buildNormalizedRowLocation(row)
	}
	if (tareWeight != null && (options.fillTare || !hasCurrentTare || currentTareSource === 'bottle_profile')) {
		next.tare = String(tareWeight)
		next.tareSource = 'bottle_profile'
	} else if (tareWeight == null && currentTareSource === 'bottle_profile') {
		next.tare = ''
		next.tareSource = ''
	}
	if (!normalizeText(next.tare)) next.tareSource = ''
	return options.fillTare ? syncPdaBackRow(next) : next
}

export async function previewPdaDepositRows(form = {}) {
	const customerId = normalizeText(form.customerId)
	if (!customerId) return { code: 400, msg: '请先选择客户' }
	const res = await getCustomerDepositV1({
		customerId,
		customerName: normalizeText(form.customerName),
		date: normalizeText(form.date) || todayDate()
	})
	if (res?.code !== 0) {
		return { code: res?.code ?? -1, msg: res?.msg || '存瓶查询失败', data: { depositRows: [], raw: '', baseCount: 0 } }
	}
	// Inventory belongs to the delivery site, even when its billing parent changes.
	if (res.data?.customer_id && normalizeText(res.data.customer_id) !== customerId) {
		return { code: 409, msg: '客户存瓶资料正在更新，请稍后重试' }
	}
	const baseBottleNos = Array.isArray(res?.data?.bottles) ? res.data.bottles : []
	const depositRows = buildDepositPreviewRows({
		baseBottleNos,
		outItems: form.outItems || [],
		backItems: form.backItems || []
	})
	return {
		code: 0,
		msg: '',
		data: {
			depositRows,
			raw: normalizeText(res?.data?.raw),
			baseCount: Number(res?.data?.count || baseBottleNos.length || 0)
		}
	}
}

export function buildPdaSaleDraft(form = {}) {
	const outItems = (form.outItems || []).map(normalizeOutRow).filter(Boolean)
	const backItems = (form.backItems || []).map(normalizeBackRow).filter(Boolean)
	const depositRows = normalizeDepositRows(form.depositRows || [])
	return {
		form: {
			date: normalizeText(form.date) || todayDate(),
			customerId: normalizeText(form.customerId),
			customerName: normalizeText(form.customerName),
			deliveryMan1: normalizeText(form.delivery1),
			deliveryMan2: normalizeText(form.delivery2),
			vehicleNo: normalizeText(form.vehicleNo),
			remark: normalizeText(form.remark),
			priceUnit: form.priceUnit || 'kg',
			settlementMode: form.settlementMode || 'sale',
			unitPrice: toNumber(form.unitPrice, 0),
			bizMode: 'bottle',
			ticketImage: '',
			ticketImages: []
		},
		truck: {
			truckNo: '',
			truckOutGross: '',
			truckBackGross: '',
			truckSettleTare: '',
			truckSettleGross: '',
			truckGrossDiff: ''
		},
		flow: {
			flowPrev: '',
			flowCurr: '',
			flowVolume: '',
			flowRatio: ''
		},
		settlement: {
			paymentStatus: 'unpaid',
			paymentMethod: 'on_account',
			amountReceived: 0,
			roundingAmount: 0,
			applyOffsetCredit: false,
			offsetEnabled: false,
			paymentNote: ''
		},
		outItems,
		backItems,
		depositRows,
		agentSaleRows: []
	}
}

export function validatePdaBottleSaleForm(form = {}, customer = null) {
	if (!normalizeText(form.date)) return { ok: false, msg: '请选择日期' }
	if (!normalizeText(form.customerId)) return { ok: false, msg: '请先选择客户' }
	const pricing = resolvePdaCustomerPricing(customer || { default_price_unit: form.priceUnit || 'kg', default_unit_price: form.unitPrice })
	if (!pricing.ok) return { ok: false, msg: pricing.msg }

	const outRows = (form.outItems || []).filter((row) => normalizeBottleNo(row?.bottleNo || row?.bottle_no))
	const outgoing = new Set(outRows.map(row => normalizeBottleNo(row.bottleNo)))
	for (const row of form.backItems || []) {
		const no = normalizeBottleNo(row.bottleNo)
		if (no && outgoing.has(no)) return { ok: false, msg: `${no} 号瓶已记为出瓶，本单不能同时记为回瓶` }
	}
	for (const rows of [outRows, form.backItems || []]) {
		const seen = new Set()
		for (const row of rows) {
			const no = normalizeBottleNo(row.bottleNo)
			if (!no) continue
			if (seen.has(no)) return { ok: false, msg: `同一方向不能重复填写钢瓶 ${no}` }
			seen.add(no)
			if (!row.bottleId) return { ok: false, msg: `请先查档确认钢瓶 ${no}` }
			if ([row.gross, row.tare, row.net].some((value) => toNumber(value, null) == null)) return { ok: false, msg: `钢瓶 ${no} 尚未完成毛重、皮重、净重称重` }
			if (Math.abs(Number(row.gross) - Number(row.tare) - Number(row.net)) > 0.001) return { ok: false, msg: `钢瓶 ${no} 的毛重、皮重和净重不一致，请重新称重` }
		}
	}
	const invalidOut = outRows.find((row) => !normalizeOutRow(row))
	if (invalidOut) return { ok: false, msg: '出瓶行需填写有效瓶号，并完成毛重、皮重、净重称重闭环' }
	const outItems = outRows.map(normalizeOutRow).filter(Boolean)

	const backItems = (form.backItems || []).filter((row) => normalizeBottleNo(row?.bottleNo || row?.bottle_no))
	if (backItems.some(row => (row.weightSource === 'deferred_back_scan') !== !!form.mobileBackWeightDeferred)) {
		return { ok: false, msg: '回瓶方式已变化，请删除原回瓶后重新扫码' }
	}
	if (form.priceUnit === 'm3' && outRows.some(row => row.weightSource !== 'filling_reweigh')) return { ok:false, msg:'流量单出瓶请扫描灌装复秤码' }
	if (form.priceUnit === 'bottle' && outRows.some(row => !['filling_reweigh', 'temporary_bottle_bypass'].includes(row.weightSource))) return { ok: false, msg: '按瓶出售出瓶缺少本轮有效灌装复秤记录' }
	const invalidBack = backItems.find((row) => !normalizeBackRow(row))
	if (invalidBack) {
		return { ok: false, msg: '回瓶行需填写有效瓶号，并完成毛重、皮重、净重称重闭环' }
	}
	if (!outItems.length && !backItems.length) return { ok: false, msg: '至少填写一行已完成称重的出瓶或回瓶' }

	return { ok: true, unitPrice: pricing.unitPrice }
}

export async function submitPdaBottleSale(form = {}, options = {}) {
	const customer = options.customer || null
	const validation = validatePdaBottleSaleForm(form, customer)
	if (!validation.ok) return { code: 400, msg: validation.msg }

	const depositRes = await previewPdaDepositRows(form)
	if (depositRes.code !== 0) return depositRes

	const draft = buildPdaSaleDraft({
		...form,
		unitPrice: validation.unitPrice,
		depositRows: depositRes.data.depositRows
	})
	const res = await createSaleV2(draft)
	return {
		...res,
		depositPreview: depositRes.data
	}
}

export function buildMobileSalePayload(form, options = {}) {
	const draft = buildPdaSaleDraft(form)
	const payload = normalizeSaleDraft({
		...draft.form, ...draft.settlement,
		delivery1: form.delivery1, delivery2: form.delivery2, carNo: form.vehicleNo,
		outItems: draft.outItems, backItems: draft.backItems, depositRows: draft.depositRows,
		agentSaleRows: []
	})
	Object.assign(payload.base, { priceUnit: draft.form.priceUnit, settlementMode: draft.form.settlementMode, unitPrice: draft.form.unitPrice })
	if (form.mobileBackWeightDeferred) payload.base.mobileBackWeightDeferred = true
	if (form.mobileHidePriceOnReceipt) payload.base.mobileHidePriceOnReceipt = true
	if (form.vehicleId) payload.base.vehicleId = form.vehicleId
	if (options.vehicleTicket) payload.base.vehicleTicket = options.vehicleTicket
	if (options.customer) payload.base.settlementCustomerId = normalizeText(options.customer.effective_settlement_customer_id || options.customer.settlement_customer_id || options.customer._id)
	for (const [key, rows] of [['outRows', form.outItems], ['backRows', form.backItems]]) {
		payload[key] = payload[key].map((row) => {
			const source = rows.find((item) => normalizeBottleNo(item.bottleNo) === row.bottle_no)
			// Labels use the verified filling proof, not BLE session/sample placeholders.
			if (source?.weightSource === 'deferred_back_scan') return { ...row, weight_source: 'deferred_back_scan' }
			if (source?.weightSource === 'temporary_bottle_bypass') return { ...row, weight_source: 'temporary_bottle_bypass' }
			if (source?.weightSource === 'filling_reweigh') return {
				...row, weight_source: 'filling_reweigh', filling_label_token: source.fillingLabelToken || ''
			}
			return {
				...row,
				weight_source: source?.weightSource || '',
				weight_sampled_at: source?.weightSampledAt || null,
				scale_session_id: source?.scaleSessionId || '',
				scale_stable_seq: Number(source?.scaleStableSeq || 0)
			}
		})
	}
	if (options.confirmedWarnings) payload.ignore_bottle_flow_warning = true
	return payload
}

// Source and operation are committed together before the create handler finishes its downstream work.
// A confirmed read may release the driver early. The original request alone completes those effects.
export async function createMobileSale(operationId, payload, current = () => true) {
	let finished = false
	let timer
	const active = () => !finished && current()
	const create = callCloud('crm-sale', {
		action: 'createMobileV1', data: { operation_id: operationId, payload }, timeout: 120000, isResponseCurrent: active
	})
	const committed = new Promise(resolve => {
		async function check() {
			if (!active()) return
			try {
				const result = await getMobileSaleCreateResult(operationId, active)
				const data = result?.data
				if (active() && result?.code === 0 && data?.source_saved === true && data.source_exists === true
					&& data.operation_id === operationId && data.sale_id) {
					resolve(result)
					return
				}
			} catch {
				// A failed read cannot overrule either the original create or the frozen retry receipt.
			}
			if (active()) timer = setTimeout(check, 5000)
		}
		timer = setTimeout(check, 3000)
	})
	try {
		return await Promise.race([create, committed])
	} finally {
		finished = true
		clearTimeout(timer)
	}
}

export function submitMobileAppend(operationId, payload, isResponseCurrent) {
	return callCloud('crm-sale', { action: 'appendMobileV1', data: { operation_id: operationId, ...payload }, timeout: 120000, isResponseCurrent })
}
export function getMobileAppendResult(operationId, isResponseCurrent) {
	return callCloud('crm-sale', { action: 'getMobileAppendResultV1', data: { operation_id: operationId }, isResponseCurrent })
}

export function closeMissingMobileSale(operationId, isResponseCurrent) {
	return callCloud('crm-sale', { action: 'closeMissingMobileV1', data: { operation_id: operationId }, isResponseCurrent })
}

export function watchMobileSaleContext(customerId, version = '', isResponseCurrent) {
	return callCloud('crm-sale', { action: 'watchMobileSaleContextV1', data: { customerId, version }, timeout: 22000, isResponseCurrent })
}

export function setMobileSaleVehicleTicket(mode, ticket, vehicleId, vehicleNo) {
	return callCloud('crm-sale', { action: 'setMobileSaleVehicleTicketV1', data: { mode, ticket, vehicleId, vehicleNo } })
}

export function getMobileSaleCreateResult(operationId, isResponseCurrent) {
	return callCloud('crm-sale', { action: 'getMobileCreateResultV1', data: { operation_id: operationId }, isResponseCurrent })
}
