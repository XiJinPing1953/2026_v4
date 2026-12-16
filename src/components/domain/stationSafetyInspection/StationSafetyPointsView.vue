<template>
	<StationSafetyInspectionShell title="36 点位与标牌管理" subtitle="配置检查示意图、要点与防伪二维码，一键导出标牌" back>
		<view class="toolbar-card">
			<view class="toolbar-card__stats">
				<text class="toolbar-card__title">共 {{ points.length }} 个巡检点位 · 已配示意图 {{ configuredGuideCount }}/{{ points.length }}</text>
				<text class="toolbar-card__hint">二维码采用“活码”编码，修改示意图或检查要点后无需重印现场标牌。</text>
			</view>
			<view class="toolbar-card__actions">
				<button class="primary-btn" type="button" :disabled="loading || !filteredPoints.length" @click="exportSignage">导出标牌打印/PDF（{{ filteredPoints.length }}块）</button>
				<button class="secondary-btn" type="button" :disabled="loading || !filteredPoints.length" @click="exportCsv">导出贴牌清单 CSV</button>
			</view>
		</view>

		<view class="filter-bar">
			<scroll-view scroll-x class="area-chips">
				<view class="area-chips__row">
					<view
						v-for="tab in areaTabs"
						:key="tab.code"
						:class="['area-chip', { 'area-chip--active': activeArea === tab.code }]"
						@click="activeArea = tab.code"
					>
						{{ tab.label }}（{{ tab.count }}）
					</view>
				</view>
			</scroll-view>
			<input v-model="keyword" class="search-input" placeholder="按序号、分区号、检查事项或贴牌位置搜索" />
		</view>

		<view v-if="loading" class="state-card">正在加载 36 点位配置…</view>
		<view v-else-if="loadError" class="state-card state-card--error">
			<text>{{ loadError }}</text>
			<button class="secondary-btn" type="button" @click="load">重新加载</button>
		</view>
		<view v-else class="point-list">
			<view v-for="point in filteredPoints" :key="point.item_code" class="point-card" @click="openEditor(point)">
				<view class="point-card__head">
					<view class="point-badge" :style="{ backgroundColor: point.zone_color || '#c2410c' }">
						<text class="point-badge__no">{{ pad2(point.point_no) }}</text>
						<text class="point-badge__zone">{{ point.zone_code }}</text>
					</view>
					<view class="point-card__title-wrap">
						<text class="point-card__area">{{ point.area_label }}</text>
						<text class="point-card__title">{{ point.item_label }}</text>
					</view>
					<text :class="['guide-pill', { 'guide-pill--ok': (point.guide_photo_file_ids || []).length > 0 }]">
						{{ (point.guide_photo_file_ids || []).length ? `示范图 ${(point.guide_photo_file_ids || []).length}张` : '待配示范图' }}
					</text>
				</view>
				<view class="point-card__meta">
					<text class="meta-line">贴牌位：{{ point.location_hint || '未填写' }}</text>
					<text class="meta-line">防伪码：{{ point.qr_payload }}</text>
					<text class="meta-line">拍照要求：{{ point.photo_guide || '未填写' }}</text>
				</view>
				<view class="point-card__foot">
					<text class="foot-hint">点击编辑检查示意图、要点或查看二维码</text>
					<text class="foot-link">编辑配置 ›</text>
				</view>
			</view>
		</view>

		<view v-if="editing" class="modal-mask" @click.self="closeEditor">
			<view class="modal-card">
				<view class="modal-head">
					<view>
						<text class="modal-title">{{ pad2(draft.point_no) }}号 · {{ draft.zone_code }} · {{ draft.area_label }}</text>
						<text class="modal-sub">{{ draft.item_label }}</text>
					</view>
					<text class="modal-close" @click="closeEditor">×</text>
				</view>

				<scroll-view scroll-y class="modal-body">
					<view class="qr-preview-box">
						<image v-if="qrPreviewUrl" class="qr-preview-img" :src="qrPreviewUrl" mode="aspectFit" />
						<view class="qr-preview-info">
							<text class="qr-preview-code">{{ draftQrPayload }}</text>
							<text class="qr-preview-hint">PDA 扫描头扫此码即可弹出本点位示意图与检查事项。</text>
							<button v-if="canEdit" class="mini-btn" type="button" @click="toggleRegenerateToken">
								{{ draft.regenerate_token ? '取消重置防伪码' : '重置防伪码（重印牌时用）' }}
							</button>
						</view>
					</view>

					<view class="grid-2">
						<label class="field">
							<text class="field__label">总序号（1–99）</text>
							<input v-model.number="draft.point_no" type="number" class="input" :disabled="!canEdit" />
						</label>
						<label class="field">
							<text class="field__label">动线排序号</text>
							<input v-model.number="draft.sort_order" type="number" class="input" :disabled="!canEdit" />
						</label>
					</view>

					<label class="field">
						<text class="field__label">建议贴牌位置</text>
						<input v-model="draft.location_hint" class="input" maxlength="200" :disabled="!canEdit" placeholder="例如：储罐仪表箱/表盘旁支架" />
					</label>

					<label class="field">
						<text class="field__label">检查要点（每行一条，最多 8 条）</text>
						<textarea v-model="draft.checklist_tips_text" class="textarea" maxlength="1000" :disabled="!canEdit" placeholder="每行写一条简明要点" />
					</label>

					<label class="field">
						<text class="field__label">现场拍照要求</text>
						<textarea v-model="draft.photo_guide" class="textarea textarea--sm" maxlength="300" :disabled="!canEdit" placeholder="例如：拍清压力表表盘数字及最高压力红线" />
					</label>

					<view class="field">
						<text class="field__label">检查示意图（最多 3 张，支持红圈标注实景图）</text>
						<StationSafetyPhotoField
							:model-value="draft.guide_photos"
							:max="3"
							:required="false"
							:camera-only="false"
							:disabled="!canEdit"
							@update:model-value="updateGuidePhotos"
							@retry="retryGuidePhoto"
						/>
					</view>
				</scroll-view>

				<view class="modal-foot">
					<button class="secondary-btn" type="button" @click="closeEditor">关闭</button>
					<button v-if="canEdit" class="primary-btn" type="button" :disabled="saving" @click="saveDraftPoint">
						{{ saving ? '保存中…' : '保存点位配置' }}
					</button>
				</view>
			</view>
		</view>
	</StationSafetyInspectionShell>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import StationSafetyInspectionShell from './StationSafetyInspectionShell.vue'
import StationSafetyPhotoField from './StationSafetyPhotoField.vue'
import { listStationSafetyPointsV1, saveStationSafetyPointV1 } from '@/services/stationSafetyInspection'
import { resolveInspectionFileUrls, uploadStationSafetyImage } from '@/services/stationSafetyInspectionMedia'
import { generateQrDataUrl } from '@/services/qrcodeMatrix'
import { downloadPointsCsv, openSignagePrintWindow } from '@/services/stationSafetySignageExport'
import { canPageAction } from '@/services/pageAcl'

const loading = ref(true)
const loadError = ref('')
const saving = ref(false)
const points = ref([])
const stationName = ref('无极县新拓能源开发有限公司')
const activeArea = ref('all')
const keyword = ref('')
const editing = ref(false)
const draft = ref({
	item_code: '',
	item_label: '',
	area_label: '',
	zone_code: '',
	point_no: 1,
	sort_order: 1,
	qr_token: '',
	regenerate_token: false,
	location_hint: '',
	checklist_tips_text: '',
	photo_guide: '',
	guide_photos: []
})

let guideUploadRunning = false

const canEdit = computed(() => canPageAction('/pages/safety-management/settings', 'update'))

const areaTabs = computed(() => {
	const counts = { tank_area: 0, pump_area: 0, filling_area: 0, public_area: 0 }
	for (const p of points.value) {
		if (Object.prototype.hasOwnProperty.call(counts, p.area_code)) counts[p.area_code] += 1
	}
	return [
		{ code: 'all', label: '全部', count: points.value.length },
		{ code: 'tank_area', label: 'A 储罐区', count: counts.tank_area },
		{ code: 'pump_area', label: 'B 泵区', count: counts.pump_area },
		{ code: 'filling_area', label: 'C 充装区', count: counts.filling_area },
		{ code: 'public_area', label: 'D 公共项', count: counts.public_area }
	]
})

const configuredGuideCount = computed(() => points.value.filter((p) => (p.guide_photo_file_ids || []).length > 0).length)

const filteredPoints = computed(() => {
	const kw = String(keyword.value || '').trim().toLowerCase()
	return points.value.filter((p) => {
		if (activeArea.value !== 'all' && p.area_code !== activeArea.value) return false
		if (!kw) return true
		const hay = [pad2(p.point_no), p.zone_code, p.area_label, p.item_label, p.location_hint, p.qr_payload].join(' ').toLowerCase()
		return hay.includes(kw)
	})
})

const draftQrPayload = computed(() => `XT-SAFE:${pad2(draft.value.point_no)}:${String(draft.value.qr_token || '').toUpperCase()}`)
const qrPreviewUrl = computed(() => {
	if (!editing.value || !draft.value.qr_token) return ''
	try {
		return generateQrDataUrl(draftQrPayload.value, { ecLevel: 'H', quietZone: 3 })
	} catch (_) {
		return ''
	}
})

function pad2(value) { return String(Math.max(Number(value) || 0, 0)).padStart(2, '0') }

async function load() {
	loading.value = true
	loadError.value = ''
	try {
		const res = await listStationSafetyPointsV1()
		if (res?.code !== 0) throw new Error(res?.msg || '点位配置加载失败')
		points.value = Array.isArray(res.data?.points) ? res.data.points : []
		if (res.data?.station?.name) stationName.value = res.data.station.name
	} catch (error) {
		loadError.value = error?.message || '点位配置加载失败'
	} finally {
		loading.value = false
	}
}

async function openEditor(point) {
	const ids = Array.isArray(point.guide_photo_file_ids) ? point.guide_photo_file_ids : []
	const urlMap = ids.length ? await resolveInspectionFileUrls(ids) : {}
	draft.value = {
		item_code: point.item_code,
		item_label: point.item_label,
		area_label: point.area_label,
		zone_code: point.zone_code,
		point_no: Number(point.point_no || 1),
		sort_order: Number(point.sort_order || point.point_no || 1),
		qr_token: point.qr_token || '',
		regenerate_token: false,
		location_hint: point.location_hint || '',
		checklist_tips_text: (point.checklist_tips || []).join('\n'),
		photo_guide: point.photo_guide || '',
		guide_photos: ids.map((fileId) => ({
			fileId,
			localPath: '',
			previewUrl: urlMap[fileId] || fileId,
			uploading: false,
			uploadState: 'uploaded',
			errorMessage: ''
		}))
	}
	editing.value = true
}

function closeEditor() { editing.value = false }
function toggleRegenerateToken() { draft.value.regenerate_token = !draft.value.regenerate_token }

function updateGuidePhotos(photos) {
	draft.value.guide_photos = Array.isArray(photos) ? photos : []
	drainGuideUploads()
}

async function drainGuideUploads() {
	if (guideUploadRunning) return
	guideUploadRunning = true
	try {
		while (true) {
			const list = draft.value.guide_photos || []
			const i = list.findIndex((photo) => photo.localPath && !photo.fileId && !photo.uploading && photo.uploadState !== 'failed')
			if (i < 0) break
			const photo = list[i]
			photo.uploading = true
			photo.uploadState = 'uploading'
			photo.errorMessage = ''
			try {
				photo.fileId = await uploadStationSafetyImage({
					filePath: photo.localPath,
					submissionId: `guide-${draft.value.item_code}`,
					scope: 'guide',
					index: i
				})
				photo.previewUrl = photo.previewUrl || photo.localPath
				photo.localPath = ''
				photo.uploading = false
				photo.uploadState = 'uploaded'
			} catch (error) {
				photo.uploading = false
				photo.uploadState = 'failed'
				photo.errorMessage = error?.message || '上传失败'
			}
		}
	} finally {
		guideUploadRunning = false
	}
}

function retryGuidePhoto(index) {
	const photo = draft.value.guide_photos?.[index]
	if (!photo?.localPath || photo.fileId) return
	photo.uploadState = 'pending'
	photo.errorMessage = ''
	drainGuideUploads()
}

async function saveDraftPoint() {
	if (saving.value) return
	const pending = (draft.value.guide_photos || []).some((p) => p.uploading || (p.localPath && !p.fileId))
	if (pending) return uni.showToast({ title: '检查示意图尚未上传完成', icon: 'none' })
	const tips = String(draft.value.checklist_tips_text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
	if (!tips.length) return uni.showToast({ title: '请至少填写一条检查要点', icon: 'none' })
	saving.value = true
	try {
		const res = await saveStationSafetyPointV1({
			item_code: draft.value.item_code,
			point_no: Number(draft.value.point_no),
			sort_order: Number(draft.value.sort_order),
			zone_code: draft.value.zone_code,
			qr_token: draft.value.qr_token,
			regenerate_token: draft.value.regenerate_token,
			location_hint: draft.value.location_hint,
			checklist_tips: tips,
			photo_guide: draft.value.photo_guide,
			guide_photo_file_ids: (draft.value.guide_photos || []).map((p) => p.fileId).filter(Boolean)
		})
		if (res?.code !== 0) throw new Error(res?.msg || '保存失败')
		uni.showToast({ title: '点位配置已保存', icon: 'success' })
		editing.value = false
		await load()
	} catch (error) {
		uni.showToast({ title: error?.message || '保存失败', icon: 'none' })
	} finally {
		saving.value = false
	}
}

function exportSignage() {
	const result = openSignagePrintWindow(filteredPoints.value, { stationName: stationName.value })
	if (!result.ok) {
		uni.showToast({ title: result.msg || '请在浏览器中导出标牌', icon: 'none' })
	} else if (result.mode === 'download') {
		uni.showToast({ title: '已下载标牌打印页 HTML，打开即可打印存 PDF', icon: 'none' })
	}
}

function exportCsv() {
	const result = downloadPointsCsv(filteredPoints.value)
	if (!result.ok) uni.showToast({ title: result.msg || '请在浏览器中导出', icon: 'none' })
	else uni.showToast({ title: '已导出贴牌清单 CSV', icon: 'success' })
}

onMounted(load)
</script>

<style scoped>
.toolbar-card, .filter-bar, .state-card, .point-card { padding: 22rpx; border: 1rpx solid #d9e2ec; border-radius: 20rpx; background: #fff; box-shadow: 0 8rpx 20rpx rgba(15,23,42,.04); }
.toolbar-card__title { display: block; color: #102a43; font-size: 27rpx; font-weight: 900; }
.toolbar-card__hint { display: block; margin-top: 6rpx; color: #64748b; font-size: 21rpx; line-height: 1.5; }
.toolbar-card__actions { display: flex; flex-wrap: wrap; gap: 14rpx; margin-top: 18rpx; }
.primary-btn, .secondary-btn, .mini-btn { margin: 0; padding: 0 22rpx; min-height: 70rpx; line-height: 70rpx; border-radius: 14rpx; font-size: 23rpx; font-weight: 800; }
.primary-btn::after, .secondary-btn::after, .mini-btn::after { border: 0; }
.primary-btn { background: #c2410c; color: #fff; }
.secondary-btn { background: #f1f5f9; color: #334155; border: 1rpx solid #cbd5e1; }
.mini-btn { min-height: 54rpx; line-height: 54rpx; padding: 0 16rpx; font-size: 21rpx; background: #fff7ed; color: #9a3412; border: 1rpx solid #fdba74; margin-top: 10rpx; }
.filter-bar { margin-top: 18rpx; display: flex; flex-direction: column; gap: 14rpx; }
.area-chips { width: 100%; white-space: nowrap; }
.area-chips__row { display: inline-flex; gap: 12rpx; }
.area-chip { padding: 10rpx 18rpx; border-radius: 999rpx; border: 1rpx solid #cbd5e1; background: #f8fafc; color: #475569; font-size: 22rpx; font-weight: 700; }
.area-chip--active { border-color: #c2410c; background: #fff7ed; color: #c2410c; }
.search-input, .input, .textarea { width: 100%; box-sizing: border-box; border: 1rpx solid #cbd5e1; border-radius: 14rpx; background: #fff; color: #102a43; font-size: 24rpx; }
.search-input, .input { min-height: 72rpx; padding: 0 18rpx; }
.textarea { min-height: 160rpx; padding: 14rpx 18rpx; line-height: 1.5; }
.textarea--sm { min-height: 100rpx; }
.state-card { margin-top: 18rpx; text-align: center; color: #64748b; }
.state-card--error { color: #b91c1c; }
.point-list { display: flex; flex-direction: column; gap: 16rpx; margin-top: 18rpx; }
.point-card__head { display: flex; align-items: flex-start; gap: 14rpx; }
.point-badge { flex: none; min-width: 82rpx; padding: 8rpx 12rpx; border-radius: 14rpx; color: #fff; text-align: center; display: flex; flex-direction: column; }
.point-badge__no { font-size: 28rpx; font-weight: 900; line-height: 1.1; }
.point-badge__zone { font-size: 19rpx; opacity: .92; margin-top: 2rpx; }
.point-card__title-wrap { flex: 1; min-width: 0; }
.point-card__area { display: block; color: #64748b; font-size: 20rpx; }
.point-card__title { display: block; margin-top: 4rpx; color: #102a43; font-size: 25rpx; font-weight: 800; line-height: 1.45; }
.guide-pill { flex: none; padding: 6rpx 12rpx; border-radius: 999rpx; font-size: 20rpx; font-weight: 700; background: #fef3c7; color: #92400e; }
.guide-pill--ok { background: #d1fae5; color: #047857; }
.point-card__meta { margin-top: 14rpx; padding: 14rpx; border-radius: 14rpx; background: #f8fafc; display: flex; flex-direction: column; gap: 6rpx; }
.meta-line { color: #475569; font-size: 21rpx; line-height: 1.45; }
.point-card__foot { display: flex; justify-content: space-between; align-items: center; margin-top: 14rpx; }
.foot-hint { color: #94a3b8; font-size: 20rpx; }
.foot-link { color: #c2410c; font-size: 22rpx; font-weight: 800; }
.modal-mask { position: fixed; inset: 0; z-index: 90; background: rgba(15,23,42,.56); display: flex; align-items: center; justify-content: center; padding: 24rpx; }
.modal-card { width: 100%; max-width: 700rpx; max-height: 88vh; background: #fff; border-radius: 24rpx; display: flex; flex-direction: column; overflow: hidden; }
.modal-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16rpx; padding: 22rpx 24rpx; border-bottom: 1rpx solid #e2e8f0; }
.modal-title { display: block; color: #102a43; font-size: 26rpx; font-weight: 900; }
.modal-sub { display: block; margin-top: 4rpx; color: #64748b; font-size: 21rpx; line-height: 1.4; }
.modal-close { font-size: 42rpx; line-height: 1; color: #64748b; padding: 0 6rpx; }
.modal-body { flex: 1; padding: 20rpx 24rpx; max-height: 64vh; box-sizing: border-box; }
.qr-preview-box { display: flex; align-items: center; gap: 18rpx; padding: 16rpx; border: 1rpx solid #e2e8f0; border-radius: 16rpx; background: #f8fafc; }
.qr-preview-img { width: 160rpx; height: 160rpx; flex: none; background: #fff; border-radius: 10rpx; }
.qr-preview-info { flex: 1; min-width: 0; }
.qr-preview-code { display: block; font-family: monospace; font-size: 24rpx; font-weight: 800; color: #102a43; }
.qr-preview-hint { display: block; margin-top: 6rpx; color: #64748b; font-size: 20rpx; line-height: 1.45; }
.grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14rpx; }
.field { display: block; margin-top: 16rpx; }
.field__label { display: block; margin-bottom: 8rpx; color: #334155; font-size: 22rpx; font-weight: 700; }
.modal-foot { display: flex; justify-content: flex-end; gap: 14rpx; padding: 18rpx 24rpx; border-top: 1rpx solid #e2e8f0; }
</style>
