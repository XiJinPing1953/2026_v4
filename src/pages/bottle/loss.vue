<template>
	<view class="loss-page-wrap">
		<view class="loss-mode-bar">
			<button
				class="loss-mode-tab"
				:class="{ 'loss-mode-tab--active': mode === 'cycle' }"
				@click="mode = 'cycle'"
			>物理闭环损耗</button>
			<button
				class="loss-mode-tab"
				:class="{ 'loss-mode-tab--active': mode === 'legacy' }"
				@click="mode = 'legacy'"
			>历史理论损耗</button>
		</view>
		<BottleCycleClosureView v-if="mode === 'cycle'" />
		<BottleLossView v-else />
	</view>
</template>

<script setup>
import { ref } from 'vue'
import BottleCycleClosureView from '@/components/domain/bottle/BottleCycleClosureView.vue'
import BottleLossView from '@/components/domain/bottle/BottleLossView.vue'

const mode = ref('cycle')
</script>

<style scoped>
.loss-mode-bar {
	display: flex;
	gap: 8px;
	padding: 10px 16px 0;
	background: var(--crm-bg);
}
.loss-mode-tab {
	border: 1px solid var(--crm-border);
	background: #fff;
	color: var(--crm-text-muted);
	border-radius: 8px;
	padding: 6px 14px;
	font-size: 13px;
}
.loss-mode-tab--active {
	background: var(--crm-primary);
	border-color: var(--crm-primary);
	color: #fff;
	font-weight: 600;
}
</style>
