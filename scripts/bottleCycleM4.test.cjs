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
const replay = require('../uniCloud-alipay/cloudfunctions/common/bottleCycleReplay')
const { runHistoricalReplay } = require('./replayBottleCycleHistory.cjs')

const { STATES, EVENTS, CHANNELS, CYCLE_STATUS } = core

function loadHandler(name, db, callFunction) {
	const filename = path.resolve(__dirname, '../uniCloud-alipay/cloudfunctions', name, 'index.js')
	const localRequire = createRequire(filename)
	const context = {
		exports: {},
		require: localRequire,
		uniCloud: { database: () => db, callFunction },
		console: { log() {}, warn() {}, error() {} },
		Date, Math, Set, Map, Buffer, process, setTimeout, clearTimeout
	}
	vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename })
	return context.exports.main
}

function todayBjt() {
	return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
}

function addDaysBjt(dayStr, days) {
	return new Date(Date.parse(`${dayStr}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10)
}

function hourBjt() {
	return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 13).replace('T', '-')
}

const T_BASE = Date.parse('2026-12-21T01:00:00Z')
const HOUR = 3600000

function makeUnifiedHarness({ fleetTracked = true, policy = { enabled: true, mode: 'enforced', cutoff_day: '2026-01-01', use_cycle_head_for_reweigh_guard: false, bypass_legacy_anomaly_after_cutoff: false }, beforeLoadDb = null } = {}) {
	const h = createFakeDb()
	const today = todayBjt()
	if (typeof beforeLoadDb === 'function') beforeLoadDb(h.db)
	h.table('crm_users').push(
		{ _id: 'u-admin', username: 'admin', nickname: '管理员', role: 'superadmin', is_active: true, token: 'tok-admin', mobile_sale_defaults: { vehicle_id: 'v1', vehicle_no: '冀B11111' } },
		{ _id: 'u-fin', username: 'fin', nickname: '财务', role: 'finance', is_active: true, token: 'tok-fin' },
		{ _id: 'u-driver', username: 'driver1', nickname: '张师傅', role: 'pda_operator', is_active: true, token: 'tok-driver', mobile_sale_defaults: { vehicle_id: 'v1', vehicle_no: '冀B11111' } }
	)
	h.table('crm_customers').push(
		{ _id: 'c1', name: '甲客户', short_name: '甲', is_active: true, is_hidden: false },
		{ _id: 'c2', name: '乙客户', short_name: '乙', is_active: true, is_hidden: false },
		{ _id: 'c-hidden', name: '机密客户', short_name: '机密', is_active: true, is_hidden: false }
	)
	h.table('crm_vehicles').push(
		{ _id: 'v1', plate_no: '冀B11111', is_active: true, updated_at: 1 },
		{ _id: 'v2', plate_no: '冀B22222', is_active: true, updated_at: 1 }
	)
	h.table('crm_bottles').push(
		{ _id: 'b-101', bottle_no: '101', tare_weight: 124, status: 'in_station', is_active: true, current_customer_id: null, current_customer_name: '' },
		{ _id: 'b-103', bottle_no: '103', tare_weight: 124, status: 'in_station', is_active: true, current_customer_id: null, current_customer_name: '' },
		{ _id: 'b-105', bottle_no: '105', tare_weight: 124, status: 'in_station', is_active: true, current_customer_id: null, current_customer_name: '' }
	)
	if (fleetTracked) {
		h.table('crm_vehicle_cargo_pilot').push({ _id: 'fleet-v1', vehicleId: 'v1', plate: '冀B11111', revision: 1, changedAt: Date.now() - 86400000 })
	}
	h.table('crm_bottle_cycle_config').push({ _id: 'active', ...policy, revision: 1, updated_at: Date.now() - HOUR })

	const anomalyCalls = []
	const callFunction = async ({ name, data }) => {
		if (name === 'crm-bottle-anomaly') {
			anomalyCalls.push(data)
			return { result: { code: 0, data: { job_id: 'anom-job-1', status: 'pending', queued_total: 1, done: true, queued: true, read_complete: true, rule_version: 'bottle-flow-2026-09-05-v1' } } }
		}
		if (name === 'crm-customer-settlement') return { result: { code: 0, data: { applied_amount: 0 } } }
		if (name === 'crm-reg-bridge') {
			const count = Array.isArray(data?.data?.bottle_nos) ? data.data.bottle_nos.length : 1
			return {
				result: {
					code: 0,
					data: {
						total_event_payload: count, enqueued_total: count, duplicate_total: 0, missing_bottle_total: 0,
						snapshot: { found_total: count, enqueued_total: count, duplicate_total: 0, missing_total: 0 }
					}
				}
			}
		}
		if (name === 'crm-filling' && data?.action === 'syncStartLossJobV1') return { result: { code: 0, data: { done: true, review_total: 0 } } }
		return { result: { code: 0, data: {} } }
	}

	const filling = { main: loadHandler('crm-filling', h.db, callFunction) }
	const vehicle = { main: loadHandler('crm-vehicle', h.db, callFunction) }
	const sale = { main: loadHandler('crm-sale', h.db, callFunction) }
	const movement = { main: loadHandler('crm-bottle-movement', h.db, callFunction) }
	const bottle = { main: loadHandler('crm-bottle', h.db, callFunction) }

	return { filling, vehicle, sale, movement, bottle, table: h.table, anomalyCalls, db: h.db, today }
}

async function doReturnReweigh(h, bottleNo, gross, { roundId = 'rnd_m4_0001', opId = '' } = {}) {
	if (!h.table('crm_return_reweigh_rounds').some(r => r._id === roundId)) {
		const startRes = await h.filling.main({
			action: 'startReturnReweighRoundV1',
			token: 'tok-admin',
			data: { round_id: roundId, expected_round_id: '' }
		})
		assert.equal(startRes.code, 0, startRes.msg)
	}
	const prev = await h.filling.main({
		action: 'previewReturnReweighV1',
		token: 'tok-admin',
		data: { round_id: roundId, bottle_no: bottleNo, gross_weight: gross }
	})
	assert.equal(prev.code, 0, prev.msg)
	const id = opId || `op_rr_${bottleNo}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
	const saved = await h.filling.main({
		action: 'saveReturnReweighV1',
		token: 'tok-admin',
		data: {
			operation_id: id,
			round_id: roundId,
			bottle_no: bottleNo,
			gross_weight: gross,
			context_hash: prev.data.context_hash,
			capture_method: 'ble',
			capture: { stable: true, sampled_at: Date.now() - 500, stable_seq: 1, measurement_id: `${id}_m`, device_id: 'FLOOR-1', raw: String(gross) }
		}
	})
	assert.equal(saved.code, 0, saved.msg)
	return { roundId, saved }
}

async function doReturnAndFill(h, bottleNo, { returnGross = 125, fillGross = 190.5, opSuffix = '1' } = {}) {
	const { roundId } = await doReturnReweigh(h, bottleNo, returnGross, { roundId: `rnd_m4_${opSuffix}_0001`, opId: `op_rr_${bottleNo}_${opSuffix}_0001` })
	const hourDate = hourBjt()
	const prev = await h.filling.main({
		action: 'previewReweighV1',
		token: 'tok-admin',
		data: { bottle_no: bottleNo, date: hourDate, gross_weight: fillGross }
	})
	assert.equal(prev.code, 0, prev.msg)
	const opId = `op_fill_${bottleNo}_${opSuffix}_0001`
	const fillRes = await h.filling.main({
		action: 'createReweighV1',
		token: 'tok-admin',
		data: {
			operation_id: opId,
			bottle_no: bottleNo,
			date: hourDate,
			gross_weight: fillGross,
			context_hash: prev.data.context_hash,
			capture_method: 'ble',
			capture: { stable: true, sampled_at: Date.now() - 200, stable_seq: 2, measurement_id: `${opId}_m`, device_id: 'FLOOR-2', raw: String(fillGross) }
		}
	})
	assert.equal(fillRes.code, 0, fillRes.msg)
	assert.equal(fillRes.data.complete, true, fillRes.data.last_error)
	const fillDoc = h.table('crm_fillings').find(r => r.bottle_no === bottleNo && r.operation_id === opId)
	return { roundId, fillDoc }
}

function saleBase(h, extra = {}) {
	return {
		date: h.today,
		customerId: 'c1',
		customerName: '甲客户',
		bizMode: 'bottle',
		priceUnit: 'kg',
		settlementMode: 'sale',
		unitPrice: 5,
		paymentStatus: 'unpaid',
		paymentMethod: 'on_account',
		amountReceived: 0,
		roundingAmount: 0,
		...extra
	}
}

test('P0-01: mismatched bottle_id vs bottle_no in createV2 is rejected in shadow & enforced without polluting heads', async () => {
	const h = makeUnifiedHarness({ fleetTracked: false, policy: { enabled: true, mode: 'shadow', cutoff_day: '' } })
	const res = await h.sale.main({
		action: 'createV2',
		token: 'tok-admin',
		data: {
			base: saleBase(h),
			outRows: [{ bottle_id: 'b-101', bottle_no: '103', gross: 189, tare: 124, net: 65 }],
			backRows: [],
			depositRows: [],
			ignore_bottle_flow_warning: true
		}
	})
	assert.equal(res.code, 422, res.msg)
	assert.match(res.msg, /不一致|不匹配/)
	assert.equal(h.table('crm_bottle_cycle_heads').length, 0)
	assert.equal(h.table('crm_sale_records').length, 0)
})

test('P0-02 + P1-01: historical sale weight edit via updateV2 updates closed cycle in place without breaking active cycle and removes from BLE rank', async () => {
	const h = makeUnifiedHarness({ fleetTracked: false, policy: { enabled: true, mode: 'shadow' } })

	// Create out + back sale
	const s1 = await h.sale.main({
		action: 'createV2',
		token: 'tok-admin',
		data: {
			base: saleBase(h),
			outRows: [{ bottle_no: '101', gross: 189, tare: 124, net: 65, weight_source: 'ble_scale', scale_device_id: 'BLE-1' }],
			backRows: [],
			depositRows: [],
			ignore_bottle_flow_warning: true
		}
	})
	assert.equal(s1.code, 0, s1.msg)
	const sale1Id = s1.data._id

	const s2 = await h.sale.main({
		action: 'createV2',
		token: 'tok-admin',
		data: {
			base: saleBase(h),
			outRows: [],
			backRows: [{ bottle_no: '101', gross: 126, tare: 124, net: 2, weight_source: 'ble_scale', scale_device_id: 'BLE-1' }],
			depositRows: [],
			ignore_bottle_flow_warning: true
		}
	})
	assert.equal(s2.code, 0, s2.msg)

	// Next cycle return_reweigh closes old cycle and opens new active AT_STATION_WEIGHED_EMPTY cycle
	await doReturnReweigh(h, '101', 125.5, { roundId: 'rnd_m4_p02_0001', opId: 'op_rr_p02_101_0001' })
	const headBeforeEdit = { ...h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101') }
	assert.equal(headBeforeEdit.state, STATES.AT_STATION_WEIGHED_EMPTY)

	// Mark sale1 offset sync complete so updateV2 passes offset preflight
	const s1Doc = h.table('crm_sale_records').find(r => r._id === sale1Id)
	s1Doc.offset_sync_status = 'synced'

	// Edit historical sale1 gross 189 -> 188
	const upd = await h.sale.main({
		action: 'updateV2',
		token: 'tok-admin',
		data: {
			recordId: sale1Id,
			payload: {
				base: saleBase(h),
				outRows: [{ bottle_no: '101', gross: 188, tare: 124, net: 64 }],
				backRows: [],
				depositRows: [],
				ignore_bottle_flow_warning: true
			}
		}
	})
	assert.equal(upd.code, 0, upd.msg)

	// Active head & new cycle must remain untouched at AT_STATION_WEIGHED_EMPTY!
	const headAfterEdit = h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101')
	assert.equal(headAfterEdit.state, STATES.AT_STATION_WEIGHED_EMPTY)
	assert.equal(headAfterEdit.active_cycle_id, headBeforeEdit.active_cycle_id)
	const activeCycle = h.table('crm_bottle_cycles').find(c => c._id === headAfterEdit.active_cycle_id)
	assert.equal(activeCycle.status, CYCLE_STATUS.OPEN)

	// Closed historical cycle updated in place with original_gross_weight=189, gross_weight=188, manual_corrected=true
	const oldCycle = h.table('crm_bottle_cycles').find(c => c.sale_out?.source_id === sale1Id)
	assert.equal(oldCycle.status, CYCLE_STATUS.CLOSED)
	assert.equal(oldCycle.sale_out.original_gross_weight, 189)
	assert.equal(oldCycle.sale_out.gross_weight, 188)
	assert.equal(oldCycle.sale_out.manual_corrected, true)
	assert.equal(oldCycle.sale_out.channel, CHANNELS.WEB_MANUAL)
	assert.equal(oldCycle.metrics.customer_usage_kg, 62)
})

test('P0-03: removeV2 (delete sale), updateV2 (swap bottle), and removeV1 (delete filling) deterministically rebuild affected bottle cycles', async () => {
	const h = makeUnifiedHarness({ fleetTracked: false, policy: { enabled: true, mode: 'shadow' } })

	// 1) Filling + Delete Filling (removeV1) rolls back to AT_STATION_WEIGHED_EMPTY and clears consumed_filling_id
	const { fillDoc } = await doReturnAndFill(h, '101', { returnGross: 125, fillGross: 190.5, opSuffix: 'del1' })
	assert.equal(h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').state, STATES.AT_STATION_FULL)

	const remFill = await h.filling.main({ action: 'removeV1', token: 'tok-admin', data: { _id: fillDoc._id } })
	assert.equal(remFill.code, 0, remFill.msg)
	assert.equal(h.table('crm_fillings').length, 0)
	const headAfterDelFill = h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101')
	assert.equal(headAfterDelFill.state, STATES.AT_STATION_WEIGHED_EMPTY)
	const retState = h.table('crm_return_reweigh_state').find(r => r.record_id)
	assert.equal(retState.consumed_filling_id, '')

	// 2) Create Sale (101) -> Swap to 103 via updateV2 -> 101 rolls back to AT_STATION_WEIGHED_EMPTY, 103 becomes AT_CUSTOMER
	const sRes = await h.sale.main({
		action: 'createV2',
		token: 'tok-admin',
		data: {
			base: saleBase(h),
			outRows: [{ bottle_no: '101', gross: 189, tare: 124, net: 65 }],
			backRows: [],
			depositRows: [],
			ignore_bottle_flow_warning: true
		}
	})
	assert.equal(sRes.code, 0, sRes.msg)
	assert.equal(h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').state, STATES.AT_CUSTOMER)
	h.table('crm_sale_records').find(r => r._id === sRes.data._id).offset_sync_status = 'synced'

	const swapRes = await h.sale.main({
		action: 'updateV2',
		token: 'tok-admin',
		data: {
			recordId: sRes.data._id,
			payload: {
				base: saleBase(h),
				outRows: [{ bottle_no: '103', gross: 189, tare: 124, net: 65 }],
				backRows: [],
				depositRows: [],
				ignore_bottle_flow_warning: true
			}
		}
	})
	assert.equal(swapRes.code, 0, swapRes.msg)
	assert.equal(h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').state, STATES.AT_STATION_WEIGHED_EMPTY)
	assert.equal(h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-103').state, STATES.AT_CUSTOMER)

	// 3) Delete Sale (removeV2) -> 103 has zero remaining events, head cleanly removed (no stale AT_CUSTOMER!)
	const saleDocForDel = h.table('crm_sale_records').find(r => r._id === sRes.data._id)
	saleDocForDel.offset_sync_status = 'synced'
	saleDocForDel.offset_sync_revision = ''
	const delSale = await h.sale.main({ action: 'removeV2', token: 'tok-admin', data: { recordId: sRes.data._id } })
	assert.equal(delSale.code, 0, delSale.msg)
	assert.equal(h.table('crm_sale_records').length, 0)
	assert.equal(h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-103'), undefined)
})

test('P0-04: correctReweighV1 after truck load does not interfere in shadow and is rejected once enforced cycle head guard is enabled', async () => {
	const h = makeUnifiedHarness({ policy: { enabled: true, mode: 'shadow' } })
	const { fillDoc } = await doReturnAndFill(h, '101', { returnGross: 125, fillGross: 190.5, opSuffix: 'p04' })

	const loadRes = await h.vehicle.main({
		action: 'cargoSubmit',
		token: 'tok-driver',
		data: {
			operationId: 'cargo_load_p04_01',
			vehicleId: 'v1',
			direction: 'load',
			revision: 0,
			bottles: [{ id: 'b-101', no: '101' }]
		}
	})
	assert.equal(loadRes.code, 0, loadRes.msg)
	assert.equal(h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').state, STATES.ON_TRUCK_FULL)

	// P0-05: In shadow mode, previewReweighV1 MUST NOT be blocked by shadow cycle head.
	const prevShadow = await h.filling.main({
		action: 'previewReweighV1',
		token: 'tok-admin',
		data: { bottle_no: '101', filling_id: fillDoc._id, gross_weight: 191 }
	})
	assert.equal(prevShadow.code, 0, prevShadow.msg)

	// Once enforced + use_cycle_head_for_reweigh_guard is active after cutoff_day, previewReweighV1 blocks with 409.
	const txPol = await h.db.startTransaction()
	await store.updatePolicyInTx(txPol, { _id: 'admin-1', role: 'superadmin' }, {
		mode: 'enforced', cutoff_day: '2026-01-01', use_cycle_head_for_reweigh_guard: true, reason: '开启复秤更正闭环门禁'
	}, Date.now(), h.db.command)
	await txPol.commit()

	const prevCorr = await h.filling.main({
		action: 'previewReweighV1',
		token: 'tok-admin',
		data: { bottle_no: '101', filling_id: fillDoc._id, gross_weight: 191 }
	})
	assert.equal(prevCorr.code, 409)
	assert.match(prevCorr.msg, /在车重瓶|不能直接更正/)

	const head = h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101')
	const cyc = h.table('crm_bottle_cycles').find(c => c._id === head.active_cycle_id)
	const plan = core.transition(head, cyc, {
		type: EVENTS.FILL_REWEIGH,
		bottle_id: 'b-101',
		bottle_no: '101',
		gross_weight: 191,
		fill_weight: 66,
		source_type: 'filling',
		source_id: fillDoc._id,
		is_correction: true,
		correction_id: 'c_p04',
		channel: CHANNELS.WEB_MANUAL,
		at: Date.now()
	}, { enabled: true, mode: 'shadow' })
	assert.equal(plan.ok, false)
	assert.equal(plan.error_code, 'BOTTLE_CYCLE_CORRECTION_AFTER_LOAD')
	assert.equal(h.table('crm_bottle_cycles').length, 1)
})

test('P0-05 + Business Rule 1: non-linked vehicle empty unload succeeds in enforced mode AND same-truck direct resale works cleanly', async () => {
	const h = makeUnifiedHarness({ fleetTracked: false, policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-01-01' } })
	await doReturnAndFill(h, '101', { returnGross: 125, fillGross: 190.5, opSuffix: 'p05a' })

	const loadRes = await h.vehicle.main({
		action: 'cargoSubmit',
		token: 'tok-driver',
		data: { operationId: 'load_nonfleet_01', vehicleId: 'v1', direction: 'load', revision: 0, bottles: [{ id: 'b-101', no: '101' }] }
	})
	assert.equal(loadRes.code, 0, loadRes.msg)

	const saleOut = await h.sale.main({
		action: 'createV2',
		token: 'tok-admin',
		data: {
			base: saleBase(h, { vehicleId: 'v1', carNo: '冀B11111' }),
			outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66, weight_source: 'ble_scale', scale_device_id: 'BLE-V1' }],
			backRows: [],
			depositRows: [],
			ignore_bottle_flow_warning: true
		}
	})
	assert.equal(saleOut.code, 0, saleOut.msg)

	const saleBack = await h.sale.main({
		action: 'createV2',
		token: 'tok-admin',
		data: {
			base: saleBase(h, { vehicleId: 'v1', carNo: '冀B11111' }),
			outRows: [],
			backRows: [{ bottle_no: '101', gross: 140, tare: 124, net: 16, weight_source: 'ble_scale', scale_device_id: 'BLE-V1' }],
			depositRows: [],
			ignore_bottle_flow_warning: true
		}
	})
	assert.equal(saleBack.code, 0, saleBack.msg)
	assert.equal(h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').state, STATES.ON_TRUCK_EMPTY)

	// Direct on-truck resale of returned bottle (140 kg) to customer c2 on SAME truck v1 in ENFORCED mode!
	const resale = await h.sale.main({
		action: 'createV2',
		token: 'tok-admin',
		data: {
			base: saleBase(h, { customerId: 'c2', customerName: '乙客户', vehicleId: 'v1', carNo: '冀B11111' }),
			outRows: [{ bottle_no: '101', gross: 139.5, tare: 124, net: 15.5, weight_source: 'ble_scale', scale_device_id: 'BLE-V1' }],
			backRows: [],
			depositRows: [],
			ignore_bottle_flow_warning: true
		}
	})
	assert.equal(resale.code, 0, resale.msg)
	const headAfterResale = h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101')
	assert.equal(headAfterResale.state, STATES.AT_CUSTOMER)
	assert.equal(headAfterResale.customer_id, 'c2')
	const closedPrior = h.table('crm_bottle_cycles').find(c => c._id === headAfterResale.last_closed_cycle_id)
	assert.equal(closedPrior.status, CYCLE_STATUS.CLOSED)
	assert.equal(closedPrior.close_reason, 'direct_resale_on_truck')
	const resaleCycle = h.table('crm_bottle_cycles').find(c => c._id === headAfterResale.active_cycle_id)
	assert.equal(resaleCycle.origin, 'direct_resale_on_truck')
	assert.equal(resaleCycle.metrics.out_loss_kg, 0.5)

	// Customer c2 returns empty to truck v1 -> non-linked vehicle unloads empty cleanly without 422 deadlock!
	const back2 = await h.sale.main({
		action: 'createV2',
		token: 'tok-admin',
		data: {
			base: saleBase(h, { customerId: 'c2', customerName: '乙客户', vehicleId: 'v1', carNo: '冀B11111' }),
			outRows: [],
			backRows: [{ bottle_no: '101', gross: 125.5, tare: 124, net: 1.5, weight_source: 'ble_scale', scale_device_id: 'BLE-V1' }],
			depositRows: [],
			ignore_bottle_flow_warning: true
		}
	})
	assert.equal(back2.code, 0, back2.msg)
	const unloadRes = await h.vehicle.main({
		action: 'cargoSubmit',
		token: 'tok-driver',
		data: { operationId: 'unload_nonfleet_01', vehicleId: 'v1', direction: 'unload', revision: 1, bottles: [{ id: 'b-101', no: '101' }] }
	})
	assert.equal(unloadRes.code, 0, unloadRes.msg)
	assert.equal(h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').state, STATES.AT_STATION_UNLOADED)
})

test('P0-06 + P0-07 + P1-10: stock bootstrap detects conflicts & M4 cutover bypasses legacy anomaly scan only for migrated post-cutoff bottles', async () => {
	const plan = replay.planStockBootstrap({
		bottles: [
			{ _id: 'b1', bottle_no: '1', tare_weight: 124, status: 'in_station', is_active: true },
			{ _id: 'b2', bottle_no: '2', tare_weight: 124, status: 'at_customer', is_active: true, current_customer_id: 'c1', current_customer_name: '甲客户' },
			{ _id: 'b3', bottle_no: '3', tare_weight: 124, status: 'at_customer', is_active: true, current_customer_id: 'c1', current_customer_name: '甲客户' }
		],
		vehicleHeads: [{ _id: 'v1', bottles: [{ id: 'b1', no: '1', kind: 'full' }, { id: 'b3', no: '3', kind: 'full' }] }],
		vehicleClaims: [{ _id: 'b1', vehicleId: 'v1', kind: 'full' }, { _id: 'b3', vehicleId: 'v1', kind: 'full' }],
		vehiclesById: new Map([['v1', { _id: 'v1', plate_no: '冀B11111' }]])
	})
	assert.equal(plan.summary.ready_count, 2)
	assert.equal(plan.summary.conflict_count, 1)
	assert.equal(plan.conflicts[0].bottle_id, 'b3')
	assert.ok(plan.conflicts[0].reasons.includes('customer_vs_truck_conflict'))
	assert.equal(plan.ready.find(r => r.bottle_id === 'b1').head.bootstrap_complete, true)
	assert.equal(plan.ready.find(r => r.bottle_id === 'b1').state, STATES.ON_TRUCK_FULL)

	const h = makeUnifiedHarness({
		policy: {
			enabled: true,
			mode: 'enforced',
			cutoff_day: '2026-01-01',
			use_cycle_head_for_reweigh_guard: true,
			bypass_legacy_anomaly_after_cutoff: true
		}
	})
	const { fillDoc } = await doReturnAndFill(h, '101', { returnGross: 125, fillGross: 190.5, opSuffix: 'm4' })
	assert.equal(h.anomalyCalls.length, 0)
	const latestFill = h.table('crm_fillings').find(f => f._id === fillDoc._id)
	assert.equal(latestFill.consistency_status, 'complete')
	assert.equal(h.table('crm_bottle_movements').filter(m => m.adjust_reason === 'filling_start_weight_loss').length, 0)
})

test('P0-08 + P1-07 + P1-09: hidden customers are excluded from dashboard/detail (no raw leak), admin reset enforces target fields, cross-car & device deduplication', async () => {
	const h = makeUnifiedHarness({ fleetTracked: false, policy: { enabled: true, mode: 'shadow' } })

	// Create sale for c-hidden, THEN hide c-hidden (exact Codex reproduction)
	const sHidden = await h.sale.main({
		action: 'createV2',
		token: 'tok-admin',
		data: {
			base: saleBase(h, { customerId: 'c-hidden', customerName: '机密客户', vehicleId: 'v1', carNo: '冀B11111' }),
			outRows: [{ bottle_no: '105', gross: 189, tare: 124, net: 65, weight_source: 'ble_scale', scale_device_id: 'BLE-H' }],
			backRows: [],
			depositRows: [],
			ignore_bottle_flow_warning: true
		}
	})
	assert.equal(sHidden.code, 0, sHidden.msg)
	h.table('crm_customers').find(c => c._id === 'c-hidden').is_hidden = true

	// Visible customer hardware BLE loop (out on v1, back on v2, same scale BLE-SHARED)
	await doReturnAndFill(h, '101', { returnGross: 125, fillGross: 190.5, opSuffix: 'p08' })
	const txBle = await h.db.startTransaction()
	await store.applyEventsInTx(txBle, [
		{
			type: EVENTS.TRUCK_LOAD, bottle_id: 'b-101', bottle_no: '101', vehicle_id: 'v1', plate: '冀B11111',
			source_type: 'vehicle_cargo', source_id: 'load_p08_101', channel: CHANNELS.PDA_CARGO, operator_id: 'u-driver', at: Date.now() - 3000
		},
		{
			type: EVENTS.SALE_OUT, bottle_id: 'b-101', bottle_no: '101', tare_weight: 124, gross_weight: 190, net_weight: 66,
			customer_id: 'c1', delivery_customer_id: 'c1', customer_name: '甲客户', vehicle_id: 'v1', plate: '冀B11111',
			channel: CHANNELS.PDA_BLE, device_id: 'BLE-SHARED', source_type: 'sale', source_id: 'sale_out_p08', business_day: h.today, at: Date.now() - 2000
		},
		{
			type: EVENTS.SALE_BACK, bottle_id: 'b-101', bottle_no: '101', tare_weight: 124, gross_weight: 126, net_weight: 2,
			customer_id: 'c1', delivery_customer_id: 'c1', customer_name: '甲客户', vehicle_id: 'v2', plate: '冀B22222',
			channel: CHANNELS.PDA_BLE, device_id: 'BLE-SHARED', source_type: 'sale', source_id: 'sale_back_p08', business_day: h.today, at: Date.now() - 1000
		},
		{
			type: EVENTS.TRUCK_UNLOAD_EMPTY, bottle_id: 'b-101', bottle_no: '101', vehicle_id: 'v2', plate: '冀B22222',
			source_type: 'vehicle_cargo', source_id: 'unload_p08_101', channel: CHANNELS.PDA_CARGO, operator_id: 'u-driver', at: Date.now() - 500
		},
		{
			type: EVENTS.RETURN_REWEIGH, bottle_id: 'b-101', bottle_no: '101', tare_weight: 124, gross_weight: 125.5, net_weight: 1.5,
			source_type: 'return_reweigh', source_id: 'rr_close_p08_101', channel: CHANNELS.PDA_BLE, device_id: 'FLOOR-1', operator_id: 'u-admin', business_day: h.today, at: Date.now()
		}
	], { command: h.db.command })
	await txBle.commit()

	const dash = await h.movement.main({
		action: 'cycleDashboardV1',
		token: 'tok-fin',
		data: { dateStart: '2026-01-01', dateEnd: '2026-12-31' }
	})
	assert.equal(dash.code, 0, dash.msg)
	assert.equal(JSON.stringify(dash.data).includes('机密客户'), false)
	assert.equal(dash.data.items.some(item => item.bottle_no === '105'), false)

	const hiddenCycle = h.table('crm_bottle_cycles').find(c => c.bottle_no === '105')
	const hiddenDetail = await h.movement.main({ action: 'cycleDetailV1', token: 'tok-fin', data: { cycleId: hiddenCycle._id } })
	assert.equal(hiddenDetail.code, 404)

	const visibleCycle = h.table('crm_bottle_cycles').find(c => c.bottle_no === '101' && c.status === CYCLE_STATUS.CLOSED)
	const visibleDetail = await h.movement.main({ action: 'cycleDetailV1', token: 'tok-fin', data: { cycleId: visibleCycle._id } })
	assert.equal(visibleDetail.code, 0)
	assert.equal(visibleDetail.data.raw, undefined)

	const v1Rank = dash.data.rankings.by_plate.find(r => r.key === '冀B11111')
	const v2Rank = dash.data.rankings.by_plate.find(r => r.key === '冀B22222')
	assert.equal(v1Rank.out_ble.net_loss_kg, 0.5)
	assert.equal(v1Rank.return_ble.count, 0)
	assert.equal(v2Rank.return_ble.net_loss_kg, 0.5)
	const devRank = dash.data.rankings.by_device.find(r => r.key === 'BLE-SHARED')
	assert.equal(devRank.cycle_count, 1)
	assert.equal(devRank.measured_count, 2)

	const badReset = await h.bottle.main({
		action: 'cycleAdminResetV1',
		token: 'tok-admin',
		data: { bottle_no: '101', target_state: STATES.AT_CUSTOMER, expected_revision: 0, reason: '盘点修正' }
	})
	assert.equal(badReset.code, 400)

	const head101BeforeReset = h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101')
	const okReset = await h.bottle.main({
		action: 'cycleAdminResetV1',
		token: 'tok-admin',
		data: { bottle_no: '101', target_state: STATES.AT_CUSTOMER, customer_id: 'c1', expected_revision: Number(head101BeforeReset?.revision || 0), reason: '盘点确认在甲客户', operation_id: 'rst_op_01' }
	})
	assert.equal(okReset.code, 0, okReset.msg)
	assert.ok(h.table('crm_operation_logs').some(l => l.action === 'bottle_cycle_admin_reset_v1' && l.detail.customer_id === 'c1'))
})

test('Historical Data Replay CLI runs shadow vs enforced simulation, compares legacy anomalies, and summarizes 4-segment loss', () => {
	const result = runHistoricalReplay({
		bottles: [
			{ _id: 'b1', bottle_no: '1', tare_weight: 124, status: 'in_station', is_active: true },
			{ _id: 'b2', bottle_no: '2', tare_weight: 124, status: 'in_station', is_active: true }
		],
		returnReweighs: [
			{ _id: 'rr1', bottle_no: '1', gross_weight: 125, tare_weight: 124, net_weight: 1, date: '2026-12-20', measured_at: T_BASE },
			{ _id: 'rr2', bottle_no: '1', gross_weight: 125.5, tare_weight: 124, net_weight: 1.5, date: '2026-12-21', measured_at: T_BASE + 8 * HOUR }
		],
		fillings: [
			{ _id: 'f1', bottle_no: '1', record_type: 'normal_fill', entry_source: 'pda_reweigh', date: '2026-12-20', weight_start: 125, weight_end: 190.5, fill_weight: 65.5, ended_at: T_BASE + HOUR },
			{ _id: 'f2', bottle_no: '2', record_type: 'normal_fill', entry_source: 'pda_reweigh', date: '2026-12-20', weight_start: 125, weight_end: 190, fill_weight: 65, ended_at: T_BASE + HOUR }
		],
		cargoBatches: [
			{ _id: 'cb1', vehicleId: 'v1', plate: '冀B11111', direction: 'load', at: T_BASE + 2 * HOUR, bottles: [{ id: 'b1', no: '1', kind: 'full', fillingId: 'f1' }] },
			{ _id: 'cb2', vehicleId: 'v1', plate: '冀B11111', direction: 'unload', at: T_BASE + 6 * HOUR, bottles: [{ id: 'b1', no: '1', kind: 'empty' }] }
		],
		sales: [
			{
				_id: 's1', biz_mode: 'bottle', date: '2026-12-20', customer_id: 'c1', customer_name: '甲客户', vehicle_id: 'v1', car_no: '冀B11111', created_at: T_BASE + 3 * HOUR,
				out_items: [{ bottle_no: '1', gross: 190, tare: 124, net: 66, weight_source: 'ble_scale', scale_device_id: 'D1', weight_sampled_at: T_BASE + 3 * HOUR }],
				back_items: []
			},
			{
				_id: 's2', biz_mode: 'bottle', date: '2026-12-20', customer_id: 'c1', customer_name: '甲客户', vehicle_id: 'v1', car_no: '冀B11111', created_at: T_BASE + 5 * HOUR,
				out_items: [],
				back_items: [{ bottle_no: '1', gross: 126, tare: 124, net: 2, weight_source: 'ble_scale', scale_device_id: 'D1', weight_sampled_at: T_BASE + 5 * HOUR }]
			}
		],
		anomalies: [
			{ _id: 'a2', bottle_no: '2', status: 'open', anomaly_type: 'missing_return' }
		]
	})

	assert.equal(result.overview.active_bottle_count, 2)
	assert.equal(result.overview.enforced_pass_bottles, 1)
	assert.equal(result.overview.enforced_fail_bottles, 1)
	assert.equal(result.overview.enforced_pass_rate_pct, 50)
	assert.equal(result.legacy_comparison.both_flagged, 1)
	assert.equal(result.loss_summary.segments.out_loss.measured_ble.net_loss_kg, 0.5)
	assert.equal(result.loss_summary.segments.return_loss.measured_customer_ble.net_loss_kg, 0.5)
})


test('Codex R2 Blocker 1: rebuildBottleCycleInTx finds bottle sale at row #1,001 without truncating or deleting valid head', async () => {
	const h = makeUnifiedHarness({ fleetTracked: false, policy: { enabled: true, mode: 'shadow' } })
	// Seed 1,000 unrelated bottle sales BEFORE target bottle 101's sale (#1,001)
	const salesTable = h.table('crm_sale_records')
	for (let i = 0; i < 1000; i += 1) {
		salesTable.push({
			_id: `sale_noise_${String(i).padStart(4, '0')}`,
			biz_mode: 'bottle',
			date: '2026-12-01',
			customer_id: 'c1',
			customer_name: '甲客户',
			created_at: T_BASE + i,
			out_items: [{ bottle_no: '999', gross: 188, tare: 124, net: 64 }],
			back_items: []
		})
	}
	salesTable.push({
		_id: 'sale_target_1001',
		biz_mode: 'bottle',
		date: '2026-12-21',
		customer_id: 'c1',
		customer_name: '甲客户',
		created_at: T_BASE + 50000,
		out_items: [{ bottle_id: 'b-101', bottle_no: '101', gross: 190, tare: 124, net: 66 }],
		back_items: []
	})

	const tx = await h.db.startTransaction()
	const res = await replay.rebuildBottleCycleInTx(tx, h.db.command, { _id: 'b-101', bottle_no: '101', tare_weight: 124 })
	await tx.commit()

	assert.equal(res.ok, true)
	assert.equal(res.eventCount, 1)
	assert.equal(res.head.state, STATES.AT_CUSTOMER)
	assert.equal(h.table('crm_bottle_cycle_heads').length, 1)
})

test('Codex R2 Blockers 2 & 3: 12-18 retroactive unload, 12-21 retroactive sale-linked load, deferred auto-unload dedup, and admin_reset anchor preservation', async () => {
	const bottle = { _id: 'b-101', bottle_no: '101', tare_weight: 124 }

	// 1) 12-18: sale_back -> return_reweigh -> web_manual unload 1 hour later -> must remain AT_STATION_WEIGHED_EMPTY
	const ev1218 = replay.extractBottleTimelineEvents({
		bottle,
		sales: [{
			_id: 's_1217', biz_mode: 'bottle', date: '2026-12-17', customer_id: 'c1', customer_name: '甲客户', vehicle_id: 'v1', car_no: '冀B11111',
			created_at: T_BASE,
			out_items: [],
			back_items: [{ bottle_no: '101', gross: 124, tare: 124, net: 0, weight_source: 'ble_scale', weight_sampled_at: T_BASE }]
		}],
		returnReweighs: [{
			_id: 'rr_1218', bottle_no: '101', gross_weight: 124, tare_weight: 124, net_weight: 0, date: '2026-12-18', measured_at: T_BASE + 2 * HOUR
		}],
		cargoBatches: [{
			_id: 'cb_1218_web', vehicleId: 'v1', plate: '冀B11111', direction: 'unload', actorId: 'approved-station-backfill',
			at: T_BASE + 3 * HOUR, bottles: [{ id: 'b-101', no: '101', kind: 'empty' }]
		}]
	})
	const rep1218 = replay.replayBottleTimeline({ events: ev1218, policy: { mode: 'shadow' } })
	assert.equal(rep1218.head.state, STATES.AT_STATION_WEIGHED_EMPTY)
	const closedPrev = rep1218.cycles.find(c => c._id === rep1218.head.last_closed_cycle_id)
	assert.equal(closedPrev.unload?.retroactive_web_backfill, true)

	// 2) 12-21: sale_out at T+2h, retroactive sale-linked load backfill at T+5h with sourceSaleId -> replay puts load BEFORE sale_out -> AT_CUSTOMER!
	const ev1221 = replay.extractBottleTimelineEvents({
		bottle,
		returnReweighs: [{ _id: 'rr_21', bottle_no: '101', gross_weight: 125, tare_weight: 124, net_weight: 1, date: '2026-12-21', measured_at: T_BASE }],
		fillings: [{ _id: 'f_21', bottle_no: '101', record_type: 'normal_fill', entry_source: 'pda_reweigh', date: '2026-12-21', weight_start: 125, weight_end: 190, fill_weight: 65, ended_at: T_BASE + HOUR }],
		sales: [{
			_id: 's_21', biz_mode: 'bottle', date: '2026-12-21', customer_id: 'c1', customer_name: '甲客户', vehicle_id: 'v1', car_no: '冀B11111',
			created_at: T_BASE + 2 * HOUR,
			out_items: [{ bottle_no: '101', gross: 190, tare: 124, net: 66, weight_source: 'ble_scale', weight_sampled_at: T_BASE + 2 * HOUR }],
			back_items: []
		}],
		cargoBatches: [{
			_id: 'cb_21_backfill_load', vehicleId: 'v1', plate: '冀B11111', direction: 'load', sourceSaleId: 's_21', actorId: 'approved-station-backfill',
			at: T_BASE + 5 * HOUR, bottles: [{ id: 'b-101', no: '101', kind: 'full', fillingId: 'f_21' }]
		}]
	})
	const rep1221 = replay.replayBottleTimeline({ events: ev1221, policy: { mode: 'enforced' } })
	assert.equal(rep1221.ok, true)
	assert.equal(rep1221.head.state, STATES.AT_CUSTOMER)

	// 3) Deferred back-weigh + auto-unload cargo batch (source: 'deferred_back_weigh') deduplicates cleanly in enforced mode!
	const evDef = replay.extractBottleTimelineEvents({
		bottle,
		sales: [{
			_id: 's_def', biz_mode: 'bottle', date: '2026-12-21', customer_id: 'c1', customer_name: '甲客户', vehicle_id: 'v1', car_no: '冀B11111',
			created_at: T_BASE,
			out_items: [],
			back_items: [{
				bottle_no: '101', deferred_back_weigh: true, weight_source: 'deferred_back_scan', weight_sampled_at: T_BASE,
				station_back_gross: 126.5, station_back_net: 2.5, station_back_weighed_at: T_BASE + HOUR, station_back_operation_id: 'def_op_1'
			}]
		}],
		cargoBatches: [{
			_id: 'cb_def_auto_unload', vehicleId: 'v1', plate: '冀B11111', direction: 'unload', source: 'deferred_back_weigh', sourceSaleId: 's_def',
			at: T_BASE + HOUR, bottles: [{ id: 'b-101', no: '101', kind: 'empty' }]
		}]
	})
	assert.equal(evDef.filter(e => e.type === EVENTS.TRUCK_UNLOAD_EMPTY).length, 0)
	const repDef = replay.replayBottleTimeline({ events: evDef, policy: { mode: 'enforced' } })
	assert.equal(repDef.ok, true)
	assert.equal(repDef.head.state, STATES.AT_STATION_UNLOADED)
})

test('Codex R2 Blocker 4: removeV1 rolls back filling, bottle movement, gas inventory, and cycle atomically when replay fails', async () => {
	const h = makeUnifiedHarness({ fleetTracked: false, policy: { enabled: true, mode: 'shadow' } })
	const { fillDoc } = await doReturnAndFill(h, '101', { returnGross: 125, fillGross: 190.5, opSuffix: 'atom4' })
	assert.equal(h.table('crm_fillings').length, 1)
	assert.ok(h.table('crm_bottle_movements').length >= 1)
	assert.ok(h.table('crm_gas_inventory_movements').length >= 1)

	// Inject failure on reading cargo batches inside rebuildBottleCycleInTx
	const origStartTx = h.db.startTransaction.bind(h.db)
	h.db.startTransaction = async () => {
		const tx = await origStartTx()
		const origCol = tx.collection.bind(tx)
		tx.collection = name => {
			if (name === 'crm_vehicle_cargo_batches') {
				return { where: () => ({ orderBy: () => ({ limit: () => ({ get: async () => { throw new Error('injected batch read failure') } }) }) }) }
			}
			return origCol(name)
		}
		return tx
	}

	await assert.rejects(
		() => h.filling.main({ action: 'removeV1', token: 'tok-admin', data: { _id: fillDoc._id } }),
		/injected batch read failure/
	)
	// Restore and verify ZERO partial deletions occurred!
	h.db.startTransaction = origStartTx
	assert.equal(h.table('crm_fillings').length, 1)
	assert.ok(h.table('crm_bottle_movements').length >= 1)
	assert.ok(h.table('crm_gas_inventory_movements').length >= 1)
	assert.equal(h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').state, STATES.AT_STATION_FULL)
})

test('Codex R2 Blocker 5: cross-truck direct resale is rejected even on web_manual AND upstream return weight edit propagates to resale cycle', async () => {
	const h = makeUnifiedHarness({ fleetTracked: false, policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-01-01' } })
	await doReturnAndFill(h, '101', { returnGross: 125, fillGross: 190.5, opSuffix: 'b5' })
	await h.vehicle.main({
		action: 'cargoSubmit', token: 'tok-driver',
		data: { operationId: 'load_b5_01', vehicleId: 'v1', direction: 'load', revision: 0, bottles: [{ id: 'b-101', no: '101' }] }
	})
	await h.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})
	const backSale = await h.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [], backRows: [{ bottle_no: '101', gross: 140, tare: 124, net: 16 }], depositRows: [], ignore_bottle_flow_warning: true }
	})
	assert.equal(backSale.code, 0, backSale.msg)

	// 5.1: Cross-truck resale on v2 (web_manual) MUST be rejected with 422!
	const badCross = await h.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h, { customerId: 'c2', customerName: '乙客户', vehicleId: 'v2', carNo: '冀B22222' }), outRows: [{ bottle_no: '101', gross: 139.5, tare: 124, net: 15.5 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})
	assert.equal(badCross.code, 422)
	assert.match(badCross.msg, /跨车直接转售/)

	// Same-truck resale on v1 succeeds (out_loss = 140 - 139.5 = 0.5)
	const okResale = await h.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h, { customerId: 'c2', customerName: '乙客户', vehicleId: 'v1', carNo: '冀B11111' }), outRows: [{ bottle_no: '101', gross: 139.5, tare: 124, net: 15.5 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})
	assert.equal(okResale.code, 0, okResale.msg)
	const headResale = h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101')
	assert.equal(h.table('crm_bottle_cycles').find(c => c._id === headResale.active_cycle_id).metrics.out_loss_kg, 0.5)

	// 5.2: Edit upstream customer甲 return gross 140 -> 141 -> resale cycle automatically updates previous_back_gross=141, out_loss_kg=1.5!
	const backDoc = h.table('crm_sale_records').find(r => r._id === backSale.data._id)
	backDoc.offset_sync_status = 'synced'
	backDoc.offset_sync_revision = ''
	const editBack = await h.sale.main({
		action: 'updateV2', token: 'tok-admin',
		data: {
			recordId: backSale.data._id,
			payload: { base: saleBase(h, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [], backRows: [{ bottle_no: '101', gross: 141, tare: 124, net: 17 }], depositRows: [], ignore_bottle_flow_warning: true }
		}
	})
	assert.equal(editBack.code, 0, editBack.msg)
	const updatedResaleCycle = h.table('crm_bottle_cycles').find(c => c._id === headResale.active_cycle_id)
	assert.equal(updatedResaleCycle.direct_resale_from.previous_back_gross, 141)
	assert.equal(updatedResaleCycle.metrics.out_loss_kg, 1.5)
	assert.equal(updatedResaleCycle.metrics.out_loss_quality, core.OUT_LOSS_QUALITY.WEB_MANUAL)
})

test('Codex R2 Blockers 6 & 8: consumed old filling is NOT misclassified as AT_STATION_FULL, cycleBootstrapRunV1 commits idempotently, per-bottle enforced skips unbootstrapped, and ID-only edit is rejected', async () => {
	// 6.1: Bottle with consumed historical filling + subsequent sale -> AT_STATION_UNLOADED (NOT AT_STATION_FULL!)
	const plan = replay.planStockBootstrap({
		bottles: [{ _id: 'b-old', bottle_no: '88', tare_weight: 124, status: 'in_station', is_active: true }],
		returnHeads: [{ _id: 'ret_88', bottle_no: '88', record_id: 'rr-old', consumed_filling_id: 'fill-old' }],
		fillings: [{ _id: 'fill-old', bottle_no: '88', record_type: 'normal_fill', date: '2026-12-10', ended_at: T_BASE }],
		sales: [{ _id: 'sale-after', biz_mode: 'bottle', date: '2026-12-11', created_at: T_BASE + HOUR, out_items: [{ bottle_no: '88', gross: 190 }], back_items: [{ bottle_no: '88', gross: 125 }] }]
	})
	assert.equal(plan.ready[0].state, STATES.AT_STATION_UNLOADED)

	// 6.2 + 6.3: cycleBootstrapRunV1 preview + commit + idempotent rerun, and per-bottle enforced gating
	const h = makeUnifiedHarness({
		fleetTracked: false,
		policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-12-20', use_cycle_head_for_reweigh_guard: true, bypass_legacy_anomaly_after_cutoff: false }
	})
	// Unbootstrapped bottle 103 hitting truck_load is NOT hard-blocked when cutoff_day phased mode is active (runs in shadow)
	const unbootTx = await h.db.startTransaction()
	const unbootRes = await store.applyEventInTx(unbootTx, {
		type: EVENTS.TRUCK_LOAD, bottle_id: 'b-103', bottle_no: '103', vehicle_id: 'v1', plate: '冀B11111',
		source_type: 'vehicle_cargo', source_id: 'load_unboot_103', channel: CHANNELS.PDA_CARGO, at: Date.now()
	}, { command: h.db.command })
	await unbootTx.commit()
	assert.equal(unbootRes.mode, 'shadow')

	// Superadmin runs cycleBootstrapRunV1 dry_run then real commit
	const dry = await h.bottle.main({ action: 'cycleBootstrapRunV1', token: 'tok-admin', data: { dry_run: true } })
	assert.equal(dry.code, 0, dry.msg)
	assert.equal(dry.data.summary.ready_count, 3)

	const commitBoot = await h.bottle.main({ action: 'cycleBootstrapRunV1', token: 'tok-admin', data: { dry_run: false } })
	assert.equal(commitBoot.code, 0, commitBoot.msg)
	assert.equal(commitBoot.data.created_count, 2) // 101 and 105 created
	assert.equal(commitBoot.data.upgraded_count, 1) // 103 unverified shadow head upgraded atomically (P0-04)
	assert.equal(commitBoot.data.skipped_count, 0)
	const rerunBoot = await h.bottle.main({ action: 'cycleBootstrapRunV1', token: 'tok-admin', data: { dry_run: false } })
	assert.equal(rerunBoot.code, 0, rerunBoot.msg)
	assert.equal(rerunBoot.data.created_count, 0)
	assert.equal(rerunBoot.data.upgraded_count, 0)
	assert.equal(rerunBoot.data.skipped_count, 3)

	// Blocker 8: Editing ONLY bottle_id to mismatched ID (same bottle_no, same weights) is rejected with 422!
	const sOk = await h.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h), outRows: [{ bottle_id: 'b-101', bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})
	assert.equal(sOk.code, 0, sOk.msg)
	const sDoc = h.table('crm_sale_records').find(r => r._id === sOk.data._id)
	sDoc.offset_sync_status = 'synced'
	sDoc.offset_sync_revision = ''
	const badIdOnly = await h.sale.main({
		action: 'updateV2', token: 'tok-admin',
		data: {
			recordId: sOk.data._id,
			payload: { base: saleBase(h), outRows: [{ bottle_id: 'b-103', bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
		}
	})
	assert.equal(badIdOnly.code, 422)
	assert.match(badIdOnly.msg, /不一致/)
	assert.equal(h.table('crm_sale_records').find(r => r._id === sOk.data._id).out_items[0].bottle_id, 'b-101')
})

test('Codex R3 P0-01: immutable anchor_snapshot cleanly rolls back deleted post-bootstrap sale_back, closed_only reset blocks resurrection, and cross-anchor deferred weigh is preserved', async () => {
	const h = makeUnifiedHarness({
		fleetTracked: false,
		policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-01-01' }
	})
	// 1. Seed bottle 101 as AT_CUSTOMER via bootstrap anchor
	const b101 = h.table('crm_bottles').find(b => b._id === 'b-101')
	b101.status = 'at_customer'
	b101.current_customer_id = 'c1'
	b101.current_customer_name = '甲客户'
	const bootRes = await h.bottle.main({ action: 'cycleBootstrapRunV1', token: 'tok-admin', data: { dry_run: false } })
	assert.equal(bootRes.code, 0, bootRes.msg)
	const anchorHead = h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101')
	assert.equal(anchorHead.state, STATES.AT_CUSTOMER)
	const anchorCycBefore = h.table('crm_bottle_cycles').find(c => c._id === anchorHead.active_cycle_id)
	assert.ok(anchorCycBefore.anchor_snapshot)

	// 2. Post-bootstrap sale_back advances anchor cycle to ON_TRUCK_EMPTY
	const backRes = await h.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [], backRows: [{ bottle_no: '101', gross: 126, tare: 124, net: 2 }], depositRows: [], ignore_bottle_flow_warning: true }
	})
	assert.equal(backRes.code, 0, backRes.msg)
	assert.equal(h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').state, STATES.ON_TRUCK_EMPTY)
	assert.ok(h.table('crm_bottle_cycles').find(c => c._id === anchorHead.active_cycle_id).sale_back)

	// 3. Delete that sale_back -> MUST cleanly restore anchor cycle back to AT_CUSTOMER with ZERO stale sale_back!
	const backSaleDoc = h.table('crm_sale_records').find(r => r._id === backRes.data._id)
	backSaleDoc.offset_sync_status = 'synced'
	backSaleDoc.offset_sync_revision = ''
	const delRes = await h.sale.main({ action: 'removeV2', token: 'tok-admin', data: { recordId: backRes.data._id } })
	assert.equal(delRes.code, 0, delRes.msg)
	const restoredHead = h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101')
	const restoredCyc = h.table('crm_bottle_cycles').find(c => c._id === anchorHead.active_cycle_id)
	assert.equal(restoredHead.state, STATES.AT_CUSTOMER)
	assert.equal(restoredHead.customer_id, 'c1')
	assert.equal(restoredCyc.sale_back, null)

	// 4. admin_reset(closed_only) creates an explicit admin_closed_only anchor -> replay MUST NOT resurrect pre-reset sales!
	const closeOnlyRes = await h.bottle.main({
		action: 'cycleAdminResetV1', token: 'tok-admin',
		data: { bottle_no: '101', target_state: '', expected_revision: Number(restoredHead.revision || 0), reason: '报废下线', operation_id: 'reset_closed_only_r3' }
	})
	assert.equal(closeOnlyRes.code, 0, closeOnlyRes.msg)
	const closedHead = h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101')
	assert.equal(closedHead.state, '')
	assert.equal(closedHead.active_cycle_id, '')
	const txRep = await h.db.startTransaction()
	const rep = await replay.rebuildBottleCycleInTx(txRep, h.db.command, b101)
	await txRep.commit()
	assert.equal(rep.head.state, '')
	assert.equal(rep.head.active_cycle_id, '')

	// 5. Cross-anchor DEFERRED_BACK_WEIGH: sale baseAt < sinceAt, station_back_weighed_at >= sinceAt -> MUST NOT be dropped!
	const crossEvents = replay.extractBottleTimelineEvents({
		bottle: { _id: 'b-cross', bottle_no: '201', tare_weight: 124 },
		sales: [{
			_id: 'sale-pre-anchor',
			biz_mode: 'bottle',
			date: '2026-12-10',
			created_at: T_BASE,
			customer_id: 'c1',
			vehicle_id: 'v1',
			car_no: '冀B11111',
			out_items: [],
			back_items: [{
				bottle_no: '201',
				deferred_back_weigh: true,
				weight_source: 'deferred_back_scan',
				station_back_gross: 127.5,
				station_back_net: 3.5,
				station_back_weighed_at: T_BASE + 5 * HOUR,
				station_back_operation_id: 'def_op_201'
			}]
		}],
		cargoBatches: [{
			_id: 'batch-def-201',
			direction: 'unload',
			source: 'deferred_back_weigh',
			sourceSaleId: 'sale-pre-anchor',
			vehicleId: 'v1',
			plate: '冀B11111',
			at: T_BASE + 5 * HOUR,
			bottles: [{ id: 'b-cross', no: '201', kind: 'empty' }]
		}],
		sinceAt: T_BASE + 2 * HOUR
	})
	assert.equal(crossEvents.length, 1)
	assert.equal(crossEvents[0].type, EVENTS.DEFERRED_BACK_WEIGH)
	assert.equal(crossEvents[0].gross_weight, 127.5)
})

test('Codex R3 P0-02: enforced updateV2 editing direct resale vehicle v1 -> v2 AND web_manual cross-truck SALE_OUT on ON_TRUCK_FULL are rejected 422 and rolled back', async () => {
	const h = makeUnifiedHarness({
		fleetTracked: false,
		policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-01-01' }
	})
	await doReturnAndFill(h, '101', { returnGross: 125, fillGross: 190.5, opSuffix: 'p02' })
	const loadP02 = await h.vehicle.main({
		action: 'cargoSubmit', token: 'tok-driver',
		data: { operationId: 'cargo_load_p02_0001', vehicleId: 'v1', direction: 'load', revision: 0, bottles: [{ id: 'b-101', no: '101' }] }
	})
	assert.equal(loadP02.code, 0, loadP02.msg)
	// Web manual cross-truck SALE_OUT while ON_TRUCK_FULL on v1 -> 422 rejected!
	const crossFullOut = await h.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h, { vehicleId: 'v2', carNo: '冀B22222' }), outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})
	assert.equal(crossFullOut.code, 422)
	assert.match(crossFullOut.msg, /不一致/)

	// Normal v1 out -> v1 back -> v1 direct resale (ensure distinct physical timestamps across sequential sales)
	const waitTick = () => new Promise(r => setTimeout(r, 3))
	assert.equal((await h.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})).code, 0)
	await waitTick()
	assert.equal((await h.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [], backRows: [{ bottle_no: '101', gross: 140, tare: 124, net: 16 }], depositRows: [], ignore_bottle_flow_warning: true }
	})).code, 0)
	await waitTick()
	const resale = await h.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h, { customerId: 'c2', customerName: '乙客户', vehicleId: 'v1', carNo: '冀B11111' }), outRows: [{ bottle_no: '101', gross: 139.5, tare: 124, net: 15.5 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})
	assert.equal(resale.code, 0, resale.msg)

	// Now edit resale vehicle v1 -> v2 via updateV2 -> enforced replay MUST reject 422 and keep v1 intact!
	const resaleDoc = h.table('crm_sale_records').find(r => r._id === resale.data._id)
	resaleDoc.offset_sync_status = 'synced'
	resaleDoc.offset_sync_revision = ''
	const changeVehicle = () => h.sale.main({
		action: 'updateV2', token: 'tok-admin',
		data: {
			recordId: resale.data._id,
			ignore_bottle_flow_warning: true,
			payload: { base: saleBase(h, { customerId: 'c2', customerName: '乙客户', vehicleId: 'v2', carNo: '冀B22222' }), outRows: [{ bottle_no: '101', gross: 139.5, tare: 124, net: 15.5 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
		}
	})
	const badVehicleEdit = await changeVehicle()
	assert.equal(badVehicleEdit.code, 422)
	assert.match(badVehicleEdit.msg, /跨车直接转售/)
	h.table('crm_bottle_cycle_config')[0].enabled = false
	assert.equal((await changeVehicle()).code, 422)
	assert.equal(h.table('crm_sale_records').find(r => r._id === resale.data._id).vehicle_id, 'v1')
})

test('Codex R3 P0-03: removeV2 durable delete task resumes cleanly after post-commit movements.remove failure (zero orphan movements)', async () => {
	let failMovementsRemoveOnce = false
	const h = makeUnifiedHarness({
		fleetTracked: false,
		policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-01-01' },
		beforeLoadDb: db => {
			const origCollection = db.collection.bind(db)
			db.collection = name => {
				const col = origCollection(name)
				if (name !== 'crm_bottle_movements') return col
				const origWhere = col.where.bind(col)
				col.where = cond => {
					const q = origWhere(cond)
					const origRemove = q.remove.bind(q)
					q.remove = async () => {
						if (failMovementsRemoveOnce) {
							failMovementsRemoveOnce = false
							throw new Error('injected movements.remove network failure')
						}
						return origRemove()
					}
					return q
				}
				return col
			}
		}
	})
	await doReturnAndFill(h, '101', { returnGross: 125, fillGross: 190.5, opSuffix: 'p03' })
	const loadP03 = await h.vehicle.main({
		action: 'cargoSubmit', token: 'tok-driver',
		data: { operationId: 'cargo_load_p03_0001', vehicleId: 'v1', direction: 'load', revision: 0, bottles: [{ id: 'b-101', no: '101' }] }
	})
	assert.equal(loadP03.code, 0, loadP03.msg)
	const saleRes = await h.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})
	assert.equal(saleRes.code, 0, saleRes.msg)
	const saleId = saleRes.data._id
	const saleDocR5 = h.table('crm_sale_records').find(r => r._id === saleId)
	saleDocR5.offset_sync_status = 'synced'
	saleDocR5.offset_sync_revision = ''
	const saleDocForDel = h.table('crm_sale_records').find(r => r._id === saleId)
	saleDocForDel.offset_sync_status = 'synced'
	saleDocForDel.offset_sync_revision = ''
	assert.ok(h.table('crm_bottle_movements').some(m => m.source_id === saleId))

	// Inject transient failure on movements.where(...).remove() after atomic source+cycle delete commits!
	failMovementsRemoveOnce = true

	await assert.rejects(
		() => h.sale.main({ action: 'removeV2', token: 'tok-admin', data: { recordId: saleId } }),
		/injected movements\.remove/
	)
	// Source sale is deleted, bottle cycle rolled back to ON_TRUCK_FULL, durable task is pending, orphan movement still exists
	assert.equal(h.table('crm_sale_records').find(r => r._id === saleId), undefined)
	assert.equal(h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').state, STATES.ON_TRUCK_FULL)
	assert.equal(h.table('crm_sale_delete_tasks').find(t => t._id === `del_${saleId}`).status, 'pending')
	assert.ok(h.table('crm_bottle_movements').some(m => m.source_id === saleId))

	// Retry removeV2 -> resumes durable task instead of returning 404, removes all orphan movements, marks task complete!
	const retryRes = await h.sale.main({ action: 'removeV2', token: 'tok-admin', data: { recordId: saleId } })
	assert.equal(retryRes.code, 0, retryRes.msg)
	assert.equal(retryRes.data.resumed, true)
	assert.equal(h.table('crm_bottle_movements').filter(m => m.source_id === saleId).length, 0)
	assert.equal(h.table('crm_sale_delete_tasks').find(t => t._id === `del_${saleId}`).status, 'complete')
})

test('Codex R3 P0-04 + P0-05 + 12-18 missed unload rule: bottleKinds empty unload bootstrap, enforced requires cutoff_day, RETURN_REWEIGH from ON_TRUCK_EMPTY succeeds with dispatch alert + retroactive backfill merge', async () => {
	// 1. P0-04: planStockBootstrap reads batch.bottleKinds[bottleId] === 'empty' (non-pilot unload) -> AT_STATION_UNLOADED (NOT AT_STATION_FULL)
	const plan = replay.planStockBootstrap({
		bottles: [
			{ _id: 'b-np', bottle_no: '90', tare_weight: 124, status: 'filled', is_active: true },
			{ _id: 'b-conf', bottle_no: '91', tare_weight: 124, status: 'at_customer', current_customer_id: 'c1', is_active: true }
		],
		fillings: [{ _id: 'fill-np', bottle_no: '90', record_type: 'normal_fill', date: '2026-12-10', ended_at: T_BASE }],
		cargoBatches: [{
			_id: 'unload-np',
			direction: 'unload',
			vehicleId: 'v1',
			plate: '冀B11111',
			at: T_BASE + 2 * HOUR,
			bottles: [{ id: 'b-np', no: '90' }],
			bottleKinds: { 'b-np': 'empty' }
		}],
		sales: [{
			_id: 'sale-conf-91',
			biz_mode: 'bottle',
			date: '2026-12-11',
			created_at: T_BASE + HOUR,
			customer_id: 'c1',
			vehicle_id: 'v1',
			car_no: '冀B11111',
			out_items: [],
			back_items: [{ bottle_no: '91', deferred_back_weigh: true }]
		}]
	})
	assert.equal(plan.ready.find(r => r.bottle_id === 'b-np').state, STATES.AT_STATION_UNLOADED)
	assert.ok(plan.conflicts.some(c => c.bottle_id === 'b-conf' && c.reasons.includes('customer_vs_deferred_conflict')))

	// 2. P0-05: updatePolicyInTx rejects mode='enforced' without cutoff_day
	const h = makeUnifiedHarness({ fleetTracked: false, policy: { enabled: true, mode: 'shadow', cutoff_day: '' } })
	const badPol = await h.bottle.main({
		action: 'cyclePolicyUpdateV1', token: 'tok-admin',
		data: { mode: 'enforced', reason: '试图无切点开强制' }
	})
	assert.equal(badPol.code, 400)

	// Enable enforced with valid cutoff_day
	const okPol = await h.bottle.main({
		action: 'cyclePolicyUpdateV1', token: 'tok-admin',
		data: { mode: 'enforced', cutoff_day: '2026-01-01', reason: '带切点开强制' }
	})
	assert.equal(okPol.code, 0, okPol.msg)

	// 3. 12-18 missed unload scan rule: bottle reaches ON_TRUCK_EMPTY -> driver forgets unload -> floor scale RETURN_REWEIGH accepts immediately in enforced & records missed_truck_unload_scan!
	await doReturnAndFill(h, '101', { returnGross: 125, fillGross: 190.5, opSuffix: '1218a' })
	await h.vehicle.main({
		action: 'cargoSubmit', token: 'tok-driver',
		data: { operationId: 'load_1218_01', vehicleId: 'v1', direction: 'load', revision: 0, bottles: [{ id: 'b-101', no: '101' }] }
	})
	await h.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})
	await h.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [], backRows: [{ bottle_no: '101', gross: 126.5, tare: 124, net: 2.5 }], depositRows: [], ignore_bottle_flow_warning: true }
	})
	assert.equal(h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').state, STATES.ON_TRUCK_EMPTY)

	// Floor scale directly weighs bottle 101 without waiting for truck unload scan!
	const { saved: rr2 } = await doReturnReweigh(h, '101', 126.0, { roundId: 'rnd_m4_1218a_0001', opId: 'op_rr_1218_missed_02' })
	assert.equal(rr2.code, 0, rr2.msg)
	const headAfterMissed = h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101')
	assert.equal(headAfterMissed.state, STATES.AT_STATION_WEIGHED_EMPTY)
	const closedMissed = h.table('crm_bottle_cycles').find(c => c._id === headAfterMissed.last_closed_cycle_id)
	assert.equal(closedMissed.status, CYCLE_STATUS.CLOSED)
	assert.equal(closedMissed.metrics.return_loss_kg, 0.5)
	assert.equal(closedMissed.unload.missed_unload_scan, true)
	assert.ok(closedMissed.transition_anomalies.some(a => a.code === 'missed_truck_unload_scan' && a.plate === '冀B11111'))

	// Dashboard summary surfaces missed_unload_scan_count & missed_unload_by_plate for vehicle dispatch!
	const dashRes = await h.movement.main({ action: 'cycleDashboardV1', token: 'tok-admin', data: { dateStart: '2026-01-01', dateEnd: '2027-01-01' } })
	assert.equal(dashRes.code, 0, dashRes.msg)
	assert.equal(dashRes.data.totals.missed_unload_scan_count, 1)
	assert.equal(dashRes.data.rankings.missed_unload_by_plate[0].plate, '冀B11111')

	// Later office computer web_manual unload merges official source_id onto that closed cycle without regressing current state!
	const txBackfill = await h.db.startTransaction()
	const bfRes = await store.applyEventInTx(txBackfill, {
		type: EVENTS.TRUCK_UNLOAD_EMPTY,
		bottle_id: 'b-101',
		bottle_no: '101',
		vehicle_id: 'v1',
		plate: '冀B11111',
		source_type: 'vehicle_cargo',
		source_id: 'web_backfill_unload_1218',
		channel: CHANNELS.WEB_MANUAL,
		at: Date.now()
	}, { command: h.db.command })
	await txBackfill.commit()
	assert.equal(bfRes.retroactiveUnload, true)
	assert.equal(h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').state, STATES.AT_STATION_WEIGHED_EMPTY)
	const reconciled = h.table('crm_bottle_cycles').find(c => c._id === closedMissed._id)
	assert.equal(reconciled.unload.source_id, 'web_backfill_unload_1218')
	assert.equal(reconciled.unload.missed_unload_scan, true)
	assert.equal(reconciled.unload.reconciled_from_return_reweigh, true)
})

test('Codex R3 P0-06 + P0-07 + P1-02: ordinary filling updateV1/batchUpdateDateV1 syncs cycle, supplement persists is_supplement, cross-cutoff cleans leftover start-loss, and non-superadmin policy view is redacted', async () => {
	const h = makeUnifiedHarness({
		fleetTracked: false,
		policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-12-20', bypass_legacy_anomaly_after_cutoff: true, use_cycle_head_for_reweigh_guard: true }
	})
	// 1. P1-02: Non-superadmin cyclePolicyGetV1 redacts updated_by / updated_by_name / reason
	const pubPol = await h.bottle.main({ action: 'cyclePolicyGetV1', token: 'tok-fin', data: {} })
	assert.equal(pubPol.code, 0, pubPol.msg)
	assert.equal(pubPol.data.mode, 'enforced')
	assert.equal(pubPol.data.updated_by, undefined)
	assert.equal(pubPol.data.reason, undefined)
	const admPol = await h.bottle.main({ action: 'cyclePolicyGetV1', token: 'tok-admin', data: {} })
	assert.equal(admPol.code, 0, admPol.msg)
	assert.ok('updated_by' in admPol.data && 'reason' in admPol.data)

	// 2. P0-06: Ordinary manual fill + supplement fill persists is_supplement=true and updateV1 syncs cycle atomically!
	await doReturnReweigh(h, '101', 125.0, { roundId: 'rnd_p06_0001', opId: 'op_rr_p06_101' })
	const f1 = await h.filling.main({
		action: 'createV1', token: 'tok-admin',
		data: { operation_id: 'op_f1_p06_000001', date: '2026-12-20', bottle_no: '101', record_type: 'normal_fill', fill_weight: 60, weight_start: 125, weight_end: 185, operator: '操作员A', ignore_bottle_flow_warning: true }
	})
	assert.equal(f1.code, 0, f1.msg)
	const f2 = await h.filling.main({
		action: 'createV1', token: 'tok-admin',
		data: { operation_id: 'op_f2_p06_000002', date: '2026-12-21', bottle_no: '101', record_type: 'normal_fill', fill_weight: 10, weight_start: 185, weight_end: 195, operator: '操作员A', ignore_bottle_flow_warning: true }
	})
	assert.equal(f2.code, 0, f2.msg)
	const f2Doc = h.table('crm_fillings').find(r => r.date === '2026-12-21' && r.bottle_no === '101')
	assert.equal(f2Doc.is_supplement, true)

	// Ordinary updateV1 changes fill_weight 10 -> 12 and weight_end 195 -> 197 -> cycle rebuilds atomically with fill_net_total_kg = 72!
	const upRes = await h.filling.main({
		action: 'updateV1', token: 'tok-admin',
		data: { _id: f2Doc._id, weight_end: 197, expected_source_version: f2Doc.source_version, ignore_bottle_flow_warning: true }
	})
	assert.equal(upRes.code, 0, upRes.msg)
	const headAfterUp = h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101')
	const cycAfterUp = h.table('crm_bottle_cycles').find(c => c._id === headAfterUp.active_cycle_id)
	assert.equal(cycAfterUp.metrics.fill_net_total_kg, 72)

	// 3. P0-07: Moving a pre-cutoff filling with an unapproved legacy filling_start_weight_loss across cutoff_day cleans up the leftover adjustment row!
	const legacyFill = {
		_id: 'fill-cross-cutoff', date: '2026-12-15', filling_time: '2026-12-15-08', bottle_no: '101',
		record_type: 'normal_fill', fill_weight: 60, weight_start: 125, weight_end: 185, source_version: 1, created_at: T_BASE, updated_at: T_BASE
	}
	h.table('crm_fillings').push(legacyFill)
	h.table('crm_gas_inventory_movements').push({ _id: 'gas-cross-cutoff', source_type: 'filling', source_id: legacyFill._id, event_day: legacyFill.date })
	h.table('crm_bottle_movements').push({
		_id: 'adj-cross-cutoff', bottle_no: '101', type: 'adjust', source_type: 'manual_fix',
		source_id: 'fill-cross-cutoff', adjust_reason: 'filling_start_weight_loss', date: '2026-12-15', loss_weight: 1.2
	})
	const batchMove = await h.filling.main({
		action: 'batchUpdateDateV1', token: 'tok-admin',
		data: { preview: false, scope_mode: 'ids', selector: { ids: ['fill-cross-cutoff'] }, new_date: '2026-12-22' }
	})
	assert.equal(batchMove.code, 0, batchMove.msg)
	assert.equal(h.table('crm_bottle_movements').filter(m => m.source_id === 'fill-cross-cutoff' && m.adjust_reason === 'filling_start_weight_loss').length, 0)
})

test('Codex R4-01: explicit cross-truck resale is rejected even in shadow AND fleet-linked sale supports atomic delete/edit reversal under enforced cutover', async () => {
	// 1. Explicit cross-truck direct resale MUST be rejected 422 even in shadow mode!
	const hs = makeUnifiedHarness({ fleetTracked: false, policy: { enabled: true, mode: 'shadow', cutoff_day: '' } })
	await doReturnAndFill(hs, '101', { returnGross: 125, fillGross: 190.5, opSuffix: 'r401s' })
	assert.equal((await hs.vehicle.main({
		action: 'cargoSubmit', token: 'tok-driver',
		data: { operationId: 'cargo_r401s_load_01', vehicleId: 'v1', direction: 'load', revision: 0, bottles: [{ id: 'b-101', no: '101' }] }
	})).code, 0)
	assert.equal((await hs.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(hs, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})).code, 0)
	assert.equal((await hs.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(hs, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [], backRows: [{ bottle_no: '101', gross: 140, tare: 124, net: 16 }], depositRows: [], ignore_bottle_flow_warning: true }
	})).code, 0)
	const badShadowCross = await hs.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(hs, { customerId: 'c2', customerName: '乙客户', vehicleId: 'v2', carNo: '冀B22222' }), outRows: [{ bottle_no: '101', gross: 139.5, tare: 124, net: 15.5 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})
	assert.equal(badShadowCross.code, 422)
	assert.match(badShadowCross.msg, /跨车直接转售/)

	// 2. Fleet-tracked vehicle sale delete under enforced cutover reverses vehicle cargo + bottle cycle atomically!
	const hf = makeUnifiedHarness({ fleetTracked: true, policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-01-01' } })
	await doReturnAndFill(hf, '101', { returnGross: 125, fillGross: 190.5, opSuffix: 'r401f' })
	assert.equal((await hf.vehicle.main({
		action: 'cargoSubmit', token: 'tok-driver',
		data: { operationId: 'cargo_r401f_load_01', vehicleId: 'v1', direction: 'load', revision: 0, bottles: [{ id: 'b-101', no: '101' }] }
	})).code, 0)
	const linkedSale = await hf.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(hf, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})
	assert.equal(linkedSale.code, 0, linkedSale.msg)
	assert.equal(hf.table('crm_vehicle_cargo_heads').find(x => x._id === 'v1').bottles.length, 0)
	const saleDoc = hf.table('crm_sale_records').find(r => r._id === linkedSale.data._id)
	saleDoc.offset_sync_status = 'synced'
	saleDoc.offset_sync_revision = ''
	const delLinked = await hf.sale.main({ action: 'removeV2', token: 'tok-admin', data: { recordId: linkedSale.data._id } })
	assert.equal(delLinked.code, 0, delLinked.msg)
	// Vehicle v1 onboard & claim restored to full bottle 101 AND bottle cycle restored to ON_TRUCK_FULL!
	assert.equal(hf.table('crm_vehicle_cargo_heads').find(x => x._id === 'v1').bottles.length, 1)
	assert.equal(hf.table('crm_vehicle_cargo_bottles').find(x => x._id === 'b-101').vehicleId, 'v1')
	assert.equal(hf.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').state, STATES.ON_TRUCK_FULL)
})

test('Codex R4-02: end-to-end 12-18 missed unload via real cargoWebBackfill works on ordinary truck AND allows fleet fill-before-backfill then reload', async () => {
	// Case 1: Ordinary non-fleet truck (onboard head still has kind='full') -> missed unload -> floor scale -> cargoWebBackfill unload succeeds!
	const h1 = makeUnifiedHarness({ fleetTracked: false, policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-01-01' } })
	await doReturnAndFill(h1, '101', { returnGross: 125, fillGross: 190.5, opSuffix: 'r402a' })
	assert.equal((await h1.vehicle.main({
		action: 'cargoSubmit', token: 'tok-driver',
		data: { operationId: 'cargo_r402a_load_01', vehicleId: 'v1', direction: 'load', revision: 0, bottles: [{ id: 'b-101', no: '101' }] }
	})).code, 0)
	assert.equal((await h1.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h1, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})).code, 0)
	assert.equal((await h1.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h1, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [], backRows: [{ bottle_no: '101', gross: 126.5, tare: 124, net: 2.5 }], depositRows: [], ignore_bottle_flow_warning: true }
	})).code, 0)
	// Floor scale takes missed-unload empty bottle directly
	await doReturnReweigh(h1, '101', 126.0, { roundId: 'rnd_m4_r402a_0001', opId: 'op_rr_r402a_missed' })
	assert.ok(h1.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').pending_missed_unload)
	// Office web cargo backfill preview & submit MUST succeed even though ordinary truck head still said kind='full'!
	const prevOrd = await h1.vehicle.main({
		action: 'cargoWebBackfillPreview', token: 'tok-admin',
		data: { vehicleId: 'v1', direction: 'unload', bottleNos: ['101'] }
	})
	assert.equal(prevOrd.code, 0, prevOrd.msg)
	assert.equal(prevOrd.data.canCommit, true, JSON.stringify(prevOrd.data.blockReasons))
	const subOrd = await h1.vehicle.main({
		action: 'cargoWebBackfillSubmit', token: 'tok-admin',
		data: { vehicleId: 'v1', direction: 'unload', revision: prevOrd.data.vehicle.revision, batchId: 'web_bf_r402a_0001', bottleNos: ['101'] }
	})
	assert.equal(subOrd.code, 0, subOrd.msg)
	assert.equal(h1.table('crm_vehicle_cargo_heads').find(x => x._id === 'v1').bottles.length, 0)
	assert.equal(h1.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').pending_missed_unload, null)

	// Case 2: Fleet truck -> missed unload -> floor scale -> NEW FILLING -> retroactive cargoWebBackfill unload -> cargoWebBackfill load MUST succeed!
	const h2 = makeUnifiedHarness({ fleetTracked: true, policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-01-01' } })
	await doReturnAndFill(h2, '101', { returnGross: 125, fillGross: 190.5, opSuffix: 'r402b' })
	assert.equal((await h2.vehicle.main({
		action: 'cargoSubmit', token: 'tok-driver',
		data: { operationId: 'cargo_r402b_load_01', vehicleId: 'v1', direction: 'load', revision: 0, bottles: [{ id: 'b-101', no: '101' }] }
	})).code, 0)
	assert.equal((await h2.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h2, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})).code, 0)
	assert.equal((await h2.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h2, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [], backRows: [{ bottle_no: '101', gross: 126.5, tare: 124, net: 2.5 }], depositRows: [], ignore_bottle_flow_warning: true }
	})).code, 0)
	// Floor scale takes bottle, THEN filling operator fills it BEFORE office backfills unload!
	await doReturnReweigh(h2, '101', 126.0, { roundId: 'rnd_m4_r402b_0001', opId: 'op_rr_r402b_missed' })
	await new Promise(r => setTimeout(r, 5))
	const nextFill = await h2.filling.main({
		action: 'createV1', token: 'tok-admin',
		data: { operation_id: 'op_fill_r402b_next01', date: addDaysBjt(h2.today, 1), bottle_no: '101', record_type: 'normal_fill', fill_weight: 64, weight_start: 126, weight_end: 190, operator: '操作员A', ignore_bottle_flow_warning: true }
	})
	assert.equal(nextFill.code, 0, nextFill.msg)
	await new Promise(r => setTimeout(r, 5))
	// Office backfills missed empty unload AFTER the new filling was already created
	const prevUn = await h2.vehicle.main({ action: 'cargoWebBackfillPreview', token: 'tok-admin', data: { vehicleId: 'v1', direction: 'unload', bottleNos: ['101'] } })
	assert.equal(prevUn.data.canCommit, true, JSON.stringify(prevUn.data.blockReasons))
	const subUn = await h2.vehicle.main({ action: 'cargoWebBackfillSubmit', token: 'tok-admin', data: { vehicleId: 'v1', direction: 'unload', revision: prevUn.data.vehicle.revision, batchId: 'web_bf_r402b_un_01', bottleNos: ['101'] } })
	assert.equal(subUn.code, 0, subUn.msg)
	// Now reload onto v1 via cargoWebBackfill -> MUST succeed because unload gate used physical_arrived_at (< new filling created_at)!
	const prevRe = await h2.vehicle.main({ action: 'cargoWebBackfillPreview', token: 'tok-admin', data: { vehicleId: 'v1', direction: 'load', bottleNos: ['101'] } })
	assert.equal(prevRe.data.canCommit, true, JSON.stringify(prevRe.data.blockReasons))
	const subRe = await h2.vehicle.main({ action: 'cargoWebBackfillSubmit', token: 'tok-admin', data: { vehicleId: 'v1', direction: 'load', revision: prevRe.data.vehicle.revision, batchId: 'web_bf_r402b_ld_01', bottleNos: ['101'] } })
	assert.equal(subRe.code, 0, subRe.msg)
	assert.equal(h2.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').state, STATES.ON_TRUCK_FULL)
})

test('Codex R4-03 + R4-04 + R4-05: missing delete task collection rolls back, missing bottle archive rolls back, Alipay single-object tx doc.get works on removeV1, and filling updateV1 rolls back atomically on movement failure', async () => {
	// 1. R4-03: Missing bottle archive on tracked bottle rolls back removeV2 (no orphan head)
	const h1 = makeUnifiedHarness({ fleetTracked: false, policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-01-01' } })
	await doReturnAndFill(h1, '101', { returnGross: 125, fillGross: 190.5, opSuffix: 'r403' })
	assert.equal((await h1.vehicle.main({
		action: 'cargoSubmit', token: 'tok-driver',
		data: { operationId: 'cargo_r403_load_01', vehicleId: 'v1', direction: 'load', revision: 0, bottles: [{ id: 'b-101', no: '101' }] }
	})).code, 0)
	const s1 = await h1.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h1, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})
	const s1Doc = h1.table('crm_sale_records').find(r => r._id === s1.data._id)
	s1Doc.offset_sync_status = 'synced'
	s1Doc.offset_sync_revision = ''
	const idx101 = h1.table('crm_bottles').findIndex(b => b._id === 'b-101')
	const removedArchive = h1.table('crm_bottles').splice(idx101, 1)[0]
	const badDel = await h1.sale.main({ action: 'removeV2', token: 'tok-admin', data: { recordId: s1.data._id } })
	assert.equal(badDel.code, 409)
	assert.ok(h1.table('crm_sale_records').some(r => r._id === s1.data._id))
	h1.table('crm_bottles').push(removedArchive)

	// 2. R4-04: Alipay single-object doc.get() inside tx works for crm-filling removeV1!
	const h2 = makeUnifiedHarness({
		fleetTracked: false,
		policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-01-01' },
		beforeLoadDb: db => {
			const origTx = db.startTransaction.bind(db)
			db.startTransaction = async () => {
				const tx = await origTx()
				const origCol = tx.collection.bind(tx)
				tx.collection = name => {
					const col = origCol(name)
					if (name !== 'crm_fillings') return col
					const origDoc = col.doc.bind(col)
					col.doc = id => {
						const d = origDoc(id)
						const origGet = d.get.bind(d)
						d.get = async () => {
							const res = await origGet()
							return { ...res, data: Array.isArray(res?.data) ? (res.data[0] || null) : res?.data }
						}
						return d
					}
					return col
				}
				return tx
			}
		}
	})
	const { fillDoc: fAlipay } = await doReturnAndFill(h2, '101', { returnGross: 125, fillGross: 190.5, opSuffix: 'r404' })
	const remAlipay = await h2.filling.main({ action: 'removeV1', token: 'tok-admin', data: { _id: fAlipay._id } })
	assert.equal(remAlipay.code, 0, remAlipay.msg)
	assert.equal(h2.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').state, STATES.AT_STATION_WEIGHED_EMPTY)

	// 3. R4-05: Filling updateV1 rolls back source, gas inventory, movement, and cycle atomically if crm_bottle_movements.add fails!
	let failMovAddOnce = false
	const h3 = makeUnifiedHarness({
		fleetTracked: false,
		policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-01-01' },
		beforeLoadDb: db => {
			const origTx = db.startTransaction.bind(db)
			db.startTransaction = async () => {
				const tx = await origTx()
				const origCol = tx.collection.bind(tx)
				tx.collection = name => {
					const col = origCol(name)
					if (name !== 'crm_bottle_movements') return col
					const origAdd = col.add.bind(col)
					col.add = async doc => {
						if (failMovAddOnce) {
							failMovAddOnce = false
							throw new Error('injected movement add failure')
						}
						return origAdd(doc)
					}
					return col
				}
				return tx
			}
		}
	})
	await doReturnReweigh(h3, '101', 125, { roundId: 'rnd_r405_0001', opId: 'op_rr_r405_0001' })
	assert.equal((await h3.filling.main({
		action: 'createV1', token: 'tok-admin',
		data: { operation_id: 'op_f_r405_000001', date: '2026-12-20', bottle_no: '101', record_type: 'normal_fill', fill_weight: 60, weight_start: 125, weight_end: 185, operator: 'A', ignore_bottle_flow_warning: true }
	})).code, 0)
	const f3 = h3.table('crm_fillings').find(r => r.bottle_no === '101')
	failMovAddOnce = true
	await assert.rejects(
		() => h3.filling.main({ action: 'updateV1', token: 'tok-admin', data: { _id: f3._id, weight_end: 190, expected_source_version: f3.source_version, ignore_bottle_flow_warning: true } }),
		/injected movement add failure/
	)
	// Everything rolled back cleanly: weight_end still 185, fill movement still exists with 60 kg, cycle still 60 kg!
	assert.equal(h3.table('crm_fillings').find(r => r._id === f3._id).weight_end, 185)
	assert.equal(h3.table('crm_bottle_movements').filter(m => m.source_id === f3._id && m.type === 'fill').length, 1)
	assert.equal(h3.table('crm_bottle_cycles').find(c => c._id === h3.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').active_cycle_id).metrics.fill_net_total_kg, 60)
})

test('Codex R4-06 + R4-07 + P1-B: stale bootstrap plan skips bottle sold concurrently, ASCII cursor never skips uppercase IDs, mobileSaleEffects validates persisted cutover scope, and reset requires expected_revision', async () => {
	// 1. R4-06a: Stale bootstrap plan MUST NOT overwrite a bottle sold concurrently!
	const h = makeUnifiedHarness({ fleetTracked: false, policy: { enabled: true, mode: 'shadow', cutoff_day: '' } })
	const plan = replay.planStockBootstrap({
		bottles: h.table('crm_bottles'),
		existingHeads: h.table('crm_bottle_cycle_heads')
	})
	const item101 = plan.ready.find(r => r.bottle_id === 'b-101')
	assert.equal(item101.state, STATES.AT_STATION_UNLOADED)
	// Concurrent shadow sale sells bottle 101 to c1 BEFORE stale plan commits
	assert.equal((await h.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h), outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})).code, 0)
	const txBoot = await h.db.startTransaction()
	const bootRes = await replay.applyStockBootstrapBatchInTx(txBoot, h.db.command, [item101])
	await txBoot.commit()
	assert.equal(bootRes.upgraded.length, 0)
	assert.equal(bootRes.staleSkipped.length, 1)
	assert.equal(h.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').state, STATES.AT_CUSTOMER)

	// 2. R4-06b: ASCII cursor pagination with IDs 'B' and 'a' visits BOTH without skipping!
	const hc = makeUnifiedHarness({ fleetTracked: false, policy: { enabled: true, mode: 'shadow', cutoff_day: '' } })
	hc.table('crm_bottles').splice(0, hc.table('crm_bottles').length,
		{ _id: 'a', bottle_no: 'A1', tare_weight: 124, status: 'in_station', is_active: true },
		{ _id: 'B', bottle_no: 'B1', tare_weight: 124, status: 'in_station', is_active: true }
	)
	const w1 = await hc.bottle.main({ action: 'cycleBootstrapRunV1', token: 'tok-admin', data: { dry_run: false, max_bottles: 1 } })
	assert.equal(w1.code, 0, w1.msg)
	assert.equal(w1.data.created_count, 1)
	assert.equal(w1.data.has_more, true)
	const w2 = await hc.bottle.main({ action: 'cycleBootstrapRunV1', token: 'tok-admin', data: { dry_run: false, max_bottles: 1, cursor_bottle_id: w1.data.next_cursor_bottle_id } })
	assert.equal(w2.code, 0, w2.msg)
	assert.equal(w2.data.created_count, 1)
	assert.equal(w2.data.has_more, false)
	assert.equal(hc.table('crm_bottle_cycle_heads').length, 2)

	// 3. R4-07: mobileSaleEffects.matchesScope aligns with server-persisted cutover targets on mixed sale!
	const { matchesScope } = require('../uniCloud-alipay/cloudfunctions/common/mobileSaleEffects')
	const mixedSale = {
		_id: 'sale-mixed-1',
		out_items: [],
		back_items: [{ bottle_no: 'A' }, { bottle_no: 'B' }],
		deposit_rows: [],
		legacy_anomaly_bottle_nos: ['B'],
		legacy_start_loss_bottle_nos: ['B']
	}
	assert.equal(matchesScope('crm-filling', 'syncStartLossAdjustmentsV1', { bottle_nos: ['B'] }, mixedSale), true)
	assert.equal(matchesScope('crm-bottle-anomaly', 'touchV2', {
		bottle_nos: ['B'], truck_nos: [], batch_size: 120, max_events_per_round: 800, max_ms_per_round: 2200, max_writes_per_round: 120
	}, mixedSale), true)
	assert.equal(matchesScope('crm-filling', 'syncStartLossAdjustmentsV1', { bottle_nos: ['A', 'B'] }, mixedSale), false)

	// 4. P1-B: cycleAdminResetV1 rejects missing expected_revision with 400!
	const noRevReset = await hc.bottle.main({
		action: 'cycleAdminResetV1', token: 'tok-admin',
		data: { bottle_no: 'A1', target_state: STATES.AT_STATION_UNLOADED, reason: '缺版本测试' }
	})
	assert.equal(noRevReset.code, 400)
})

test('Codex R5-01: fleet reversal preserves continuous phoneInventory history, strictly blocks invalid swap/date/claim conflicts, preserves pilotRevision, and keeps cross-truck hard guard when disabled', async () => {
	const { phoneInventory } = require('../uniCloud-alipay/cloudfunctions/crm-vehicle/cargo')
	const T_START = Date.parse('2026-12-20T00:00:00+08:00')
	const h = makeUnifiedHarness({
		fleetTracked: true,
		policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-12-01', use_cycle_head_for_reweigh_guard: true, bypass_legacy_anomaly_after_cutoff: true }
	})
	// Set fleet start day to 2026-12-20
	h.table('crm_vehicle_cargo_pilot').find(r => r._id === 'fleet-v1').changedAt = T_START
	// Reweigh -> fill -> load 101 -> sell 101 on 2026-12-21
	await doReturnAndFill(h, '101', { returnGross: 124, fillGross: 190, opSuffix: 'r501a' })
	assert.equal((await h.vehicle.main({
		action: 'cargoSubmit', token: 'tok-driver',
		data: { vehicleId: 'v1', direction: 'load', revision: 0, operationId: 'op_ld_r501_00001', bottles: [{ id: 'b-101', no: '101' }] }
	})).code, 0)
	const saleRes = await h.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: {
			base: saleBase(h, { date: '2026-12-21', vehicleId: 'v1', carNo: '冀B11111' }),
			outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }],
			backRows: [], depositRows: [], ignore_bottle_flow_warning: true
		}
	})
	assert.equal(saleRes.code, 0, saleRes.msg)
	const saleId = saleRes.data._id
	const saleDocR5 = h.table('crm_sale_records').find(r => r._id === saleId)
	saleDocR5.offset_sync_status = 'synced'
	saleDocR5.offset_sync_revision = ''

	// 1. Swapping to unloaded bottle 102 MUST fail 422 (never silently skip!)
	const swapBad = await h.sale.main({
		action: 'updateV2', token: 'tok-admin',
		data: {
			recordId: saleId,
			payload: {
				base: saleBase(h, { date: '2026-12-21', vehicleId: 'v1', carNo: '冀B11111' }),
				outRows: [{ bottle_no: '102', gross: 190, tare: 124, net: 66 }],
				backRows: [], depositRows: [], ignore_bottle_flow_warning: true
			}
		}
	})
	assert.equal(swapBad.code, 422, swapBad.msg)
	assert.equal(h.table('crm_sale_records').find(s => s._id === saleId).out_items[0].bottle_no, '101')

	// 2. Editing sale date before fleet startDay (2026-12-19 < 2026-12-20) MUST fail 422!
	const dateBad = await h.sale.main({
		action: 'updateV2', token: 'tok-admin',
		data: {
			recordId: saleId,
			payload: {
				base: saleBase(h, { date: '2026-12-19', vehicleId: 'v1', carNo: '冀B11111' }),
				outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }],
				backRows: [], depositRows: [], ignore_bottle_flow_warning: true
			}
		}
	})
	assert.equal(dateBad.code, 422, dateBad.msg)

	// 3. Inject same-truck newer empty claim on 101 -> removeV2 MUST reject 422 (no head=full/claim=empty mismatch!)
	h.table('crm_vehicle_cargo_bottles').push({ _id: 'b-101', no: '101', vehicleId: 'v1', kind: 'empty' })
	const sameTruckConflict = await h.sale.main({ action: 'removeV2', token: 'tok-admin', data: { _id: saleId } })
	assert.equal(sameTruckConflict.code, 422, sameTruckConflict.msg)
	h.table('crm_vehicle_cargo_bottles').splice(0, h.table('crm_vehicle_cargo_bottles').length)

	// 4. Delete linked sale -> continuous sale_reversal batch appended, phoneInventory succeeds without 409!
	const delOk = await h.sale.main({ action: 'removeV2', token: 'tok-admin', data: { _id: saleId } })
	assert.equal(delOk.code, 0, delOk.msg)
	const headAfterDel = h.table('crm_vehicle_cargo_heads').find(x => x._id === 'v1')
	assert.equal(headAfterDel.revision, 3)
	assert.equal(headAfterDel.bottles.length, 1)
	assert.equal(headAfterDel.bottles[0].id, 'b-101')
	const fleetCfg = h.table('crm_vehicle_cargo_pilot').find(r => r._id === 'fleet-v1')
	const inv = await phoneInventory(h.db, 'v1', headAfterDel.revision, Date.now() + 1000, fleetCfg)
	assert.equal(inv.length, 1)
	assert.equal(inv[0].id, 'b-101')

	// 5. Active pilot vehicle (pilotRevision=1): load -> sell -> delete restores claim.pilotRevision === 1!
	const hp = makeUnifiedHarness({
		fleetTracked: false,
		policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-12-01', use_cycle_head_for_reweigh_guard: true, bypass_legacy_anomaly_after_cutoff: true }
	})
	hp.table('crm_vehicle_cargo_pilot').push({ _id: 'active', vehicleId: 'v1', plate: '冀B11111', revision: 1, changedAt: T_START, changedBy: 'u-admin' })
	await doReturnAndFill(hp, '101', { returnGross: 124, fillGross: 190, opSuffix: 'r501p' })
	assert.equal((await hp.vehicle.main({
		action: 'cargoSubmit', token: 'tok-driver',
		data: { vehicleId: 'v1', direction: 'load', revision: 0, pilotRevision: 1, operationId: 'op_ld_r501p_0001', bottles: [{ id: 'b-101', no: '101' }] }
	})).code, 0)
	const pSale = await hp.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: {
			base: saleBase(hp, { date: '2026-12-21', vehicleId: 'v1', carNo: '冀B11111' }),
			outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }],
			backRows: [], depositRows: [], ignore_bottle_flow_warning: true
		}
	})
	assert.equal(pSale.code, 0, pSale.msg)
	const pSaleDoc = hp.table('crm_sale_records').find(r => r._id === pSale.data._id)
	pSaleDoc.offset_sync_status = 'synced'
	pSaleDoc.offset_sync_revision = ''
	assert.equal((await hp.sale.main({ action: 'removeV2', token: 'tok-admin', data: { _id: pSale.data._id } })).code, 0)
	assert.equal(hp.table('crm_vehicle_cargo_bottles').find(c => c._id === 'b-101').pilotRevision, 1)

	// 6. Emergency rollback (enabled=false) STILL hard-blocks explicit cross-truck SALE_OUT!
	hp.table('crm_bottle_cycle_config').find(c => c._id === 'active').enabled = false
	const crossDisabled = await hp.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: {
			base: saleBase(hp, { date: '2026-12-21', vehicleId: 'v2', carNo: '冀B22222' }),
			outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }],
			backRows: [], depositRows: [], ignore_bottle_flow_warning: true
		}
	})
	assert.equal(crossDisabled.code, 422)
})

test('Codex R5-02: mobile cargoSubmit succeeds on ordinary & fleet 12-18 missed unload (even after fill -> reload) AND matchRetroactiveUnloadCycle never matches direct resale', async () => {
	// 1. Ordinary truck: missed empty unload -> RETURN_REWEIGH -> driver mobile cargoSubmit(unload) succeeds!
	const h1 = makeUnifiedHarness({
		fleetTracked: false,
		policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-12-01', use_cycle_head_for_reweigh_guard: true, bypass_legacy_anomaly_after_cutoff: true }
	})
	await doReturnAndFill(h1, '101', { returnGross: 124, fillGross: 190, opSuffix: 'r502a' })
	assert.equal((await h1.vehicle.main({
		action: 'cargoSubmit', token: 'tok-driver',
		data: { vehicleId: 'v1', direction: 'load', revision: 0, operationId: 'op_ld_r502_00001', bottles: [{ id: 'b-101', no: '101' }] }
	})).code, 0)
	assert.equal((await h1.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h1, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})).code, 0)
	assert.equal((await h1.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h1, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [], backRows: [{ bottle_no: '101', gross: 126.5, tare: 124, net: 2.5 }], depositRows: [], ignore_bottle_flow_warning: true }
	})).code, 0)
	await doReturnReweigh(h1, '101', 126.0, { roundId: 'rnd_m4_r502a_0001', opId: 'op_rr_r502_00002' })
	const mobUnloadOrd = await h1.vehicle.main({
		action: 'cargoSubmit', token: 'tok-driver',
		data: { vehicleId: 'v1', direction: 'unload', revision: 1, operationId: 'op_ul_r502_00001', bottles: [{ id: 'b-101', no: '101' }] }
	})
	assert.equal(mobUnloadOrd.code, 0, mobUnloadOrd.msg)
	assert.equal(h1.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').pending_missed_unload, null)

	// 2. Fleet truck: missed empty unload -> RETURN_REWEIGH -> fill -> driver mobile cargoSubmit(unload) -> next load succeeds!
	const h2 = makeUnifiedHarness({
		fleetTracked: true,
		policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-12-01', use_cycle_head_for_reweigh_guard: true, bypass_legacy_anomaly_after_cutoff: true }
	})
	await doReturnAndFill(h2, '101', { returnGross: 124, fillGross: 190, opSuffix: 'r502fa' })
	assert.equal((await h2.vehicle.main({
		action: 'cargoSubmit', token: 'tok-driver',
		data: { vehicleId: 'v1', direction: 'load', revision: 0, operationId: 'op_ld_r502f_0001', bottles: [{ id: 'b-101', no: '101' }] }
	})).code, 0)
	assert.equal((await h2.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h2, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})).code, 0)
	assert.equal((await h2.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h2, { vehicleId: 'v1', carNo: '冀B11111' }), outRows: [], backRows: [{ bottle_no: '101', gross: 126.5, tare: 124, net: 2.5 }], depositRows: [], ignore_bottle_flow_warning: true }
	})).code, 0)
	await doReturnReweigh(h2, '101', 126.0, { roundId: 'rnd_m4_r502fa_0001', opId: 'op_rr_r502fb_0001' })
	await new Promise(r => setTimeout(r, 5))
	const nextFill2 = await h2.filling.main({
		action: 'createV1', token: 'tok-admin',
		data: { operation_id: 'op_fill_r502fb_0001', date: addDaysBjt(h2.today, 1), bottle_no: '101', record_type: 'normal_fill', fill_weight: 65, weight_start: 126, weight_end: 191, operator: '操作员A', ignore_bottle_flow_warning: true }
	})
	assert.equal(nextFill2.code, 0, nextFill2.msg)
	await new Promise(r => setTimeout(r, 5))
	const revBeforeMobUnload = h2.table('crm_vehicle_cargo_heads').find(x => x._id === 'v1').revision
	const mobUnloadFleet = await h2.vehicle.main({
		action: 'cargoSubmit', token: 'tok-driver',
		data: { vehicleId: 'v1', direction: 'unload', revision: revBeforeMobUnload, operationId: 'op_ul_r502f_0001', bottles: [{ id: 'b-101', no: '101' }] }
	})
	assert.equal(mobUnloadFleet.code, 0, mobUnloadFleet.msg)
	assert.equal(h2.table('crm_bottle_cycle_heads').find(x => x.bottle_id === 'b-101').pending_missed_unload, null)
	const reloadFleet = await h2.vehicle.main({
		action: 'cargoSubmit', token: 'tok-driver',
		data: { vehicleId: 'v1', direction: 'load', revision: revBeforeMobUnload + 1, operationId: 'op_ld_r502f_0002', bottles: [{ id: 'b-101', no: '101' }] }
	})
	assert.equal(reloadFleet.code, 0, reloadFleet.msg)

	// 3. Direct resale closed cycle (no unload, no missed_truck_unload_scan) MUST NOT match retroactive unload!
	const resaleClosed = {
		_id: 'cyc_resale_1',
		status: 'closed',
		close_reason: 'direct_resale_on_truck',
		sale_back: { vehicle_id: 'v1', plate: '冀A11111' },
		unload: null,
		transition_anomalies: []
	}
	assert.equal(core.matchRetroactiveUnloadCycle(resaleClosed, { vehicle_id: 'v1', plate: '冀A11111' }), false)
})

test('Codex R5-03: unweighed deferred return always enters bootstrap conflicts, blocks RETURN_REWEIGH & resale in BOTH modes, and bootstrap catches concurrent fill without head change', async () => {
	// 1. Unweighed deferred back-weigh sale without vehicle head/claim -> conflicts=1, ready=0!
	const planDef = replay.planStockBootstrap({
		bottles: [{ _id: 'b-101', bottle_no: '101', tare_weight: 124, status: 'in_station', is_active: true }],
		sales: [{
			_id: 's-def-old',
			biz_mode: 'bottle',
			date: '2026-12-20',
			vehicle_id: 'v1',
			car_no: '冀A11111',
			customer_id: 'c1',
			out_items: [],
			back_items: [{ bottle_no: '101', deferred_back_weigh: true }],
			created_at: Date.now() - 3600000
		}]
	})
	assert.equal(planDef.ready.length, 0)
	assert.equal(planDef.conflicts.length, 1)
	assert.ok(planDef.conflicts[0].reasons.includes('pending_deferred_back_weigh'))

	// 2. Unweighed deferred return rejects RETURN_REWEIGH and direct resale SALE_OUT in BOTH shadow and enforced!
	const deferredHead = {
		_id: 'head_b-101', bottle_id: 'b-101', bottle_no: '101', state: STATES.ON_TRUCK_EMPTY,
		active_cycle_id: 'cyc_def_1', vehicle_id: 'v1', plate: '冀A11111', bootstrap_complete: true, revision: 1
	}
	const deferredCycle = {
		_id: 'cyc_def_1', bottle_id: 'b-101', bottle_no: '101', status: 'open', state: STATES.ON_TRUCK_EMPTY,
		sale_back: { source_id: 's-def', deferred: true, vehicle_id: 'v1', plate: '冀A11111' },
		deferred_back_weigh: null, fillings: [], loads: [], full_unloads: [], event_keys: []
	}
	for (const mode of ['shadow', 'enforced']) {
		const unloaded = core.transition({ ...deferredHead, state: STATES.AT_STATION_UNLOADED },
			{ ...deferredCycle, state: STATES.AT_STATION_UNLOADED }, {
				type: EVENTS.RETURN_REWEIGH, bottle_id: 'b-101', bottle_no: '101', gross_weight: 125, tare_weight: 124,
				source_type: 'return_reweigh', source_id: 'unloaded-def', at: Date.now()
			}, { enabled: true, mode, cutoff_day: '2026-12-01' })
		assert.equal(unloaded.code, 422)
		const rrRes = core.transition(deferredHead, deferredCycle, {
			type: EVENTS.RETURN_REWEIGH, bottle_id: 'b-101', bottle_no: '101', gross_weight: 125, tare_weight: 124,
			source_type: 'return_reweigh', source_id: `rr_${mode}`, at: Date.now()
		}, { enabled: true, mode, cutoff_day: '2026-12-01' })
		assert.equal(rrRes.ok, false)
		assert.equal(rrRes.code, 422)
		const resaleRes = core.transition(deferredHead, deferredCycle, {
			type: EVENTS.SALE_OUT, bottle_id: 'b-101', bottle_no: '101', gross_weight: 130, tare_weight: 124,
			customer_id: 'c2', vehicle_id: 'v1', plate: '冀A11111',
			source_type: 'sale', source_id: `rs_${mode}`, at: Date.now()
		}, { enabled: true, mode, cutoff_day: '2026-12-01' })
		assert.equal(resaleRes.ok, false)
		assert.equal(resaleRes.code, 422)
	}

	// 3. Stale bootstrap plan when bottle gets filled concurrently (without touching head revision) -> staleSkipped!
	const h = makeUnifiedHarness({ fleetTracked: false, policy: { enabled: true, mode: 'shadow', cutoff_day: '' } })
	const plan = replay.planStockBootstrap({ bottles: h.table('crm_bottles'), existingHeads: h.table('crm_bottle_cycle_heads') })
	const item101 = plan.ready.find(r => r.bottle_id === 'b-101')
	assert.equal(item101.state, STATES.AT_STATION_UNLOADED)
	// Concurrent fill mutates bottle status & inserts filling WITHOUT creating a cycle head
	h.table('crm_bottles').find(b => b._id === 'b-101').status = 'filled'
	h.table('crm_fillings').push({ _id: 'f-concurrent-1', bottle_no: '101', record_type: 'normal_fill', fill_weight: 60, weight_end: 185, created_at: Date.now() })
	const txBoot = await h.db.startTransaction()
	const bootRes = await replay.applyStockBootstrapBatchInTx(txBoot, h.db.command, [item101])
	await txBoot.commit()
	assert.equal(bootRes.created.length, 0)
	assert.equal(bootRes.staleSkipped.length, 1)
	assert.equal(bootRes.staleSkipped[0].reason, 'bottle_status_changed_since_plan')
})

test('Codex R5-04 + R5-05 + R5-06: posted voucher blocks updateV2 weight edit, strict schemas include deleting & cutover fields, and appendMobileV1 freezes cutover scope for real authorization', async () => {
	// 1. R5-04: Posted voucher blocks updateV2 weight/amount edit with 400!
	const h = makeUnifiedHarness({ fleetTracked: false })
	const createRes = await h.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: {
			base: saleBase(h, { date: '2026-12-21', unitPrice: 5 }),
			outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }],
			backRows: [], depositRows: [], ignore_bottle_flow_warning: true
		}
	})
	assert.equal(createRes.code, 0)
	const saleId = createRes.data._id
	const voucher = h.table('crm_vouchers').find(v => v.source === `sale:${saleId}`)
	assert.ok(voucher)
	const voucherAction = loadHandler('crm-voucher', h.db)
	assert.equal((await voucherAction({ action: 'postV1', token: 'tok-admin', data: { _id: voucher._id } }, {})).code, 0)
	const editPosted = await h.sale.main({
		action: 'updateV2', token: 'tok-admin',
		data: {
			recordId: saleId,
			payload: {
				base: saleBase(h, { date: '2026-12-21', unitPrice: 5 }),
				outRows: [{ bottle_no: '101', gross: 189, tare: 124, net: 65 }],
				backRows: [], depositRows: [], ignore_bottle_flow_warning: true
			}
		}
	})
	assert.equal(editPosted.code, 400, editPosted.msg)
	assert.equal(editPosted.error_code, 'SALE_VOUCHER_POSTED')
	assert.equal(h.table('crm_sale_records').find(s => s._id === saleId).out_items[0].net, 66)

	// 2. R5-05: Strict schemas declare deleting status & legacy cutover snapshot fields!
	const fs = require('fs')
	const repoRoot = path.join(__dirname, '..')
	for (const rel of ['uniCloud-alipay/database/crm_vouchers.schema.json', 'uniCloud-alipay/database/schema/crm_vouchers.schema.json']) {
		const s = JSON.parse(fs.readFileSync(path.join(repoRoot, rel), 'utf8'))
		assert.ok(s.properties.status.enum.includes('deleting'), rel)
	}
	for (const rel of ['uniCloud-alipay/database/crm_sale_records.schema.json', 'uniCloud-alipay/database/schema/crm_sale_records.schema.json']) {
		const s = JSON.parse(fs.readFileSync(path.join(repoRoot, rel), 'utf8'))
		assert.ok(s.properties.legacy_anomaly_bottle_nos, rel)
		assert.ok(s.properties.legacy_start_loss_bottle_nos, rel)
		assert.ok(s.properties.legacy_cutover_policy_rev, rel)
	}
	const webOpSchema = JSON.parse(fs.readFileSync(path.join(repoRoot, 'uniCloud-alipay/database/crm_web_sale_operations.schema.json'), 'utf8'))
	assert.ok(webOpSchema.properties.legacy_anomaly_bottle_nos)
	assert.ok(webOpSchema.properties.legacy_start_loss_bottle_nos)
	assert.ok(webOpSchema.properties.legacy_cutover_policy_rev)
	assert.ok(webOpSchema.properties.legacy_start_loss_date_from)

	// 3. R5-06: Real authorizeMobileSaleEffect for appendMobileV1 with frozen operation cutover snapshot (101 bypassed, 103 legacy)!
	const { authorizeMobileSaleEffect } = require('../uniCloud-alipay/cloudfunctions/common/mobileSaleEffects')
	const crypto = require('crypto')
	const appendKey = 'a'.repeat(24)
	const leaseId = 'b'.repeat(32)
	const hAuth = makeUnifiedHarness({ fleetTracked: false })
	hAuth.table('crm_sale_records').push({
		_id: 's-app-1',
		date: '2026-12-21',
		created_by: 'u-driver',
		customer_id: 'c1',
		web_save_operation_key: appendKey,
		legacy_anomaly_bottle_nos: [],
		legacy_start_loss_bottle_nos: [],
		out_items: [],
		back_items: [{ bottle_no: '101' }, { bottle_no: '103' }],
		deposit_rows: []
	})
	hAuth.table('crm_web_sale_operations').push({
		_id: appendKey,
		save_action: 'appendMobileV1',
		status: 'processing',
		created_by: 'u-driver',
		sale_id: 's-app-1',
		lease_id: leaseId,
		lease_until: Date.now() + 60000,
		resume_count: 0,
		before: { _id: 's-app-1', date: '2026-12-21', out_items: [], back_items: [{ bottle_no: '101' }], deposit_rows: [] },
		after: { _id: 's-app-1', date: '2026-12-21', out_items: [], back_items: [{ bottle_no: '101' }, { bottle_no: '103' }], deposit_rows: [], legacy_anomaly_bottle_nos: [] },
		legacy_anomaly_bottle_nos: ['103'],
		legacy_start_loss_bottle_nos: ['103'],
		legacy_start_loss_date_from: '2026-12-21',
		legacy_cutover_policy_rev: 1
	})
	const jobKey103 = 'wsl_' + crypto.createHash('sha256').update(JSON.stringify(['web-start-loss/1', appendKey, ['103'], '2026-12-21'])).digest('hex').slice(0, 40)
	const driverUser = { _id: 'u-driver', role: 'pda_operator' }
	const allowAll = () => true
	const slAuth = await authorizeMobileSaleEffect({
		db: hAuth.db, user: driverUser, hasPagePermission: allowAll,
		cloudFunction: 'crm-filling', action: 'syncStartLossJobV1',
		data: { job_key: jobKey103, bottle_nos: ['103'], date_from: '2026-12-21', resume_token: 0, max_ms: 2000 },
		capability: { append_key: appendKey, lease: leaseId }
	})
	assert.equal(slAuth.ok, true, slAuth.msg)
	const anomAuth = await authorizeMobileSaleEffect({
		db: hAuth.db, user: driverUser, hasPagePermission: allowAll,
		cloudFunction: 'crm-bottle-anomaly', action: 'touchV2',
		data: { bottle_nos: ['103'], truck_nos: [], batch_size: 120, max_events_per_round: 800, max_ms_per_round: 2200, max_writes_per_round: 120 },
		capability: { append_key: appendKey, lease: leaseId }
	})
	assert.equal(anomAuth.ok, true, anomAuth.msg)
	// Wrong subset must still be denied 403!
	const anomDenied = await authorizeMobileSaleEffect({
		db: hAuth.db, user: driverUser, hasPagePermission: allowAll,
		cloudFunction: 'crm-bottle-anomaly', action: 'touchV2',
		data: { bottle_nos: ['101', '103'], truck_nos: [], batch_size: 120, max_events_per_round: 800, max_ms_per_round: 2200, max_writes_per_round: 120 },
		capability: { append_key: appendKey, lease: leaseId }
	})
	assert.equal(anomDenied.ok, false)
	assert.equal(anomDenied.code, 403)
})

test('Codex R5-07 + P1-A..D: timing delete consumer never starves behind invalid operators, duplicate archive returns 409, P1 channel/revision/report/CLI rules hold', async () => {
	// 1. R5-07a: 10 older tasks with missing operators + task #11 with valid operator -> timing quarantines 10 & completes #11!
	const h = makeUnifiedHarness({ fleetTracked: false })
	for (let i = 1; i <= 10; i += 1) {
		h.table('crm_sale_delete_tasks').push({
			_id: `del_s_bad_${String(i).padStart(2, '0')}`,
			sale_id: `s_bad_${i}`,
			status: 'pending',
			sale_snapshot: { _id: `s_bad_${i}`, biz_mode: 'bottle', date: '2026-12-20', customer_id: 'c1', out_items: [], back_items: [], deposit_rows: [] },
			operator_id: 'u-nonexistent',
			next_retry_at: 0,
			lease_id: '',
			lease_until: 0,
			updated_at: 1000 + i
		})
	}
	h.table('crm_sale_delete_tasks').push({
		_id: 'del_s_good_11',
		sale_id: 's_good_11',
		status: 'pending',
		sale_snapshot: { _id: 's_good_11', biz_mode: 'bottle', date: '2026-12-20', customer_id: 'c1', out_items: [], back_items: [], deposit_rows: [] },
		operator_id: 'u-admin',
		next_retry_at: 0,
		lease_id: '',
		lease_until: 0,
		updated_at: 2000
	})
	await h.sale.main({}, { SOURCE: 'timing' })
	assert.equal(h.table('crm_sale_delete_tasks').filter(t => t.status === 'manual_required').length, 10)
	assert.equal(h.table('crm_sale_delete_tasks').find(t => t._id === 'del_s_good_11').status, 'complete')

	// 2. R5-07b: Duplicate bottle archive during removeV2 returns structured 409 (not 500)!
	const sDup = await h.sale.main({
		action: 'createV2', token: 'tok-admin',
		data: { base: saleBase(h), outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true }
	})
	assert.equal(sDup.code, 0)
	h.table('crm_bottles').push({ _id: 'b-101-dup', bottle_no: '101', tare_weight: 124, status: 'in_station', is_active: true })
	const dupDel = await h.sale.main({ action: 'removeV2', token: 'tok-admin', data: { _id: sDup.data._id } })
	assert.equal(dupDel.code, 409)

	// 3. P1-A + real prod PDA BLE contract: bare ble_scale without proof -> UNKNOWN; device_id OR (scale_session_id + scale_stable_seq > 0) + weight_sampled_at -> PDA_BLE!
	assert.equal(core.resolveSaleChannel({ weight_source: 'ble_scale' }, 'sale_out'), CHANNELS.UNKNOWN)
	assert.equal(core.resolveSaleChannel({}, 'sale_out', { fromPda: true }), CHANNELS.UNKNOWN)
	assert.equal(core.resolveSaleChannel({ weight_source: 'ble_scale', scale_device_id: 'D1', weight_sampled_at: Date.now() }, 'sale_out'), CHANNELS.PDA_BLE)
	assert.equal(core.resolveSaleChannel({ weight_source: 'ble_scale', scale_session_id: 'scale-mxtqbcun-427', scale_stable_seq: 1, weight_sampled_at: Date.now() }, 'sale_out'), CHANNELS.PDA_BLE)
	assert.equal(core.resolveSaleChannel({ weight_source: 'ble_scale', scale_session_id: 'scale-mxtqbcun-427', scale_stable_seq: 0, weight_sampled_at: Date.now() }, 'sale_out'), CHANNELS.UNKNOWN)

	// 4. P1-B: cycleAdminResetV1 rejects coerced non-integer expected_revision (false, '   ', [], -1)!
	for (const badRev of [false, '   ', [], -1, 1.5]) {
		const res = await h.bottle.main({
			action: 'cycleAdminResetV1', token: 'tok-admin',
			data: { bottle_no: '102', target_state: STATES.AT_STATION_UNLOADED, reason: '严格类型校验', expected_revision: badRev }
		})
		assert.equal(res.code, 400, `expected 400 for ${JSON.stringify(badRev)}`)
	}

	// 5. P1-C: Report distinguishes missed_unload pending vs resolved counts!
	const reportMod = require('../uniCloud-alipay/cloudfunctions/common/bottleCycleReport')
	const sum = reportMod.summarizeCycles([
		{ _id: 'c1', status: 'closed', unload: { plate: '冀A11111', missed_unload_scan: true, auto_from_return_reweigh: true }, transition_anomalies: [{ code: 'missed_truck_unload_scan', plate: '冀A11111' }] },
		{ _id: 'c2', status: 'closed', unload: { plate: '冀A11111', missed_unload_scan: true, auto_from_return_reweigh: false, reconciled_from_return_reweigh: true }, transition_anomalies: [{ code: 'missed_truck_unload_scan', plate: '冀A11111' }] }
	])
	assert.equal(sum.totals.missed_unload_scan_count, 2)
	assert.equal(sum.totals.missed_unload_pending_count, 1)
	assert.equal(sum.totals.missed_unload_resolved_count, 1)
	assert.equal(sum.rankings.missed_unload_by_plate[0].pending_count, 1)
	assert.equal(sum.rankings.missed_unload_by_plate[0].resolved_count, 1)

	// 6. P1-D: CLI returns null pass rate & '无数据' when 0 active events!
	const cli = require('./replayBottleCycleHistory.cjs')
	const emptyRep = cli.runHistoricalReplay({ bottles: [{ _id: 'b1', bottle_no: '1' }], sales: [] })
	assert.equal(emptyRep.overview.enforced_pass_rate_pct, null)
	assert.equal(emptyRep.overview.enforced_pass_rate_label, '无数据')
})

async function linkedSaleFixture() {
	const h = makeUnifiedHarness()
	const cargo = (action, data) => h.vehicle.main({ action, token: 'tok-driver', data: { vehicleId: 'v1', ...data } })
	const sale = (action, data) => h.sale.main({ action, token: 'tok-admin', data })
	async function load(no) {
		await doReturnAndFill(h, no, { returnGross: 124, fillGross: 190, opSuffix: 'r6' })
		const revision = h.table('crm_vehicle_cargo_heads')[0]?.revision || 0
		const result = await cargo('cargoSubmit', { direction: 'load', revision, operationId: 'op_r6_load_0000_' + no, bottles: [{ id: 'b-' + no, no }] })
		assert.equal(result.code, 0, result.msg)
		return result.data.id
	}
	const payload = (customerId, net) => ({
		base: saleBase(h, { vehicleId: 'v1', carNo: '冀B11111', customerId, customerName: customerId === 'c1' ? '甲客户' : '乙客户' }),
		outRows: [{ bottle_no: '101', gross: 124 + net, tare: 124, net }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true
	})
	await load('101')
	const created = await sale('createV2', payload('c1', 66))
	assert.equal(created.code, 0, created.msg)
	const recordId = created.data._id
	const edit = (customerId, net) => sale('updateV2', { recordId, payload: payload(customerId, net) })
	const remove = () => {
		Object.assign(h.table('crm_sale_records')[0], { offset_sync_status: 'synced', offset_sync_revision: '' })
		return sale('removeV2', { recordId })
	}
	return { h, cargo, load, edit, remove }
}

test('历史装车单按当时版本重打，后续冲正不能改变实物快照', async () => {
	const { h, cargo, load, edit, remove } = await linkedSaleFixture()
	for (const id of ['c2', 'c1']) assert.equal((await edit(id, 66)).code, 0)
	const slip = await load('103')
	const check = async () => {
		const r = await cargo('cargoReceipt', { id: slip, includeInventory: true })
		assert.equal(r.code, 0, r.msg)
		assert.deepEqual(Array.from(r.data.onboardBottles, b => b.no), ['103'])
	}
	await check()
	const head = h.table('crm_bottle_cycle_heads').find(row => row.bottle_no === '101')
	head.bootstrap_complete = false
	assert.equal((await remove()).code, 422)
	head.bootstrap_complete = true
	assert.equal((await remove()).code, 0)
	await check()
	h.table('crm_vehicle_cargo_batches').at(-1).reversedBatchId = 'wrong'
	assert.equal((await cargo('cargoReceipt', { id: slip, includeInventory: true })).code, 409)
})

test('销售改重的源单提交瞬间过账，只能读到新草稿和新分录', async () => {
	const { h, edit } = await linkedSaleFixture()
	const post = loadHandler('crm-voucher', h.db)
	const start = h.db.startTransaction.bind(h.db)
	let posted
	h.db.startTransaction = async () => {
		const tx = await start()
		const commit = tx.commit.bind(tx)
		tx.commit = async () => {
			const result = await commit()
			if (!posted && h.table('crm_sale_records')[0].out_items[0].net === 65) {
				posted = await post({ action: 'postV1', token: 'tok-admin', data: { _id: h.table('crm_vouchers')[0]._id } }, {})
			}
			return result
		}
		return tx
	}
	assert.equal((await edit('c1', 65)).code, 0)
	assert.equal(posted.code, 0)
	assert.equal(h.table('crm_vouchers')[0].total_debit, 325)
	assert.equal(h.table('crm_voucher_entries').find(row => row.direction === 'debit').amount, 325)
})

test('存量接管遇到整窗停用、跨窗重档、空号与灌后补卸时逐瓶核验', async () => {
	const h = makeUnifiedHarness({ fleetTracked: false })
	const bottles = h.table('crm_bottles')
	bottles.splice(0, bottles.length, ...[null, null, '101', '', '101', '103'].map((no, i) =>
		({ _id: 'b' + i, bottle_no: no, is_active: no !== null, status: 'filled' })))
	h.table('crm_fillings').push({ _id: 'f', bottle_no: 103, created_at: 2000, record_type: 'normal_fill', weight_end: 190 })
	h.table('crm_vehicle_cargo_batches').push({ _id: 'u', at: 3000, direction: 'unload',
		bottles: [{ id: 'b5', no: '103', kind: 'empty', physicalAt: 1000 }] })
	let cursor = ''
	const windows = []
	for (let i = 0; i < 3; i++) {
		const r = await h.bottle.main({ action: 'cycleBootstrapRunV1', token: 'tok-admin',
			data: { plan_id: 'window-r6', max_bottles: 2, dry_run: false, cursor_bottle_id: cursor } })
		assert.equal(r.code, 0, r.msg)
		windows.push([r.data.has_more, r.data.created_count, r.data.conflict_count])
		cursor = r.data.next_cursor_bottle_id
	}
	assert.deepEqual(windows, [[true, 0, 0], [true, 0, 2], [false, 1, 1]])
	assert.equal(h.table('crm_bottle_cycle_heads')[0].state, STATES.AT_STATION_FULL)
})

test('删单收尾初始租约为零时两个消费者也只有一个能领取', async () => {
	const h = makeUnifiedHarness()
	h.table('crm_sale_delete_tasks').push({ _id: 'del_s', sale_id: 's', operator_id: 'u-admin', status: 'pending',
		sale_snapshot: { _id: 's', biz_mode: 'bottle', customer_id: 'c1', date: h.today }, updated_at: 1,
		lease_id: '', lease_until: 0, next_retry_at: 0, attempts: 0 })
	const tick = () => h.sale.main({}, { SOURCE: 'timing' })
	await Promise.all([tick(), tick()])
	assert.equal(h.table('crm_sale_delete_tasks')[0].status, 'complete')
	assert.equal(h.table('crm_operation_logs').filter(row => row.action === 'sale_remove_v2').length, 1)
})

test('销售删单提交后即使收尾未执行也没有可入账分录，凭证不可修改或过账', async () => {
	const { h, remove } = await linkedSaleFixture()
	const invoke = loadHandler('crm-voucher', h.db)
	const start = h.db.startTransaction.bind(h.db)
	const id = h.table('crm_vouchers')[0]._id
	assert.equal(h.table('crm_voucher_entries').length, 2)
	let observed
	h.db.startTransaction = async () => {
		const tx = await start()
		const commit = tx.commit.bind(tx)
		tx.commit = async () => {
			const result = await commit()
			if (!observed && h.table('crm_vouchers')[0]?.status === 'deleting') {
				observed = { entries: h.table('crm_voucher_entries').length }
				for (const action of ['updateV1', 'postV1']) {
					const res = await invoke({ action, token: 'tok-admin', data: { _id: id, summary: '测试' } }, {})
					observed[action] = res.code
				}
			}
			return result
		}
		return tx
	}
	assert.equal((await remove()).code, 0)
	assert.deepEqual(observed, { entries: 0, updateV1: 409, postV1: 409 })
	assert.equal(h.table('crm_vouchers').length, 0)
})

test('接管预览跨过一万条停用档案仍覆盖最后一只有效瓶', async () => {
	const h = makeUnifiedHarness({ fleetTracked: false })
	const rows = h.table('crm_bottles')
	rows.length = 0
	for (let i = 0; i <= 10000; i++) rows.push({
		_id: 'x' + String(i).padStart(5, '0'), is_active: i === 10000, bottle_no: String(i), status: 'filled'
	})
	let cursor = '', total = 0, active = 0
	for (let i = 0; i < 41; i++) {
		const r = await h.bottle.main({ action: 'cycleBootstrapRunV1', token: 'tok-admin',
			data: { max_bottles: 250, dry_run: true, cursor_bottle_id: cursor } })
		assert.equal(r.code, 0, r.msg)
		total += r.data.scanned_count
		active += r.data.window_count
		assert.equal(r.data.has_more, i < 40)
		cursor = r.data.next_cursor_bottle_id
	}
	assert.deepEqual([total, active, cursor], [10001, 1, ''])
	assert.equal(h.table('crm_bottle_cycle_heads').length, 0)
})

test('R7-01: 老无 sharedFleetSale 手机销售单改单后重打前后装车回执均保持实物准确', async () => {
	const h = makeUnifiedHarness({ fleetTracked: true })
	const hexId = n => String(n).padStart(32, '0')
	const t0 = Date.now() - 100000
	const cyc = {
		_id: 'cyc_r701_101', bottle_id: 'b-101', bottle_no: '101', tare_weight: 124, origin: 'legacy_bootstrap',
		status: 'open', state: STATES.AT_STATION_FULL, opened_at: t0, opened_day: h.today, first_fill_day: h.today, report_day: h.today,
		current_vehicle_id: '', current_plate: '', current_customer_id: '', current_customer_name: '',
		fillings: [{ source_id: 'f_r701', gross_weight: 190, pre_fill_gross: 124, fill_weight: 66, channel: 'legacy_bootstrap', business_day: h.today, at: t0 - 10000 }],
		loads: [], full_unloads: [], event_keys: ['bootstrap:101'], revision: 1, created_at: t0, updated_at: t0
	}
	cyc.anchor_snapshot = core.buildAnchorSnapshot(cyc)
	h.table('crm_bottle_cycles').push(cyc)
	h.table('crm_bottle_cycle_heads').push({
		_id: core.bottleHeadId('b-101'), bottle_id: 'b-101', bottle_no: '101', state: STATES.AT_CUSTOMER, active_cycle_id: 'cyc_r701_101',
		customer_id: 'c1', customer_name: '甲客户', filling_id: 'f_r701', bootstrap_complete: true, revision: 2, updated_at: t0 + 2000
	})
	h.table('crm_vehicle_cargo_heads').push({ _id: 'v1', plate: '冀B11111', revision: 3, bottles: [{ id: 'b-103', no: '103', kind: 'full' }] })
	h.table('crm_vehicle_cargo_bottles').push({ _id: 'b-103', vehicleId: 'v1', no: '103', kind: 'full' })
	h.table('crm_vehicle_cargo_batches').push(
		{ _id: hexId(1), vehicleId: 'v1', revision: 1, direction: 'load', at: t0 + 1000, actorId: 'u-driver', plate: '冀B11111', phoneStation: true, bottles: [{ id: 'b-101', no: '101', kind: 'full' }] },
		{ _id: hexId(2), vehicleId: 'v1', revision: 2, direction: 'sale_out', saleId: 's-mob-legacy', at: t0 + 2000, bottles: [{ id: 'b-101', no: '101', kind: 'full' }] },
		{ _id: hexId(3), vehicleId: 'v1', revision: 3, direction: 'load', at: t0 + 3000, actorId: 'u-driver', plate: '冀B11111', phoneStation: true, bottles: [{ id: 'b-103', no: '103', kind: 'full' }] }
	)
	h.table('crm_vehicle_cargo_pilot').push({
		_id: 'sale-s-mob-legacy', vehicleId: 'v1', saleId: 's-mob-legacy', outIds: ['b-101'], backIds: [], outBatchId: hexId(2), outRevision: 2
	})
	h.table('crm_mobile_sale_operations').push({ _id: 'mop_r701', sale_id: 's-mob-legacy', created_by: 'u-driver', created_at: t0 + 1800, status: 'completed' })
	h.table('crm_sale_records').push({
		_id: 's-mob-legacy', date: h.today, created_at: t0 + 1800, created_by: 'u-driver', vehicle_id: 'v1', car_no: '冀B11111',
		customer_id: 'c1', customer_name: '甲客户', price_unit: 'kg', unit_price: 5, settlement_mode: 'sale',
		source: 'mobile-sale-v1', biz_mode: 'bottle', mobile_create_operation_key: 'mop_r701', mobile_create_state: 'completed',
		out_items: [{ bottle_id: 'b-101', bottle_no: '101', gross: 190, tare: 124, net: 66, weight_source: 'ble_scale', weight_sampled_at: t0 + 1700, scale_device_id: 'D1' }],
		back_items: [], deposit_rows: [], payment_status: 'unpaid', amount_received: 0, rounding_amount: 0, updated_at: t0 + 1800
	})
	const beforeSlip = await h.vehicle.main({ action: 'cargoReceipt', token: 'tok-driver', data: { vehicleId: 'v1', id: hexId(3), includeInventory: true } })
	assert.equal(beforeSlip.code, 0, beforeSlip.msg)
	assert.deepEqual(beforeSlip.data.onboardBottles.map(b => b.no), ['103'])

	const edited = await h.sale.main({ action: 'saveWebV1', token: 'tok-admin', data: {
		operation_id: 'op_web_r701_edit_01',
		save_action: 'updateV2',
		payload: {
			recordId: 's-mob-legacy',
			payload: {
				base: saleBase(h, { vehicleId: 'v1', carNo: '冀B11111', customerId: 'c2', customerName: '乙客户' }),
				outRows: [{ bottle_id: 'b-101', bottle_no: '101', gross: 189, tare: 124, net: 65 }],
				backRows: [], depositRows: [], ignore_bottle_flow_warning: true
			}
		}
	} })
	assert.equal(edited.code, 0, edited.msg)
	assert.equal(h.table('crm_vehicle_cargo_pilot').find(r => r._id === 'sale-s-mob-legacy')?.sharedFleetSale, false)

	// Reprinting rev 3 (before edit) MUST still show ['103'] only!
	const afterSlip = await h.vehicle.main({ action: 'cargoReceipt', token: 'tok-driver', data: { vehicleId: 'v1', id: hexId(3), includeInventory: true } })
	assert.equal(afterSlip.code, 0, afterSlip.msg)
	assert.deepEqual(afterSlip.data.onboardBottles.map(b => b.no), ['103'])

	// Loading 105 AFTER edit (rev 6) and reprinting rev 6 MUST show ['103', '105']!
	await doReturnAndFill(h, '105', { returnGross: 124, fillGross: 190, opSuffix: 'r701' })
	const headRev = h.table('crm_vehicle_cargo_heads').find(r => r._id === 'v1').revision
	const load105 = await h.vehicle.main({ action: 'cargoSubmit', token: 'tok-driver', data: { vehicleId: 'v1', direction: 'load', revision: headRev, operationId: 'op_r701_ld_105_01', bottles: [{ id: 'b-105', no: '105' }] } })
	assert.equal(load105.code, 0, load105.msg)
	const slip6 = await h.vehicle.main({ action: 'cargoReceipt', token: 'tok-driver', data: { vehicleId: 'v1', id: load105.data.id, includeInventory: true } })
	assert.equal(slip6.code, 0, slip6.msg)
	assert.deepEqual(slip6.data.onboardBottles.map(b => b.no).sort(), ['103', '105'])

	// Deleting the legacy mobile sale AFTER rev 3 & rev 6 MUST STILL preserve historical rev 3 slip = ['103']!
	const saleRec = h.table('crm_sale_records').find(r => r._id === 's-mob-legacy')
	if (saleRec) Object.assign(saleRec, { offset_sync_status: 'synced', offset_sync_revision: '' })
	const delLegacy = await h.sale.main({ action: 'removeV2', token: 'tok-admin', data: { recordId: 's-mob-legacy' } })
	assert.equal(delLegacy.code, 0, delLegacy.msg)
	const afterDelSlip3 = await h.vehicle.main({ action: 'cargoReceipt', token: 'tok-driver', data: { vehicleId: 'v1', id: hexId(3), includeInventory: true } })
	assert.equal(afterDelSlip3.code, 0, afterDelSlip3.msg)
	assert.deepEqual(afterDelSlip3.data.onboardBottles.map(b => b.no), ['103'])
})

test('R7-02: enabled=true 下 shadow、跨截点日期与未接管头表的 ON_TRUCK_FULL 跨车销售全部硬拦截 422', async () => {
	const cases = [
		{ name: 'shadow', policy: { enabled: true, mode: 'shadow', cutoff_day: '2026-12-01' }, bootstrapComplete: true, date: null },
		{ name: 'enforced-unbootstrapped', policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-12-01' }, bootstrapComplete: false, date: null },
		{ name: 'enforced-pre-cutoff', policy: { enabled: true, mode: 'enforced', cutoff_day: '2026-12-30' }, bootstrapComplete: true, date: '2026-12-20' }
	]
	for (const tc of cases) {
		const h = makeUnifiedHarness({ fleetTracked: false, policy: tc.policy })
		const now = Date.now() - 60000
		const cyc = {
			_id: 'cyc_r702', bottle_id: 'b-101', bottle_no: '101', tare_weight: 124, origin: 'legacy_bootstrap', status: 'open', state: STATES.ON_TRUCK_FULL,
			opened_at: now, opened_day: h.today, first_fill_day: h.today, report_day: h.today, current_vehicle_id: 'v1', current_plate: '冀B11111',
			fillings: [{ source_id: 'f_r702', gross_weight: 190, pre_fill_gross: 124, fill_weight: 66, at: now - 10000, business_day: h.today }],
			loads: [{ source_id: 'l_r702', vehicle_id: 'v1', plate: '冀B11111', at: now, business_day: h.today }], full_unloads: [], event_keys: ['b:101'], revision: 1
		}
		cyc.anchor_snapshot = core.buildAnchorSnapshot(cyc)
		h.table('crm_bottle_cycles').push(cyc)
		h.table('crm_bottle_cycle_heads').push({
			_id: core.bottleHeadId('b-101'), bottle_id: 'b-101', bottle_no: '101', state: STATES.ON_TRUCK_FULL, active_cycle_id: 'cyc_r702',
			vehicle_id: 'v1', plate: '冀B11111', bootstrap_complete: tc.bootstrapComplete, revision: 1, updated_at: now
		})
		const res = await h.sale.main({ action: 'createV2', token: 'tok-admin', data: {
			base: saleBase(h, { date: tc.date || h.today, vehicleId: 'v2', carNo: '冀B22222' }),
			outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true
		} })
		assert.equal(res.code, 422, `${tc.name} expected 422 got ${res.code} ${res.msg}`)
		// Plate-only cross-truck also rejected 422
		const resPlate = await h.sale.main({ action: 'createV2', token: 'tok-admin', data: {
			base: saleBase(h, { date: tc.date || h.today, vehicleId: '', carNo: '冀B22222' }),
			outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true
		} })
		assert.equal(resPlate.code, 422, `${tc.name} plate-only expected 422 got ${resPlate.code} ${resPlate.msg}`)
	}
})

test('R7-03: 删单下游清理失败时保留 deleting 凭证且 crm-period.closeV1 返回 409；无凭证 pending 删单同样阻断结账', async () => {
	const h = makeUnifiedHarness({ fleetTracked: false })
	let failSettlement = true
	const saleWithFail = loadHandler('crm-sale', h.db, async ({ name }) => {
		if (name === 'crm-customer-settlement' && failSettlement) return { result: { code: 500, msg: '模拟结算故障' } }
		if (name === 'crm-bottle-anomaly') return { result: { code: 0, data: { job_id: 'anom-r703', status: 'pending', queued_total: 1, done: true, queued: true, read_complete: true, rule_version: 'bottle-flow-2026-09-05-v1' } } }
		return { result: { code: 0, data: { applied_amount: 0, done: true, review_total: 0, total_event_payload: 1, enqueued_total: 1, snapshot: { found_total: 1, enqueued_total: 1 } } } }
	})
	const periodMain = loadHandler('crm-period', h.db, async () => ({ result: { code: 0, data: {} } }))
	h.table('crm_periods').push({ _id: 'p1', period: h.today.slice(0, 7), status: 'open', created_at: 1, updated_at: 1 })
	const created = await saleWithFail({ action: 'createV2', token: 'tok-admin', data: {
		base: saleBase(h, { unitPrice: 5 }), outRows: [{ bottle_no: '101', gross: 190, tare: 124, net: 66 }], backRows: [], depositRows: [], ignore_bottle_flow_warning: true
	} }, {})
	assert.equal(created.code, 0, created.msg)
	Object.assign(h.table('crm_sale_records')[0], { offset_sync_status: 'synced', offset_sync_revision: '' })
	assert.equal((await saleWithFail({ action: 'removeV2', token: 'tok-admin', data: { recordId: created.data._id } }, {})).code, 0)
	// Downstream failed -> task stays pending AND deleting voucher stays intact!
	assert.equal(h.table('crm_sale_delete_tasks')[0].status, 'pending')
	assert.equal(h.table('crm_vouchers').filter(v => v.status === 'deleting').length, 1)
	const blocked1 = await periodMain({ action: 'closeV1', token: 'tok-admin', data: { period: h.today.slice(0, 7) } }, {})
	assert.equal(blocked1.code, 409, blocked1.msg)
	// Even if the sale had no voucher OR a corrupted manual_required task lacks date, closeV1 MUST block 409!
	const savedVouchers = h.table('crm_vouchers').splice(0)
	const blocked2 = await periodMain({ action: 'closeV1', token: 'tok-admin', data: { period: h.today.slice(0, 7) } }, {})
	assert.equal(blocked2.code, 409, blocked2.msg)
	h.table('crm_sale_delete_tasks').push({ _id: 'del_corrupt', sale_id: 's_corrupt', status: 'manual_required', sale_snapshot: null, updated_at: 1 })
	const blocked3 = await periodMain({ action: 'closeV1', token: 'tok-admin', data: { period: h.today.slice(0, 7) } }, {})
	assert.equal(blocked3.code, 409, blocked3.msg)
	h.table('crm_sale_delete_tasks').pop()
	h.table('crm_vouchers').push(...savedVouchers)
	// Once settlement recovers and task finishes, deleting voucher is removed and closeV1 succeeds!
	failSettlement = false
	h.table('crm_sale_delete_tasks')[0].next_retry_at = 0
	await saleWithFail({}, { SOURCE: 'timing' })
	assert.equal(h.table('crm_sale_delete_tasks')[0].status, 'complete')
	assert.equal(h.table('crm_vouchers').length, 0)
	const closed = await periodMain({ action: 'closeV1', token: 'tok-admin', data: { period: h.today.slice(0, 7) } }, {})
	assert.equal(closed.code, 0, closed.msg)
})

test('R7-04 + R7-06: 存量接管跨窗拦截大小写/空格重档，手工灌装遇重档拒写 409', async () => {
	// 1. R7-04: cross-window 'a101' / 'A101' and ' 102 ' / '102' must create 0 heads for duplicates
	const h = makeUnifiedHarness({ fleetTracked: false })
	h.table('crm_bottles').splice(0, 99,
		{ _id: 'b1', bottle_no: 'a101', is_active: true, status: 'in_station', tare_weight: 124 },
		{ _id: 'b2', bottle_no: ' 102 ', is_active: true, status: 'in_station', tare_weight: 124 },
		{ _id: 'b3', bottle_no: 'A101', is_active: true, status: 'in_station', tare_weight: 124 },
		{ _id: 'b4', bottle_no: '102', is_active: true, status: 'in_station', tare_weight: 124 },
		{ _id: 'b5', bottle_no: '103', is_active: true, status: 'in_station', tare_weight: 124 }
	)
	let cursor = ''
	for (let i = 0; i < 3; i++) {
		const r = await h.bottle.main({ action: 'cycleBootstrapRunV1', token: 'tok-admin', data: { plan_id: 'p_r704', max_bottles: 2, dry_run: false, cursor_bottle_id: cursor } })
		assert.equal(r.code, 0, r.msg)
		cursor = r.data.next_cursor_bottle_id
		if (!r.data.has_more) break
	}
	assert.deepEqual(h.table('crm_bottle_cycle_heads').map(x => x.bottle_no), ['103'])

	// 2. R7-06: manual crm-filling.createV1 with duplicate bottle archive fails closed (never silently skips cycle write)
	const h2 = makeUnifiedHarness({ fleetTracked: false })
	h2.table('crm_bottles').push({ _id: 'b-101-dup', bottle_no: '101', tare_weight: 124, status: 'in_station', is_active: true })
	const fRes = await h2.filling.main({ action: 'createV1', token: 'tok-admin', data: {
		operation_id: 'op_r706_dup_0001', date: h2.today, bottle_no: '101', record_type: 'normal_fill',
		fill_weight: 60, weight_start: 124, weight_end: 184, operator: '操作员A', ignore_bottle_flow_warning: true
	} })
	assert.equal(fRes.data?.status, 'failed')
	assert.match(fRes.data?.last_error || fRes.msg || '', /存在多个档案/)
	assert.equal(h2.table('crm_fillings').length, 0)
})
