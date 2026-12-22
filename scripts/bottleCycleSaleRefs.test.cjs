'use strict'

const assert = require('assert')
const { createHash } = require('crypto')

const replay = require('../uniCloud-alipay/cloudfunctions/common/bottleCycleReplay')

const hash32 = (v) => createHash('sha256').update(String(v)).digest('hex').slice(0, 32)
const refKey = (no, id) => hash32(no) + hash32(id)

// Mock DB that simulates Alipay Cloud's nested-array dot-path query drop (`out_items.bottle_no` / `back_items.bottle_no` return []).
function createAlipayDropMockDb(collections) {
	const command = {
		gt: (v) => ({ $gt: v }),
		lt: (v) => ({ $lt: v }),
		in: (v) => ({ $in: v }),
		and: (arr) => ({ $and: arr }),
		or: (arr) => ({ $or: arr })
	}

	function evalCond(doc, cond) {
		if (!cond || typeof cond !== 'object') return true
		if (Array.isArray(cond.$and)) return cond.$and.every(c => evalCond(doc, c))
		if (Array.isArray(cond.$or)) return cond.$or.some(c => evalCond(doc, c))
		for (const [k, v] of Object.entries(cond)) {
			// Simulate Alipay Cloud silent drop on nested-array dot-path queries
			if (k === 'out_items.bottle_no' || k === 'back_items.bottle_no') return false
			const val = doc[k]
			if (v && typeof v === 'object') {
				if ('$gt' in v && !(String(val) > String(v.$gt))) return false
				if ('$lt' in v && !(String(val) < String(v.$lt))) return false
				if ('$in' in v && !v.$in.includes(val)) return false
			} else if (val !== v) {
				return false
			}
		}
		return true
	}

	const db = {
		command,
		collection(name) {
			const rows = collections[name] || []
			return {
				doc(id) {
					return {
						async get() {
							const found = rows.find(r => r._id === id)
							return { data: found ? [found] : [] }
						}
					}
				},
				where(cond) {
					let filtered = rows.filter(r => evalCond(r, cond))
					let lim = filtered.length
					const q = {
						orderBy(field, dir) {
							filtered = [...filtered].sort((a, b) => {
								const sa = String(a[field] || '')
								const sb = String(b[field] || '')
								return dir === 'desc' ? (sb < sa ? -1 : sb > sa ? 1 : 0) : (sa < sb ? -1 : sa > sb ? 1 : 0)
							})
							return q
						},
						limit(n) { lim = n; return q },
						async get() { return { data: filtered.slice(0, lim) } }
					}
					return q
				}
			}
		}
	}
	return db
}

async function run() {
	const saleOut = {
		_id: 'sale_out_124',
		date: '2026-12-19',
		biz_mode: 'bottle',
		customer_id: 'cust_fujia',
		customer_name: '付佳皮厂',
		created_at: 1797639637745,
		out_items: [{ bottle_no: '124', gross: 179.5, tare: 112, net: 67.5, weight_sampled_at: 1797639453626 }],
		back_items: []
	}
	const saleBack = {
		_id: 'sale_back_124',
		date: '2026-12-21',
		biz_mode: 'bottle',
		customer_id: 'cust_fujia',
		customer_name: '付佳皮厂',
		created_at: 1797831621195,
		out_items: [],
		back_items: [{ bottle_no: '124', gross: 116, tare: 112, net: 4, weight_sampled_at: 1797831526561 }]
	}

	const db = createAlipayDropMockDb({
		crm_sale_bottle_refs: [
			{ _id: 'coverage_v1', phase: 'ready' },
			{ _id: refKey('124', saleOut._id), bottle_no: '124', sale_id: saleOut._id },
			{ _id: refKey('124', saleBack._id), bottle_no: '124', sale_id: saleBack._id }
		],
		crm_sale_records: [saleOut, saleBack]
	})

	// 1. readSalesByBottleNosInTx reads both sales via primary-key range even when nested-array dot-path returns []
	const sales = await replay.readSalesByBottleNosInTx(db, db.command, ['124'])
	assert.strictEqual(sales.length, 2, 'should read both sales via crm_sale_bottle_refs')
	assert.deepStrictEqual(sales.map(s => s._id).sort(), ['sale_back_124', 'sale_out_124'])

	// 2. planStockBootstrap with these hydrated sales classifies 124 as at_station_unloaded (NOT at_station_full)
	const plan = replay.planStockBootstrap({
		bottles: [{ _id: 'b_124', bottle_no: '124', tare_weight: 112, status: 'in_station', is_active: true }],
		returnHeads: [{ _id: 'ret_124', bottle_no: '124', record_id: 'rr_124', consumed_filling_id: 'fill_124' }],
		returnReweighs: [{ _id: 'rr_124', bottle_no: '124', gross_weight: 116, tare_weight: 112, net_weight: 4, measured_at: 1797477839244 }],
		fillings: [{ _id: 'fill_124', bottle_no: '124', date: '2026-12-18', weight_end: 180, fill_weight: 64, ended_at: 1797580665267, record_type: 'normal_fill' }],
		sales
	})
	assert.strictEqual(plan.conflicts.length, 0)
	assert.strictEqual(plan.ready.length, 1)
	assert.strictEqual(plan.ready[0].state, 'at_station_unloaded', '124 should be at_station_unloaded after 12-19 out & 12-21 back')

	console.log('PASS bottleCycleSaleRefs.test.cjs (2/2)')
}

run().catch((e) => {
	console.error(e)
	process.exit(1)
})
