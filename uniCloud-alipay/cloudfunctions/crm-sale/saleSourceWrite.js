'use strict'

const { applySale } = require('./vehicleCargoPilotLocal')
const { applyFleetBackfill } = require('./fleetBackfill')
const { applySaleCycleInTx } = require('./saleBottleCycle')
const { updateSaleRefs } = require('./saleBottleIndexLocal')
const { touchBottleSources } = require('./bottleSourceGuardLocal')
const { context: webSaveContext } = require('./webSaleSave')
const numbers = doc => ['out_items', 'back_items', 'agent_sale_items'].flatMap(field => (doc?.[field] || []).map(row => row.bottle_no))
const normBottleNo = value => String(value ?? '').trim().toUpperCase().replace(/\s+/g, '')

async function assertNoSameDayCustomerDuplicateOut(database, before, after) {
	if (!after || after.biz_mode !== 'bottle') return
	const saleDate = String(after.date || '').trim()
	const deliveryCustomerId = String(after.delivery_customer_id || after.customer_id || '').trim()
	if (!saleDate || !deliveryCustomerId) return
	const beforeOutSet = new Set((before?.out_items || []).map(row => normBottleNo(row?.bottle_no)).filter(Boolean))
	const addedOutNos = [...new Set(
		(after.out_items || [])
			.map(row => normBottleNo(row?.bottle_no))
			.filter(no => no && !beforeOutSet.has(no))
	)]
	if (!addedOutNos.length) return

	const queryField = (after.delivery_customer_id && after.delivery_customer_id !== after.customer_id)
		? 'delivery_customer_id'
		: 'customer_id'
	const res = await database.collection('crm_sale_records')
		.where({ [queryField]: deliveryCustomerId, date: saleDate })
		.field({ _id: true, biz_mode: true, customer_id: true, delivery_customer_id: true, created_at: true, out_items: true, back_items: true })
		.limit(50)
		.get()
	const currentId = String(before?._id || after._id || '')
	const peers = (Array.isArray(res?.data) ? res.data : [])
		.filter(row =>
			String(row?._id || '') !== currentId
			&& row?.biz_mode === 'bottle'
			&& String(row?.delivery_customer_id || row?.customer_id || '').trim() === deliveryCustomerId
		)
		.sort((a, b) => Number(a.created_at || 0) - Number(b.created_at || 0))
	if (!peers.length) return

	const addedSet = new Set(addedOutNos)
	const latestState = new Map()
	for (const sale of peers) {
		for (const item of sale.out_items || []) {
			const no = normBottleNo(item?.bottle_no)
			if (addedSet.has(no)) latestState.set(no, 'out')
		}
		for (const item of sale.back_items || []) {
			const no = normBottleNo(item?.bottle_no)
			if (addedSet.has(no)) latestState.set(no, 'back')
		}
	}
	const duplicated = addedOutNos.filter(no => latestState.get(no) === 'out')
	if (duplicated.length) {
		throw Object.assign(
			new Error(`${duplicated.join('、')} 号瓶今天已出瓶给该客户且尚未回瓶，不能重复出瓶（请核对是否重复开单）`),
			{ code: 422, cargoCode: 422, permanent: true }
		)
	}
}

async function guardSaleSource(database, command, before, after) {
	await touchBottleSources(database, command, [...numbers(before), ...numbers(after)])
	await assertNoSameDayCustomerDuplicateOut(database, before, after)
}

function hasVoucherImpactingChange(before, after) {
	if (!before) return false
	if (!after) return true
	const fields = [
		'date', 'customer_id', 'customer_name', 'delivery_customer_id', 'biz_mode',
		'price_unit', 'unit_price', 'settlement_mode',
		'truck_out_gross', 'truck_back_gross', 'truck_settle_tare', 'truck_settle_gross', 'truck_sale_net',
		'flow_index_prev', 'flow_index_curr', 'flow_volume_m3',
		'amount_received', 'rounding_amount', 'payment_status', 'payment_method'
	]
	for (const key of fields) {
		if (JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null)) return true
	}
	for (const listKey of ['out_items', 'back_items', 'agent_sale_items']) {
		if (JSON.stringify(before[listKey] || []) !== JSON.stringify(after[listKey] || [])) return true
	}
	return false
}

async function guardSaleVoucherInTx(tx, before, after) {
	if (!before || !after || !hasVoucherImpactingChange(before, after)) return
	const source = `sale:${before._id}`
	const res = await tx.collection('crm_vouchers').where({ source }).limit(1).get()
	const voucher = (Array.isArray(res?.data) ? res.data[0] : res?.data) || null
	if (!voucher) return
	const st = String(voucher.status || '').trim()
	if (st === 'posted') {
		throw Object.assign(
			new Error('该销售单关联凭证已过账，不能直接修改重量、金额、客户或日期；请先反过账/冲销凭证后再修改'),
			{ code: 400, cycleCode: 400, error_code: 'SALE_VOUCHER_POSTED' }
		)
	}
	if (st === 'deleting') {
		throw Object.assign(
			new Error('关联凭证正在删除，请刷新后重试'),
			{ code: 409, cycleCode: 409, error_code: 'SALE_VOUCHER_CONFLICT' }
		)
	}
	const casWhere = {
		_id: voucher._id,
		status: voucher.status || 'draft',
		...(voucher.updated_at !== undefined ? { updated_at: voucher.updated_at } : {})
	}
	const lockRes = await tx.collection('crm_vouchers').where(casWhere).update({
		updated_at: Math.max(Date.now(), Number(voucher.updated_at || 0) + 1)
	})
	if (Number(lockRes?.updated) !== 1) {
		throw Object.assign(
			new Error('关联凭证状态已并发变化，请刷新后重试'),
			{ code: 409, cycleCode: 409, error_code: 'SALE_VOUCHER_CONFLICT' }
		)
	}
}

// Voucher-sensitive edits and the source share a transaction. Mobile creation has its own transaction.
async function writeSaleSource(db, before, after, write, pickup = null, fleetBackfillOptions = null, hooks = null) {
	const webSave = webSaveContext.getStore()
	const { createTxDeadlineMs, assertTxWithinBudget } = require('./bottleCycleReplayLocal')
	const deadlineMs = createTxDeadlineMs()
	const tx = await db.startTransaction()
	try {
		if (webSave) await webSave.prepare(tx, before, after)
		if (before) {
			const result = await tx.collection('crm_sale_records').doc(before._id).get()
			const current = Array.isArray(result.data) ? result.data[0] : result.data
			// guardMutation can close an expired mobile receipt in this same request.
			// Accept only its terminal metadata transition; compare every business field.
			const closed = before.mobile_create_operation_key && before.mobile_create_state === 'processing'
				&& ['pending_review', 'completed'].includes(current?.mobile_create_state)
			const comparable = closed ? { ...current, mobile_create_state: before.mobile_create_state, updated_at: before.updated_at } : current
			if (JSON.stringify(comparable) !== JSON.stringify(before)) throw Object.assign(new Error('销售单已变化，请刷新后重试'), { code: 409, error_code: 'SALE_SOURCE_CHANGED' })
		}
		if (hooks?.preflightInTx) await hooks.preflightInTx(tx)
		await guardSaleVoucherInTx(tx, before, after)
		await guardSaleSource(tx, db.command, before, after)
		const result = await write(tx)
		const saleId = before?._id || result.id
		let fleetBackfillResult = null
		if (pickup) {
			await require('./pilotBillingReturns').applyPickupSale(tx, db.command, before, after, before._id,
				pickup.user, pickup.rows, pickup.resolveCustomerRefs, pickup.preview)
		} else if (!before && fleetBackfillOptions?.enabled) {
			fleetBackfillResult = await applyFleetBackfill(tx, db.command, after, result.id, fleetBackfillOptions)
		} else await applySale(tx, db.command, before, after, saleId, null, false, { deadlineMs })
		await applySaleCycleInTx(tx, db.command, before, after, saleId, {
			fromPda: Boolean(pickup),
			fleetBackfillResult,
			operatorId: pickup?.user?._id || after?.updated_by || after?.created_by || '',
			operatorName: pickup?.user?.nickname || pickup?.user?.username || after?.updated_by_name || after?.created_by_name || '',
			deadlineMs
		})
		await updateSaleRefs(tx, saleId, before, after)
		if (before && after && hasVoucherImpactingChange(before, after)) await hooks?.syncDraft?.(tx)
		if (hooks?.afterCycleInTx) await hooks.afterCycleInTx(tx, saleId)
		if (webSave) await webSave.record(tx, before, after, result)
		assertTxWithinBudget(deadlineMs, '销售单事务提交')
		if (webSave) webSave.commitAttempted = true
		await tx.commit()
		if (webSave) webSave.saved = true
		return result
	} catch (error) {
		await tx.rollback().catch(() => {})
		throw error
	}
}

module.exports = { guardSaleSource, writeSaleSource }
