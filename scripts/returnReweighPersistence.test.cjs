'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { makeApp } = require('./lib/fillingHarness.cjs')
const { bottleKey } = require('../uniCloud-alipay/cloudfunctions/crm-filling/returnReweighRules')
const rows = (app, name) => [...app.db.data(name).values()]
const plain = value => JSON.parse(JSON.stringify(value))
const roundId = 'return_round_001'
function fixture() {
	const app = makeApp()
	for (const id of ['b1', 'b2']) Object.assign(app.db.data('crm_bottles').get(id), { tare_weight: 100 })
	return app
}
async function start(app, id = roundId, expected = '', token = 'good') {
	const result = await app.invoke('startReturnReweighRoundV1', { round_id: id, expected_round_id: expected }, token)
	assert.equal(result.code, 0, result.msg)
	return result.data.round
}
async function request(app, operation_id, options = {}, token = 'good') {
	const query = { round_id: roundId, bottle_no: 'B1', gross_weight: 120, ...options }
	const preview = await app.invoke('previewReturnReweighV1', query, token)
	assert.equal(preview.code, 0, preview.msg)
	return { ...query, operation_id, context_hash: preview.data.context_hash, capture_method: 'ble',
		capture: { stable: true, sampled_at: app.now(), stable_seq: 1, measurement_id: operation_id + '_reading', device_id: 'NVK1', raw: 'ST,GS,+120.0kg' } }
}
async function save(app, id = 'return_operation_001', options = {}, token = 'good') {
	const payload = await request(app, id, options, token)
	const result = await app.invoke('saveReturnReweighV1', payload, token)
	assert.equal(result.code, 0, result.msg)
	assert.equal(result.data.complete, true)
	return { payload, result }
}
async function fill(app, id = 'return_fill_operation_001') {
	const query = { bottle_no: 'B1', gross_weight: 170 }
	const preview = await app.invoke('previewReweighV1', query)
	assert.equal(preview.code, 0, preview.msg)
	const result = await app.invoke('createReweighV1', { ...query, date: preview.data.date, operation_id: id,
		context_hash: preview.data.context_hash, capture_method: 'ble', capture: { stable: true, sampled_at: app.now(),
			stable_seq: 1, measurement_id: id + '_reading', device_id: 'NVK1' } })
	assert.equal(result.code, 0, result.msg)
	assert.equal(result.data.complete, true, result.data.last_error)
	return rows(app, 'crm_fillings').find(row => row.operation_id === id)
}

test('return scan previews the limit for the identified bottle before weighing', async () => {
	const app = fixture()
	await start(app)
	const bottle = app.db.data('crm_bottles').get('b1')
	for (const [bottleNo, expected] of [['339', 157], ['340', 56], ['371', 56], ['389', 56],
		['390', 70], ['448', 66], ['449', null], ['Z371', null], ['037', null]]) {
		bottle.bottle_no = bottleNo
		const preview = await app.invoke('previewReturnReweighV1', { round_id: roundId, bottle_no: bottleNo })
		assert.equal(preview.code, 0, preview.msg)
		assert.equal(preview.data.bottle.max_fill_weight_kg, expected, bottleNo)
		assert.equal(preview.data.gross_weight, null)
		assert.equal(preview.data.net_weight, null)
	}
})

test('planned check uses the return sample across midnight and survives save recovery without recording an inspection', async () => {
	const app = fixture()
	const sampledAt = Date.parse('2026-11-27T23:55:00+08:00')
	const plannedAt = Date.parse('2026-11-28T00:10:00+08:00')
	app.advance(sampledAt - app.now())
	await start(app)
	const payload = await request(app, 'return_planned_check_001')
	app.advance(90_000)
	for (let i = 0; i < 2; i++) {
		const saved = await app.invoke('saveReturnReweighV1', payload)
		assert.equal(saved.code, 0, saved.msg)
		assert.equal(saved.data.planned_post_fill_check_at, plannedAt)
		assert.match(saved.msg, /预计充后检查时间 2026-11-28 00:10:00/)
		app.advance(30_000)
	}
	const [record] = rows(app, 'crm_return_reweighs')
	assert.equal(record.capture.sampled_at, sampledAt)
	assert.equal(record.planned_post_fill_check_at, plannedAt)
	assert.equal(record.chtime, undefined)
	assert.equal(rows(app, 'crm_hebei_fill_jobs').length, 0)
	const query = { operation_id: payload.operation_id }
	assert.equal((await app.invoke('getReturnReweighV1', query)).data.planned_post_fill_check_at, plannedAt)
	const list = await app.invoke('listReturnReweighRoundRecordsV1', { round_id: roundId })
	assert.equal(list.data.rows[0].planned_post_fill_check_time, '2026-11-28 00:10:00')
	delete record.planned_post_fill_check_at
	assert.equal((await app.invoke('getReturnReweighV1', query)).data.planned_post_fill_check_at, null)
})

test('round creation retries and restores current round while new round resets only its statistics', async () => {
	const app = fixture()
	assert.equal((await app.invoke('getReturnReweighRoundV1')).data.round, null)
	const first = await start(app)
	assert.equal(first.bottle_count, 0)
	await save(app)
	assert.equal((await start(app)).bottle_count, 1)
	const restored = await app.invoke('getReturnReweighRoundV1')
	assert.equal(restored.data.round._id, roundId)
	assert.equal(restored.data.round.bottle_count, 1)
	assert.equal((await app.invoke('startReturnReweighRoundV1', { round_id: 'return_round_002', expected_round_id: '' })).code, 409)
	const next = await start(app, 'return_round_002', roundId)
	assert.equal(next.bottle_count, 0)
	assert.equal(rows(app, 'crm_return_reweighs').length, 1)
	assert.equal((await app.invoke('getReturnReweighRoundV1')).data.round._id, next._id)
	// Replaying an old creation receipt must not reactivate that old round.
	await start(app)
	assert.equal((await app.invoke('getReturnReweighRoundV1')).data.round._id, next._id)
})

test('return saves without any sale-return prerequisite; repeat weighs count distinct bottles once', async () => {
	const app = fixture(); await start(app)
	assert.equal(rows(app, 'crm_sale_records').length, 0)
	const first = await save(app)
	assert.equal(first.result.data.round.bottle_count, 1)
	assert.equal(first.result.data.net_weight, 20)
	const second = await save(app, 'return_operation_002', { gross_weight: 121 })
	assert.equal(second.result.data.round.bottle_count, 1)
	await save(app, 'return_operation_003', { bottle_no: 'B2', gross_weight: 110 })
	assert.equal((await app.invoke('getReturnReweighRoundV1')).data.round.bottle_count, 2)
	assert.equal(rows(app, 'crm_return_reweighs').length, 3)
	const head = app.db.data('crm_return_reweigh_state').get(bottleKey('B1'))
	assert.equal(head.record_id, second.result.data._id)
	assert.equal(app.db.data('crm_return_reweighs').get(head.record_id).previous_record_id, first.result.data._id)
	for (const name of ['crm_fillings', 'crm_bottle_movements', 'crm_gas_inventory_movements', 'crm_sale_records']) assert.equal(rows(app, name).length, 0, name)
})

test('same immutable operation recovers saved result and rejects changed payload without double counting', async () => {
	const app = fixture(); await start(app)
	const { payload, result } = await save(app)
	assert.equal((await app.invoke('saveReturnReweighV1', payload)).data._id, result.data._id)
	assert.equal((await app.invoke('getReturnReweighV1', { operation_id: payload.operation_id })).data._id, result.data._id)
	assert.equal((await app.invoke('saveReturnReweighV1', { ...payload, gross_weight: 130 })).code, 409)
	assert.equal((await app.invoke('getReturnReweighV1', { operation_id: 'unknown_operation_001' })).code, 404)
	assert.equal(rows(app, 'crm_return_reweighs').length, 1)
	assert.equal((await app.invoke('getReturnReweighRoundV1')).data.round.bottle_count, 1)
})

test('zero and negative signed return net are preserved, and filling uses actual return gross', async () => {
	for (const gross of [100, 99.5]) {
		const app = fixture(); await start(app)
		const saved = await save(app, 'return_signed_operation', { gross_weight: gross })
		assert.equal(saved.result.data.net_weight, gross - 100)
		const filling = await fill(app)
		assert.equal(filling.fill_weight, 170 - gross)
		assert.equal(filling.reweigh.net_weight, 70)
		assert.equal(filling.reweigh.basis.return_reweigh_id, saved.result.data._id)
	}
})

test('floor return gross survives retry and record lookup and becomes the actual filling basis', async () => {
	const app = fixture(); await start(app)
	const payload = await request(app, 'floor_return_operation_001')
	Object.assign(payload.capture, { device_id: 'DSX-floor-01', scale_type: 'floor', bottle_no: 'B1', gross_kg: 120, raw: 'DSX TTL 0x22' })
	const saved = await app.invoke('saveReturnReweighV1', payload)
	assert.equal(saved.code, 0, saved.msg)
	assert.equal(saved.data.complete, true)
	assert.equal(saved.data.gross_weight, 120)
	assert.equal(saved.data.net_weight, 20)
	assert.equal((await app.invoke('saveReturnReweighV1', payload)).data._id, saved.data._id)
	const restored = await app.invoke('getReturnReweighV1', { operation_id: payload.operation_id })
	assert.equal(restored.data._id, saved.data._id)
	assert.equal(restored.data.gross_weight, 120)
	assert.equal(rows(app, 'crm_return_reweighs').length, 1)
	const filling = await fill(app)
	assert.equal(filling.fill_weight, 50)
	assert.equal(filling.reweigh.net_weight, 70)
	assert.equal(filling.reweigh.basis.return_reweigh_id, saved.data._id)
})

test('consumed baseline cannot be replaced, even with a new count round or a preview from before filling', async () => {
	const app = fixture(); await start(app); await save(app)
	const stale = await request(app, 'return_stale_after_fill')
	const filling = await fill(app)
	assert.equal(app.db.data('crm_return_reweigh_state').get(bottleKey('B1')).consumed_filling_id, filling._id)
	const blocked = await app.invoke('saveReturnReweighV1', stale)
	assert.equal(blocked.code, 409)
	assert.match(blocked.msg, /已用于灌装/)
	await start(app, 'return_round_002', roundId)
	assert.equal((await app.invoke('previewReturnReweighV1', { round_id: 'return_round_002', bottle_no: 'B1', gross_weight: 120 })).code, 409)
	assert.equal(rows(app, 'crm_return_reweighs').length, 1)
})

test('new departure allows return but preserves same-day filling limit; next-day fill uses new baseline', async () => {
	const app = fixture(); await start(app); await save(app); await fill(app)
	app.db.data('crm_sale_records').set('out_after_fill', { _id: 'out_after_fill', date: '2026-09-06', out_items: [{ bottle_no: 'B1', gross: 170, tare: 100, net: 70 }] })
	const next = await save(app, 'return_next_cycle_operation', { gross_weight: 110 })
	const query = { bottle_no: 'B1', gross_weight: 170 }
	const preview = await app.invoke('previewReweighV1', query)
	assert.equal(preview.code, 0)
	const sameDay = await app.invoke('createReweighV1', { ...query, date: preview.data.date, operation_id: 'return_same_day_fill',
		context_hash: preview.data.context_hash, capture_method: 'ble', capture: { stable: true, sampled_at: app.now(), stable_seq: 1, measurement_id: 'same_day_reading' } })
	assert.notEqual(sameDay.data?.complete, true)
	assert.match(JSON.stringify(sameDay), /同日期同瓶号/)
	assert.equal(rows(app, 'crm_fillings').length, 1)
	app.advance(86400000)
	const filling = await fill(app, 'return_fill_operation_002')
	assert.equal(filling.fill_weight, 60)
	assert.equal(filling.reweigh.basis.return_reweigh_id, next.result.data._id)
	assert.equal(rows(app, 'crm_fillings').length, 2)
	assert.equal(next.result.data.round.bottle_count, 1)
})

test('editing an old departure is insufficient evidence to reopen a consumed cycle', async () => {
	const app = fixture()
	app.db.data('crm_sale_records').set('old_out', { _id: 'old_out', date: '2026-09-05', out_items: [{ bottle_no: 'B1', gross: 160 }] })
	await start(app); await save(app); await fill(app)
	app.db.data('crm_sale_records').get('old_out').out_items[0].gross = 180
	const result = await app.invoke('previewReturnReweighV1', { round_id: roundId, bottle_no: 'B1', gross_weight: 120 })
	assert.equal(result.code, 409)
	assert.match(result.msg, /已用于灌装/)
})

test('shifting or reordering historical departure rows cannot reopen a consumed cycle, including legacy snapshots', async () => {
	for (const legacy of [false, true]) {
		const app = fixture()
		const sale = { _id: 'old_same_day', date: '2026-09-06', out_items: [{ bottle_no: 'B2', gross: 140 }, { bottle_no: 'B1', gross: 170 }] }
		app.db.data('crm_sale_records').set(sale._id, sale)
		await start(app); const saved = await save(app)
		if (legacy) app.db.data('crm_return_reweighs').get(saved.result.data._id).outgoing_facts[0].key = 'old_same_day:out_items:1'
		await fill(app)
		sale.out_items.shift()
		const blocked = await app.invoke('previewReturnReweighV1', { round_id: roundId, bottle_no: 'B1', gross_weight: 110 })
		assert.equal(blocked.code, 409)
		assert.match(blocked.msg, /已用于灌装/)
		// The retained bottle is still the same physical departure, so unrelated
		// row movement also must not invalidate its legitimate correction preview.
		assert.equal((await app.invoke('previewReweighV1', { bottle_no: 'B1', gross_weight: 175 })).code, 0)
		assert.equal(rows(app, 'crm_return_reweighs').length, 1)
		assert.equal(rows(app, 'crm_fillings').length, 1)
	}
})

test('stale bottle, return head and round previews reject without changing measurement or count', async () => {
	for (const variant of ['tare', 'head', 'round']) {
		const app = fixture(); await start(app)
		const payload = await request(app, 'return_stale_operation')
		if (variant === 'tare') app.db.data('crm_bottles').get('b1').tare_weight = 101
		if (variant === 'head') await save(app, 'return_other_operation')
		if (variant === 'round') await start(app, 'return_round_002', roundId)
		const before = plain(rows(app, 'crm_return_reweighs'))
		assert.equal((await app.invoke('saveReturnReweighV1', payload)).code, 409)
		assert.deepEqual(rows(app, 'crm_return_reweighs'), before)
	}
})

test('transaction failure after record and head writes rolls back statistics and safely retries original payload', async () => {
	const app = fixture(); await start(app)
	const payload = await request(app, 'return_rollback_operation')
	let fail = true
	app.db.setFault(async (name, action) => { if (name === 'crm_return_reweigh_rounds' && action === 'update' && fail) { fail = false; throw Error('round update failed') } })
	assert.equal((await app.invoke('saveReturnReweighV1', payload)).code, 503)
	assert.equal(rows(app, 'crm_return_reweighs').length, 0)
	assert.equal(app.db.data('crm_return_reweigh_state').get(bottleKey('B1')), undefined)
	assert.equal((await app.invoke('getReturnReweighRoundV1')).data.round.bottle_count, 0)
	const retried = await app.invoke('saveReturnReweighV1', payload)
	assert.equal(retried.code, 0, retried.msg)
	assert.equal(retried.data.round.bottle_count, 1)
})

test('lost commit acknowledgement recovers the existing return without duplicate record or count', async () => {
	const app = fixture(); await start(app)
	const payload = await request(app, 'return_lost_ack_operation')
	const startTransaction = app.db.startTransaction.bind(app.db)
	let lost = true
	app.db.startTransaction = async () => {
		const tx = await startTransaction(), commit = tx.commit.bind(tx)
		tx.commit = async () => { await commit(); if (lost) { lost = false; throw Error('commit acknowledgement lost') } }
		return tx
	}
	assert.equal((await app.invoke('saveReturnReweighV1', payload)).code, 503)
	assert.equal((await app.invoke('getReturnReweighV1', { operation_id: payload.operation_id })).data.complete, true)
	assert.equal((await app.invoke('saveReturnReweighV1', payload)).data.round.bottle_count, 1)
	assert.equal(rows(app, 'crm_return_reweighs').length, 1)
})

test('return page ACL and round/operation ownership prevent cross-account writes and reads', async () => {
	const app = fixture(); await start(app)
	const { payload } = await save(app)
	const other = { _id: 'other', username: 'other', token: 'other', role: 'user', page_permissions: {
		'/pages/pda/return-reweigh': { view: true, create: true }
	} }
	app.db.data('crm_users').set(other._id, other)
	assert.equal((await app.invoke('startReturnReweighRoundV1', { round_id: roundId }, 'other')).code, 403)
	assert.equal((await app.invoke('getReturnReweighV1', { operation_id: payload.operation_id }, 'other')).code, 403)
	assert.equal((await app.invoke('saveReturnReweighV1', payload, 'other')).code, 403)
	assert.equal((await app.invoke('previewReturnReweighV1', { round_id: roundId, bottle_no: 'B1' }, 'other')).code, 409)
	await start(app, 'return_other_round', '', 'other')
	const otherPayload = await request(app, 'return_other_op_001', { round_id: 'return_other_round' }, 'other')
	other.page_permissions['/pages/pda/return-reweigh'].create = false
	assert.equal((await app.invoke('saveReturnReweighV1', otherPayload, 'other')).code, 403)
	other.page_permissions['/pages/pda/return-reweigh'].view = false
	assert.equal((await app.invoke('getReturnReweighRoundV1', {}, 'other')).code, 403)
})

test('invalid scale weights and unstable evidence never create measurements', async () => {
	const app = fixture(); await start(app)
	for (const gross of [0, -1, 100.1, '', 'NaN', true]) {
		const result = await app.invoke('previewReturnReweighV1', { round_id: roundId, bottle_no: 'B1', gross_weight: gross })
		if (gross === '') assert.equal(result.data.gross_weight, null)
		else assert.notEqual(result.code, 0)
	}
	const payload = await request(app, 'return_bad_evidence')
	for (const patch of [{ capture_method: 'manual' }, { capture: null }, { capture: { ...payload.capture, stable: false } }, { capture: { ...payload.capture, sampled_at: app.now() + 120000 } }]) {
		assert.equal((await app.invoke('saveReturnReweighV1', { ...payload, ...patch })).code, 400)
	}
	assert.equal(rows(app, 'crm_return_reweighs').length, 0)
})

test('return gross below half of tare is rejected in preview and save without source or count writes', async () => {
	for (const floor of [false, true]) {
		const app = fixture(); await start(app)
		app.db.data('crm_bottles').get('b1').tare_weight = 117
		const payload = await request(app, `return_minimum_${floor ? 'floor' : 'hanging'}`)
		const collections = ['crm_bottles', 'crm_return_reweighs', 'crm_return_reweigh_state', 'crm_return_reweigh_rounds', 'crm_fillings', 'crm_bottle_movements', 'crm_gas_inventory_movements']
		const before = collections.map(name => plain(rows(app, name)))
		const writes = []
		app.db.setFault(async (name, action) => writes.push({ name, action }))
		for (const gross of [0.5, 58]) {
			const rejected = await app.invoke('previewReturnReweighV1', { round_id: roundId, bottle_no: 'B1', gross_weight: gross })
			assert.equal(rejected.code, 400); assert.match(rejected.msg, /皮重.*50%/)
			const capture = { ...payload.capture, ...(floor ? { scale_type: 'floor', device_id: 'DSX-floor-01', bottle_no: 'B1', gross_kg: gross } : {}) }
			const saved = await app.invoke('saveReturnReweighV1', { ...payload, gross_weight: gross, capture })
			assert.equal(saved.code, 400); assert.match(saved.msg, /皮重.*50%/)
		}
		assert.deepEqual(writes, [])
		assert.deepEqual(collections.map(name => plain(rows(app, name))), before)
	}
})

test('return half-tare boundary is inclusive, uses unrounded tare, and preserves near-tare measurements', async () => {
	for (const [tare, gross] of [[117, 58.5], [132, 66], [117.1, 59], [124, 123.5]]) {
		const app = fixture(); await start(app)
		app.db.data('crm_bottles').get('b1').tare_weight = tare
		if (tare === 117.1) {
			const below = await app.invoke('previewReturnReweighV1', { round_id: roundId, bottle_no: 'B1', gross_weight: 58.5 })
			assert.equal(below.code, 400)
		}
		const { result, payload } = await save(app, 'return_minimum_boundary', { gross_weight: gross })
		assert.equal(result.data.gross_weight, gross)
		assert.equal((await app.invoke('saveReturnReweighV1', payload)).data._id, result.data._id)
		assert.equal(rows(app, 'crm_return_reweighs').length, 1)
	}
})

test('previously saved low return measurements remain readable and idempotently recoverable', async () => {
	const app = fixture(); await start(app)
	const { payload, result } = await save(app, 'return_legacy_low_record')
	const { fingerprint } = require('../uniCloud-alipay/cloudfunctions/crm-filling/fillingPayloadLocal')
	// Seed the immutable pre-rule result; the new rule governs new saves only.
	payload.gross_weight = 0.5
	const row = app.db.data('crm_return_reweighs').get(result.data._id)
	Object.assign(row, { input_hash: fingerprint(payload), gross_weight: 0.5, net_weight: -99.5, capture: { ...row.capture, gross_weight: 0.5 } })
	const before = plain(rows(app, 'crm_return_reweighs'))
	const recovered = await app.invoke('saveReturnReweighV1', payload)
	assert.equal(recovered.code, 0); assert.equal(recovered.data.gross_weight, 0.5)
	assert.equal((await app.invoke('getReturnReweighV1', { operation_id: payload.operation_id })).data.gross_weight, 0.5)
	assert.deepEqual(plain(rows(app, 'crm_return_reweighs')), before)
})


test('concurrent distinct bottles retain both count entries; concurrent same-bottle previews cannot overwrite', async () => {
	const app = fixture(); await start(app)
	const first = await request(app, 'return_parallel_001')
	const second = await request(app, 'return_parallel_002', { bottle_no: 'B2', gross_weight: 110 })
	const results = await Promise.all([app.invoke('saveReturnReweighV1', first), app.invoke('saveReturnReweighV1', second)])
	assert.ok(results.every(result => result.code === 0), JSON.stringify(results))
	assert.equal((await app.invoke('getReturnReweighRoundV1')).data.round.bottle_count, 2)
	const a = await request(app, 'return_parallel_003', { gross_weight: 121 })
	const b = await request(app, 'return_parallel_004', { gross_weight: 122 })
	const updates = await Promise.all([app.invoke('saveReturnReweighV1', a), app.invoke('saveReturnReweighV1', b)])
	assert.equal(updates.filter(result => result.code === 0).length, 1, JSON.stringify(updates))
	assert.equal(updates.filter(result => result.code === 409).length, 1, JSON.stringify(updates))
	assert.equal(rows(app, 'crm_return_reweighs').length, 3)
	assert.equal((await app.invoke('getReturnReweighRoundV1')).data.round.bottle_count, 2)
})

function seedManualLosses(app) {
	const movements = app.db.data('crm_bottle_movements')
	for (const [id, loss] of [['manual_a', 1], ['manual_b', 2]]) movements.set(id, {
		_id: id, bottle_no: 'B1', source_type: 'manual_fix', date: '2026-09-05',
		type: 'filling_start_weight_loss', net_weight: -loss, loss_weight: loss
	})
	return movements
}

test('regenerated manual IDs and reordered rows retain the original return basis and allow filling', async () => {
	const app = fixture(), movements = seedManualLosses(app)
	await start(app); const saved = await save(app)
	const original = plain(app.db.data('crm_return_reweighs').get(saved.result.data._id))
	const prior = [...movements.values()]; movements.clear()
	for (const [index, row] of prior.reverse().entries()) {
		const id = 'rebuilt_' + index
		movements.set(id, { ...row, _id: id })
	}
	const filling = await fill(app)
	assert.equal(filling.fill_weight, 50)
	assert.equal(filling.reweigh.basis.return_reweigh_id, saved.result.data._id)
	assert.deepEqual(plain(app.db.data('crm_return_reweighs').get(saved.result.data._id)), original)
})

test('real manual changes still reject both preview and submission, including equal-total changes and duplicates', async () => {
	const variants = {
		date: m => { m.get('manual_a').date = '2026-09-04' },
		type: m => { m.get('manual_a').type = 'loss' },
		net: m => { m.get('manual_a').net_weight = 1 },
		loss: m => { m.get('manual_a').loss_weight = 1.5 },
		balanced: m => { m.get('manual_a').loss_weight = 1.5; m.get('manual_b').loss_weight = 1.5 },
		duplicate: m => { m.set('duplicate', { ...m.get('manual_a'), _id: 'duplicate' }) },
		removed: m => { m.delete('manual_a') }
	}
	for (const [name, change] of Object.entries(variants)) {
		const app = fixture(), movements = seedManualLosses(app)
		await start(app); await save(app)
		const query = { bottle_no: 'B1', gross_weight: 170 }
		const before = await app.invoke('previewReweighV1', query)
		assert.equal(before.code, 0, name)
		change(movements)
		for (const action of ['previewReweighV1', 'createReweighV1']) {
			const result = await app.invoke(action, { ...query, operation_id: 'manual_change_' + name,
				context_hash: before.data.context_hash })
			assert.equal(result.code, 409, name + ':' + action)
			assert.match(result.msg, /人工流转或损耗变更/)
		}
		assert.equal(rows(app, 'crm_fillings').length, 0)
	}
})

test('missing manual snapshot fails closed', async () => {
	const app = fixture(); await start(app); const saved = await save(app)
	delete app.db.data('crm_return_reweighs').get(saved.result.data._id).manual_facts
	const result = await app.invoke('previewReweighV1', { bottle_no: 'B1', gross_weight: 170 })
	assert.equal(result.code, 409)
	assert.match(result.msg, /人工流转或损耗变更/)
})

function historicalBackfill(app, overrides = {}) {
 const row = { _id: 'late_historical_fill', bottle_no: 'B1', date: '2026-09-03',
  record_type: 'normal_fill', fill_weight: 48, actual_net_weight: 48, created_at: app.now(),
  consistency_status: 'complete', ...overrides }
 app.db.data('crm_fillings').set(row._id, row)
 return row
}

test('late older-day manual backfill does not consume return basis or change its immutable snapshot', async () => {
 const app = fixture(); await start(app); await save(app)
 const before = plain(rows(app, 'crm_return_reweighs'))
 const historical = plain(historicalBackfill(app))
 const preview = await app.invoke('previewReweighV1', { bottle_no: 'B1', gross_weight: 170 })
 assert.equal(preview.code, 0, preview.msg)
 assert.equal(preview.data.mode, 'create')
 assert.equal((await app.invoke('previewReturnReweighV1', { round_id: roundId, bottle_no: 'B1' })).code, 0)
 const filling = await fill(app)
 assert.equal(filling.fill_weight, 50)
 assert.deepEqual(rows(app, 'crm_return_reweighs'), before)
 assert.deepEqual(app.db.data('crm_fillings').get(historical._id), historical)
 assert.equal((await app.invoke('previewReweighV1', { bottle_no: 'B1', gross_weight: 171 })).data.mode, 'correct')
 assert.equal((await app.invoke('previewReturnReweighV1', { round_id: roundId, bottle_no: 'B1' })).code, 409)
})

test('same-day, future, missing and invalid backfill dates still block both return replacement and filling', async () => {
 for (const date of ['2026-09-06', '2026-09-06-00', '2026-09-07', '', null, '2026-02-30', 'bad']) {
  const app = fixture(); await start(app); await save(app); historicalBackfill(app, { date })
  const result = await app.invoke('previewReweighV1', { bottle_no: 'B1' })
  assert.equal(result.code, 409, String(date)); assert.match(result.msg, /原灌装/)
  assert.equal((await app.invoke('previewReturnReweighV1', { round_id: roundId, bottle_no: 'B1' })).code, 409)
 }
})

test('older-day dates cannot hide measured, bound, non-normal or loss-confirmed filling records', async () => {
 for (const extra of [{ entry_source: 'pda_reweigh' }, { reweigh: { basis: {} } },
  { raw_scale_payload: { task: 'physical' } }, { scale_source: 'C606+' },
  { confirmed_fill_loss: 1 }, { context: { confirmed_fill_loss: 1 } }, { record_type: 'other' }]) {
  const app = fixture(); await start(app); await save(app); historicalBackfill(app, extra)
  assert.equal((await app.invoke('previewReweighV1', { bottle_no: 'B1' })).code, 409)
  assert.equal((await app.invoke('previewReturnReweighV1', { round_id: roundId, bottle_no: 'B1' })).code, 409)
 }
 const app = fixture(); await start(app); await save(app)
 const f = historicalBackfill(app)
 app.db.data('crm_return_reweigh_state').get(bottleKey('B1')).consumed_filling_id = f._id
 assert.equal((await app.invoke('previewReweighV1', { bottle_no: 'B1' })).code, 409)
})

test('historical exclusion preserves real duplicate filling and manual loss change guards', async () => {
 const app = fixture(); await start(app); await save(app); historicalBackfill(app); await fill(app)
 historicalBackfill(app, { _id: 'second_current_fill', date: '2026-09-06' })
 const duplicate = await app.invoke('previewReweighV1', { bottle_no: 'B1' })
 assert.equal(duplicate.code, 409); assert.match(duplicate.msg, /多次灌装/)
 app.db.data('crm_fillings').delete('second_current_fill')
 app.db.data('crm_bottle_movements').set('real_loss', { _id: 'real_loss', bottle_no: 'B1', source_type: 'manual',
  date: '2026-09-06', type: 'loss', net_weight: 0, loss_weight: 1 })
 const loss = await app.invoke('previewReweighV1', { bottle_no: 'B1' })
 assert.equal(loss.code, 409); assert.match(loss.msg, /损耗变更/)
})


test('return preview identifies previous round without changing saved records', async () => {
 const app = fixture(); await start(app); await save(app)
 const before = JSON.stringify(rows(app, 'crm_return_reweighs'))
 const same = await app.invoke('previewReturnReweighV1', { round_id: roundId, bottle_no: 'B1' })
 assert.equal(same.code, 0)
 assert.equal(same.data.previous.round_id, same.data.round._id)
 const next = 'return_round_002'; await start(app, next, roundId)
 const older = await app.invoke('previewReturnReweighV1', { round_id: next, bottle_no: 'B1' })
 assert.equal(older.code, 0)
 assert.equal(older.data.previous.round_id, roundId)
 assert.equal(older.data.round._id, next)
 assert.equal(JSON.stringify(rows(app, 'crm_return_reweighs')), before)
})

test('ending a return round preserves all measurements and rejects a late unsaved bottle', async () => {
 const app = fixture(); await start(app)
 const saved = await save(app), late = await request(app, 'late_after_round_end')
 const before = plain(rows(app, 'crm_return_reweighs'))
 const result = await app.invoke('endReturnReweighRoundV1', { round_id: roundId })
 assert.equal(result.code, 0); assert.equal(result.data.ended_round_id, roundId)
 assert.equal((await app.invoke('getReturnReweighRoundV1')).data.round, null)
 assert.deepEqual(plain(rows(app, 'crm_return_reweighs')), before)
 assert.equal((await app.invoke('saveReturnReweighV1', late)).code, 409)
 assert.equal((await app.invoke('saveReturnReweighV1', saved.payload)).data.complete, true)
 assert.equal((await app.invoke('endReturnReweighRoundV1', { round_id: roundId })).code, 0)
 await start(app, 'return_round_after_end')
 const repeated = await app.invoke('endReturnReweighRoundV1', { round_id: roundId })
 assert.equal(repeated.code, 0); assert.equal(repeated.data.round._id, 'return_round_after_end')
 assert.equal((await app.invoke('getReturnReweighRoundV1')).data.round._id, 'return_round_after_end')
 assert.equal(rows(app, 'crm_return_reweighs').length, 1)
})
test('lost end acknowledgement retries original round without clearing a newer one', async () => {
 const app = fixture(); await start(app)
 const original = app.db.startTransaction.bind(app.db); let lost = true
 app.db.startTransaction = async () => { const tx = await original(), commit = tx.commit.bind(tx); tx.commit = async () => { await commit(); if (lost) { lost = false; throw Error('lost end ack') } }; return tx }
 assert.equal((await app.invoke('endReturnReweighRoundV1', { round_id: roundId })).code, 503)
 assert.equal((await app.invoke('getReturnReweighRoundV1')).data.round, null)
 await start(app, 'return_round_after_lost_end')
 const replay = await app.invoke('endReturnReweighRoundV1', { round_id: roundId })
 assert.equal(replay.code, 0); assert.equal(replay.data.round._id, 'return_round_after_lost_end')
})
test('end round requires permission and ownership, and transaction failure leaves current round active', async () => {
 const app = fixture(); await start(app)
 app.db.data('crm_users').set('other', { _id: 'other', token: 'other', role: 'user', page_permissions: { '/pages/pda/return-reweigh': { view: true, create: true } } })
 assert.equal((await app.invoke('endReturnReweighRoundV1', { round_id: roundId }, 'other')).code, 403)
 app.db.data('crm_users').get('other').page_permissions['/pages/pda/return-reweigh'].create = false
 assert.equal((await app.invoke('endReturnReweighRoundV1', { round_id: roundId }, 'other')).code, 403)
 app.db.setFault(async (name, action) => { if (name === 'crm_return_reweigh_state' && action === 'update') throw Error('offline') })
 assert.equal((await app.invoke('endReturnReweighRoundV1', { round_id: roundId })).code, 503)
 assert.equal((await app.invoke('getReturnReweighRoundV1')).data.round._id, roundId)
})
