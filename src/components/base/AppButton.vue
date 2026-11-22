<template>
	<button
		class="btn"
		:class="[kindClass, sizeClass]"
		role="button"
		:tabindex="disabled || loading ? -1 : 0"
		:aria-disabled="disabled || loading"
		:disabled="disabled || loading"
		@click="onClick"
		@keydown="onKeydown"
	>
		<view class="btn__inner">
			<AppIcon v-if="icon" :name="icon" size="28rpx" class="btn__icon" />
			<text v-if="!loading"><slot /></text>
			<text v-else>处理中…</text>
		</view>
	</button>
</template>

<script setup>
import { computed } from 'vue'
import AppIcon from './AppIcon.vue'

const props = defineProps({
	kind: { type: String, default: 'primary' }, // primary (brand), neutral, outline, ghost
	size: { type: String, default: 'md' }, // sm, md
	disabled: { type: Boolean, default: false },
	loading: { type: Boolean, default: false },
	icon: { type: String, default: '' }
})

const emit = defineEmits(['click'])

const kindClass = computed(() => `btn--${props.kind}`)
const sizeClass = computed(() => `btn--${props.size}`)

function onClick(event) {
	if (props.disabled || props.loading) return
	emit('click', event)
}

function onKeydown(event) {
	if (props.disabled || props.loading || !['Enter', ' '].includes(event?.key)) return
	event.preventDefault()
	if (!event.repeat) emit('click', event)
}

</script>

<style scoped>
.btn {
	margin: 0;
	flex-shrink: 0;
	border-radius: var(--crm-radius-sm);
	display: flex;
	align-items: center;
	justify-content: center;
	font-weight: 500;
	transition: all 0.2s;
	line-height: 1;
	border: 1rpx solid transparent;
	cursor: pointer;
}
.btn:focus-visible {
	outline: 2px solid var(--crm-primary);
	outline-offset: 2px;
}
.btn::after {
	border: none;
}
.btn__inner {
	display: flex;
	align-items: center;
	gap: 8rpx;
}
.btn--md {
	height: 80rpx;
	padding: 0 32rpx;
	font-size: 28rpx;
}
.btn--sm {
	height: 64rpx;
	padding: 0 24rpx;
	font-size: 24rpx;
}

/* SLDS Button Kinds */
.btn--primary {
	background: var(--crm-primary);
	color: #fff;
	border-color: var(--crm-primary);
}
.btn--primary:active {
	background: #005fb2;
}

.btn--neutral {
	background: #fff;
	color: var(--crm-primary);
	border-color: var(--crm-border);
}
.btn--neutral:active {
	background: #f3f3f3;
}

.btn--outline {
	background: transparent;
	color: var(--crm-primary);
	border-color: var(--crm-primary);
}

.btn--ghost {
	background: transparent;
	color: var(--crm-primary);
	border-color: transparent;
}
.btn--ghost:active {
	background: #f3f3f3;
}

.btn[disabled] {
	opacity: 0.5;
	cursor: not-allowed;
}

/* H5 mobile layout; keep desktop and native layouts intact. */
/* #ifdef H5 */
@media (max-width: 767px) {
 .btn { min-height:44px; height:auto; max-width:100%; box-sizing:border-box; padding:10px 12px; font-size:14px; line-height:1.4; }
 .btn__inner { min-width:0; justify-content:center; overflow-wrap:anywhere; }
}
/* #endif */
</style>
