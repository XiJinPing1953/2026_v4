<template>
	<view class="boiler-card">
		<view class="bar">
			<view class="summary">
				<view class="summary__head">
					<text class="title">锅炉用气</text>
					<text v-if="summary?.today" class="badge" :class="todayRecorded ? 'badge--ok' : 'badge--pending'">
						{{ todayRecorded ? '今日晨读已登记' : '今日晨读待登记' }}
					</text>
				</view>
				<view class="summary__hero">
					<text v-if="loading && !summary" class="label" role="status">正在读取…</text>
					<template v-else-if="summary">
						<template v-if="summary.yesterday.amount != null">
							<text class="metric-label">昨日用量 · {{ summary.yesterday.day }}</text>
							<text class="amount">{{ volume(summary.yesterday.amount) }} m³</text>
						</template>
						<template v-else-if="interval">
							<text class="metric-label">跨日区间合计 · {{ interval.start }} 至 {{ interval.end }}</text>
							<text v-if="interval.amount != null" class="amount">{{ volume(interval.amount) }} m³</text>
							<text v-else class="status-text">{{ interval.status || '待核' }}</text>
						</template>
						<template v-else>
							<text class="metric-label">昨日用量 · {{ summary.yesterday.day }}</text>
							<text class="status-text">{{ summary.yesterday.status || '等待抄表' }}</text>
						</template>
					</template>
					<text v-else class="label">{{ problem || '等待抄表' }}</text>
				</view>
				<text v-if="noteText" class="summary__note">
					{{ noteText }}
				</text>
				<view
					v-if="canToggleReadings"
					role="button"
					tabindex="0"
					class="reading-toggle"
					:aria-expanded="readingsExpanded"
					@click="toggleReadings"
					@keydown="onToggleKey"
				>
					{{ readingsExpanded ? '收起实抄表数' : '查看实抄表数' }}
				</view>
				<view v-if="showReadingRows" class="reading-list">
					<view v-for="row in readingRows" :key="row.key" class="reading-row">
						<view class="reading-row__meta">
							<text class="reading-row__label">{{ row.label }}</text>
							<text class="reading-row__day">{{ row.day }}</text>
						</view>
						<text class="reading-row__value">{{ row.valueText }}</text>
					</view>
				</view>
				<text v-if="problem && summary" class="warn" role="alert">刷新失败（保留上次结果）：{{ problem }}</text>
			</view>
			<view class="buttons">
				<AppButton v-if="problem" size="sm" kind="outline" :disabled="loading" @click="refresh({ force: true })">重试</AppButton>
				<AppButton v-if="canCreate && !open" size="sm" @click="openReading">
					{{ pendingOperation() ? '查看提交结果' : '登记表数' }}
				</AppButton>
				<AppButton size="sm" kind="outline" @click="$emit('ledger')">查看台账</AppButton>
			</view>
		</view>
		<BoilerReadingForm v-if="open && canCreate" :date="summary?.today" @cancel="open = false" @saved="saved" />
	</view>
</template>
<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import AppButton from '@/components/base/AppButton.vue'
import BoilerReadingForm from './BoilerReadingForm.vue'
import { boilerCall, boilerPath, pendingOperation, volume } from '@/services/api/boiler'
import { onAuthChange } from '@/services/auth'
import { friendlyDashboardError } from '@/services/mappers/dashboardError'
import { canPageAction } from '@/services/pageAcl'
const props = defineProps({ activation: Number })
defineEmits(['ledger'])
const summary = ref(null),
	problem = ref(''),
	loading = ref(false),
	open = ref(false),
	readingsExpanded = ref(false),
	authVersion = ref(0)
const canCreate = computed(() => {
	void authVersion.value
	return canPageAction(boilerPath, 'create')
})
const todayRecorded = computed(() => Boolean(summary.value?.today && summary.value?.latest?.day === summary.value.today))
const interval = computed(() => (summary.value?.yesterday?.amount == null ? summary.value?.interval || null : null))
const isFirstReading = computed(() =>
	Boolean(
		summary.value &&
		summary.value.yesterday?.amount == null &&
		summary.value.yesterday?.start == null &&
		summary.value.yesterday?.status === '尚无起始晨读' &&
		todayRecorded.value &&
		summary.value.latest
	)
)
const isExchangePending = computed(() =>
	Boolean(
		summary.value?.yesterday?.start != null &&
		summary.value.yesterday.end != null &&
		summary.value.yesterday.amount == null &&
		summary.value.yesterday.exchanges > 0
	)
)
const formatReading = (units) => `${volume(units)} m³`
const noteText = computed(() => {
	const s = summary.value
	if (!s) return ''
	if (s.yesterday?.amount != null) {
		return s.yesterday.exchanges > 0 ? `期间换表 ${s.yesterday.exchanges} 次。` : ''
	}
	if (interval.value) {
		const span = interval.value
		const exchange = span.exchanges ? `期间换表 ${span.exchanges} 次。` : ''
		const pending = span.amount == null ? '请到台账补全旧表止数。' : ''
		return `缺少 ${s.yesterday.day} 晨读，单日用量无法拆分。${exchange}${pending}`
	}
	if (isExchangePending.value) {
		return `期间换表 ${s.yesterday.exchanges} 次，请到台账补全旧表止数。`
	}
	if (isFirstReading.value) {
		return '已录首笔晨读，下次晨读后生成用量。'
	}
	if (s.latest && todayRecorded.value) {
		return '单日无法拆分，可到台账查看跨日实抄区间。'
	}
	return ''
})
const readingRows = computed(() => {
	const s = summary.value
	if (!s) return []
	if (interval.value) {
		const span = interval.value
		return [
			span.startValue != null && {
				key: 'start',
				label: '起始表数',
				day: span.fromDay,
				valueText: formatReading(span.startValue)
			},
			span.endValue != null && {
				key: 'end',
				label: '最新表数',
				day: span.toDay,
				valueText: formatReading(span.endValue)
			}
		].filter(Boolean)
	}
	if (isExchangePending.value || (s.yesterday?.amount != null && s.yesterday.start != null && s.yesterday.end != null)) {
		return [
			{
				key: 'start',
				label: '起始表数',
				day: s.yesterday.day,
				valueText: formatReading(s.yesterday.start)
			},
			{
				key: 'end',
				label: '最新表数',
				day: s.today,
				valueText: formatReading(s.yesterday.end)
			}
		]
	}
	if (s.yesterday?.amount != null) return []
	if (isFirstReading.value && s.latest?.value != null) {
		return [
			{
				key: 'first',
				label: '首笔晨读',
				day: s.latest.day,
				valueText: formatReading(s.latest.value)
			}
		]
	}
	if (s.latest?.value != null) {
		return [
			{
				key: 'latest',
				label: '最近晨读',
				day: s.latest.day,
				valueText: formatReading(s.latest.value)
			}
		]
	}
	return []
})
const canToggleReadings = computed(() => Boolean(summary.value?.yesterday?.amount != null && readingRows.value.length > 0))
const showReadingRows = computed(() => readingRows.value.length > 0 && (!canToggleReadings.value || readingsExpanded.value))
function toggleReadings() {
	readingsExpanded.value = !readingsExpanded.value
}
function onToggleKey(event) {
	const key = event?.key
	if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
		event.preventDefault?.()
		toggleReadings()
	}
}
let request = 0,
	rollover,
	lastStartedAt = 0,
	mounted = false,
	lastActivation = 0,
	stopAuthWatch = null
async function refresh({ force = false } = {}) {
	const now = Date.now()
	if (!force && (loading.value || (lastStartedAt > 0 && now - lastStartedAt < 800))) return
	lastStartedAt = now
	const id = ++request
	loading.value = true
	try {
		const result = await boilerCall('boilerSummary')
		if (id !== request) return
		summary.value = result
		problem.value = ''
	} catch (e) {
		if (id === request) {
			problem.value = friendlyDashboardError(e, '锅炉台账读取失败，请重试')
		}
	} finally {
		if (id === request) loading.value = false
	}
}
function scheduleDayChange() {
	clearTimeout(rollover)
	const day = 86400000
	rollover = setTimeout(() => {
		refresh({ force: true })
		scheduleDayChange()
	}, day - ((Date.now() + 8 * 3600000) % day) + 100)
}
onMounted(() => {
	mounted = true
	lastActivation = props.activation || 0
	stopAuthWatch = onAuthChange(() => {
		authVersion.value += 1
	})
	refresh({ force: true })
	scheduleDayChange()
})
watch(
	() => props.activation,
	(val) => {
		if (!mounted || val === lastActivation) return
		lastActivation = val
		refresh()
		scheduleDayChange()
	}
)
onBeforeUnmount(() => {
	request++
	clearTimeout(rollover)
	if (stopAuthWatch) {
		stopAuthWatch()
		stopAuthWatch = null
	}
})
function saved() {
	open.value = false
	uni.showToast({ title: '抄表已保存', icon: 'success' })
	refresh({ force: true })
}
function openReading() {
	if (!canCreate.value) return false
	open.value = true
	return true
}
defineExpose({ refresh, openReading })
</script>
<style scoped>
.boiler-card {
	background: #fff;
	border: 1px solid var(--crm-border);
	border-radius: var(--crm-radius-md);
	padding: 14px 18px;
	min-width: 0;
}
.bar,
.buttons {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px 10px;
}
.bar {
	align-items: flex-start;
	justify-content: space-between;
}
.summary {
	display: flex;
	flex-direction: column;
	gap: 6px;
	flex: 1 1 320px;
	min-width: 0;
}
.summary__head {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 6px 10px;
}
.summary__hero {
	display: flex;
	flex-wrap: wrap;
	align-items: baseline;
	gap: 4px 10px;
}
.title {
	font-size: 16px;
	font-weight: 600;
}
.label {
	color: #516173;
	font-size: 14px;
}
.metric-label {
	color: #516173;
	font-size: 13px;
}
.amount {
	font-size: 24px;
	line-height: 1.15;
	font-weight: 700;
	color: #164d55;
	font-variant-numeric: tabular-nums;
	white-space: nowrap;
}
.status-text {
	font-size: 14px;
	font-weight: 600;
	color: #884508;
}
.summary__note {
	font-size: 12px;
	line-height: 1.5;
	color: #516173;
}
.reading-toggle {
	align-self: flex-start;
	font-size: 12px;
	font-weight: 500;
	color: #1d4ed8;
	cursor: pointer;
	padding: 2px 0;
	border-radius: 4px;
}
.reading-toggle:focus-visible {
	outline: 2px solid #1d4ed8;
	outline-offset: 2px;
}
.reading-list {
	display: flex;
	flex-direction: column;
	gap: 4px;
	padding: 8px 10px;
	border-radius: 8px;
	background: #f8fafc;
	border: 1px solid #e2e8f0;
	max-width: 100%;
	box-sizing: border-box;
}
.reading-row {
	display: flex;
	flex-wrap: wrap;
	align-items: baseline;
	justify-content: space-between;
	gap: 2px 12px;
}
.reading-row__meta {
	display: inline-flex;
	align-items: baseline;
	gap: 6px;
	font-size: 12px;
	color: #516173;
	white-space: nowrap;
}
.reading-row__day {
	font-variant-numeric: tabular-nums;
}
.reading-row__value {
	font-size: 13px;
	font-weight: 600;
	color: #0f172a;
	font-variant-numeric: tabular-nums;
	white-space: nowrap;
}
.badge {
	font-size: 12px;
	padding: 2px 8px;
	border-radius: 999px;
}
.badge--ok {
	background: #dcfce7;
	color: #166534;
}
.badge--pending {
	background: #fef3c7;
	color: #92400e;
}
.warn {
	font-size: 12px;
	color: #884508;
}
@media (max-width: 768px) {
	.boiler-card {
		padding: 12px 14px;
	}
	.bar {
		flex-direction: column;
		align-items: stretch;
		gap: 10px;
	}
	.summary {
		width: 100%;
		flex: none;
	}
	.buttons {
		width: 100%;
		justify-content: flex-start;
	}
}
</style>
