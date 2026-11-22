const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const vm = require('node:vm')
const vue = require('vue')

test('changing dashboard access invalidates pending responses and retained metrics', async () => {
	const source = readFileSync(require.resolve('../src/components/domain/dashboard/DashboardHome.vue'), 'utf8')
	const script = source.match(/<script setup>([\s\S]*?)<\/script>/)[1].replace(/^import .*$/gm, '')
	const pending = []
	let user = { _id: 'first', role: 'user', page_permissions: {} }
	let changeAuth, mount, teardown
	const env = {
		...vue,
		getUser: () => user,
		useAuthGuard: () => ({ requireLogin() {}, canViewPage: () => true, canPageAction: () => true }),
		getDashboardSummaryV1: () => new Promise(resolve => pending.push(resolve)),
		onAuthChange: callback => { changeAuth = callback; return () => {} },
		onMounted: callback => { mount = callback },
		onBeforeUnmount: callback => { teardown = callback },
		onShow() {}, onHide() {},
		setInterval: () => 1, clearInterval() {},
		mapTankDisplay: data => data
	}
	vm.runInNewContext(script + '\nthis.state = { stats, quickLoaded, tankTelemetry, authRevision, refreshQuickStatus }', env)
	const { state } = env
	const tick = () => new Promise(resolve => setImmediate(resolve))
	const response = count => ({ code: 0, data: { section: 'quick',
		kpi: { at_customer: count }, tank: { level_kpa: 2, status: 'online' } } })
	mount()
	pending[0](response(17))
	await tick()
	assert.equal(state.stats.atCustomer, '17')
	assert.equal(state.stats.inStation, '-')
	const oldRequest = state.refreshQuickStatus()
	changeAuth({ ...user })
	assert.equal(pending.length, 2, 'an unchanged identity and ACL keep the current request')
	user = { _id: 'second', role: 'user', page_permissions: {} }
	changeAuth(user)
	assert.equal(pending.length, 3)
	assert.equal(state.stats.atCustomer, '-')
	assert.equal(state.tankTelemetry.levelKpa, null)
	assert.equal(state.quickLoaded.value, false)
	assert.equal(state.authRevision.value, 1)
	pending[2](response(0))
	await tick()
	pending[1](response(999))
	await oldRequest
	assert.equal(state.stats.atCustomer, '0', 'late results from the previous account are discarded')
	user = { ...user, page_permissions: { '/pages/customer/list': { view: false } } }
	changeAuth(user)
	assert.equal(state.authRevision.value, 2)
	assert.equal(state.stats.atCustomer, '-')
	teardown()
})
