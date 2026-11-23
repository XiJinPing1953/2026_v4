'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const vue = require('vue')
const version = 'operating-brief/2026-10-23.1'
const financeVersion = 'operating-brief-finance/2026-10-23.1'
const currentVersion = 'operating-brief-current/2026-10-24.1'
const currentDomain = subtotal => ({ ...available(), verified_subtotal: subtotal, issue_count: 0, issues_complete: true, coverage: { complete: true, total_customers: 4, verified_customers: 4, pending_customers: 0 } })
const available = () => ({ complete: true, status: 'available', issues: [] })
const unavailable = () => ({ complete: false, status: 'unavailable', issues: [{ code: 'SOURCE_UNRESOLVED', message: '来源待核' }] })
const strip = path => fs.readFileSync(path, 'utf8').replace(/^import .*\n/gm, '').replace(/^export /gm, '')
const settle = () => new Promise(resolve => setImmediate(resolve))

function deferred() {
	let resolve, reject
	const promise = new Promise((yes, no) => { resolve = yes; reject = no })
	return { promise, resolve, reject }
}
function brief(period = 'yesterday', value = 10) {
	return { code: 0, data: {
		section: 'brief', version, finance_version: financeVersion, period, complete: true, updated_at: 1792717200000,
		range: { start: period === 'month' ? '2026-10-01' : period === 'today' ? '2026-10-23' : '2026-10-22', end: period === 'yesterday' ? '2026-10-22' : '2026-10-23', today: '2026-10-23' }, money_scale: 3,
		business: { sales: value, flow: 2, total: value + 2, net: value + 2, positive: value + 2, negative: 0, ...available(),
			positive_settlement: { principal: value + 2, allocated: 1, sale_rounding: 0.1, receipt_rounding: 0.1, rounding: 0.2,
				outstanding: value + 0.8, as_of: 'current', ...available() } },
		cash: { received: 8, refund: 1, net: 7, ...available(), scope: 'posted_receipts', evidence: available(),
			destinations: { same_period: 1, prior_period: 1, future_period: 0, other: 0, refunded_after_or_current: 1,
				remaining_prepay: 3, remaining_settlement: 1, remaining_unknown: 1, total: 8, basis: 'current_allocation', ...available() } },
		operations: { sale_weight_kg: 120, sale_bottle_count: 5, customer_count: 3, recorded_outflow_kg: 144.468, fill_bottle_weight_kg: 100, fill_bottle_count: 4, local_weight_kg: 32.123, local_count: 1, vehicle_weight_kg: 12.345, vehicle_count: 2, ...available() }
	} }
}
function current() {
	return { code: 0, data: { section: 'current', version, current_version: currentVersion, complete: true, updated_at: 1792717200000, money_scale: 3,
		current: { receivable: 20.123, prepay: 5.123, offset_credit: 0, customer_count: 4, complete: true,
			prepay_label: '可用款（不含退气抵款）', prepay_sources: { manual_prepay: 5.123, receipt_unallocated: 0, opening_prepay: 0, deposit_transfer: 0, settlement_fee: 0 },
			debt: currentDomain(20.123), available_funds: currentDomain(5.123), debt_ranking: { ...available(), total_receivable: 20.123, positive_customer_count: 3,
				items: [{ customer_id: 'c1', name: '客户一', code: '001', amount: 10, share_of_total: 0.496944 },
					{ customer_id: 'c2', name: '客户二', code: '002', amount: 6, share_of_total: 0.298167 },
					{ customer_id: 'c3', name: '客户三', code: '003', amount: 4.123, share_of_total: 0.20489 }] } },
		pending: { count: 2, amount: 4.005, ...available() }
	} }
}
function tankLoss(period = 'yesterday', amount = 20) {
	return { code: 0, data: {
		section: 'tank_loss', version, period, range: brief(period).data.range, complete: true,
		status: amount < 0 ? 'needs_review' : 'available', opening: { weight_kg: 1200, observed_at: 1792598400000, level_kpa: 12.5 },
		closing: { weight_kg: 1120 - amount, observed_at: 1792684800000, level_kpa: 11.8 },
		inbound_kg: 0, recorded_outflow_kg: 80, estimated_consumption_kg: 80 + amount, estimated_loss_kg: amount, issues: amount < 0 ? [{ code: amount < -80 ? 'tank_stock_increase_without_inbound' : 'negative_estimated_loss', message: amount < -80 ? '罐存增加但登记入罐为零，请核对入库记录' : '已登记出罐超过液位估算耗气，请核对出罐与液位依据' }] : [],
		outflow: { weight_kg: 80, complete: true, issues: [], channels: [
			{ key: 'bottle', label: '钢瓶充装', weight_kg: 50, count: 2, count_unit: '瓶次', complete: true },
			{ key: 'local', label: '地方车', weight_kg: 10, count: 1, count_unit: '次', complete: true },
			{ key: 'vehicle', label: '车辆燃气加注', weight_kg: 10, count: 1, count_unit: '次', complete: true },
			{ key: 'other', label: '整车补气及其他', weight_kg: 10, count: 1, count_unit: '次', complete: true }
		] },
		updated_at: 1792717200000, estimate_version: 'test-liquid-estimate', snapshot_consistent: false
	} }
}
function failDomain(block, fields = []) {
	Object.assign(block, unavailable())
	if (block.coverage) Object.assign(block, { verified_subtotal: null, issue_count: 1, issues_complete: true, coverage: { complete: true, total_customers: 4, verified_customers: 0, pending_customers: 4 } })
	for (const field of fields) block[field] = null
	return block
}
const BUSINESS_FIELDS = ['sales', 'flow', 'total', 'net', 'positive', 'negative']
const SETTLEMENT_FIELDS = ['principal', 'allocated', 'sale_rounding', 'receipt_rounding', 'rounding', 'outstanding']
const DESTINATION_FIELDS = ['same_period', 'prior_period', 'future_period', 'other', 'refunded_after_or_current', 'remaining_prepay', 'remaining_settlement', 'remaining_unknown', 'total']
function report(range) {
	const rows = []
	for (let time = Date.parse(`${range.start}T00:00:00Z`); time <= Date.parse(`${range.end}T00:00:00Z`); time += 86400000) {
		rows.push({ date: new Date(time).toISOString().slice(0, 10), fill_bottle_count: 1, fill_bottle_weight: 3.123,
			local_count: 0, local_weight: 0, vehicle_count: 2, vehicle_weight: 22.123,
			sale_customer_count: 1, sale_bottle_count: 1, sale_weight: 3.123, other_count: 0, other_weight: 0 })
	}
	return { code: 0, data: { section: 'daily_report', version, daily_version: 'operating-daily/2026-10-26.1', sale_ids: ['sale-1'], sale_weights: [{ source_id: 'sale-1', weight_kg: 3.123 * rows.length }], export_evidence: { complete: true, issues: [], issue_count: 0 }, source_token: 'fixture-token', range: { ...range }, complete: true, daily_report: { rows }, updated_at: 1792717200000 } }
}
function harness(options = {}) {
	const calls = [], currents = [], tankLosses = [], reports = [], sales = [], sources = [], timers = new Map()
	const enqueue = list => query => { const request = { query, ...deferred() }; list.push(request); return request.promise }
	const ctx = {
		ref: vue.ref, computed: vue.computed, onBeforeUnmount() {},
		getOperatingSourcesV1: enqueue(sources), getOperatingBriefV1: enqueue(calls), getOperatingCurrentV1: enqueue(currents), getOperatingTankLossV1: enqueue(tankLosses), getDashboardDailyReportV1: enqueue(reports), listSalesV2: enqueue(sales),
		Date, Number, Object, Array, Boolean, Set, Error,
		setInterval: fn => { const id = Symbol(); timers.set(id, fn); return id }, clearInterval: id => timers.delete(id)
	}
	vm.runInNewContext(strip('src/services/mappers/operatingBrief.js') + '\n' + strip('src/composables/dashboard/useOperatingBrief.js') + '\nthis.api = { useOperatingBrief, operatingBriefDateRange, mapOperatingAnalysis, mapOperatingSources, mapOperatingBrief, mapOperatingCurrent, mapOperatingTankLoss, tankLossPresentation, operatingReviewItems, mapDashboardDailyReport };', ctx)
	return { ...ctx.api, state: ctx.api.useOperatingBrief(options), calls, currents, tankLosses, reports, sales, sources, timers }
}

test('business dates use UTC+8 and this month stops at today', () => {
	const h = harness()
	const now = Date.parse('2026-10-22T16:00:00Z')
	assert.equal(h.operatingBriefDateRange('today', now).start, '2026-10-23')
	assert.equal(h.operatingBriefDateRange('yesterday', now).start, '2026-10-22')
	assert.equal(h.operatingBriefDateRange('month', now).end, '2026-10-23')
	assert.equal(h.operatingBriefDateRange('lastMonth', now).end, '2026-09-30')
})

test('old backend, missing numbers and partial date coverage never become zero or complete reports', () => {
	const h = harness()
	assert.throws(() => h.mapOperatingBrief({ kpi: {}, daily_report: {} }, 'yesterday'), /完整数据/)
	const mismatch = brief('today').data; mismatch.range.start = '2026-10-22'
	assert.throws(() => h.mapOperatingBrief(mismatch, 'today'), /不一致/)
	const b = brief().data; b.cash.net = null
	assert.throws(() => h.mapOperatingBrief(b, 'yesterday'), /未完成/)
	const missingOutflow = brief().data; delete missingOutflow.operations.recorded_outflow_kg
	assert.throws(() => h.mapOperatingBrief(missingOutflow, 'yesterday'), /未完成/)
	const authoritativeOutflow = brief().data; authoritativeOutflow.operations.recorded_outflow_kg = 123.456
	assert.equal(h.mapOperatingBrief(authoritativeOutflow, 'yesterday').operations.recorded_outflow_kg, 123.456, 'display preserves the server total rather than summing channels')
	const c = current().data; c.current.debt.complete = false
	assert.throws(() => h.mapOperatingCurrent(c), /未完成/)
	const range = { start: '2026-10-01', end: '2026-10-23' }
	const r = report(range).data
	assert.equal(h.mapDashboardDailyReport(r, range).rows.length, 23)
	r.daily_report.rows.pop()
	assert.throws(() => h.mapDashboardDailyReport(r, range), /完整日期/)
	const duplicate = report(range).data; duplicate.daily_report.rows[0] = duplicate.daily_report.rows[1]
	assert.throws(() => h.mapDashboardDailyReport(duplicate, range), /重复/)
})

test('financial domains preserve independent available amounts while unavailable amounts stay null', async () => {
	const h = harness(); h.state.setVisible(true)
	const response = brief()
	response.data.complete = false
	failDomain(response.data.business, BUSINESS_FIELDS)
	failDomain(response.data.business.positive_settlement, SETTLEMENT_FIELDS)
	h.calls[0].resolve(response); await settle()
	assert.equal(h.state.error.value, '')
	assert.equal(h.state.result.value.business.total, null)
	assert.equal(h.state.result.value.cash.net, 7)
	assert.equal(h.state.result.value.operations.customer_count, 3)
	const settlementOnly = brief().data; settlementOnly.complete = false
	failDomain(settlementOnly.business.positive_settlement, SETTLEMENT_FIELDS)
	assert.equal(h.mapOperatingBrief(settlementOnly, 'yesterday').business.total, 12)
	const cashOnly = brief().data; cashOnly.complete = false
	failDomain(cashOnly.cash, ['received', 'refund', 'net'])
	failDomain(cashOnly.cash.destinations, DESTINATION_FIELDS)
	assert.equal(h.mapOperatingBrief(cashOnly, 'yesterday').business.positive, 12)
	assert.equal(cashOnly.cash.received, null)
	h.state.dispose()
})

test('receipt evidence and allocation destinations can fail without suppressing verified cash receipt totals', () => {
	const h = harness()
	for (const target of ['evidence', 'destinations']) {
		const data = brief().data; data.complete = false
		failDomain(data.cash[target], target === 'destinations' ? DESTINATION_FIELDS : [])
		const mapped = h.mapOperatingBrief(data, 'yesterday')
		assert.equal(mapped.cash.received, 8)
		assert.equal(mapped.cash.refund, 1)
		assert.equal(mapped.cash.net, 7)
		assert.equal(mapped.cash[target].status, 'unavailable')
	}
})

test('financial mapper rejects missing new contracts, contradictory available states and malformed amounts', () => {
	const h = harness()
	for (const mutate of [
		data => { delete data.finance_version },
		data => { delete data.business.positive_settlement },
		data => { delete data.business.net },
		data => { data.business.negative = -1 },
		data => { data.business.positive_settlement.rounding = null },
		data => { data.business.positive_settlement.allocated = -1 },
		data => { data.business.positive_settlement.as_of = 'period_end' },
		data => { delete data.cash.evidence },
		data => { delete data.cash.destinations },
		data => { data.cash.destinations.total = '8' },
		data => { data.cash.destinations.basis = 'receipt_day' },
		data => { data.cash.complete = false },
		data => { data.cash.received = Infinity },
		data => { data.cash.refund = -1 },
		data => { data.operations.customer_count = 1.5 },
		data => { data.complete = false; Object.assign(data.business, unavailable()) },
		data => { data.complete = false; failDomain(data.business, BUSINESS_FIELDS) },
		data => { failDomain(data.cash.evidence) }
	]) {
		const data = brief().data; mutate(data)
		assert.throws(() => h.mapOperatingBrief(data, 'yesterday'), /未完成|不一致/, mutate.toString())
	}
	const signed = brief().data
	Object.assign(signed.business, { sales: -2, flow: 0, total: -2, net: -2, positive: 0, negative: 2 })
	for (const key of SETTLEMENT_FIELDS) signed.business.positive_settlement[key] = 0
	Object.assign(signed.cash, { received: 0, refund: 3, net: -3 })
	for (const key of DESTINATION_FIELDS) signed.cash.destinations[key] = 0
	assert.equal(h.mapOperatingBrief(signed, 'yesterday').business.net, -2)
})

test('current debt, available funds and pending receipts retain independent unavailable states', async () => {
	const h = harness(); h.state.setVisible(true)
	const response = current(), data = response.data
	data.complete = false; data.current.complete = false
	failDomain(data.current.debt)
	data.current.receivable = null
	failDomain(data.current.debt_ranking, ['total_receivable', 'positive_customer_count'])
	data.current.debt_ranking.items = []
	h.currents[0].resolve(response); await settle()
	assert.equal(h.state.currentError.value, '')
	assert.equal(h.state.current.value.current.receivable, null)
	assert.equal(h.state.current.value.current.prepay, 5.123)
	assert.equal(h.state.current.value.pending.amount, 4.005)
	const funds = current().data; funds.complete = false; funds.current.complete = false
	failDomain(funds.current.available_funds)
	Object.assign(funds.current, { prepay: null, offset_credit: null, prepay_sources: null })
	assert.equal(h.mapOperatingCurrent(funds).current.receivable, 20.123)
	const pending = current().data; pending.complete = false
	failDomain(pending.pending, ['count', 'amount'])
	assert.equal(h.mapOperatingCurrent(pending).current.prepay, 5.123)
	h.state.dispose()
})

test('current mapper accepts a real zero empty ranking and rejects corrupted or missing ranking contracts', () => {
	const h = harness(), empty = current().data
	empty.current.receivable = 0; empty.current.debt.verified_subtotal = 0
	Object.assign(empty.current.debt_ranking, { total_receivable: 0, positive_customer_count: 0, items: [] })
	assert.equal(h.mapOperatingCurrent(empty).current.debt_ranking.items.length, 0)
	for (const mutate of [
		data => { delete data.current.debt },
		data => { delete data.current.available_funds },
		data => { delete data.current.debt_ranking },
		data => { delete data.current.prepay_sources },
		data => { data.current.debt_ranking.items[0].share_of_total = 1.01 },
		data => { data.current.debt_ranking.items[0].share_of_total = NaN },
		data => { data.current.debt_ranking.items[0].amount = 0 },
		data => { data.current.debt_ranking.items[0].amount = 30 },
		data => { data.current.debt_ranking.items[0].customer_id = '' },
		data => { data.current.debt_ranking.items[1].customer_id = 'c1' },
		data => { data.current.debt_ranking.items[0].code = 123 },
		data => { data.current.debt_ranking.total_receivable = 99 },
		data => { data.current.debt_ranking.positive_customer_count = 1 },
		data => { data.current.debt_ranking.positive_customer_count = 5 },
		data => { data.current.debt_ranking.complete = false },
		data => { data.current.prepay = null },
		data => { data.pending.amount = null },
		data => { data.pending.count = 2.5 }
	]) {
		const data = current().data; mutate(data)
		assert.throws(() => h.mapOperatingCurrent(data), /未完成|不一致/, mutate.toString())
	}
})

function partialCurrent() {
	const data = current().data
	data.complete = false; data.current.complete = false; data.current.receivable = null
	Object.assign(data.current.debt, { ...unavailable(), status: 'partial', verified_subtotal: 12,
		coverage: { complete: true, total_customers: 4, verified_customers: 3, pending_customers: 1 }, issue_count: 1,
		issues: [{ code: 'overpaid', message: '有单据的已抵金额超过应收，需核对原单', source: 'crm_sale_records', source_id: 'sale-1', customer_id: 'c4', customer_name: '待核客户', customer_code: '004' }] })
	failDomain(data.current.debt_ranking, ['total_receivable', 'positive_customer_count']); data.current.debt_ranking.items = []
	return data
}

test('current partial subtotals require complete coverage and never become whole-population totals or rankings', () => {
	const h = harness(), data = partialCurrent()
	const mapped = h.mapOperatingCurrent(data)
	assert.equal(mapped.current.receivable, null)
	assert.equal(mapped.current.debt.verified_subtotal, 12)
	assert.equal(mapped.current.prepay, 5.123)
	assert.equal(mapped.current.debt_ranking.items.length, 0)
	for (const mutate of [
		data => { data.current.debt.coverage.verified_customers = 4 },
		data => { data.current.debt.coverage.complete = false },
		data => { data.current.debt.verified_subtotal = null },
		data => { data.current.debt.verified_subtotal = -1 },
		data => { data.current.receivable = 12 },
		data => { data.current.debt.complete = true },
		data => { data.current.debt_ranking = current().data.current.debt_ranking },
		data => { data.current.debt.issue_count = 0 },
		data => { data.current.debt.issues_complete = true; data.current.debt.issue_count = 2 }
	]) { const bad = partialCurrent(); mutate(bad); assert.throws(() => h.mapOperatingCurrent(bad), /未完成|不一致/) }
	const unknown = partialCurrent()
	Object.assign(unknown.current.debt, { status: 'unavailable', verified_subtotal: null, coverage: { complete: false, total_customers: null, verified_customers: null, pending_customers: null } })
	assert.equal(h.mapOperatingCurrent(unknown).current.debt.coverage.total_customers, null)
})

test('known previous current contract remains readable during rollout but cannot advertise partial sums', () => {
	const h = harness(), old = current().data
	delete old.current_version
	old.current.debt = available(); old.current.available_funds = available()
	assert.equal(h.mapOperatingCurrent(old).current.debt.verified_subtotal, 20.123)
	const invalid = partialCurrent(); delete invalid.current_version
	assert.throws(() => h.mapOperatingCurrent(invalid), /未完成|不一致/)
})

test('review items deduplicate source issues across metrics and never invent receipt adjustment deep links', () => {
	const h = harness(), issue = { code: 'pending_receipt', message: '收款调整尚未完成', source: 'crm_customer_receipts', source_id: 'r/1', customer_id: 'c/1', customer_name: '客户甲', action: 'resume_receipt_adjustment' }
	const block = { complete: false, issues: [issue, { ...issue, code: 'balance_pending', message: '相关可用款待核' }] }
	const rows = h.operatingReviewItems([['客户欠款', block], ['客户可用款', block]])
	assert.equal(rows.length, 1)
	assert.equal(rows[0].messages.length, 2)
	assert.equal(rows[0].actions.length, 1)
	assert.equal(rows[0].actions[0].route, '/pages/customer/statement?_id=c%2F1')
	assert.match(rows[0].hint, /收款记录/)
	const unknown = h.operatingReviewItems([['待核', { complete: false, issues: [{ ...issue, source: 'unknown', customer_id: null, action: 'javascript:fake' }] }]])
	assert.equal(unknown[0].actions.length, 0)
	for (const source of ['crm_cashier_intakes', 'crm_cashier_receipt_intakes']) {
		const intake = h.operatingReviewItems([['待核', { complete: false, issues: [{ ...issue, source, customer_id: null }] }]])
		assert.equal(intake[0].actions[0].route, '/pages/cashier/receipt-intake')
	}
})

async function renderBrief(h, expanded = '', canView = () => true) {
	const { parse, compileScript } = require('@vue/compiler-sfc')
	let template = fs.readFileSync('src/components/domain/dashboard/OperatingBrief.vue', 'utf8')
	template = template.replace("const expanded = ref('')", `const expanded = ref(${JSON.stringify(expanded)})`)
	const source = compileScript(parse(template).descriptor, { id: 'brief-state-view', inlineTemplate: true, templateOptions: { compilerOptions: { isCustomElement: tag => ['view', 'text', 'scroll-view'].includes(tag) } } }).content
		.replace(/^import \{([^}]+)\} from ["']vue["']/gm, (_, names) => `const {${names.replace(/\bas\b/g, ':')}} = Vue`)
		.replace(/^import .*$/gm, '').replace('export default', 'globalThis.Component =')
	const context = vm.createContext({ Vue: { ...vue, onMounted() {} }, onShow() {}, onHide() {},
		useOperatingBrief: () => h.state, tankLossPresentation: h.tankLossPresentation, operatingReviewItems: h.operatingReviewItems,
		AppButton: { setup(_, { slots }) { return () => vue.h('button', slots.default?.()) } } })
	for (const name of ['OperatingBriefInsights', 'OperatingOutflowChart', 'OperatingBriefSources']) {
		const child = compileScript(parse(fs.readFileSync(`src/components/domain/dashboard/${name}.vue`, 'utf8')).descriptor, { id: name, inlineTemplate: true, templateOptions: { compilerOptions: { isCustomElement: tag => ['view', 'text'].includes(tag) } } }).content
			.replace(/^import \{([^}]+)\} from ["']vue["']/gm, (_, names) => `const {${names.replace(/\bas\b/g, ':')}} = Vue`)
			.replace(/^import .*$/gm, '').replace('export default', 'globalThis.Child =')
		const childContext = vm.createContext({ Vue: vue })
		vm.runInContext(child, childContext); context[name] = childContext.Child
	}
	vm.runInContext(source, context)
	const app = vue.createSSRApp(context.Component, { canView })
	app.config.warnHandler = () => {}
	app.component('scroll-view', { setup(_, { slots }) { return () => vue.h('div', slots.default?.()) } })
	return require('@vue/server-renderer').renderToString(app)
}

const renderedSummary = html => html.match(/class="insights__summary"[\s\S]*?<\/view>/)?.[0] || ''
function levelEvidence(data, change = -0.7) {
	Object.assign(data.opening, { gateway_id: 'main-gateway' })
	Object.assign(data.closing, { gateway_id: 'main-gateway', level_kpa: data.opening.level_kpa + change })
	return { ...data, level_change_kpa: change }
}
test('summary uses same-cutoff filling events and server liquid-level change, while identifying estimated tank loss', async () => {
	const h = harness(); h.state.result.value = h.mapOperatingBrief(brief().data, 'yesterday')
	h.state.tankLoss.value = h.mapOperatingTankLoss(levelEvidence(tankLoss().data), 'yesterday')
	const summary = renderedSummary(await renderBrief(h))
	assert.match(summary, /钢瓶灌装 2 瓶次，共 50 kg/)
	assert.doesNotMatch(summary, /钢瓶灌装 4 瓶次/)
	assert.match(summary, /液位下降 0.7 kPa（12.5 → 11.8 kPa）/)
	assert.match(summary, /储罐收支估算损耗约 20 kg/)
	assert.match(summary, /不能直接归为钢瓶灌装亏损/)
})
test('summary preserves verified zero and rising liquid, but never calls a negative estimate a confirmed filling loss', async () => {
	const h = harness(), zero = levelEvidence(tankLoss('yesterday', 0).data, 0)
	zero.outflow.channels.forEach(row => { row.count = 0; row.weight_kg = 0 })
	zero.outflow.weight_kg = zero.recorded_outflow_kg = zero.estimated_consumption_kg = 0
	h.state.tankLoss.value = h.mapOperatingTankLoss(zero, 'yesterday')
	let summary = renderedSummary(await renderBrief(h))
	assert.match(summary, /钢瓶灌装 0 瓶次，共 0 kg/); assert.match(summary, /液位持平，变化 0 kPa/)
	assert.match(summary, /估算损耗0 kg/)
	h.state.tankLoss.value = h.mapOperatingTankLoss(levelEvidence(tankLoss('yesterday', -20539).data, 3), 'yesterday')
	summary = renderedSummary(await renderBrief(h))
	assert.match(summary, /液位上升 3 kPa/); assert.match(summary, /估算损耗待核/)
	assert.doesNotMatch(summary, /20,539|估算盈余/)
})
test('summary excludes stale or other-day gas while retaining an independently valid business result', async () => {
	const h = harness(); h.state.result.value = h.mapOperatingBrief(brief().data, 'yesterday')
	h.state.tankLoss.value = h.mapOperatingTankLoss(levelEvidence(tankLoss().data), 'yesterday')
	for (const field of ['tankLossStale', 'tankLossError']) {
		h.state[field].value = field === 'tankLossError' ? '连接失败' : true
		const summary = renderedSummary(await renderBrief(h))
		assert.match(summary, /销售净气量 120 kg/); assert.match(summary, /灌装与储罐依据更新未完成/)
		assert.doesNotMatch(summary, /钢瓶灌装 2|液位下降|损耗约 20/)
		h.state[field].value = field === 'tankLossError' ? '' : false
	}
	h.state.tankLoss.value.range = { ...h.state.tankLoss.value.range, start: '2026-10-21', end: '2026-10-21' }
	assert.doesNotMatch(renderedSummary(await renderBrief(h)), /钢瓶灌装 2|液位下降|损耗约 20/)
})
test('liquid-level change rejects mismatched arithmetic or gateways; rollout without the field remains compatible', () => {
	const h = harness(); h.mapOperatingTankLoss(tankLoss().data, 'yesterday')
	const bad = levelEvidence(tankLoss().data)
	bad.level_change_kpa = 3
	assert.throws(() => h.mapOperatingTankLoss(bad, 'yesterday'))
	bad.level_change_kpa = -0.7; bad.closing.gateway_id = 'other'
	assert.throws(() => h.mapOperatingTankLoss(bad, 'yesterday'))
})

test('rendered current funds show verified subtotal and source actions, with no empty ranking or fabricated zero', async () => {
	const h = harness(); h.state.current.value = h.mapOperatingCurrent(partialCurrent())
	const partial = await renderBrief(h, 'current-review')
	assert.match(partial, /已核客户欠款小计/); assert.match(partial, /已核 3 \/ 4 户，1 户待核/)
	assert.match(partial, /¥12.00/); assert.match(partial, /查看销售单/); assert.match(partial, /查看客户账款/)
	assert.doesNotMatch(partial, /欠款前三|完整核算后显示排名/)
	const unavailable = current().data; unavailable.complete = false; unavailable.current.complete = false
	for (const block of [unavailable.current.debt, unavailable.current.available_funds]) failDomain(block)
	Object.assign(unavailable.current, { receivable: null, prepay: null, offset_credit: null, prepay_sources: null })
	failDomain(unavailable.current.debt_ranking, ['total_receivable', 'positive_customer_count']); unavailable.current.debt_ranking.items = []
	h.state.current.value = h.mapOperatingCurrent(unavailable)
	const empty = await renderBrief(h)
	assert.match(empty, /客户资金暂不可汇总/); assert.doesNotMatch(empty, /欠款前三|brief__balance-value|完整核算后显示排名/)
	h.state.current.value = h.mapOperatingCurrent(partialCurrent())
	assert.doesNotMatch(await renderBrief(h, 'current-review', () => false), /查看销售单|查看客户账款|当前客户资金/)
	h.state.current.value = null; h.state.currentError.value = '连接失败'
	const failed = await renderBrief(h)
	assert.match(failed, /读取失败：连接失败/); assert.doesNotMatch(failed, /客户资金暂不可汇总/)
})

test('rendered negative tank difference stays in evidence and directs to real inbound records without implying surplus', async () => {
	const h = harness(); h.state.tankLoss.value = h.mapOperatingTankLoss(tankLoss('yesterday', -20539).data, 'yesterday')
	const closed = await renderBrief(h)
	assert.match(closed, /暂无法确认/); assert.match(closed, /请核对入库记录/)
	assert.doesNotMatch(closed, /20,539|估算盈余/)
	const opened = await renderBrief(h, 'loss')
	assert.match(opened, /-20,539 kg/); assert.match(opened, /核对入库记录/)
	assert.doesNotMatch(opened, /估算盈余/)
	assert.doesNotMatch(await renderBrief(h, 'loss', () => false), /核对入库记录 →/)
})

test('gas mapper preserves independently known channels and consumption when loss or a channel cannot be confirmed', () => {
	const h = harness(), data = tankLoss().data
	data.status = 'insufficient_data'; data.estimated_loss_kg = null; data.recorded_outflow_kg = null
	data.issues = [{ code: 'filling_time_unknown', message: '钢瓶记录缺业务时刻' }]
	Object.assign(data.outflow, { complete: false, weight_kg: null, issues: data.issues })
	Object.assign(data.outflow.channels[0], { complete: false, weight_kg: null, count: null })
	const mapped = h.mapOperatingTankLoss(data, 'yesterday')
	assert.equal(mapped.estimated_consumption_kg, 100)
	assert.equal(mapped.outflow.channels[0].weight_kg, null)
	assert.equal(mapped.outflow.channels[1].weight_kg, 10)
	assert.equal(h.tankLossPresentation(mapped).amount, null)
	const missingBoundary = tankLoss().data
	Object.assign(missingBoundary, { status: 'insufficient_data', opening: null, estimated_consumption_kg: null,
		estimated_loss_kg: null, issues: [{ code: 'opening_missing_sample', message: '缺期初采样' }] })
	assert.equal(h.mapOperatingTankLoss(missingBoundary, 'yesterday').outflow.weight_kg, 80)
	data.estimated_consumption_kg = -100
	assert.equal(h.mapOperatingTankLoss(data, 'yesterday').status, 'insufficient_data', 'missing outflow takes priority over a negative known consumption')
})

test('old available negative tank estimates safely become review states during deployment transition', () => {
	const h = harness(), old = tankLoss('yesterday', -20539).data
	old.status = 'available'; old.issues = []
	const mapped = h.mapOperatingTankLoss(old, 'yesterday')
	assert.equal(mapped.status, 'needs_review')
	assert.equal(mapped.estimated_loss_kg, -20539)
	assert.equal(h.tankLossPresentation(mapped).amount, null)
	assert.equal(h.tankLossPresentation(mapped).needsReview, true)
	const inconsistent = tankLoss().data
	inconsistent.status = 'needs_review'; inconsistent.issues = [{ code: 'negative_estimated_loss', message: '负差待核' }]
	assert.throws(() => h.mapOperatingTankLoss(inconsistent, 'yesterday'), /不一致/)
})

test('gas mapper rejects legacy or contradictory outflow, counts, consumption and subtotal contracts', () => {
	const h = harness()
	for (const mutate of [
		data => { delete data.outflow },
		data => { delete data.estimated_consumption_kg },
		data => { data.estimated_consumption_kg = '100' },
		data => { data.status = 'insufficient_data'; data.opening = null; data.estimated_loss_kg = null;
			data.issues = [{ code: 'missing_opening', message: '缺期初' }] },
		data => { data.outflow.weight_kg = null },
		data => { data.outflow.weight_kg = 81 },
		data => { data.outflow.channels.pop() },
		data => { data.outflow.channels[3].key = 'bottle' },
		data => { data.outflow.channels[0].weight_kg = -1 },
		data => { data.outflow.channels[0].count = 1.5 },
		data => { data.outflow.channels[3].count_unit = '瓶次' },
		data => { data.outflow.channels[0].complete = false },
		data => { data.closing.observed_at = 'yesterday' }
	]) {
		const data = tankLoss().data; mutate(data)
		assert.throws(() => h.mapOperatingTankLoss(data, 'yesterday'), /未完成|不一致/, mutate.toString())
	}
})

test('mappers accept actual backend empty and independently failed domain response shapes', async () => {
	const { makeDb } = require('./lib/accountingTestHarness.cjs')
	const { readCurrentBrief } = require('../uniCloud-alipay/cloudfunctions/crm-dashboard/currentBrief')
	const { readTankLoss } = require('../uniCloud-alipay/cloudfunctions/crm-dashboard/tankLoss')
	const { readBriefFinance } = require('../uniCloud-alipay/cloudfunctions/crm-dashboard/operatingBriefFinanceRead')
	const { resolveRange, summarizeOperations } = require('../uniCloud-alipay/cloudfunctions/crm-dashboard/operatingBrief')
	const h = harness(), now = Date.now(), range = resolveRange({ period: 'today' }, now)
	for (const failedSales of [false, true]) {
		const db = makeDb({}, { count(name, total) { return failedSales && name === 'crm_sale_records' ? {} : { total } } })
		const finance = await readBriefFinance(db, { period: 'today' }, {}, range, { version, summarizeOperations })
		const mapped = h.mapOperatingBrief(finance.data, 'today')
		assert.equal(mapped.business.complete, !failedSales)
		assert.equal(mapped.cash.received, 0)
		const funds = h.mapOperatingCurrent(await readCurrentBrief(db, { now }))
		assert.equal(funds.current.debt.complete, !failedSales)
		assert.equal(funds.current.prepay, 0)
	}
	const gas = await readTankLoss(makeDb({}), { period: 'today' }, now)
	assert.equal(h.mapOperatingTankLoss(gas.data, 'today').outflow.weight_kg, 0)
	assert.equal(gas.data.estimated_consumption_kg, null)
	const customerRows = ['good', 'pending'].map(_id => ({ _id, name: `合成${_id}`, default_price_unit: 'kg' }))
	const sales = customerRows.map(row => ({ _id: `sale-${row._id}`, customer_id: row._id, date: range.start,
		settlement_mode: 'sale', biz_mode: 'bottle', price_unit: 'kg', unit_price: row._id === 'good' ? 10 : null,
		out_items: [{ net: 10 }], back_items: [], amount_received: 0, created_at: 1, updated_at: 1 }))
	const partial = h.mapOperatingCurrent(await readCurrentBrief(makeDb({ crm_customers: customerRows, crm_sale_records: sales }), { now }))
	assert.equal(partial.current.debt.status, 'partial')
	assert.equal(partial.current.debt.verified_subtotal, 100)
	assert.equal(partial.current.debt.coverage.verified_customers, 1)
	assert.equal(partial.current.debt.coverage.pending_customers, 1)
	assert.equal(partial.current.debt_ranking.items.length, 0)
	assert.equal(h.operatingReviewItems([['客户欠款', partial.current.debt]])[0].actions[0].route, '/pages/sale/detail?_id=sale-pending')
})

test('period switching ignores older responses; periodic reads do not re-read current funds', async () => {
	const h = harness(); h.state.setVisible(true)
	assert.equal(h.calls.length, 1); assert.equal(h.currents.length, 1)
	h.state.setVisible(true)
	assert.equal(h.calls.length, 1, 'mount and onShow do not double-load')
	h.state.selectPeriod('today')
	h.calls[1].resolve(brief('today', 120)); await settle()
	h.calls[0].resolve(brief('yesterday', 10)); await settle()
	assert.equal(h.state.result.value.business.sales, 120)
	assert.equal(h.state.loading.value, false)
	assert.equal(h.currents.length, 1, 'date changes do not query all-history balances')
	h.currents[0].resolve(current()); await settle()
	const poll = [...h.timers.values()][0]; poll(); poll()
	assert.equal(h.calls.length, 3, 'polling skips an in-flight request')
	assert.equal(h.currents.length, 1)
	h.calls[2].resolve(brief('today', 140)); await settle()
	h.state.refreshAll()
	assert.equal(h.currents.length, 2, 'manual refresh also updates current funds')
	h.state.dispose()
})

test('independent failures retain explicitly stale evidence; period switch clears prior amounts', async () => {
	const h = harness(); h.state.setVisible(true)
	h.calls[0].resolve(brief()); h.currents[0].reject(new Error('资金读取未完成')); await settle()
	assert.equal(h.state.result.value.business.total, 12)
	assert.equal(h.state.current.value, null)
	assert.match(h.state.currentError.value, /资金读取/)
	h.state.refresh(); h.calls[1].reject(new Error('连接中断')); await settle()
	assert.equal(h.state.stale.value, true)
	assert.equal(h.state.result.value.business.total, 12)
	h.state.selectPeriod('month')
	assert.equal(h.state.result.value, null)
	h.calls[2].resolve({ code: 0, data: { section: 'full' } }); await settle()
	assert.equal(h.state.result.value, null)
	assert.match(h.state.error.value, /完整数据/)
	h.state.dispose()
})

test('home-only permission loads business data but never requests restricted current funds', async () => {
	let allowed = false
	const h = harness({ canReadCurrent: () => allowed })
	h.state.setVisible(true)
	assert.equal(h.currents.length, 0)
	h.calls[0].resolve(brief()); await settle()
	assert.equal(h.state.result.value.business.total, 12)
	h.state.refreshAll(); h.state.refreshCurrent()
	assert.equal(h.currents.length, 0, 'manual refresh also respects customer-list permission')
	assert.equal(h.state.currentLoading.value, false)
	assert.equal(h.state.currentError.value, '')
	allowed = true
	h.state.refreshCurrent()
	assert.equal(h.currents.length, 1)
	allowed = false
	h.currents[0].resolve(current()); await settle()
	assert.equal(h.state.current.value, null, 'an answer arriving after permission revocation is ignored')
	assert.equal(h.state.currentLoading.value, false)
	h.state.dispose()
})

test('tank loss preserves positive, negative and real zero server values; missing evidence never displays zero', () => {
	const h = harness()
	for (const [signed, label, displayed] of [[20.125, '估算损耗', 20.125], [-8.5, '估算损耗', null], [0, '估算损耗', 0]]) {
		const response = h.mapOperatingTankLoss(tankLoss('yesterday', signed).data, 'yesterday')
		assert.equal(response.estimated_loss_kg, signed)
		assert.equal(h.tankLossPresentation(response).label, label)
		assert.equal(h.tankLossPresentation(response).amount, displayed)
	}
	const missing = tankLoss().data
	missing.status = 'insufficient_data'; missing.opening = null; missing.estimated_consumption_kg = null; missing.estimated_loss_kg = null
	missing.issues = [{ code: 'missing_opening', message: '缺少期初液位采样' }]
	const mapped = h.mapOperatingTankLoss(missing, 'yesterday')
	assert.equal(mapped.issues[0].message, '缺少期初液位采样')
	assert.equal(h.tankLossPresentation(mapped).amount, null)
	const wrong = tankLoss().data; wrong.estimated_loss_kg = null
	assert.throws(() => h.mapOperatingTankLoss(wrong, 'yesterday'), /未完成/)
	const wrongPeriod = tankLoss('today').data; wrongPeriod.range.end = '2026-10-22'
	assert.throws(() => h.mapOperatingTankLoss(wrongPeriod, 'today'), /期间/)
})

test('tank loss requests are independently injectable and old-period replies cannot replace the selected period', async () => {
	const injected = []
	const h = harness({ fetchTankLoss: period => { const request = { period, ...deferred() }; injected.push(request); return request.promise } })
	h.state.setVisible(true)
	assert.equal(h.tankLosses.length, 0, 'injected fetch prevents default API use')
	assert.equal(injected[0].period, 'yesterday')
	h.state.selectPeriod('today')
	assert.equal(injected[1].period, 'today')
	injected[1].resolve(tankLoss('today', -2.125)); await settle()
	injected[0].resolve(tankLoss('yesterday', 99)); await settle()
	assert.equal(h.state.tankLoss.value.period, 'today')
	assert.equal(h.state.tankLoss.value.estimated_loss_kg, -2.125)
	assert.equal(h.state.tankLossLoading.value, false)
	assert.equal(h.state.tankLossError.value, '')
	h.state.dispose()
})

test('tank loss unavailable or failed reads do not erase business data and refresh failures label retained evidence stale', async () => {
	const h = harness(); h.state.setVisible(true)
	h.calls[0].resolve(brief())
	const missing = tankLoss().data
	missing.status = 'insufficient_data'; missing.closing = null; missing.estimated_consumption_kg = null; missing.estimated_loss_kg = null
	missing.issues = [{ code: 'missing_closing', message: '缺少期末液位采样' }]
	h.tankLosses[0].resolve({ code: 0, data: missing }); await settle()
	assert.equal(h.state.result.value.business.total, 12)
	assert.equal(h.state.tankLoss.value.status, 'insufficient_data')
	assert.equal(h.state.tankLossError.value, '')
	h.state.refreshTankLoss(); h.tankLosses[1].resolve(tankLoss()); await settle()
	h.state.refreshTankLoss(); h.tankLosses[2].resolve({ code: 409, msg: '读取期间记录发生变化' }); await settle()
	assert.equal(h.state.tankLoss.value.estimated_loss_kg, 20)
	assert.equal(h.state.tankLossStale.value, true)
	assert.match(h.state.tankLossError.value, /记录发生变化/)
	assert.equal(h.state.result.value.business.total, 12)
	assert.equal(h.state.error.value, '')
	h.state.dispose()
})

test('tank loss polling skips pending reads and ignores hidden/unmounted responses', async () => {
	const h = harness(); h.state.setVisible(true)
	const poll = [...h.timers.values()][0]
	poll(); poll(); assert.equal(h.tankLosses.length, 1)
	h.tankLosses[0].resolve(tankLoss()); await settle()
	poll(); assert.equal(h.tankLosses.length, 2)
	h.state.setVisible(false)
	h.tankLosses[1].resolve(tankLoss('yesterday', 90)); await settle()
	assert.equal(h.state.tankLoss.value.estimated_loss_kg, 20)
	assert.equal(h.state.tankLossStale.value, true)
	assert.equal(h.timers.size, 0)
	h.state.setVisible(true); assert.equal(h.tankLosses.length, 3)
	h.tankLosses[2].resolve(tankLoss('yesterday', 10)); await settle()
	assert.equal(h.state.tankLoss.value.estimated_loss_kg, 10)
	h.state.refreshAll(); assert.equal(h.tankLosses.length, 4)
	h.state.dispose()
	h.tankLosses[3].resolve(tankLoss('yesterday', 100)); await settle()
	assert.equal(h.state.tankLoss.value.estimated_loss_kg, 10)
	assert.equal(h.state.tankLossLoading.value, false)
	assert.equal(h.timers.size, 0)
})

test('hidden and disposed callbacks cannot update state or restart timers', async () => {
	const h = harness(); h.state.setVisible(true); h.state.setVisible(false)
	assert.equal(h.timers.size, 0)
	h.calls[0].resolve(brief()); h.currents[0].resolve(current()); await settle()
	assert.equal(h.state.result.value, null); assert.equal(h.state.current.value, null)
	h.state.setVisible(true)
	assert.equal(h.calls.length, 2); assert.equal(h.currents.length, 2)
	h.state.dispose()
	h.calls[1].resolve(brief()); h.currents[1].resolve(current()); await settle()
	assert.equal(h.state.result.value, null); assert.equal(h.timers.size, 0)
	h.state.setVisible(true); assert.equal(h.calls.length, 2)
})

test('report range changes discard prior responses and failed refresh disables export', async () => {
	const h = harness(); h.state.setVisible(true); h.state.toggleReport()
	h.state.selectReportPreset('month')
	h.reports[1].resolve(report(h.reports[1].query)); await settle()
	const count = h.state.report.value.rows.length
	h.reports[0].resolve(report(h.reports[0].query)); await settle()
	assert.equal(h.state.report.value.rows.length, count)
	assert.equal(h.state.reportCanExport.value, true)
	h.state.refreshReport(); h.reports[2].reject(new Error('查询超时')); await settle()
	assert.equal(h.state.reportStale.value, true)
	assert.equal(h.state.reportCanExport.value, false)
	assert.equal(await h.state.prepareExport(), null)
	h.state.dispose()
})

test('export re-reads exact range and rejects truncated sales or a missing last month day', async () => {
	const h = harness(); h.state.setVisible(true); h.state.toggleReport()
	h.state.selectReportPreset('lastMonth')
	h.reports[1].resolve(report(h.reports[1].query)); await settle()
	const output = h.state.prepareExport()
	assert.equal(h.reports[2].query.start, h.reports[1].query.start)
	const incomplete = report(h.reports[2].query); incomplete.data.daily_report.rows.pop()
	h.reports[2].resolve(incomplete); await settle()
	assert.equal(await output, null); assert.equal(h.sales.length, 0)
	const second = h.state.prepareExport()
	h.reports[3].resolve(report(h.reports[3].query)); await settle()
	h.sales[0].resolve({ code: 0, data: [{ _id: 'sale-1', date: h.sales[0].query.dateStart, accounting: { complete: true, status: 'resolved' } }], paging: { page: 1, total: 2, hasMore: false } }); await settle()
	assert.equal(await second, null)
	assert.match(h.state.exportError.value, /读取未完成/)
	h.state.dispose()
})

test('successful export preserves server weights and changing range cancels older export', async () => {
	const h = harness(); h.state.setVisible(true); h.state.toggleReport()
	h.reports[0].resolve(report(h.reports[0].query)); await settle()
	const output = h.state.prepareExport()
	h.reports[1].resolve(report(h.reports[1].query)); await settle()
	h.sales[0].resolve({ code: 0, data: [{ _id: 'sale-1', date: h.sales[0].query.dateStart, accounting: { complete: true, status: 'resolved' } }], paging: { page: 1, total: 1, hasMore: false } }); await settle()
	h.reports[2].resolve(report(h.reports[2].query)); await settle()
	const data = await output
	assert.equal(data.summaryRows[0].vehicleWeightKg, 22.123)
	assert.equal(data.salesRows.length, 1)
	assert.equal(data.isCurrent(), true)
	const old = h.state.prepareExport()
	h.state.selectReportPreset('yesterday')
	h.reports[3].resolve(report(h.reports[3].query)); await settle()
	assert.equal(await old, null)
	assert.equal(data.isCurrent(), false)
	assert.equal(h.state.exportError.value, '')
	h.state.dispose()
})

test('export refuses out-of-range and unresolved accounting rows even when pagination is complete', async () => {
	for (const invalid of [{ date: '1999-01-01' }, { accounting: { status: 'unresolved' } }, { accounting: { complete: false } }]) {
		const h = harness(); h.state.setVisible(true); h.state.toggleReport()
		h.reports[0].resolve(report(h.reports[0].query)); await settle()
		const output = h.state.prepareExport()
		h.reports[1].resolve(report(h.reports[1].query)); await settle()
		h.sales[0].resolve({ code: 0, data: [{ _id: 'sale-1', date: h.sales[0].query.dateStart, ...invalid }], paging: { page: 1, total: 1, hasMore: false } }); await settle()
		assert.equal(await output, null)
		assert.match(h.state.exportError.value, /日期范围|待核账务/)
		h.state.dispose()
	}
})

test('uni-button keyboard activation handles Enter and Space, skips disabled/repeated keys', () => {
	const source = fs.readFileSync('src/components/domain/dashboard/OperatingBrief.vue', 'utf8')
	const helper = source.match(/function activateOnKey\([^]*?\n\}/)[0]
	const activate = vm.runInNewContext(`${helper}; activateOnKey`)
	const calls = []
	let prevented = 0
	for (const key of ['Enter', ' ', 'Escape']) activate({ key, preventDefault: () => prevented++ }, value => calls.push(value), false, key)
	activate({ key: 'Enter', preventDefault: () => prevented++ }, () => calls.push('disabled'), true)
	activate({ key: 'Enter', repeat: true, preventDefault: () => prevented++ }, () => calls.push('repeat'))
	assert.deepEqual(calls, ['Enter', ' '])
	assert.equal(prevented, 3)
	for (const tag of source.match(/<button\b(?:[^">]|"[^"]*")*>/g)) {
		assert.match(tag, /role="button"/)
		assert.match(tag, /:?tabindex=/)
		assert.match(tag, /@keydown="activateOnKey/)
	}
})


async function analyzedBrief(period = 'yesterday', fixture = '') {
	const { analysisFixture } = await import('../preview/mobile/dashboard.mjs')
	const response = brief(period)
	response.data.analysis = analysisFixture(response.data.range.today, period, fixture)
	return response
}

test('analysis preserves signed quantities, true zero and gaps; rejects corrupted dates and contributions independently', async () => {
	const h = harness(), response = await analyzedBrief('yesterday', 'trend-gap')
	const mapped = h.mapOperatingBrief(response.data, 'yesterday')
	assert.ok(mapped.analysis)
	assert.equal(mapped.analysis.trend.points[2].value, -120)
	assert.equal(mapped.analysis.trend.points[3].value, null)
	const empty = h.mapOperatingBrief((await analyzedBrief('yesterday', 'empty')).data, 'yesterday')
	assert.equal(empty.analysis.comparison.metrics.business_net.rate, null)
	for (const corrupt of [
		a => { a.trend.points[0].date = a.trend.points[1].date },
		a => { a.trend.points[3].value = 0 },
		a => { a.drivers.other_delta = 999 },
		a => { a.comparison.metrics.business_net.rate = 999 }
	]) {
		const data = JSON.parse(JSON.stringify(response.data)); corrupt(data.analysis)
		const result = h.mapOperatingBrief(data, 'yesterday')
		assert.equal(result.analysis, null)
		assert.match(result.analysis_error, /依据/)
		assert.equal(result.business.net, response.data.business.net)
	}
})

test('today and month start refuse whole-day comparisons; month end compares common complete days', async () => {
	const { analysisFixture } = await import('../preview/mobile/dashboard.mjs'), h = harness()
	for (const [today, period] of [['2026-10-26', 'today'], ['2026-11-01', 'month'], ['2028-03-31', 'month']]) {
		const mapped = h.mapOperatingAnalysis(analysisFixture(today, period), today, period)
		if (today === '2028-03-31') {
			assert.equal(mapped.comparison.current_range.end, '2028-03-29')
			assert.equal(mapped.comparison.baseline_range.end, '2028-02-29')
		} else assert.equal(mapped.comparison.status, 'not_comparable')
	}
})

test('source pages ignore old periods and reject changed or truncated evidence', async () => {
	const h = harness(); h.state.setVisible(true)
	h.calls[0].resolve(await analyzedBrief()); await settle()
	const opened = h.state.openSources({ metric: 'business_net', scope: 'period' })
	const query = h.sources[0].query
	const page = { section: 'brief_sources', version: 'operating-analysis/2026-10-26.1', metric: query.metric, scope: query.scope, evidence_token: query.evidence_token, total: 1, next_cursor: null, items: [{ source_type: 'crm_sale_records', source_id: 's1', date: '2026-10-22' }] }
	h.state.selectPeriod('today'); h.sources[0].resolve({ code: 0, data: page }); await opened
	assert.equal(h.state.sources.value, null)
	h.calls[1].resolve(await analyzedBrief('today')); await settle()
	const next = h.state.openSources({ metric: 'business_net', scope: 'period' })
	h.sources[1].resolve({ code: 409, msg: '来源记录已变化' }); await next
	assert.equal(h.state.sources.value, null); assert.match(h.state.sourcesError.value, /已变化/)
	h.state.dispose()
})

test('legacy daily classification remains readable but cannot certify an export', () => {
	const h = harness(), range = { start: '2026-10-01', end: '2026-10-02' }, data = report(range).data
	delete data.daily_version
	const mapped = h.mapDashboardDailyReport(data, range)
	assert.equal(mapped.rows[0].otherWeightKg, null)
	h.state.report.value = mapped
	assert.equal(h.state.reportCanExport.value, false)
})

test('export detects same-count source changes after reading detail', async () => {
	const h = harness(); h.state.setVisible(true); h.state.toggleReport()
	h.reports[0].resolve(report(h.reports[0].query)); await settle()
	const pending = h.state.prepareExport()
	h.reports[1].resolve(report(h.reports[1].query)); await settle()
	h.sales[0].resolve({ code: 0, data: [{ _id: 'sale-1', date: h.sales[0].query.dateStart }], paging: { page: 1, total: 1, hasMore: false } }); await settle()
	const changed = report(h.reports[2].query); changed.data.source_token = 'changed-in-place'
	h.reports[2].resolve(changed); await settle()
	assert.equal(await pending, null); assert.match(h.state.exportError.value, /原单已变化/)
	h.state.dispose()
})

test('export excludes void unresolved rows before checking eligible accounting', async () => {
	const h = harness(); h.state.setVisible(true); h.state.toggleReport()
	h.reports[0].resolve(report(h.reports[0].query)); await settle()
	const output = h.state.prepareExport()
	h.reports[1].resolve(report(h.reports[1].query)); await settle()
	const date = h.sales[0].query.dateStart
	h.sales[0].resolve({ code: 0, data: [{ _id: 'sale-1', date }, { _id: 'void-legacy', date, status: 'void', accounting: { status: 'unresolved', complete: false } }], paging: { page: 1, total: 2, hasMore: false } }); await settle()
	h.reports[2].resolve(report(h.reports[2].query)); await settle()
	assert.equal((await output).salesRows.length, 1)
	assert.equal(h.state.exportError.value, '')
	h.state.dispose()
})

test('actual source reader survives frontend contract and rejects malformed source pages', async () => {
	const { fixture, readAt } = require('./fixtures/operatingBriefAnalysis.runner.cjs')
	const h = harness(), { result } = await readAt(fixture.collections)
	const mapped = h.mapOperatingBrief(result.data, fixture.period)
	assert.ok(mapped.analysis, mapped.analysis_error)
	const query = { metric: 'business_net', scope: 'period', evidence_token: mapped.analysis.evidence.token, expected_range: result.data.range }
	const { result: sources } = await readAt(fixture.collections, { section: 'brief_sources', ...query })
	assert.equal(sources.code, 0)
	assert.ok(h.mapOperatingSources(sources.data, query).items.length)
	for (const corrupt of [
		data => { data.range.start = '1999-01-01' },
		data => { data.items[0].value = NaN },
		data => { data.items[0].date = '1999-01-01' },
		data => { data.next_cursor = '0' },
		data => { data.read_complete = false }
	]) {
		const page = structuredClone(sources.data); corrupt(page)
		assert.throws(() => h.mapOperatingSources(page, query))
	}
})

test('refresh invalidates open evidence explicitly and cancels an in-flight source response', async () => {
	const h = harness(); h.state.setVisible(true)
	h.calls[0].resolve(await analyzedBrief()); await settle()
	const opened = h.state.openSources({ metric: 'business_net' })
	const refresh = h.state.refresh(), updated = await analyzedBrief()
	updated.data.analysis.evidence.token = 'replacement-token'
	h.calls[1].resolve(updated); await refresh
	assert.ok(h.state.sourceQuery.value)
	assert.match(h.state.sourcesError.value, /来源已变化/)
	h.sources[0].resolve({ code: 0, data: {} }); await opened
	assert.equal(h.state.sources.value, null)
	assert.match(h.state.sourcesError.value, /来源已变化/)
	h.state.dispose()
})

test('physical daily totals remain readable when monetary export evidence is unresolved', () => {
	const h = harness(), range = { start: '2026-10-25', end: '2026-10-25' }, response = report(range)
	response.data.export_evidence = { complete: false, issues: [{ code: 'missing_price', message: '原单缺少单价' }], issue_count: 1 }
	h.state.report.value = h.mapDashboardDailyReport(response.data, range)
	assert.equal(h.state.report.value.rows[0].saleWeightKg, 3.123)
	assert.equal(h.state.reportCanExport.value, false)
	const malformed = report(range).data
	malformed.sale_weights[0].source_id = 'unrelated-sale'
	assert.throws(() => h.mapDashboardDailyReport(malformed, range), /逐单净气量/)
	const restricted = report(range).data
	restricted.authorized = { sales: true, fillings: true, export: false }
	const totalsOnly = h.mapDashboardDailyReport(restricted, range)
	assert.equal(totalsOnly.rows[0].saleWeightKg, 3.123)
	assert.equal(totalsOnly.exportable, false)
	assert.equal(totalsOnly.saleIds, null)
})

test('home shows registered subtotal and loads the whole measured interval separately from daily figures', async () => {
	const { readTankLoss } = require('../uniCloud-alipay/cloudfunctions/crm-dashboard/tankLoss')
	const { makeDb } = require('./lib/accountingTestHarness.cjs')
	const now = Date.parse('2026-11-23T09:00:00+08:00')
	const db = makeDb({ crm_boiler_meter_events: [ ['21', 0], ['23', 1310000] ].map(([day, value]) => ({
		_id: '2026-11-' + day + '_1', day: '2026-11-' + day, kind: 'reading', value
	})) })
	const h = harness({ fetchTankLoss: (period, measured_interval) =>
		readTankLoss(db, { period, measured_interval, outflow_basis: 'boiler_v1' }, now) })
	h.state.setVisible(true); await settle()
	assert.match(await renderBrief(h), /按抄表区间核算 · 2026-11-21 — 2026-11-22/)
	await h.state.setMeasuredInterval(true)
	const aligned = await renderBrief(h)
	assert.match(aligned, /站内锅炉自用/); assert.match(aligned, /87.919 kg/); assert.match(aligned, /131 m³ ÷ 1.49/)
	assert.match(aligned, /返回昨日统计/)
	h.state.selectPeriod('month'); await settle()
	assert.equal(h.state.measuredInterval.value, false)
	const monthly = await renderBrief(h)
	assert.match(monthly, /已核出罐小计/); assert.match(monthly, /已核 87.919 kg/)
	assert.equal(h.state.tankLoss.value.estimated_loss_kg, null)
})

test('production dashboard client retries an old cloud response once and never renders a filling-only balance as boiler-inclusive', async () => {
	const old = { code: 0, data: { section: 'tank_loss' } }
	const current = { code: 0, data: { section: 'tank_loss', outflow_basis: 'boiler_v1' } }
	const ctx = vm.createContext({ callCloud: async () => replies.shift() })
	let replies = [old, current]
	vm.runInContext(strip('src/services/api/dashboard.js') + '\nthis.getTank = getOperatingTankLossV1', ctx)
	assert.equal(await ctx.getTank('yesterday', true), current)
	assert.equal(replies.length, 0)
	replies = [old, old]
	await assert.rejects(ctx.getTank('month'), /版本正在更新/)
	const forbidden = { code: 403 }
	replies = [forbidden, old]
	assert.equal(await ctx.getTank('yesterday'), forbidden)
	assert.equal(replies.length, 1)
})
