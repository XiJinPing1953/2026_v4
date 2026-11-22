<template>
	<view class="page">
		<view v-if="isSafetyRedirect" class="safety-redirect">正在返回安全巡检工作台…</view>
		<view v-else-if="title" class="page__header">
			<view class="header__top">
				<view class="header__icon-box">
					<AppIcon :name="icon || 'document'" size="48rpx" color="#fff" />
				</view>
				<view class="header__content">
					<text class="header__label">{{ subtitle || '记录' }}</text>
					<text class="header__title">{{ title }}</text>
				</view>
				<view v-if="$slots.headerActions" class="header__actions">
					<slot name="headerActions" />
				</view>
			</view>
			
			<!-- SLDS Highlights Panel Slot -->
			<view v-if="$slots.highlights" class="header__highlights">
				<slot name="highlights" />
			</view>

			<!-- SLDS Tabs Slot -->
			<view v-if="$slots.tabs" class="header__tabs">
				<slot name="tabs" />
			</view>
		</view>

		<view v-if="!isSafetyRedirect" class="page__body" :class="{ 'page__body--padded': bodyPadding }">
			<AppEmpty
				v-if="isDenied"
				title="无权限访问"
				subtitle="当前账号没有该页面的查看权限，请联系超级管理员配置页面权限。"
			/>
			<slot v-else />
		</view>

		<AppBottleQueryFloat v-if="!isSafetyRedirect && showBottleQueryFloat && !isDenied" />
	</view>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import AppEmpty from '@/components/base/AppEmpty.vue'
import AppBottleQueryFloat from '@/components/base/AppBottleQueryFloat.vue'
import AppIcon from '@/components/base/AppIcon.vue'
import { getUser, onAuthChange } from '@/services/auth'
import { normalizePagePath } from '@/services/pageAcl'
import {
	SAFETY_INSPECTION_HOME_PATH,
	isSafetyInspectionPagePath,
	isSafetyInspectorRole
} from '@/services/pda/entry'
import { useAuthGuard } from '@/composables/useAuthGuard'

const props = defineProps({
	title: { type: String, default: '' },
	subtitle: { type: String, default: '' },
	icon: { type: String, default: '' },
	hideNav: { type: Boolean, default: false },
	hideBottleQuery: { type: Boolean, default: false },
	bodyPadding: { type: Boolean, default: true }
})

const authTick = ref(0)
const stopAuthWatch = onAuthChange(() => { authTick.value += 1 })
onBeforeUnmount(stopAuthWatch)

const { requirePageView, canViewPage } = useAuthGuard()
const showBottleQueryFloat = computed(() => {
	void authTick.value
	return !props.hideBottleQuery && (canViewPage('/pages/bottle/timeline') || canViewPage('/pages/pda/bottle-query'))
})
const currentPagePath = computed(() => {
	const pages = getCurrentPages()
	const current = pages[pages.length - 1]
	return normalizePagePath(current?.route || '')
})
const isSafetyRedirect = computed(() => {
	void authTick.value
	const user = getUser()
	return isSafetyInspectorRole(user) && !isSafetyInspectionPagePath(currentPagePath.value)
})
const isDenied = computed(() => {
	void authTick.value
	return Boolean(currentPagePath.value) && !requirePageView(currentPagePath.value)
})

onMounted(() => {
	if (!isSafetyRedirect.value) return
	uni.reLaunch({ url: SAFETY_INSPECTION_HOME_PATH })
})
</script>

<style scoped>
.page {
	min-height: 100vh;
	background: var(--crm-bg);
	padding-bottom: 48rpx;
	box-sizing: border-box;
	position: relative;
}
.safety-redirect {
	min-height: 100vh;
	display: flex;
	align-items: center;
	justify-content: center;
	padding: 40rpx;
	box-sizing: border-box;
	color: #0f766e;
	background: #f3f6fa;
	font-size: 26rpx;
}
.page__header {
	background: #fff;
	border-bottom: 1rpx solid var(--crm-border);
	padding: 24rpx 32rpx 0; /* No bottom padding, handled by slots or content */
	margin-bottom: 24rpx;
}
.header__top {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 24rpx;
	padding-bottom: 24rpx;
}
.header__icon-box {
	flex-shrink: 0;
	width: 80rpx;
	height: 80rpx;
	background: var(--crm-primary);
	border-radius: var(--crm-radius-sm);
	display: flex;
	align-items: center;
	justify-content: center;
}
.header__content {
	min-width: 180px;
	flex: 1;
	display: flex;
	flex-direction: column;
}
.header__label {
	font-size: 22rpx;
	color: var(--crm-text-muted);
	text-transform: uppercase;
	letter-spacing: 1rpx;
}
.header__title {
	font-size: 36rpx;
	font-weight: 700;
	color: var(--crm-text);
	line-height: 1.2;
}
.header__actions {
	flex-wrap: wrap;
	max-width: 100%;
	display: flex;
	gap: 16rpx;
}
.header__highlights {
	border-top: 1rpx solid var(--crm-border-weak);
	padding: 24rpx 0;
	display: flex;
	flex-wrap: wrap;
	gap: 48rpx;
}
.header__tabs {
	margin-top: 8rpx;
}
.page__body {
	display: flex;
	flex-direction: column;
}
.page__body--padded {
	padding: 0 24rpx;
	gap: 24rpx;
}

/* H5 mobile layout; keep desktop and native layouts intact. */
/* #ifdef H5 */
@media (max-width: 767px) {
 .page { min-width:0; padding-bottom:calc(88px + env(safe-area-inset-bottom)); }
 .page__header { padding:16px 12px 0; }
 .header__top { flex-wrap:wrap; gap:12px; padding-bottom:16px; }
 .header__icon-box { flex:0 0 40px; height:40px; }
 .header__content { min-width:0; flex:1 1 calc(100% - 52px); overflow-wrap:anywhere; }
 .header__title { font-size:22px; line-height:1.35; }
 .header__label { font-size:13px; line-height:1.5; letter-spacing:0; }
 .header__actions { flex:1 0 100%; min-width:0; flex-wrap:wrap; gap:8px; }
 .header__highlights { gap:12px; padding:16px 0; min-width:0; }
 .page__body { min-width:0; }
 .page__body--padded { padding:0 12px; gap:16px; }
}
/* #endif */
</style>
