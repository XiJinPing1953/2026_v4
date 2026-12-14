'use strict'

const { applySale } = require('./vehicleCargoPilotLocal')
const { applyFleetBackfill } = require('./fleetBackfill')
const { updateSaleRefs } = require('./saleBottleIndexLocal')
const { touchBottleSources } = require('./bottleSourceGuardLocal')
const { context: webSaveContext } = require('./webSaleSave')
const numbers = doc => ['out_items', 'back_items', 'agent_sale_items'].flatMap(field => (doc?.[field] || []).map(row => row.bottle_no))

async function guardSaleSource(database, command, before, after) {
	await touchBottleSources(database, command, [...numbers(before), ...numbers(after)])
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
