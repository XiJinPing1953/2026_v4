<template>
	<view class="boiler-card">
		<view class="bar">
			<view class="summary">
				<text class="title">锅炉用气</text>
				<text class="label">昨日用量{{ summary ? ' · ' + summary.yesterday.day : '' }}</text>
				<text v-if="summary?.yesterday.amount != null" class="amount">
					{{ volume(summary.yesterday.amount) }} m³
				</text>
				<text v-else class="label">{{ problem || summary?.yesterday.status || '读取中…' }}</text>
			</view>
			<view class="buttons">
				<AppButton v-if="problem" size="sm" kind="outline" @click="refresh">重试</AppButton>
				<AppButton v-if="canCreate && !open" size="sm" @click="open = true">
					{{ pendingOperation() ? '查看提交结果' : '登记表数' }}
				</AppButton>
				<AppButton size="sm" kind="outline" @click="$emit('ledger')">查看台账</AppButton>
			</view>
		</view>
		<BoilerReadingForm v-if="open" :date="summary?.today" @cancel="open = false" @saved="saved" />
	</view>
</template>
<script setup>
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import AppButton from '@/components/base/AppButton.vue'
import BoilerReadingForm from './BoilerReadingForm.vue'
import { boilerCall, boilerPath, pendingOperation, volume } from '@/services/api/boiler'
import { canPageAction } from '@/services/pageAcl'
const props = defineProps({ activation: Number })
defineEmits(['ledger'])
const summary = ref(null),
	problem = ref(''),
	open = ref(false)
const canCreate = computed(() => canPageAction(boilerPath, 'create'))
let request = 0,
	rollover
async function refresh() {
	const id = ++request
	try {
		const result = await boilerCall('boilerSummary')
		if (id !== request) return
		summary.value = result
		problem.value = ''
	} catch (e) {
		if (id === request) {
			summary.value = null
			problem.value = e.message
		}
	}
}
function scheduleDayChange() {
	clearTimeout(rollover)
	const day = 86400000
	rollover = setTimeout(() => {
		refresh()
		scheduleDayChange()
	}, day - ((Date.now() + 8 * 3600000) % day) + 100)
}
watch(
	() => props.activation,
	() => {
		refresh()
		scheduleDayChange()
	},
	{ immediate: true }
)
onBeforeUnmount(() => {
	request++
	clearTimeout(rollover)
})
function saved() {
	open.value = false
	uni.showToast({ title: '抄表已保存', icon: 'success' })
	refresh()
}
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
</style>
