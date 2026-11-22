'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { createFakeDb } = require('./fakeCloudDb.cjs')
const { service, acl, pagePath } = require('../uniCloud-alipay/cloudfunctions/crm-gas-in/boilerService')
const meter = require('../uniCloud-alipay/cloudfunctions/crm-gas-in/boilerMeter')
const { hasPagePermission } = require('../uniCloud-alipay/cloudfunctions/common/pageAcl')

function fixture(today = '2026-12-03') {
	const fake = createFakeDb()
	const execute = service(fake.db, () => Date.parse(today + 'T18:00:00+08:00'))
	const call = (action, data = {}) => execute(action, data, { _id: 'clerk', username: '登记员' })
	const read = (day, value, extra = {}) =>
		call('boilerCreate', { day, value, operationId: randomUUID(), ...extra })
	const swap = (closing) =>
		call('boilerExchange', {
			day: '2026-11-20',
			time: '14:00',
			side: 'after',
			value: '0',
			closing,
			reason: '换新表',
			operationId: randomUUID()
		})
	return { ...fake, call, read, swap }
}
test('东八区、负值、未来日期、小数精度及首抄/真实零', async () => {
	const f = fixture('2026-11-21')
	assert.equal(meter.stationMinute(Date.parse('2026-11-20T16:00Z')), '2026-11-21T00:00')
	for (const v of ['-1', '1e5', '1.00001', '']) await assert.rejects(f.read('2026-11-21', v))
	await assert.rejects(f.read('2026-11-22', '10'))
	await assert.rejects(f.read('2026-02-31', '10'))
	await f.read('2026-11-21', '1250.0001')
	assert.match((await f.call('boilerSummary')).yesterday.status, /起始/)
	await f.read('2026-11-20', '1250.0001')
	assert.equal((await f.call('boilerSummary')).yesterday.amount, 0)
})
test('长累计表数从录入预览到台账保留全部位数，跨整数进位和末位小数仍可计量', async () => {
	for (const [start, end, difference] of [
		['346103446.5', '346103483.0', 365000],
		['346109999.9', '346110000.1', 2000],
		['9999999999.9998', '9999999999.9999', 1]
	]) {
		const f = fixture('2026-11-23')
		await f.read('2026-11-22', start)
		const preview = await f.call('boilerPreview', { kind: 'reading', day: '2026-11-23', value: end })
		assert.equal(preview.interval.amount, difference)
		await f.read('2026-11-23', end)
		const { yesterday } = await f.call('boilerSummary')
		assert.equal(yesterday.amount, difference)
		const month = await f.call('boilerMonth')
		assert.equal(month.known, difference)
		assert.deepEqual(month.records.map(r => r.value), [meter.units(end), meter.units(start)])
	}
})
test('换表分段与缺止数恢复，缺旧表止数可事后补正', async () => {
	for (const closing of ['1258.4', '']) {
		const f = fixture('2026-11-22')
		await f.read('2026-11-20', '1250.6')
		const swap = await f.swap(closing)
		await f.read('2026-11-21', '11.5')
		await f.read('2026-11-22', '29.8')
		assert.equal((await f.call('boilerSummary')).yesterday.amount, 183000)
		const report = await f.call('boilerMonth')
		assert.equal(report.days.find((d) => d.day.endsWith('-20')).amount, closing ? 193000 : null)
		assert.equal(report.known, closing ? 376000 : 183000)
		if (!closing) {
			await f.call('boilerCorrect', {
				...swap,
				value: '0',
				closing: '1258.4',
				reason: '补齐旧表止数',
				operationId: randomUUID()
			})
			assert.equal((await f.call('boilerMonth')).known, 376000)
		}
	}
})
test('月界实抄确定整月，中间漏读仅影响日分摊，补录前后总量守恒', async () => {
	const f = fixture()
	await f.read('2026-11-01', '1000')
	await f.read('2026-11-30', '1200')
	await f.read('2026-12-01', '1218.3')
	const report = () => f.call('boilerMonth', { month: '2026-11' })
	const old = await report()
	assert.equal(old.complete, true)
	assert.equal(old.known, 2183000)
	assert.equal(old.pendingDays, 29)
	assert.equal(old.days[0].amount, 183000)
	assert.equal(old.intervals[0].inside, true)
	await assert.rejects(f.read('2026-11-15', '1200.1'), /高于/)
	await f.read('2026-11-15', '1100.0001')
	assert.equal((await report()).known, old.known)
})
test('缺月界，两个月各自已核，跨月差额不重复相加，当前月显示覆盖截止日', async () => {
	const f = fixture()
	for (const [d, v] of [
		['11-29', '10'],
		['11-30', '15'],
		['12-02', '25'],
		['12-03', '29']
	])
		await f.read('2026-' + d, v)
	const nov = await f.call('boilerMonth', { month: '2026-11' }),
		dec = await f.call('boilerMonth')
	assert.equal(nov.complete, false)
	assert.equal(nov.known, 50000)
	assert.equal(dec.complete, false)
	assert.equal(dec.known, 40000)
	assert.equal(dec.through, '2026-12-02')
	for (const report of [nov, dec])
		assert.deepEqual(report.intervals, [
			{ start: '2026-11-30', end: '2026-12-01', amount: 100000, inside: false }
		])
})
test('晨读前换表正确归前日；同值重交、旧版本冲突、原号回执及事务回滚', async () => {
	const f = fixture('2026-11-21')
	const operationId = randomUUID(),
		day = '2026-11-20'
	const first = await f.read(day, '100', { operationId })
	assert.deepEqual(await f.read(day, '100', { operationId }), first)
	assert.deepEqual((await f.call('boilerReceipt', { operationId })).result, first)
	assert.deepEqual(await f.read(day, '100'), first)
	await assert.rejects(f.read(day, '101'), /已有/)
	await f.call('boilerExchange', {
		day: '2026-11-21',
		side: 'before',
		time: '05:00',
		value: '5',
		closing: '102',
		reason: '归零核对',
		operationId: randomUUID()
	})
	await f.read('2026-11-21', '5.5')
	assert.equal((await f.call('boilerSummary')).yesterday.amount, 25000)
	const edit = () =>
		f.call('boilerCorrect', {
			kind: 'reading',
			day,
			value: '99',
			version: 1,
			reason: '核对表盘',
			operationId: randomUUID()
		})
	f.failures.push({ op: 'commit', message: '模拟断网' })
	await assert.rejects(edit(), /模拟断网/)
	assert.equal((await f.call('boilerSummary')).yesterday.amount, 25000)
	await edit()
	await assert.rejects(edit(), /已变更/)
	assert.equal((await f.call('boilerSummary')).yesterday.amount, 35000)
	const audit = f.table('crm_boiler_meter_operations').find((r) => r.result?.version === 2)
	assert.equal(audit.before.value, 1000000)
	assert.equal(audit.result.value, 990000)
	assert.equal(audit.result.reason, '核对表盘')
	assert.equal(audit.actorId, 'clerk')
})
test('两人同日异值仅存一笔，不同日期并写也不能制造倒退', async () => {
	for (const sameDay of [true, false]) {
		const f = fixture()
		await f.read('2026-11-01', '0')
		const results = await Promise.allSettled([
			f.read('2026-11-11', '20'),
			f.read(sameDay ? '2026-11-11' : '2026-11-12', '10')
		])
		assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
		assert.equal(f.table('crm_boiler_meter_events').length, 2)
	}
})
test('真实权限入口只允许台账权限，查询上下文预览依所选日期读取', async () => {
	assert.equal(acl.boilerCorrect[0].action, 'update')
	assert.equal(acl.boilerCreate[0].pagePath, pagePath)
	assert.equal(hasPagePermission({ role: 'pda_operator' }, pagePath, 'view'), false)
	const f = fixture()
	await f.read('2026-11-18', '5')
	await f.read('2026-11-23', '12')
	const p = await f.call('boilerPreview', { kind: 'reading', day: '2026-11-20', value: '8.01' })
	assert.equal(p.prior.day, '2026-11-18')
	assert.equal(p.next.day, '2026-11-23')
	assert.equal(p.interval.amount, 30100)
})
test('真实云函数入口按角色和页面操作分别授权', async () => {
	const f = fixture()
	const viewer = {
		_id: 'viewer',
		username: '只读',
		token: 'local-read',
		role: 'user',
		page_permissions: { [pagePath]: { view: true, create: false, update: false } }
	}
	f.table('crm_users').push(viewer, { _id: 'pda', role: 'pda_operator', token: 'local-pda' })
	const file = require.resolve('../uniCloud-alipay/cloudfunctions/crm-gas-in')
	const previous = global.uniCloud
	try {
		global.uniCloud = { database: () => f.db }
		delete require.cache[file]
		const { main } = require(file)
		const invoke = (action, token) => main({ action, token, data: {} }, {})
		assert.equal((await invoke('boilerSummary', 'unknown')).code, 401)
		assert.equal((await invoke('boilerSummary', 'local-pda')).code, 403)
		assert.equal((await invoke('boilerSummary', 'local-read')).code, 0)
		for (const action of ['boilerCreate', 'boilerExchange', 'boilerCorrect'])
			assert.equal((await invoke(action, 'local-read')).code, 403)
		assert.equal(f.table('crm_boiler_meter_events').length, 0)
	} finally {
		delete require.cache[file]
		global.uniCloud = previous
	}
})
test('固定周一(2026-11-23)跨日实抄区间、真零、相邻两日、首抄、周一未录与换表待核均与预览适配一致', async () => {
	const { pathToFileURL } = require('node:url')
	const { createBoilerPreviewSession } = await import(
		pathToFileURL(require.resolve('../preview/mobile/boilerServer.mjs')).href
	)
	const runCase = async (buildFn) => {
		const f = fixture('2026-11-23')
		await buildFn(f)
		return {
			summary: await f.call('boilerSummary'),
			month: await f.call('boilerMonth', { month: '2026-11' })
		}
	}

	// 1. 周六与周一不同数、周日缺读
	const diff = await runCase(async (f) => {
		await f.read('2026-11-21', '1250.4')
		await f.read('2026-11-23', '1286.9')
	})
	assert.equal(diff.summary.yesterday.day, '2026-11-22')
	assert.equal(diff.summary.yesterday.amount, null)
	assert.equal(diff.summary.yesterday.status, '缺少 2026-11-22 晨读')
	assert.deepEqual(diff.summary.interval, {
		start: '2026-11-21',
		end: '2026-11-22',
		fromDay: '2026-11-21',
		toDay: '2026-11-23',
		startValue: 12504000,
		endValue: 12869000,
		amount: 365000,
		exchanges: 0,
		status: ''
	})
	assert.equal(diff.month.known, 365000)

	// 2. 周六与周一同数、周日缺读（真实零，不能当未录或均值）
	const same = await runCase(async (f) => {
		await f.read('2026-11-21', '1250.4')
		await f.read('2026-11-23', '1250.4')
	})
	assert.equal(same.summary.yesterday.amount, null)
	assert.equal(same.summary.interval.amount, 0)
	assert.equal(same.summary.interval.start, '2026-11-21')
	assert.equal(same.summary.interval.end, '2026-11-22')
	assert.equal(same.month.known, 0)
	assert.equal(same.month.knownIntervals, 1)

	// 3. 相邻两日
	const adjacent = await runCase(async (f) => {
		await f.read('2026-11-22', '1262.1')
		await f.read('2026-11-23', '1286.9')
	})
	assert.equal(adjacent.summary.yesterday.amount, 248000)
	assert.equal(adjacent.summary.interval, null)

	// 4. 真首次晨读
	const firstRead = await runCase(async (f) => {
		await f.read('2026-11-23', '1250.4')
	})
	assert.equal(firstRead.summary.yesterday.amount, null)
	assert.equal(firstRead.summary.yesterday.status, '尚无起始晨读')
	assert.equal(firstRead.summary.interval, null)

	// 5. 周一未录（最近仅周六）
	const mondayMissing = await runCase(async (f) => {
		await f.read('2026-11-21', '1250.4')
	})
	assert.equal(mondayMissing.summary.yesterday.amount, null)
	assert.equal(mondayMissing.summary.yesterday.status, '缺少 2026-11-22、2026-11-23 晨读')
	assert.equal(mondayMissing.summary.interval, null)

	// 6. 昨日今日均抄表但换表缺旧表止数（待核）
	const exchangePending = await runCase(async (f) => {
		await f.read('2026-11-22', '1250.6')
		await f.call('boilerExchange', {
			day: '2026-11-22',
			time: '14:00',
			side: 'after',
			value: '0',
			closing: '',
			reason: '换表待补止数',
			operationId: randomUUID()
		})
		await f.read('2026-11-23', '11.5')
	})
	assert.equal(exchangePending.summary.yesterday.amount, null)
	assert.equal(exchangePending.summary.yesterday.status, '换表缺旧表止数，待核')
	assert.equal(exchangePending.summary.yesterday.exchanges, 1)
	assert.equal(exchangePending.summary.yesterday.start, 12506000)
	assert.equal(exchangePending.summary.yesterday.end, 115000)
	assert.equal(exchangePending.summary.interval, null)

	// 7. 跨日区间含换表缺旧表止数
	const spanPending = await runCase(async (f) => {
		await f.read('2026-11-21', '1250.4')
		await f.call('boilerExchange', {
			day: '2026-11-22',
			time: '14:00',
			side: 'after',
			value: '0',
			closing: '',
			reason: '周日换表待补止数',
			operationId: randomUUID()
		})
		await f.read('2026-11-23', '11.5')
	})
	assert.equal(spanPending.summary.yesterday.amount, null)
	assert.equal(spanPending.summary.interval.amount, null)
	assert.equal(spanPending.summary.interval.status, '换表缺旧表止数，待核')

	// 8. 验证本地预览 Vite 中间件适配器直接复用真实 boilerService 输出且数值一致
	const expectedMap = {
		'weekend-diff': diff,
		'weekend-same': same,
		adjacent,
		'first-reading': firstRead,
		'monday-missing': mondayMissing,
		'exchange-pending': exchangePending
	}
	for (const [scenario, expected] of Object.entries(expectedMap)) {
		const session = createBoilerPreviewSession(scenario)
		const sumRes = await session.call('boilerSummary')
		const monRes = await session.call('boilerMonth', { month: '2026-11' })
		assert.equal(sumRes.code, 0, scenario)
		assert.equal(monRes.code, 0, scenario)
		assert.equal(sumRes.data.today, expected.summary.today, scenario)
		assert.deepEqual(sumRes.data.yesterday, expected.summary.yesterday, scenario)
		assert.deepEqual(sumRes.data.interval, expected.summary.interval, scenario)
		assert.equal(sumRes.data.latest?.day, expected.summary.latest?.day, scenario)
		assert.equal(sumRes.data.latest?.value, expected.summary.latest?.value, scenario)
		assert.equal(monRes.data.known, expected.month.known, scenario)
		assert.equal(monRes.data.knownIntervals, expected.month.knownIntervals, scenario)
	}
})
