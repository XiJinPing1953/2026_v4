<template>
	<view class="boiler-card">
		<view class="bar">
			<view class="summary">
				<view class="summary__main">
					<text class="title">锅炉用气</text>
					<text v-if="loading && !summary" class="label" role="status">正在读取…</text>
					<template v-else-if="summary">
						<template v-if="summary.yesterday.amount != null">
							<text class="label">昨日用量 · {{ summary.yesterday.day }}</text>
							<text class="amount">{{ volume(summary.yesterday.amount) }} m³</text>
						</template>
						<template v-else-if="interval">
							<text class="label">跨日区间合计 · {{ interval.start }} 至 {{ interval.end }}</text>
							<text v-if="interval.amount != null" class="amount">{{ volume(interval.amount) }} m³</text>
							<text v-else class="status-text">{{ interval.status || '待核' }}</text>
						</template>
						<template v-else>
							<text class="label">昨日用量 · {{ summary.yesterday.day }}</text>
							<text class="status-text">{{ summary.yesterday.status || '等待抄表' }}</text>
						</template>
					</template>
					<text v-else class="label">{{ problem || '等待抄表' }}</text>
					<text v-if="summary?.today" class="badge" :class="todayRecorded ? 'badge--ok' : 'badge--pending'">
						{{ todayRecorded ? '今日晨读已登记' : '今日晨读待登记' }}
					</text>
				</view>
				<text v-if="detailText" class="summary__detail">
					{{ detailText }}
				</text>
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
const detailText = computed(() => {
	const s = summary.value
	if (!s || s.yesterday?.amount != null) return ''
	if (interval.value) {
		const span = interval.value
		const exchange = span.exchanges ? `期间换表 ${span.exchanges} 次。` : ''
		return `缺少 ${s.yesterday.day} 晨读，单日用量无法拆分。${exchange}实抄 ${span.fromDay} ${volume(span.startValue)} m³ → ${span.toDay} ${volume(span.endValue)} m³。`
	}
	if (isExchangePending.value) {
		return `实抄 ${s.yesterday.day} ${volume(s.yesterday.start)} m³ → ${s.today} ${volume(s.yesterday.end)} m³。请到台账补全旧表止数。`
	}
	if (isFirstReading.value) {
		return `已录首笔晨读 ${s.latest.day} · ${volume(s.latest.value)} m³（下次晨读后生成用量）`
	}
	if (s.latest) {
		const extra = todayRecorded.value ? ' · 单日无法拆分，可到台账查看跨日实抄区间' : ''
		return `最近晨读 ${s.latest.day} · ${volume(s.latest.value)} m³${extra}`
	}
	return ''
})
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
.buttons,
.summary__main {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px 10px;
}
.bar {
	justify-content: space-between;
}
.summary {
	display: flex;
	flex-direction: column;
	gap: 6px;
	flex: 1 1 320px;
	min-width: 0;
}
.title {
	font-size: 16px;
	font-weight: 600;
}
.label {
	color: #516173;
	font-size: 14px;
}
.amount {
	font-size: 20px;
	font-weight: 650;
	color: #164d55;
	font-variant-numeric: tabular-nums;
}
.status-text {
	font-size: 14px;
	font-weight: 600;
	color: #884508;
}
.summary__detail {
	font-size: 12px;
	line-height: 1.5;
	color: #516173;
	overflow-wrap: anywhere;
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
