<template>
	<view class="scan-card">
		<view class="scan-card__head">
			<view class="scan-badge" :style="{ backgroundColor: point.zone_color || '#c2410c' }">
				<text class="scan-badge__no">{{ pad2(point.point_no) }}</text>
				<text class="scan-badge__zone">{{ point.zone_code }}</text>
			</view>
			<view class="scan-card__title-wrap">
				<text class="scan-card__area">{{ point.area_label }} · 贴牌位：{{ point.location_hint || '现场点位' }}</text>
				<text class="scan-card__title">{{ item.item_label }}</text>
			</view>
			<text class="scan-card__close" @click="$emit('close')">收起</text>
		</view>

		<view class="entry-banner" :class="{ 'entry-banner--fallback': item.entry_method === 'manual_fallback' }">
			<text v-if="item.entry_method === 'pda_scan'">已通过 PDA 扫码打卡 · {{ formatClock(item.scanned_at) }}</text>
			<text v-else-if="item.entry_method === 'camera_scan'">已通过摄像头扫码打卡 · {{ formatClock(item.scanned_at) }}</text>
			<text v-else-if="item.entry_method === 'manual_fallback'">标牌异常手动补录（日表将标黄提示安全员复核）</text>
			<text v-else>已定位到本点位</text>
		</view>

		<view v-if="item.entry_method === 'manual_fallback'" class="field">
			<text class="field__label">标牌异常原因 <text class="required">*</text></text>
			<input
				:value="item.manual_fallback_reason"
				class="input"
				maxlength="200"
				placeholder="例如：标牌被油污遮挡/破损无法识别，已拍照留证"
				@input="$emit('update-fallback-reason', $event.detail.value)"
			/>
		</view>

		<view class="guide-box">
			<view class="guide-box__head">
				<text class="guide-box__title">检查示意图</text>
				<text class="guide-box__hint">{{ guideUrls.length ? '点击图片可全屏放大对比' : hasRawGuides ? '正在加载标准示范图…' : '暂未上传示范图，请按下方要点与拍照指引检查' }}</text>
			</view>
			<view v-if="guideUrls.length" :class="['guide-gallery', guideUrls.length === 1 ? 'guide-gallery--single' : 'guide-gallery--multi']">
				<image
					v-for="(url, idx) in guideUrls"
					:key="`${point.item_code}-guide-${idx}`"
					:class="['guide-gallery__img', guideUrls.length === 1 ? 'guide-gallery__img--single' : '']"
					:src="url"
					:mode="guideUrls.length === 1 ? 'aspectFit' : 'aspectFill'"
					@click="previewGuides(idx)"
				/>
			</view>
			<view v-if="checklistTips.length" class="tips-box">
				<text class="tips-box__title">检查事项</text>
				<text v-for="(tip, idx) in checklistTips" :key="idx" class="tips-box__line">{{ idx + 1 }}. {{ tip }}</text>
			</view>
			<view v-if="point.photo_guide" class="photo-guide-bar">
				<text class="photo-guide-bar__label">拍照要求：</text>
				<text class="photo-guide-bar__text">{{ point.photo_guide }}</text>
			</view>
		</view>

		<view class="result-options">
			<view :class="['result-option', { 'result-option--active': item.result_code === 'normal' }]" @click="$emit('select-result', 'normal')">正常</view>
			<view :class="['result-option', 'result-option--danger', { 'result-option--active': item.result_code === 'abnormal' }]" @click="$emit('select-result', 'abnormal')">异常</view>
			<view v-if="item.allow_not_running" :class="['result-option', { 'result-option--active': item.result_code === 'not_running' }]" @click="$emit('select-result', 'not_running')">未运行</view>
		</view>

		<label v-if="item.result_code === 'not_running'" class="field">
			<text class="field__label">未运行原因 <text class="required">*</text></text>
			<textarea
				:value="item.not_running_reason"
				class="textarea"
				maxlength="500"
				placeholder="说明未运行情况；仍需检查其他设备状态并拍照"
				@input="$emit('update-not-running-reason', $event.detail.value)"
			/>
		</label>

		<view class="field">
			<text class="field__label">现场拍照上传 <text class="required">*</text></text>
			<StationSafetyPhotoField
				:model-value="item.photos"
				:max="3"
				:camera-only="cameraOnly"
				:point-label="`${pad2(point.point_no)}号(${point.zone_code})`"
				:inspector-name="inspectorName"
				@update:model-value="$emit('update-photos', $event)"
				@retry="$emit('retry-photo', $event)"
			/>
		</view>

		<slot name="hazard" />

		<text v-if="statusMessage" class="item-error">{{ statusMessage }}</text>

		<view class="scan-card__actions">
			<button class="next-btn" type="button" @click="$emit('done-next')">完成本点，继续扫码下一站</button>
		</view>
	</view>
</template>

<script setup>
import { computed } from 'vue'
import StationSafetyPhotoField from './StationSafetyPhotoField.vue'

const props = defineProps({
	point: { type: Object, required: true },
	item: { type: Object, required: true },
	guideUrlMap: { type: Object, default: () => ({}) },
	cameraOnly: { type: Boolean, default: true },
	inspectorName: { type: String, default: '' },
	statusMessage: { type: String, default: '' }
})

defineEmits(['close', 'select-result', 'update-photos', 'retry-photo', 'update-fallback-reason', 'update-not-running-reason', 'done-next'])

const hasRawGuides = computed(() => Array.isArray(props.point?.guide_photo_file_ids) && props.point.guide_photo_file_ids.length > 0)

const guideUrls = computed(() =>
	(props.point?.guide_photo_file_ids || [])
		.map((id) => props.guideUrlMap?.[id] || '')
		.filter((url) => url && !String(url).startsWith('cloud://'))
)

const checklistTips = computed(() => Array.isArray(props.point?.checklist_tips) ? props.point.checklist_tips : [])

function pad2(v) { return String(Math.max(Number(v) || 0, 0)).padStart(2, '0') }

function formatClock(ts) {
	const num = Number(ts || 0)
	if (!num) return ''
	const d = new Date(num + 8 * 3600000)
	return d.toISOString().slice(11, 19)
}

function previewGuides(index) {
	if (!guideUrls.value.length) return
	uni.previewImage({ urls: guideUrls.value, current: guideUrls.value[index] || guideUrls.value[0] })
}
</script>

<style scoped>
.scan-card { padding: 24rpx; border: 2rpx solid #fb923c; border-radius: 24rpx; background: #fff; box-shadow: 0 12rpx 30rpx rgba(194,65,12,.1); }
.scan-card__head { display: flex; align-items: flex-start; gap: 14rpx; }
.scan-badge { flex: none; min-width: 86rpx; padding: 10rpx 12rpx; border-radius: 14rpx; color: #fff; text-align: center; display: flex; flex-direction: column; }
.scan-badge__no { font-size: 30rpx; font-weight: 900; line-height: 1.1; }
.scan-badge__zone { font-size: 19rpx; opacity: .94; margin-top: 2rpx; }
.scan-card__title-wrap { flex: 1; min-width: 0; }
.scan-card__area { display: block; color: #64748b; font-size: 20rpx; }
.scan-card__title { display: block; margin-top: 4rpx; color: #102a43; font-size: 27rpx; font-weight: 900; line-height: 1.45; }
.scan-card__close { flex: none; color: #64748b; font-size: 23rpx; padding: 6rpx 10rpx; }
.entry-banner { margin-top: 14rpx; padding: 10rpx 14rpx; border-radius: 12rpx; background: #ecfdf5; color: #047857; font-size: 21rpx; font-weight: 700; }
.entry-banner--fallback { background: #fef3c7; color: #92400e; }
.guide-box { margin-top: 16rpx; padding: 16rpx; border-radius: 16rpx; background: #f8fafc; border: 1rpx solid #e2e8f0; }
.guide-box__head { display: flex; justify-content: space-between; align-items: center; gap: 12rpx; }
.guide-box__title { color: #102a43; font-size: 23rpx; font-weight: 800; }
.guide-box__hint { color: #64748b; font-size: 20rpx; }
.guide-gallery { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12rpx; margin-top: 12rpx; }
.guide-gallery--single { grid-template-columns: 1fr; }
.guide-gallery__img { width: 100%; height: 280rpx; border-radius: 12rpx; background: #e2e8f0; }
.guide-gallery__img--single { height: 480rpx; background: #0f172a; }
.tips-box { margin-top: 12rpx; }
.tips-box__title { display: block; color: #334e68; font-size: 22rpx; font-weight: 800; margin-bottom: 6rpx; }
.tips-box__line { display: block; color: #334155; font-size: 22rpx; line-height: 1.55; }
.photo-guide-bar { margin-top: 12rpx; padding: 10rpx 12rpx; border-radius: 10rpx; background: #fff7ed; color: #9a3412; font-size: 21rpx; line-height: 1.45; }
.photo-guide-bar__label { font-weight: 800; }
.result-options { display: grid; grid-template-columns: repeat(2, 1fr); gap: 14rpx; margin-top: 18rpx; }
.result-option { padding: 18rpx; text-align: center; color: #475569; border: 2rpx solid #cbd5e1; border-radius: 16rpx; background: #fff; font-size: 26rpx; font-weight: 700; }
.result-option--active { color: #047857; border-color: #10b981; background: #ecfdf5; }
.result-option--danger.result-option--active { color: #b91c1c; border-color: #ef4444; background: #fef2f2; }
.field { display: block; margin-top: 18rpx; }
.field__label { display: block; margin-bottom: 8rpx; color: #334e68; font-size: 23rpx; font-weight: 700; }
.required { color: #dc2626; }
.input, .textarea { width: 100%; box-sizing: border-box; color: #102a43; border: 1rpx solid #bcccdc; border-radius: 14rpx; background: #fff; font-size: 24rpx; }
.input { min-height: 72rpx; padding: 0 16rpx; }
.textarea { min-height: 130rpx; padding: 14rpx 16rpx; line-height: 1.5; }
.item-error { display: block; margin-top: 14rpx; color: #b91c1c; font-size: 22rpx; }
.scan-card__actions { margin-top: 20rpx; }
.next-btn { width: 100%; min-height: 82rpx; line-height: 82rpx; border-radius: 16rpx; background: #c2410c; color: #fff; font-size: 26rpx; font-weight: 900; margin: 0; }
.next-btn::after { border: 0; }
</style>
