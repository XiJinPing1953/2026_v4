'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { makeApp } = require('./lib/fillingHarness.cjs')
const { createFakeDb } = require('./fakeCloudDb.cjs')
const { loadHandler } = require('./lib/accountingTestHarness.cjs')
const core = require('../uniCloud-alipay/cloudfunctions/common/bottleCycleCore')
const store = require('../uniCloud-alipay/cloudfunctions/common/bottleCycleStore')

const { STATES } = core

test('crm-filling return_reweigh -> fill_reweigh (with weight_start & start-loss) -> correct_reweigh updates cycle atomically', async () => {
	const app = makeApp()
	Object.assign(app.db.data('crm_bottles').get('b1'), { tare_weight: 100 })
	// Customer returned at 126.0 kg; station return_reweigh measures 125.0 kg -> 1.0 kg start loss!
	app.db.data('crm_sale_records').set('sale_ret_1', {
		_id: 'sale_ret_1', date: '2026-09-05', biz_mode: 'bottle',
		back_items: [{ bottle_no: 'B1', gross: 126.0, tare: 100, net: 26.0 }],
		out_items: [], updated_at: 1, created_at: 1
	})
	app.db.data('crm_bottle_movements').set('mov_ret_1', {
		_id: 'mov_ret_1', bottle_no: 'B1', type: 'back', date: '2026-09-05', event_day: '2026-09-05',
		event_at: Date.parse('2026-09-05T10:00:00+08:00'), type_order: 10,
		source_type: 'sale', source_id: 'sale_ret_1', net_weight: 26.0, created_at: 1
	})

	// 1. Start round + save return reweigh (125.0 kg)
	const round = await app.invoke('startReturnReweighRoundV1', { round_id: 'round_m1_0001', expected_round_id: '' })
	assert.equal(round.code, 0, round.msg)
	const rrPreview = await app.invoke('previewReturnReweighV1', { round_id: 'round_m1_0001', bottle_no: 'B1', gross_weight: 125.0 })
	assert.equal(rrPreview.code, 0, rrPreview.msg)
	const rrSaved = await app.invoke('saveReturnReweighV1', {
		operation_id: 'rr_op_m1_0001', round_id: 'round_m1_0001', bottle_no: 'B1', gross_weight: 125.0,
		context_hash: rrPreview.data.context_hash, capture_method: 'ble',
		capture: { stable: true, sampled_at: app.now(), stable_seq: 1, measurement_id: 'm_rr_1', device_id: 'FLOOR-01', raw: '125.0' }
	})
	assert.equal(rrSaved.code, 0, rrSaved.msg)

	const head1 = app.db.data(store.COLLECTIONS.HEADS).get(core.bottleHeadId('b1'))
	assert.equal(head1.state, STATES.AT_STATION_WEIGHED_EMPTY)
	const cyc1 = app.db.data(store.COLLECTIONS.CYCLES).get(head1.active_cycle_id)
	assert.equal(cyc1.return_reweigh.gross_weight, 125.0)

	// 2. Fill reweigh (190.5 kg -> fill_weight 65.5 kg, weight_start = 125.0 kg!)
	app.advance(3600000)
	const frPreview = await app.invoke('previewReweighV1', { bottle_no: 'B1', date: '2026-09-06-09', gross_weight: 190.5 })
	assert.equal(frPreview.code, 0, frPreview.msg)
	const frSaved = await app.invoke('createReweighV1', {
		operation_id: 'fr_op_m1_0001', bottle_no: 'B1', date: '2026-09-06-09', gross_weight: 190.5,
		context_hash: frPreview.data.context_hash, capture_method: 'ble',
		capture: { stable: true, sampled_at: app.now(), stable_seq: 2, measurement_id: 'm_fr_1', device_id: 'FLOOR-01', raw: '190.5' }
	})
	assert.equal(frSaved.code, 0, frSaved.msg)
	assert.equal(frSaved.data.complete, true, frSaved.data.last_error)

	const filling = [...app.db.data('crm_fillings').values()][0]
	assert.equal(filling.weight_start, 125.0)
	assert.equal(filling.weight_end, 190.5)
	assert.equal(filling.fill_weight, 65.5)

	// Start-loss adjustment is now computed automatically from back_gross (126.0) - weight_start (125.0) = 1.0 kg!
	const startLossRows = [...app.db.data('crm_bottle_movements').values()].filter(r => r.type === 'adjust' && r.adjust_reason === 'filling_start_weight_loss')
	assert.equal(startLossRows.length, 1)
	assert.equal(startLossRows[0].loss_weight, 1.0)

	const head2 = app.db.data(store.COLLECTIONS.HEADS).get(core.bottleHeadId('b1'))
	assert.equal(head2.state, STATES.AT_STATION_FULL)
	assert.equal(head2.filling_id, filling._id)
	const cyc2 = app.db.data(store.COLLECTIONS.CYCLES).get(head2.active_cycle_id)
	assert.equal(cyc2.fillings.length, 1)
	assert.equal(cyc2.metrics.fill_net_total_kg, 65.5)

	// 3. Reweigh correction (190.5 -> 191.0) updates cycle filling in place
	app.advance(600000)
	const corrPreview = await app.invoke('previewReweighV1', { bottle_no: 'B1', filling_id: filling._id, gross_weight: 191.0 })
	assert.equal(corrPreview.code, 0, corrPreview.msg)
	const corrSaved = await app.invoke('correctReweighV1', {
		operation_id: 'fr_corr_m1_0001', bottle_no: 'B1', filling_id: filling._id,
		expected_source_version: filling.source_version, gross_weight: 191.0, reason: '重新放稳复称',
		context_hash: corrPreview.data.context_hash, capture_method: 'ble',
		capture: { stable: true, sampled_at: app.now(), stable_seq: 3, measurement_id: 'm_fr_2', device_id: 'FLOOR-01', raw: '191.0' }
	})
	assert.equal(corrSaved.code, 0, corrSaved.msg)
	const cyc3 = app.db.data(store.COLLECTIONS.CYCLES).get(head2.active_cycle_id)
	assert.equal(cyc3.fillings.length, 1)
	assert.equal(cyc3.fillings[0].original_gross_weight, 190.5)
	assert.equal(cyc3.fillings[0].gross_weight, 191.0)
	assert.equal(cyc3.metrics.fill_net_total_kg, 66.0)
})

test('crm-vehicle supports pilot full-bottle unload back to station, lock release, reload onto truck B, and enforced cycle gates', async () => {
	const h = createFakeDb()
	for (const id of ['A', 'B']) {
		h.table('crm_users').push({ _id: id, token: id, role: 'pda_operator', username: '司机' + id,
			mobile_sale_defaults: { vehicle_id: id, vehicle_no: '车' + id } })
		h.table('crm_vehicles').push({ _id: id, plate_no: '车' + id, is_active: true })
	}
	h.table('crm_users').push({ _id: 'office', token: 'office', role: 'superadmin' })
	h.table('crm_bottles').push({ _id: 'b10', bottle_no: '10', tare_weight: 124, is_active: true, status: 'in_station' })
	h.table('crm_bottles').push({ _id: 'b11', bottle_no: '11', tare_weight: 124, is_active: true, status: 'in_station' })

	// Seed bottle 10 with completed filling + cycle in AT_STATION_FULL
	const now = Date.now()
	h.table('crm_fillings').push({ _id: 'fill-10', bottle_no: '10', record_type: 'normal_fill', status: 'completed', fill_weight: 65, weight_start: 125, weight_end: 190, created_at: now - 5000 })
	h.table('crm_bottle_movements').push({ _id: 'mov-10', bottle_no: '10', type: 'fill', source_type: 'filling', source_id: 'fill-10', event_at: now - 5000, type_order: 20, created_at: now - 5000 })
	const txInit = await h.db.startTransaction()
	await store.applyEventInTx(txInit, {
		bottle_id: 'b10', bottle_no: '10', tare_weight: 124, type: core.EVENTS.RETURN_REWEIGH,
		source_type: 'return_reweigh', source_id: 'rr-10', gross_weight: 125, at: now - 10000
	}, { command: h.db.command })
	await store.applyEventInTx(txInit, {
		bottle_id: 'b10', bottle_no: '10', tare_weight: 124, type: core.EVENTS.FILL_REWEIGH,
		source_type: 'filling', source_id: 'fill-10', gross_weight: 190, pre_fill_gross: 125, fill_weight: 65, at: now - 5000
	}, { command: h.db.command })
	// Seed bottle 11 as only weighed empty (NOT filled yet)
	await store.applyEventInTx(txInit, {
		bottle_id: 'b11', bottle_no: '11', tare_weight: 124, type: core.EVENTS.RETURN_REWEIGH,
		source_type: 'return_reweigh', source_id: 'rr-11', gross_weight: 125, at: now - 10000
	}, { command: h.db.command })
	// Activate enforced cycle mode
	await store.updatePolicyInTx(txInit, { _id: 'office', role: 'superadmin' }, { mode: 'enforced', cutoff_day: '2026-01-01', reason: 'M1强制门禁测试' }, now, h.db.command)
	await txInit.commit()

	// Select vehicle A as pilot
	h.table('crm_vehicle_cargo_pilot').push({ _id: 'active', vehicleId: 'A', plate: '车A', revision: 1, changedAt: now - 20000 })

	const main = loadHandler('crm-vehicle', h.db)
	const run = (token, action, data) => main({ token, action, data }, {})

	// 1. Pilot vehicle A loads full bottle 10
	const loadA = await run('A', 'cargoSubmit', {
		vehicleId: 'A', direction: 'load', revision: 0, pilotRevision: 1,
		operationId: 'cargo-m1-load-a', bottles: [{ id: 'b10', no: '10' }]
	})
	assert.equal(loadA.code, 0, loadA.msg)
	assert.equal(loadA.data.bottles[0].kind, 'full')
	assert.equal(loadA.data.bottles[0].fillingId, 'fill-10')
	assert.ok(h.table('crm_vehicle_cargo_pilot').some(r => r._id === 'fill-fill-10'))
	assert.equal((await store.readBottleHead(h.db, 'b10')).state, STATES.ON_TRUCK_FULL)

	// 2. Unsold full bottle 10 is unloaded back to station from pilot vehicle A!
	const unloadFullA = await run('A', 'cargoSubmit', {
		vehicleId: 'A', direction: 'unload', revision: 1, pilotRevision: 1,
		operationId: 'cargo-m1-unload-full-a', bottles: [{ id: 'b10', no: '10' }]
	})
	assert.equal(unloadFullA.code, 0, unloadFullA.msg)
	assert.equal(unloadFullA.data.bottles[0].kind, 'full')
	assert.equal(unloadFullA.data.bottles[0].fillingId, 'fill-10')
	// Consumed fill lock was released and NO empty-return unload marker was written!
	assert.equal(h.table('crm_vehicle_cargo_pilot').some(r => r._id === 'fill-fill-10'), false)
	assert.equal(h.table('crm_vehicle_cargo_pilot').some(r => r._id === 'unload-b10'), false)
	const headAfterUnload = await store.readBottleHead(h.db, 'b10')
	assert.equal(headAfterUnload.state, STATES.AT_STATION_FULL)
	assert.equal(headAfterUnload.filling_id, 'fill-10')

	// 3. Reload same bottle 10 onto vehicle B (non-pilot fleet truck) next morning without re-filling!
	const loadB = await run('B', 'cargoSubmit', {
		vehicleId: 'B', direction: 'load', revision: 0,
		operationId: 'cargo-m1-load-b', bottles: [{ id: 'b10', no: '10' }]
	})
	assert.equal(loadB.code, 0, loadB.msg)
	const headOnB = await store.readBottleHead(h.db, 'b10')
	assert.equal(headOnB.state, STATES.ON_TRUCK_FULL)
	assert.equal(headOnB.vehicle_id, 'B')
	const cyc10 = await store.readActiveCycle(h.db, headOnB)
	assert.equal(cyc10.metrics.load_count, 2)
	assert.equal(cyc10.metrics.full_unload_count, 1)

	// 4. Enforced mode blocks loading unfilled bottle 11 onto truck B with 422 permanent rejection
	const badLoad = await run('B', 'cargoSubmit', {
		vehicleId: 'B', direction: 'load', revision: 1,
		operationId: 'cargo-m1-bad-load-11', bottles: [{ id: 'b11', no: '11' }]
	})
	assert.equal(badLoad.code, 422)
	assert.equal(badLoad.rejected, true)
	assert.equal((await store.readBottleHead(h.db, 'b11')).state, STATES.AT_STATION_WEIGHED_EMPTY)
})

test('crm-vehicle rollback leaves zero partial bottleCycle changes when batch write fails', async () => {
	const h = createFakeDb()
	h.table('crm_users').push({ _id: 'A', token: 'A', role: 'pda_operator', username: '司机A',
		mobile_sale_defaults: { vehicle_id: 'A', vehicle_no: '车A' } })
	h.table('crm_vehicles').push({ _id: 'A', plate_no: '车A', is_active: true })
	h.table('crm_bottles').push({ _id: 'b22', bottle_no: '22', tare_weight: 124, is_active: true })

	const main = loadHandler('crm-vehicle', h.db)
	// Inject failure right when writing crm_vehicle_cargo_batches (after bottleCycleStore already ran in tx)
	h.failures.push({ op: 'add', table: 'crm_vehicle_cargo_batches', message: 'simulated disk error' })
	const res = await main({ token: 'A', action: 'cargoSubmit', data: {
		vehicleId: 'A', direction: 'load', revision: 0, operationId: 'cargo-m1-rollback-22', bottles: [{ id: 'b22', no: '22' }]
	} }, {})
	assert.equal(res.code, 503)
	assert.equal(h.table(store.COLLECTIONS.HEADS).length, 0)
	assert.equal(h.table(store.COLLECTIONS.CYCLES).length, 0)
})
