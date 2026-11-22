<template>
	<view class="boiler-card">
		<view class="bar">
			<view class="summary">
				<text class="title">锅炉用气</text>
				<text class="label">昨日用量{{ summary ? ' · ' + summary.yesterday.day : '' }}</text>
				<text v-if="loading && !summary" class="label" role="status">正在读取…</text>
				<text v-else-if="summary?.yesterday.amount != null" class="amount">
					{{ volume(summary.yesterday.amount) }} m³
				</text>
				<text v-else class="label">{{ problem || summary?.yesterday.status || '等待抄表' }}</text>
				<text v-if="summary?.today" class="badge" :class="todayRecorded ? 'badge--ok' : 'badge--pending'">
					{{ todayRecorded ? '今日晨读已登记' : '今日晨读待登记' }}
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
.summary {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 10px;
}
.bar {
	justify-content: space-between;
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
</style>
