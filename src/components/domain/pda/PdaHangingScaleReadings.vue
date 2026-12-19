<template>
	<view class="scale-tool">
		<AppButton kind="outline" @click="toggle">{{ opened ? '收起吊秤读数' : '吊秤读数' }}</AppButton>
		<view v-if="opened" class="scale-tool__body">
			<text v-if="selected" class="scale-tool__device">{{ deviceLabel(selected) }}</text>
			<text role="status">{{ message || snapshot?.error_message || (snapshot?.is_online ? '正在接收读数' : '请选择附近的吊秤') }}</text>
			<view class="scale-tool__readings">
				<view class="scale-tool__row">
					<text>秤内零点</text><text class="scale-tool__pending">缺少秤体读取协议</text>
				</view>
				<view class="scale-tool__row">
					<text>实时 AD 内码</text><text class="scale-tool__pending">缺少秤体读取协议</text>
				</view>
				<view class="scale-tool__row">
					<text>原始公斤数</text><text class="scale-tool__weight">{{ rawKg == null ? '—' : rawKg + ' kg' }}</text>
				</view>
			</view>
			<AppButton v-for="device in devices" :key="device.deviceId" kind="outline" :disabled="busy" @click="connect(device)">{{ deviceLabel(device) }}</AppButton>
			<AppButton :disabled="busy" @click="search">{{ selected ? '重新选择吊秤' : '搜索吊秤' }}</AppButton>
		</view>
	</view>
</template>

<script setup>
import { onBeforeUnmount } from 'vue'
import AppButton from '@/components/base/AppButton.vue'
import { useHangingScaleReadings } from '@/composables/pda/useHangingScaleReadings'

const { opened, busy, devices, selected, message, snapshot, rawKg, close, search, connect } = useHangingScaleReadings()
function deviceLabel(device) {
	return (device.name || device.localName || '吊秤') + ' (' + device.deviceId + ')'
}
function toggle() {
	if (opened.value) return close()
	opened.value = true
}
onBeforeUnmount(close)
defineExpose({ close })
</script>

<style scoped>
.scale-tool { margin-top: 16px; }
.scale-tool__body { display: flex; flex-direction: column; gap: 12px; padding: 16px 0; font-size: 16px; line-height: 1.5; }
.scale-tool__device, .scale-tool__weight { font-weight: 700; }
.scale-tool__readings { padding: 0 12px; border: 1px solid var(--crm-border); border-radius: var(--crm-radius-sm); }
.scale-tool__row { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 12px; padding: 10px 0; }
.scale-tool__row + .scale-tool__row { border-top: 1px solid var(--crm-border); }
.scale-tool__weight { font-size: 22px; font-variant-numeric: tabular-nums; }
.scale-tool__pending { color: var(--crm-text-muted); }
.scale-tool :deep(.btn) { min-height: 48px; height: auto; padding: 10px 14px; font-size: 16px; line-height: 1.4; }
</style>
