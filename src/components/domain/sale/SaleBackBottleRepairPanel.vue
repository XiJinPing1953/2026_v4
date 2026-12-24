<template>
	<view class="repair-panel">
		<view class="repair-panel__head">
			<view class="repair-panel__title-wrap">
				<text class="repair-panel__title">销售单据修复工具</text>
				<text class="repair-panel__subtitle">支持回瓶替换 / 出瓶替换 / 单瓶改重 · 原子事务 · 幂等防重 · 全量回读</text>
			</view>
			<AppButton size="sm" kind="ghost" @click="expanded = !expanded">
				{{ expanded ? '收起工具' : '展开修复' }}
			</AppButton>
		</view>

		<view v-if="expanded" class="repair-panel__body">
			<view v-if="lockedMessage" class="repair-alert repair-alert--error">
				<text class="repair-alert__text">{{ lockedMessage }}</text>
			</view>

			<!-- 模式切换 -->
			<view class="repair-tabs">
				<text
					v-for="tab in MODE_TABS"
					:key="tab.value"
					class="repair-tab"
					:class="{ 'repair-tab--active': mode === tab.value }"
					@click="onSwitchMode(tab.value)"
				>
					{{ tab.label }}
				</text>
			</view>

			<!-- 模式 1：回瓶替换 -->
			<template v-if="mode === 'back_replace'">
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
				<view v-else class="repair-empty-tip">
					<text>本单暂无回瓶明细</text>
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
			</template>

			<!-- 模式 2：出瓶替换 -->
			<template v-else-if="mode === 'out_replace'">
				<view class="repair-panel__chips" v-if="outBottleNos.length">
					<text class="repair-panel__chip-label">快捷点选本单出瓶：</text>
					<view class="repair-panel__chip-list">
						<text
							v-for="bno in outBottleNos"
							:key="bno"
							class="repair-panel__chip"
							:class="{ 'repair-panel__chip--active': oldBottleNo === bno }"
							@click="onSelectOldBottle(bno)"
						>
							{{ bno }}
						</text>
					</view>
				</view>
				<view v-else class="repair-empty-tip">
					<text>本单暂无出瓶明细</text>
				</view>

				<view class="repair-panel__form">
					<view class="repair-field">
						<text class="repair-field__label">原出瓶号（误录）</text>
						<input
							v-model="oldBottleNo"
							class="repair-field__input"
							placeholder="如 Y009"
							@input="onFormInput"
						/>
					</view>
					<view class="repair-field">
						<text class="repair-field__label">新出瓶号（正确）</text>
						<input
							v-model="newBottleNo"
							class="repair-field__input"
							placeholder="如 Y015"
							@input="onFormInput"
						/>
					</view>
					<view class="repair-field">
						<text class="repair-field__label">新毛重 kg（选填，留空沿用原净重）</text>
						<input
							v-model="newGross"
							class="repair-field__input"
							placeholder="留空按新瓶皮重+原净重推算"
							@input="onFormInput"
						/>
					</view>
					<view class="repair-field">
						<text class="repair-field__label">新净重 kg（选填，留空沿用原净重）</text>
						<input
							v-model="newNet"
							class="repair-field__input"
							placeholder="留空保持原出瓶净重不变"
							@input="onFormInput"
						/>
					</view>
					<view class="repair-field repair-field--wide">
						<text class="repair-field__label">修正说明（选填）</text>
						<input
							v-model="reason"
							class="repair-field__input"
							placeholder="如：核实底单原录出瓶 Y009 实为 Y015"
						/>
					</view>
				</view>
			</template>

			<!-- 模式 3：单瓶重量修正 -->
			<template v-else>
				<view class="repair-side-row">
					<text class="repair-panel__chip-label">修正对象：</text>
					<view class="repair-panel__chip-list">
						<text
							class="repair-panel__chip"
							:class="{ 'repair-panel__chip--active': weightSide === 'out' }"
							@click="onSwitchWeightSide('out')"
						>
							出瓶（{{ outBottleNos.length }}）
						</text>
						<text
							class="repair-panel__chip"
							:class="{ 'repair-panel__chip--active': weightSide === 'back' }"
							@click="onSwitchWeightSide('back')"
						>
							回瓶（{{ backBottleNos.length }}）
						</text>
					</view>
				</view>

				<view class="repair-panel__chips" v-if="weightSideRows.length">
					<text class="repair-panel__chip-label">点选本单{{ weightSide === 'out' ? '出瓶' : '回瓶' }}：</text>
					<view class="repair-panel__chip-list">
						<text
							v-for="row in weightSideRows"
							:key="row.bottle_no"
							class="repair-panel__chip"
							:class="{ 'repair-panel__chip--active': weightBottleNo === row.bottle_no }"
							@click="onSelectWeightBottle(row)"
						>
							{{ row.bottle_no }}（净 {{ row.net }}kg）
						</text>
					</view>
				</view>
				<view v-else class="repair-empty-tip">
					<text>本单暂无{{ weightSide === 'out' ? '出瓶' : '回瓶' }}明细</text>
				</view>

				<view v-if="selectedWeightRow" class="repair-ref-bar">
					<text class="repair-ref-bar__text">
						原记录：毛重 {{ selectedWeightRow.gross }} kg · 皮重 {{ selectedWeightRow.tare }} kg · 净重 {{ selectedWeightRow.net }} kg
					</text>
				</view>

				<view class="repair-panel__form">
					<view class="repair-field">
						<text class="repair-field__label">修正后毛重 (kg)</text>
						<input
							v-model="newGross"
							class="repair-field__input"
							placeholder="输入毛重自动联动净重"
							@input="onWeightGrossInput"
						/>
					</view>
					<view class="repair-field">
						<text class="repair-field__label">修正后净重 (kg)</text>
						<input
							v-model="newNet"
							class="repair-field__input"
							placeholder="输入净重自动联动毛重"
							@input="onWeightNetInput"
						/>
					</view>
					<view class="repair-field repair-field--wide">
						<text class="repair-field__label">修正说明（选填）</text>
						<input
							v-model="reason"
							class="repair-field__input"
							placeholder="如：核对磅单，出瓶毛重误录为 187.5 实为 185.0"
						/>
					</view>
				</view>
			</template>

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

			<!-- 预览卡片 -->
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
					<!-- 回瓶替换预览 -->
					<template v-if="previewMode === 'back_replace'">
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
					</template>

					<!-- 出瓶替换预览 -->
					<template v-else-if="previewMode === 'out_replace'">
						<view class="repair-kv">
							<text class="repair-kv__k">出瓶明细变更</text>
							<text class="repair-kv__v">
								{{ preview.summary.old_bottle_no }}（净 {{ preview.summary.old_row?.net }}kg） → {{ preview.summary.new_bottle_no }}（毛 {{ preview.summary.new_row?.gross }} / 皮 {{ preview.summary.new_row?.tare }} / 净 {{ preview.summary.new_row?.net }} kg）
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
							<text class="repair-kv__k">应收金额对比</text>
							<text class="repair-kv__v">
								¥{{ formatMoney(preview.summary.money_diff?.before_should_receive) }} → ¥{{ formatMoney(preview.summary.money_diff?.after_should_receive) }}（差额 {{ formatDelta(preview.summary.money_diff?.should_delta) }}）
							</text>
						</view>
						<view class="repair-kv">
							<text class="repair-kv__k">同步修正范围</text>
							<text class="repair-kv__v">
								出瓶明细 {{ preview.summary.affected_counts?.sale_out_rows || 0 }} 条 ·
								流转 {{ preview.summary.affected_counts?.bottle_movements || 0 }} 条 ·
								索引 {{ preview.summary.affected_counts?.sale_bottle_refs || 0 }} 条 ·
								车辆批次 {{ preview.summary.affected_counts?.vehicle_cargo_batches || 0 }} 笔 ·
								库存流水 {{ preview.summary.affected_counts?.gas_inventory_docs || 0 }} 条 ·
								草稿凭证 {{ preview.summary.affected_counts?.voucher_docs || 0 }} 张
							</text>
						</view>
					</template>

					<!-- 单瓶改重预览 -->
					<template v-else>
						<view class="repair-kv">
							<text class="repair-kv__k">原 / 新重量对比（{{ preview.summary.item_side === 'out' ? '出瓶' : '回瓶' }} {{ preview.summary.bottle_no }}）</text>
							<text class="repair-kv__v">
								毛重 {{ preview.summary.old_row?.gross }} → {{ preview.summary.new_row?.gross }} kg ·
								皮重 {{ preview.summary.new_row?.tare }} kg ·
								净重 {{ preview.summary.old_row?.net }} → {{ preview.summary.new_row?.net }} kg（{{ formatWeightDelta(preview.summary.weight_diff?.row_net_delta_kg) }}）
							</text>
						</view>
						<view class="repair-kv">
							<text class="repair-kv__k">单据总净重与应收差额</text>
							<text class="repair-kv__v">
								总净重 {{ preview.summary.weight_diff?.before_total_net }} → {{ preview.summary.weight_diff?.after_total_net }} kg（{{ formatWeightDelta(preview.summary.weight_diff?.net_delta_kg) }}） ·
								应收 ¥{{ formatMoney(preview.summary.money_diff?.before_should_receive) }} → ¥{{ formatMoney(preview.summary.money_diff?.after_should_receive) }}（{{ formatDelta(preview.summary.money_diff?.should_delta) }}）
							</text>
						</view>
						<view class="repair-kv">
							<text class="repair-kv__k">库存与凭证联动</text>
							<text class="repair-kv__v">
								瓶装库存流水：{{ preview.summary.money_diff?.inventory_affected ? '同步更新' : '无变动' }} ·
								草稿财务凭证：{{ preview.summary.money_diff?.voucher_affected ? '同步更新' : '无变动' }}
							</text>
						</view>
						<view class="repair-kv">
							<text class="repair-kv__k">起始损耗影响</text>
							<text class="repair-kv__v">{{ preview.summary.start_loss_impact }}</text>
						</view>
					</template>

					<view class="repair-kv">
						<text class="repair-kv__k">财务影响说明</text>
						<text class="repair-kv__v">{{ preview.summary.financial_impact }}</text>
					</view>
					<view class="repair-kv">
						<text class="repair-kv__k">操作号 / 摘要</text>
						<text class="repair-kv__v repair-kv__v--mono">{{ operationId }} · {{ shortDigest }}</text>
					</view>
				</view>
			</view>

			<!-- 回读结果卡片 -->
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
				<view v-if="applyResult.start_loss_sync" class="repair-ref-bar">
					<text class="repair-ref-bar__text">
						起始损耗校验：{{ applyResult.start_loss_sync.ok ? '已完成校验' : (applyResult.start_loss_sync.warning || '请人工复核') }}
					</text>
				</view>
			</view>
		</view>
	</view>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import AppButton from '@/components/base/AppButton.vue'
import { applySaleRepairV2, previewSaleRepairV2 } from '@/services/sale'

const MODE_TABS = [
	{ value: 'back_replace', label: '回瓶替换' },
	{ value: 'out_replace', label: '出瓶替换' },
	{ value: 'weight_fix', label: '单瓶改重' }
]

const props = defineProps({
	recordId: { type: String, default: '' },
	outRows: { type: Array, default: () => [] },
	backRows: { type: Array, default: () => [] },
	priceUnit: { type: String, default: 'kg' },
	canApply: { type: Boolean, default: false },
	lockedMessage: { type: String, default: '' }
})

const emit = defineEmits(['repaired'])

const expanded = ref(false)
const mode = ref('back_replace')
const oldBottleNo = ref('')
const newBottleNo = ref('')
const weightSide = ref('out')
const weightBottleNo = ref('')
const newGross = ref('')
const newNet = ref('')
const reason = ref('')
const previewLoading = ref(false)
const applyLoading = ref(false)
const appliedDone = ref(false)
const errorMsg = ref('')
const preview = ref(null)
const operationId = ref('')
const applyResult = ref(null)

const normalizeRows = (rows) =>
	(Array.isArray(rows) ? rows : [])
		.map((row) => ({
			bottle_no: String(row?.bottle_no || '').trim().toUpperCase(),
			gross: Number(row?.gross || 0),
			tare: Number(row?.tare || 0),
			net: Number(row?.net || 0)
		}))
		.filter((row) => Boolean(row.bottle_no))

const normalizedOutRows = computed(() => normalizeRows(props.outRows))
const normalizedBackRows = computed(() => normalizeRows(props.backRows))
const outBottleNos = computed(() => Array.from(new Set(normalizedOutRows.value.map((r) => r.bottle_no))))
const backBottleNos = computed(() => Array.from(new Set(normalizedBackRows.value.map((r) => r.bottle_no))))

const weightSideRows = computed(() => (weightSide.value === 'back' ? normalizedBackRows.value : normalizedOutRows.value))
const selectedWeightRow = computed(() =>
	weightSideRows.value.find((r) => r.bottle_no === weightBottleNo.value) || null
)

const previewMode = computed(() => preview.value?.mode || mode.value)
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

function resetResults() {
	preview.value = null
	operationId.value = ''
	applyResult.value = null
	appliedDone.value = false
	errorMsg.value = ''
}

function resetAllFields() {
	oldBottleNo.value = ''
	newBottleNo.value = ''
	weightBottleNo.value = ''
	newGross.value = ''
	newNet.value = ''
	reason.value = ''
	resetResults()
}

watch(
	[() => props.recordId, backBottleNos, outBottleNos],
	([nextId], [prevId]) => {
		if (nextId !== prevId) resetAllFields()
		if (mode.value === 'back_replace' && !backBottleNos.value.length && outBottleNos.value.length) {
			mode.value = 'out_replace'
		}
	},
	{ immediate: true }
)

function onSwitchMode(nextMode) {
	if (mode.value === nextMode) return
	mode.value = nextMode
	if (nextMode === 'weight_fix' && !outBottleNos.value.length && backBottleNos.value.length) {
		weightSide.value = 'back'
	}
	oldBottleNo.value = ''
	newBottleNo.value = ''
	weightBottleNo.value = ''
	newGross.value = ''
	newNet.value = ''
	resetResults()
}

function onSwitchWeightSide(side) {
	if (weightSide.value === side) return
	weightSide.value = side
	weightBottleNo.value = ''
	newGross.value = ''
	newNet.value = ''
	resetResults()
}

function onSelectOldBottle(bno) {
	oldBottleNo.value = bno
	resetResults()
}

function onSelectWeightBottle(row) {
	weightBottleNo.value = row.bottle_no
	newGross.value = String(row.gross)
	newNet.value = String(row.net)
	resetResults()
}

function round3(n) {
	return Math.round(Number(n) * 1000) / 1000
}

function onWeightGrossInput() {
	resetResults()
	const row = selectedWeightRow.value
	const g = Number(newGross.value)
	if (row && Number.isFinite(g) && newGross.value !== '') {
		newNet.value = String(round3(g - row.tare))
	}
}

function onWeightNetInput() {
	resetResults()
	const row = selectedWeightRow.value
	const net = Number(newNet.value)
	if (row && Number.isFinite(net) && newNet.value !== '') {
		newGross.value = String(round3(row.tare + net))
	}
}

function onFormInput() {
	resetResults()
}

function formatMoney(val) {
	const num = Number(val || 0)
	return Number.isFinite(num) ? num.toFixed(2) : '0.00'
}

function formatDelta(val) {
	const num = Number(val || 0)
	if (!Number.isFinite(num) || num === 0) return '¥0.00'
	return `${num > 0 ? '+' : '-'}¥${Math.abs(num).toFixed(2)}`
}

function formatWeightDelta(val) {
	const num = Number(val || 0)
	if (!Number.isFinite(num) || num === 0) return '0 kg'
	return `${num > 0 ? '+' : ''}${num} kg`
}

function buildPayload() {
	if (mode.value === 'weight_fix') {
		return {
			recordId: props.recordId,
			mode: 'weight_fix',
			itemSide: weightSide.value,
			bottleNo: String(weightBottleNo.value || '').trim().toUpperCase(),
			newGross: newGross.value,
			newNet: newNet.value
		}
	}
	return {
		recordId: props.recordId,
		mode: mode.value,
		oldBottleNo: String(oldBottleNo.value || '').trim().toUpperCase(),
		newBottleNo: String(newBottleNo.value || '').trim().toUpperCase(),
		...(mode.value === 'out_replace' ? { newGross: newGross.value, newNet: newNet.value } : {})
	}
}

async function onPreview() {
	if (!props.recordId) return
	const payload = buildPayload()
	if (mode.value === 'weight_fix') {
		if (!payload.bottleNo) {
			errorMsg.value = '请先点选需要修正重量的钢瓶'
			return
		}
		if (newGross.value === '' && newNet.value === '') {
			errorMsg.value = '请填写修正后的毛重或净重'
			return
		}
	} else {
		oldBottleNo.value = payload.oldBottleNo
		newBottleNo.value = payload.newBottleNo
		if (!payload.oldBottleNo || !payload.newBottleNo) {
			errorMsg.value = `请先填写原${mode.value === 'out_replace' ? '出' : '回'}瓶号和新${mode.value === 'out_replace' ? '出' : '回'}瓶号`
			return
		}
	}

	previewLoading.value = true
	errorMsg.value = ''
	applyResult.value = null
	appliedDone.value = false
	try {
		const res = await previewSaleRepairV2(payload)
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
		const res = await applySaleRepairV2({
			...buildPayload(),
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

.repair-tabs {
	display: flex;
	gap: 10rpx;
	flex-wrap: wrap;
}

.repair-tab {
	font-size: 24rpx;
	padding: 8rpx 18rpx;
	border-radius: 10rpx;
	background: #ffffff;
	border: 1rpx solid #c6dcd4;
	color: #334155;
	font-weight: 500;
}

.repair-tab--active {
	background: #164e3f;
	border-color: #164e3f;
	color: #ffffff;
	font-weight: 700;
}

.repair-side-row {
	display: flex;
	align-items: center;
	gap: 12rpx;
	flex-wrap: wrap;
}

.repair-empty-tip {
	font-size: 23rpx;
	color: #64748b;
	padding: 8rpx 12rpx;
	background: #ffffff;
	border-radius: 8rpx;
}

.repair-ref-bar {
	padding: 10rpx 14rpx;
	background: #e6f4ef;
	border-radius: 8rpx;
}

.repair-ref-bar__text {
	font-size: 22rpx;
	color: #164e3f;
	font-weight: 500;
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
