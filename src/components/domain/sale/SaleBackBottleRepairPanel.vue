<template>
	<view class="repair-panel">
		<view class="repair-panel__head">
			<view class="repair-panel__title-wrap">
				<text class="repair-panel__title">回瓶替换修复工具</text>
				<text class="repair-panel__subtitle">原子事务替换单只误录回瓶 · 幂等防重 · 全量跨表回读</text>
			</view>
			<AppButton size="sm" kind="ghost" @click="expanded = !expanded">
				{{ expanded ? '收起工具' : '展开修复' }}
			</AppButton>
		</view>

		<view v-if="expanded" class="repair-panel__body">
			<view v-if="lockedMessage" class="repair-alert repair-alert--error">
				<text class="repair-alert__text">{{ lockedMessage }}</text>
			</view>
			<view class="repair-panel__chips" v-if="backBottleNos.length">
				<text class="repair-panel__chip-label">快捷点选本单回瓶：</text>
				<view class="repair-panel__chip-list">
					<text
						v-for="bno in backBottleNos"
						:key="bno"
						class="repair-panel__chip"
						:class="{ 'repair-panel__chip--active': oldBottleNo === bno }"
						@click="onSelectOldBottle(bno)"
					>
						{{ bno }}
					</text>
				</view>
			</view>

			<view class="repair-panel__form">
				<view class="repair-field">
					<text class="repair-field__label">原回瓶号（误录）</text>
					<input
						v-model="oldBottleNo"
						class="repair-field__input"
						placeholder="如 Y041"
						@input="onFormInput"
					/>
				</view>
				<view class="repair-field">
					<text class="repair-field__label">新回瓶号（正确）</text>
					<input
						v-model="newBottleNo"
						class="repair-field__input"
						placeholder="如 Y140"
						@input="onFormInput"
					/>
				</view>
				<view class="repair-field repair-field--wide">
					<text class="repair-field__label">修正说明（选填）</text>
					<input
						v-model="reason"
						class="repair-field__input"
						placeholder="如：核实底单原录 Y041 实为 Y140"
					/>
				</view>
			</view>

			<view class="repair-panel__actions">
				<AppButton size="sm" kind="neutral" :disabled="Boolean(lockedMessage)" :loading="previewLoading" @click="onPreview">
					核查预览
				</AppButton>
				<AppButton
					v-if="canApply"
					size="sm"
					kind="primary"
					:disabled="!canSubmitApply"
					:loading="applyLoading"
					@click="onApply"
				>
					确认原子修正并回读
				</AppButton>
			</view>

			<view v-if="errorMsg" class="repair-alert repair-alert--error">
				<text class="repair-alert__text">{{ errorMsg }}</text>
			</view>

			<view v-if="preview" class="repair-card">
				<view class="repair-card__head">
					<text class="repair-card__title">跨表核查预览结果</text>
					<text class="repair-badge" :class="preview.can_apply ? 'repair-badge--ok' : 'repair-badge--warn'">
						{{ preview.can_apply ? '核查通过，可提交' : '存在阻断项' }}
					</text>
				</view>

				<view v-if="preview.issues && preview.issues.length" class="repair-issues">
					<text v-for="(item, idx) in preview.issues" :key="idx" class="repair-issues__item">
						· {{ item }}
					</text>
				</view>

				<view v-if="preview.summary" class="repair-grid">
					<view class="repair-kv">
						<text class="repair-kv__k">回瓶明细变更</text>
						<text class="repair-kv__v">
							{{ preview.summary.old_bottle_no }} → {{ preview.summary.new_bottle_no }}（毛重 {{ preview.summary.new_row?.gross }} / 皮重 {{ preview.summary.new_row?.tare }} / 净重 {{ preview.summary.new_row?.net }} kg）
						</text>
					</view>
					<view class="repair-kv">
						<text class="repair-kv__k">原瓶归属还原</text>
						<text class="repair-kv__v">
							{{ preview.summary.bottle_transitions?.old_bottle?.bottle_no }}：{{ preview.summary.bottle_transitions?.old_bottle?.from }} → {{ preview.summary.bottle_transitions?.old_bottle?.to }}
						</text>
					</view>
					<view class="repair-kv">
						<text class="repair-kv__k">新瓶归属更新</text>
						<text class="repair-kv__v">
							{{ preview.summary.bottle_transitions?.new_bottle?.bottle_no }}：{{ preview.summary.bottle_transitions?.new_bottle?.from }} → {{ preview.summary.bottle_transitions?.new_bottle?.to }}
						</text>
					</view>
					<view class="repair-kv">
						<text class="repair-kv__k">同步修正范围</text>
						<text class="repair-kv__v">
							销售明细 {{ preview.summary.affected_counts?.sale_back_rows || 0 }} 条 ·
							流转 {{ preview.summary.affected_counts?.bottle_movements || 0 }} 条 ·
							索引 {{ preview.summary.affected_counts?.sale_bottle_refs || 0 }} 条 ·
							车辆批次 {{ preview.summary.affected_counts?.vehicle_cargo_batches || 0 }} 笔 ·
							闭环 {{ preview.summary.affected_counts?.bottle_cycle_docs || 0 }} 项
						</text>
					</view>
					<view class="repair-kv">
						<text class="repair-kv__k">财务影响</text>
						<text class="repair-kv__v">{{ preview.summary.financial_impact }}</text>
					</view>
					<view class="repair-kv">
						<text class="repair-kv__k">操作号 / 摘要</text>
						<text class="repair-kv__v repair-kv__v--mono">{{ operationId }} · {{ shortDigest }}</text>
					</view>
				</view>
			</view>

			<view v-if="applyResult" class="repair-card repair-card--result">
				<view class="repair-card__head">
					<text class="repair-card__title">
						{{ applyResult.idempotent ? '全量跨表回读结果（幂等回执）' : '原子修正与全量跨表回读结果' }}
					</text>
					<text
						class="repair-badge"
						:class="applyResult.readback?.all_verified ? 'repair-badge--ok' : 'repair-badge--warn'"
					>
						{{ applyResult.readback?.all_verified ? '全部核验通过' : '部分项待核' }}
					</text>
				</view>
				<view class="repair-check-list">
					<view
						v-for="item in applyResult.readback?.checks || []"
						:key="item.key"
						class="repair-check-row"
					>
						<text class="repair-check-row__status" :class="item.ok ? 'is-ok' : 'is-fail'">
							{{ item.ok ? '通过' : '异常' }}
						</text>
						<text class="repair-check-row__label">{{ item.label }}</text>
						<text class="repair-check-row__detail">{{ item.detail }}</text>
					</view>
				</view>
			</view>
		</view>
	</view>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import AppButton from '@/components/base/AppButton.vue'
import { applySaleBackBottleRepairV1, previewSaleBackBottleRepairV1 } from '@/services/sale'

const props = defineProps({
	recordId: { type: String, default: '' },
	backRows: { type: Array, default: () => [] },
	canApply: { type: Boolean, default: false },
	lockedMessage: { type: String, default: '' }
})

const emit = defineEmits(['repaired'])

const expanded = ref(false)
const oldBottleNo = ref('')
const newBottleNo = ref('')
const reason = ref('')
const previewLoading = ref(false)
const applyLoading = ref(false)
const appliedDone = ref(false)
const errorMsg = ref('')
const preview = ref(null)
const operationId = ref('')
const applyResult = ref(null)

const backBottleNos = computed(() =>
	Array.from(
		new Set(
			(props.backRows || [])
				.map((row) => String(row?.bottle_no || '').trim().toUpperCase())
				.filter(Boolean)
		)
	)
)

const shortDigest = computed(() => String(preview.value?.preview_digest || '').slice(0, 12))

const canSubmitApply = computed(() =>
	Boolean(
		props.canApply
		&& !props.lockedMessage
		&& !appliedDone.value
		&& preview.value?.can_apply
		&& preview.value?.preview_digest
		&& operationId.value
		&& !previewLoading.value
		&& !applyLoading.value
	)
)

watch(
	() => props.recordId,
	() => {
		oldBottleNo.value = ''
		newBottleNo.value = ''
		reason.value = ''
		preview.value = null
		operationId.value = ''
		applyResult.value = null
		appliedDone.value = false
		errorMsg.value = ''
	}
)

function onSelectOldBottle(bno) {
	oldBottleNo.value = bno
	onFormInput()
}

function onFormInput() {
	preview.value = null
	operationId.value = ''
	applyResult.value = null
	appliedDone.value = false
	errorMsg.value = ''
}

async function onPreview() {
	if (!props.recordId) return
	const oldNo = String(oldBottleNo.value || '').trim().toUpperCase()
	const newNo = String(newBottleNo.value || '').trim().toUpperCase()
	oldBottleNo.value = oldNo
	newBottleNo.value = newNo
	if (!oldNo || !newNo) {
		errorMsg.value = '请先填写原回瓶号和新回瓶号'
		return
	}
	previewLoading.value = true
	errorMsg.value = ''
	applyResult.value = null
	appliedDone.value = false
	try {
		const res = await previewSaleBackBottleRepairV1({
			recordId: props.recordId,
			oldBottleNo: oldNo,
			newBottleNo: newNo
		})
		if (res?.code !== 0) {
			preview.value = null
			operationId.value = ''
			errorMsg.value = res?.msg || '核查预览失败'
			return
		}
		preview.value = res.data || null
		operationId.value = String(res.data?.suggested_operation_id || '')
	} catch (err) {
		errorMsg.value = err?.message || '核查预览请求异常'
	} finally {
		previewLoading.value = false
	}
}

async function onApply() {
	if (!canSubmitApply.value) return
	applyLoading.value = true
	errorMsg.value = ''
	try {
		const res = await applySaleBackBottleRepairV1({
			recordId: props.recordId,
			oldBottleNo: oldBottleNo.value,
			newBottleNo: newBottleNo.value,
			previewDigest: preview.value.preview_digest,
			operationId: operationId.value,
			reason: reason.value
		})
		if (res?.code !== 0) {
			errorMsg.value = res?.msg || '原子修正失败'
			return
		}
		applyResult.value = res.data || null
		appliedDone.value = true
		uni.showToast({
			title: res.data?.readback?.all_verified ? '修正成功且回读一致' : '修正已提交，请核对回读项',
			icon: res.data?.readback?.all_verified ? 'success' : 'none'
		})
		emit('repaired', res.data)
	} catch (err) {
		errorMsg.value = err?.message || '原子修正请求异常'
	} finally {
		applyLoading.value = false
	}
}
</script>

<style lang="scss" scoped>
.repair-panel {
	background: #f3f8f6;
	border: 1rpx solid #c6dcd4;
	border-radius: 14rpx;
	padding: 20rpx 24rpx;
	display: flex;
	flex-direction: column;
	gap: 16rpx;
}

.repair-panel__head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 16rpx;
}

.repair-panel__title-wrap {
	display: flex;
	flex-direction: column;
	gap: 4rpx;
}

.repair-panel__title {
	font-size: 28rpx;
	font-weight: 700;
	color: #164e3f;
}

.repair-panel__subtitle {
	font-size: 22rpx;
	color: #4b6b62;
}

.repair-panel__body {
	display: flex;
	flex-direction: column;
	gap: 16rpx;
	padding-top: 8rpx;
	border-top: 1rpx solid #d7e8e2;
}

.repair-panel__chips {
	display: flex;
	flex-direction: column;
	gap: 8rpx;
}

.repair-panel__chip-label {
	font-size: 22rpx;
	color: #4b6b62;
}

.repair-panel__chip-list {
	display: flex;
	flex-wrap: wrap;
	gap: 8rpx;
}

.repair-panel__chip {
	font-size: 22rpx;
	padding: 6rpx 14rpx;
	border-radius: 999rpx;
	background: #ffffff;
	border: 1rpx solid #cbd5e1;
	color: #334155;
}

.repair-panel__chip--active {
	background: #0f766e;
	border-color: #0f766e;
	color: #ffffff;
	font-weight: 600;
}

.repair-panel__form {
	display: grid;
	grid-template-columns: repeat(2, minmax(0, 1fr));
	gap: 12rpx;
}

.repair-field {
	display: flex;
	flex-direction: column;
	gap: 6rpx;
}

.repair-field--wide {
	grid-column: span 2;
}

.repair-field__label {
	font-size: 22rpx;
	color: #334155;
	font-weight: 600;
}

.repair-field__input {
	height: 68rpx;
	background: #ffffff;
	border: 1rpx solid #cbd5e1;
	border-radius: 10rpx;
	padding: 0 16rpx;
	font-size: 26rpx;
	color: #0f172a;
}

.repair-panel__actions {
	display: flex;
	align-items: center;
	gap: 12rpx;
	flex-wrap: wrap;
}

.repair-alert {
	padding: 14rpx 16rpx;
	border-radius: 10rpx;
}

.repair-alert--error {
	background: #fef2f2;
	border: 1rpx solid #fecaca;
}

.repair-alert__text {
	font-size: 24rpx;
	color: #b91c1c;
}

.repair-card {
	background: #ffffff;
	border: 1rpx solid #d7e8e2;
	border-radius: 12rpx;
	padding: 16rpx 18rpx;
	display: flex;
	flex-direction: column;
	gap: 12rpx;
}

.repair-card--result {
	border-color: #99f6e4;
}

.repair-card__head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12rpx;
}

.repair-card__title {
	font-size: 26rpx;
	font-weight: 700;
	color: #0f172a;
}

.repair-badge {
	font-size: 22rpx;
	padding: 4rpx 12rpx;
	border-radius: 999rpx;
	font-weight: 600;
}

.repair-badge--ok {
	background: #dcfce7;
	color: #166534;
}

.repair-badge--warn {
	background: #fef3c7;
	color: #92400e;
}

.repair-issues {
	background: #fef2f2;
	border-radius: 8rpx;
	padding: 10rpx 12rpx;
	display: flex;
	flex-direction: column;
	gap: 4rpx;
}

.repair-issues__item {
	font-size: 23rpx;
	color: #b91c1c;
}

.repair-grid {
	display: flex;
	flex-direction: column;
	gap: 8rpx;
}

.repair-kv {
	display: flex;
	flex-direction: column;
	gap: 2rpx;
}

.repair-kv__k {
	font-size: 21rpx;
	color: #64748b;
}

.repair-kv__v {
	font-size: 24rpx;
	color: #0f172a;
}

.repair-kv__v--mono {
	font-family: monospace;
	font-size: 22rpx;
	color: #475569;
}

.repair-check-list {
	display: flex;
	flex-direction: column;
	gap: 8rpx;
}

.repair-check-row {
	display: flex;
	align-items: center;
	gap: 10rpx;
	font-size: 23rpx;
	flex-wrap: wrap;
}

.repair-check-row__status {
	padding: 2rpx 10rpx;
	border-radius: 6rpx;
	font-size: 20rpx;
	font-weight: 700;
}

.repair-check-row__status.is-ok {
	background: #dcfce7;
	color: #166534;
}

.repair-check-row__status.is-fail {
	background: #fee2e2;
	color: #991b1b;
}

.repair-check-row__label {
	font-weight: 600;
	color: #1e293b;
}

.repair-check-row__detail {
	color: #475569;
}
</style>
