'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { makeDb, loadHandler, invoke } = require('./lib/accountingTestHarness.cjs')

function fixture() {
	const customers = [
		{ _id: 'a', region: '藁城' }, { _id: 'b', region: '藁城', settlement_customer_id: 'a' },
		{ _id: 'c', region: '藁城', is_hidden: true }, { _id: 'd', region: '栾城' },
		{ _id: 'e' }, { _id: 'f', region: null }, { _id: 'g', region: '' }
	].map(row => ({ name: row._id, settlement_customer_id: '', is_active: true, ...row }))
	const db = makeDb({ crm_customers: customers, crm_users: [{ _id: 'u', token: 'test', role: 'superadmin' }] }, { mutate: true })
	const handler = loadHandler('crm-customer', db)
	return { customers, call: (action, data) => invoke(handler, action, data) }
}

test('区域与显隐、结算主体、分页和统计同时生效', async () => {
	const { call } = fixture()
	const list = data => call('listV1', { region: '藁城', include_deposit: false, ...data })
	const first = await list({ pageSize: 1 })
	assert.equal(first.code, 0)
	assert.equal(first.paging.total, 2)
	assert.equal(first.paging.hasMore, true)
	assert.equal(first.summary.active, 2)
	assert.notEqual((await list({ pageSize: 1, page: 2 })).data[0]._id, first.data[0]._id)
	const settlement = await list({ settlement_only: true })
	assert.deepEqual(Array.from(settlement.data, item => item._id), ['a'])
	const summary = await list({ visibility: 'all', summary_only: true, summary_ignore_active: true })
	assert.equal(summary.summary.total, 3)
	assert.equal(summary.summary.active, 3)
	assert.equal(summary.data.length, 0)
	assert.equal((await list({ region: '__unassigned__' })).total, 3)
	assert.equal((await list({ region: '' })).total, 6)
	assert.equal((await list({ region: 'unknown' })).code, 400)
})

test('区域写入比对档案和原区域，可处理旧数据，冲突时保存原值', async () => {
	const { call, customers } = fixture()
	const params = { _id: 'e', region: '新乐', expected_name: 'e', expected_region: '' }
	const update = data => call('updateV1', { ...params, ...data })
	assert.equal((await update({ expected_name: 'f' })).code, 409)
	assert.equal((await update({ region: 'unknown' })).code, 400)
	assert.equal((await update({})).code, 0)
	assert.equal((await update({ region: '无极' })).code, 409)
	const row = customers.find(r => r._id === 'e')
	assert.equal(row.region, '新乐')
	assert.equal(Object.hasOwn(row, 'contact'), false)
	assert.equal((await call('updateV1', { _id: 'e', address: '测试地址' })).code, 0)
	assert.equal(row.region, '新乐')
	assert.equal((await update({ region: '', expected_region: '新乐' })).code, 0)
	assert.equal(row.region, '')
})
