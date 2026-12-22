<template>
	<view class="outflow-chart" aria-label="登记出罐分类">
		<view v-for="row in rows" :key="row.key" class="outflow-chart__row">
			<view class="outflow-chart__labels"><text>{{ row.label }}</text><text>{{ channelText(row) }}</text></view>
			<text v-if="row.key === 'boiler' && row.known_count" class="outflow-chart__note">{{ number(row.known_volume_m3, 4) }} m³ ÷ {{ row.rate }} m³/kg</text>
			<view class="outflow-chart__track" aria-hidden="true"><view v-if="shownWeight(row) > 0" class="outflow-chart__bar" :style="{ width: (shownWeight(row) / maximum * 100) + '%' }" /></view>
		</view>
	</view>
</template>
<script setup>
import { computed } from 'vue'
const props = defineProps({ outflow: { type: Object, default: null } })
const rows = computed(() => props.outflow?.channels || [
	{ key: 'bottle', label: '钢瓶充装' }, { key: 'local', label: '地方车' }, { key: 'vehicle', label: '车辆燃气加注' }, { key: 'other', label: '整车补气及其他' }
])
const shownWeight = row => row.weight_kg ?? row.known_weight_kg ?? 0
const maximum = computed(() => Math.max(1, ...rows.value.map(shownWeight)))
const number = (value, digits = 3) => Number(value).toLocaleString('en-US', { maximumFractionDigits: digits })
function channelText(row) {
	if (row.complete) return number(row.weight_kg) + ' kg · ' + row.count + ' ' + row.count_unit
	if (row.known_count > 0) return number(row.known_weight_kg) + ' kg · ' + row.known_count + ' 段（未抄满）'
	return row.key === 'boiler' ? '未抄表' : '—'
}
</script>
<style scoped>
.outflow-chart { margin-top: 12px; }
.outflow-chart__row { margin-bottom: 10px; }
.outflow-chart__labels { display: flex; justify-content: space-between; gap: 10px; flex-wrap: wrap; font-size: 12px; font-variant-numeric: tabular-nums; }
.outflow-chart__track { height: 5px; background: var(--crm-bg); margin-top: 5px; border-radius: 2px; }
.outflow-chart__bar { height: 5px; background: var(--crm-primary); border-radius: 2px; }
.outflow-chart__note { font-size: 12px; color: var(--crm-text-muted); line-height: 1.6; }
</style>
