'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const { createSaleBackBottleRepair, REPAIR_PAGE_PATH, auditLogId } = require('../uniCloud-alipay/cloudfunctions/crm-sale/saleBackBottleRepair')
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
		} else if (val !== cond) {
			return false
		}
	}
	return true
}

function createMockDb(seed = {}, { failOnCollection = null } = {}) {
	const store = {}
	for (const [name, docs] of Object.entries(seed)) {
		store[name] = clone(docs)
	}
	const command = {
		in: (values) => ({ __op: 'in', values }),
		gt: (value) => ({ __op: 'gt', value })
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
				customer_id: 'cust_xu',
				customer_name: '河间-许向东',
				delivery_customer_id: 'cust_xu',
				delivery_customer_name: '河间-许向东',
				vehicle_id: 'veh_24036',
				car_no: '冀A24036',
				should_receive: 18900,
				out_items: [{ bottle_no: 'Y009', gross: 187.5, tare: 117, net: 70.5 }],
				back_items: [
					{ bottle_no: 'Y080', gross: 117, tare: 117, net: 0 },
					{ bottle_no: 'Y041', gross: 117, tare: 117, net: 0 }
				],
				created_at: 1797954024174,
				updated_at: 1797954024174
			}
		],
		crm_bottles: [
			{ _id: 'b_y041', bottle_no: 'Y041', tare_weight: 117, is_active: true, status: 'in_station', current_customer_id: '', current_customer_name: '', updated_at: 100 },
			{ _id: 'b_y140', bottle_no: 'Y140', tare_weight: 117, is_active: true, status: 'unknown', current_customer_id: '', current_customer_name: '', updated_at: 100 }
		],
		crm_bottle_movements: [
			{ _id: 'mv_old_out', bottle_no: 'Y041', type: 'out', date: '2026-03-30', source_id: 'sale_0330', customer_id: 'cust_xu', customer_name: '河间-许向东', created_at: 1774926357380 },
			{ _id: 'mv_1220_back', bottle_no: 'Y041', type: 'back', date: '2026-12-20', source_id: 'sale_1220', customer_id: 'cust_xu', customer_name: '河间-许向东', created_at: 1797954028820 }
		],
		crm_sale_bottle_refs: [
			{ _id: 'ref_y041_sale_1220', sale_id: 'sale_1220', bottle_no: 'Y041', date: '2026-12-20' }
		],
		crm_vehicle_cargo_batches: [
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
				_id: 'cyc_y041',
				bottle_id: 'b_y041',
				bottle_no: 'Y041',
				state: 'at_station_unloaded',
				revision: 4,
				sale_out: { source_id: 'sale_0330', delivery_customer_id: 'cust_xu', customer_name: '河间-许向东', at: 1774926357380 },
				sale_back: { source_id: 'sale_1220', sale_date: '2026-12-20' },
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
				_id: 'head_b_y041',
				bottle_id: 'b_y041',
				bottle_no: 'Y041',
				state: 'at_station_unloaded',
				customer_id: '',
				customer_name: '',
				revision: 4
			}
		],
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

test('权限注册表已同步注册 /pages/sale/back-bottle-repair 且默认仅 superadmin 可见', () => {
	for (const reg of [commonRegistry, saleRegistry, userRegistry, authRegistry]) {
		const entry = reg.PAGE_REGISTRY_MAP[REPAIR_PAGE_PATH]
		assert.ok(entry, '缺少 /pages/sale/back-bottle-repair 注册项')
		assert.equal(entry.group, 'salesSensitive')
		assert.equal(entry.supports.view, true)
		assert.equal(entry.supports.update, true)
	}
	assert.equal(pageAcl.hasPagePermission(superadminUser, REPAIR_PAGE_PATH, 'view'), true)
	assert.equal(pageAcl.hasPagePermission(superadminUser, REPAIR_PAGE_PATH, 'update'), true)
	assert.equal(pageAcl.hasPagePermission(plainAdminUser, REPAIR_PAGE_PATH, 'view'), false)
	assert.equal(pageAcl.hasPagePermission(grantedAdmin, REPAIR_PAGE_PATH, 'update'), true)
})

test('未授权账号、只读账号及 PDA 账号受到严格权限隔离', async () => {
	const db = createMockDb(buildSeed())
	const svc = createSaleBackBottleRepair({ db, command: db.command, acl: pageAcl })

	const rPlain = await svc.previewBackBottleRepairV1(plainAdminUser, { recordId: 'sale_1220', old_bottle_no: 'Y041', new_bottle_no: 'Y140' })
	assert.equal(rPlain.code, 403)

	const rPda = await svc.previewBackBottleRepairV1(pdaUser, { recordId: 'sale_1220', old_bottle_no: 'Y041', new_bottle_no: 'Y140' })
	assert.equal(rPda.code, 403)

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
})

test('全链路：核查预览 → 原子事务修正 → 全量跨表回读 → 幂等复调与操作号冲突拦截', async () => {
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
	assert.equal(apply1.data.readback.checks.length, 7)

	// 二次相同 operation_id 幂等回执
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
	assert.equal(db.store.crm_operation_logs.length, 1)

	// 同一 operation_id 但参数不同必须报 409 冲突
	const conflict = await svc.applyBackBottleRepairV1(grantedAdmin, {
		recordId: 'sale_1220',
		old_bottle_no: 'Y041',
		new_bottle_no: 'Y141',
		preview_digest: preview.data.preview_digest,
		operation_id: opId
	}, 'req_3')
	assert.equal(conflict.code, 409)
	assert.equal(conflict.error_code, 'REPAIR_OPERATION_CONFLICT')
})

test('并发修改后 preview_digest 过期拦截与事务失败原子回滚', async () => {
	const db = createMockDb(buildSeed())
	const svc = createSaleBackBottleRepair({ db, command: db.command, acl: pageAcl })

	const preview = await svc.previewBackBottleRepairV1(superadminUser, {
		recordId: 'sale_1220',
		old_bottle_no: 'Y041',
		new_bottle_no: 'Y140'
	})
	assert.equal(preview.data.can_apply, true)

	// 模拟并发修改销售单时间戳
	db.store.crm_sale_records[0].updated_at += 1000
	const staleRes = await svc.applyBackBottleRepairV1(superadminUser, {
		recordId: 'sale_1220',
		old_bottle_no: 'Y041',
		new_bottle_no: 'Y140',
		preview_digest: preview.data.preview_digest,
		operation_id: 'op_stale_test_123456'
	})
	assert.equal(staleRes.code, 409)
	assert.equal(staleRes.error_code, 'REPAIR_PREVIEW_STALE')

	// 模拟事务中途失败，确保全表原子回滚无脏写
	const failSeed = buildSeed()
	const dbFail = createMockDb(failSeed, { failOnCollection: 'crm_bottles' })
	const svcFail = createSaleBackBottleRepair({ db: dbFail, command: dbFail.command, acl: pageAcl })
	const pvFail = await svcFail.previewBackBottleRepairV1(superadminUser, {
		recordId: 'sale_1220',
		old_bottle_no: 'Y041',
		new_bottle_no: 'Y140'
	})
	const failedApply = await svcFail.applyBackBottleRepairV1(superadminUser, {
		recordId: 'sale_1220',
		old_bottle_no: 'Y041',
		new_bottle_no: 'Y140',
		preview_digest: pvFail.data.preview_digest,
		operation_id: 'op_rollback_test_12345'
	})
	assert.equal(failedApply.code, 500)
	// 销售单回瓶未被改动，仍是 Y041
	assert.deepEqual(
		dbFail.store.crm_sale_records[0].back_items.map((x) => x.bottle_no),
		['Y080', 'Y041']
	)
	assert.equal(dbFail.store.crm_operation_logs.length, 0)
})

test('业务安全红线：新瓶后续已有充装或他车占用时必须阻断', async () => {
	const seed = buildSeed()
	seed.crm_fillings.push({ _id: 'f_later', bottle_no: 'Y140', date: '2026-12-22', fill_weight: 68 })
	const db = createMockDb(seed)
	const svc = createSaleBackBottleRepair({ db, command: db.command, acl: pageAcl })

	const pv = await svc.previewBackBottleRepairV1(superadminUser, {
		recordId: 'sale_1220',
		old_bottle_no: 'Y041',
		new_bottle_no: 'Y140'
	})
	assert.equal(pv.code, 0)
	assert.equal(pv.data.can_apply, false)
	assert.ok(pv.data.issues.some((m) => m.includes('已有新的充装记录')))

	const blocked = await svc.applyBackBottleRepairV1(superadminUser, {
		recordId: 'sale_1220',
		old_bottle_no: 'Y041',
		new_bottle_no: 'Y140',
		preview_digest: pv.data.preview_digest,
		operation_id: 'op_blocked_test_12345'
	})
	assert.equal(blocked.code, 422)
})

test('P0/P1 修复回归：确定性主键幂等、数字瓶号 Number 兼容、新瓶闭环防分裂、历史无索引回读', async () => {
	// 1. 确定性主键审计日志校验
	const db1 = createMockDb(buildSeed())
	const svc1 = createSaleBackBottleRepair({ db: db1, command: db1.command, acl: pageAcl })
	const pv1 = await svc1.previewBackBottleRepairV1(superadminUser, { recordId: 'sale_1220', old_bottle_no: 'Y041', new_bottle_no: 'Y140' })
	const opId = 'op_deterministic_pk_12345'
	const res1 = await svc1.applyBackBottleRepairV1(superadminUser, {
		recordId: 'sale_1220',
		old_bottle_no: 'Y041',
		new_bottle_no: 'Y140',
		preview_digest: pv1.data.preview_digest,
		operation_id: opId
	})
	assert.equal(res1.code, 0)
	assert.equal(db1.store.crm_operation_logs[0]._id, auditLogId(opId))

	// 2. 纯数字瓶号：老库中 crm_fillings 存为数值 140 时仍能准确拦截后续充装
	const numSeed = buildSeed()
	numSeed.crm_sale_records[0].back_items = [{ bottle_no: '41', gross: 117, tare: 117, net: 0 }]
	numSeed.crm_bottles = [
		{ _id: 'b_41', bottle_no: 41, tare_weight: 117, is_active: true, status: 'in_station', current_customer_id: '', current_customer_name: '', updated_at: 100 },
		{ _id: 'b_140', bottle_no: 140, tare_weight: 117, is_active: true, status: 'unknown', current_customer_id: '', current_customer_name: '', updated_at: 100 }
	]
	numSeed.crm_bottle_movements = [
		{ _id: 'mv_41', bottle_no: 41, type: 'back', date: '2026-12-20', source_id: 'sale_1220', customer_id: 'cust_xu', customer_name: '河间-许向东', created_at: 1797954028820 }
	]
	numSeed.crm_sale_bottle_refs = []
	numSeed.crm_vehicle_cargo_batches = []
	numSeed.crm_bottle_cycles = []
	numSeed.crm_bottle_cycle_heads = []
	numSeed.crm_fillings = [{ _id: 'f_num', bottle_no: 140, date: '2026-12-22', fill_weight: 66 }]
	const dbNumBlock = createMockDb(numSeed)
	const svcNumBlock = createSaleBackBottleRepair({ db: dbNumBlock, command: dbNumBlock.command, acl: pageAcl })
	const pvNumBlock = await svcNumBlock.previewBackBottleRepairV1(superadminUser, { recordId: 'sale_1220', old_bottle_no: '41', new_bottle_no: '140' })
	assert.equal(pvNumBlock.data.can_apply, false)
	assert.ok(pvNumBlock.data.issues.some((m) => m.includes('已有新的充装记录')))

	// 3. 历史无 crm_sale_bottle_refs 老单（且纯数字瓶号）：移除后续充装后应正常通过且全量回读 all_verified === true
	numSeed.crm_fillings = []
	const dbLegacy = createMockDb(numSeed)
	const svcLegacy = createSaleBackBottleRepair({ db: dbLegacy, command: dbLegacy.command, acl: pageAcl })
	const pvLegacy = await svcLegacy.previewBackBottleRepairV1(superadminUser, { recordId: 'sale_1220', old_bottle_no: '41', new_bottle_no: '140' })
	assert.equal(pvLegacy.data.can_apply, true)
	const resLegacy = await svcLegacy.applyBackBottleRepairV1(superadminUser, {
		recordId: 'sale_1220',
		old_bottle_no: '41',
		new_bottle_no: '140',
		preview_digest: pvLegacy.data.preview_digest,
		operation_id: 'op_legacy_noref_12345'
	})
	assert.equal(resLegacy.code, 0)
	assert.equal(resLegacy.data.readback.all_verified, true)

	// 4. 新回瓶已有闭环头表且状态为 at_customer 时阻断防分裂
	const splitSeed = buildSeed()
	splitSeed.crm_bottle_cycle_heads.push({ _id: 'head_b_y140', bottle_id: 'b_y140', bottle_no: 'Y140', state: 'at_customer', revision: 2 })
	const dbSplit = createMockDb(splitSeed)
	const svcSplit = createSaleBackBottleRepair({ db: dbSplit, command: dbSplit.command, acl: pageAcl })
	const pvSplit = await svcSplit.previewBackBottleRepairV1(superadminUser, { recordId: 'sale_1220', old_bottle_no: 'Y041', new_bottle_no: 'Y140' })
	assert.equal(pvSplit.data.can_apply, false)
	assert.ok(pvSplit.data.issues.some((m) => m.includes('状态分裂')))

	// 5. 原瓶闭环活跃轮次缺少前置 sale_out 时阻断
	const noOutSeed = buildSeed()
	noOutSeed.crm_bottle_cycles[0].sale_out = null
	const dbNoOut = createMockDb(noOutSeed)
	const svcNoOut = createSaleBackBottleRepair({ db: dbNoOut, command: dbNoOut.command, acl: pageAcl })
	const pvNoOut = await svcNoOut.previewBackBottleRepairV1(superadminUser, { recordId: 'sale_1220', old_bottle_no: 'Y041', new_bottle_no: 'Y140' })
	assert.equal(pvNoOut.data.can_apply, false)
	assert.ok(pvNoOut.data.issues.some((m) => m.includes('缺少前置出瓶记录')))
})
