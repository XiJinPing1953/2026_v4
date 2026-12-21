'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createFakeDb } = require('./fakeCloudDb.cjs')

const core = require('../uniCloud-alipay/cloudfunctions/common/bottleCycleCore')
const store = require('../uniCloud-alipay/cloudfunctions/common/bottleCycleStore')

const { STATES, EVENTS, CHANNELS, OUT_LOSS_QUALITY, RETURN_LOSS_QUALITY, CYCLE_STATUS } = core
const ENFORCED = { mode: 'enforced', cutoff_day: '2026-12-21', bypass_legacy_anomaly_after_cutoff: true, use_cycle_head_for_reweigh_guard: true }
const SHADOW = { mode: 'shadow' }

const T0 = Date.parse('2026-12-21T08:00:00+08:00')
const HOUR = 3600000

async function runTx(db, fn) {
	const tx = await db.startTransaction()
	try {
		const res = await fn(tx)
		await tx.commit()
		return res
	} catch (err) {
		await tx.rollback().catch(() => {})
		throw err
	}
}

function base(bottleId, bottleNo, type, sourceType, sourceId, at, extra = {}) {
	return {
		bottle_id: bottleId,
		bottle_no: bottleNo,
		tare_weight: 124,
		type,
		source_type: sourceType,
		source_id: sourceId,
		at,
		operator_id: 'op-1',
		operator_name: '测试员',
		...extra
	}
}

test('full 7-step hardware BLE loop closes cleanly and computes all 4 segments + durations', async () => {
	const h = createFakeDb()
	const run = (event) => runTx(h.db, tx => store.applyEventInTx(tx, event, { policy: ENFORCED }))

	const r1 = await run(base('b42', '42', EVENTS.RETURN_REWEIGH, 'return_reweigh', 'rr-1', T0, {
		gross_weight: 125.0, channel: CHANNELS.PDA_BLE, device_id: 'FLOOR-1', round_id: 'rnd-1'
	}))
	assert.equal(r1.head.state, STATES.AT_STATION_WEIGHED_EMPTY)
	assert.equal(r1.activeCycle.origin, 'initial_return_reweigh')

	const r2 = await run(base('b42', '42', EVENTS.FILL_REWEIGH, 'filling', 'fill-1', T0 + 1 * HOUR, {
		gross_weight: 190.5, channel: CHANNELS.PDA_BLE, device_id: 'FLOOR-1', label_token: 'tok-1'
	}))
	assert.equal(r2.head.state, STATES.AT_STATION_FULL)
	assert.equal(r2.activeCycle.metrics.fill_net_total_kg, 65.5)

	const r3 = await run(base('b42', '42', EVENTS.TRUCK_LOAD, 'vehicle_cargo', 'load-1', T0 + 3 * HOUR, {
		vehicle_id: 'v1', plate: '冀A19E6T', filling_id: 'fill-1'
	}))
	assert.equal(r3.head.state, STATES.ON_TRUCK_FULL)
	assert.equal(r3.head.vehicle_id, 'v1')

	const r4 = await run(base('b42', '42', EVENTS.SALE_OUT, 'sale', 'sale-1', T0 + 5 * HOUR, {
		vehicle_id: 'v1', plate: '冀A19E6T', customer_id: 'c1', customer_name: '测试客户A',
		gross_weight: 190.0, channel: CHANNELS.PDA_BLE, device_id: 'HANG-1'
	}))
	assert.equal(r4.head.state, STATES.AT_CUSTOMER)
	assert.equal(r4.activeCycle.metrics.out_loss_kg, 0.5)
	assert.equal(r4.activeCycle.metrics.out_loss_quality, OUT_LOSS_QUALITY.MEASURED_BLE)

	const r5 = await run(base('b42', '42', EVENTS.SALE_BACK, 'sale', 'sale-2', T0 + 53 * HOUR, {
		vehicle_id: 'v2', plate: '冀A38U7G', customer_id: 'c1', customer_name: '测试客户A',
		gross_weight: 126.0, channel: CHANNELS.PDA_BLE, device_id: 'HANG-2'
	}))
	assert.equal(r5.head.state, STATES.ON_TRUCK_EMPTY)
	assert.equal(r5.activeCycle.metrics.customer_usage_kg, 64.0)

	const r6 = await run(base('b42', '42', EVENTS.TRUCK_UNLOAD_EMPTY, 'vehicle_cargo', 'unload-1', T0 + 55 * HOUR, {
		vehicle_id: 'v2', plate: '冀A38U7G'
	}))
	assert.equal(r6.head.state, STATES.AT_STATION_UNLOADED)

	// Next round return_reweigh both closes Cycle 1 (calculating return loss) and opens Cycle 2!
	const r7 = await run(base('b42', '42', EVENTS.RETURN_REWEIGH, 'return_reweigh', 'rr-2', T0 + 56 * HOUR, {
		gross_weight: 125.5, channel: CHANNELS.PDA_BLE, device_id: 'FLOOR-1', round_id: 'rnd-2'
	}))
	assert.equal(r7.head.state, STATES.AT_STATION_WEIGHED_EMPTY)
	assert.equal(r7.closedCycle.status, CYCLE_STATUS.CLOSED)
	assert.equal(r7.closedCycle.next_cycle_id, r7.activeCycle._id)
	assert.equal(r7.activeCycle.origin, 'normal_loop')
	assert.equal(r7.activeCycle.previous_cycle_id, r7.closedCycle._id)
	assert.equal(r7.activeCycle.metrics.pre_fill_gross_kg, 125.5)

	const m = r7.closedCycle.metrics
	assert.equal(m.pre_fill_gross_kg, 125.0)
	assert.equal(m.post_fill_gross_kg, 190.5)
	assert.equal(m.fill_net_total_kg, 65.5)
	assert.equal(m.out_gross_kg, 190.0)
	assert.equal(m.out_loss_kg, 0.5)
	assert.equal(m.out_loss_quality, OUT_LOSS_QUALITY.MEASURED_BLE)
	assert.equal(m.customer_usage_kg, 64.0)
	assert.equal(m.back_gross_kg, 126.0)
	assert.equal(m.next_return_reweigh_gross_kg, 125.5)
	assert.equal(m.return_loss_kg, 0.5)
	assert.equal(m.return_loss_quality, RETURN_LOSS_QUALITY.MEASURED_CUSTOMER_BLE)
	assert.equal(m.is_clean_hardware_cycle, true)
	assert.deepEqual(m.durations_ms, {
		fill_to_load_ms: 2 * HOUR,
		load_to_sale_out_ms: 2 * HOUR,
		fill_to_sale_out_ms: 4 * HOUR,
		customer_hold_ms: 48 * HOUR,
		sale_back_to_unload_ms: 2 * HOUR,
		unload_to_next_reweigh_ms: 1 * HOUR,
		full_cycle_ms: 56 * HOUR
	})
})

test('PDA label-carried sale_out separates out_loss_quality from BLE measured loss', async () => {
	const h = createFakeDb()
	const run = (event) => runTx(h.db, tx => store.applyEventInTx(tx, event, { policy: ENFORCED }))

	await run(base('b10', '10', EVENTS.RETURN_REWEIGH, 'return_reweigh', 'rr-10', T0, { gross_weight: 124.5 }))
	await run(base('b10', '10', EVENTS.FILL_REWEIGH, 'filling', 'fill-10', T0 + HOUR, { gross_weight: 188.5, label_token: 'lbl-10' }))
	await run(base('b10', '10', EVENTS.TRUCK_LOAD, 'vehicle_cargo', 'load-10', T0 + 2 * HOUR, { vehicle_id: 'v1', plate: '冀A19E6T', filling_id: 'fill-10' }))
	const out = await run(base('b10', '10', EVENTS.SALE_OUT, 'sale', 'sale-10', T0 + 3 * HOUR, {
		vehicle_id: 'v1', plate: '冀A19E6T', customer_id: 'c1', gross_weight: 188.5, channel: CHANNELS.PDA_LABEL, label_token: 'lbl-10'
	}))
	assert.equal(out.activeCycle.metrics.out_loss_kg, 0)
	assert.equal(out.activeCycle.metrics.out_loss_quality, OUT_LOSS_QUALITY.CARRIED_LABEL)
})

test('unsold full bottle unload back to station (S4 -> S3) and reload onto another truck', async () => {
	const h = createFakeDb()
	const run = (event) => runTx(h.db, tx => store.applyEventInTx(tx, event, { policy: ENFORCED }))

	await run(base('b20', '20', EVENTS.RETURN_REWEIGH, 'return_reweigh', 'rr-20', T0, { gross_weight: 125.0 }))
	await run(base('b20', '20', EVENTS.FILL_REWEIGH, 'filling', 'fill-20', T0 + HOUR, { gross_weight: 191.0 }))
	await run(base('b20', '20', EVENTS.TRUCK_LOAD, 'vehicle_cargo', 'load-20a', T0 + 2 * HOUR, { vehicle_id: 'v1', plate: '冀A19E6T', filling_id: 'fill-20' }))

	// Wrong truck cannot unload full bottle
	await assert.rejects(
		() => run(base('b20', '20', EVENTS.TRUCK_UNLOAD_FULL, 'vehicle_cargo', 'uf-wrong', T0 + 6 * HOUR, { vehicle_id: 'v2', plate: '冀A38U7G' })),
		(err) => err.code === 422
	)

	// Correct truck unloads full bottle back to station
	const uf = await run(base('b20', '20', EVENTS.TRUCK_UNLOAD_FULL, 'vehicle_cargo', 'uf-20', T0 + 6 * HOUR, {
		vehicle_id: 'v1', plate: '冀A19E6T', reason: '未售重瓶不过夜卸回重瓶区'
	}))
	assert.equal(uf.head.state, STATES.AT_STATION_FULL)
	assert.equal(uf.head.vehicle_id, '')
	assert.equal(uf.head.filling_id, 'fill-20')

	// Stale filling_id is rejected on reload
	await assert.rejects(
		() => run(base('b20', '20', EVENTS.TRUCK_LOAD, 'vehicle_cargo', 'load-stale', T0 + 20 * HOUR, { vehicle_id: 'v2', plate: '冀A38U7G', filling_id: 'fill-old' })),
		(err) => err.error_code === 'BOTTLE_CYCLE_STALE_FILLING'
	)

	// Reload onto truck B next morning and sell
	await run(base('b20', '20', EVENTS.TRUCK_LOAD, 'vehicle_cargo', 'load-20b', T0 + 20 * HOUR, { vehicle_id: 'v2', plate: '冀A38U7G', filling_id: 'fill-20' }))
	const sold = await run(base('b20', '20', EVENTS.SALE_OUT, 'sale', 'sale-20', T0 + 22 * HOUR, {
		vehicle_id: 'v2', plate: '冀A38U7G', customer_id: 'c2', gross_weight: 190.5, channel: CHANNELS.PDA_BLE
	}))
	assert.equal(sold.activeCycle.metrics.load_count, 2)
	assert.equal(sold.activeCycle.metrics.full_unload_count, 1)
	assert.equal(sold.activeCycle.metrics.out_loss_kg, 0.5)
	assert.equal(sold.activeCycle.metrics.durations_ms.load_to_sale_out_ms, 2 * HOUR)
})

test('deferred back weigh (driver weighs at station + filling operator reweighs before fill) yields station double-weigh loss', async () => {
	const h = createFakeDb()
	const run = (event) => runTx(h.db, tx => store.applyEventInTx(tx, event, { policy: ENFORCED }))

	await run(base('b30', '30', EVENTS.RETURN_REWEIGH, 'return_reweigh', 'rr-30a', T0, { gross_weight: 124.0 }))
	await run(base('b30', '30', EVENTS.FILL_REWEIGH, 'filling', 'fill-30', T0 + HOUR, { gross_weight: 190.0 }))
	await run(base('b30', '30', EVENTS.TRUCK_LOAD, 'vehicle_cargo', 'load-30', T0 + 2 * HOUR, { vehicle_id: 'v1', plate: '冀A19E6T', filling_id: 'fill-30' }))
	await run(base('b30', '30', EVENTS.SALE_OUT, 'sale', 'sale-30-out', T0 + 4 * HOUR, {
		vehicle_id: 'v1', plate: '冀A19E6T', customer_id: 'c3', gross_weight: 189.5, channel: CHANNELS.PDA_BLE
	}))
	await run(base('b30', '30', EVENTS.SALE_BACK, 'sale', 'sale-30-back', T0 + 24 * HOUR, {
		vehicle_id: 'v1', plate: '冀A19E6T', customer_id: 'c3', deferred: true, channel: CHANNELS.PDA_DEFERRED_SCAN
	}))

	// Manual unload before deferred weigh is supported, but return_reweigh before deferred weigh is rejected in enforced mode!
	await run(base('b30', '30', EVENTS.TRUCK_UNLOAD_EMPTY, 'vehicle_cargo', 'unload-30', T0 + 25 * HOUR, { vehicle_id: 'v1', plate: '冀A19E6T' }))
	await assert.rejects(
		() => run(base('b30', '30', EVENTS.RETURN_REWEIGH, 'return_reweigh', 'rr-too-early', T0 + 26 * HOUR, { gross_weight: 126.0 })),
		(err) => err.error_code === 'BOTTLE_CYCLE_DEFERRED_WEIGH_PENDING'
	)

	// Driver completes deferred station weigh (126.5 kg), then filling operator does pre-fill return_reweigh (126.0 kg)
	const dw = await run(base('b30', '30', EVENTS.DEFERRED_BACK_WEIGH, 'deferred_back_weigh', 'dbw-30', T0 + 26 * HOUR, {
		sale_id: 'sale-30-back', operation_id: 'op-dbw-30', vehicle_id: 'v1', plate: '冀A19E6T', gross_weight: 126.5, channel: CHANNELS.PDA_BLE
	}))
	assert.equal(dw.head.state, STATES.AT_STATION_UNLOADED)
	assert.equal(dw.activeCycle.metrics.customer_usage_kg, 63.0)

	const closed = await run(base('b30', '30', EVENTS.RETURN_REWEIGH, 'return_reweigh', 'rr-30b', T0 + 28 * HOUR, {
		gross_weight: 126.0, channel: CHANNELS.PDA_BLE
	}))
	assert.equal(closed.closedCycle.status, CYCLE_STATUS.CLOSED)
	assert.equal(closed.closedCycle.metrics.back_gross_kg, 126.5)
	assert.equal(closed.closedCycle.metrics.next_return_reweigh_gross_kg, 126.0)
	assert.equal(closed.closedCycle.metrics.return_loss_kg, 0.5)
	assert.equal(closed.closedCycle.metrics.return_loss_quality, RETURN_LOSS_QUALITY.MEASURED_DEFERRED_STATION)
	assert.equal(closed.closedCycle.metrics.is_clean_hardware_cycle, true)
})

test('web manual fallback never deadlocks office backfill even in enforced mode, while isolating loss quality', async () => {
	const h = createFakeDb()
	const run = (event) => runTx(h.db, tx => store.applyEventInTx(tx, event, { policy: ENFORCED }))

	await run(base('b40', '40', EVENTS.RETURN_REWEIGH, 'return_reweigh', 'rr-40', T0, { gross_weight: 125.0 }))
	await run(base('b40', '40', EVENTS.FILL_REWEIGH, 'filling', 'fill-40', T0 + HOUR, { gross_weight: 190.0 }))

	// PDA sale without truck load is blocked in enforced mode
	await assert.rejects(
		() => run(base('b40', '40', EVENTS.SALE_OUT, 'sale', 'sale-pda-bad', T0 + 2 * HOUR, {
			vehicle_id: 'v1', plate: '冀A19E6T', customer_id: 'c4', gross_weight: 189.5, channel: CHANNELS.PDA_BLE
		})),
		(err) => err.code === 422
	)

	// Office computer manual backfill succeeds smoothly and records bypass + web_manual quality
	const webOut = await run(base('b40', '40', EVENTS.SALE_OUT, 'sale', 'sale-web-40', T0 + 2 * HOUR, {
		vehicle_id: 'v1', plate: '冀A19E6T', customer_id: 'c4', gross_weight: 189.0, channel: CHANNELS.WEB_MANUAL
	}))
	assert.equal(webOut.head.state, STATES.AT_CUSTOMER)
	assert.equal(webOut.activeCycle.bypasses[0].type, 'web_manual_sale_out_skipped_load')
	assert.equal(webOut.activeCycle.metrics.out_loss_quality, OUT_LOSS_QUALITY.WEB_MANUAL)

	// Customer brings bottle directly back to station -> office web manual direct return
	const webBack = await run(base('b40', '40', EVENTS.SALE_BACK, 'sale', 'sale-web-back-40', T0 + 20 * HOUR, {
		customer_id: 'c4', gross_weight: 126.0, channel: CHANNELS.WEB_MANUAL, no_truck: true
	}))
	assert.equal(webBack.head.state, STATES.AT_STATION_UNLOADED)

	const closed = await run(base('b40', '40', EVENTS.RETURN_REWEIGH, 'return_reweigh', 'rr-40-next', T0 + 22 * HOUR, {
		gross_weight: 125.5, channel: CHANNELS.PDA_BLE
	}))
	assert.equal(closed.closedCycle.metrics.return_loss_quality, RETURN_LOSS_QUALITY.WEB_MANUAL)
	assert.equal(closed.closedCycle.metrics.is_clean_hardware_cycle, false)
})

test('pre-fill re-weigh, fill correction, and station supplement fill with standing loss', async () => {
	const h = createFakeDb()
	const run = (event) => runTx(h.db, tx => store.applyEventInTx(tx, event, { policy: ENFORCED }))

	await run(base('b50', '50', EVENTS.RETURN_REWEIGH, 'return_reweigh', 'rr-50a', T0, { gross_weight: 125.0 }))
	const re = await run(base('b50', '50', EVENTS.RETURN_REWEIGH, 'return_reweigh', 'rr-50b', T0 + 60000, { gross_weight: 125.5 }))
	assert.equal(re.activeCycle.return_reweigh.gross_weight, 125.5)
	assert.equal(re.activeCycle.return_reweigh_history.length, 1)

	await run(base('b50', '50', EVENTS.FILL_REWEIGH, 'filling', 'fill-50a', T0 + HOUR, { gross_weight: 185.5 }))
	// Correct the same filling before load
	const corr = await run(base('b50', '50', EVENTS.FILL_REWEIGH, 'filling', 'fill-50a', T0 + HOUR + 60000, {
		gross_weight: 186.0, is_correction: true, correction_id: 'c1', reason: '重新放平复称'
	}))
	assert.equal(corr.activeCycle.fillings.length, 1)
	assert.equal(corr.activeCycle.fillings[0].original_gross_weight, 185.5)
	assert.equal(corr.activeCycle.metrics.fill_net_total_kg, 60.5)

	// Station supplement fill after standing drop from 186.0 -> 185.0, topped up to 191.0 (+6.0 kg)
	const sup = await run(base('b50', '50', EVENTS.FILL_REWEIGH, 'filling', 'fill-50b', T0 + 10 * HOUR, {
		gross_weight: 191.0, pre_fill_gross: 185.0, is_supplement: true
	}))
	assert.equal(sup.activeCycle.fillings.length, 2)
	assert.equal(sup.activeCycle.metrics.fill_net_total_kg, 66.5)
	assert.equal(sup.activeCycle.metrics.station_supplement_standing_loss_kg, 1.0)
})

test('legacy customer bottle bootstrap, billing proxy return, and reserved RFID fill permit gate', async () => {
	const h = createFakeDb()
	const permitPolicy = { ...ENFORCED, require_filling_permit: true }
	const run = (event, policy = ENFORCED) => runTx(h.db, tx => store.applyEventInTx(tx, event, { policy }))

	// Bottle already at customer before cycle system launch enters via sale_back
	const r1 = await run(base('b60', '60', EVENTS.SALE_BACK, 'sale', 'sale-legacy-60', T0, {
		vehicle_id: 'v1', plate: '冀A19E6T', customer_id: 'c-old', gross_weight: 126.0, channel: CHANNELS.PDA_BLE
	}))
	assert.equal(r1.activeCycle.origin, 'legacy_customer_return')
	assert.equal(r1.head.state, STATES.ON_TRUCK_EMPTY)

	await run(base('b60', '60', EVENTS.TRUCK_UNLOAD_EMPTY, 'vehicle_cargo', 'unload-60', T0 + HOUR, { vehicle_id: 'v1', plate: '冀A19E6T' }))
	const rr = await run(base('b60', '60', EVENTS.RETURN_REWEIGH, 'return_reweigh', 'rr-60', T0 + 2 * HOUR, { gross_weight: 125.5 }))
	assert.equal(rr.closedCycle.metrics.return_loss_kg, 0.5)
	assert.equal(rr.closedCycle.metrics.is_clean_hardware_cycle, false) // legacy bootstrap is excluded from clean full-loop rate

	// With require_filling_permit=true, fill_reweigh is blocked until fill_permit passes
	await assert.rejects(
		() => run(base('b60', '60', EVENTS.FILL_REWEIGH, 'filling', 'fill-60', T0 + 3 * HOUR, { gross_weight: 190.5 }), permitPolicy),
		(err) => err.code === 422
	)
	const perm = await run(base('b60', '60', EVENTS.FILL_PERMIT, 'permit_gateway', 'perm-60', T0 + 3 * HOUR, { gateway_id: 'gw-1', rfid_tag: 'EPC-60' }), permitPolicy)
	assert.equal(perm.head.state, STATES.AT_STATION_PERMITTED)
	const filled = await run(base('b60', '60', EVENTS.FILL_REWEIGH, 'filling', 'fill-60', T0 + 4 * HOUR, { gross_weight: 190.5 }), permitPolicy)
	assert.equal(filled.head.state, STATES.AT_STATION_FULL)

	// Billing proxy return test
	await run(base('b60', '60', EVENTS.TRUCK_LOAD, 'vehicle_cargo', 'load-60', T0 + 5 * HOUR, { vehicle_id: 'v1', plate: '冀A19E6T', filling_id: 'fill-60' }))
	await run(base('b60', '60', EVENTS.SALE_OUT, 'sale', 'sale-60-out', T0 + 6 * HOUR, {
		vehicle_id: 'v1', plate: '冀A19E6T', customer_id: 'site-A', customer_name: '站点A', gross_weight: 190.0
	}))
	await assert.rejects(
		() => run(base('b60', '60', EVENTS.SALE_BACK, 'sale', 'sale-60-wrong', T0 + 20 * HOUR, {
			vehicle_id: 'v1', plate: '冀A19E6T', customer_id: 'site-X', gross_weight: 125.0
		})),
		(err) => err.error_code === 'BOTTLE_CYCLE_CUSTOMER_MISMATCH'
	)
	const proxyBack = await run(base('b60', '60', EVENTS.SALE_BACK, 'sale', 'sale-60-proxy', T0 + 20 * HOUR, {
		vehicle_id: 'v1', plate: '冀A19E6T', customer_id: 'billing-B', delivery_customer_id: 'billing-B', is_billing_proxy_return: true, gross_weight: 125.0
	}))
	assert.equal(proxyBack.head.state, STATES.ON_TRUCK_EMPTY)
})

test('admin reset, shadow mode non-blocking, idempotency, transaction rollback, optimistic lock & policy switch', async () => {
	const h = createFakeDb()

	// 1. Shadow mode records anomalies without blocking
	const s1 = await runTx(h.db, tx => store.applyEventInTx(tx, base('b70', '70', EVENTS.FILL_REWEIGH, 'filling', 'fill-70', T0, {
		gross_weight: 188.0, pre_fill_gross: 125.0
	}), { policy: SHADOW }))
	assert.equal(s1.warnings.length, 1)
	assert.equal(s1.activeCycle.origin, 'shadow_fill_without_return')
	assert.equal(s1.activeCycle.transition_anomalies[0].code, 'fill_reweigh_from_unexpected_state')

	// 2. Idempotent replay is a clean no-op
	const replay = await runTx(h.db, tx => store.applyEventInTx(tx, base('b70', '70', EVENTS.FILL_REWEIGH, 'filling', 'fill-70', T0, {
		gross_weight: 188.0, pre_fill_gross: 125.0
	}), { policy: SHADOW }))
	assert.equal(replay.idempotent, true)
	assert.equal(replay.noop, true)
	assert.equal(replay.head.revision, 1)

	// 3. Transaction rollback leaves zero partial state
	await assert.rejects(() => runTx(h.db, async tx => {
		await store.applyEventInTx(tx, base('b70', '70', EVENTS.TRUCK_LOAD, 'vehicle_cargo', 'load-rollback', T0 + HOUR, {
			vehicle_id: 'v1', plate: '冀A19E6T', filling_id: 'fill-70'
		}), { policy: ENFORCED })
		throw new Error('simulated downstream failure')
	}))
	const headAfterRollback = await store.readBottleHead(h.db, 'b70')
	assert.equal(headAfterRollback.state, STATES.AT_STATION_FULL)
	assert.equal(headAfterRollback.revision, 1)

	// 4. Admin reset closes active cycle and resets state cleanly
	const reset = await runTx(h.db, tx => store.applyEventInTx(tx, base('b70', '70', EVENTS.ADMIN_RESET, 'admin_reset', 'rst-1', T0 + 2 * HOUR, {
		target_state: STATES.AT_STATION_UNLOADED, reason: '现场盘点确认空瓶在站'
	}), { policy: ENFORCED }))
	assert.equal(reset.closedCycle.status, CYCLE_STATUS.ADMIN_CLOSED)
	assert.equal(reset.head.state, STATES.AT_STATION_UNLOADED)
	assert.equal(reset.activeCycle.metrics.out_loss_quality, OUT_LOSS_QUALITY.ADMIN_OVERRIDE)

	// 4.5 Optimistic lock conflict on stale policy revision
	await assert.rejects(
		() => runTx(h.db, tx => store.updatePolicyInTx(tx, { _id: 'sa', role: 'superadmin' }, {
			mode: 'shadow', expected_revision: 99, reason: '过期版本测试'
		}, T0)),
		(err) => err.code === 409 && err.error_code === 'BOTTLE_CYCLE_WRITE_CONFLICT'
	)

	// 5. Policy config governance (superadmin only, audited history, cutover helper)
	await assert.rejects(
		() => runTx(h.db, tx => store.updatePolicyInTx(tx, { _id: 'u1', role: 'admin' }, { mode: 'enforced', reason: 'test' })),
		(err) => err.code === 403
	)
	await assert.rejects(
		() => runTx(h.db, tx => store.updatePolicyInTx(tx, { _id: 'sa', role: 'superadmin' }, { mode: 'enforced', bypass_legacy_anomaly_after_cutoff: true, reason: 'missing cutoff' })),
		(err) => err.code === 400
	)
	const p1 = await runTx(h.db, tx => store.updatePolicyInTx(tx, { _id: 'sa', role: 'superadmin', username: '老板' }, {
		mode: 'enforced', cutoff_day: '2026-12-25', bypass_legacy_anomaly_after_cutoff: true, use_cycle_head_for_reweigh_guard: true, reason: '伴跑两周核对无误，正式切换闭环门禁'
	}, T0))
	assert.equal(p1.revision, 1)
	assert.equal(core.shouldBypassLegacyAnomaly(p1, '2026-12-24'), false)
	assert.equal(core.shouldBypassLegacyAnomaly(p1, '2026-12-25'), true)
	assert.equal(core.shouldUseCycleHeadGuard(p1), true)

	// One-click rollback back to shadow
	const p2 = await runTx(h.db, tx => store.updatePolicyInTx(tx, { _id: 'sa', role: 'superadmin', username: '老板' }, {
		mode: 'shadow', expected_revision: 1, reason: '回退伴跑排查'
	}, T0 + 1000))
	assert.equal(p2.revision, 2)
	assert.equal(p2.mode, 'shadow')
	assert.equal(core.shouldBypassLegacyAnomaly(p2, '2026-12-26'), false)
	assert.equal(h.table(store.COLLECTIONS.CONFIG).filter(r => r.kind === 'history').length, 2)
})

test('new database schemas and indexes parse cleanly and match store collection names', () => {
	const dbDir = path.resolve(__dirname, '../uniCloud-alipay/database')
	for (const name of Object.values(store.COLLECTIONS)) {
		const schemaPath = path.join(dbDir, `${name}.schema.json`)
		const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'))
		assert.equal(schema.bsonType, 'object')
		assert.deepEqual(schema.permission, { read: false, create: false, update: false, delete: false })
	}
	for (const indexed of [store.COLLECTIONS.HEADS, store.COLLECTIONS.CYCLES]) {
		const indexPath = path.join(dbDir, `${indexed}.index.json`)
		const indexes = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
		assert.ok(Array.isArray(indexes) && indexes.length >= 4)
	}
})
