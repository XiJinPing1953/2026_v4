<template>
	<view class="insights">
		<template v-if="canReadSales">
			<view class="insights__head">
				<text class="insights__title">销售表现</text>
				<text v-if="weightDeltaText" class="insights__delta" :class="{ 'insights__delta--up': weightDelta > 0, 'insights__delta--down': weightDelta < 0 }">{{ weightDeltaText }}</text>
			</view>
			<view class="insights__metrics">
				<view><text class="insights__muted">销售净气量</text><text class="insights__value">{{ operationMetricText(operations?.sale_weight_kg, ' kg') }}</text></view>
				<view><text class="insights__muted">出瓶数</text><text class="insights__value">{{ operationMetricText(operations?.sale_bottle_count, ' 瓶') }}</text></view>
				<view><text class="insights__muted">交易客户</text><text class="insights__value">{{ operationMetricText(operations?.customer_count, ' 户') }}</text></view>
			</view>
		</template>
		<text v-if="error" class="insights__warning" role="status">{{ error }}</text>
		<template v-if="analysis">
			<view v-if="canReadSales" class="insights__trend">
				<view class="insights__head"><text class="insights__label">近 7 日销售净气量</text><text class="insights__muted">{{ range(analysis.trend.range) }}</text></view>
				<view class="insights__plot" role="img" :aria-label="trendDescription">
					<view class="insights__zero" :style="{ bottom: zero + '%' }"><text>0</text></view>
					<view v-for="point in analysis.trend.points" :key="point.date" class="insights__column">
						<view v-if="point.status === 'available' && point.value !== 0" class="insights__bar" :class="{ 'insights__bar--negative': point.value < 0 }" :style="barStyle(point.value)" />
						<text v-else-if="point.status !== 'available'" class="insights__gap">—</text>
						<text v-else class="insights__real-zero" :style="{ bottom: zero + '%' }">0</text>
						<text class="insights__date">{{ point.date.slice(5) }}</text>
					</view>
				</view>
				<view class="insights__actions-bar">
					<button role="button" tabindex="0" class="insights__button" :aria-expanded="dailyOpen" @click="toggleDaily" @keydown="activateOnKey($event, toggleDaily)">{{ dailyOpen ? '收起每日明细' : '每日明细' }}</button>
					<button v-if="visibleMetrics.length" role="button" tabindex="0" class="insights__button" :aria-expanded="comparisonOpen" @click="toggleComparison" @keydown="activateOnKey($event, toggleComparison)">{{ comparisonOpen ? '收起环比对比' : '环比与客户贡献' }}</button>
					<button v-if="sourceMetrics.length" role="button" tabindex="0" class="insights__button" :aria-expanded="sourcesOpen" @click="toggleSources" @keydown="activateOnKey($event, toggleSources)">{{ sourcesOpen ? '收起原单' : '查原单' }}</button>
				</view>
				<view v-if="sourcesOpen && sourceMetrics.length" class="insights__source-buttons">
					<button v-for="metric in sourceMetrics" :key="metric.key" role="button" :tabindex="stale ? -1 : 0" :disabled="stale" class="insights__button" @click="$emit('sources', { metric: metric.key, scope: 'period' })" @keydown="activateOnKey($event, () => $emit('sources', { metric: metric.key, scope: 'period' }), stale)">{{ metric.label }} →</button>
				</view>
				<view v-if="dailyOpen" class="insights__daily">
					<view v-for="point in analysis.trend.points" :key="point.date">
						<text>{{ point.date }}</text>
						<text>{{ point.status === 'available' ? number(point.value) + ' kg' : '—' }}</text>
						<text class="insights__muted">{{ point.status === 'available' ? point.source_count + ' 单' : point.issues[0]?.message }}</text>
						<button v-if="canView('/pages/sale/list')" role="button" :tabindex="stale ? -1 : 0" :disabled="stale" class="insights__button" @click="$emit('sources', { metric: 'sale_weight_kg', scope: 'trend', date: point.date })" @keydown="activateOnKey($event, () => $emit('sources', { metric: 'sale_weight_kg', scope: 'trend', date: point.date }), stale)">原单 →</button>
					</view>
				</view>
			</view>
			<template v-if="comparisonOpen && visibleMetrics.length">
				<view class="insights__comparison">
					<view class="insights__head"><text class="insights__label">{{ period === 'month' ? '本月同比（同日数）' : '较前一完整日' }}</text></view>
					<text v-if="comparison.status === 'not_comparable'" class="insights__muted">{{ period === 'today' ? '今日未结束，暂不与昨日全天比较。' : '本月尚无完整日。' }}</text>
					<template v-else>
						<text class="insights__muted">{{ range(comparison.baseline_range) }} → {{ range(comparison.current_range) }}</text>
						<view class="insights__compare-head"><text>指标</text><text>基期 → 本期</text><text>增减</text></view>
						<view v-for="metric in visibleMetrics" :key="metric.key" class="insights__compare-row">
							<text>{{ metric.label }}</text>
							<text>{{ metric.data?.status === 'available' ? format(metric.data.baseline, metric.unit) + ' → ' + format(metric.data.current, metric.unit) : '—' }}</text>
							<view><text>{{ metric.data?.status === 'available' ? signed(metric.data.delta, metric.unit) : '—' }}</text><text v-if="metric.data?.rate != null" class="insights__muted">{{ signed(metric.data.rate * 100, '%', 1) }}</text></view>
						</view>
					</template>
				</view>
				<view v-if="analysis.drivers.status === 'available' && canReadBusiness" class="insights__drivers">
					<text class="insights__label">货款增减前三 · 客户</text>
					<view v-for="row in analysis.drivers.items" :key="row.customer_id" class="insights__driver"><text>{{ row.name || row.code || '未命名客户' }}</text><text>{{ signed(row.delta, '元') }}</text></view>
					<view class="insights__driver insights__muted"><text>其他客户</text><text>{{ signed(analysis.drivers.other_delta, '元') }}</text></view>
					<view class="insights__driver"><text>合计变化</text><text>{{ signed(analysis.drivers.total_delta, '元') }}</text></view>
				</view>
			</template>
		</template>
	</view>
</template>

<script setup>
import { computed, ref } from 'vue'
const props = defineProps({
	analysis: { type: Object, default: null },
	operations: { type: Object, default: null },
	businessRange: { type: Object, default: null },
	period: { type: String, default: 'yesterday' },
	attention: { type: String, default: '' },
	canView: { type: Function, default: () => false },
	stale: Boolean,
	loading: Boolean,
	briefError: { type: String, default: '' },
	error: { type: String, default: '' },
	tankLoss: { type: Object, default: null },
	tankLossStale: Boolean,
	tankLossError: { type: String, default: '' },
	tankLossLoading: Boolean
})
defineEmits(['sources'])
const dailyOpen = ref(false)
const comparisonOpen = ref(false)
const sourcesOpen = ref(false)
const canReadSales = computed(() => props.canView('/pages/sale/list'))
const canReadBusiness = computed(() => props.canView('/pages/sale/list') && props.canView('/pages/customer/statement'))
const number = (value, digits = 3, minDigits = 0) => value == null ? '—' : Number(value).toLocaleString('en-US', { minimumFractionDigits: minDigits, maximumFractionDigits: digits })
const format = (value, unit) => `${number(value, 3, unit === '元' ? 2 : 0)}${unit === '%' ? '' : ' '}${unit}`
const signed = (value, unit, digits = 3) => `${value > 0 ? '+' : ''}${number(value, digits, unit === '元' ? 2 : 0)}${unit === '%' ? '' : ' '}${unit}`
function operationMetricText(value, suffix) {
	if (props.loading && !props.operations) return '读取中…'
	if (props.briefError && !props.operations) return '—'
	if (!props.operations) return '—'
	return props.operations.complete ? `${number(value)}${suffix}` : '—'
}
const range = value => !value ? '—' : value.start === value.end ? value.start : `${value.start.slice(5)} 至 ${value.end.slice(5)}`
const comparison = computed(() => props.analysis?.comparison)
const weightDelta = computed(() => {
	const m = comparison.value?.metrics?.sale_weight_kg
	return m?.status === 'available' ? m.delta : null
})
const weightDeltaText = computed(() => {
	const m = comparison.value?.metrics?.sale_weight_kg
	if (m?.status !== 'available' || m.delta == null) return ''
	const prefix = props.period === 'month' ? '同日环比 ' : '较前日 '
	return `${prefix}${m.delta === 0 ? '持平' : signed(m.delta, 'kg', 1)}`
})
const metrics = computed(() => [['sale_weight_kg', '净气量', 'kg'], ['business_net', '货款', '元'], ['cash_net', '净收款', '元'], ['customer_count', '交易客户', '户']].map(([key, label, unit]) => ({ key, label, unit, data: comparison.value?.metrics?.[key] })))
const sourceMetrics = computed(() => metrics.value.filter(row => {
	const paths = { sale_weight_kg: ['/pages/sale/list'], customer_count: ['/pages/sale/list'], business_net: ['/pages/sale/list', '/pages/customer/statement'], cash_net: ['/pages/cashier/receipt-intake'] }
	return paths[row.key].every(path => props.canView(path))
}))
const visibleMetrics = computed(() => sourceMetrics.value)
const extent = computed(() => {
	const values = (props.analysis?.trend.points || []).filter(p => p.status === 'available').map(p => p.value)
	return { low: Math.min(0, ...values), high: Math.max(0, ...values), values }
})
const span = computed(() => extent.value.high - extent.value.low || 1)
const zero = computed(() => -extent.value.low / span.value * 100)
function barStyle(value) { return { height: `${Math.abs(value) / span.value * 100}%`, bottom: `${(Math.min(0, value) - extent.value.low) / span.value * 100}%` } }
const trendDescription = computed(() => (props.analysis?.trend.points || []).map(point => `${point.date}：${point.status === 'available' ? point.value + ' kg' : '—'}`).join('；'))
function toggleComparison() { comparisonOpen.value = !comparisonOpen.value }
function toggleSources() { sourcesOpen.value = !sourcesOpen.value }
function toggleDaily() { dailyOpen.value = !dailyOpen.value }
function activateOnKey(event, action, disabled = false) {
	if (disabled || !['Enter', ' '].includes(event?.key)) return
	event.preventDefault(); if (!event.repeat) action()
}
</script>

<style scoped>
.insights { color: var(--crm-text); min-width: 0; font-size: 13px; }
.insights__title, .insights__label { display: block; font-weight: 600; }
.insights__title { font-size: 14px; }
.insights__head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 6px; margin-bottom: 6px; }
.insights__delta { font-size: 12px; font-weight: 500; color: var(--crm-text-muted); font-variant-numeric: tabular-nums; }
.insights__delta--up { color: #1b7f46; }
.insights__delta--down { color: #b45309; }
.insights__muted { color: var(--crm-text-muted); font-size: 12px; line-height: 1.5; display: block; }
.insights__warning { color: var(--crm-warning); font-size: 12px; display: block; margin-top: 6px; }
.insights__metrics { display: grid; grid-template-columns: 1.4fr 1fr 1fr; gap: 10px; margin: 8px 0 12px; }
.insights__value { display: block; font-size: clamp(16px, 2vw, 22px); font-weight: 600; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.insights__comparison, .insights__trend, .insights__drivers { margin-top: 10px; }
.insights__actions-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 16px; margin-top: 2px; }
.insights__compare-head, .insights__compare-row { display: grid; grid-template-columns: 64px minmax(0, 1fr) minmax(64px, .7fr); gap: 8px; align-items: center; padding: 6px 0; border-bottom: 1px solid var(--crm-border-weak); font-variant-numeric: tabular-nums; }
.insights__compare-row > :nth-child(3) { text-align: right; }
.insights__compare-head { color: var(--crm-text-muted); font-size: 11px; }
.insights__plot { position: relative; height: 86px; margin: 14px 0 24px 12px; display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 8px; }
.insights__column { position: relative; min-width: 0; }
.insights__bar { position: absolute; width: 62%; left: 19%; background: var(--crm-primary); border-radius: 2px 2px 0 0; }
.insights__bar--negative { background: var(--crm-text-muted); border-radius: 0 0 2px 2px; }
.insights__zero { position: absolute; width: 100%; border-top: 1px solid var(--crm-border); }
.insights__zero > text { position: absolute; left: -12px; top: -8px; color: var(--crm-text-muted); font-size: 10px; }
.insights__date { position: absolute; top: calc(100% + 5px); left: 0; width: 100%; text-align: center; font-size: 11px; color: var(--crm-text-muted); white-space: nowrap; }
.insights__gap { position: absolute; bottom: 30%; width: 100%; text-align: center; font-size: 11px; color: var(--crm-text-muted); }
.insights__real-zero { position: absolute; left: 40%; font-size: 10px; color: var(--crm-text-muted); }
.insights__driver, .insights__daily > view { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 6px; padding: 6px 0; font-variant-numeric: tabular-nums; }
.insights__daily > view { border-bottom: 1px solid var(--crm-border-weak); }
.insights__button { display: inline-flex; align-items: center; min-height: 36px; padding: 4px 0; margin: 0; border: 0; background: transparent; color: var(--crm-primary); font-size: 12px; line-height: 1.5; cursor: pointer; }
.insights__button::after { border: 0; }
.insights__button:focus-visible { outline: 2px solid var(--crm-primary); outline-offset: 2px; }
.insights__button[disabled] { opacity: .6; cursor: default; }
.insights__source-buttons { display: flex; flex-wrap: wrap; gap: 0 16px; }
@media (max-width: 380px) { .insights__compare-row, .insights__compare-head { grid-template-columns: 54px minmax(0, 1fr) 74px; font-size: 11px; gap: 4px; } .insights__metrics { gap: 6px; } }
</style>
