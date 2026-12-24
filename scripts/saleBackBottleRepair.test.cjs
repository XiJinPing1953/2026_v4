'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const {
	createSaleBackBottleRepair,
	REPAIR_PAGE_PATH,
	auditLogId
} = require('../uniCloud-alipay/cloudfunctions/crm-sale/saleBackBottleRepair')
const commonRegistry = require('../uniCloud-alipay/cloudfunctions/common/pageAclRegistry')
const saleRegistry = require('../uniCloud-alipay/cloudfunctions/crm-sale/pageAclRegistryLocal')
const userRegistry = require('../uniCloud-alipay/cloudfunctions/crm-user/pageAclRegistryLocal')
const authRegistry = require('../uniCloud-alipay/cloudfunctions/crm-auth/pageAclRegistryLocal')
const pageAcl = require('../uniCloud-alipay/cloudfunctions/common/pageAcl')

function clone(v) {
	return JSON.parse(JSON.stringify(v))
}

function getByPath(obj, keyPath) {
	return String(keyPath).split('.').reduce((acc, part) => (acc == null ? undefined : acc[part]), obj)
}

function matchesWhere(doc, where) {
	if (!where || typeof where !== 'object') return true
	for (const [k, cond] of Object.entries(where)) {
		const val = getByPath(doc, k)
		if (cond && typeof cond === 'object' && cond.__op === 'in') {
			if (!cond.values.includes(val)) return false
		} else if (cond && typeof cond === 'object' && cond.__op === 'gt') {
			if (!(val > cond.value)) return false
		} else if (cond && typeof cond === 'object' && cond.__op === 'lt') {
			if (!(val < cond.value)) return false
		} else if (val !== cond) {
			return false
		}
	}
	return true
}

function createMockDb(seed = {}, { failOnCollection = null, onTxStart = null } = {}) {
	const store = {}
	for (const [name, docs] of Object.entries(seed)) {
		store[name] = clone(docs)
	}
	const command = {
		in: (values) => ({ __op: 'in', values }),
		gt: (value) => ({ __op: 'gt', value }),
		lt: (value) => ({ __op: 'lt', value })
	}

	function makeCollection(backing, name, isTx = false) {
		if (!backing[name]) backing[name] = []
		return {
			doc(id) {
				return {
					async get() {
						const found = backing[name].find((d) => d._id === id)
						return { data: found ? [clone(found)] : [] }
					},
					async update(patch) {
						if (isTx && failOnCollection === name) {
							throw new Error(`simulated_tx_failure_${name}`)
						}
						const idx = backing[name].findIndex((d) => d._id === id)
						if (idx < 0) return { updated: 0 }
						backing[name][idx] = { ...backing[name][idx], ...clone(patch) }
						return { updated: 1 }
					},
					async remove() {
						const idx = backing[name].findIndex((d) => d._id === id)
						if (idx < 0) return { deleted: 0 }
						backing[name].splice(idx, 1)
						return { deleted: 1 }
					}
				}
			},
			where(cond) {
				let orderSpec = null
				let limitNum = null
				const q = {
					orderBy(field, order = 'asc') {
						orderSpec = { field, order }
						return q
					},
					limit(n) {
						limitNum = n
						return q
					},
					async get() {
						let list = backing[name].filter((d) => matchesWhere(d, cond))
						if (orderSpec) {
							list = [...list].sort((a, b) => {
								const av = a[orderSpec.field]
								const bv = b[orderSpec.field]
								if (av === bv) return 0
								const cmp = av > bv ? 1 : -1
								return orderSpec.order === 'desc' ? -cmp : cmp
							})
						}
						if (limitNum != null) list = list.slice(0, limitNum)
						return { data: clone(list) }
					}
				}
				return q
			},
			async add(doc) {
				if (isTx && failOnCollection === name) {
					throw new Error(`simulated_tx_failure_${name}`)
				}
				const copy = clone(doc)
				if (!copy._id) copy._id = `${name}_${backing[name].length + 1}`
				if (backing[name].some((d) => d._id === copy._id)) {
					throw new Error(`duplicate_key_${name}_${copy._id}`)
				}
				backing[name].push(copy)
				return { id: copy._id }
			}
		}
	}

	return {
		store,
		command,
		collection(name) {
			return makeCollection(store, name, false)
		},
		async startTransaction() {
			if (typeof onTxStart === 'function') onTxStart(store)
			const staged = clone(store)
			let settled = false
			return {
				collection(name) {
					return makeCollection(staged, name, true)
				},
				async commit() {
					if (settled) return
					settled = true
					for (const key of Object.keys(store)) delete store[key]
					for (const [k, v] of Object.entries(staged)) store[k] = v
				},
				async rollback() {
					settled = true
				}
			}
		}
	}
}

function buildSeed() {
	return {
		crm_sale_records: [
			{
				_id: 'sale_1220',
				date: '2026-12-20',
				biz_mode: 'bottle',
				price_unit: 'kg',
				unit_price: 10,
				customer_id: 'cust_xu',
				customer_name: '河间-许向东',
				delivery_customer_id: 'cust_xu',
				delivery_customer_name: '河间-许向东',
				vehicle_id: 'veh_24036',
				car_no: '冀A24036',
				out_net_total: 70.5,
				back_net_total: 0,
				total_net_weight: 70.5,
				out_amount: 705,
				back_amount: 0,
				should_receive: 705,
				amount: 705,
				amount_received: 0,
				rounding_amount: 0,
				payment_method: 'on_account',
				payment_status: 'unpaid',
				out_items: [{ bottle_no: 'Y009', bottle_id: 'b_y009', gross: 187.5, tare: 117, net: 70.5 }],
				back_items: [
					{ bottle_no: 'Y080', bottle_id: 'b_y080', gross: 117, tare: 117, net: 0 },
					{ bottle_no: 'Y041', bottle_id: 'b_y041', gross: 117, tare: 117, net: 0 }
				],
				created_at: 1797954024174,
				updated_at: 1797954024174
			}
		],
		crm_customers: [
			{
				_id: 'cust_xu',
				name: '河间-许向东',
				receivable_balance: 1705,
				net_balance: 1705,
				updated_at: 500
			}
		],
		crm_bottles: [
			{ _id: 'b_y009', bottle_no: 'Y009', tare_weight: 117, is_active: true, status: 'at_customer', current_customer_id: 'cust_xu', current_customer_name: '河间-许向东', updated_at: 100 },
			{ _id: 'b_y015', bottle_no: 'Y015', tare_weight: 118, is_active: true, status: 'in_station', current_customer_id: '', current_customer_name: '', updated_at: 100 },
			{ _id: 'b_y041', bottle_no: 'Y041', tare_weight: 117, is_active: true, status: 'in_station', current_customer_id: '', current_customer_name: '', updated_at: 100 },
			{ _id: 'b_y080', bottle_no: 'Y080', tare_weight: 117, is_active: true, status: 'in_station', current_customer_id: '', current_customer_name: '', updated_at: 100 },
			{ _id: 'b_y140', bottle_no: 'Y140', tare_weight: 117, is_active: true, status: 'unknown', current_customer_id: '', current_customer_name: '', updated_at: 100 }
		],
		crm_bottle_movements: [
			{ _id: 'mv_old_out', bottle_no: 'Y041', type: 'out', date: '2026-03-30', source_id: 'sale_0330', customer_id: 'cust_xu', customer_name: '河间-许向东', net_weight: 70, created_at: 1774926357380 },
			{ _id: 'mv_1220_out_y009', bottle_no: 'Y009', bottle_id: 'b_y009', type: 'out', date: '2026-12-20', source_id: 'sale_1220', customer_id: 'cust_xu', customer_name: '河间-许向东', net_weight: 70.5, created_at: 1797954028810 },
			{ _id: 'mv_1220_back', bottle_no: 'Y041', bottle_id: 'b_y041', type: 'back', date: '2026-12-20', source_id: 'sale_1220', customer_id: 'cust_xu', customer_name: '河间-许向东', net_weight: 0, created_at: 1797954028820 }
		],
		crm_sale_bottle_refs: [
			{ _id: 'ref_y009_sale_1220', sale_id: 'sale_1220', bottle_no: 'Y009', date: '2026-12-20' },
			{ _id: 'ref_y041_sale_1220', sale_id: 'sale_1220', bottle_no: 'Y041', date: '2026-12-20' }
		],
		crm_vehicle_cargo_batches: [
			{
				_id: 'batch_load_y009',
				vehicleId: 'veh_24036',
				saleId: '',
				direction: 'load',
				revision: 16,
				bottles: [{ id: 'b_y009', no: 'Y009', kind: 'full' }]
			},
			{
				_id: 'batch_sale_out',
				vehicleId: 'veh_24036',
				saleId: 'sale_1220',
				direction: 'sale_out',
				revision: 17,
				bottles: [{ id: 'b_y009', no: 'Y009', kind: 'full', saleId: 'sale_1220' }]
			},
			{
				_id: 'batch_sale_back',
				vehicleId: 'veh_24036',
				saleId: 'sale_1220',
				direction: 'sale_back',
				revision: 18,
				bottles: [{ id: 'b_y041', no: 'Y041', kind: 'empty', saleId: 'sale_1220' }]
			},
			{
				_id: 'batch_unload',
				vehicleId: 'veh_24036',
				saleId: '',
				direction: 'unload',
				revision: 19,
				bottles: [{ id: 'b_y041', no: 'Y041', kind: 'empty' }]
			}
		],
		crm_vehicle_cargo_heads: [
			{ _id: 'veh_24036', revision: 19, bottles: [] }
		],
		crm_vehicle_cargo_bottles: [],
		crm_bottle_cycles: [
			{
				_id: 'cyc_y009',
				bottle_id: 'b_y009',
				bottle_no: 'Y009',
				state: 'at_customer',
				revision: 3,
				filling: { source_id: 'fill_y009', at: 1797900000000 },
				truck_load: { source_id: 'batch_load_y009' },
				sale_out: { source_id: 'sale_1220', gross_weight: 187.5, tare_weight: 117, net_weight: 70.5, delivery_customer_id: 'cust_xu', customer_name: '河间-许向东', at: 1797954024174 },
				sale_back: null,
				event_keys: [
					'filling:fill_y009:b_y009',
					'truck_load:vehicle_cargo:batch_load_y009:b_y009',
					'sale_out:sale:sale_1220:b_y009'
				],
				bypasses: []
			},
			{
				_id: 'cyc_y041',
				bottle_id: 'b_y041',
				bottle_no: 'Y041',
				state: 'at_station_unloaded',
				revision: 4,
				sale_out: { source_id: 'sale_0330', delivery_customer_id: 'cust_xu', customer_name: '河间-许向东', at: 1774926357380 },
				sale_back: { source_id: 'sale_1220', sale_date: '2026-12-20', gross_weight: 117, tare_weight: 117, net_weight: 0 },
				unload: { source_id: 'batch_unload' },
				event_keys: [
					'sale_out:sale:sale_0330:b_y041',
					'sale_back:sale:sale_1220:b_y041',
					'truck_unload_empty:vehicle_cargo:batch_unload:b_y041'
				],
				bypasses: [{ type: 'web_manual_sale_back' }]
			}
		],
		crm_bottle_cycle_heads: [
			{
				_id: 'head_b_y009',
				bottle_id: 'b_y009',
				bottle_no: 'Y009',
				state: 'at_customer',
				customer_id: 'cust_xu',
				customer_name: '河间-许向东',
				revision: 3
			},
			{
				_id: 'head_b_y041',
				bottle_id: 'b_y041',
				bottle_no: 'Y041',
				state: 'at_station_unloaded',
				customer_id: '',
				customer_name: '',
				revision: 4
			}
		],
		crm_gas_inventory_movements: [
			{
				_id: 'inv_sale_1220',
				source_type: 'sale',
				source_id: 'sale_1220',
				movement_kind: 'sale_bottle',
				asset_delta_t: -0.0705,
				station_delta_t: 0,
				in_bottle_delta_t: -0.0705,
				meta: { biz_mode: 'bottle', q_kg: 70.5, inventory_scope: 'bottle' },
				updated_at: 1797954024174
			}
		],
		crm_vouchers: [
			{
				_id: 'v_sale_1220',
				source: 'sale:sale_1220',
				voucher_no: 'XS-20261220-sale_1220',
				date: '2026-12-20',
				period: '2026-12',
				status: 'draft',
				total_debit: 705,
				total_credit: 705,
				updated_at: 1797954024174
			}
		],
		crm_voucher_entries: [
			{ _id: 've_1', voucher_id: 'v_sale_1220', account_code: '1122', direction: 'debit', amount: 705 },
			{ _id: 've_2', voucher_id: 'v_sale_1220', account_code: '6001', direction: 'credit', amount: 705 }
		],
		crm_customer_allocations: [],
		crm_customer_receipts: [],
		crm_fillings: [],
		crm_operation_logs: []
	}
}

const superadminUser = { _id: 'u_super', username: 'superadmin', role: 'superadmin', is_active: true }
const plainAdminUser = { _id: 'u_admin', username: 'admin1', role: 'admin', is_active: true, page_permissions: {} }
const viewOnlyAdmin = {
	_id: 'u_view',
	username: 'viewer',
	role: 'admin',
	is_active: true,
	page_permissions: { [REPAIR_PAGE_PATH]: { view: true, update: false } }
}
const grantedAdmin = {
	_id: 'u_granted',
	username: 'operator',
	role: 'admin',
	is_active: true,
	page_permissions: { [REPAIR_PAGE_PATH]: { view: true, update: true } }
}
const pdaUser = {
	_id: 'u_pda',
	username: 'pda1',
	role: 'pda_operator',
	role_template: 'pda_operator',
	is_active: true,
	page_permissions: { [REPAIR_PAGE_PATH]: { view: true, update: true } }
}
const safetyUser = {
	_id: 'u_safety',
	username: 'safety1',
	role: 'safety_inspector',
	role_template: 'safety_inspector',
	is_active: true,
	page_permissions: { [REPAIR_PAGE_PATH]: { view: true, update: true } }
}

test('权限注册表已同步统一文案「销售详情-单据修复工具」且默认仅 superadmin 可见', () => {
	for (const reg of [commonRegistry, saleRegistry, userRegistry, authRegistry]) {
		const entry = reg.PAGE_REGISTRY_MAP[REPAIR_PAGE_PATH]
		assert.ok(entry, '缺少 /pages/sale/back-bottle-repair 注册项')
		assert.equal(entry.label, '销售详情-单据修复工具')
		assert.equal(entry.group, 'salesSensitive')
		assert.equal(entry.supports.view, true)
		assert.equal(entry.supports.update, true)
	}
	assert.equal(pageAcl.hasPagePermission(superadminUser, REPAIR_PAGE_PATH, 'view'), true)
	assert.equal(pageAcl.hasPagePermission(superadminUser, REPAIR_PAGE_PATH, 'update'), true)
	assert.equal(pageAcl.hasPagePermission(plainAdminUser, REPAIR_PAGE_PATH, 'view'), false)
	assert.equal(pageAcl.hasPagePermission(grantedAdmin, REPAIR_PAGE_PATH, 'update'), true)
})

test('未授权账号、只读账号、PDA 账号、安全员及隐藏客户/待办锁/手机锁均严格拦截', async () => {
	const db = createMockDb(buildSeed())
	const svc = createSaleBackBottleRepair({
		db,
		command: db.command,
		acl: {
			...pageAcl,
			isSafetyInspector: (u) => u?.role === 'safety_inspector' || u?.role_template === 'safety_inspector'
		}
	})

	assert.equal((await svc.previewSaleRepairV2(plainAdminUser, { mode: 'out_replace', recordId: 'sale_1220', old_bottle_no: 'Y009', new_bottle_no: 'Y015' })).code, 403)
	assert.equal((await svc.previewSaleRepairV2(pdaUser, { mode: 'weight_fix', recordId: 'sale_1220', item_side: 'out', bottle_no: 'Y009', new_net: 68 })).code, 403)
	assert.equal((await svc.previewSaleRepairV2(safetyUser, { mode: 'back_replace', recordId: 'sale_1220', old_bottle_no: 'Y041', new_bottle_no: 'Y140' })).code, 403)

	const rViewPreview = await svc.previewBackBottleRepairV1(viewOnlyAdmin, { recordId: 'sale_1220', old_bottle_no: 'Y041', new_bottle_no: 'Y140' })
	assert.equal(rViewPreview.code, 0)
	assert.equal(rViewPreview.data.can_apply, true)

	const rViewApply = await svc.applyBackBottleRepairV1(viewOnlyAdmin, {
		recordId: 'sale_1220',
		old_bottle_no: 'Y041',
		new_bottle_no: 'Y140',
		preview_digest: rViewPreview.data.preview_digest,
		operation_id: 'op_view_only_123456'
	})
	assert.equal(rViewApply.code, 403)

	// 隐藏客户隔离 + 网页待办锁 + 手机单锁
	const svcHidden = createSaleBackBottleRepair({ db, command: db.command, acl: pageAcl, isHiddenSale: async () => true })
	const pvHidden = await svcHidden.previewSaleRepairV2(superadminUser, { mode: 'out_replace', recordId: 'sale_1220', old_bottle_no: 'Y009', new_bottle_no: 'Y015' })
	assert.equal(pvHidden.data.can_apply, false)
	assert.ok(pvHidden.data.issues.some((m) => m.includes('未找到对应销售单')))

	const svcWebLock = createSaleBackBottleRepair({ db, command: db.command, acl: pageAcl, webSaleGuard: async () => { throw new Error('网页待办未完成') } })
	const pvWebLock = await svcWebLock.previewSaleRepairV2(superadminUser, { mode: 'weight_fix', recordId: 'sale_1220', item_side: 'out', bottle_no: 'Y009', new_net: 68 })
	assert.equal(pvWebLock.data.can_apply, false)
	assert.ok(pvWebLock.data.issues.some((m) => m.includes('网页待办未完成')))

	const svcMobileLock = createSaleBackBottleRepair({ db, command: db.command, acl: pageAcl, mobileSaleGuard: async () => ({ msg: '手机单锁生效中' }) })
	const pvMobileLock = await svcMobileLock.previewSaleRepairV2(superadminUser, { mode: 'weight_fix', recordId: 'sale_1220', item_side: 'out', bottle_no: 'Y009', new_net: 68 })
	assert.equal(pvMobileLock.data.can_apply, false)
	assert.ok(pvMobileLock.data.issues.some((m) => m.includes('手机单锁生效中')))
})

test('一期回归：回瓶替换全链路、幂等复调、冲突拦截、并发过期与失败回滚', async () => {
	const db = createMockDb(buildSeed())
	const svc = createSaleBackBottleRepair({ db, command: db.command, acl: pageAcl })

	const preview = await svc.previewBackBottleRepairV1(grantedAdmin, {
		recordId: 'sale_1220',
		old_bottle_no: 'y041',
		new_bottle_no: ' y140 '
	})
	assert.equal(preview.code, 0)
	assert.equal(preview.data.can_apply, true)
	assert.equal(preview.data.summary.affected_counts.vehicle_cargo_batches, 2)
	assert.equal(preview.data.summary.affected_counts.bottle_cycle_docs, 2)

	const opId = 'repair_sale_1220_y041_y140_v1'
	const apply1 = await svc.applyBackBottleRepairV1(grantedAdmin, {
		recordId: 'sale_1220',
		old_bottle_no: 'Y041',
		new_bottle_no: 'Y140',
		preview_digest: preview.data.preview_digest,
		operation_id: opId,
		reason: '核实底单 Y041 实为 Y140'
	}, 'req_1')
	assert.equal(apply1.code, 0)
	assert.equal(apply1.data.idempotent, false)
	assert.equal(apply1.data.readback.all_verified, true)
	assert.equal(db.store.crm_operation_logs[0]._id, auditLogId(opId, 'back_replace'))

	const apply2 = await svc.applyBackBottleRepairV1(grantedAdmin, {
		recordId: 'sale_1220',
		old_bottle_no: 'Y041',
		new_bottle_no: 'Y140',
		preview_digest: preview.data.preview_digest,
		operation_id: opId
	}, 'req_2')
	assert.equal(apply2.code, 0)
	assert.equal(apply2.data.idempotent, true)
	assert.equal(apply2.data.readback.all_verified, true)

	const conflict = await svc.applyBackBottleRepairV1(grantedAdmin, {
		recordId: 'sale_1220',
		old_bottle_no: 'Y041',
		new_bottle_no: 'Y141',
		preview_digest: preview.data.preview_digest,
		operation_id: opId
	}, 'req_3')
	assert.equal(conflict.code, 409)
	assert.equal(conflict.error_code, 'REPAIR_OPERATION_CONFLICT')

	// 事务中途失败原子回滚
	const dbFail = createMockDb(buildSeed(), { failOnCollection: 'crm_bottles' })
	const svcFail = createSaleBackBottleRepair({ db: dbFail, command: dbFail.command, acl: pageAcl })
	const pvFail = await svcFail.previewBackBottleRepairV1(superadminUser, { recordId: 'sale_1220', old_bottle_no: 'Y041', new_bottle_no: 'Y140' })
	const failedApply = await svcFail.applyBackBottleRepairV1(superadminUser, {
		recordId: 'sale_1220',
		old_bottle_no: 'Y041',
		new_bottle_no: 'Y140',
		preview_digest: pvFail.data.preview_digest,
		operation_id: 'op_rollback_test_12345'
	})
	assert.equal(failedApply.code, 500)
	assert.deepEqual(dbFail.store.crm_sale_records[0].back_items.map((x) => x.bottle_no), ['Y080', 'Y041'])
	assert.equal(dbFail.store.crm_operation_logs.length, 0)
})

test('二期出瓶替换（按瓶结算 / 净重不变）：同步修正 load/sale_out/闭环/两瓶归属，账务零变动', async () => {
	const seed = buildSeed()
	seed.crm_sale_records[0].price_unit = 'bottle'
	seed.crm_sale_records[0].unit_price = 500
	seed.crm_sale_records[0].should_receive = 500
	seed.crm_sale_records[0].out_amount = 500
	seed.crm_vouchers[0].total_debit = 500
	seed.crm_vouchers[0].total_credit = 500
	const db = createMockDb(seed)
	const svc = createSaleBackBottleRepair({ db, command: db.command, acl: pageAcl })

	const pv = await svc.previewSaleRepairV2(grantedAdmin, {
		mode: 'out_replace',
		recordId: 'sale_1220',
		old_bottle_no: 'Y009',
		new_bottle_no: 'Y015'
	})
	assert.equal(pv.code, 0)
	assert.equal(pv.data.can_apply, true)
	assert.equal(pv.data.summary.money_diff.should_delta, 0)
	assert.equal(pv.data.summary.affected_counts.vehicle_cargo_batches, 2) // load + sale_out
	assert.equal(pv.data.summary.affected_counts.voucher_docs, 0)

	const opId = 'op_out_bottle_price_12345'
	const res = await svc.applySaleRepairV2(grantedAdmin, {
		mode: 'out_replace',
		recordId: 'sale_1220',
		old_bottle_no: 'Y009',
		new_bottle_no: 'Y015',
		preview_digest: pv.data.preview_digest,
		operation_id: opId,
		reason: '底单出瓶实为 Y015'
	}, 'req_out_1')
	assert.equal(res.code, 0)
	assert.equal(res.data.readback.all_verified, true)
	// 验证 load 和 sale_out 批次均替换为 Y015
	assert.equal(db.store.crm_vehicle_cargo_batches[0].bottles[0].no, 'Y015')
	assert.equal(db.store.crm_vehicle_cargo_batches[1].bottles[0].no, 'Y015')
	// 两瓶归属与闭环
	const bOld = db.store.crm_bottles.find((b) => b._id === 'b_y009')
	const bNew = db.store.crm_bottles.find((b) => b._id === 'b_y015')
	assert.equal(bOld.status, 'in_station')
	assert.equal(bNew.status, 'at_customer')
	assert.equal(bNew.current_customer_name, '河间-许向东')
	const headOld = db.store.crm_bottle_cycle_heads.find((h) => h.bottle_id === 'b_y009')
	assert.equal(headOld.state, 'filled_in_station')
	// 账务零变动
	assert.equal(db.store.crm_customers[0].receivable_balance, 1705)
	assert.equal(db.store.crm_vouchers[0].total_debit, 500)
})

test('二期出瓶替换（按公斤结算且净重变化）：同步重算应收、客户余额、库存流水与草稿凭证 + 幂等复调', async () => {
	const db = createMockDb(buildSeed())
	const svc = createSaleBackBottleRepair({ db, command: db.command, acl: pageAcl })

	// 原 Y009 净重 70.5kg（应收 705），替换为 Y015（皮重 118）且新净重 65.5kg（新毛重 183.5，新应收 655，差额 -50）
	const pv = await svc.previewSaleRepairV2(grantedAdmin, {
		mode: 'out_replace',
		recordId: 'sale_1220',
		old_bottle_no: 'Y009',
		new_bottle_no: 'Y015',
		new_gross: 183.5,
		new_net: 65.5
	})
	assert.equal(pv.code, 0)
	assert.equal(pv.data.can_apply, true)
	assert.equal(pv.data.summary.money_diff.before_should_receive, 705)
	assert.equal(pv.data.summary.money_diff.after_should_receive, 655)
	assert.equal(pv.data.summary.money_diff.should_delta, -50)
	assert.equal(pv.data.summary.money_diff.voucher_affected, true)
	assert.equal(pv.data.summary.money_diff.inventory_affected, true)

	const opId = 'op_out_kg_delta_123456'
	const res1 = await svc.applySaleRepairV2(grantedAdmin, {
		mode: 'out_replace',
		recordId: 'sale_1220',
		old_bottle_no: 'Y009',
		new_bottle_no: 'Y015',
		new_gross: 183.5,
		new_net: 65.5,
		preview_digest: pv.data.preview_digest,
		operation_id: opId
	}, 'req_out_kg_1')
	assert.equal(res1.code, 0)
	assert.equal(res1.data.readback.all_verified, true)
	assert.equal(db.store.crm_sale_records[0].should_receive, 655)
	assert.equal(db.store.crm_customers[0].receivable_balance, 1655)
	assert.equal(db.store.crm_customers[0].net_balance, 1655)
	assert.equal(db.store.crm_gas_inventory_movements[0].meta.q_kg, 65.5)
	assert.equal(db.store.crm_gas_inventory_movements[0].in_bottle_delta_t, -0.0655)
	assert.equal(db.store.crm_vouchers[0].total_debit, 655)
	assert.equal(db.store.crm_vouchers[0].total_credit, 655)
	assert.equal(db.store.crm_voucher_entries.length, 2)
	assert.equal(db.store.crm_voucher_entries[0].amount, 655)

	// 幂等复调
	const res2 = await svc.applySaleRepairV2(grantedAdmin, {
		mode: 'out_replace',
		recordId: 'sale_1220',
		old_bottle_no: 'Y009',
		new_bottle_no: 'Y015',
		new_gross: 183.5,
		new_net: 65.5,
		preview_digest: pv.data.preview_digest,
		operation_id: opId
	}, 'req_out_kg_2')
	assert.equal(res2.code, 0)
	assert.equal(res2.data.idempotent, true)
	assert.equal(res2.data.readback.all_verified, true)
	assert.equal(db.store.crm_customers[0].receivable_balance, 1655) // 不会二次扣减

	// 参数冲突拦截
	const conflict = await svc.applySaleRepairV2(grantedAdmin, {
		mode: 'out_replace',
		recordId: 'sale_1220',
		old_bottle_no: 'Y009',
		new_bottle_no: 'Y015',
		new_gross: 184.5,
		new_net: 66.5,
		preview_digest: pv.data.preview_digest,
		operation_id: opId
	}, 'req_out_kg_3')
	assert.equal(conflict.code, 409)
	assert.equal(conflict.error_code, 'REPAIR_OPERATION_CONFLICT')
})

test('二期单瓶重量修正（出瓶改重 + 回瓶改重与起始损耗联动 + 皮重一致性校验）', async () => {
	// 1. 皮重一致性校验失败拦截
	const dbBad = createMockDb(buildSeed())
	const svcBad = createSaleBackBottleRepair({ db: dbBad, command: dbBad.command, acl: pageAcl })
	const pvBad = await svcBad.previewSaleRepairV2(superadminUser, {
		mode: 'weight_fix',
		recordId: 'sale_1220',
		item_side: 'out',
		bottle_no: 'Y009',
		new_gross: 185,
		new_net: 70 // 185 - 117 = 68 != 70
	})
	assert.equal(pvBad.data.can_apply, false)
	assert.ok(pvBad.data.issues.some((m) => m.includes('不一致')))

	// 2. 出瓶改重全链路（Y009 毛重 187.5 -> 190.0，净重 70.5 -> 73.0，应收 705 -> 730）
	const dbOut = createMockDb(buildSeed())
	const svcOut = createSaleBackBottleRepair({ db: dbOut, command: dbOut.command, acl: pageAcl })
	const pvOut = await svcOut.previewSaleRepairV2(superadminUser, {
		mode: 'weight_fix',
		recordId: 'sale_1220',
		item_side: 'out',
		bottle_no: 'Y009',
		new_gross: 190
	})
	assert.equal(pvOut.code, 0)
	assert.equal(pvOut.data.can_apply, true)
	assert.equal(pvOut.data.summary.new_row.net, 73)
	assert.equal(pvOut.data.summary.money_diff.should_delta, 25)

	const resOut = await svcOut.applySaleRepairV2(superadminUser, {
		mode: 'weight_fix',
		recordId: 'sale_1220',
		item_side: 'out',
		bottle_no: 'Y009',
		new_gross: 190,
		preview_digest: pvOut.data.preview_digest,
		operation_id: 'op_wt_out_fix_123456'
	})
	assert.equal(resOut.code, 0)
	assert.equal(resOut.data.readback.all_verified, true)
	assert.equal(dbOut.store.crm_sale_records[0].should_receive, 730)
	assert.equal(dbOut.store.crm_customers[0].receivable_balance, 1730)
	assert.equal(dbOut.store.crm_bottle_movements.find((m) => m._id === 'mv_1220_out_y009').net_weight, 73)
	assert.equal(dbOut.store.crm_bottle_cycles.find((c) => c._id === 'cyc_y009').sale_out.net_weight, 73)
	assert.equal(dbOut.store.crm_vouchers[0].total_debit, 730)

	// 3. 回瓶改重全链路（Y041 毛重 117 -> 122，净重 0 -> 5，总净重 70.5 -> 65.5，应收 705 -> 655）+ 起始损耗钩子触发
	const startLossCalled = []
	const dbBack = createMockDb(buildSeed())
	const svcBack = createSaleBackBottleRepair({
		db: dbBack,
		command: dbBack.command,
		acl: pageAcl,
		syncStartLoss: async (_u, _tk, nos) => {
			startLossCalled.push(...nos)
			return { ok: true, warning: '' }
		}
	})
	const pvBack = await svcBack.previewSaleRepairV2(superadminUser, {
		mode: 'weight_fix',
		recordId: 'sale_1220',
		item_side: 'back',
		bottle_no: 'Y041',
		new_net: 5
	})
	assert.equal(pvBack.code, 0)
	assert.equal(pvBack.data.can_apply, true)
	assert.equal(pvBack.data.summary.new_row.gross, 122)
	assert.equal(pvBack.data.summary.money_diff.should_delta, -50)

	const resBack = await svcBack.applySaleRepairV2(superadminUser, {
		mode: 'weight_fix',
		recordId: 'sale_1220',
		item_side: 'back',
		bottle_no: 'Y041',
		new_net: 5,
		preview_digest: pvBack.data.preview_digest,
		operation_id: 'op_wt_back_fix_123456'
	})
	assert.equal(resBack.code, 0)
	assert.equal(resBack.data.readback.all_verified, true)
	assert.deepEqual(startLossCalled, ['Y041'])
	assert.equal(dbBack.store.crm_sale_records[0].should_receive, 655)
	assert.equal(dbBack.store.crm_customers[0].receivable_balance, 1655)
	assert.equal(dbBack.store.crm_gas_inventory_movements[0].meta.q_kg, 65.5)
	assert.equal(dbBack.store.crm_vouchers[0].total_debit, 655)
})

test('红线阻断：已过账凭证、收款核销冲突、闭环状态分裂、并发 CAS 拒绝与事务失败回滚', async () => {
	// 1. 已过账凭证（posted）必须阻断金额变更
	const postedSeed = buildSeed()
	postedSeed.crm_vouchers[0].status = 'posted'
	const dbPosted = createMockDb(postedSeed)
	const svcPosted = createSaleBackBottleRepair({ db: dbPosted, command: dbPosted.command, acl: pageAcl })
	const pvPosted = await svcPosted.previewSaleRepairV2(superadminUser, {
		mode: 'weight_fix',
		recordId: 'sale_1220',
		item_side: 'out',
		bottle_no: 'Y009',
		new_net: 68
	})
	assert.equal(pvPosted.data.can_apply, false)
	assert.ok(pvPosted.data.issues.some((m) => m.includes('已过账')))

	// 2. 存在有效收款核销分配必须阻断金额变更
	const allocSeed = buildSeed()
	allocSeed.crm_customer_allocations.push({ _id: 'alloc_1', target_id: 'sale_1220', status: 'active', amount: 200 })
	const dbAlloc = createMockDb(allocSeed)
	const svcAlloc = createSaleBackBottleRepair({ db: dbAlloc, command: dbAlloc.command, acl: pageAcl })
	const pvAlloc = await svcAlloc.previewSaleRepairV2(superadminUser, {
		mode: 'weight_fix',
		recordId: 'sale_1220',
		item_side: 'out',
		bottle_no: 'Y009',
		new_net: 68
	})
	assert.equal(pvAlloc.data.can_apply, false)
	assert.ok(pvAlloc.data.issues.some((m) => m.includes('收款核销')))

	// 3. 新出瓶已有冲突活跃闭环头表（at_customer）阻断防分裂
	const splitSeed = buildSeed()
	splitSeed.crm_bottle_cycle_heads.push({ _id: 'head_b_y015', bottle_id: 'b_y015', bottle_no: 'Y015', state: 'at_customer', revision: 2 })
	const dbSplit = createMockDb(splitSeed)
	const svcSplit = createSaleBackBottleRepair({ db: dbSplit, command: dbSplit.command, acl: pageAcl })
	const pvSplit = await svcSplit.previewSaleRepairV2(superadminUser, {
		mode: 'out_replace',
		recordId: 'sale_1220',
		old_bottle_no: 'Y009',
		new_bottle_no: 'Y015'
	})
	assert.equal(pvSplit.data.can_apply, false)
	assert.ok(pvSplit.data.issues.some((m) => m.includes('状态分裂')))

	// 4. 事务内并发 CAS 拒绝（草稿凭证在事务启动瞬间被并发修改）
	const casSeed = buildSeed()
	let bumped = false
	const dbCas = createMockDb(casSeed, {
		onTxStart(liveStore) {
			if (!bumped) {
				bumped = true
				liveStore.crm_vouchers[0].updated_at += 999
			}
		}
	})
	const svcCas = createSaleBackBottleRepair({ db: dbCas, command: dbCas.command, acl: pageAcl })
	const pvCas = await svcCas.previewSaleRepairV2(superadminUser, {
		mode: 'weight_fix',
		recordId: 'sale_1220',
		item_side: 'out',
		bottle_no: 'Y009',
		new_net: 68
	})
	assert.equal(pvCas.data.can_apply, true)
	const casRes = await svcCas.applySaleRepairV2(superadminUser, {
		mode: 'weight_fix',
		recordId: 'sale_1220',
		item_side: 'out',
		bottle_no: 'Y009',
		new_net: 68,
		preview_digest: pvCas.data.preview_digest,
		operation_id: 'op_cas_voucher_123456'
	})
	assert.equal(casRes.code, 409)
	assert.ok(casRes.msg.includes('并发变化'))
	assert.equal(dbCas.store.crm_sale_records[0].should_receive, 705)
	assert.equal(dbCas.store.crm_customers[0].receivable_balance, 1705)

	// 5. 事务中途在 crm_voucher_entries 失败，确保销售单/客户余额/库存流水全部原子回滚
	const dbTxFail = createMockDb(buildSeed(), { failOnCollection: 'crm_voucher_entries' })
	const svcTxFail = createSaleBackBottleRepair({ db: dbTxFail, command: dbTxFail.command, acl: pageAcl })
	const pvTxFail = await svcTxFail.previewSaleRepairV2(superadminUser, {
		mode: 'weight_fix',
		recordId: 'sale_1220',
		item_side: 'out',
		bottle_no: 'Y009',
		new_net: 68
	})
	const failRes = await svcTxFail.applySaleRepairV2(superadminUser, {
		mode: 'weight_fix',
		recordId: 'sale_1220',
		item_side: 'out',
		bottle_no: 'Y009',
		new_net: 68,
		preview_digest: pvTxFail.data.preview_digest,
		operation_id: 'op_tx_fail_voucher_123'
	})
	assert.equal(failRes.code, 500)
	assert.equal(dbTxFail.store.crm_sale_records[0].should_receive, 705)
	assert.equal(dbTxFail.store.crm_customers[0].receivable_balance, 1705)
	assert.equal(dbTxFail.store.crm_gas_inventory_movements[0].meta.q_kg, 70.5)
	assert.equal(dbTxFail.store.crm_operation_logs.length, 0)
})

test('纯数字瓶号 Number/String 双向兼容（出瓶替换 + 改重 + 后续充装拦截）', async () => {
	const numSeed = buildSeed()
	numSeed.crm_sale_records[0].out_items = [{ bottle_no: '9', bottle_id: 'b_9', gross: 187.5, tare: 117, net: 70.5 }]
	numSeed.crm_sale_records[0].back_items = []
	numSeed.crm_bottles = [
		{ _id: 'b_9', bottle_no: 9, tare_weight: 117, is_active: true, status: 'at_customer', current_customer_id: 'cust_xu', current_customer_name: '河间-许向东', updated_at: 100 },
		{ _id: 'b_15', bottle_no: 15, tare_weight: 117, is_active: true, status: 'in_station', current_customer_id: '', current_customer_name: '', updated_at: 100 }
	]
	numSeed.crm_bottle_movements = [
		{ _id: 'mv_9', bottle_no: 9, bottle_id: 'b_9', type: 'out', date: '2026-12-20', source_id: 'sale_1220', customer_id: 'cust_xu', customer_name: '河间-许向东', net_weight: 70.5, created_at: 1797954028810 }
	]
	numSeed.crm_sale_bottle_refs = []
	numSeed.crm_vehicle_cargo_batches = []
	numSeed.crm_bottle_cycles = []
	numSeed.crm_bottle_cycle_heads = []
	numSeed.crm_fillings = [{ _id: 'f_15', bottle_no: 15, date: '2026-12-22', fill_weight: 66 }]

	// 新瓶 15 有 Number 类型后续充装 -> 阻断
	const dbBlock = createMockDb(numSeed)
	const svcBlock = createSaleBackBottleRepair({ db: dbBlock, command: dbBlock.command, acl: pageAcl })
	const pvBlock = await svcBlock.previewSaleRepairV2(superadminUser, {
		mode: 'out_replace',
		recordId: 'sale_1220',
		old_bottle_no: '9',
		new_bottle_no: '15'
	})
	assert.equal(pvBlock.data.can_apply, false)
	assert.ok(pvBlock.data.issues.some((m) => m.includes('已有新的充装记录')))

	// 移除后续充装后，出瓶替换为纯数字 15 并改重应全量通过
	numSeed.crm_fillings = []
	const dbOk = createMockDb(numSeed)
	const svcOk = createSaleBackBottleRepair({ db: dbOk, command: dbOk.command, acl: pageAcl })
	const pvOk = await svcOk.previewSaleRepairV2(superadminUser, {
		mode: 'out_replace',
		recordId: 'sale_1220',
		old_bottle_no: '9',
		new_bottle_no: '15',
		new_net: 68
	})
	assert.equal(pvOk.data.can_apply, true)
	const resOk = await svcOk.applySaleRepairV2(superadminUser, {
		mode: 'out_replace',
		recordId: 'sale_1220',
		old_bottle_no: '9',
		new_bottle_no: '15',
		new_net: 68,
		preview_digest: pvOk.data.preview_digest,
		operation_id: 'op_num_out_replace_123'
	})
	assert.equal(resOk.code, 0)
	assert.equal(resOk.data.readback.all_verified, true)
	assert.equal(dbOk.store.crm_sale_records[0].should_receive, 680)
})

test('Code Review 回归：新出瓶闭环同步推进防分裂 + 缺轮次阻断 + payment_status 自动重算', async () => {
	// 1. 新出瓶 Y015 已有 filled_in_station 头表 + 活跃轮次：替换后同步推进到 at_customer 且全量回读通过
	const seedAdvance = buildSeed()
	seedAdvance.crm_bottle_cycle_heads.push({
		_id: 'head_b_y015',
		bottle_id: 'b_y015',
		bottle_no: 'Y015',
		state: 'filled_in_station',
		customer_id: '',
		customer_name: '',
		revision: 2
	})
	seedAdvance.crm_bottle_cycles.push({
		_id: 'cyc_y015',
		bottle_id: 'b_y015',
		bottle_no: 'Y015',
		state: 'filled_in_station',
		revision: 2,
		filling: { source_id: 'fill_y015', at: 1797900000000 },
		sale_out: null,
		sale_back: null,
		event_keys: ['filling:fill_y015:b_y015']
	})
	const dbAdv = createMockDb(seedAdvance)
	const svcAdv = createSaleBackBottleRepair({ db: dbAdv, command: dbAdv.command, acl: pageAcl })
	const pvAdv = await svcAdv.previewSaleRepairV2(superadminUser, {
		mode: 'out_replace',
		recordId: 'sale_1220',
		old_bottle_no: 'Y009',
		new_bottle_no: 'Y015'
	})
	assert.equal(pvAdv.data.can_apply, true)
	const resAdv = await svcAdv.applySaleRepairV2(superadminUser, {
		mode: 'out_replace',
		recordId: 'sale_1220',
		old_bottle_no: 'Y009',
		new_bottle_no: 'Y015',
		preview_digest: pvAdv.data.preview_digest,
		operation_id: 'op_new_cycle_advance_12'
	})
	assert.equal(resAdv.code, 0)
	assert.equal(resAdv.data.readback.all_verified, true)
	assert.equal(dbAdv.store.crm_bottle_cycle_heads.find((h) => h._id === 'head_b_y015').state, 'at_customer')
	assert.equal(dbAdv.store.crm_bottle_cycles.find((c) => c._id === 'cyc_y015').sale_out.source_id, 'sale_1220')

	// 2. 新出瓶有 filled_in_station 头表但缺对应活跃轮次 -> 阻断防分裂
	const seedBroken = buildSeed()
	seedBroken.crm_bottle_cycle_heads.push({
		_id: 'head_b_y015',
		bottle_id: 'b_y015',
		bottle_no: 'Y015',
		state: 'filled_in_station',
		revision: 2
	})
	const dbBroken = createMockDb(seedBroken)
	const svcBroken = createSaleBackBottleRepair({ db: dbBroken, command: dbBroken.command, acl: pageAcl })
	const pvBroken = await svcBroken.previewSaleRepairV2(superadminUser, {
		mode: 'out_replace',
		recordId: 'sale_1220',
		old_bottle_no: 'Y009',
		new_bottle_no: 'Y015'
	})
	assert.equal(pvBroken.data.can_apply, false)
	assert.ok(pvBroken.data.issues.some((m) => m.includes('状态分裂')))

	// 3. 原单部分收款（实收 655 / 应收 705 / partial），改重后应收降为 655，payment_status 自动重算为 paid
	const seedPay = buildSeed()
	seedPay.crm_sale_records[0].amount_received = 655
	seedPay.crm_sale_records[0].payment_method = 'wechat'
	seedPay.crm_sale_records[0].payment_status = 'partial'
	const dbPay = createMockDb(seedPay)
	const svcPay = createSaleBackBottleRepair({ db: dbPay, command: dbPay.command, acl: pageAcl })
	const pvPay = await svcPay.previewSaleRepairV2(superadminUser, {
		mode: 'weight_fix',
		recordId: 'sale_1220',
		item_side: 'out',
		bottle_no: 'Y009',
		new_net: 65.5
	})
	assert.equal(pvPay.data.can_apply, true)
	const resPay = await svcPay.applySaleRepairV2(superadminUser, {
		mode: 'weight_fix',
		recordId: 'sale_1220',
		item_side: 'out',
		bottle_no: 'Y009',
		new_net: 65.5,
		preview_digest: pvPay.data.preview_digest,
		operation_id: 'op_pay_status_paid_123'
	})
	assert.equal(resPay.code, 0)
	assert.equal(resPay.data.readback.all_verified, true)
	assert.equal(dbPay.store.crm_sale_records[0].payment_status, 'paid')

	// 4. 第二轮 Review：同批 load 已含新旧两瓶时，替换后不产生重复瓶号
	const seedDupLoad = buildSeed()
	seedDupLoad.crm_vehicle_cargo_batches[0].bottles.push({ id: 'b_y015', no: 'Y015', kind: 'full' })
	const dbDupLoad = createMockDb(seedDupLoad)
	const svcDupLoad = createSaleBackBottleRepair({ db: dbDupLoad, command: dbDupLoad.command, acl: pageAcl })
	const pvDupLoad = await svcDupLoad.previewSaleRepairV2(superadminUser, {
		mode: 'out_replace',
		recordId: 'sale_1220',
		old_bottle_no: 'Y009',
		new_bottle_no: 'Y015'
	})
	const resDupLoad = await svcDupLoad.applySaleRepairV2(superadminUser, {
		mode: 'out_replace',
		recordId: 'sale_1220',
		old_bottle_no: 'Y009',
		new_bottle_no: 'Y015',
		preview_digest: pvDupLoad.data.preview_digest,
		operation_id: 'op_dedup_load_batch_12'
	})
	assert.equal(resDupLoad.code, 0)
	assert.equal(resDupLoad.data.readback.all_verified, true)
	assert.equal(dbDupLoad.store.crm_vehicle_cargo_batches[0].bottles.filter((b) => b.no === 'Y015').length, 1)

	// 5. 第二轮 Review：修正后应收小于本单抹零金额时必须阻断
	const seedRound = buildSeed()
	seedRound.crm_sale_records[0].rounding_amount = 100
	const dbRound = createMockDb(seedRound)
	const svcRound = createSaleBackBottleRepair({ db: dbRound, command: dbRound.command, acl: pageAcl })
	const pvRound = await svcRound.previewSaleRepairV2(superadminUser, {
		mode: 'weight_fix',
		recordId: 'sale_1220',
		item_side: 'out',
		bottle_no: 'Y009',
		new_net: 5 // 新应收 50 < 抹零 100
	})
	assert.equal(pvRound.data.can_apply, false)
	assert.ok(pvRound.data.issues.some((m) => m.includes('抹零')))

	// 6. 第三轮 Review：同日早于本单的充装不误拦，同日晚于本单的充装必须阻断
	const seedSameDayEarly = buildSeed()
	seedSameDayEarly.crm_fillings.push({ _id: 'f_early', bottle_no: 'Y015', date: '2026-12-20', created_at: 1797954000000 })
	const dbEarly = createMockDb(seedSameDayEarly)
	const svcEarly = createSaleBackBottleRepair({ db: dbEarly, command: dbEarly.command, acl: pageAcl })
	const pvEarly = await svcEarly.previewSaleRepairV2(superadminUser, {
		mode: 'out_replace',
		recordId: 'sale_1220',
		old_bottle_no: 'Y009',
		new_bottle_no: 'Y015'
	})
	assert.equal(pvEarly.data.can_apply, true)

	const seedSameDayLate = buildSeed()
	seedSameDayLate.crm_fillings.push({ _id: 'f_late', bottle_no: 'Y015', date: '2026-12-20', created_at: 1797954099999 })
	const dbLate = createMockDb(seedSameDayLate)
	const svcLate = createSaleBackBottleRepair({ db: dbLate, command: dbLate.command, acl: pageAcl })
	const pvLate = await svcLate.previewSaleRepairV2(superadminUser, {
		mode: 'out_replace',
		recordId: 'sale_1220',
		old_bottle_no: 'Y009',
		new_bottle_no: 'Y015'
	})
	assert.equal(pvLate.data.can_apply, false)
	assert.ok(pvLate.data.issues.some((m) => m.includes('已有新的充装记录')))
})
