<template>
	<StationSafetyInspectionShell
		:title="workflowMode ? '巡检 · 七类核对' : editMode ? '超级管理员修改巡检单' : '填写厂站巡检单'"
			:subtitle="workflowMode ? '原巡检已保存，继续核对本次作业与适用检查' : editMode ? '填写修改原因，保留原记录与全部问题' : '四区36项现场检查 → 七类核对 → 每日检查表'"
		:before-back="handleBack"
		back
	>
		<view v-if="loading" class="state-card">正在准备巡检表…</view>
		<view v-else-if="loadError" class="state-card state-card--error">
			<text>{{ loadError }}</text>
			<button class="minor-button" type="button" @click="load">重新加载</button>
		</view>
		<view v-else-if="workflowMode" class="form-stack"><SafetyInspectionWorkflowEditor ref="workflowEditor" :inspection-id="savedId || workflowId" @dirty="workflowDirty=$event" /><button class="minor-button" @click="openSavedRecord">查看已保存36项巡检</button></view>
		<view v-else class="form-stack">
			<view v-if="draftError" class="state-card state-card--error">{{ draftError }}</view>
				<view v-if="submitted" class="review-card">
					<text>巡检单已保存。{{ dailyNavigationError || '请继续填写当日日管控。' }}</text>
					<button class="minor-button" type="button" @click="openSavedDaily">继续日管控</button>
					<button class="minor-button" type="button" @click="openSavedRecord">查看已保存巡检单</button>
				</view>
			<view class="overview-card overview-card--compact">
				<view class="overview-card__top">
					<view class="overview-card__station">
						<text class="overview-card__value">{{ template.station.name || '无极县新拓能源开发有限公司' }}</text>
						<text class="overview-card__meta">{{ template.station.id }} · {{ totalItems }} 项</text>
					</view>
					<view :class="['progress-badge', { 'progress-badge--done': completedItems === totalItems }]">
						{{ completedItems }}/{{ totalItems }}
					</view>
				</view>
				<view v-if="isCurrentTemplate || editMode" class="overview-card__meta-row">
					<view class="overview-time-pill">
						<text class="overview-time-pill__label">开始</text>
						<text class="overview-time-pill__val">{{ startedDate || '--' }} {{ startedTime || '--' }}</text>
					</view>
					<input v-model="weather" class="overview-weather-input" maxlength="100" placeholder="填写天气（如晴/多云）" />
				</view>
			</view>

			<view v-if="!editMode" class="mode-bar">
				<view class="mode-switch">
					<view :class="['mode-switch__tab', { 'mode-switch__tab--active': viewMode === 'scan' }]" @click="viewMode = 'scan'">PDA 扫码打卡</view>
					<view :class="['mode-switch__tab', { 'mode-switch__tab--active': viewMode === 'form' }]" @click="viewMode = 'form'">四区表单总览</view>
				</view>
				<view class="sync-strip" :class="{ 'sync-strip--offline': !networkOnline || pendingUploadCount > 0 }">
					<text class="sync-strip__text">
						{{ isPdaNative ? (scannerReady ? 'PDA 扫描头已就绪' : 'PDA 扫描头待机') : '扫码模式可用' }} · {{ networkOnline ? '网络在线' : '离线模式（照片先存本机）' }} · {{ pendingUploadCount ? `待上传 ${pendingUploadCount} 张` : '照片已同步' }}
					</text>
					<button v-if="pendingUploadCount > 0" class="sync-strip__btn" type="button" :disabled="syncingUploads" @click="syncAllPendingUploads">
						{{ syncingUploads ? '同步中…' : '立即同步' }}
					</button>
				</view>
			</view>

			<view v-if="!editMode && viewMode === 'scan'" class="scan-workspace">
				<view v-if="!activeScanPoint" class="scan-hero">
					<view class="scan-hero__top">
						<view>
							<text class="scan-hero__label">{{ nextPendingPoint ? '下一站建议点位' : '全部 36 个点位已打卡完成' }}</text>
							<text v-if="nextPendingPoint" class="scan-hero__next">
								{{ pad2(nextPendingPoint.point_no) }}号（{{ nextPendingPoint.zone_code }}）· {{ nextPendingPoint.area_label }}
							</text>
							<text v-if="nextPendingPoint" class="scan-hero__desc">{{ nextPendingPoint.item_label }}</text>
							<text v-if="nextPendingPoint && nextPendingPoint.location_hint" class="scan-hero__loc">贴牌位：{{ nextPendingPoint.location_hint }}</text>
						</view>
					</view>
					<view class="scan-hero__actions">
						<button class="scan-btn" type="button" @click="triggerCameraScan">
							{{ isPdaNative ? '按 PDA 侧键扫码（或点此摄像头扫码）' : '扫一扫点位二维码' }}
						</button>
						<button v-if="totalItems > 0 && readyOfflineItems === totalItems" class="review-go-btn" type="button" @click="goReviewFromScan">
							{{ pendingUploadCount > 0 ? `同步本机照片并进入复核（${readyOfflineItems}/${totalItems}）` : `进入复核并提交（${completedItems}/${totalItems}）` }}
						</button>
					</view>
				</view>

				<StationSafetyScanPointCard
					v-if="activeScanPoint && activeScanItem"
					:point="activeScanPoint"
					:item="activeScanItem"
					:guide-url-map="guideUrlMap"
					:camera-only="true"
					:inspector-name="inspectorName"
					:status-message="itemMessage(activeScanItem)"
					@close="activeScanCode = ''"
					@select-result="selectResult(activeScanItem, $event)"
					@update-photos="updatePhotos(activeScanItem, $event)"
					@retry-photo="retryPhoto(activeScanItem, $event)"
					@update-fallback-reason="updateFallbackReason(activeScanItem, $event)"
					@update-not-running-reason="updateNotRunningReason(activeScanItem, $event)"
					@done-next="finishActiveScanPoint"
				>
					<template v-if="activeScanItem.result_code === 'abnormal'" #hazard>
						<view class="hazard-fields">
							<view class="hazard-fields__title">隐患整改信息</view>
							<view v-if="isCurrentTemplate" class="field">
								<text class="field__label">问题关联</text>
								<picker :range="hazardReferenceOptions" range-key="label" :value="referenceIndex(activeScanItem)" @change="setReferenceMode(activeScanItem, $event.detail.value)"><view class="picker-value">{{ hazardReferenceOptions[referenceIndex(activeScanItem)].label }}</view></picker>
								<template v-if="activeScanItem.hazard_reference_mode !== 'new'">
									<input v-model="activeScanItem.hazard_search" class="input" placeholder="按隐患编号、问题或区域搜索" />
									<button class="minor-button" type="button" :disabled="activeScanItem.reference_loading" @click="searchReferenceHazards(activeScanItem)">查询可关联隐患</button>
									<picker v-if="activeScanItem.hazard_candidates.length" :range="activeScanItem.hazard_candidates" range-key="display_label" @change="chooseReferenceHazard(activeScanItem, $event.detail.value)"><view class="picker-value">{{ activeScanItem.hazard_reference_label || '选择实际对应的隐患' }}</view></picker>
								</template>
							</view>
							<label class="field">
								<text class="field__label">隐患描述 <text class="required">*</text></text>
								<textarea v-model="activeScanItem.issue_note" class="textarea" maxlength="500" placeholder="请描述异常位置、现象及现场情况" />
							</label>
							<view class="field">
								<text class="field__label">隐患等级 <text class="required">*</text></text>
								<view class="result-options result-options--level">
									<view :class="['result-option', { 'result-option--active': activeScanItem.hazard_level === 'general' }]" @click="activeScanItem.hazard_level = 'general'">一般</view>
									<view :class="['result-option', 'result-option--danger', { 'result-option--active': activeScanItem.hazard_level === 'major' }]" @click="activeScanItem.hazard_level = 'major'">重大</view>
								</view>
							</view>
							<label class="field">
								<text class="field__label">整改责任人 <text class="required">*</text></text>
								<input v-model="activeScanItem.responsible_name" class="input" maxlength="50" placeholder="请填写责任人姓名" />
							</label>
							<label class="field">
								<text class="field__label">计划整改措施 <text class="required">*</text></text>
								<textarea v-model="activeScanItem.planned_measure" class="textarea" maxlength="1000" placeholder="请填写整改措施" />
							</label>
							<view class="field">
								<text class="field__label">计划完成日期 <text class="required">*</text></text>
								<picker mode="date" :value="activeScanItem.planned_complete_date" :start="today" @change="activeScanItem.planned_complete_date = $event.detail.value">
									<view class="picker-value">{{ activeScanItem.planned_complete_date || '请选择日期' }}</view>
								</picker>
							</view>
							<view class="field">
								<text class="field__label">责任人现场签认 <text class="required">*</text></text>
								<view v-if="activeScanItem.responsible_signature_file_id || activeScanItem.signature_local_path" class="signature-preview">
									<image class="signature-preview__image" :src="activeScanItem.signature_preview_url || activeScanItem.signature_local_path || activeScanItem.responsible_signature_file_id" mode="aspectFit" />
									<text v-if="!activeScanItem.responsible_signature_file_id && activeScanItem.signature_local_path" class="area-heading__hint">签名已暂存本机，恢复信号后自动同步上传</text>
									<button class="minor-button" type="button" @click="replaceSignature(activeScanItem)">重新签名</button>
								</view>
								<view v-else>
									<StationSafetySignaturePad :ref="(value) => setSignatureRef(activeScanItem.item_code, value)" @change="markDirty" />
									<button class="signature-button" :disabled="activeScanItem.signature_uploading" type="button" @click="saveSignature(activeScanItem)">
										{{ activeScanItem.signature_uploading ? '签名保存中…' : '确认并保存签名（支持离线暂存）' }}
									</button>
								</view>
							</view>
						</view>
					</template>
				</StationSafetyScanPointCard>

				<view class="point-route-card">
					<view class="point-route-head">
						<text class="area-heading__title">36 点位动线清单（已完 {{ completedItems }}/{{ totalItems }}）</text>
						<text class="route-filter-toggle" @click="onlyPendingPoints = !onlyPendingPoints">
							{{ onlyPendingPoints ? '显示全部点位' : '仅看未完成' }}
						</text>
					</view>
					<view class="point-route-list">
						<view
							v-for="pt in visibleRoutePoints"
							:key="pt.item_code"
							:class="['route-row', { 'route-row--done': isPointDone(pt.item_code), 'route-row--active': activeScanCode === pt.item_code }]"
							@click="tapRoutePoint(pt)"
						>
							<text class="route-row__no" :style="{ backgroundColor: pt.zone_color || '#c2410c' }">{{ pad2(pt.point_no) }}</text>
							<view class="route-row__body">
								<text class="route-row__title">{{ pt.zone_code }} · {{ pt.item_label }}</text>
								<text class="route-row__meta">{{ pt.location_hint || pt.area_label }}</text>
							</view>
							<text :class="['route-row__pill', { 'route-row__pill--done': isPointDone(pt.item_code), 'route-row__pill--queued': hasPointLocalPending(pt.item_code) }]">
								{{ routePointStateLabel(pt.item_code) }}
							</text>
						</view>
					</view>
				</view>
			</view>

			<template v-if="editMode || viewMode === 'form'">
			<scroll-view scroll-x class="area-tabs">
				<view class="area-tabs__row">
					<view
						v-for="(area, index) in areas"
						:key="area.code"
						:class="['area-tab', { 'area-tab--active': currentStep === index, 'area-tab--done': areaComplete(area) }]"
						@click="jumpTo(index)"
					>
						<text>{{ area.label }}</text>
						<text class="area-tab__count">{{ areaCompletedCount(area) }}/{{ area.items.length }}</text>
					</view>
					<view :class="['area-tab', { 'area-tab--active': currentStep === reviewStep }]" @click="jumpTo(reviewStep)">
						<text>复核提交</text>
						<text class="area-tab__count">{{ abnormalCount ? `${abnormalCount}项异常` : '待复核' }}</text>
					</view>
				</view>
			</scroll-view>

			<view v-for="(area, areaIndex) in areas" v-show="currentStep === areaIndex" :key="area.code" class="area-section">
				<view class="area-heading">
					<view>
						<text class="area-heading__title">{{ areaIndex + 1 }}. {{ area.label }}</text>
						<text class="area-heading__hint">每项选结果并上传 1–3 张现场照片</text>
					</view>
					<text class="area-heading__progress">{{ areaCompletedCount(area) }}/{{ area.items.length }}</text>
				</view>

				<view
					v-for="(item, itemIndex) in area.items"
					:key="item.item_code"
					:class="['item-card', { 'item-card--abnormal': item.result_code === 'abnormal' }]"
				>
					<view class="item-card__head">
						<text class="item-card__number">{{ itemIndex + 1 }}</text>
						<text class="item-card__title">{{ item.item_label }}</text>
						<text :class="['item-card__state', { 'item-card__state--done': !itemMessage(item) }]">
							{{ itemMessage(item) ? '待完成' : '已完成' }}
						</text>
					</view>
					<text v-if="item.category_label" class="area-heading__hint">日管控第{{ item.category_code }}类 · {{ item.category_label }}</text>
					<view v-if="!editMode && !isItemCheckedIn(item)" class="checkin-lock-box">
						<text class="checkin-lock-box__text">尚未现场扫码打卡。请按 PDA 侧键扫描点位二维码（如现场标牌损坏，可点右侧登记异常补录）。</text>
						<view class="checkin-lock-box__actions">
							<button class="minor-button" type="button" @click="viewMode = 'scan'">去扫码打卡</button>
							<button class="minor-button" type="button" @click="enableManualFallbackForItem(item)">标牌异常补录</button>
						</view>
					</view>
					<template v-else>
						<view v-if="!editMode && item.entry_method === 'manual_fallback'" class="field">
							<text class="field__label">标牌异常补录原因 <text class="required">*</text></text>
							<input v-model="item.manual_fallback_reason" class="input" maxlength="200" placeholder="例如：标牌被油污遮挡/破损无法识别" />
						</view>
					<view class="result-options">
						<view :class="['result-option', { 'result-option--active': item.result_code === 'normal' }]" @click="selectResult(item, 'normal')">正常</view>
						<view :class="['result-option', 'result-option--danger', { 'result-option--active': item.result_code === 'abnormal' }]" @click="selectResult(item, 'abnormal')">异常</view>
							<view v-if="item.allow_not_running" :class="['result-option', { 'result-option--active': item.result_code === 'not_running' }]" @click="selectResult(item, 'not_running')">未运行</view>
					</view>
						<label v-if="item.result_code === 'not_running'" class="field"><text class="field__label">未运行原因</text><textarea v-model="item.not_running_reason" class="textarea" maxlength="500" placeholder="说明未运行情况；仍需检查其他设备状态并拍照" /></label>

					<view class="field">
						<text class="field__label">现场照片 <text class="required">*</text></text>
						<StationSafetyPhotoField
							:model-value="item.photos"
							:max="3"
							:camera-only="!editMode"
							:point-label="pointLabelOf(item.item_code)"
							:inspector-name="inspectorName"
							@update:model-value="updatePhotos(item, $event)"
							@retry="retryPhoto(item, $event)"
						/>
					</view>

					<view v-if="item.result_code === 'abnormal'" class="hazard-fields">
						<view class="hazard-fields__title">隐患整改信息</view>
							<view v-if="isCurrentTemplate" class="field">
								<text class="field__label">问题关联</text>
								<picker :range="hazardReferenceOptions" range-key="label" :value="referenceIndex(item)" @change="setReferenceMode(item, $event.detail.value)"><view class="picker-value">{{ hazardReferenceOptions[referenceIndex(item)].label }}</view></picker>
								<template v-if="item.hazard_reference_mode !== 'new'">
									<input v-model="item.hazard_search" class="input" placeholder="按隐患编号、问题或区域搜索" />
									<button class="minor-button" type="button" :disabled="item.reference_loading" @click="searchReferenceHazards(item)">查询可关联隐患</button>
									<picker v-if="item.hazard_candidates.length" :range="item.hazard_candidates" range-key="display_label" @change="chooseReferenceHazard(item, $event.detail.value)"><view class="picker-value">{{ item.hazard_reference_label || '选择实际对应的隐患' }}</view></picker>
									<text class="area-heading__hint">{{ item.hazard_reference_label || '只关联同一个问题；关键词相同不代表同一隐患。' }}</text>
								</template>
							</view>
						<label class="field">
							<text class="field__label">隐患描述 <text class="required">*</text></text>
							<textarea v-model="item.issue_note" class="textarea" maxlength="500" placeholder="请描述异常位置、现象及现场情况" />
						</label>
						<view class="field">
							<text class="field__label">隐患等级 <text class="required">*</text></text>
							<view class="result-options result-options--level">
								<view :class="['result-option', { 'result-option--active': item.hazard_level === 'general' }]" @click="item.hazard_level = 'general'">一般</view>
								<view :class="['result-option', 'result-option--danger', { 'result-option--active': item.hazard_level === 'major' }]" @click="item.hazard_level = 'major'">重大</view>
							</view>
						</view>
						<label class="field">
							<text class="field__label">整改责任人 <text class="required">*</text></text>
							<input v-model="item.responsible_name" class="input" maxlength="50" placeholder="请填写责任人姓名" />
						</label>
						<label class="field">
							<text class="field__label">计划整改措施 <text class="required">*</text></text>
							<textarea v-model="item.planned_measure" class="textarea" maxlength="1000" placeholder="请填写整改措施" />
						</label>
						<view class="field">
							<text class="field__label">计划完成日期 <text class="required">*</text></text>
							<picker mode="date" :value="item.planned_complete_date" :start="today" @change="item.planned_complete_date = $event.detail.value">
								<view class="picker-value">{{ item.planned_complete_date || '请选择日期' }}</view>
							</picker>
						</view>
						<view class="field">
							<text class="field__label">责任人现场签认 <text class="required">*</text></text>
							<view v-if="item.responsible_signature_file_id || item.signature_local_path" class="signature-preview">
								<image class="signature-preview__image" :src="item.signature_preview_url || item.signature_local_path || item.responsible_signature_file_id" mode="aspectFit" />
								<text v-if="!item.responsible_signature_file_id && item.signature_local_path" class="area-heading__hint">签名已暂存本机，恢复信号后自动同步上传</text>
								<button class="minor-button" type="button" @click="replaceSignature(item)">重新签名</button>
							</view>
							<view v-else>
								<StationSafetySignaturePad :ref="(value) => setSignatureRef(item.item_code, value)" @change="markDirty" />
								<button class="signature-button" :disabled="item.signature_uploading" type="button" @click="saveSignature(item)">
									{{ item.signature_uploading ? '签名保存中…' : '确认并保存签名（支持离线暂存）' }}
								</button>
							</view>
						</view>
					</view>
					</template>
					<text v-if="itemMessage(item)" class="item-error">{{ itemMessage(item) }}</text>
				</view>
			</view>

			<view v-show="currentStep === reviewStep" class="review-stack">
				<view class="review-card">
					<view :class="['overall-result', { 'overall-result--danger': abnormalCount }]">
						<text>整单结果</text>
						<text>{{ abnormalCount ? `有异常（${abnormalCount}项）` : '本次未记录异常' }}</text>
					</view>
					<view v-for="(area, areaIndex) in areas" :key="`review-${area.code}`" class="review-area">
						<text class="review-area__title">{{ area.label }}</text>
						<view v-for="item in area.items" :key="item.item_code" :class="['review-row', { 'review-row--danger': item.result_code === 'abnormal' }]">
							<text class="review-row__label">{{ item.item_label }}</text>
								<text class="review-row__result">{{ item.result_code === 'abnormal' ? '异常' : item.result_code === 'normal' ? '正常' : item.result_code === 'not_running' ? '未运行' : '未填' }}</text>
							<text class="review-row__meta">{{ uploadedPhotoCount(item) }} 张照片</text>
							<button v-if="itemMessage(item)" class="review-row__edit" type="button" @click="jumpTo(areaIndex)">去补充</button>
						</view>
					</view>
				</view>
				<view class="review-card">
					<view v-if="isCurrentTemplate || editMode" class="datetime-grid">
						<view class="field"><text class="field__label">结束日期</text><view class="picker-value">{{ endedDate || (editMode ? '原记录未填写' : today) }}</view></view>
						<view class="field"><text class="field__label">结束时间</text><view class="picker-value">{{ endedTime || (editMode ? '原记录未填写' : '提交时自动记录') }}</view></view>
					</view>
					<label class="field"><text class="field__label">巡检员</text><input v-model="inspectorName" class="input" :disabled="!editMode" maxlength="50" /></label>
					<label class="field"><text class="field__label">备注</text><textarea v-model="remark" class="textarea" maxlength="1000" placeholder="选填" /></label>
						<label v-if="editMode" class="field"><text class="field__label">修改原因</text><textarea v-model="revisionReason" class="textarea" maxlength="1000" placeholder="必填。原记录和原隐患保留，修改正常不会自动销号。" /></label>
				</view>
			</view>

				<view v-if="!submitted" class="footer-actions">
				<button class="footer-button footer-button--secondary" :disabled="saving" type="button" @click="previous">{{ currentStep === 0 ? '返回' : '上一步' }}</button>
				<button class="footer-button footer-button--primary" :disabled="saving" type="button" @click="next">{{ primaryText }}</button>
			</view>
			</template>
		</view>
	</StationSafetyInspectionShell>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { onBackPress } from '@dcloudio/uni-app'
import StationSafetyInspectionShell from './StationSafetyInspectionShell.vue'
import StationSafetyPhotoField from './StationSafetyPhotoField.vue'
import StationSafetySignaturePad from './StationSafetySignaturePad.vue'
import StationSafetyScanPointCard from './StationSafetyScanPointCard.vue'
import SafetyInspectionWorkflowEditor from '../safetyManagement/SafetyInspectionWorkflowEditor.vue'
import { getUser } from '@/services/auth'
import { isPdaAppMode } from '@/services/pda/entry'
import {
	getStationSafetyInspectionV1,
	getStationSafetyTemplateV1,
	listStationSafetyPointsV1,
	listStationSafetyHazardsV1,
	getStationSafetyHazardV1,
	submitStationSafetyInspectionV1,
	updateStationSafetyInspectionV1
} from '@/services/stationSafetyInspection'
import { resolveInspectionFileUrls, uploadStationSafetyImage } from '@/services/stationSafetyInspectionMedia'
import { persistLocalFileIfNative } from '@/services/stationSafetyOfflineMedia'
import { isItemCheckedIn } from '@/services/stationSafetyCheckinHelper'
import {
	findNextPendingPoint,
	matchPointByQrText,
	prefetchPointGuidePhotos,
	readCachedPoints,
	readCachedTemplate,
	writeCachedPoints,
	writeCachedTemplate
} from '@/services/stationSafetyPointCache'
import { usePdaStationSafetyScan } from '@/composables/pda/usePdaStationSafetyScan'

const props = defineProps({
	inspectionId: { type: String, default: '' },
	workflowId: { type: String, default: '' },
	initialPointToken: { type: String, default: '' }
})
const isPdaNative = isPdaAppMode()
const viewMode = ref('scan')
const points = ref([])
const guideUrlMap = ref({})
const activeScanCode = ref('')
const onlyPendingPoints = ref(false)
const networkOnline = ref(true)
const syncingUploads = ref(false)
let networkChangeHandler = null
const workflowMode = computed(() => Boolean(props.workflowId || submitted.value))
const workflowDirty = ref(false), workflowEditor = ref(null)
const editMode = computed(() => Boolean(props.inspectionId))
const loading = ref(true)
const loadError = ref('')
const template = ref({ station: {}, areas: [] })
const areas = ref([])
const currentStep = ref(0)
const saving = ref(false)
const inspectorName = ref('')
const remark = ref('')
const clientSubmissionId = ref('')
const inspectionDate = ref('')
const inspectionTime = ref('')
const pageOpenedAt = Date.now()
const automaticStartedAt = ref(pageOpenedAt), automaticEndedAt = ref(0)
const startedDate = ref(''); const startedTime = ref(''); const endedDate = ref(''); const endedTime = ref(''); const weather = ref('')
const revisionReason = ref(''); const sourceRevision = ref(1)
const savedId = ref(''); const savedDate = ref(''); const dailyNavigationError = ref('')
const isCurrentTemplate = computed(() => Number(template.value.template_version) >= 3)
const hazardReferenceOptions = [{ value: 'new', label: '首次发现新问题' }, { value: 'linked', label: '未关闭隐患再次发现' }, { value: 'recurrence', label: '已关闭隐患再次发生' }]
const dirty = ref(false)
const draftError = ref('')
const submitted = ref(false)
const signatureRefs = new Map()
const uploadTasks = new Map()
let draftTimer = null
let allowNextBack = false

const today = formatDate(new Date(pageOpenedAt))
const totalItems = computed(() => areas.value.reduce((sum, area) => sum + area.items.length, 0))
const reviewStep = computed(() => areas.value.length)
const flatItems = computed(() => areas.value.flatMap((area) => area.items))
const completedItems = computed(() => flatItems.value.filter((item) => !itemMessage(item)).length)
const readyOfflineItems = computed(() => flatItems.value.filter((item) => isPointReadyOffline(item.item_code)).length)
const abnormalCount = computed(() => flatItems.value.filter((item) => item.result_code === 'abnormal').length)
const pendingUploadCount = computed(() =>
	flatItems.value.reduce((sum, item) => {
		const photoPending = (item.photos || []).filter((photo) => photo.localPath && !photo.fileId).length
		const sigPending = item.signature_local_path && !item.responsible_signature_file_id ? 1 : 0
		return sum + photoPending + sigPending
	}, 0)
)
const pointsByCode = computed(() => new Map(points.value.map((pt) => [pt.item_code, pt])))
const itemsByCode = computed(() => new Map(flatItems.value.map((item) => [item.item_code, item])))
const activeScanPoint = computed(() => (activeScanCode.value ? pointsByCode.value.get(activeScanCode.value) || null : null))
const activeScanItem = computed(() => (activeScanCode.value ? itemsByCode.value.get(activeScanCode.value) || null : null))
const nextPendingPoint = computed(() => findNextPendingPoint(points.value, (code) => isPointReadyOffline(code)))
const visibleRoutePoints = computed(() =>
	onlyPendingPoints.value ? points.value.filter((pt) => !isPointReadyOffline(pt.item_code)) : points.value
)
const primaryText = computed(() => saving.value ? '正在保存…' : currentStep.value === reviewStep.value ? (editMode.value ? '保存修改' : '保存36项，继续七类核对') : '下一步')
const draftKey = computed(() => `station-safety-draft-v1:${getUser()?._id || 'anonymous'}:${props.inspectionId || 'new'}`)

function pad2(value) { return String(Math.max(Number(value) || 0, 0)).padStart(2, '0') }
function pointLabelOf(itemCode) {
	const pt = pointsByCode.value.get(itemCode)
	return pt ? `${pad2(pt.point_no)}号(${pt.zone_code})` : ''
}
function isPointDone(itemCode) {
	const item = itemsByCode.value.get(itemCode)
	return item ? !itemMessage(item) : false
}
function hasPointLocalPending(itemCode) {
	const item = itemsByCode.value.get(itemCode)
	return Boolean(item && ((item.photos || []).some((photo) => photo.localPath && !photo.fileId) || (item.signature_local_path && !item.responsible_signature_file_id)))
}
function isPointReadyOffline(itemCode) {
	const item = itemsByCode.value.get(itemCode)
	if (!item || !isItemCheckedIn(item) || !item.result_code || !(item.photos || []).length) return false
	if (item.result_code === 'not_running' && !String(item.not_running_reason || '').trim()) return false
	if (item.result_code === 'abnormal') {
		return Boolean(
			String(item.issue_note || '').trim() &&
			['general', 'major'].includes(item.hazard_level) &&
			String(item.responsible_name || '').trim() &&
			String(item.planned_measure || '').trim() &&
			item.planned_complete_date &&
			(item.responsible_signature_file_id || item.signature_local_path)
		)
	}
	return true
}
function routePointStateLabel(itemCode) {
	if (isPointDone(itemCode)) return '已完成'
	if (isPointReadyOffline(itemCode) && hasPointLocalPending(itemCode)) return '已存本机'
	const item = itemsByCode.value.get(itemCode)
	if (item && (item.result_code || (item.photos || []).length)) return '待补充'
	return '待扫码'
}

function pad(value) { return String(value).padStart(2, '0') }
function formatDate(date) { return new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 10) }
function formatTime(date) { return new Date(date.getTime() + 8 * 3600000).toISOString().slice(11, 16) }
function generateId() { return `station_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}` }
function showAutomaticTimes() {
	startedDate.value = automaticStartedAt.value ? formatDate(new Date(automaticStartedAt.value)) : ''
	startedTime.value = automaticStartedAt.value ? formatTime(new Date(automaticStartedAt.value)) : ''
	endedDate.value = formatDate(new Date(automaticEndedAt.value || Date.now()))
	endedTime.value = automaticEndedAt.value ? formatTime(new Date(automaticEndedAt.value)) : ''
}
function referenceIndex(item) { return Math.max(0, hazardReferenceOptions.findIndex((option) => option.value === item.hazard_reference_mode)) }
function setReferenceMode(item, index) {
	item.hazard_reference_mode = hazardReferenceOptions[Number(index)]?.value || 'new'
	item.linked_hazard_id = ''; item.recurrence_of = ''; item.hazard_reference_label = ''; item.hazard_candidates = []
}
async function searchReferenceHazards(item) {
	item.reference_loading = true
	try {
		const result = await listStationSafetyHazardsV1({ status: item.hazard_reference_mode === 'recurrence' ? 'closed' : 'open', keyword: item.hazard_search, page: 1, pageSize: 50 })
		if (result?.code !== 0) throw new Error(result?.msg || '查询失败')
		item.hazard_candidates = (result.data || []).map((row) => ({ ...row, display_label: `${row.hazard_no} · ${row.issue_note}` }))
		if (!item.hazard_candidates.length) uni.showToast({ title: '没有符合条件的隐患', icon: 'none' })
		else if (result.paging?.hasMore) uni.showToast({ title: '结果较多，请按编号缩小搜索范围', icon: 'none' })
	} catch (error) { uni.showToast({ title: error?.message || '查询失败', icon: 'none' }) }
	finally { item.reference_loading = false }
}
async function chooseReferenceHazard(item, index) {
	const selected = item.hazard_candidates[Number(index)]
	if (!selected) return
	try {
		const result = await getStationSafetyHazardV1(selected._id)
		if (result?.code !== 0) throw new Error(result?.msg || '隐患加载失败')
		const row = result.data
		item.linked_hazard_id = item.hazard_reference_mode === 'linked' ? row._id : ''
		item.recurrence_of = item.hazard_reference_mode === 'recurrence' ? row._id : ''
		item.hazard_reference_label = `${row.hazard_no} · ${row.issue_note}`
		if (!item.responsible_name) item.responsible_name = row.responsible_name || ''
		if (!item.planned_measure) item.planned_measure = row.planned_measure || ''
		if (!item.planned_complete_date && item.hazard_reference_mode === 'linked') item.planned_complete_date = row.planned_complete_date || ''
	} catch (error) { uni.showToast({ title: error?.message || '隐患加载失败', icon: 'none' }) }
}

function makeAreas(templateData) {
	return (templateData.areas || []).map((area) => ({
		code: area.code,
		label: area.label,
		items: (area.items || []).map((item) => ({
			item_code: item.code,
			item_label: item.label,
				category_code: item.category_code || '', category_label: item.category_label || '',
				allow_not_running: (item.options || []).some((entry) => entry.code === 'not_running'),
				not_running_reason: '', linked_hazard_id: '', recurrence_of: '', report: null, on_site_rectification: null,
				hazard_reference_mode: 'new', hazard_search: '', hazard_candidates: [], hazard_reference_label: '', reference_loading: false,
			result_code: '',
			issue_note: '',
			hazard_level: 'general',
			responsible_name: '',
			planned_measure: '',
			planned_complete_date: '',
			responsible_signature_file_id: '',
			signature_local_path: '',
			signature_upload_state: '',
			signature_preview_url: '',
			signature_uploading: false,
			point_no: 0,
			point_zone_code: '',
			entry_method: '',
			scanned_at: 0,
			manual_fallback_reason: '',
			photo_watermarks: [],
			photos: []
		}))
	}))
}

function uploadedPhotoCount(item) { return (item.photos || []).filter((photo) => String(photo.fileId || '').startsWith('cloud://')).length }
function hasPendingUploads(item) { return (item.photos || []).some((photo) => photo.uploading || (photo.localPath && !photo.fileId) || photo.uploadState === 'failed') }

function itemMessage(item) {
	if (!editMode.value && !['pda_scan', 'camera_scan', 'manual_fallback'].includes(item.entry_method)) {
		return '请先现场扫点位二维码打卡（如标牌损坏请选择标牌异常补录）'
	}
	if (item.entry_method === 'manual_fallback' && !String(item.manual_fallback_reason || '').trim()) return '请填写标牌异常手动补录原因'
	if (!item.result_code) return '请选择检查结果'
	if (!(item.photos || []).length) return '至少需要 1 张现场照片'
	if (hasPendingUploads(item) || uploadedPhotoCount(item) !== item.photos.length) return '照片已存本机，等待联网同步上传'
	if (item.result_code === 'not_running' && !String(item.not_running_reason || '').trim()) return '请填写未运行原因'
	if (item.result_code === 'abnormal') {
		if (item.hazard_reference_mode === 'linked' && !item.linked_hazard_id) return '请选择实际对应的未关闭隐患'
		if (item.hazard_reference_mode === 'recurrence' && !item.recurrence_of) return '请选择实际对应的已关闭隐患'
		if (!String(item.issue_note || '').trim()) return '请填写隐患描述'
		if (!['general', 'major'].includes(item.hazard_level)) return '请选择隐患等级'
		if (!String(item.responsible_name || '').trim()) return '请填写整改责任人'
		if (!String(item.planned_measure || '').trim()) return '请填写计划整改措施'
		if (!item.planned_complete_date) return '请选择计划完成日期'
		if (!item.responsible_signature_file_id && item.signature_local_path) return '责任人手写签名已存本机，等待联网同步上传'
		if (!item.responsible_signature_file_id) return '请上传责任人手写签名'
	}
	return ''
}

function areaCompletedCount(area) { return area.items.filter((item) => !itemMessage(item)).length }
function areaComplete(area) { return areaCompletedCount(area) === area.items.length }
function markDirty() { dirty.value = true }

function selectResult(item, result) {
	item.result_code = result
	if (result !== 'abnormal') {
		item.issue_note = ''
		item.hazard_level = 'general'
		item.responsible_name = ''
		item.planned_measure = ''
		item.planned_complete_date = ''
		item.responsible_signature_file_id = ''
		item.signature_local_path = ''
		item.signature_upload_state = ''
		item.signature_preview_url = ''
		item.report = null; item.on_site_rectification = null
	}
	markDirty()
}

function enableManualFallbackForItem(item) {
	const pt = pointsByCode.value.get(item.item_code)
	if (pt) {
		item.point_no = Number(pt.point_no || 0)
		item.point_zone_code = pt.zone_code || ''
	}
	item.entry_method = 'manual_fallback'
	item.scanned_at = Date.now()
	markDirty()
	saveDraft()
}

function setSignatureRef(code, value) { if (value) signatureRefs.set(code, value); else signatureRefs.delete(code) }
function replaceSignature(item) {
	item.responsible_signature_file_id = ''
	item.signature_local_path = ''
	item.signature_upload_state = ''
	item.signature_preview_url = ''
	markDirty()
}

async function uploadPendingSignature(item) {
	if (!item.signature_local_path || item.responsible_signature_file_id || item.signature_uploading) return
	item.signature_uploading = true
	try {
		const fileId = await uploadStationSafetyImage({
			filePath: item.signature_local_path,
			submissionId: clientSubmissionId.value,
			scope: `signature-${item.item_code}`
		})
		item.responsible_signature_file_id = fileId
		item.signature_local_path = ''
		item.signature_upload_state = 'uploaded'
		saveDraft()
	} catch (_) {
		item.signature_upload_state = 'queued'
	} finally {
		item.signature_uploading = false
	}
}

async function saveSignature(item) {
	const signature = signatureRefs.get(item.item_code)
	if (!signature?.hasInk) return uni.showToast({ title: '请先手写签名', icon: 'none' })
	item.signature_uploading = true
	try {
		const rawPath = await signature.exportFile()
		const persistedPath = await persistLocalFileIfNative(rawPath)
		item.signature_local_path = persistedPath
		item.signature_preview_url = persistedPath
		item.signature_upload_state = 'queued'
		markDirty()
		saveDraft()
		if (networkOnline.value) {
			try {
				const fileId = await uploadStationSafetyImage({
					filePath: persistedPath,
					submissionId: clientSubmissionId.value,
					scope: `signature-${item.item_code}`
				})
				item.responsible_signature_file_id = fileId
				item.signature_local_path = ''
				item.signature_upload_state = 'uploaded'
				saveDraft()
				uni.showToast({ title: '签名已保存并上传', icon: 'success' })
			} catch (_) {
				uni.showToast({ title: '签名已暂存本机，联网后自动同步', icon: 'none' })
			}
		} else {
			uni.showToast({ title: '签名已暂存本机，恢复信号自动上传', icon: 'none' })
		}
	} catch (error) {
		uni.showToast({ title: error?.message || '签名保存失败', icon: 'none' })
	} finally { item.signature_uploading = false }
}

function updatePhotos(item, photos) {
	item.photos = Array.isArray(photos) ? photos : []
	markDirty()
	drainUploads(item)
}

async function drainUploads(item, options = {}) {
	if (uploadTasks.has(item.item_code)) return uploadTasks.get(item.item_code)
	const task = (async () => {
		while (true) {
			const index = (item.photos || []).findIndex((photo) => photo.localPath && !photo.fileId && !photo.uploading && (options.includeFailed || photo.uploadState !== 'failed'))
			if (index < 0) break
			const photo = item.photos[index]
			if (!networkOnline.value && !options.force) {
				photo.uploadState = 'queued'
				break
			}
			photo.uploading = true; photo.uploadState = 'uploading'; photo.errorMessage = ''
			try {
				photo.fileId = await uploadStationSafetyImage({ filePath: photo.localPath, submissionId: clientSubmissionId.value, scope: item.item_code, index })
				photo.previewUrl = photo.previewUrl || photo.localPath
				photo.localPath = ''
				photo.uploading = false; photo.uploadState = 'uploaded'
			} catch (error) {
				photo.uploading = false
				photo.uploadState = networkOnline.value ? 'failed' : 'queued'
				photo.errorMessage = error?.message || '暂存本机，待联网上传'
				if (!networkOnline.value) break
			}
			areas.value = areas.value.slice()
			saveDraft()
		}
	})()
	uploadTasks.set(item.item_code, task)
	try { await task } finally { uploadTasks.delete(item.item_code) }
}

async function syncAllPendingUploads() {
	if (syncingUploads.value) return
	syncingUploads.value = true
	try {
		for (const item of flatItems.value) {
			const hasPendingPhoto = (item.photos || []).some((photo) => photo.localPath && !photo.fileId)
			if (hasPendingPhoto) await drainUploads(item, { includeFailed: true, force: true })
			if (item.signature_local_path && !item.responsible_signature_file_id) {
				await uploadPendingSignature(item)
			}
		}
		saveDraft()
		if (pendingUploadCount.value === 0) {
			uni.showToast({ title: '所有本机照片与签名已同步云端', icon: 'success' })
		}
	} finally {
		syncingUploads.value = false
	}
}

function handleQrScanned(rawText, method = 'pda_scan') {
	if (editMode.value || workflowMode.value) return
	const matched = matchPointByQrText(points.value, rawText)
	if (!matched.ok) {
		uni.showToast({ title: matched.msg || '未识别到有效点位码', icon: 'none' })
		return
	}
	const pt = matched.point
	const item = itemsByCode.value.get(pt.item_code)
	if (!item) return
	item.point_no = Number(pt.point_no || 0)
	item.point_zone_code = pt.zone_code || ''
	item.entry_method = method
	item.scanned_at = Date.now()
	item.manual_fallback_reason = ''
	activeScanCode.value = pt.item_code
	viewMode.value = 'scan'
	markDirty()
	saveDraft()
	uni.showToast({ title: `已定位 ${pad2(pt.point_no)}号 · ${pt.zone_code}`, icon: 'none' })
}

function triggerCameraScan() {
	uni.scanCode({
		scanType: ['qrCode'],
		success: (res) => handleQrScanned(res?.result || '', 'camera_scan'),
		fail: (err) => {
			if (String(err?.errMsg || '').toLowerCase().includes('cancel')) return
			uni.showToast({ title: '扫码未识别，请对准点位二维码重试', icon: 'none' })
		}
	})
}

function tapRoutePoint(pt) {
	const item = itemsByCode.value.get(pt.item_code)
	if (!item) return
	if (item.entry_method === 'pda_scan' || item.entry_method === 'camera_scan' || item.entry_method === 'manual_fallback') {
		activeScanCode.value = pt.item_code
		return
	}
	uni.showModal({
		title: `${pad2(pt.point_no)}号 · ${pt.zone_code}`,
		content: `正常请直接按 PDA 侧键扫描现场标牌。\n如现场标牌损坏或被遮挡无法识别，可选择“标牌异常补录”。`,
		confirmText: '标牌异常补录',
		cancelText: '去扫标牌',
		success: (res) => {
			if (!res.confirm) return
			item.point_no = Number(pt.point_no || 0)
			item.point_zone_code = pt.zone_code || ''
			item.entry_method = 'manual_fallback'
			item.scanned_at = Date.now()
			activeScanCode.value = pt.item_code
			markDirty()
			saveDraft()
		}
	})
}

function updateFallbackReason(item, value) {
	item.manual_fallback_reason = String(value || '')
	markDirty()
}

function updateNotRunningReason(item, value) {
	item.not_running_reason = String(value || '')
	markDirty()
}

function finishActiveScanPoint() {
	const item = activeScanItem.value
	if (!item) return
	if (!isPointReadyOffline(item.item_code)) {
		const msg = itemMessage(item) || '请先选定结果并现场拍照'
		uni.showToast({ title: msg, icon: 'none' })
		return
	}
	saveDraft()
	drainUploads(item)
	activeScanCode.value = ''
	if (nextPendingPoint.value) {
		uni.showToast({ title: `本点已存，下一站 ${pad2(nextPendingPoint.value.point_no)}号`, icon: 'none' })
	} else {
		uni.showToast({ title: '36个点位已全部打卡完成！', icon: 'success' })
	}
}

async function goReviewFromScan() {
	if (pendingUploadCount.value > 0 && networkOnline.value) {
		await syncAllPendingUploads()
	}
	viewMode.value = 'form'
	currentStep.value = reviewStep.value
}

const { scannerReady, activate: activateScanner, deactivate: deactivateScanner } = usePdaStationSafetyScan({
	onScan: (rawText) => handleQrScanned(rawText, 'pda_scan')
})

function setupNetworkWatcher() {
	if (networkChangeHandler || typeof uni === 'undefined') return
	if (typeof uni.getNetworkType === 'function') {
		uni.getNetworkType({
			success: (res) => { networkOnline.value = res?.networkType !== 'none' }
		})
	}
	if (typeof uni.onNetworkStatusChange === 'function') {
		networkChangeHandler = (res) => {
			const connected = Boolean(res?.isConnected)
			networkOnline.value = connected
			if (connected && pendingUploadCount.value > 0) {
				void syncAllPendingUploads()
			}
		}
		uni.onNetworkStatusChange(networkChangeHandler)
	}
}

function teardownNetworkWatcher() {
	if (!networkChangeHandler || typeof uni === 'undefined') return
	if (typeof uni.offNetworkStatusChange === 'function') {
		try { uni.offNetworkStatusChange(networkChangeHandler) } catch (_) {}
	}
	networkChangeHandler = null
}

function retryPhoto(item, index) {
	const photo = item.photos?.[index]
	if (!photo?.localPath || photo.fileId) return
	photo.uploadState = 'pending'; photo.errorMessage = ''
	drainUploads(item)
}

function hydrateRecord(record) {
	const storedByCode = new Map((record.items || []).map((item) => [item.item_code, item]))
	areas.value = makeAreas(template.value).map((area) => ({
		...area,
		items: area.items.map((item) => {
			const stored = storedByCode.get(item.item_code) || {}
			const previousReference = (record.source_revisions || []).slice().reverse().flatMap((entry) => entry.snapshot?.items || []).find((entry) => entry.item_code === item.item_code && (entry.linked_hazard_id || entry.recurrence_of)) || {}
			const linkedId = stored.linked_hazard_id || previousReference.linked_hazard_id || ''
			const recurrenceId = stored.recurrence_of || previousReference.recurrence_of || ''
			return {
				...item,
				result_code: stored.result_code || '',
				not_running_reason: stored.not_running_reason || '',
				linked_hazard_id: linkedId, recurrence_of: recurrenceId,
				hazard_reference_mode: linkedId ? 'linked' : recurrenceId ? 'recurrence' : 'new',
				hazard_reference_label: linkedId || recurrenceId,
				report: stored.report || null, on_site_rectification: stored.on_site_rectification || null,
				issue_note: stored.issue_note || '',
				hazard_level: stored.hazard_level || 'general',
				responsible_name: stored.responsible_name || '',
				planned_measure: stored.planned_measure || '',
				planned_complete_date: stored.planned_complete_date || '',
				responsible_signature_file_id: stored.responsible_signature_file_id || '',
				point_no: Number(stored.point_no || 0),
				point_zone_code: stored.point_zone_code || '',
				entry_method: stored.entry_method || '',
				scanned_at: Number(stored.scanned_at || 0),
				manual_fallback_reason: stored.manual_fallback_reason || '',
				photo_watermarks: Array.isArray(stored.photo_watermarks) ? stored.photo_watermarks.slice() : [],
				photos: (stored.photo_file_ids || []).map((fileId, idx) => ({
					fileId,
					localPath: '',
					previewUrl: fileId,
					watermarkText: Array.isArray(stored.photo_watermarks) ? (stored.photo_watermarks[idx] || '') : '',
					uploading: false,
					uploadState: 'uploaded',
					errorMessage: ''
				}))
			}
		})
	}))
	inspectorName.value = record.inspector_name || ''
	remark.value = record.remark || ''
	const date = new Date(Number(record.inspection_at || Date.now()))
	inspectionDate.value = formatDate(date)
	inspectionTime.value = formatTime(date)
	sourceRevision.value = Number(record.revision || 1)
	weather.value = record.weather || ''
	automaticStartedAt.value = Number(record.started_at || 0)
	automaticEndedAt.value = Number(record.ended_at || 0)
	showAutomaticTimes()
	if (!automaticEndedAt.value) endedDate.value = ''
}

async function resolvePreviews() {
	const ids = []
	for (const item of flatItems.value) {
		for (const photo of item.photos || []) if (photo.fileId) ids.push(photo.fileId)
		if (item.responsible_signature_file_id) ids.push(item.responsible_signature_file_id)
	}
	const map = await resolveInspectionFileUrls(ids)
	for (const item of flatItems.value) {
		item.photos = item.photos.map((photo) => ({ ...photo, previewUrl: map[photo.fileId] || photo.previewUrl }))
		item.signature_preview_url = map[item.responsible_signature_file_id] || item.signature_preview_url
	}
}

function restoreDraft() {
	if (editMode.value) return false
	try {
		const draft = uni.getStorageSync(draftKey.value)
		if (!draft || draft.template_code !== template.value.template_code || Number(draft.template_version) !== Number(template.value.template_version)) return false
		const savedByCode = new Map((draft.items || []).map((item) => [item.item_code, item]))
		for (const item of flatItems.value) {
			const saved = savedByCode.get(item.item_code)
			if (!saved) continue
			Object.assign(item, saved, {
				signature_uploading: false,
				signature_upload_state: saved.signature_upload_state === 'uploading' ? 'queued' : (saved.signature_upload_state || ''),
				photos: (saved.photos || []).map((photo) => ({
					...photo,
					uploading: false,
					uploadState: photo.uploadState === 'uploading' ? 'queued' : (photo.uploadState || (photo.fileId ? 'uploaded' : 'queued'))
				}))
			})
		}
		clientSubmissionId.value = draft.client_submission_id || clientSubmissionId.value
		remark.value = draft.remark || ''
		automaticStartedAt.value = Number(draft.automatic_started_at) || Date.parse(`${draft.started_date}T${draft.started_time}:00+08:00`) || pageOpenedAt
		automaticEndedAt.value = Number(draft.automatic_ended_at) || Date.parse(`${draft.ended_date}T${draft.ended_time}:00+08:00`) || 0
		showAutomaticTimes(); weather.value = draft.weather || ''
		currentStep.value = Math.min(Math.max(Number(draft.current_step || 0), 0), reviewStep.value)
		return true
	} catch (_) { return false }
}

function saveDraft() {
	clearTimeout(draftTimer)
	if (editMode.value || submitted.value || !template.value.template_code) return false
	try {
		uni.setStorageSync(draftKey.value, {
			template_code: template.value.template_code,
			template_version: template.value.template_version,
			client_submission_id: clientSubmissionId.value,
			remark: remark.value,
			automatic_started_at: automaticStartedAt.value, automatic_ended_at: automaticEndedAt.value, weather: weather.value,
			current_step: currentStep.value,
			items: flatItems.value.map((item) => ({
				item_code: item.item_code,
				result_code: item.result_code,
				not_running_reason: item.not_running_reason, linked_hazard_id: item.linked_hazard_id, recurrence_of: item.recurrence_of,
				hazard_reference_mode: item.hazard_reference_mode, hazard_reference_label: item.hazard_reference_label,
				report: item.report, on_site_rectification: item.on_site_rectification,
				issue_note: item.issue_note,
				hazard_level: item.hazard_level,
				responsible_name: item.responsible_name,
				planned_measure: item.planned_measure,
				planned_complete_date: item.planned_complete_date,
				responsible_signature_file_id: item.responsible_signature_file_id,
				signature_local_path: item.signature_local_path || '',
				signature_upload_state: item.signature_upload_state || '',
				signature_preview_url: item.signature_preview_url,
				point_no: item.point_no || 0,
				point_zone_code: item.point_zone_code || '',
				entry_method: item.entry_method || '',
				scanned_at: item.scanned_at || 0,
				manual_fallback_reason: item.manual_fallback_reason || '',
				photo_watermarks: item.photo_watermarks || [],
				photos: item.photos
			})),
			saved_at: Date.now()
		})
		draftError.value = ''
		return true
	} catch (_) {
		draftError.value = '草稿未能保存到本机，请勿直接关闭页面；可重试或提交巡检。'
		return false
	}
}

async function load() {
	if (props.workflowId) { savedId.value=props.workflowId; loading.value=false; return }
	loading.value = true; loadError.value = ''
	try {
		const recordRes = editMode.value ? await getStationSafetyInspectionV1(props.inspectionId) : null
		if (recordRes && recordRes.code !== 0) throw new Error(recordRes.msg || '巡检单加载失败')
		let templateData = null
		let offlineTemplateFallback = false
		try {
			const templateRes = await getStationSafetyTemplateV1(recordRes ? { templateCode: recordRes.data.template_code, templateVersion: recordRes.data.template_version } : {})
			if (templateRes?.code !== 0) throw new Error(templateRes?.msg || '巡检模板加载失败')
			templateData = templateRes.data
			if (!editMode.value) writeCachedTemplate(templateData)
		} catch (tplErr) {
			if (!editMode.value) {
				templateData = readCachedTemplate()
				offlineTemplateFallback = Boolean(templateData)
			}
			if (!templateData) throw tplErr
		}
		template.value = templateData
		if (offlineTemplateFallback) uni.showToast({ title: '当前离线，已加载本机巡检模板', icon: 'none' })
		areas.value = makeAreas(template.value)
		const user = getUser() || {}
		inspectorName.value = user.nickname || user.username || ''
		clientSubmissionId.value = generateId()
		const now = new Date()
		inspectionDate.value = formatDate(now); inspectionTime.value = formatTime(now)
		showAutomaticTimes()
		if (recordRes) hydrateRecord(recordRes.data)
		else if (restoreDraft()) uni.showToast({ title: '已恢复未提交草稿', icon: 'none' })
		try {
			const pointsRes = await listStationSafetyPointsV1()
			if (pointsRes?.code === 0 && Array.isArray(pointsRes.data?.points) && pointsRes.data.points.length) {
				points.value = pointsRes.data.points
				writeCachedPoints(pointsRes.data)
			} else {
				const cached = readCachedPoints()
				if (cached?.points) points.value = cached.points
			}
		} catch (_) {
			const cached = readCachedPoints()
			if (cached?.points) points.value = cached.points
		}
		void prefetchPointGuidePhotos(points.value, {
			onResolved: (map) => {
				if (map && typeof map === 'object') {
					guideUrlMap.value = { ...guideUrlMap.value, ...map }
				}
			}
		}).then((map) => {
			if (map && typeof map === 'object') {
				guideUrlMap.value = { ...guideUrlMap.value, ...map }
			}
		}).catch(() => {})
		if (!editMode.value && props.initialPointToken && points.value.length) {
			handleQrScanned(`?pt=${encodeURIComponent(props.initialPointToken)}`, 'camera_scan')
		}
		await resolvePreviews()
		if (networkOnline.value && pendingUploadCount.value > 0) void syncAllPendingUploads()
		dirty.value = false
	} catch (error) { loadError.value = error?.message || '巡检表加载失败' }
	finally { loading.value = false }
}

function jumpTo(step) { currentStep.value = Math.min(Math.max(step, 0), reviewStep.value) }
function previous() {
	if (currentStep.value === 0) return handleBack().then((allowed) => { if (allowed !== false) uni.navigateBack() })
	currentStep.value -= 1
}

function firstInvalid() {
	for (let areaIndex = 0; areaIndex < areas.value.length; areaIndex += 1) {
		const item = areas.value[areaIndex].items.find((entry) => itemMessage(entry))
		if (item) return { areaIndex, item, message: itemMessage(item) }
	}
	return null
}

function buildItemPayload(item) {
	return {
		item_code: item.item_code,
		result_code: item.result_code,
		not_running_reason: item.not_running_reason,
		linked_hazard_id: item.linked_hazard_id, recurrence_of: item.recurrence_of,
		report: item.report, on_site_rectification: item.on_site_rectification,
		issue_note: item.issue_note,
		hazard_level: item.hazard_level,
		responsible_name: item.responsible_name,
		planned_measure: item.planned_measure,
		planned_complete_date: item.planned_complete_date,
		responsible_signature_file_id: item.responsible_signature_file_id,
		photo_file_ids: item.photos.map((photo) => photo.fileId).filter(Boolean),
		...(item.point_no ? { point_no: Number(item.point_no) } : {}),
		...(item.point_zone_code ? { point_zone_code: item.point_zone_code } : {}),
		...(item.entry_method ? { entry_method: item.entry_method } : {}),
		...(item.scanned_at ? { scanned_at: Number(item.scanned_at) } : {}),
		...(item.entry_method === 'manual_fallback' && item.manual_fallback_reason ? { manual_fallback_reason: item.manual_fallback_reason } : {}),
		...((item.photos || []).some((p) => p.watermarkText) ? { photo_watermarks: (item.photos || []).map((p) => String(p.watermarkText || '')).filter(Boolean) } : Array.isArray(item.photo_watermarks) && item.photo_watermarks.length ? { photo_watermarks: item.photo_watermarks } : {})
	}
}

function inspectionTimestamp() {
	const value = Date.parse(`${inspectionDate.value}T${inspectionTime.value}:00+08:00`)
	return Number.isFinite(value) ? value : Date.now()
}

async function submit() {
	if (submitted.value) return openSavedDaily()
	if (pendingUploadCount.value > 0) {
		await syncAllPendingUploads()
		if (pendingUploadCount.value > 0) {
			return uni.showToast({ title: `还有 ${pendingUploadCount.value} 张现场照片待联网上传，请到有信号处同步后提交`, icon: 'none' })
		}
	}
	const invalid = firstInvalid()
	if (invalid) { currentStep.value = invalid.areaIndex; return uni.showToast({ title: invalid.message, icon: 'none' }) }
	if (!String(inspectorName.value || '').trim()) return uni.showToast({ title: '巡检员姓名不能为空', icon: 'none' })
	if (editMode.value && !revisionReason.value.trim()) return uni.showToast({ title: '请填写修改原因', icon: 'none' })
	const includeActualMetadata = isCurrentTemplate.value || Boolean(automaticStartedAt.value && automaticEndedAt.value)
	if (includeActualMetadata) {
		const start = automaticStartedAt.value; const end = automaticEndedAt.value || (!editMode.value ? Date.now() : 0)
		if (!start || !end || !Number.isFinite(start) || !Number.isFinite(end) || end < start || end > Date.now() + 60000) return uni.showToast({ title: '自动记录的时间异常，请检查设备系统时间', icon: 'none' })
		if (!weather.value.trim()) return uni.showToast({ title: '请填写实际天气', icon: 'none' })
	}
	saving.value = true
	// Freeze the first valid submission time so a lost response can be retried idempotently.
	if (!editMode.value && !automaticEndedAt.value) { automaticEndedAt.value = Date.now(); showAutomaticTimes(); saveDraft() }
	try {
		const payload = {
			...(editMode.value ? { _id: props.inspectionId, inspection_at: inspectionTimestamp(), expected_revision: sourceRevision.value, revision_reason: revisionReason.value } : { client_submission_id: clientSubmissionId.value, require_point_checkin: true }),
			...(includeActualMetadata ? { started_at: automaticStartedAt.value, ended_at: automaticEndedAt.value, weather: weather.value } : {}),
			template_code: template.value.template_code,
			template_version: template.value.template_version,
			inspector_name: inspectorName.value,
			remark: remark.value,
			items: flatItems.value.map(buildItemPayload)
		}
		const res = editMode.value ? await updateStationSafetyInspectionV1(payload) : await submitStationSafetyInspectionV1(payload)
		if (res?.code !== 0) throw new Error(res?.msg || '保存失败')
		submitted.value = true; dirty.value = false
		savedId.value = res.data?._id || props.inspectionId; savedDate.value = res.data?.inspection_date || endedDate.value || inspectionDate.value
		if (!editMode.value) uni.removeStorageSync(draftKey.value)
		uni.showToast({ title: editMode.value ? '修改已保存' : '巡检单已提交', icon: 'success' })
		uni.pageScrollTo({ scrollTop: 0, duration: 0 })
	} catch (error) { uni.showToast({ title: error?.message || '保存失败', icon: 'none' }) }
	finally { saving.value = false }
}

function openSavedDaily() {
	dailyNavigationError.value = ''
	uni.redirectTo({ url: `/pages/safety-management/daily?date=${encodeURIComponent(savedDate.value)}`, fail: () => { dailyNavigationError.value = '日管控入口暂时未打开，可重试；已保存的巡检单不受影响。' } })
}
function openSavedRecord() { uni.navigateTo({ url: `/pages/station-safety-inspection/detail?id=${encodeURIComponent(savedId.value || props.workflowId)}` }) }

async function next() {
	if (saving.value) return
	if (currentStep.value < reviewStep.value) {
		const area = areas.value[currentStep.value]
		const invalid = area.items.find((item) => itemMessage(item))
		if (invalid) return uni.showToast({ title: itemMessage(invalid), icon: 'none' })
		currentStep.value += 1; return
	}
	await submit()
}

async function handleBack() {
	if (workflowMode.value && workflowDirty.value) {
		return new Promise(resolve => uni.showModal({ title: '七类核对尚未保存', content: '原36项已保存；此处未保存的编辑退出后不会保留。请先暂存，或确认退出。', success: result => { allowNextBack=Boolean(result.confirm); resolve(Boolean(result.confirm)) }, fail: () => resolve(false) }))
	}
	if (!dirty.value || submitted.value) { allowNextBack = true; return true }
	const draftSaved = !editMode.value && saveDraft()
	return new Promise((resolve) => {
		uni.showModal({
			title: '退出巡检',
			content: editMode.value ? '尚有修改未保存，确认退出吗？' : draftSaved ? '已自动保存草稿，下次可继续填写。确认退出吗？' : '草稿保存失败，退出会丢失尚未保存的填写内容。仍要退出吗？',
			success: (res) => { allowNextBack = Boolean(res.confirm); resolve(Boolean(res.confirm)) },
			fail: () => resolve(false)
		})
	})
}

watch([areas, remark, currentStep, startedDate, startedTime, endedDate, endedTime, weather, revisionReason], () => {
	if (loading.value) return
	markDirty()
	clearTimeout(draftTimer)
	draftTimer = setTimeout(saveDraft, 400)
}, { deep: true })

onBackPress(() => {
	if (allowNextBack) { allowNextBack = false; return false }
	handleBack().then((allowed) => { if (allowed) uni.navigateBack() })
	return true
})
onMounted(() => {
	setupNetworkWatcher()
	load()
})
onBeforeUnmount(() => { clearTimeout(draftTimer); saveDraft(); teardownNetworkWatcher(); void deactivateScanner() })
defineExpose({ activate: activateScanner, deactivate: deactivateScanner })
</script>

<style scoped>
.form-stack, .review-stack { display: flex; flex-direction: column; gap: 20rpx; }
.state-card, .overview-card, .area-heading, .item-card, .review-card { padding: 24rpx; border: 1rpx solid #d9e2ec; border-radius: 22rpx; background: #fff; box-shadow: 0 8rpx 20rpx rgba(15,23,42,.04); }
.state-card--error { color: #b91c1c; }
.overview-card { display: flex; flex-direction: column; gap: 14rpx; padding: 18rpx 20rpx; }
.overview-card__top { display: flex; align-items: center; justify-content: space-between; gap: 16rpx; }
.overview-card__station { flex: 1; min-width: 0; }
.overview-card__label, .overview-card__value, .overview-card__meta { display: block; }
.overview-card__label { color: #64748b; font-size: 21rpx; }
.overview-card__value { color: #102a43; font-size: 26rpx; font-weight: 800; line-height: 1.3; }
.overview-card__meta { margin-top: 2rpx; color: #64748b; font-size: 20rpx; }
.overview-card__meta-row { display: flex; align-items: center; gap: 12rpx; flex-wrap: nowrap; }
.overview-time-pill { flex: none; display: inline-flex; align-items: center; gap: 8rpx; padding: 8rpx 14rpx; border-radius: 12rpx; background: #f8fafc; border: 1rpx solid #e2e8f0; }
.overview-time-pill__label { color: #64748b; font-size: 20rpx; }
.overview-time-pill__val { color: #102a43; font-size: 22rpx; font-weight: 700; white-space: nowrap; }
.overview-weather-input { flex: 1; min-width: 0; height: 56rpx; padding: 0 14rpx; border: 1rpx solid #cbd5e1; border-radius: 12rpx; background: #fff; color: #102a43; font-size: 22rpx; box-sizing: border-box; }
.progress-badge { flex: none; padding: 8rpx 16rpx; color: #9a3412; border-radius: 18rpx; background: #ffedd5; font-size: 24rpx; font-weight: 800; }
.progress-badge--done { color: #047857; background: #d1fae5; }
.area-tabs { width: 100%; white-space: nowrap; }
.area-tabs__row { display: inline-flex; gap: 12rpx; padding-bottom: 4rpx; }
.area-tab { display: inline-flex; flex-direction: column; gap: 4rpx; min-width: 180rpx; padding: 16rpx 20rpx; color: #52667a; border: 1rpx solid #d9e2ec; border-radius: 18rpx; background: #fff; font-size: 24rpx; }
.area-tab--active { color: #9a3412; border-color: #fdba74; background: #fff7ed; }
.area-tab--done { color: #047857; border-color: #a7f3d0; }
.area-tab__count { font-size: 20rpx; opacity: .75; }
.area-section { display: flex; flex-direction: column; gap: 18rpx; }
.area-heading { display: flex; justify-content: space-between; align-items: center; }
.area-heading__title, .area-heading__hint { display: block; }
.area-heading__title { color: #102a43; font-size: 30rpx; font-weight: 900; }
.area-heading__hint { margin-top: 6rpx; color: #718096; font-size: 21rpx; }
.area-heading__progress { color: #9a3412; font-weight: 800; }
.item-card { transition: border-color .2s; }
.item-card--abnormal { border-color: #fecaca; background: #fffafa; }
.item-card__head { display: flex; align-items: flex-start; gap: 12rpx; }
.item-card__number { flex: none; width: 42rpx; height: 42rpx; line-height: 42rpx; text-align: center; color: #9a3412; border-radius: 50%; background: #ffedd5; font-size: 22rpx; font-weight: 800; }
.item-card__title { flex: 1; color: #243b53; font-size: 27rpx; font-weight: 800; line-height: 1.55; }
.item-card__state { flex: none; color: #b45309; font-size: 20rpx; }
.item-card__state--done { color: #047857; }
.result-options { display: grid; grid-template-columns: 1fr 1fr; gap: 14rpx; margin-top: 20rpx; }
.result-option { padding: 18rpx; text-align: center; color: #475569; border: 2rpx solid #cbd5e1; border-radius: 16rpx; background: #fff; font-size: 26rpx; font-weight: 700; }
.result-option--active { color: #047857; border-color: #10b981; background: #ecfdf5; }
.result-option--danger.result-option--active { color: #b91c1c; border-color: #ef4444; background: #fef2f2; }
.result-options--level { margin-top: 0; }
.field { display: block; margin-top: 20rpx; }
.field__label { display: block; margin-bottom: 10rpx; color: #334e68; font-size: 24rpx; font-weight: 700; }
.required { color: #dc2626; }
.input, .textarea, .picker-value { width: 100%; box-sizing: border-box; color: #102a43; border: 1rpx solid #bcccdc; border-radius: 14rpx; background: #fff; font-size: 25rpx; }
.input, .picker-value { min-height: 76rpx; padding: 0 18rpx; line-height: 76rpx; }
.textarea { min-height: 150rpx; padding: 16rpx 18rpx; line-height: 1.55; }
.hazard-fields { margin-top: 22rpx; padding: 20rpx; border-radius: 18rpx; background: #fff1f2; }
.hazard-fields__title { color: #9f1239; font-size: 25rpx; font-weight: 900; }
.signature-preview { padding: 12rpx; border: 1rpx solid #d9e2ec; border-radius: 16rpx; background: #fff; }
.signature-preview__image { width: 100%; height: 200rpx; }
.signature-button, .minor-button { margin: 14rpx 0 0; padding: 0 18rpx; min-height: 68rpx; color: #9a3412; border: 1rpx solid #fdba74; border-radius: 14rpx; background: #fff7ed; font-size: 23rpx; }
.signature-button::after, .minor-button::after { border: 0; }
.item-error { display: block; margin-top: 16rpx; color: #b91c1c; font-size: 22rpx; }
.overall-result { display: flex; justify-content: space-between; padding: 20rpx; color: #047857; border-radius: 18rpx; background: #ecfdf5; font-size: 27rpx; font-weight: 900; }
.overall-result--danger { color: #b91c1c; background: #fef2f2; }
.review-area { margin-top: 22rpx; }
.review-area__title { color: #102a43; font-size: 27rpx; font-weight: 900; }
.review-row { display: grid; grid-template-columns: 1fr auto; gap: 6rpx 16rpx; margin-top: 12rpx; padding: 16rpx; border-radius: 14rpx; background: #f8fafc; }
.review-row--danger { background: #fff1f2; }
.review-row__label { color: #334e68; font-size: 23rpx; }
.review-row__result { color: #047857; font-weight: 800; }
.review-row--danger .review-row__result { color: #b91c1c; }
.review-row__meta { color: #64748b; font-size: 20rpx; }
.review-row__edit { grid-column: 2; grid-row: 2; margin: 0; padding: 0; color: #c2410c; background: transparent; font-size: 21rpx; line-height: 1.4; }
.review-row__edit::after { border: 0; }
.datetime-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16rpx; }
.footer-actions { position: sticky; bottom: 0; z-index: 4; display: grid; grid-template-columns: .8fr 1.2fr; gap: 14rpx; padding: 16rpx; border-radius: 20rpx; background: rgba(255,255,255,.96); box-shadow: 0 -8rpx 24rpx rgba(15,23,42,.08); }
.footer-button { margin: 0; min-height: 82rpx; border-radius: 16rpx; font-size: 27rpx; font-weight: 800; }
.footer-button::after { border: 0; }
.footer-button--secondary { color: #475569; background: #e2e8f0; }
.footer-button--primary { color: #fff; background: #c2410c; }
.mode-bar { display: flex; flex-direction: column; gap: 12rpx; }
.mode-switch { display: grid; grid-template-columns: 1fr 1fr; gap: 10rpx; padding: 8rpx; border-radius: 18rpx; background: #e2e8f0; }
.mode-switch__tab { padding: 14rpx 12rpx; text-align: center; border-radius: 14rpx; color: #475569; font-size: 24rpx; font-weight: 800; }
.mode-switch__tab--active { background: #fff; color: #c2410c; box-shadow: 0 4rpx 12rpx rgba(15,23,42,.08); }
.sync-strip { display: flex; align-items: center; justify-content: space-between; gap: 12rpx; padding: 12rpx 18rpx; border-radius: 14rpx; background: #ecfdf5; color: #047857; font-size: 21rpx; font-weight: 700; }
.sync-strip--offline { background: #fff7ed; color: #9a3412; border: 1rpx solid #fdba74; }
.sync-strip__text { flex: 1; line-height: 1.4; }
.sync-strip__btn { flex: none; margin: 0; padding: 0 18rpx; min-height: 52rpx; line-height: 52rpx; border-radius: 12rpx; background: #c2410c; color: #fff; font-size: 21rpx; font-weight: 800; }
.sync-strip__btn::after, .scan-btn::after, .review-go-btn::after { border: 0; }
.scan-workspace { display: flex; flex-direction: column; gap: 18rpx; }
.scan-hero, .point-route-card { padding: 22rpx; border: 1rpx solid #d9e2ec; border-radius: 22rpx; background: #fff; box-shadow: 0 8rpx 20rpx rgba(15,23,42,.04); }
.scan-hero__label { display: block; color: #64748b; font-size: 21rpx; font-weight: 700; }
.scan-hero__next { display: block; margin-top: 6rpx; color: #c2410c; font-size: 28rpx; font-weight: 900; }
.scan-hero__desc { display: block; margin-top: 6rpx; color: #102a43; font-size: 24rpx; font-weight: 700; line-height: 1.45; }
.scan-hero__loc { display: block; margin-top: 6rpx; color: #475569; font-size: 21rpx; }
.scan-hero__actions { display: flex; flex-direction: column; gap: 12rpx; margin-top: 18rpx; }
.scan-btn { width: 100%; min-height: 84rpx; line-height: 84rpx; border-radius: 16rpx; background: #c2410c; color: #fff; font-size: 26rpx; font-weight: 900; margin: 0; }
.review-go-btn { width: 100%; min-height: 76rpx; line-height: 76rpx; border-radius: 16rpx; background: #047857; color: #fff; font-size: 25rpx; font-weight: 800; margin: 0; }
.point-route-head { display: flex; align-items: center; justify-content: space-between; gap: 12rpx; }
.route-filter-toggle { color: #c2410c; font-size: 22rpx; font-weight: 800; }
.point-route-list { display: flex; flex-direction: column; gap: 10rpx; margin-top: 14rpx; }
.route-row { display: flex; align-items: center; gap: 14rpx; padding: 14rpx; border-radius: 14rpx; border: 1rpx solid #e2e8f0; background: #f8fafc; }
.route-row--done { background: #f0fdf4; border-color: #bbf7d0; }
.route-row--active { border-color: #c2410c; background: #fff7ed; }
.route-row__no { flex: none; width: 52rpx; height: 52rpx; line-height: 52rpx; text-align: center; border-radius: 12rpx; color: #fff; font-size: 23rpx; font-weight: 900; }
.route-row__body { flex: 1; min-width: 0; }
.route-row__title { display: block; color: #102a43; font-size: 23rpx; font-weight: 800; line-height: 1.4; }
.route-row__meta { display: block; margin-top: 4rpx; color: #64748b; font-size: 20rpx; }
.route-row__pill { flex: none; padding: 6rpx 12rpx; border-radius: 999rpx; font-size: 20rpx; font-weight: 700; background: #e2e8f0; color: #475569; }
.route-row__pill--done { background: #d1fae5; color: #047857; }
.route-row__pill--queued { background: #e0f2fe; color: #0369a1; }
.checkin-lock-box { margin-top: 16rpx; padding: 18rpx; border-radius: 16rpx; background: #fff7ed; border: 1rpx dashed #fb923c; }
.checkin-lock-box__text { display: block; color: #9a3412; font-size: 22rpx; line-height: 1.5; font-weight: 700; }
.checkin-lock-box__actions { display: flex; gap: 14rpx; margin-top: 10rpx; }

/* H5 mobile layout; keep desktop and native layouts intact. */
/* #ifdef H5 */
@media (max-width: 767px) {
 .datetime-grid { grid-template-columns:minmax(0,1fr); min-width:0; }
}
/* #endif */
</style>
