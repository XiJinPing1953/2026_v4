<template>
	<view class="photos">
		<view class="photos__grid">
			<view v-for="(photo, index) in modelValue" :key="`${index}-${photo.fileId || photo.localPath}`" class="photos__item">
				<image class="photos__image" :src="previewOf(photo)" mode="aspectFill" @click="preview(index)" />
				<view v-if="photo.uploading" class="photos__overlay">上传中…</view>
				<view v-else-if="photo.uploadState === 'queued'" class="photos__overlay photos__overlay--queued">
					<text>已存本机</text>
					<text class="photos__sub">联网自动传</text>
				</view>
				<view v-else-if="photo.uploadState === 'failed'" class="photos__overlay photos__overlay--failed">
					<text>待联网重试</text>
					<view v-if="!disabled" class="photos__failed-actions">
						<button class="photos__retry" type="button" @click.stop="$emit('retry', index)">重试</button>
						<button class="photos__retry" type="button" @click.stop="remove(index)">删除</button>
					</view>
				</view>
				<text v-else-if="!disabled" class="photos__remove" @click.stop="remove(index)">×</text>
			</view>
		</view>
		<view v-if="!disabled && modelValue.length < max" class="photos__actions">
			<button class="photos__button photos__button--primary" :disabled="processing" type="button" @click="choose('camera')">
				{{ processing ? '正在压印水印…' : cameraOnly ? '现场拍照（仅限现拍）' : '拍照' }}
			</button>
			<button v-if="!cameraOnly" class="photos__button" :disabled="processing" type="button" @click="choose('album')">从相册选择</button>
		</view>
		<text class="photos__tip">
			{{ required ? '必填' : '选填' }}，已选 {{ modelValue.length }}/{{ max }} 张；{{ disabled ? '当前为只读查看模式。' : cameraOnly ? '仅支持现场现拍并压印时间点位水印，弱网先存本机草稿，恢复信号自动上传。' : '选中后立即上传。' }}
		</text>
		<canvas
			v-if="canvasVisible"
			:canvas-id="canvasId"
			:id="canvasId"
			class="watermark-canvas"
			:style="{ width: `${canvasW}px`, height: `${canvasH}px` }"
		/>
	</view>
</template>

<script setup>
import { getCurrentInstance, nextTick, ref } from 'vue'
import { captureAndPrepareInspectionPhoto } from '@/services/stationSafetyOfflineMedia'

const props = defineProps({
	modelValue: { type: Array, default: () => [] },
	max: { type: Number, default: 3 },
	required: { type: Boolean, default: true },
	cameraOnly: { type: Boolean, default: false },
	disabled: { type: Boolean, default: false },
	pointLabel: { type: String, default: '' },
	inspectorName: { type: String, default: '' }
})
const emit = defineEmits(['update:modelValue', 'retry'])

const instance = getCurrentInstance()?.proxy
const canvasId = `xt_wm_${Math.random().toString(36).slice(2, 10)}`
const canvasVisible = ref(false)
const canvasW = ref(960)
const canvasH = ref(1280)
const processing = ref(false)

function previewOf(photo) { return String(photo?.localPath || photo?.previewUrl || photo?.fileId || '') }

async function prepareCanvasSize(w, h) {
	canvasW.value = w
	canvasH.value = h
	canvasVisible.value = true
	await nextTick()
}

async function choose(source) {
	if (props.disabled || processing.value) return
	processing.value = true
	try {
		const remain = Math.max(props.max - props.modelValue.length, 0)
		if (!remain) return
		const preparedList = await captureAndPrepareInspectionPhoto({
			count: remain,
			source,
			cameraOnly: props.cameraOnly,
			pointLabel: props.pointLabel,
			inspectorName: props.inspectorName,
			nativeWatermarkOptions: props.cameraOnly || props.pointLabel ? {
				canvasId,
				componentInstance: instance,
				prepareCanvasSize
			} : null
		})
		const next = props.modelValue.slice()
		for (const item of preparedList) {
			if (!item?.localPath || next.some((existing) => existing.localPath === item.localPath)) continue
			next.push({
				fileId: '',
				localPath: item.localPath,
				previewUrl: item.previewUrl || item.localPath,
				watermarkText: item.watermarkText || '',
				capturedAt: item.capturedAt || Date.now(),
				uploading: false,
				uploadState: 'queued',
				errorMessage: ''
			})
			if (next.length >= props.max) break
		}
		emit('update:modelValue', next)
	} catch (error) {
		if (String(error?.errMsg || error?.message || '').toLowerCase().includes('cancel')) return
		uni.showToast({ title: '拍照失败，请重试', icon: 'none' })
	} finally {
		canvasVisible.value = false
		processing.value = false
	}
}

function remove(index) {
	if (props.disabled || props.modelValue[index]?.uploading) return
	const next = props.modelValue.slice(); next.splice(index, 1); emit('update:modelValue', next)
}

function preview(index) {
	const urls = props.modelValue.map(previewOf).filter(Boolean)
	if (urls.length) uni.previewImage({ urls, current: urls[index] || urls[0] })
}
</script>

<style scoped>
.photos { position: relative; overflow: hidden; }
.photos__grid { display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 12rpx; }
.photos__item { position: relative; aspect-ratio: 1; overflow: hidden; border-radius: 16rpx; background: #e8eef4; }
.photos__image { width: 100%; height: 100%; }
.photos__remove { position: absolute; top: 8rpx; right: 8rpx; width: 42rpx; height: 42rpx; line-height: 38rpx; text-align: center; color: #fff; border-radius: 50%; background: rgba(15,23,42,.72); font-size: 34rpx; }
.photos__overlay { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4rpx; color: #fff; background: rgba(15,23,42,.56); font-size: 21rpx; text-align: center; }
.photos__overlay--queued { background: rgba(3,105,161,.72); }
.photos__sub { font-size: 18rpx; opacity: .92; }
.photos__overlay--failed { gap: 8rpx; background: rgba(153,27,27,.8); }
.photos__failed-actions { display: flex; gap: 8rpx; }
.photos__retry { margin: 0; padding: 0 14rpx; min-height: 48rpx; line-height: 48rpx; color: #991b1b; border-radius: 24rpx; background: #fff; font-size: 20rpx; }
.photos__retry::after { border: 0; }
.photos__actions { display: flex; gap: 14rpx; margin-top: 14rpx; }
.photos__button { flex: 1; margin: 0; padding: 0 12rpx; height: 72rpx; line-height: 70rpx; color: #334e68; border: 1rpx solid #9fb3c8; border-radius: 14rpx; background: #fff; font-size: 24rpx; }
.photos__button::after { border: 0; }
.photos__button--primary { color: #9a3412; border-color: #fdba74; background: #fff7ed; font-weight: 700; }
.photos__tip { display: block; margin-top: 10rpx; color: #718096; font-size: 21rpx; line-height: 1.45; }
.watermark-canvas { position: fixed; left: -9999px; top: -9999px; pointer-events: none; opacity: 0; }
</style>
