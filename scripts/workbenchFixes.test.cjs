'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const { execFileSync } = require('node:child_process')
const vue = require('vue')
const { makeDb, loadHandler, invoke } = require('./lib/accountingTestHarness.cjs')
const { PAGE_REGISTRY } = require('../uniCloud-alipay/cloudfunctions/crm-dashboard/pageAclRegistry.js')

const rootDir = path.resolve(__dirname, '..')

function makeOnlyPagesUser(allowedPaths = []) {
	const allowed = new Set(allowedPaths)
	const pagePermissions = {}
	for (const item of PAGE_REGISTRY) {
		const isAllowed = allowed.has(item.pagePath)
		pagePermissions[item.pagePath] = {
			view: isAllowed,
			create: isAllowed && Boolean(item.supports?.create),
			update: isAllowed && Boolean(item.supports?.update),
			delete: isAllowed && Boolean(item.supports?.delete)
		}
	}
	return {
		role: 'user',
		role_template: 'user',
		page_permissions: pagePermissions
	}
}

function readRepoFile(relPath) {
	return fs.readFileSync(path.join(rootDir, relPath), 'utf8')
}

function daysOffsetISO(offset) {
	const cn = new Date(Date.now() + 8 * 3600000)
	const day = Date.UTC(cn.getUTCFullYear(), cn.getUTCMonth(), cn.getUTCDate() + offset)
	return new Date(day).toISOString().slice(0, 10)
}

function makeScopedDb(userRecord, extraTables = {}) {
	const reads = []
	const db = makeDb(
		{
			crm_users: [{ _id: 'u-1', token: 'test', ...userRecord }],
			crm_customers: [{ _id: 'c-1', name: '测试客户', is_active: true }],
			crm_bottles: [],
			crm_bottle_anomalies: [],
			crm_tank_snapshots: [],
			crm_sale_records: [],
			crm_customer_flow_settlements: [],
			crm_customer_receipts: [],
			crm_customer_receipt_allocations: [],
			crm_fillings: [],
			crm_gas_in: [],
			crm_gas_tank_estimate_daily: [],
			crm_operation_logs: [],
			...extraTables
		},
		{
			get: (name, rows) => {
				if (name !== 'crm_users' && name !== 'crm_operation_logs') reads.push(name)
				return { data: structuredClone(rows) }
			},
			count: (name, total) => {
				if (name !== 'crm_users' && name !== 'crm_operation_logs') reads.push(name)
				return { total }
			}
		}
	)
	return { db, reads }
}

function loadVmModule(relPath, extraGlobals = {}) {
	const source = readRepoFile(relPath)
		.replace(/^import .*\n/gm, '')
		.replace(/^export /gm, '')
	const exportsObj = {}
	const sandbox = {
		module: { exports: exportsObj },
		exports: exportsObj,
		console,
		Date,
		Math,
		Number,
		String,
		Boolean,
		Array,
		Object,
		Set,
		Map,
		JSON,
		encodeURIComponent,
		...extraGlobals
	}
	const exportNames = [
		...readRepoFile(relPath).matchAll(/^export\s+(?:async\s+)?(?:function|const|let|var)\s+([A-Za-z0-9_]+)/gm)
	].map((m) => m[1])
	const assignCode = exportNames.map((name) => `module.exports.${name} = ${name};`).join('\n')
	vm.runInNewContext(`${source}\n${assignCode}`, sandbox, { filename: relPath })
	return sandbox.module.exports
}

test('fallback ACL registry stays in sync and crm-dashboard enforces per-domain read gating without zero-filling unauthorized blocks', async () => {
	const syncOut = execFileSync('node', ['scripts/syncPageAclRegistry.cjs', '--functions=crm-dashboard'], {
		cwd: rootDir,
		encoding: 'utf8'
	})
	assert.match(syncOut, /ACL fallback 已一致/)

	// 1. 无工作台视图权限：全部被拒绝且零库表读取
	{
		const { db, reads } = makeScopedDb(makeOnlyPagesUser(['/pages/sale/list']))
		const handler = loadHandler('crm-dashboard', db)
		for (const section of ['quick', 'brief', 'tank_loss', 'daily_report']) {
			const res = await invoke(handler, 'summaryV1', {
				section,
				...(section === 'daily_report' ? { date_start: daysOffsetISO(-1), date_end: daysOffsetISO(-1) } : {})
			})
			assert.equal(res.code, 403, `section=${section} should deny when index view is false`)
		}
		assert.deepEqual(reads, [])
	}

	// 2. 只有 index 权限但无任何 quick/brief/tank_loss/daily_report 子域权限：均应 403 且零业务读
	{
		const { db, reads } = makeScopedDb(makeOnlyPagesUser(['/pages/index/index']))
		const handler = loadHandler('crm-dashboard', db)
		for (const [section, payload] of [
			['quick', {}],
			['brief', { period: 'today' }],
			['tank_loss', { period: 'yesterday' }],
			['daily_report', { date_start: daysOffsetISO(-1), date_end: daysOffsetISO(-1) }]
		]) {
			const res = await invoke(handler, 'summaryV1', { section, ...payload })
			assert.equal(res.code, 403, `home-only role should receive 403 on ${section}`)
		}
		assert.deepEqual(reads, [])
	}

	// 3. quick 部分授权（仅有 /pages/bottle/anomaly）：只读异常表，不读瓶档、气瓶入库或储罐
	{
		const { db, reads } = makeScopedDb(
			makeOnlyPagesUser(['/pages/index/index', '/pages/bottle/anomaly']),
			{
				crm_bottle_anomalies: [{ _id: 'a-1', status: 'open', bottle_no: 'B001' }],
				crm_bottles: [{ _id: 'b-1', bottle_no: 'B001', is_active: true, status: 'in_station' }],
				crm_tank_snapshots: [{ _id: 't-1', updated_at: Date.now(), status: 'online', level_kpa: 20 }]
			}
		)
		const res = await invoke(loadHandler('crm-dashboard', db), 'summaryV1', { section: 'quick' })
		assert.equal(res.code, 0, res.msg)
		assert.equal(res.data.kpi.anomaly_open, 1)
		assert.equal(res.data.kpi.at_customer, null)
		assert.equal(res.data.kpi.in_station, null)
		assert.equal(res.data.inspection_due, null)
		assert.equal(res.data.tank, null)
		assert.ok(reads.includes('crm_bottle_anomalies'))
		assert.ok(!reads.includes('crm_bottles'))
		assert.ok(!reads.includes('crm_tank_snapshots'))
	}

	// 4. daily_report 部分授权：仅有销售权限时不读 crm_fillings 且剥离逐单导出凭据与充装列
	{
		const day = daysOffsetISO(-1)
		const { db, reads } = makeScopedDb(
			makeOnlyPagesUser(['/pages/index/index', '/pages/sale/list']),
			{
				crm_sale_records: [
					{
						_id: 's-1',
						date: day,
						customer_id: 'c-1',
						settlement_mode: 'sale',
						out_items: [{ net: 15 }]
					}
				],
				crm_fillings: [{ _id: 'f-1', date: day, bottle_no: '101', fill_weight: 30 }]
			}
		)
		const res = await invoke(loadHandler('crm-dashboard', db), 'summaryV1', {
			section: 'daily_report',
			date_start: day,
			date_end: day
		})
		assert.equal(res.code, 0, res.msg)
		assert.deepEqual(structuredClone(res.data.authorized), { sales: true, fillings: false, export: false })
		assert.ok(!reads.includes('crm_fillings'), 'unauthorized fillings domain must not be queried')
		assert.equal(res.data.export_evidence, null)
		assert.equal(res.data.source_token, null)
		assert.equal(res.data.sale_ids, null)
		assert.equal(res.data.sale_weights, null)
		assert.equal(res.data.daily_report.rows.length, 1)
		assert.equal(res.data.daily_report.rows[0].sale_weight, 15)
		assert.equal(res.data.daily_report.rows[0].fill_bottle_weight, null)
		assert.equal(res.data.daily_report.rows[0].local_weight, null)
		assert.equal(res.data.daily_report.rows[0].vehicle_weight, null)
		assert.equal(res.data.daily_report.rows[0].other_weight, null)
		assert.equal(res.data.daily_report.rows[0].fill_total_weight, null)
	}

	// 5. daily_report 全授权（销售 + 充装）：保留完整导出依据
	{
		const day = daysOffsetISO(-1)
		const { db } = makeScopedDb(
			makeOnlyPagesUser(['/pages/index/index', '/pages/sale/list', '/pages/filling/list']),
			{
				crm_sale_records: [
					{
						_id: 's-1',
						date: day,
						customer_id: 'c-1',
						settlement_mode: 'sale',
						unit_price: 5,
						price_unit: 'kg',
						out_items: [{ net: 15 }]
					}
				],
				crm_fillings: [{ _id: 'f-1', date: day, bottle_no: '101', fill_weight: 30 }]
			}
		)
		const res = await invoke(loadHandler('crm-dashboard', db), 'summaryV1', {
			section: 'daily_report',
			date_start: day,
			date_end: day
		})
		assert.equal(res.code, 0, res.msg)
		assert.deepEqual(structuredClone(res.data.authorized), { sales: true, fillings: true, export: true })
		assert.ok(Array.isArray(res.data.sale_ids))
		assert.ok(Array.isArray(res.data.sale_weights))
		assert.ok(res.data.export_evidence)
		assert.ok(res.data.source_token)
		assert.equal(res.data.daily_report.rows[0].fill_bottle_weight, 30)
	}

	// 6. brief 仅有收款权限时：跳过 sale/flow/customer_flow 读表且标记 business/operations 未授权
	{
		const day = daysOffsetISO(0)
		const { db, reads } = makeScopedDb(
			makeOnlyPagesUser(['/pages/index/index', '/pages/cashier/receipt-intake']),
			{
				crm_customer_receipts: [
					{ _id: 'r-1', customer_id: 'c-1', biz_date: day, status: 'posted', amount: 88, created_at: 1, updated_at: 1 }
				],
				crm_sale_records: [{ _id: 's-hidden', date: day, customer_id: 'c-1', should_receive: 999 }]
			}
		)
		const res = await invoke(loadHandler('crm-dashboard', db), 'summaryV1', { section: 'brief', period: 'today' })
		assert.equal(res.code, 0, res.msg)
		assert.deepEqual(structuredClone(res.data.authorized), {
			sales: false,
			business: false,
			cash: true,
			fillings: false,
			operations: false,
			drivers: false
		})
		assert.ok(!reads.includes('crm_sale_records'))
		assert.ok(!reads.includes('crm_customer_flow_settlements'))
		assert.equal(res.data.business.authorized, false)
		assert.equal(res.data.business.complete, false)
		assert.equal(res.data.cash.received, 88)
		assert.equal(res.data.cash.destinations.authorized, false)
		assert.equal(res.data.analysis.drivers.status, 'unavailable')
		assert.equal(res.data.analysis.drivers.issues[0].code, 'domain_forbidden')
		assert.deepEqual(structuredClone(res.data.analysis.drivers.items), [])
	}

	// 7. legacy 默认分支（不传 section）：按权限收敛不越权返回
	{
		const { db } = makeScopedDb(makeOnlyPagesUser(['/pages/index/index', '/pages/bottle/list']))
		const res = await invoke(loadHandler('crm-dashboard', db), 'summaryV1', {})
		assert.equal(res.code, 0, res.msg)
		assert.equal(res.data.kpi.anomaly_open, null)
		assert.equal(res.data.inspection_due, null)
		assert.equal(res.data.tank, null)
		assert.equal(res.data.kpi.in_station, 0)
	}
})

test('inspection due counts deduplicate bottles separately from item counts and crm-bottle supports state-only overdue_or_due_60d filter', async () => {
	const tables = {
		crm_users: [{ _id: 'u-1', token: 'test', role: 'superadmin' }],
		crm_customers: [{ _id: 'c-1', name: '正常客户', is_active: true }],
		crm_operation_logs: [],
		crm_bottle_anomalies: [],
		crm_tank_snapshots: [],
		crm_bottles: [
			{
				_id: 'b-multi',
				bottle_no: '101',
				bottle_no_sort_key: '101',
				is_active: true,
				status: 'in_station',
				bottle_next_check_date: daysOffsetISO(-3),
				pressure_gauge_next_check_date: daysOffsetISO(-1),
				safety_valve_next_check_date: daysOffsetISO(15)
			},
			{
				_id: 'b-single',
				bottle_no: '102',
				bottle_no_sort_key: '102',
				is_active: true,
				status: 'at_customer',
				pressure_gauge_next_check_date: daysOffsetISO(25)
			},
			{
				_id: 'b-future',
				bottle_no: '103',
				bottle_no_sort_key: '103',
				is_active: true,
				status: 'in_station',
				bottle_next_check_date: daysOffsetISO(90),
				pressure_gauge_next_check_date: daysOffsetISO(90),
				safety_valve_next_check_date: daysOffsetISO(90)
			},
			{
				_id: 'b-inactive',
				bottle_no: '104',
				bottle_no_sort_key: '104',
				is_active: false,
				status: 'in_station',
				bottle_next_check_date: daysOffsetISO(-10)
			}
		]
	}

	const quickRes = await invoke(loadHandler('crm-dashboard', makeDb(tables)), 'summaryV1', { section: 'quick' })
	assert.equal(quickRes.code, 0, quickRes.msg)
	assert.deepEqual(structuredClone(quickRes.data.inspection_due.bottles), { overdue: 1, due_60d: 1, total: 2 })
	assert.deepEqual(structuredClone(quickRes.data.inspection_due.total), { overdue: 2, due_60d: 2, total: 4 })

	const listRes = await invoke(loadHandler('crm-bottle', makeDb(tables)), 'listV1', {
		inspection_due_state: 'overdue_or_due_60d',
		is_active: true,
		page: 1,
		pageSize: 50
	})
	assert.equal(listRes.code, 0, listRes.msg)
	assert.deepEqual(structuredClone(listRes.data.map((row) => row._id)), ['b-multi', 'b-single'])
	assert.equal(listRes.paging.total, 2)

	const inspectionPage = readRepoFile('src/pages/bottle/inspection.vue')
	const inspectionView = readRepoFile('src/components/domain/bottle/BottleInspectionView.vue')
	const dashboardSource = readRepoFile('src/components/domain/dashboard/DashboardHome.vue')
	assert.match(inspectionPage, /initialInspectionDueState/)
	assert.match(inspectionView, /全部待处理/)
	assert.match(dashboardSource, /function goAllInspectionDue\(\)\s*\{\s*go\('\/pages\/bottle\/inspection\?inspection_due_state=overdue_or_due_60d'\)/)
	assert.match(dashboardSource, /goInspectionDue\('bottle'\)/)
	assert.match(dashboardSource, /goInspectionDue\('gauge'\)/)
	assert.match(dashboardSource, /goInspectionDue\('valve'\)/)
})

test('tank card degrades online status to stale after 120s elapsed and failed request while preserving last sample, raw PLC readings and friendly errors', async () => {
	const errorMod = loadVmModule('src/services/mappers/dashboardError.js')
	const tankStateMod = loadVmModule('src/services/mappers/tankCardState.js', {
		friendlyDashboardError: errorMod.friendlyDashboardError
	})
	const tankDisplayMod = loadVmModule('src/services/mappers/tankDisplay.js')

	const t0 = 1792717200000
	const sample = {
		levelKpa: 21.97,
		correctedLevelKpa: 22.24,
		levelPercent: 68,
		pressureMpa: 0.48,
		lngWeightT: 11.28,
		estimatedWeightT: 11.429,
		displayStatus: 'live',
		sourceSampledAt: t0,
		status: 'online',
		sampledAt: t0,
		updatedAt: t0,
		message: '现场网关在线'
	}

	const freshState = tankStateMod.deriveTankCardState(sample, { now: t0 + 10_000, quickLoaded: true })
	assert.equal(freshState.effectiveStatus, 'online')
	assert.equal(freshState.statusLabel, '在线')
	assert.equal(freshState.statusClass, 'tank-status--online')

	const staleAfterFailure = tankStateMod.deriveTankCardState(sample, {
		now: t0 + 120_000,
		quickLoaded: true,
		quickError: 'request:fail timeout'
	})
	assert.equal(staleAfterFailure.effectiveStatus, 'stale')
	assert.equal(staleAfterFailure.isStale, true)
	assert.equal(staleAfterFailure.statusLabel, '数据已过期')
	assert.equal(staleAfterFailure.statusClass, 'tank-status--stale')
	assert.match(staleAfterFailure.sampledAtText, /最后成功采样/)
	assert.match(staleAfterFailure.sampledAtText, /120 秒/)
	assert.match(staleAfterFailure.rawText, /21\.97 kPa/)
	assert.match(staleAfterFailure.rawText, /11\.280 吨/)
	assert.match(staleAfterFailure.filterBasisText, /EMA30/)
	assert.match(staleAfterFailure.filterBasisText, /原 PLC 读数未改/)
	assert.match(staleAfterFailure.messageText, /请求超时/)

	const invalidMapped = tankDisplayMod.mapTankDisplay({
		level_kpa: 20.5,
		lng_weight_t: 10.2,
		level_percent: 62,
		display: {
			status: 'invalid',
			corrected_level_kpa: 21.1,
			estimated_weight_t: 10.4
		}
	})
	assert.equal(invalidMapped.level_percent, null)
	assert.equal(invalidMapped.corrected_level_kpa, null)
	assert.equal(invalidMapped.estimated_weight_t, null)
	assert.equal(invalidMapped.level_kpa, 20.5)
	assert.equal(invalidMapped.lng_weight_t, 10.2)

	assert.equal(errorMod.friendlyDashboardError('ETIMEDOUT timeout'), '请求超时，请检查网络后点击重试')
	assert.equal(errorMod.friendlyDashboardError('request:fail'), '网络连接异常，请检查网络后点击重试')
	assert.equal(errorMod.friendlyDashboardError('502 Bad Gateway'), '服务暂时繁忙，请稍后重试')
	assert.equal(errorMod.friendlyDashboardError('Unexpected token < in JSON'), '服务响应格式异常，请稍后重试')
	assert.equal(errorMod.friendlyDashboardError('请先填写抄表日期'), '请先填写抄表日期')
})

test('BoilerGasCard avoids duplicate mount fetches, retains summary on refresh failure and reacts to auth changes', async () => {
	const boilerSrc = readRepoFile('src/components/domain/boiler/BoilerGasCard.vue')
	const scriptMatch = boilerSrc.match(/<script setup>([\s\S]*?)<\/script>/)
	assert.ok(scriptMatch)
	let script = scriptMatch[1].replace(/^import .*\n/gm, '')
	let exposed = {}
	let mountedFn = null
	let unmountFn = null
	let calls = 0
	let failNext = false
	let authListener = null
	let allowCreate = false

	const sandbox = {
		ref: vue.ref,
		computed: vue.computed,
		watch: vue.watch,
		onMounted: (fn) => { mountedFn = fn },
		onBeforeUnmount: (fn) => { unmountFn = fn },
		defineProps: () => ({ activation: 1 }),
		defineEmits: () => () => {},
		defineExpose: (obj) => { exposed = obj },
		onAuthChange: (cb) => {
			authListener = cb
			return () => { authListener = null }
		},
		boilerCall: async () => {
			calls += 1
			if (failNext) throw new Error('network failed to fetch')
			return {
				today: '2026-11-22',
				yesterday: { day: '2026-11-21', amount: 321.5, status: 'ok' },
				latest: { day: '2026-11-21' }
			}
		},
		boilerPath: '/pages/boiler/ledger',
		pendingOperation: () => false,
		volume: (v) => String(v),
		friendlyDashboardError: (e) => (String(e?.message || '').includes('network') ? '网络连接异常，请检查网络后点击重试' : '失败'),
		canPageAction: () => allowCreate,
		uni: { showToast: () => {} },
		setTimeout: () => 1,
		clearTimeout: () => {},
		Date
	}
	vm.runInNewContext(`${script}; this.__out = { summary, problem, canCreate, todayRecorded, refresh };`, sandbox)
	await mountedFn()
	// 紧接激活（如 onShow）在 800ms 内触发非 force 刷新时不应重发请求
	await exposed.refresh()
	assert.equal(calls, 1)
	assert.equal(sandbox.__out.summary.value.yesterday.amount, 321.5)
	assert.equal(sandbox.__out.todayRecorded.value, false)
	assert.equal(sandbox.__out.canCreate.value, false)

	// 后台同步权限变更后按钮权限应即时联动
	allowCreate = true
	authListener({ role: 'user' })
	assert.equal(sandbox.__out.canCreate.value, true)

	// force 刷新失败时保留上次摘要并显示友好错误
	failNext = true
	await exposed.refresh({ force: true })
	assert.equal(sandbox.__out.summary.value.yesterday.amount, 321.5)
	assert.match(sandbox.__out.problem.value, /网络连接异常/)
	unmountFn()
})

test('dashboard navigation removes empty finance group for normal users, orders role quick actions and meets accessibility & responsive contracts', async () => {
	const navMod = loadVmModule('src/services/dashboardNavigation.js')
	const aclMod = loadVmModule('src/services/pageAclRegistry.js')
	assert.ok(aclMod)

	const makeAclFns = (role) => {
		const map = aclMod.buildRoleTemplatePermissions(role)
		return {
			canView: (p) => Boolean(map[String(p || '').split('?')[0]]?.view),
			canAction: (p, a) => Boolean(map[String(p || '').split('?')[0]]?.[a])
		}
	}

	const userGroups = navMod.buildDashboardNavGroups({ canView: makeAclFns('user').canView })
	assert.ok(!userGroups.some((g) => g.key === 'finance'), 'normal user must not see empty 财务核算 group')
	assert.ok(userGroups.some((g) => g.items.some((i) => i.url === '/pages/boiler/ledger')), 'boiler ledger must be in nav')
	assert.ok(userGroups.some((g) => g.items.some((i) => i.url === '/pages/bottle/movement')), 'movement history must remain in nav')
	assert.ok(!userGroups.some((g) => g.items.some((i) => i.url === '/pages/collection/task-list')))

	const superGroups = navMod.buildDashboardNavGroups({ canView: makeAclFns('superadmin').canView })
	for (const url of ['/pages/collection/task-list', '/pages/vehicle/dispatch', '/pages/boiler/ledger', '/pages/bottle/movement', '/pages/safety-management/home']) {
		assert.ok(superGroups.some((g) => g.items.some((i) => i.url === url)), `superadmin nav missing ${url}`)
	}

	const financeActions = navMod.buildRoleQuickActions({ role: 'finance', ...makeAclFns('finance') })
	assert.equal(financeActions[0].url, '/pages/cashier/receipt-intake')
	assert.ok(financeActions.slice(0, 4).some((a) => a.url === '/pages/collection/task-list'))

	const userActions = navMod.buildRoleQuickActions({ role: 'user', ...makeAclFns('user') })
	assert.equal(userActions[0].url, '/pages/sale/edit')
	assert.equal(userActions[1].url, '/pages/filling/list')
	for (const role of ['user', 'finance', 'admin', 'superadmin', 'pda_operator']) {
		const actions = navMod.buildRoleQuickActions({ role, canView: () => true, canAction: () => true })
		assert.ok(!actions.some(({ url, label }) => url === '/pages/pda/sale-create' || label === '手机称重销售'), role)
	}

	// DashboardHome 结构、单一储罐卡、键盘无障碍与响应式检查
	const dashboardSrc = readRepoFile('src/components/domain/dashboard/DashboardHome.vue')
	const templateSection = dashboardSrc.slice(0, dashboardSrc.indexOf('<script setup>'))
	assert.ok(!dashboardSrc.includes('LPG'), 'inaccurate LPG subtitle must be removed')
	assert.equal((templateSection.match(/<BoilerGasCard\b/g) || []).length, 1, 'resizing must preserve the active reading form')
	assert.equal((templateSection.match(/class="rail-card tank-card area-tank"/g) || []).length, 1)
	assert.doesNotMatch(dashboardSrc, /tankRawText|filterBasisText|PLC原值|EMA30/)
	assert.ok(!templateSection.includes('tank-card--main'), 'duplicate tank-card--main must be removed')
	assert.ok(!templateSection.includes('title="财务核算"'), 'duplicate bottom 财务核算 grid must be removed')
	assert.ok(!templateSection.includes('title="业务管理"'), 'duplicate bottom 业务管理 grid must be removed')
	assert.ok(templateSection.indexOf('area-actions') < templateSection.indexOf('<OperatingBrief'), 'role quick actions must sit above long OperatingBrief')
	assert.ok(templateSection.indexOf('<BoilerGasCard') < templateSection.indexOf('<OperatingBrief'), 'boiler card must sit in upper fold above long OperatingBrief')
	const topSections = ['储罐监控', '<BoilerGasCard', '高频工作入口', 'area-kpi', '今日待办']
	const indices = topSections.map((section) => templateSection.indexOf(section))
	assert.ok(indices.every((index, i) => index >= 0 && (i === 0 || index > indices[i - 1])), 'dashboard sections follow the field workflow')
	assert.ok(templateSection.indexOf('修正液位') < templateSection.indexOf('估算储罐重量'), 'corrected liquid level must precede tank weight')
	assert.ok(templateSection.indexOf('修正液位') < templateSection.indexOf('储罐压力'), 'corrected liquid level must precede tank pressure')
	assert.match(readRepoFile('src/components/domain/pda/PdaHomeView.vue'), /\/pages\/pda\/sale-create/)
	assert.match(readRepoFile('src/components/domain/pda/PdaSaleCreateView.vue'), /手机称重销售/)
	assert.match(templateSection, /:aria-hidden="drawerHidden \? 'true' : undefined"/)
	assert.match(templateSection, /:inert="drawerHidden \|\| undefined"/)
	assert.match(templateSection, /:tabindex="drawerHidden \? -1 : 0"/)
	assert.match(dashboardSrc, /focusElementById\('dashboard-drawer-trigger'\)/)
	assert.match(dashboardSrc, /onAuthChange/)
	assert.match(dashboardSrc, /:focus-visible/)
	assert.match(dashboardSrc, /aria-expanded="navDrawerOpen"/)
	assert.match(dashboardSrc, /event\?\.key === 'Escape'/)

	// 窄屏保留现场内容；收起抽屉时其导航项不可聚焦。
	const drawerWidth = Number(dashboardSrc.match(/const DRAWER_MAX_WIDTH = (\d+)/)[1])
	const drawerRules = dashboardSrc.slice(dashboardSrc.indexOf(`@media (max-width: ${drawerWidth}px)`), dashboardSrc.indexOf('@media (min-width: 1025px)'))
	assert.match(drawerRules, /\.dashboard__sidebar[\s\S]*visibility:\s*hidden[\s\S]*pointer-events:\s*none/)
	assert.match(drawerRules, /\.dashboard__sidebar\s*\{[^}]*top:\s*var\(--window-top,[^}]*height:\s*calc\(100vh - var\(--window-top,/, 'keep the close control below the H5 title bar and the menu within the viewport')
	const desktopRules = dashboardSrc.slice(dashboardSrc.indexOf('@media (min-width: 1025px)'), dashboardSrc.indexOf('@media (max-width: 768px)'))
	assert.match(desktopRules, /\.dashboard__workspace\s*\{[^}]*display:\s*grid/)
	assert.match(desktopRules, /\.workspace-field\s*\{[^}]*grid-area:\s*1 \/ 2/)
	assert.match(desktopRules, /\.workspace-office\s*\{[^}]*grid-area:\s*1 \/ 1/)
	assert.ok(!/v-(?:show|if)="[^"]*(?:isCompactViewport|drawerHidden)[^"]*"[^{>]*class="workspace-(?:field|office)"/.test(templateSection))

	// AppPage / AppButton / AppStatCard / AppBottleQueryFloat 键盘与门控验证
	const appPageSrc = readRepoFile('src/components/base/AppPage.vue')
	const floatSrc = readRepoFile('src/components/base/AppBottleQueryFloat.vue')
	const insightsSrc = readRepoFile('src/components/domain/dashboard/OperatingBriefInsights.vue')
	assert.match(appPageSrc, /canViewPage\(['"]\/pages\/bottle\/timeline['"]\)/)
	assert.match(floatSrc, /Escape/)
	assert.match(floatSrc, /:focus-visible/)
	assert.match(insightsSrc, /overflow-wrap:\s*anywhere/)
})

test('auth.onAuthChange notifies subscribers on setToken, setUser and clearAuth and unsubscribes cleanly', () => {
	const store = new Map()
	const authMod = loadVmModule('src/services/auth.js', {
		uni: {
			getStorageSync: (k) => store.get(k) || '',
			setStorageSync: (k, v) => store.set(k, v),
			removeStorageSync: (k) => store.delete(k)
		}
	})
	const events = []
	const off = authMod.onAuthChange((u) => events.push(u))
	authMod.setToken('tok-1')
	authMod.setUser({ _id: 'u-1', role: 'finance' })
	authMod.clearAuth()
	off()
	authMod.setUser({ _id: 'u-2', role: 'admin' })
	assert.equal(events.length, 3)
	assert.equal(events[0], null)
	assert.deepEqual(events[1], { _id: 'u-1', role: 'finance' })
	assert.equal(events[2], null)
})

test('crm-dashboard fails closed when hasPagePermission ACL dependency is missing or degraded', async () => {
	const filename = path.join(rootDir, 'uniCloud-alipay/cloudfunctions/crm-dashboard/index.js')
	const source = fs.readFileSync(filename, 'utf8')
	const realRequire = createRequire(filename)
	const createCtx = (db, customRequire) => ({
		exports: {},
		require: customRequire,
		uniCloud: { database: () => db },
		console: { log() {}, warn() {}, error() {} },
		Date,
		Math,
		Set,
		Map,
		Buffer,
		process
	})

	// 1. ../common/pageAcl 与 ./pageAclLocal 均只提供 ensureActionAcl（缺少 hasPagePermission）：加载即拒绝报错
	{
		const { db, reads } = makeScopedDb({ role: 'superadmin' })
		const stubRequire = (id) => {
			if (id === '../common/pageAcl' || id === './pageAclLocal') {
				return { ensureActionAcl: async () => ({ ok: true }) }
			}
			return realRequire(id)
		}
		assert.throws(
			() => vm.runInNewContext(source, createCtx(db, stubRequire), { filename }),
			/鉴权依赖缺失：缺少 ensureActionAcl 或 hasPagePermission/
		)
		assert.deepEqual(reads, [])
	}

	// 2. ../common/pageAcl 缺少 hasPagePermission 而 ./pageAclLocal 完整时：回退到 pageAclLocal 且按真实 ACL 拒绝未授权请求
	{
		const { db, reads } = makeScopedDb(makeOnlyPagesUser(['/pages/index/index']))
		const fallbackRequire = (id) => {
			if (id === '../common/pageAcl') {
				return { ensureActionAcl: async () => ({ ok: true }) }
			}
			return realRequire(id)
		}
		const ctx = createCtx(db, fallbackRequire)
		vm.runInNewContext(source, ctx, { filename })
		const res = await invoke(ctx.exports.main, 'summaryV1', { section: 'quick' })
		assert.equal(res.code, 403)
		assert.deepEqual(reads, [])
	}

	// 3. resolveDashboardPermissions 运行时失去 hasPagePermission：严格抛错，绝不返回任何 true 权限，且 summaryV1 拒绝读表
	{
		const { db, reads } = makeScopedDb({ role: 'superadmin' })
		const ctx = createCtx(db, realRequire)
		vm.runInNewContext(
			`${source}\nexports.__test = { resolveDashboardPermissions, clearHasPagePermission() { hasPagePermission = null } };`,
			ctx,
			{ filename }
		)
		ctx.exports.__test.clearHasPagePermission()
		assert.throws(
			() => ctx.exports.__test.resolveDashboardPermissions({ role: 'superadmin' }),
			/hasPagePermission 不可用/
		)
		await assert.rejects(
			() => invoke(ctx.exports.main, 'summaryV1', { section: 'quick' }),
			/hasPagePermission 不可用/
		)
		assert.deepEqual(reads, [])
	}
})

test('BoilerGasCard distinguishes weekend spans, true zero, first reading, monday missing and exchange pending without false first-reading hints', async () => {
	const boilerSrc = readRepoFile('src/components/domain/boiler/BoilerGasCard.vue')
	const scriptMatch = boilerSrc.match(/<script setup>([\s\S]*?)<\/script>/)
	assert.ok(scriptMatch)
	const script = scriptMatch[1].replace(/^import .*\n/gm, '')
	let currentSummary = null
	let mountedFn = null
	let unmountFn = null
	const volumeFn = (units) => (units == null ? '—' : (units / 10000).toLocaleString('zh-CN', { maximumFractionDigits: 4 }))
	const sandbox = {
		ref: vue.ref,
		computed: vue.computed,
		watch: vue.watch,
		onMounted: (fn) => { mountedFn = fn },
		onBeforeUnmount: (fn) => { unmountFn = fn },
		defineProps: () => ({ activation: 0 }),
		defineEmits: () => () => {},
		defineExpose: () => {},
		onAuthChange: () => () => {},
		boilerCall: async () => currentSummary,
		boilerPath: '/pages/boiler/ledger',
		pendingOperation: () => false,
		volume: volumeFn,
		friendlyDashboardError: () => '失败',
		canPageAction: () => true,
		uni: { showToast: () => {} },
		setTimeout: () => 1,
		clearTimeout: () => {},
		Date
	}
	vm.runInNewContext(
		`${script}\nthis.__out = { summary, interval, todayRecorded, isFirstReading, isExchangePending, noteText, readingRows, canToggleReadings, readingsExpanded, showReadingRows, toggleReadings, onToggleKey, refresh };`,
		sandbox
	)
	const cloneRows = () => JSON.parse(JSON.stringify(sandbox.__out.readingRows.value))

	// 周六+周一跨日区间（9 位累计示数差 36.5 m³）
	currentSummary = {
		today: '2026-11-23',
		latest: { day: '2026-11-23', value: 3461034830000 },
		interval: {
			start: '2026-11-21',
			end: '2026-11-22',
			fromDay: '2026-11-21',
			toDay: '2026-11-23',
			startValue: 3461034465000,
			endValue: 3461034830000,
			amount: 365000,
			exchanges: 0,
			status: ''
		},
		yesterday: { day: '2026-11-22', start: null, end: 3461034830000, amount: null, status: '缺少 2026-11-22 晨读', exchanges: 0 }
	}
	await mountedFn()
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(sandbox.__out.interval.value.amount, 365000)
	assert.equal(sandbox.__out.isFirstReading.value, false)
	assert.equal(sandbox.__out.canToggleReadings.value, false)
	assert.equal(sandbox.__out.showReadingRows.value, true)
	assert.match(sandbox.__out.noteText.value, /缺少 2026-11-22 晨读，单日用量无法拆分/)
	assert.deepEqual(cloneRows(), [
		{ key: 'start', label: '起始表数', day: '2026-11-21', valueText: '346,103,446.5 m³' },
		{ key: 'end', label: '最新表数', day: '2026-11-23', valueText: '346,103,483 m³' }
	])

	// 周六+周一跨日同数（真实零 0 m³）
	currentSummary = {
		today: '2026-11-23',
		latest: { day: '2026-11-23', value: 3461034465000 },
		interval: {
			start: '2026-11-21',
			end: '2026-11-22',
			fromDay: '2026-11-21',
			toDay: '2026-11-23',
			startValue: 3461034465000,
			endValue: 3461034465000,
			amount: 0,
			exchanges: 0,
			status: ''
		},
		yesterday: { day: '2026-11-22', start: null, end: 3461034465000, amount: null, status: '缺少 2026-11-22 晨读', exchanges: 0 }
	}
	await sandbox.__out.refresh({ force: true })
	assert.equal(sandbox.__out.interval.value.amount, 0)
	assert.equal(sandbox.__out.showReadingRows.value, true)
	assert.deepEqual(cloneRows(), [
		{ key: 'start', label: '起始表数', day: '2026-11-21', valueText: '346,103,446.5 m³' },
		{ key: 'end', label: '最新表数', day: '2026-11-23', valueText: '346,103,446.5 m³' }
	])

	// 正常相邻两日（突出昨日用量 36.5 m³，9 位实抄表数默认可展开且保留完整精度）
	currentSummary = {
		today: '2026-11-23',
		latest: { day: '2026-11-23', value: 3461034830000 },
		interval: null,
		yesterday: { day: '2026-11-22', start: 3461034465000, end: 3461034830000, amount: 365000, status: '', exchanges: 0 }
	}
	await sandbox.__out.refresh({ force: true })
	assert.equal(sandbox.__out.interval.value, null)
	assert.equal(sandbox.__out.noteText.value, '')
	assert.equal(sandbox.__out.canToggleReadings.value, true)
	assert.equal(sandbox.__out.showReadingRows.value, false)
	sandbox.__out.toggleReadings()
	assert.equal(sandbox.__out.showReadingRows.value, true)
	assert.deepEqual(cloneRows(), [
		{ key: 'start', label: '起始表数', day: '2026-11-22', valueText: '346,103,446.5 m³' },
		{ key: 'end', label: '最新表数', day: '2026-11-23', valueText: '346,103,483 m³' }
	])
	sandbox.__out.onToggleKey({ key: 'Enter', preventDefault: () => {} })
	assert.equal(sandbox.__out.showReadingRows.value, false)

	// 跨日区间中途换表缺旧表止数（待核）
	currentSummary = {
		today: '2026-11-23',
		latest: { day: '2026-11-23', value: 115000 },
		interval: {
			start: '2026-11-21',
			end: '2026-11-22',
			fromDay: '2026-11-21',
			toDay: '2026-11-23',
			startValue: 3461034465000,
			endValue: 115000,
			amount: null,
			exchanges: 1,
			status: '换表缺旧表止数，待核'
		},
		yesterday: { day: '2026-11-22', start: null, end: 115000, amount: null, status: '缺少 2026-11-22 晨读', exchanges: 1 }
	}
	await sandbox.__out.refresh({ force: true })
	assert.equal(sandbox.__out.interval.value.amount, null)
	assert.equal(sandbox.__out.showReadingRows.value, true)
	assert.match(sandbox.__out.noteText.value, /期间换表 1 次。请到台账补全旧表止数。/)
	assert.deepEqual(cloneRows(), [
		{ key: 'start', label: '起始表数', day: '2026-11-21', valueText: '346,103,446.5 m³' },
		{ key: 'end', label: '最新表数', day: '2026-11-23', valueText: '11.5 m³' }
	])

	// 换表缺旧表止数（待核），即使未返回 interval 也绝不能误判为首次晨读
	currentSummary = {
		today: '2026-11-23',
		latest: { day: '2026-11-23', value: 115000 },
		yesterday: { day: '2026-11-22', start: 3461034465000, end: 115000, amount: null, status: '换表缺旧表止数，待核', exchanges: 1 }
	}
	await sandbox.__out.refresh({ force: true })
	assert.equal(sandbox.__out.isExchangePending.value, true)
	assert.equal(sandbox.__out.isFirstReading.value, false)
	assert.equal(sandbox.__out.showReadingRows.value, true)
	assert.doesNotMatch(sandbox.__out.noteText.value, /已录首笔/)
	assert.match(sandbox.__out.noteText.value, /补全旧表止数/)
	assert.deepEqual(cloneRows(), [
		{ key: 'start', label: '起始表数', day: '2026-11-22', valueText: '346,103,446.5 m³' },
		{ key: 'end', label: '最新表数', day: '2026-11-23', valueText: '11.5 m³' }
	])

	// 旧版未返回 interval 但周日缺读（周六+周一已读）：同样不得误判已录首笔
	currentSummary = {
		today: '2026-11-23',
		latest: { day: '2026-11-23', value: 3461034830000 },
		yesterday: { day: '2026-11-22', start: null, end: 3461034830000, amount: null, status: '缺少 2026-11-22 晨读', exchanges: 0 }
	}
	await sandbox.__out.refresh({ force: true })
	assert.equal(sandbox.__out.isFirstReading.value, false)
	assert.doesNotMatch(sandbox.__out.noteText.value, /已录首笔/)
	assert.match(sandbox.__out.noteText.value, /单日无法拆分/)
	assert.deepEqual(cloneRows(), [
		{ key: 'latest', label: '最近晨读', day: '2026-11-23', valueText: '346,103,483 m³' }
	])

	// 真首次晨读
	currentSummary = {
		today: '2026-11-23',
		latest: { day: '2026-11-23', value: 3461034465000 },
		interval: null,
		yesterday: { day: '2026-11-22', start: null, end: 3461034465000, amount: null, status: '尚无起始晨读', exchanges: 0 }
	}
	await sandbox.__out.refresh({ force: true })
	assert.equal(sandbox.__out.isFirstReading.value, true)
	assert.match(sandbox.__out.noteText.value, /已录首笔晨读/)
	assert.deepEqual(cloneRows(), [
		{ key: 'first', label: '首笔晨读', day: '2026-11-23', valueText: '346,103,446.5 m³' }
	])

	// 周一未录
	currentSummary = {
		today: '2026-11-23',
		latest: { day: '2026-11-21', value: 3461034465000 },
		interval: null,
		yesterday: { day: '2026-11-22', start: null, end: null, amount: null, status: '缺少 2026-11-22、2026-11-23 晨读', exchanges: 0 }
	}
	await sandbox.__out.refresh({ force: true })
	assert.equal(sandbox.__out.todayRecorded.value, false)
	assert.equal(sandbox.__out.isFirstReading.value, false)
	assert.equal(sandbox.__out.showReadingRows.value, true)
	assert.deepEqual(cloneRows(), [
		{ key: 'latest', label: '最近晨读', day: '2026-11-21', valueText: '346,103,446.5 m³' }
	])

	// 模板与样式静态契约：完整示数独立行、不截断、支持键盘展开
	const boilerTemplate = boilerSrc.slice(0, boilerSrc.indexOf('<script setup>'))
	const boilerStyle = boilerSrc.slice(boilerSrc.indexOf('<style scoped>'))
	assert.match(boilerTemplate, /class="reading-list"/)
	assert.match(boilerTemplate, /class="reading-row"/)
	assert.match(boilerTemplate, /:aria-expanded="readingsExpanded"/)
	assert.match(boilerTemplate, /@keydown="onToggleKey"/)
	assert.doesNotMatch(boilerStyle, /text-overflow:\s*ellipsis/)
	assert.match(boilerStyle, /\.reading-row__value\s*\{[^}]*font-variant-numeric:\s*tabular-nums/)
	assert.match(boilerStyle, /\.reading-row__value\s*\{[^}]*white-space:\s*nowrap/)

	unmountFn()
})
