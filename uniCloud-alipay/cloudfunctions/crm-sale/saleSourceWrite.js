'use strict'

const { applySale } = require('./vehicleCargoPilotLocal')
const { applyFleetBackfill } = require('./fleetBackfill')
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

// Only the source write belongs here; existing accounting/flow follow-up keeps
// its existing recovery semantics. Mobile creation supplies its own transaction.
async function writeSaleSource(db, before, after, write, pickup = null, fleetBackfillOptions = null) {
	const webSave = webSaveContext.getStore()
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
		await guardSaleSource(tx, db.command, before, after)
		const result = await write(tx)
		if (pickup) {
			await require('./pilotBillingReturns').applyPickupSale(tx, db.command, before, after, before._id,
				pickup.user, pickup.rows, pickup.resolveCustomerRefs, pickup.preview)
		} else if (!before && fleetBackfillOptions?.enabled) {
			await applyFleetBackfill(tx, db.command, after, result.id, fleetBackfillOptions)
		} else await applySale(tx, db.command, before, after, before?._id || result.id)
		await updateSaleRefs(tx, before?._id || result.id, before, after)
		if (webSave) await webSave.record(tx, before, after, result)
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
