'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const { createFakeDb } = require('./fakeCloudDb.cjs')

const core = require('../uniCloud-alipay/cloudfunctions/common/bottleCycleCore')
const store = require('../uniCloud-alipay/cloudfunctions/common/bottleCycleStore')
const report = require('../uniCloud-alipay/cloudfunctions/common/bottleCycleReport')

const { STATES, EVENTS, CHANNELS, OUT_LOSS_QUALITY, RETURN_LOSS_QUALITY, CYCLE_STATUS } = core

function loadHandler(name, db) {
	const filename = path.resolve(__dirname, '../uniCloud-alipay/cloudfunctions', name, 'index.js')
	const localRequire = createRequire(filename)
	const context = {
		exports: {},
		require: localRequire,
		uniCloud: { database: () => db, callFunction: async () => ({ result: { code: 0, data: {} } }) },
		console: { log() {}, warn() {}, error() {} },
		Date, Math, Set, Map, Buffer, process, setTimeout, clearTimeout
	}
	vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename })
	return context.exports.main
}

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

test('review fixes: legacy deferred back-weigh bootstrap & web manual sale weight correction', async () => {
	const h = createFakeDb()
	const T0 = Date.parse('2026-12-21T08:00:00+08:00')

	// 1. Legacy deferred back-weigh (bottle had no prior cycle) bootstraps at AT_STATION_UNLOADED and yields station double-weigh loss!
	const dw = await runTx(h.db, tx => store.applyEventInTx(tx, {
		bottle_id: 'b-leg', bottle_no: '88', tare_weight: 124,
		type: EVENTS.DEFERRED_BACK_WEIGH, source_type: 'deferred_back_weigh', source_id: 'dbw-leg-1',
		sale_id: 'sale-leg-1', gross_weight: 126.5, vehicle_id: 'v1', plate: '冀A19E6T', device_id: 'STATION-1',
		at: T0
	}, { command: h.db.command }))
	assert.equal(dw.head.state, STATES.AT_STATION_UNLOADED)

	const closed = await runTx(h.db, tx => store.applyEventInTx(tx, {
		bottle_id: 'b-leg', bottle_no: '88', tare_weight: 124,
		type: EVENTS.RETURN_REWEIGH, source_type: 'return_reweigh', source_id: 'rr-leg-2',
		gross_weight: 126.0, device_id: 'FLOOR-1', at: T0 + 3600000
	}, { command: h.db.command }))
	assert.equal(closed.closedCycle.status, CYCLE_STATUS.CLOSED)
	assert.equal(closed.closedCycle.metrics.return_loss_kg, 0.5)
	assert.equal(closed.closedCycle.metrics.return_loss_quality, RETURN_LOSS_QUALITY.MEASURED_DEFERRED_STATION)

	// 2. Web manual sale weight correction updates sale_out gross in place and preserves original_gross_weight
	await runTx(h.db, tx => store.applyEventInTx(tx, {
		bottle_id: 'b-ed', bottle_no: '89', tare_weight: 124,
		type: EVENTS.RETURN_REWEIGH, source_type: 'return_reweigh', source_id: 'rr-ed', gross_weight: 125, at: T0
	}, { command: h.db.command }))
	await runTx(h.db, tx => store.applyEventInTx(tx, {
		bottle_id: 'b-ed', bottle_no: '89', tare_weight: 124,
		type: EVENTS.FILL_REWEIGH, source_type: 'filling', source_id: 'fill-ed', gross_weight: 190, pre_fill_gross: 125, fill_weight: 65, at: T0 + 1000
	}, { command: h.db.command }))
	await runTx(h.db, tx => store.applyEventInTx(tx, {
		bottle_id: 'b-ed', bottle_no: '89', tare_weight: 124,
		type: EVENTS.SALE_OUT, source_type: 'sale', source_id: 'sale-ed-1', customer_id: 'c1',
		gross_weight: 199, channel: CHANNELS.WEB_MANUAL, allow_manual_bypass: true, at: T0 + 2000
	}, { command: h.db.command }))
	const edited = await runTx(h.db, tx => store.applyEventInTx(tx, {
		bottle_id: 'b-ed', bottle_no: '89', tare_weight: 124,
		type: EVENTS.SALE_OUT, source_type: 'sale', source_id: 'sale-ed-1', customer_id: 'c1',
		gross_weight: 189, channel: CHANNELS.WEB_MANUAL, is_correction: true, correction_id: 'corr-1', at: T0 + 3000
	}, { command: h.db.command }))
	assert.equal(edited.activeCycle.sale_out.original_gross_weight, 199)
	assert.equal(edited.activeCycle.sale_out.gross_weight, 189)
	assert.equal(edited.activeCycle.metrics.out_loss_kg, 1)
	assert.equal(edited.activeCycle.metrics.out_loss_quality, OUT_LOSS_QUALITY.WEB_MANUAL)
})

test('crm-bottle-movement cycleDashboardV1 + cycleDetailV1 accurately isolate 4 loss segments, rank by plate/device/bottle, and detect stuck bottles', async () => {
	const h = createFakeDb()
	const now = Date.now()
	const today = core.bjtDay(now)
	const HOUR = 3600000

	h.table('crm_users').push(
		{ _id: 'sa', token: 'sa', role: 'superadmin', username: '老板', is_active: true },
		{ _id: 'viewer', token: 'viewer', role: 'user', username: '普通只读', is_active: true, page_permissions: { '/pages/bottle/loss': { view: true } } },
		{ _id: 'noauth', token: 'noauth', role: 'safety_inspector', role_template: 'safety_inspector', username: '巡检员', is_active: true }
	)

	const apply = (event) => runTx(h.db, tx => store.applyEventInTx(tx, event, { command: h.db.command }))

	// Bottle 1: Clean BLE hardware loop (out_loss = +0.5, return_loss = +0.5 on HANG-1 / 冀A19E6T)
	await apply({ bottle_id: 'b1', bottle_no: '1', tare_weight: 124, type: EVENTS.RETURN_REWEIGH, source_type: 'return_reweigh', source_id: 'rr1a', gross_weight: 125.0, at: now - 10 * HOUR })
	await apply({ bottle_id: 'b1', bottle_no: '1', tare_weight: 124, type: EVENTS.FILL_REWEIGH, source_type: 'filling', source_id: 'f1', gross_weight: 190.5, pre_fill_gross: 125.0, fill_weight: 65.5, at: now - 9 * HOUR })
	await apply({ bottle_id: 'b1', bottle_no: '1', tare_weight: 124, type: EVENTS.TRUCK_LOAD, source_type: 'vehicle_cargo', source_id: 'l1', vehicle_id: 'v1', plate: '冀A19E6T', filling_id: 'f1', at: now - 8 * HOUR })
	await apply({ bottle_id: 'b1', bottle_no: '1', tare_weight: 124, type: EVENTS.SALE_OUT, source_type: 'sale', source_id: 'so1', vehicle_id: 'v1', plate: '冀A19E6T', customer_id: 'c1', customer_name: '客户甲', gross_weight: 190.0, channel: CHANNELS.PDA_BLE, device_id: 'HANG-1', at: now - 7 * HOUR })
	await apply({ bottle_id: 'b1', bottle_no: '1', tare_weight: 124, type: EVENTS.SALE_BACK, source_type: 'sale', source_id: 'sb1', vehicle_id: 'v1', plate: '冀A19E6T', customer_id: 'c1', customer_name: '客户甲', gross_weight: 126.0, channel: CHANNELS.PDA_BLE, device_id: 'HANG-1', at: now - 4 * HOUR })
	await apply({ bottle_id: 'b1', bottle_no: '1', tare_weight: 124, type: EVENTS.TRUCK_UNLOAD_EMPTY, source_type: 'vehicle_cargo', source_id: 'u1', vehicle_id: 'v1', plate: '冀A19E6T', at: now - 3 * HOUR })
	await apply({ bottle_id: 'b1', bottle_no: '1', tare_weight: 124, type: EVENTS.RETURN_REWEIGH, source_type: 'return_reweigh', source_id: 'rr1b', gross_weight: 125.5, at: now - 2 * HOUR })

	// Bottle 2: Label-carried sale_out (0 diff, NOT diluting BLE avg) + deferred double-weigh (+1.0 kg on STATION-1 / 冀A38U7G)
	await apply({ bottle_id: 'b2', bottle_no: '2', tare_weight: 124, type: EVENTS.RETURN_REWEIGH, source_type: 'return_reweigh', source_id: 'rr2a', gross_weight: 124.0, at: now - 10 * HOUR })
	await apply({ bottle_id: 'b2', bottle_no: '2', tare_weight: 124, type: EVENTS.FILL_REWEIGH, source_type: 'filling', source_id: 'f2', gross_weight: 189.0, pre_fill_gross: 124.0, fill_weight: 65.0, at: now - 9 * HOUR })
	await apply({ bottle_id: 'b2', bottle_no: '2', tare_weight: 124, type: EVENTS.TRUCK_LOAD, source_type: 'vehicle_cargo', source_id: 'l2', vehicle_id: 'v2', plate: '冀A38U7G', filling_id: 'f2', at: now - 8 * HOUR })
	await apply({ bottle_id: 'b2', bottle_no: '2', tare_weight: 124, type: EVENTS.SALE_OUT, source_type: 'sale', source_id: 'so2', vehicle_id: 'v2', plate: '冀A38U7G', customer_id: 'c2', customer_name: '客户乙', gross_weight: 189.0, channel: CHANNELS.PDA_LABEL, at: now - 7 * HOUR })
	await apply({ bottle_id: 'b2', bottle_no: '2', tare_weight: 124, type: EVENTS.SALE_BACK, source_type: 'sale', source_id: 'sb2', vehicle_id: 'v2', plate: '冀A38U7G', customer_id: 'c2', customer_name: '客户乙', deferred: true, channel: CHANNELS.PDA_DEFERRED_SCAN, at: now - 5 * HOUR })
	await apply({ bottle_id: 'b2', bottle_no: '2', tare_weight: 124, type: EVENTS.DEFERRED_BACK_WEIGH, source_type: 'deferred_back_weigh', source_id: 'dbw2', sale_id: 'sb2', vehicle_id: 'v2', plate: '冀A38U7G', gross_weight: 127.0, device_id: 'STATION-1', at: now - 3 * HOUR })
	await apply({ bottle_id: 'b2', bottle_no: '2', tare_weight: 124, type: EVENTS.RETURN_REWEIGH, source_type: 'return_reweigh', source_id: 'rr2b', gross_weight: 126.0, at: now - 1 * HOUR })

	// Bottle 3: Stuck on truck for 80 hours (> 72h threshold!)
	await apply({ bottle_id: 'b3', bottle_no: '3', tare_weight: 124, type: EVENTS.RETURN_REWEIGH, source_type: 'return_reweigh', source_id: 'rr3', gross_weight: 124.5, at: now - 85 * HOUR })
	await apply({ bottle_id: 'b3', bottle_no: '3', tare_weight: 124, type: EVENTS.FILL_REWEIGH, source_type: 'filling', source_id: 'f3', gross_weight: 188.5, pre_fill_gross: 124.5, fill_weight: 64.0, at: now - 82 * HOUR })
	await apply({ bottle_id: 'b3', bottle_no: '3', tare_weight: 124, type: EVENTS.TRUCK_LOAD, source_type: 'vehicle_cargo', source_id: 'l3', vehicle_id: 'v1', plate: '冀A19E6T', filling_id: 'f3', at: now - 80 * HOUR })

	const movementMain = loadHandler('crm-bottle-movement', h.db)

	// ACL check
	assert.equal((await movementMain({ action: 'cycleDashboardV1', token: 'noauth', data: {} }, {})).code, 403)

	// Authorized dashboard query
	const res = await movementMain({
		action: 'cycleDashboardV1',
		token: 'viewer',
		data: { dateStart: core.bjtDay(now - 5 * 86400000), dateEnd: today }
	}, {})
	assert.equal(res.code, 0, res.msg)
	const d = res.data
	assert.equal(d.complete, true)
	assert.equal(d.segments.filling.fill_net_total_kg, 194.5) // 65.5 + 65.0 + 64.0
	assert.equal(d.segments.out_loss.measured_ble.count, 1) // ONLY bottle 1! Label bottle 2 does NOT dilute BLE count!
	assert.equal(d.segments.out_loss.measured_ble.net_loss_kg, 0.5)
	assert.equal(d.segments.out_loss.carried_label_count, 1)
	assert.equal(d.segments.return_loss.measured_customer_ble.net_loss_kg, 0.5)
	assert.equal(d.segments.return_loss.measured_deferred_station.net_loss_kg, 1.0)
	assert.equal(d.segments.return_loss.measured_all.net_loss_kg, 1.5)
	assert.equal(d.radar.stuck_count, 1)
	assert.equal(d.radar.stuck_items[0].bottle_no, '3')
	assert.ok(d.radar.stuck_items[0].elapsed_hours >= 79)

	// Rankings by device & plate
	assert.ok(d.rankings.by_plate.some(r => r.key === '冀A19E6T' && r.measured_net_loss_kg === 1.0))
	assert.ok(d.rankings.by_plate.some(r => r.key === '冀A38U7G' && r.measured_net_loss_kg === 1.0))
	assert.ok(d.rankings.by_device.some(r => r.key === 'HANG-1' && r.measured_net_loss_kg === 1.0))
	assert.ok(d.rankings.by_device.some(r => r.key === 'STATION-1' && r.measured_net_loss_kg === 1.0))

	// Detail endpoint returns full 7-step ladder for Bottle 1
	const detail = await movementMain({ action: 'cycleDetailV1', token: 'viewer', data: { bottleNo: '1' } }, {})
	assert.equal(detail.code, 0, detail.msg)
	const closedItem = detail.data.items.find(row => row.status === CYCLE_STATUS.CLOSED)
	assert.equal(closedItem.steps.length, 7)
	assert.equal(closedItem.steps[0].step, 'return_reweigh')
	assert.equal(closedItem.steps[6].step, 'close_return_reweigh')
})

test('crm-bottle cycleAdminResetV1 & cyclePolicyUpdateV1 enforce superadmin ACL, audit logs, and one-click shadow rollback', async () => {
	const h = createFakeDb()
	h.table('crm_users').push(
		{ _id: 'sa', token: 'sa', role: 'superadmin', username: '老板', is_active: true },
		{ _id: 'adm', token: 'adm', role: 'admin', username: '普通管理员', is_active: true, page_permissions: { '/pages/bottle/list': { view: true, update: true } } }
	)
	h.table('crm_bottles').push({ _id: 'b-99', bottle_no: '99', tare_weight: 124, is_active: true })

	const bottleMain = loadHandler('crm-bottle', h.db)

	// Non-superadmin rejected
	assert.equal((await bottleMain({ action: 'cycleAdminResetV1', token: 'adm', data: { bottle_no: '99', target_state: STATES.AT_STATION_UNLOADED, reason: 'test' } }, {})).code, 403)
	assert.equal((await bottleMain({ action: 'cyclePolicyUpdateV1', token: 'adm', data: { mode: 'enforced', reason: 'test' } }, {})).code, 403)

	// Superadmin resets bottle 99 to AT_STATION_UNLOADED
	const reset = await bottleMain({
		action: 'cycleAdminResetV1',
		token: 'sa',
		data: { bottle_no: '99', target_state: STATES.AT_STATION_UNLOADED, expected_revision: 0, reason: '现场盘点确认99号瓶空瓶在站' }
	}, {})
	assert.equal(reset.code, 0, reset.msg)
	assert.equal(reset.data.head.state, STATES.AT_STATION_UNLOADED)
	assert.ok(h.table('crm_operation_logs').some(l => l.action === 'bottle_cycle_admin_reset_v1' && l.detail.bottle_no === '99'))

	// Superadmin updates policy to enforced, then rolls back to shadow
	const pol1 = await bottleMain({
		action: 'cyclePolicyUpdateV1',
		token: 'sa',
		data: { mode: 'enforced', cutoff_day: '2026-12-25', bypass_legacy_anomaly_after_cutoff: true, reason: '伴跑核验达标切换' }
	}, {})
	assert.equal(pol1.code, 0, pol1.msg)
	assert.equal(pol1.data.mode, 'enforced')
	assert.equal(pol1.data.revision, 1)

	const readPol = await bottleMain({ action: 'cyclePolicyGetV1', token: 'adm', data: {} }, {})
	assert.equal(readPol.code, 0, readPol.msg)
	assert.equal(readPol.data.mode, 'enforced')

	const pol2 = await bottleMain({
		action: 'cyclePolicyUpdateV1',
		token: 'sa',
		data: { mode: 'shadow', expected_revision: 1, reason: '一键切回伴跑' }
	}, {})
	assert.equal(pol2.code, 0, pol2.msg)
	assert.equal(pol2.data.mode, 'shadow')
	assert.equal(pol2.data.revision, 2)
})
