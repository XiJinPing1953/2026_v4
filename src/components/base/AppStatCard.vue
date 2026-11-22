<template>
	<view
		class="stat"
		:class="{
			'stat--wide': String(value).length > 8 || label.length > 8,
			'stat--clickable': clickable
		}"
		:role="clickable ? 'button' : undefined"
		:tabindex="clickable ? 0 : undefined"
		@click="onActivate"
		@keydown="onKeydown"
	>
		<view class="stat__meta">
			<text class="stat__label">{{ label }}</text>
			<view class="stat__meta-right">
				<text v-if="hint" class="stat__hint">{{ hint }}</text>
				<text v-if="delta" class="stat__delta" :class="trendClass">{{ delta }}</text>
			</view>
		</view>
		<view class="stat__content">
			<view class="stat__value-wrap">
				<text class="stat__value">{{ value }}</text>
				<text v-if="trendLabel" class="stat__trend" :class="trendClass">{{ trendLabel }}</text>
			</view>
			<view v-if="icon" class="stat__icon">
				<AppIcon :name="icon" size="32rpx" stroke-width="1.6" />
			</view>
		</view>
	</view>
</template>

<script setup>
import { computed } from 'vue'
import AppIcon from '@/components/base/AppIcon.vue'

const props = defineProps({
	label: { type: String, required: true },
	value: { type: [String, Number], default: '-' },
	hint: { type: String, default: '' },
	icon: { type: String, default: '' },
	delta: { type: String, default: '' },
	trend: { type: String, default: '' }, // up | down | flat
	clickable: { type: Boolean, default: false }
})

const emit = defineEmits(['click'])

function onActivate(event) {
	if (!props.clickable) return
	emit('click', event)
}

function onKeydown(event) {
	if (!props.clickable || !['Enter', ' '].includes(event?.key)) return
	event.preventDefault()
	if (!event.repeat) emit('click', event)
}

const trendClass = computed(() => {
	if (props.trend === 'up') return 'stat__delta--up'
	if (props.trend === 'down') return 'stat__delta--down'
	if (props.trend === 'flat') return 'stat__delta--flat'
	return ''
})

const trendLabel = computed(() => {
	if (props.trend === 'up') return 'UP'
	if (props.trend === 'down') return 'DOWN'
	if (props.trend === 'flat') return 'FLAT'
	return ''
})
</script>

<style scoped>
.stat {
	background: #fff;
	border: 1px solid #eef1f5;
	border-radius: 16px;
	padding: 14px 16px;
	position: relative;
	overflow: hidden;
	box-shadow: 0 10px 20px rgba(15, 23, 42, 0.05);
	transition: all var(--crm-duration-fast) var(--crm-easing);
}
.stat--clickable {
	cursor: pointer;
}
.stat--clickable:focus-visible {
	outline: 2px solid var(--crm-primary);
	outline-offset: 2px;
}
.stat--clickable:active {
	background: #f8fafc;
}
@media (hover: hover) {
	.stat--clickable:hover {
		background: #f8fafc;
	}
}
.stat__meta {
	display: flex;
	align-items: baseline;
	justify-content: space-between;
	margin-bottom: 10px;
}

.stat__meta-right {
	display: flex;
	align-items: center;
	gap: 6px;
}
.stat__label {
	font-size: 12px;
	color: #64748b;
	font-weight: 500;
}
.stat__hint {
	font-size: 11px;
	color: #475569;
	background: #eef2ff;
	padding: 2px 8px;
	border-radius: 999px;
}

.stat__delta {
	font-size: 11px;
	padding: 2px 8px;
	border-radius: 999px;
	background: #f1f5f9;
	color: #64748b;
}

.stat__delta--up {
	background: rgba(22, 163, 74, 0.12);
	color: #166534;
}

.stat__delta--down {
	background: rgba(220, 38, 38, 0.12);
	color: #991b1b;
}

.stat__delta--flat {
	background: rgba(148, 163, 184, 0.2);
	color: #475569;
}
.stat__content {
	display: flex;
	align-items: flex-end;
	justify-content: space-between;
}

.stat__value-wrap {
	display: flex;
	flex-direction: column;
	align-items: flex-start;
	flex: 1;
	gap: 4px;
	min-width: 0;
}

.stat__value {
	font-size: 26px;
	font-weight: 800;
	color: #0f172a;
	line-height: 1;
	text-align: left;
	width: 100%;
}

.stat__trend {
	font-size: 10px;
	padding: 2px 6px;
	border-radius: 999px;
	background: #f1f5f9;
	color: #64748b;
	letter-spacing: 0.5px;
}
.stat__icon {
	width: 36px;
	height: 36px;
	border-radius: 12px;
	background: rgba(37, 99, 235, 0.12);
	color: var(--crm-primary);
	display: flex;
	align-items: center;
	justify-content: center;
}

/* H5 mobile layout; keep desktop and native layouts intact. */
/* #ifdef H5 */
@media (max-width: 767px) {
 .stat { min-width:0; padding:12px; }
 .stat--wide { grid-column:1 / -1; }
 .stat__meta, .stat__content { flex-wrap:wrap; gap:8px; }
 .stat__meta { align-items:flex-start; }
 .stat__label { font-size:13px; overflow-wrap:anywhere; }
 .stat__value { line-height:1.2; overflow-wrap:anywhere; }
 .stat__value-wrap { flex:1 1 0; }
 .stat__icon { width:28px; height:28px; flex-shrink:0; }
}
/* #endif */
</style>
