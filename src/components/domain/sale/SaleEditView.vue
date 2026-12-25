<template>
	<AppPage :title="recordId ? '修改销售记录' : '新建销售单'" subtitle="EDIT RECORD" icon="edit">
		<template #headerActions>
			<AppButton size="sm" kind="neutral" @click="onCancel" :disabled="submitting">取消</AppButton>
		</template>

		<view class="edit-container">
			<!-- Highlights / Header Info -->
			<AppCard class="edit-header-card" padding="24rpx">
				<view class="edit-header-info">
					<view class="info-pill">
						<text class="pill-label">业务模式</text>
						<text class="pill-value">{{ bizModeLabel }}</text>
					</view>
					<view v-if="form.customerName" class="info-pill">
						<text class="pill-label">送达地点</text>
						<text class="pill-value">{{ form.customerName }}</text>
					</view>
					<view v-if="settlementCustomerDisplayName" class="info-pill">
						<text class="pill-label">结算客户</text>
						<text class="pill-value">{{ settlementCustomerDisplayName }}</text>
					</view>
				</view>
			</AppCard>

			<AppCard v-if="pendingWebSave" padding="24rpx">
				<text>上次销售保存结果尚未确认，原内容已保留，请先查询原操作。</text>
				<AppButton size="sm" kind="primary" :loading="submitting" @click="recoverWebSave">查询并继续原保存</AppButton>
			</AppCard>
			<AppCard v-if="webSaveReview?.pending" padding="24rpx">
				<text>{{ webSaveReview.message }}</text>
				<AppButton size="sm" kind="neutral" @click="loadDetail(recordId, { force: true })">刷新处理状态</AppButton>
			</AppCard>
			<view class="form-body" :class="{ 'save-locked': pendingWebSave || savedThisPage || webSaveReview?.pending }">
					<AppSection title="基础信息" class="section-popover-host" :class="{ 'section-readonly': !canEditBusinessContent }">
						<SaleBasicInfoCard v-model="form" size="sm" />
					</AppSection>

					<view v-if="showBottleBlocks" class="bottle-sections">
						<AppSection title="出瓶明细" :class="{ 'section-readonly': !canEditBusinessContent }">
							<SaleBottleLinesCard
								v-model="outItems"
								size="sm"
							type="out"
							:unit-price="form.unitPrice"
							:price-unit="form.priceUnit"
							title="出瓶"
							subtitle="本次送出去的瓶子，可添加多行"
							bottle-label="出厂瓶号"
							summary-label="本次出瓶净重合计"
						/>
					</AppSection>

						<AppSection title="回瓶明细" :class="{ 'section-readonly': !canEditBusinessContent }">
							<view v-if="deferredVersions">
								<text>结算回瓶已锁定，回站实测请在手机销售记录中补称。{{ ['kg', 'bottle'].includes(form.priceUnit) ? '漏瓶请在手机端补录原单。' : '' }}</text>
								<view v-for="r in backItems" :key="r.bottle_id">{{ r.bottle_no }} 号 · 皮重 {{ r.tare }} kg · 结算净重 {{ r.net }} kg</view>
							</view>
							<SaleBottleLinesCard v-else
								v-model="backItems"
								size="sm"
							type="back"
							:unit-price="form.unitPrice"
							:price-unit="form.priceUnit"
							title="回瓶"
							subtitle="本次收回的瓶子，可添加多行"
							bottle-label="回厂瓶号"
							summary-label="本次回瓶净重合计"
						/>
					</AppSection>

						<AppSection title="存瓶记录" :class="{ 'section-readonly': !canEditBusinessContent }">
							<view class="deposit-summary">
							<view class="deposit-summary__main">
								<text class="deposit-summary__label">截至本单的客户存瓶</text>
								<text class="deposit-summary__value">{{ depositLoading ? '查询中' : depositError ? '待核' : depositData ? depositMerged.count + ' 个已确认' : '—' }}</text>
								<text v-if="depositLoading" class="deposit-summary__loading">更新中…</text>
							</view>
							<text class="deposit-summary__hint">{{ depositSummaryHint }}</text>
							<text v-if="depositError" class="deposit-summary__hint">{{ depositError }}</text>
              <text v-if="depositData?.pending?.length" class="deposit-summary__hint">待核瓶号 {{ depositData.pending.join('、') }}</text>
              <view v-if="!depositLoading && !depositError && depositData && depositMerged.list.length" class="deposit-summary__list">
								<text v-for="item in depositMerged.list" :key="item" class="deposit-summary__tag">{{ item }}</text>
							</view>
							<text v-else-if="!depositLoading && !depositError && depositData && !depositData.pending?.length" class="deposit-summary__empty">暂无存瓶明细</text>
						</view>
						<SaleDepositCard v-model="depositRows" size="sm" />
					</AppSection>
				</view>

					<AppSection v-if="showAgentBlocks" title="代理出站" :class="{ 'section-readonly': !canEditBusinessContent }">
						<SaleAgentSaleCard v-model="agentSaleRows" size="sm" :sale-date="form.date" />
					</AppSection>

					<AppSection v-if="showTruckBlocks" title="整车业务" :class="{ 'section-readonly': !canEditBusinessContent }">
						<SaleTruckCard v-model="truck" :price-unit="form.priceUnit" size="sm" />
					</AppSection>

					<AppSection title="销售底单" :class="{ 'section-readonly': !canEditBusinessContent }">
						<view class="ticket-card">
							<view class="ticket-card__header">
							<view class="ticket-card__meta">
								<text class="ticket-card__title">销售底单图片</text>
								<text class="ticket-card__hint">可选，最多上传 3 张图片</text>
							</view>
								<AppButton
									size="sm"
									kind="primary"
									@click="chooseTicketImage"
									:disabled="submitting || !canEditBusinessContent || ticketImageUploading || ticketImages.length >= 3"
								>
									上传图片（{{ ticketImages.length }}/3）
								</AppButton>
						</view>
						<view v-if="ticketImages.length" class="ticket-card__preview-list">
							<view v-for="(item, index) in ticketImages" :key="item.localPath || item.fileId || index" class="ticket-card__preview-item">
								<image class="ticket-card__preview" :src="resolveTicketImagePreview(item)" mode="aspectFill" @click="previewTicketImage(index)" />
								<view class="ticket-card__actions">
									<text v-if="item.uploading" class="ticket-card__status">上传中…</text>
									<text v-else-if="item.fileId" class="ticket-card__status">已上传</text>
									<AppButton size="sm" kind="neutral" @click="previewTicketImage(index)">预览</AppButton>
										<AppButton
											size="sm"
											kind="outline"
											@click="removeTicketImage(index)"
											:disabled="submitting || !canEditBusinessContent || ticketImageUploading"
										>
											移除
										</AppButton>
								</view>
							</view>
						</view>
						<view v-else class="ticket-card__empty">
							<text class="ticket-card__empty-title">未上传销售底单</text>
							<text class="ticket-card__empty-text">保存时会自动上传到云端，不影响销售单正常提交。</text>
						</view>
					</view>
				</AppSection>

					<AppSection v-if="showSettlementBlocks" title="收款结算">
						<view v-if="settlementReadonlyHint" class="settlement-readonly-note">
							<text>{{ settlementReadonlyHint }}</text>
						</view>
						<SaleSettlementCard
							v-model="settlement"
							size="sm"
							:readonly="!canEditSettlementControls"
							:allow-offset-enabled-edit="canEditOffsetEnabled"
							:should-receive="settlementSummary.amount"
							:formula="settlementSummary.formula"
							:payment-status-locked="true"
							:offset-credit-available="offsetCreditAvailable"
							:offset-credit-loading="offsetCreditLoading"
							:expected-offset-applied="expectedOffsetAppliedAmount"
							:final-amount-received="finalAmountReceivedPreview"
							:can-apply-offset-credit="canApplyOffsetCreditInCurrentMode"
							:apply-offset-disabled-reason="applyOffsetDisabledReason"
						/>
						<view v-if="recordId" class="settlement-external-note">
							<view class="settlement-external-note__row">
								<text class="settlement-external-note__label">收款抹零（客户对账）</text>
								<text class="settlement-external-note__value">¥{{ externalReceiptRoundingAmount.toFixed(2) }}</text>
							</view>
							<text class="settlement-external-note__hint">该金额来自客户对账分配，仅用于结清与未收判断。</text>
						</view>
				</AppSection>
				<AppSection v-else title="对账说明">
					<view class="settlement-mode-note">
						<text class="settlement-mode-note__title">该客户按客户对账页流量结算</text>
						<text class="settlement-mode-note__text">销售单仅记录实际送货重量和流转，不在本单生成应收或登记收款。</text>
					</view>
				</AppSection>

					<view class="submit-footer">
						<AppButton size="md" kind="neutral" @click="onCancel" :disabled="submitting || fleetBackfillLoading">取消</AppButton>
						<AppButton
							v-if="canShowFleetBackfillButton"
							size="md"
							kind="neutral"
							@click="onOpenFleetBackfillPreview"
							:loading="fleetBackfillLoading"
							:disabled="submitting"
						>
							历史补录核查
						</AppButton>
						<AppButton
							v-if="canSaveBusiness"
							size="md"
							kind="primary"
							@click="onSubmitBusiness"
							:loading="submittingBusiness"
							icon="check"
						>
							{{ recordId ? '保存业务内容' : '保存并提交' }}
						</AppButton>
						<AppButton
							v-if="canSaveSettlement"
							size="md"
							kind="primary"
							@click="onSubmitSettlement"
							:loading="submittingSettlement"
							icon="credit-card"
						>
							保存收款结算
						</AppButton>
					</view>
			</view>
		</view>

		<view v-if="fleetBackfillModal.visible" class="backfill-mask" @click="closeFleetBackfillModal">
			<view class="backfill-dialog" @click.stop>
				<view class="backfill-dialog__header">
					<text class="backfill-dialog__title">五车历史补录核查</text>
					<text class="backfill-dialog__subtitle">
						{{ fleetBackfillModal.data?.vehicle?.plate }} · {{ fleetBackfillModal.data?.date }} · {{ fleetBackfillModal.data?.customer?.deliveryName }}
					</text>
				</view>

				<scroll-view scroll-y class="backfill-dialog__body">
					<view v-if="fleetBackfillModal.data?.blockReasons?.length" class="backfill-alert backfill-alert--danger">
						<text class="backfill-alert__title">存在阻塞项，暂不能提交：</text>
						<text v-for="(item, idx) in fleetBackfillModal.data.blockReasons" :key="'blk-' + idx" class="backfill-alert__item">• {{ item }}</text>
					</view>

					<view v-if="fleetBackfillModal.data?.warnings?.length" class="backfill-alert backfill-alert--warn">
						<text class="backfill-alert__title">核对提醒：</text>
						<text v-for="(item, idx) in fleetBackfillModal.data.warnings" :key="'warn-' + idx" class="backfill-alert__item">• {{ item }}</text>
					</view>

					<view class="backfill-summary-grid">
						<view class="backfill-summary-item">
							<text class="backfill-summary-item__label">出瓶 / 回瓶净重</text>
							<text class="backfill-summary-item__value">
								{{ fleetBackfillModal.data?.amounts?.outNetTotal ?? 0 }} / {{ fleetBackfillModal.data?.amounts?.backNetTotal ?? 0 }} kg
							</text>
						</view>
						<view class="backfill-summary-item">
							<text class="backfill-summary-item__label">预计应收金额</text>
							<text class="backfill-summary-item__value">
								{{ fleetBackfillModal.data?.settlementMode === 'customer_flow' ? '流量结算（¥0.00）' : '¥' + Number(fleetBackfillModal.data?.amounts?.shouldReceive || 0).toFixed(2) }}
							</text>
						</view>
					</view>

					<view v-if="fleetBackfillModal.data?.outChecks?.length" class="backfill-block">
						<text class="backfill-block__title">出瓶核查（{{ fleetBackfillModal.data.outChecks.length }} 只）</text>
						<view v-for="row in fleetBackfillModal.data.outChecks" :key="'out-' + row.bottle_no" class="backfill-row">
							<text class="backfill-row__no">{{ row.bottle_no }}</text>
							<text class="backfill-row__detail" :class="{ 'is-error': !row.ok }">{{ row.detail }}</text>
						</view>
					</view>

					<view v-if="fleetBackfillModal.data?.backChecks?.length" class="backfill-block">
						<text class="backfill-block__title">回瓶历史归属核查（{{ fleetBackfillModal.data.backChecks.length }} 只）</text>
						<view v-for="row in fleetBackfillModal.data.backChecks" :key="'back-' + row.bottle_no" class="backfill-row">
							<text class="backfill-row__no">{{ row.bottle_no }}</text>
							<text class="backfill-row__detail" :class="{ 'is-error': !row.ok }">{{ row.detail }}</text>
						</view>
					</view>

					<view v-if="fleetBackfillModal.data?.expectedClosedAnomalies?.length" class="backfill-block">
						<text class="backfill-block__title">预计自动消除「缺回瓶」异常（{{ fleetBackfillModal.data.expectedClosedAnomalies.length }} 条）</text>
						<text class="backfill-block__text">
							瓶号：{{ fleetBackfillModal.data.expectedClosedAnomalies.map(a => a.bottle_no).join('、') }}
						</text>
					</view>

					<view class="backfill-block">
						<text class="backfill-block__title">车上清单变化</text>
						<text class="backfill-block__text">
							当前车上：{{ fleetBackfillModal.data?.currentOnboard?.length ? fleetBackfillModal.data.currentOnboard.map(b => b.no).join('、') : '0 瓶' }}
						</text>
						<text class="backfill-block__text">
							{{ fleetBackfillModal.syncLoadAndUnload ? '提交后预计车上：' + (fleetBackfillModal.data?.projectedOnboard?.length ? fleetBackfillModal.data.projectedOnboard.map(b => b.no).join('、') : '0 瓶') : '未勾选同步装卸：未在车上的出瓶不记装车，未卸回瓶将挂回车上清单' }}
						</text>
					</view>

					<view class="backfill-option" @click="fleetBackfillModal.syncLoadAndUnload = !fleetBackfillModal.syncLoadAndUnload">
						<view class="backfill-checkbox" :class="{ 'is-checked': fleetBackfillModal.syncLoadAndUnload }">
							<text v-if="fleetBackfillModal.syncLoadAndUnload" class="backfill-checkbox__mark">✓</text>
						</view>
						<text class="backfill-option__label">同趟补记本次出瓶装车，并同步卸下本次回瓶</text>
					</view>
				</scroll-view>

				<view class="backfill-dialog__footer">
					<AppButton size="md" kind="neutral" @click="closeFleetBackfillModal" :disabled="submitting">返回修改</AppButton>
					<AppButton
						size="md"
						kind="primary"
						@click="onConfirmFleetBackfill"
						:loading="submitting"
						:disabled="!fleetBackfillModal.data?.canCommit || submitting"
					>
						确认原子提交
					</AppButton>
				</view>
			</view>
		</view>
	</AppPage>
</template>

<script setup>
import { computed, onMounted, ref, toRef, watch } from 'vue'
import { webSaleRecovery } from '@/services/webSaleSave'
import AppPage from '@/components/base/AppPage.vue'
import AppSection from '@/components/base/AppSection.vue'
import AppCard from '@/components/base/AppCard.vue'
import AppButton from '@/components/base/AppButton.vue'
import { useAuthGuard } from '@/composables/useAuthGuard'
import { normalizeBottleNo } from '@/services/models'
import { createSaleV2, getSaleV2, updateSaleV2, updateSaleSettlementV1, getCustomerDepositV1, retrySaleOffsetSyncV1, retrySaleOffsetUseV1, previewFleetBackfillV1 } from '@/services/sale'
import { preserveEditedSaleRowLocations } from '@/services/pda/location'
import { listOffsetCreditPoolV1 } from '@/services/customerSettlement'
import { saleSaveWarning, pendingSaleOffsetActions } from '@/services/models/saleSaveWarning'
import { useQuery } from '@/composables/useQuery'
import { useSaleSettlement } from '@/composables/useSaleSettlement'
import { toNumber, fix2 } from '@/utils/number'
import SaleBasicInfoCard from '@/components/domain/sale/SaleBasicInfoCard.vue'
import SaleBottleLinesCard from '@/components/domain/sale/SaleBottleLinesCard.vue'
import SaleDepositCard from '@/components/domain/sale/SaleDepositCard.vue'
import SaleTruckCard from '@/components/domain/sale/SaleTruckCard.vue'
import SaleAgentSaleCard from '@/components/domain/sale/SaleAgentSaleCard.vue'
import SaleSettlementCard from '@/components/domain/sale/SaleSettlementCard.vue'

const props = defineProps({
	recordId: { type: String, default: '' }
})

const recordId = toRef(props, 'recordId')
const { canPageAction } = useAuthGuard()
const SALE_LIST_REFRESH_KEY = 'sale:list:refresh'
const APPLY_OFFSET_CREDIT_PERMISSION_PATH = '/pages/sale/apply-offset-credit'

const form = ref({
	date: '',
	customerId: '',
	customerName: '',
	settlementCustomerId: '',
	settlementCustomerName: '',
	effectiveDefaultUnitPrice: null,
	effectiveDefaultPriceUnit: '',
	effectivePriceSource: '',
	settlementDefaultUnitPrice: null,
	settlementDefaultPriceUnit: '',
	deliveryMan1: '',
	deliveryMan2: '',
	vehicleNo: '',
	settlementMode: 'sale',
	bizMode: 'bottle',
	priceUnit: 'kg',
	unitPrice: '',
	remark: '',
	ticketImage: '',
	ticketImages: []
})

const flow = ref({
	flowPrev: '',
	flowCurr: '',
	flowVolume: '',
	flowRatio: ''
})

const truck = ref({
	truckNo: '',
	truckOutGross: '',
	truckBackGross: '',
	truckSettleTare: '',
	truckSettleGross: '',
	truckGrossDiff: '',
	truckSaleNet: ''
})

const settlement = ref({
	paymentStatus: 'unpaid',
	paymentMethod: 'on_account',
	amountReceived: '',
	roundingAmount: '',
	applyOffsetCredit: false,
	offsetEnabled: false,
	paymentNote: ''
})

const outItems = ref([])
const deferredVersions = ref(null)
const backItems = ref([])
const depositRows = ref([])
const agentSaleRows = ref([])
const submitting = ref(false)
const submittingMode = ref('')
const fleetBackfillLoading = ref(false)
const fleetBackfillModal = ref({
	visible: false,
	data: null,
	syncLoadAndUnload: true
})
const pendingWebSave = ref(false)
const webSaveReview = ref(null)
const savedThisPage = ref(false)
onMounted(refreshPendingWebSave)
const originLocationContext = ref(null)
const ticketImages = ref([])
const offsetCreditLoading = ref(false)
const offsetCreditAvailable = ref(0)
const externalReceiptRounding = ref(0)
let offsetCreditFetchSeq = 0

const showBottleBlocks = computed(() => form.value.bizMode === 'bottle')
const showTruckBlocks = computed(() => form.value.bizMode === 'truck')
const showAgentBlocks = computed(() => form.value.bizMode === 'agent_sale')
const showSettlementBlocks = computed(() => form.value.settlementMode !== 'customer_flow')
const ticketImageUploading = computed(() => ticketImages.value.some((item) => Boolean(item?.uploading)))
const canCreateBusiness = computed(() => canPageAction('/pages/sale/edit', 'create'))
const canUpdateBusiness = computed(() => canPageAction('/pages/sale/edit', 'update'))
const canUpdateSettlement = computed(() => canPageAction('/pages/sale/settlement', 'update'))
const canApplyOffsetCredit = computed(() => canPageAction(APPLY_OFFSET_CREDIT_PERMISSION_PATH, 'update'))
const canApplyOffsetCreditInCurrentMode = computed(() => Boolean(recordId.value) && canApplyOffsetCredit.value)
const applyOffsetDisabledReason = computed(() =>
	!recordId.value
		? '使用冲抵款请保存后在编辑态处理'
		: (canApplyOffsetCredit.value ? '' : '当前账号无使用冲抵款权限，请联系超级管理员授权')
)
const canEditBusinessContent = computed(() =>
	recordId.value ? canUpdateBusiness.value : canCreateBusiness.value
)
const canEditSettlement = computed(() =>
	Boolean(recordId.value) && showSettlementBlocks.value && canUpdateSettlement.value
)
const canEditNewSettlement = computed(() =>
	!recordId.value && showSettlementBlocks.value && canCreateBusiness.value
)
const canEditSettlementControls = computed(() => canEditSettlement.value || canEditNewSettlement.value)
const canEditOffsetEnabled = computed(() =>
	showSettlementBlocks.value && canEditSettlementControls.value
)
const canSaveBusiness = computed(() =>
	recordId.value ? canUpdateBusiness.value : canCreateBusiness.value
)
const canShowFleetBackfillButton = computed(() => {
	if (recordId.value || !canSaveBusiness.value || !showBottleBlocks.value) return false
	if (pendingWebSave.value || savedThisPage.value || webSaveReview.value?.pending) return false
	return Boolean(String(form.value?.vehicleNo || '').trim())
})
const canSaveSettlement = computed(() => canEditSettlement.value)
const submittingBusiness = computed(() => submitting.value && submittingMode.value === 'business')
const submittingSettlement = computed(() => submitting.value && submittingMode.value === 'settlement')
const settlementReadonlyHint = computed(() => {
	if (!showSettlementBlocks.value) return ''
	if (!recordId.value) return '新建保存会同时保存本单收款结算；使用冲抵款请保存后在编辑态处理。'
	if (!canUpdateSettlement.value) return '当前账号无收款结算权限，仅可查看。'
	return ''
})

const bizModeLabel = computed(() => {
	const map = {
		bottle: '瓶装',
		truck: '整车',
		agent_sale: '代理出站'
	}
	return map[form.value.bizMode] || form.value.bizMode || '-'
})

const { summary: settlementSummary, validate: validateSettlement } = useSaleSettlement({
	form,
	outItems,
	backItems,
	agentSaleRows,
	truck,
	flow,
	settlement
})
const effectiveShouldReceive = computed(() => {
	const num = Number(settlementSummary.value?.settledAmount)
	return Number.isFinite(num) ? fix2(num) : 0
})
const manualAmountReceived = computed(() => {
	const num = Number(settlement.value?.amountReceived)
	return Number.isFinite(num) ? fix2(num) : 0
})
const externalReceiptRoundingAmount = computed(() => {
	const num = Number(externalReceiptRounding.value)
	return Number.isFinite(num) && num > 0 ? fix2(num) : 0
})
const normalizedOffsetCreditAvailable = computed(() => {
	const num = Number(offsetCreditAvailable.value)
	return Number.isFinite(num) && num > 0 ? fix2(num) : 0
})
const expectedOffsetAppliedAmount = computed(() => {
	if (!showSettlementBlocks.value || !settlement.value?.applyOffsetCredit) return 0
	if (!canApplyOffsetCreditInCurrentMode.value) return 0
	if (effectiveShouldReceive.value <= 0) return 0
	const outstanding = fix2(
		effectiveShouldReceive.value - manualAmountReceived.value - externalReceiptRoundingAmount.value
	)
	if (outstanding <= 0) return 0
	return fix2(Math.min(normalizedOffsetCreditAvailable.value, outstanding))
})
const finalAmountReceivedPreview = computed(() =>
	fix2(manualAmountReceived.value + externalReceiptRoundingAmount.value + expectedOffsetAppliedAmount.value)
)
const accountingCustomerId = computed(() =>
	String(form.value.settlementCustomerId || form.value.customerId || '').trim()
)
const settlementCustomerDisplayName = computed(() => {
	const deliveryName = String(form.value.customerName || '').trim()
	const settlementName = String(form.value.settlementCustomerName || '').trim()
	if (!settlementName || settlementName === deliveryName) return ''
	return settlementName
})
const autoPaymentStatus = computed(() =>
	resolvePaymentStatusByAmount(effectiveShouldReceive.value, finalAmountReceivedPreview.value)
)

const depositSummaryHint = computed(() => {
	const dateText = form.value.date ? `截至${form.value.date}` : '截至当前'
	return `按送达地点和实际出回瓶计算（${dateText}）`
})

const depositMerged = computed(() => {
	if (form.value.bizMode !== 'bottle') return { count: 0, list: [], raw: '' }
	const baseList = Array.isArray(depositData.value?.bottles) ? depositData.value.bottles : []
	const set = new Set(baseList.map(normalizeBottleNo).filter(Boolean))

 const outs = extractBottleNos(outItems.value), backs = extractBottleNos(backItems.value)
  outs.forEach(no => set.add(no))
  if (!outs.length && !backs.length) extractBottleNos(depositRows.value).forEach(no => set.add(no))
  backs.forEach(no => set.delete(no))

	const list = Array.from(set).filter(Boolean).sort()
	return { count: list.length, list, raw: list.join(' / ') }
})

function normalizeIdValue(value) {
	if (value == null) return null
	if (typeof value === 'object') {
		return value.$oid || value.oid || value.id || value._id || null
	}
	const text = String(value).trim()
	return text || null
}

function resolveOffsetEnabled(doc, fallback = false) {
	const raw = doc?.offset_enabled
	if (raw == null || raw === '') return Boolean(fallback)
	if (typeof raw === 'boolean') return raw
	if (typeof raw === 'number') return raw !== 0
	const text = String(raw).trim().toLowerCase()
	if (!text) return Boolean(fallback)
	if (['1', 'true', 'yes', 'y', 'on'].includes(text)) return true
	if (['0', 'false', 'no', 'n', 'off'].includes(text)) return false
	return Boolean(fallback)
}

function resolvePaymentStatusByAmount(shouldReceive, amountReceived) {
	const should = fix2(toNumber(shouldReceive, 0))
	const received = fix2(toNumber(amountReceived, 0))
	if (should <= 0) return 'paid'
	if (received <= 0) return 'unpaid'
	if (received >= should || Math.abs(received - should) < 0.01) return 'paid'
	return 'partial'
}

function extractBottleNos(rows) {
	return (rows || [])
		.map((row) => normalizeBottleNo(row?.bottle_no))
		.filter(Boolean)
}

function toNullableNumber(value) {
	if (value === '' || value == null) return null
	const num = Number(value)
	return Number.isFinite(num) ? num : null
}

function formatTruckWeight(value) {
	const num = Number(value)
	if (!Number.isFinite(num)) return ''
	if (Number.isInteger(num)) return String(num)
	return num.toFixed(6).replace(/\.?0+$/, '')
}

function normalizeTruckNoByRule(value) {
	const raw = String(value || '').trim().toUpperCase().replace(/\s+/g, '')
	if (!raw) return ''
	const prefixed = raw.match(/^TRUCK[-_]?([A-Z0-9]+)$/)
	if (prefixed && prefixed[1]) return `TRUCK-${prefixed[1]}`
	const compact = raw.replace(/[^A-Z0-9\u4E00-\u9FA5]/g, '')
	if (!compact) return ''
	const plateMatch = compact.match(/^[\u4E00-\u9FA5][A-Z]([A-Z0-9]+)$/)
	const core = plateMatch && plateMatch[1] ? plateMatch[1] : compact
	return core ? `TRUCK-${core}` : ''
}

function resolveTruckReferenceNet(state) {
	const outGross = toNullableNumber(state?.truckOutGross)
	const backGross = toNullableNumber(state?.truckBackGross)
	if (outGross == null || backGross == null) return ''
	return formatTruckWeight(Math.max(outGross - backGross, 0))
}

function resolveTruckSettlementNet(state) {
	const settleGross = toNullableNumber(state?.truckSettleGross)
	const settleTare = toNullableNumber(state?.truckSettleTare)
	if (settleGross == null || settleTare == null) return ''
	return formatTruckWeight(Math.max(settleGross - settleTare, 0))
}

function normalizeTruckStateByPriceUnit() {
	const referenceNet = resolveTruckReferenceNet(truck.value)
	const settlementNet = resolveTruckSettlementNet(truck.value)
	truck.value.truckGrossDiff = referenceNet
	truck.value.truckSaleNet = form.value.priceUnit === 'kg' ? settlementNet : referenceNet
}

const { run: fetchDetail } = useQuery(
	async (id) => {
		const res = await getSaleV2({ _id: id })
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || '加载失败', icon: 'none' })
			return null
		}
		return res.data || null
	},
	{
		immediate: false,
		initialData: null,
		cacheTTL: 10000,
		throttleMs: 300,
		cacheKey: (id) => `sale:detail:${id}`
	}
)

const { data: depositData, error: depositError, loading: depositLoading, run: fetchDeposit, reset: resetDeposit } = useQuery(
  async (customerId, date, beforeSaleId) => {
    const res = await getCustomerDepositV1({ customerId, date, beforeSaleId, includePending: true })
    if (res?.code !== 0 || !Array.isArray(res.data?.bottles)) throw new Error(res?.msg || '客户存瓶读取未完成')
    return res.data
  }, { immediate: false }
)

watch(
	() => recordId.value,
	(id) => {
		const normalized = String(id || '')
		if (!normalized) {
			originLocationContext.value = null
			return
		}
		loadDetail(normalized)
	},
	{ immediate: true }
)

watch(
	() => [form.value.customerId, form.value.date, form.value.bizMode, recordId.value],
	([customerId, date, bizMode, beforeSaleId]) => {
		resetDeposit()
		if (bizMode !== 'bottle' || !customerId) {
			return
		}
		fetchDeposit(customerId, date, beforeSaleId)
	},
	{ immediate: true }
)

watch(
	() => [accountingCustomerId.value, form.value.settlementMode],
	([customerId, settlementMode]) => {
		if (!customerId || settlementMode === 'customer_flow') {
			offsetCreditFetchSeq += 1
			offsetCreditAvailable.value = 0
			offsetCreditLoading.value = false
			settlement.value.applyOffsetCredit = false
			return
		}
		loadOffsetCreditAvailability(customerId)
	},
	{ immediate: true }
)

watch(
	() => form.value.priceUnit,
	(priceUnit, prevPriceUnit) => {
		if (!priceUnit || priceUnit === prevPriceUnit) return
		if (form.value.bizMode === 'truck') {
			normalizeTruckStateByPriceUnit()
		}
		if (priceUnit === 'm3') {
			form.value.settlementMode = 'customer_flow'
			settlement.value.paymentMethod = 'on_account'
			return
		}
		if (form.value.settlementMode === 'customer_flow') {
			form.value.settlementMode = 'sale'
		}
	}
)

watch(
	() => [form.value.bizMode, form.value.vehicleNo],
	([mode, vehicleNo], [prevMode, prevVehicleNo] = []) => {
		if (mode !== 'truck') return
		const nextAutoTruckNo = normalizeTruckNoByRule(vehicleNo)
		if (!nextAutoTruckNo) return
		const currentTruckNo = normalizeTruckNoByRule(truck.value.truckNo)
		const prevAutoTruckNo = normalizeTruckNoByRule(prevVehicleNo)
		const switchedToTruck = prevMode !== 'truck'
		if (!currentTruckNo || switchedToTruck || (prevAutoTruckNo && currentTruckNo === prevAutoTruckNo)) {
			truck.value.truckNo = nextAutoTruckNo
		}
	}
)

watch(
	() => settlement.value.paymentStatus,
	(status) => {
		const current = String(status || '').trim()
		if (!current) return
		if (current === 'unpaid' || current === '未付款') {
			settlement.value.paymentMethod = 'on_account'
			return
		}
		if (!settlement.value.paymentMethod || settlement.value.paymentMethod === 'on_account') {
			settlement.value.paymentMethod = 'cash'
		}
	},
	{ immediate: true }
)

watch(
	() => autoPaymentStatus.value,
	(status) => {
		if (!showSettlementBlocks.value) return
		if (settlement.value.paymentStatus === status) return
		settlement.value.paymentStatus = status
	},
	{ immediate: true }
)

watch(
	() => form.value.bizMode,
	(mode, prevMode) => {
		if (!mode || mode === prevMode) return
			if (mode === 'bottle') {
				truck.value = {
				truckNo: '',
				truckOutGross: '',
				truckBackGross: '',
				truckSettleTare: '',
				truckSettleGross: '',
				truckGrossDiff: '',
				truckSaleNet: ''
				}
			agentSaleRows.value = []
			return
		}
		if (mode === 'truck') {
			outItems.value = []
			backItems.value = []
			depositRows.value = []
			agentSaleRows.value = []
			return
		}
			if (mode === 'agent_sale') {
				outItems.value = []
				backItems.value = []
				depositRows.value = []
				truck.value = {
				truckNo: '',
				truckOutGross: '',
				truckBackGross: '',
				truckSettleTare: '',
				truckSettleGross: '',
				truckGrossDiff: '',
				truckSaleNet: ''
				}
		}
	}
)

async function loadDetail(id, options = {}) {
	const data = await fetchDetail(id, { force: options.force === true })
	if (!data || recordId.value !== id) return
	const doc = data
	webSaveReview.value = doc.web_save_review || null
	externalReceiptRounding.value = Math.max(toNumber(doc.receipt_rounding_amount, 0), 0)
	form.value = {
		date: doc.date || '',
		customerId: doc.delivery_customer_id || doc.customer_id || '',
		customerName: doc.delivery_customer_name || doc.customer_name || '',
		settlementCustomerId: doc.customer_id || '',
		settlementCustomerName: doc.customer_name || '',
		effectiveDefaultUnitPrice: null,
		effectiveDefaultPriceUnit: '',
		effectivePriceSource: '',
		settlementDefaultUnitPrice: null,
		settlementDefaultPriceUnit: '',
		vehicleNo: doc.car_no || '',
		settlementMode: (doc.price_unit || 'kg') === 'm3' ? 'customer_flow' : (doc.settlement_mode || 'sale'),
		priceUnit: doc.price_unit || 'kg',
		unitPrice: doc.unit_price == null ? '' : String(doc.unit_price),
		remark: doc.remark || '',
		ticketImage: doc.ticket_image || '',
		ticketImages: [],
		bizMode: doc.biz_mode || 'bottle',
		deliveryMan1: '',
		deliveryMan2: ''
	}
	const delivery = String(doc.delivery_man || '')
	const parts = delivery.split(' / ')
	form.value.deliveryMan1 = parts[0] || ''
	form.value.deliveryMan2 = parts[1] || ''

	flow.value = {
		flowPrev: doc.flow_index_prev == null ? '' : String(doc.flow_index_prev),
		flowCurr: doc.flow_index_curr == null ? '' : String(doc.flow_index_curr),
		flowVolume: doc.flow_volume_m3 == null ? '' : String(doc.flow_volume_m3),
		flowRatio: doc.flow_theory_ratio == null ? '' : String(doc.flow_theory_ratio)
	}

	truck.value = {
		truckNo: doc.truck_no || '',
		truckOutGross: doc.truck_out_gross == null ? '' : String(doc.truck_out_gross),
		truckBackGross: doc.truck_back_gross == null ? '' : String(doc.truck_back_gross),
		truckSettleTare: doc.truck_settle_tare == null ? '' : String(doc.truck_settle_tare),
		truckSettleGross: doc.truck_settle_gross == null ? '' : String(doc.truck_settle_gross),
		truckGrossDiff: doc.truck_gross_diff == null ? '' : String(doc.truck_gross_diff),
		truckSaleNet: doc.truck_sale_net == null ? '' : String(doc.truck_sale_net)
	}
	normalizeTruckStateByPriceUnit()

	settlement.value = {
		paymentStatus: doc.payment_status || 'unpaid',
		paymentMethod: doc.payment_method || ((doc.payment_status || 'unpaid') === 'unpaid' ? 'on_account' : 'cash'),
		amountReceived: doc.amount_received == null ? '' : String(doc.amount_received),
		roundingAmount: doc.rounding_amount == null ? '' : String(doc.rounding_amount),
		applyOffsetCredit: false,
		offsetEnabled: resolveOffsetEnabled(doc, true),
		paymentNote: doc.payment_note || ''
	}

	outItems.value = Array.isArray(doc.out_items)
		? doc.out_items.map((row, index) => ({
			bottle_no: row.bottle_no || '',
			bottle_id: row.bottle_id || null,
			gross: row.gross == null ? '' : String(row.gross),
			tare: row.tare == null ? '' : String(row.tare),
			net: row.net == null ? '' : String(row.net),
			netManual: false,
			originLocationKey: row?.scan_location && typeof row.scan_location === 'object' ? `${id}:out:${index}` : '',
			suggestions: []
		}))
		: []
	deferredVersions.value = doc.mobile_back_weight_deferred ? {
		expected_pda_append_revision: doc.pda_append_revision || 0,
		expected_deferred_back_revision: doc.deferred_back_revision || 0,
		expected_updated_at: doc.updated_at
	} : null
	backItems.value = Array.isArray(doc.back_items)
		? doc.back_items.map((row, index) => ({
			bottle_no: row.bottle_no || '',
			bottle_id: row.bottle_id || null,
			gross: row.gross == null ? '' : String(row.gross),
			tare: row.tare == null ? '' : String(row.tare),
			net: row.net == null ? '' : String(row.net),
			netManual: false,
			originLocationKey: row?.scan_location && typeof row.scan_location === 'object' ? `${id}:back:${index}` : '',
			suggestions: []
		}))
		: []
	depositRows.value = Array.isArray(doc.deposit_rows)
		? doc.deposit_rows.map((row) => ({
			bottle_no: row.bottle_no || '',
			bottle_id: row.bottle_id || null,
			suggestions: []
		}))
		: []
	agentSaleRows.value = Array.isArray(doc.agent_sale_items)
		? doc.agent_sale_items.map((row) => ({
			bottle_no: row.bottle_no || '',
			bottle_id: row.bottle_id || null,
			fill_weight: row.fill_weight == null ? '' : String(row.fill_weight),
			address: row.address || '',
			filling_record_id: normalizeIdValue(row.filling_record_id),
			suggestions: []
		}))
		: []

	originLocationContext.value = {
		recordId: id,
		deliveryCustomerId: normalizeIdValue(doc.delivery_customer_id || doc.customer_id),
		carNo: String(doc.car_no || '').trim(),
		out: Array.isArray(doc.out_items)
			? doc.out_items.map((row, index) => ({
				originLocationKey: row?.scan_location && typeof row.scan_location === 'object' ? `${id}:out:${index}` : '',
				bottle_no: row?.bottle_no || '',
				bottle_id: row?.bottle_id || null,
				scan_location: row?.scan_location && typeof row.scan_location === 'object' ? { ...row.scan_location } : null
			}))
			: [],
		back: Array.isArray(doc.back_items)
			? doc.back_items.map((row, index) => ({
				originLocationKey: row?.scan_location && typeof row.scan_location === 'object' ? `${id}:back:${index}` : '',
				bottle_no: row?.bottle_no || '',
				bottle_id: row?.bottle_id || null,
				scan_location: row?.scan_location && typeof row.scan_location === 'object' ? { ...row.scan_location } : null
			}))
			: []
	}
	await applyTicketImages(Array.isArray(doc.ticket_images) ? doc.ticket_images : [doc.ticket_image || ''])
	const pending = pendingSaleOffsetActions(doc)
	if (options.showRecovery !== false && recordId.value === id && pending.data.warning) {
		await showSaleSaveWarning(pending, '本单有待核对的冲抵处理')
	}
}

async function loadOffsetCreditAvailability(customerId = form.value.customerId) {
	const targetCustomerId = String(customerId || '').trim()
	const fetchSeq = ++offsetCreditFetchSeq
	if (!targetCustomerId || !showSettlementBlocks.value) {
		offsetCreditAvailable.value = 0
		offsetCreditLoading.value = false
		settlement.value.applyOffsetCredit = false
		return
	}
	offsetCreditLoading.value = true
	let availableTotal = 0
	try {
		let page = 1
		let guard = 0
		while (guard < 200) {
			const res = await listOffsetCreditPoolV1({
				customerId: targetCustomerId,
				onlyUnallocated: true,
				page,
				pageSize: 200
			})
			if (fetchSeq !== offsetCreditFetchSeq) return
			if (res?.code !== 0) {
				availableTotal = 0
				break
			}
			const rows = Array.isArray(res?.data) ? res.data : []
			availableTotal = fix2(
				availableTotal + rows.reduce((sum, row) => sum + toNumber(row?.unallocated_amount, 0), 0)
			)
			const hasMore = Boolean(res?.paging?.hasMore)
			if (!hasMore || rows.length <= 0) break
			page += 1
			guard += 1
		}
	} catch (_) {
		if (fetchSeq !== offsetCreditFetchSeq) return
		availableTotal = 0
	} finally {
		if (fetchSeq !== offsetCreditFetchSeq) return
		offsetCreditAvailable.value = fix2(Math.max(availableTotal, 0))
		offsetCreditLoading.value = false
		if (offsetCreditAvailable.value <= 0 || !canApplyOffsetCreditInCurrentMode.value) settlement.value.applyOffsetCredit = false
	}
}

function syncSettlementStatusForSubmit() {
	if (!showSettlementBlocks.value) return
	if (!canApplyOffsetCreditInCurrentMode.value) settlement.value.applyOffsetCredit = false
	settlement.value.paymentStatus = autoPaymentStatus.value
	if (settlement.value.paymentStatus === 'unpaid') {
		settlement.value.paymentMethod = 'on_account'
		return
	}
	if (!settlement.value.paymentMethod || settlement.value.paymentMethod === 'on_account') {
		settlement.value.paymentMethod = 'cash'
	}
}

function refreshPendingWebSave() {
	try { pendingWebSave.value = Boolean(webSaleRecovery.read(recordId.value)) }
	catch (_) { pendingWebSave.value = true }
}

function acknowledgeWebSave(result) {
	try { webSaleRecovery.acknowledge(recordId.value, result?.data?.operation_id) } catch (_) { /* retain original recovery record */ }
	refreshPendingWebSave()
}

async function recoverWebSave() {
	if (submitting.value || savedThisPage.value) return
	submitting.value = true
	try {
		const original = webSaleRecovery.read(recordId.value)
		const result = await webSaleRecovery.resume(recordId.value)
		if (result.code !== 0) {
			await uni.showModal({ title: '原保存结果待确认', content: result.msg || '请稍后查询原操作，勿重新录入', showCancel: false })
			return
		}
		uni.setStorageSync(SALE_LIST_REFRESH_KEY, String(Date.now()))
		await uni.showModal({ title: '已确认原单保存成功', content: result.data?.warning || (result.data?.background_pending ? '单据已保存，关联处理由后台继续，请勿重复录入。' : '原单已保存，无需再次录入。'), showCancel: false })
		if (original?.action === 'updateSettlementV1') {
			acknowledgeWebSave(result)
			await loadDetail(recordId.value, { force: true, showRecovery: false })
		} else {
			savedThisPage.value = true
			acknowledgeWebSave(result)
			navigateAfterSave()
		}
	} catch (error) {
		await uni.showModal({ title: '原保存结果待确认', content: error.message || '查询失败，请稍后再查', showCancel: false })
	} finally { submitting.value = false; refreshPendingWebSave() }
}

async function onOpenFleetBackfillPreview() {
	if (submitting.value || fleetBackfillLoading.value || savedThisPage.value || !canShowFleetBackfillButton.value) return
	if (pendingWebSave.value) return recoverWebSave()
	if (!form.value.date) {
		uni.showToast({ title: '请选择销售日期', icon: 'none' })
		return
	}
	if (!form.value.customerId) {
		uni.showToast({ title: '请从列表选择客户', icon: 'none' })
		return
	}
	if (showSettlementBlocks.value) {
		syncSettlementStatusForSubmit()
		const validation = validateSettlement()
		if (!validation.ok) {
			uni.showToast({ title: validation.msg || '结算金额与付款状态不一致', icon: 'none' })
			return
		}
	}
	fleetBackfillLoading.value = true
	try {
		const res = await previewFleetBackfillV1({
			form: form.value,
			flow: flow.value,
			truck: truck.value,
			settlement: { ...settlement.value, applyOffsetCredit: false },
			outItems: outItems.value,
			backItems: backItems.value,
			depositRows: depositRows.value,
			agentSaleRows: agentSaleRows.value
		})
		if (res?.code !== 0 || !res?.data) {
			await uni.showModal({ title: '无法进行历史补录核查', content: res?.msg || '核查失败，请检查表单内容', showCancel: false })
			return
		}
		fleetBackfillModal.value = {
			visible: true,
			data: res.data,
			syncLoadAndUnload: true
		}
	} catch (err) {
		const failure = resolveSubmitFailure(err)
		await uni.showModal({ title: '历史补录核查失败', content: failure.message || '网络异常，请重试', showCancel: false })
	} finally {
		fleetBackfillLoading.value = false
	}
}

function closeFleetBackfillModal() {
	if (submitting.value) return
	fleetBackfillModal.value.visible = false
}

async function onConfirmFleetBackfill() {
	if (submitting.value || savedThisPage.value || !fleetBackfillModal.value.data?.canCommit) return
	const syncAll = Boolean(fleetBackfillModal.value.syncLoadAndUnload)
	submittingMode.value = 'business'
	submitting.value = true
	try {
		const result = await submitSale(true, {
			enabled: true,
			backfillLoad: syncAll,
			autoUnloadBack: syncAll
		})
		if (result?.code !== 0) {
			await uni.showModal({ title: '历史补录未保存', content: result?.msg || '保存失败，请核对后重试', showCancel: false })
			return
		}
		try {
			uni.setStorageSync(SALE_LIST_REFRESH_KEY, String(Date.now()))
		} catch (_) {
			// ignore storage failures
		}
		fleetBackfillModal.value.visible = false
		const warning = saleSaveWarning(result)
		if (warning) {
			await showSaleSaveWarning(result, '历史补录已保存，后续处理待核对')
		} else {
			uni.showToast({ title: '历史补录提交成功', icon: 'success' })
		}
		savedThisPage.value = true
		acknowledgeWebSave(result)
		navigateAfterSave()
	} catch (err) {
		const failure = resolveSubmitFailure(err)
		await uni.showModal({ title: '历史补录失败', content: failure.message || '保存失败', showCancel: false })
	} finally {
		submitting.value = false
		submittingMode.value = ''
		refreshPendingWebSave()
	}
}

async function onSubmitBusiness() {
	if (submitting.value || savedThisPage.value || webSaveReview.value?.pending || !canSaveBusiness.value) return
	if (pendingWebSave.value) return recoverWebSave()
	if (!form.value.date) {
		uni.showToast({ title: '请选择销售日期', icon: 'none' })
		return
	}
	if (!form.value.customerId) {
		uni.showToast({ title: '请从列表选择客户', icon: 'none' })
		return
	}
	if (!recordId.value && showSettlementBlocks.value) {
		syncSettlementStatusForSubmit()
		const validation = validateSettlement()
		if (!validation.ok) {
			uni.showToast({ title: validation.msg || '结算金额与付款状态不一致', icon: 'none' })
			return
		}
	}

	submittingMode.value = 'business'
	submitting.value = true
	try {
		let result = await submitSale(false)
		if (isBottleFlowWarningResult(result)) {
			const confirmRes = await uni.showModal({
				title: '请核对瓶号',
				content: buildBottleFlowWarningContent(result),
				confirmText: '继续提交',
				cancelText: '返回修改'
			})
			if (!confirmRes.confirm) return
			result = await submitSale(true)
		}
		if (result?.code !== 0) {
			if (result?.data?.offset_use?.status === 'pending') {
				await showSaleSaveWarning({ code: 0, data: { ...result.data, warning: result.msg } }, '本次未保存，原冲抵待核对')
				return
			}
			uni.showToast({ title: result?.msg || '保存失败', icon: 'none' })
			return
		}
		try {
			uni.setStorageSync(SALE_LIST_REFRESH_KEY, String(Date.now()))
		} catch (_) {
			// ignore storage failures
		}
		const savedWithOverride = Boolean(result?.data?.bottle_flow_warning_overridden) && Number(result?.data?.bottle_flow_warning_count || 0) > 0
		const warning = saleSaveWarning(result)
		if (warning) {
			await showSaleSaveWarning(result, '单据已保存，后续处理待核对')
		} else {
			uni.showToast({ title: savedWithOverride ? '已核对并保存' : '保存成功', icon: 'success' })
		}
		savedThisPage.value = true
		acknowledgeWebSave(result)
		navigateAfterSave()
	} catch (err) {
		const failure = resolveSubmitFailure(err)
		console.error('save sale failed', failure, err)
		if (failure.timeout) {
			await uni.showModal({
				title: '保存请求超时',
				content: `${failure.message}\n可能已保存成功，请返回销售列表刷新确认。`,
				showCancel: false,
				confirmText: '知道了'
			})
		} else if (failure.message && failure.message !== '保存失败') {
			await uni.showModal({
				title: '保存失败',
				content: failure.message,
				showCancel: false,
				confirmText: '知道了'
			})
		} else {
			uni.showToast({ title: '保存失败', icon: 'none' })
		}
	} finally {
		submitting.value = false
		submittingMode.value = ''
		refreshPendingWebSave()
	}
}

async function onSubmitSettlement() {
	if (submitting.value || savedThisPage.value || webSaveReview.value?.pending || !canSaveSettlement.value || !recordId.value) return
	if (pendingWebSave.value) return recoverWebSave()
	syncSettlementStatusForSubmit()
	const validation = validateSettlement()
	if (!validation.ok) {
		uni.showToast({ title: validation.msg || '结算金额与付款状态不一致', icon: 'none' })
		return
	}

	submittingMode.value = 'settlement'
	submitting.value = true
	let sourceSaved = false
	try {
		const result = await submitSaleSettlement()
		if (result?.code !== 0) {
			if (result?.data?.offset_use?.status === 'pending') {
				await showSaleSaveWarning({ code: 0, data: { ...result.data, warning: result.msg } }, '本次未保存，原冲抵待核对')
				return
			}
			uni.showToast({ title: result?.msg || '结算保存失败', icon: 'none' })
			return
		}
		try {
			uni.setStorageSync(SALE_LIST_REFRESH_KEY, String(Date.now()))
		} catch (_) {
			// ignore storage failures
		}
		sourceSaved = true
		const warning = saleSaveWarning(result)
		const reminder = warning ? '' : buildOverCollectionReminder()
		if (warning) {
			await showSaleSaveWarning(result, '结算已保存，后续处理待核对')
		} else if (reminder) {
			await uni.showModal({
				title: '结算保存成功',
				content: reminder,
				showCancel: false,
				confirmText: '知道了'
			})
		} else {
			uni.showToast({ title: '结算保存成功', icon: 'success' })
		}
		await loadDetail(recordId.value, { force: true, showRecovery: false })
		acknowledgeWebSave(result)
	} catch (err) {
		if (sourceSaved) {
			await uni.showModal({ title: '结算已保存', content: '页面刷新未完成，请刷新查看原单；不要重复保存。', showCancel: false })
			return
		}
		const failure = resolveSubmitFailure(err)
		console.error('save settlement failed', failure, err)
		if (failure.message && failure.message !== '保存失败') {
			await uni.showModal({
				title: '结算保存失败',
				content: failure.message,
				showCancel: false,
				confirmText: '知道了'
			})
		} else {
			uni.showToast({ title: '结算保存失败', icon: 'none' })
		}
	} finally {
		submitting.value = false
		submittingMode.value = ''
		refreshPendingWebSave()
	}
}

async function showSaleSaveWarning(result, title) {
	const tasks = [['offset_sync', '入池', '重试入池'], ['offset_use', '使用冲抵', '查询并继续冲抵']]
		.filter(([field]) => result?.data?.[field]?.status === 'pending' && result.data[field].sale_id)
	if (!tasks.length) {
		await uni.showModal({ title, content: saleSaveWarning(result), showCancel: false, confirmText: '知道了' })
		return
	}
	let refreshSaleId = ''
	for (const [index, [field, label, confirmText]] of tasks.entries()) {
		const operation = result.data[field]
		const answer = await uni.showModal({ title: tasks.length > 1 ? `${label}结果待核对` : title,
			content: index === 0 ? saleSaveWarning(result) : operation.warning || `${label}结果待核，请按原操作查询。`,
			showCancel: true, confirmText, cancelText: '稍后处理' })
		if (!answer.confirm) continue
		uni.showLoading({ title: `核对本单${label}...`, mask: true })
		let retry
		try { retry = field === 'offset_use' ? await retrySaleOffsetUseV1(operation.sale_id, operation.operation_id) : await retrySaleOffsetSyncV1(operation.sale_id, operation.operation_id) }
		catch (error) { retry = { code: 500, msg: error?.message || `${label}结果暂未确认，请稍后核对本单。` } }
		finally { uni.hideLoading() }
		refreshSaleId = operation.sale_id
		const outcome = retry?.data?.[field] || retry?.data || {}
		const warning = saleSaveWarning(retry) || String(outcome.warning || '')
		if (retry?.code === 0 && outcome.status === 'completed' && !warning && !outcome.balance_refresh_pending) {
			uni.showToast({ title: `本单${label}处理已完成`, icon: 'success' })
		} else {
			await uni.showModal({ title: retry?.code === 0 && outcome.status === 'completed' ? `${label}已完成，请核对汇总` : `单据已保存，${label}仍待核对`,
				content: warning || (outcome.balance_refresh_pending ? `${label}已完成，客户汇总刷新尚未完成，请刷新核对。` : retry?.msg) || `请稍后核对本单的${label}结果。`, showCancel: false, confirmText: '知道了' })
		}
	}
	if (refreshSaleId && recordId.value === refreshSaleId) await loadDetail(refreshSaleId, { force: true, showRecovery: false })
}

function buildOverCollectionReminder() {
	if (form.value.settlementMode === 'customer_flow') return ''
	const shouldReceive = Number(settlementSummary.value?.settledAmount)
	const amountReceived = Number(settlement.value?.amountReceived)
	if (!Number.isFinite(shouldReceive) || !Number.isFinite(amountReceived)) return ''
	if (shouldReceive <= 0) return ''
	const overAmount = Number((amountReceived - shouldReceive).toFixed(2))
	if (!(overAmount > 0)) return ''
	if (Boolean(settlement.value?.offsetEnabled)) {
		return `本单应收 ¥${shouldReceive.toFixed(2)}，实收 ¥${amountReceived.toFixed(2)}，多收 ¥${overAmount.toFixed(2)}。\n该差额将进入冲抵池，需在客户对账页手工分配。`
	}
	return `本单应收 ¥${shouldReceive.toFixed(2)}，实收 ¥${amountReceived.toFixed(2)}，多收 ¥${overAmount.toFixed(2)}。\n当前未勾选“是否冲抵”，该差额不会进入冲抵池。`
}

function resolveSubmitFailure(err) {
	const parts = [
		err?.userMessage,
		err?.result?.msg,
		err?.errMsg,
		err?.message,
		err?.cause?.userMessage,
		err?.cause?.result?.msg,
		err?.cause?.errMsg,
		err?.cause?.message
	]
	const message = parts
		.map((item) => String(item || '').trim())
		.find(Boolean) || '保存失败'
	const normalized = message.toLowerCase()
	const timeout = /timeout|timed out|超时|request:fail|network|网络异常/.test(normalized)
	return {
		message,
		timeout
	}
}

function onCancel() {
	uni.navigateBack({ delta: 1 })
}

function navigateAfterSave() {
	// 新建保存后固定返回销售列表；编辑保持返回上一页
	if (!recordId.value) {
		uni.redirectTo({ url: '/pages/sale/list' })
		return
	}
	uni.navigateBack({ delta: 1 })
}

async function submitSale(ignoreBottleFlowWarning = false, fleetBackfill = null) {
	const ticketImageIds = await ensureTicketImagesUploaded()
	const preservedOutItems = recordId.value
		? preserveEditedSaleRowLocations(outItems.value, {
			direction: 'out',
			originContext: originLocationContext.value,
			currentRecordId: recordId.value,
			currentDeliveryCustomerId: form.value.customerId,
			currentCarNo: form.value.vehicleNo
		})
		: outItems.value
	const preservedBackItems = recordId.value
		? preserveEditedSaleRowLocations(backItems.value, {
			direction: 'back',
			originContext: originLocationContext.value,
			currentRecordId: recordId.value,
			currentDeliveryCustomerId: form.value.customerId,
			currentCarNo: form.value.vehicleNo
		})
		: backItems.value
	const payload = {
		form: {
			...form.value,
			ticketImage: ticketImageIds[0] || '',
			ticketImages: ticketImageIds
		},
		flow: flow.value,
		truck: truck.value,
		settlement: recordId.value ? settlement.value : { ...settlement.value, applyOffsetCredit: false },
		outItems: preservedOutItems,
		backItems: preservedBackItems,
		depositRows: depositRows.value,
		agentSaleRows: agentSaleRows.value
	}
	try {
		const result = await (recordId.value
			? updateSaleV2({ _id: recordId.value, draft: payload, ignoreBottleFlowWarning, deferredVersions: deferredVersions.value, scanLocationManaged: true, webOperation: true })
			: createSaleV2(payload, { ignoreBottleFlowWarning, webOperation: true, fleetBackfill }))
		return result
	} catch (err) {
		const wrapped = new Error('云函数调用失败')
		wrapped.userMessage = String(err?.result?.msg || err?.errMsg || err?.message || '').trim()
		wrapped.cause = err
		throw wrapped
	}
}

async function submitSaleSettlement() {
	try {
		return await updateSaleSettlementV1({
			webOperation: true,
			_id: recordId.value,
			settlement: settlement.value
		})
	} catch (err) {
		const wrapped = new Error('云函数调用失败')
		wrapped.userMessage = String(err?.result?.msg || err?.errMsg || err?.message || '').trim()
		wrapped.cause = err
		throw wrapped
	}
}

async function chooseTicketImage() {
	try {
		const remain = Math.max(3 - ticketImages.value.length, 0)
		if (!remain) {
			uni.showToast({ title: '最多上传 3 张', icon: 'none' })
			return
		}
		const res = await uni.chooseImage({
			count: remain,
			sizeType: ['compressed'],
			sourceType: ['album', 'camera']
		})
		const paths = extractChooseImagePaths(res)
		if (!paths.length) return
		const merged = ticketImages.value.slice()
		for (const path of paths) {
			const localPath = String(path || '').trim()
			if (!localPath) continue
			const exists = merged.some((item) => String(item?.localPath || '') === localPath)
			if (exists) continue
			merged.push({
				fileId: '',
				localPath,
				previewUrl: localPath,
				uploading: false
			})
			if (merged.length >= 3) break
		}
		ticketImages.value = merged
		form.value.ticketImage = merged[0]?.fileId || ''
		form.value.ticketImages = merged.map((item) => item.fileId).filter(Boolean)
	} catch (err) {
		if (String(err?.errMsg || '').includes('cancel')) return
		uni.showToast({ title: '选择图片失败', icon: 'none' })
	}
}

function extractChooseImagePaths(res = null) {
	const merged = []
	const pushOne = (value) => {
		const path = String(value || '').trim()
		if (!path) return
		if (!merged.includes(path)) merged.push(path)
	}
	;(Array.isArray(res?.tempFilePaths) ? res.tempFilePaths : []).forEach(pushOne)
	;(Array.isArray(res?.apFilePaths) ? res.apFilePaths : []).forEach(pushOne)
	;(Array.isArray(res?.tempFiles) ? res.tempFiles : []).forEach((item) => {
		pushOne(item?.path)
		pushOne(item?.tempFilePath)
		pushOne(item?.apFilePath)
	})
	return merged
}

function removeTicketImage(index) {
	if (ticketImageUploading.value) return
	const list = ticketImages.value.slice()
	list.splice(index, 1)
	ticketImages.value = list
	const fileIds = list.map((item) => item.fileId).filter(Boolean)
	form.value.ticketImage = fileIds[0] || ''
	form.value.ticketImages = fileIds
}

function resolveTicketImagePreview(item) {
	if (!item) return ''
	return String(item.localPath || item.previewUrl || item.fileId || '').trim()
}

function previewTicketImage(index = 0) {
	const urls = ticketImages.value.map((item) => resolveTicketImagePreview(item)).filter(Boolean)
	if (!urls.length) return
	const current = urls[index] || urls[0]
	uni.previewImage({
		urls,
		current
	})
}

async function resolveTicketImageUrls(fileIds = []) {
	const normalized = Array.from(
		new Set((fileIds || []).map((item) => String(item || '').trim()).filter(Boolean))
	)
	if (!normalized.length) return []
	try {
		const res = await uniCloud.getTempFileURL({
			fileList: normalized
		})
		const list = Array.isArray(res?.fileList) ? res.fileList : []
		const urlMap = new Map()
		for (const item of list) {
			const fileId = String(item?.fileID || item?.fileId || '').trim()
			if (!fileId) continue
			urlMap.set(fileId, item?.tempFileURL || fileId)
		}
		return normalized.map((fileId) => urlMap.get(fileId) || fileId)
	} catch (err) {
		return normalized
	}
}

async function applyTicketImages(fileIds = []) {
	const normalized = Array.from(
		new Set((fileIds || []).map((item) => String(item || '').trim()).filter(Boolean))
	).slice(0, 3)
	if (!normalized.length) {
		ticketImages.value = []
		form.value.ticketImage = ''
		form.value.ticketImages = []
		return
	}
	const urls = await resolveTicketImageUrls(normalized)
	ticketImages.value = normalized.map((fileId, index) => ({
		fileId,
		localPath: '',
		previewUrl: urls[index] || fileId,
		uploading: false
	}))
	form.value.ticketImage = normalized[0] || ''
	form.value.ticketImages = normalized
}

async function ensureTicketImagesUploaded() {
	const list = ticketImages.value.slice(0, 3)
	const resultIds = []
	for (let i = 0; i < list.length; i += 1) {
		const item = list[i] || {}
		if (!item.localPath) {
			const fileId = String(item.fileId || '').trim()
			if (fileId) resultIds.push(fileId)
			continue
		}
		list[i] = { ...item, uploading: true }
		ticketImages.value = list.slice()
		try {
			const attempt = await tryUploadTicketImage({
				filePath: item.localPath,
				ext: resolveUploadExt(item.localPath),
				index: i
			})
			if (!attempt.fileId) throw attempt.error || new Error('上传结果缺少 fileID')
			list[i] = {
				fileId: attempt.fileId,
				localPath: '',
				previewUrl: item.previewUrl || item.localPath || '',
				uploading: false
			}
			resultIds.push(attempt.fileId)
			ticketImages.value = list.slice()
		} catch (err) {
			list[i] = { ...item, uploading: false }
			ticketImages.value = list.slice()
			const wrapped = new Error('销售底单上传失败')
			wrapped.userMessage = buildTicketUploadFailureMessage({
				index: i,
				error: err,
				localPath: item.localPath
			})
			wrapped.cause = err
			throw wrapped
		}
	}
	const normalized = Array.from(new Set(resultIds.map((id) => String(id || '').trim()).filter(Boolean))).slice(0, 3)
	form.value.ticketImage = normalized[0] || ''
	form.value.ticketImages = normalized
	return normalized
}

async function tryUploadTicketImage({ filePath = '', ext = '.jpg', index = 0 } = {}) {
	const normalizedPath = String(filePath || '').trim()
	if (!normalizedPath) {
		return { fileId: '', error: new Error('上传文件路径为空') }
	}
	const normalizedExt = String(ext || '').trim() || '.jpg'
	const cloudPath = `sale-ticket/${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${index}${normalizedExt}`
	try {
		const res = await uniCloud.uploadFile({
			fileType: 'image',
			cloudPath,
			filePath: normalizedPath
		})
			const fileId = resolveCloudFileIdFromUploadResult(res)
			if (fileId) return { fileId, error: null }
			const recoveredId = await recoverCloudFileIdByPath(cloudPath)
			if (recoveredId) return { fileId: recoveredId, error: null }
			return { fileId: '', error: new Error('上传结果缺少 fileID') }
		} catch (err) {
			const recoveredId = await recoverCloudFileIdByPath(cloudPath)
			if (recoveredId) return { fileId: recoveredId, error: null }
			return { fileId: '', error: err || new Error('uploadFile:fail') }
		}
}

function inferCloudSpaceId() {
	const candidates = []
	const pushOne = (value) => {
		const text = String(value || '').trim()
		if (!text) return
		const match = text.match(/^cloud:\/\/([^/]+)\//)
		if (!match || !match[1]) return
		const id = String(match[1]).trim()
		if (!id) return
		if (!candidates.includes(id)) candidates.push(id)
	}
	pushOne(form.value.ticketImage)
	;(Array.isArray(form.value.ticketImages) ? form.value.ticketImages : []).forEach(pushOne)
	;(Array.isArray(ticketImages.value) ? ticketImages.value : []).forEach((item) => {
		pushOne(item?.fileId)
		pushOne(item?.previewUrl)
	})
	return candidates[0] || 'env-00jxuffegf2n'
}

async function recoverCloudFileIdByPath(cloudPath = '') {
	const normalized = String(cloudPath || '').trim().replace(/^\/+/, '')
	if (!normalized) return ''
	const spaceId = inferCloudSpaceId()
	if (!spaceId) return ''
	const fileId = `cloud://${spaceId}/${normalized}`
	try {
		const res = await uniCloud.getTempFileURL({
			fileList: [fileId]
		})
		const list = Array.isArray(res?.fileList) ? res.fileList : []
		const hit = list.find((item) => {
			const id = String(item?.fileID || item?.fileId || '').trim()
			return id === fileId
		})
		if (!hit) return ''
		const code = Number(hit?.code)
		const tempUrl = String(hit?.tempFileURL || hit?.tempFileUrl || '').trim()
		if ((Number.isFinite(code) && code === 0) || tempUrl) return fileId
	} catch (_) {
		// ignore verify errors
	}
	return ''
}

function resolveCloudFileIdFromUploadResult(result = null) {
	const direct = String(result?.fileID || result?.fileId || '').trim()
	if (direct.startsWith('cloud://')) return direct
	const queue = [result]
	const seen = new Set()
	while (queue.length > 0) {
		const current = queue.shift()
		if (current == null) continue
		if (typeof current === 'string') {
			const text = String(current).trim()
			const match = text.match(/cloud:\/\/[^\s"'`\\]+/)
			if (match && match[0]) return match[0]
			if ((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']'))) {
				try {
					queue.push(JSON.parse(text))
				} catch (_) {
					// ignore parse error
				}
			}
			continue
		}
		if (typeof current !== 'object') continue
		if (seen.has(current)) continue
		seen.add(current)
		if (Array.isArray(current)) {
			current.forEach((item) => queue.push(item))
			continue
		}
		Object.keys(current).forEach((key) => queue.push(current[key]))
	}
	return ''
}

function resolveUploadExt(filePath) {
	const pathText = String(filePath || '').trim()
	const extMatch = pathText.match(/\.([a-zA-Z0-9]+)$/)
	if (extMatch && extMatch[1]) return `.${extMatch[1].toLowerCase()}`
	return '.jpg'
}

function buildTicketUploadFailureMessage({ index = 0, error = null, localPath = '' } = {}) {
	const raw = String(error?.errMsg || error?.message || 'uploadFile:fail').trim() || 'uploadFile:fail'
	const pathText = String(localPath || '').trim()
	const shortPath = pathText.length > 40 ? `...${pathText.slice(-40)}` : pathText
	if (/timeout|timed out|超时|network|网络|request:fail/i.test(raw)) {
		return `第 ${index + 1} 张底单上传超时或网络异常（${raw}）。请检查网络后重试。`
	}
	if (/no such file|not found|文件不存在|file not exist|路径为空/i.test(raw)) {
		return `第 ${index + 1} 张底单临时文件失效（${raw}）。请重新选择该图片后保存。`
	}
	return `第 ${index + 1} 张底单上传失败（${raw}${shortPath ? `，路径 ${shortPath}` : ''}）。`
}

function isBottleFlowWarningResult(result) {
	return Number(result?.code || 0) === 409
		&& Boolean(result?.data?.confirmable)
		&& String(result?.data?.warning_kind || '') === 'bottle_flow_mismatch'
		&& Array.isArray(result?.data?.warning_items)
		&& result.data.warning_items.length > 0
}

function buildBottleFlowWarningContent(result) {
	const items = Array.isArray(result?.data?.warning_items) ? result.data.warning_items : []
	const summaryText = String(result?.data?.summary_text || result?.msg || '发现瓶流转异常，请核对').trim()
	const preview = items.slice(0, 6).map((item, index) => {
		const directionText = item?.direction === 'back' ? '回瓶' : '出瓶'
		const bottleNo = String(item?.bottle_no || '-').trim() || '-'
		const reason = String(item?.reason || '').trim()
		return `${index + 1}. ${directionText} ${bottleNo}：${reason}`
	})
	if (items.length > preview.length) preview.push(`等 ${items.length} 条，请确认是否仍要继续提交。`)
	else preview.push('请确认是否仍要继续提交。')
	return [summaryText, '', ...preview].join('\n')
}
</script>

<style scoped>
.edit-container {
	padding-bottom: 48rpx;
	display: flex;
	flex-direction: column;
	gap: 24rpx;
}

.edit-header-card {
	box-shadow: 0 12rpx 32rpx rgba(15, 23, 42, 0.06);
}

.edit-header-info {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(240rpx, 1fr));
	gap: 20rpx;
}

.info-pill {
	display: flex;
	flex-direction: column;
	gap: 6rpx;
	padding: 16rpx 18rpx;
	background: #f8fafc;
	border: 1rpx solid #eef2f7;
	border-radius: 16rpx;
}

.pill-label {
	font-size: 20rpx;
	color: var(--crm-text-muted);
	text-transform: uppercase;
	letter-spacing: 0.6rpx;
}

.pill-value {
	font-size: 28rpx;
	color: var(--crm-text);
	font-weight: 700;
}

.form-body {
	display: flex;
	flex-direction: column;
	gap: 24rpx;
}

.submit-footer {
	display: flex;
	justify-content: flex-end;
	align-items: center;
	gap: 12rpx;
	padding: 8rpx 0 4rpx;
}

.section-popover-host {
	overflow: visible;
}

.section-popover-host :deep(.section__body) {
	overflow: visible;
}

.section-readonly {
	opacity: 0.72;
}

.section-readonly :deep(.section__body) {
	pointer-events: none;
}

.bottle-sections {
	display: flex;
	flex-direction: column;
	gap: 24rpx;
}

.deposit-summary {
	display: flex;
	flex-direction: column;
	gap: 6rpx;
	padding: 16rpx 18rpx;
	background: #f8fafc;
	border: 1rpx solid #eef2f7;
	border-radius: 16rpx;
	margin-bottom: 16rpx;
}

.deposit-summary__main {
	display: flex;
	align-items: center;
	gap: 12rpx;
}

.deposit-summary__label {
	font-size: 24rpx;
	color: #64748b;
}

.deposit-summary__value {
	font-size: 28rpx;
	font-weight: 700;
	color: #0f172a;
}

.deposit-summary__loading {
	font-size: 22rpx;
	color: #94a3b8;
}

.deposit-summary__hint {
	font-size: 22rpx;
	color: #94a3b8;
}

.deposit-summary__list {
	display: flex;
	flex-wrap: wrap;
	gap: 8rpx;
	max-height: 160rpx;
	overflow: auto;
	padding-right: 4rpx;
}

.deposit-summary__tag {
	padding: 6rpx 12rpx;
	border-radius: 999rpx;
	background: #fff;
	border: 1rpx solid #e2e8f0;
	font-size: 22rpx;
	color: #475569;
}

.deposit-summary__empty {
	font-size: 22rpx;
	color: #cbd5e1;
}

.settlement-mode-note {
	display: flex;
	flex-direction: column;
	gap: 8rpx;
	padding: 18rpx 20rpx;
	border: 1rpx solid #dbeafe;
	border-radius: 16rpx;
	background: #eff6ff;
}

.settlement-mode-note__title {
	font-size: 26rpx;
	font-weight: 700;
	color: #1d4ed8;
}

.settlement-mode-note__text {
	font-size: 22rpx;
	line-height: 1.6;
	color: #475569;
}

.settlement-readonly-note {
	margin-bottom: 14rpx;
	padding: 14rpx 16rpx;
	border-radius: 14rpx;
	background: #eff6ff;
	border: 1rpx solid #dbeafe;
	font-size: 22rpx;
	color: #1d4ed8;
	line-height: 1.5;
}

.settlement-external-note {
	margin-top: 14rpx;
	padding: 14rpx 16rpx;
	border-radius: 14rpx;
	background: #f8fafc;
	border: 1rpx solid #e2e8f0;
	display: flex;
	flex-direction: column;
	gap: 8rpx;
}

.settlement-external-note__row {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12rpx;
}

.settlement-external-note__label {
	font-size: 22rpx;
	color: #475569;
}

.settlement-external-note__value {
	font-size: 24rpx;
	font-weight: 700;
	color: #0f766e;
}

.settlement-external-note__hint {
	font-size: 20rpx;
	color: #64748b;
	line-height: 1.5;
}

.ticket-card {
	display: flex;
	flex-direction: column;
	gap: 16rpx;
}

.ticket-card__header {
	display: flex;
	align-items: flex-start;
	justify-content: space-between;
	gap: 24rpx;
}

.ticket-card__meta {
	display: flex;
	flex-direction: column;
	gap: 6rpx;
}

.ticket-card__title {
	font-size: 28rpx;
	font-weight: 700;
	color: #0f172a;
}

.ticket-card__hint {
	font-size: 22rpx;
	color: #94a3b8;
}

.ticket-card__preview-list {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(240rpx, 1fr));
	gap: 14rpx;
}

.ticket-card__preview-item {
	display: flex;
	flex-direction: column;
	gap: 10rpx;
}

.ticket-card__preview {
	width: 100%;
	height: 240rpx;
	border-radius: 20rpx;
	background: #f8fafc;
	border: 1rpx solid #e2e8f0;
}

.ticket-card__actions {
	display: flex;
	align-items: center;
	gap: 12rpx;
	flex-wrap: wrap;
}

.ticket-card__status {
	font-size: 22rpx;
	color: #64748b;
}

.ticket-card__empty {
	display: flex;
	flex-direction: column;
	gap: 8rpx;
	padding: 28rpx 24rpx;
	border-radius: 20rpx;
	background: #f8fafc;
	border: 1rpx dashed #cbd5e1;
}

.ticket-card__empty-title {
	font-size: 26rpx;
	font-weight: 700;
	color: #334155;
}

.ticket-card__empty-text {
	font-size: 22rpx;
	color: #94a3b8;
	line-height: 1.6;
}

@media (max-width: 600px) {
	.submit-footer {
		flex-direction: column-reverse;
		align-items: stretch;
	}

	.ticket-card__preview-list {
		grid-template-columns: 1fr;
	}
}

/* H5 mobile layout; keep desktop and native layouts intact. */
/* #ifdef H5 */
@media (max-width: 767px) {
 .edit-header-info { grid-template-columns:minmax(0,1fr); min-width:0; }
}
/* #endif */
.save-locked { pointer-events: none; opacity: 0.65; }
.backfill-mask {
	position: fixed;
	inset: 0;
	z-index: 1200;
	background: rgba(15, 23, 42, 0.55);
	display: flex;
	align-items: center;
	justify-content: center;
	padding: 24rpx;
}
.backfill-dialog {
	width: 100%;
	max-width: 960rpx;
	max-height: 86vh;
	background: #ffffff;
	border-radius: 24rpx;
	display: flex;
	flex-direction: column;
	overflow: hidden;
	box-shadow: 0 24rpx 64rpx rgba(15, 23, 42, 0.25);
}
.backfill-dialog__header {
	padding: 28rpx 32rpx 20rpx;
	border-bottom: 1rpx solid #e2e8f0;
	display: flex;
	flex-direction: column;
	gap: 6rpx;
}
.backfill-dialog__title {
	font-size: 32rpx;
	font-weight: 700;
	color: #0f172a;
}
.backfill-dialog__subtitle {
	font-size: 24rpx;
	color: #64748b;
}
.backfill-dialog__body {
	padding: 24rpx 32rpx;
	max-height: 58vh;
	box-sizing: border-box;
}
.backfill-alert {
	padding: 18rpx 20rpx;
	border-radius: 14rpx;
	margin-bottom: 20rpx;
	display: flex;
	flex-direction: column;
	gap: 6rpx;
}
.backfill-alert--danger {
	background: #fef2f2;
	border: 1rpx solid #fecaca;
	color: #b91c1c;
}
.backfill-alert--warn {
	background: #fffbeb;
	border: 1rpx solid #fde68a;
	color: #b45309;
}
.backfill-alert__title {
	font-size: 24rpx;
	font-weight: 700;
}
.backfill-alert__item {
	font-size: 23rpx;
	line-height: 1.5;
}
.backfill-summary-grid {
	display: grid;
	grid-template-columns: repeat(2, minmax(0, 1fr));
	gap: 16rpx;
	margin-bottom: 20rpx;
}
.backfill-summary-item {
	background: #f8fafc;
	border: 1rpx solid #e2e8f0;
	border-radius: 14rpx;
	padding: 16rpx 20rpx;
	display: flex;
	flex-direction: column;
	gap: 6rpx;
}
.backfill-summary-item__label {
	font-size: 22rpx;
	color: #64748b;
}
.backfill-summary-item__value {
	font-size: 28rpx;
	font-weight: 700;
	color: #0f172a;
}
.backfill-block {
	margin-bottom: 20rpx;
	padding: 18rpx 20rpx;
	border-radius: 14rpx;
	background: #f8fafc;
	border: 1rpx solid #e2e8f0;
	display: flex;
	flex-direction: column;
	gap: 8rpx;
}
.backfill-block__title {
	font-size: 25rpx;
	font-weight: 700;
	color: #1e293b;
}
.backfill-block__text {
	font-size: 23rpx;
	color: #475569;
	line-height: 1.5;
}
.backfill-row {
	display: flex;
	align-items: flex-start;
	gap: 14rpx;
	font-size: 23rpx;
	line-height: 1.5;
}
.backfill-row__no {
	min-width: 72rpx;
	font-weight: 700;
	color: #0f172a;
}
.backfill-row__detail {
	flex: 1;
	color: #334155;
}
.backfill-row__detail.is-error {
	color: #dc2626;
	font-weight: 600;
}
.backfill-option {
	display: flex;
	align-items: center;
	gap: 14rpx;
	padding: 18rpx 20rpx;
	border-radius: 14rpx;
	background: #eff6ff;
	border: 1rpx solid #bfdbfe;
	margin-bottom: 8rpx;
}
.backfill-checkbox {
	width: 34rpx;
	height: 34rpx;
	border-radius: 8rpx;
	border: 2rpx solid #2563eb;
	background: #ffffff;
	display: flex;
	align-items: center;
	justify-content: center;
	flex-shrink: 0;
}
.backfill-checkbox.is-checked {
	background: #2563eb;
}
.backfill-checkbox__mark {
	color: #ffffff;
	font-size: 22rpx;
	font-weight: 700;
}
.backfill-option__label {
	font-size: 25rpx;
	font-weight: 600;
	color: #1e3a8a;
}
.backfill-dialog__footer {
	padding: 20rpx 32rpx 28rpx;
	border-top: 1rpx solid #e2e8f0;
	display: flex;
	justify-content: flex-end;
	gap: 16rpx;
}
</style>
