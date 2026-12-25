<template>
	<view class="brief">
		<view class="brief__heading">
			<view class="brief__title-row">
				<text class="brief__title">经营简报</text>
				<text class="brief__meta">{{ rangeLabel }}</text>
			</view>
			<view class="brief__head-actions">
				<view class="brief__periods" aria-label="经营简报统计期间">
					<button role="button" tabindex="0" v-for="item in periods" :key="item.value" class="brief__period" :class="{ 'brief__period--active': period === item.value }" :aria-pressed="period === item.value" @click="changePeriod(item.value)" @keydown="activateOnKey($event, changePeriod, false, item.value)">{{ item.label }}</button>
				</view>
				<AppButton size="sm" kind="ghost" :disabled="loading || currentLoading" @click="refreshAll">刷新</AppButton>
			</view>
		</view>

		<view v-if="error" class="brief__issue" role="alert">
			<text>{{ readableError(error) }}{{ stale ? '；暂显示上次读取结果。' : '' }}</text>
			<AppButton size="sm" kind="ghost" :disabled="loading" @click="refresh">重试</AppButton>
		</view>
		<text v-else-if="loading && !result" class="brief__meta" role="status">正在读取经营简报…</text>
		<text v-if="result?.preview" class="brief__note">本地演示数据</text>

		<OperatingBriefSources v-if="sourceQuery" :data="sources" :query="sourceQuery" :loading="sourcesLoading" :error="sourcesError" :can-view="canView" @close="closeSources" @more="moreSources" @navigate="navigateTo" />

		<view class="brief__grid">
			<view class="brief__col">
				<view class="brief__panel">
					<OperatingBriefInsights
						:key="period"
						:can-view="canView"
						:analysis="result?.analysis"
						:operations="result?.operations"
						:business-range="result?.range"
						:period="period"
						:stale="stale"
						:loading="loading"
						:brief-error="error"
						:error="result?.analysis_error"
						:tank-loss="tankLoss"
						:tank-loss-stale="tankLossStale"
						:tank-loss-error="tankLossError"
						:tank-loss-loading="tankLossLoading"
						@sources="openSources"
					/>
				</view>

				<view v-if="showGasSection" class="brief__panel">
					<view class="brief__section-heading">
						<text class="brief__section-title">气量去向</text>
						<text class="brief__meta">{{ tankLoss?.measured_interval ? dateRange(tankLoss.range) : periodNoun }}</text>
					</view>
					<view v-if="tankLossError" class="brief__issue" role="alert">
						<text>{{ readableError(tankLossError) }}</text>
						<AppButton size="sm" kind="ghost" :disabled="tankLossLoading" @click="refreshTankLoss">重试</AppButton>
					</view>
					<text v-else-if="tankLossLoading && !tankLoss" class="brief__meta" role="status">正在读取气量数据…</text>

					<OperatingOutflowChart :outflow="tankLoss?.outflow" />

					<view class="brief__gas-actions">
						<AppButton v-if="measuredInterval" size="sm" kind="ghost" @click="setMeasuredInterval(false)">返回{{ periodNoun }}统计</AppButton>
						<AppButton v-else-if="boilerChannel?.measured_range" size="sm" kind="ghost" @click="setMeasuredInterval(true)">按抄表区间核算 · {{ dateRange(boilerChannel.measured_range) }}</AppButton>
						<button v-if="boilerIncomplete && canView('/pages/boiler/ledger')" role="button" tabindex="0" class="brief__text-button brief__text-button--warn" @click="navigateTo('/pages/boiler/ledger')" @keydown="activateOnKey($event, navigateTo, false, '/pages/boiler/ledger')">去补锅炉抄表 →</button>
					</view>

					<button role="button" tabindex="0" class="brief__gas-summary" :aria-expanded="expanded === 'loss'" @click="toggleDetail('loss')" @keydown="activateOnKey($event, toggleDetail, false, 'loss')">
						<view><text class="brief__meta">{{ gasOutflowLabel }}</text><text class="brief__subamount">{{ gasOutflowText }}</text></view>
						<view><text class="brief__meta">{{ tankLossSummaryLabel }}</text><text class="brief__subamount">{{ lossValueText }}</text></view>
						<text class="brief__link">{{ expanded === 'loss' ? '收起' : '依据 →' }}</text>
					</button>

					<view v-if="expanded === 'loss'" class="brief__detail brief__loss-detail">
						<template v-if="tankLoss">
							<view class="brief__detail-row"><view><text>期初估算</text><text class="brief__note">{{ tankSampleText(tankLoss.opening) }}</text></view><text>{{ evidenceWeight(tankLoss.opening?.weight_kg) }}</text></view>
							<view class="brief__detail-row"><text>期间入罐</text><text>{{ evidenceWeight(tankLoss.inbound_kg) }}</text></view>
							<view class="brief__detail-row"><view><text>期末估算</text><text class="brief__note">{{ tankSampleText(tankLoss.closing) }}</text></view><text>{{ evidenceWeight(tankLoss.closing?.weight_kg) }}</text></view>
							<view class="brief__detail-row"><text>主罐液位变化</text><text>{{ tankLevelChangeText }}</text></view>
							<view class="brief__detail-row"><text>储罐估算耗气</text><text>{{ evidenceWeight(tankConsumption) }}</text></view>
							<view class="brief__detail-row"><text>{{ gasOutflowLabel }}</text><text>{{ evidenceWeight(tankLoss.recorded_outflow_kg ?? tankLoss.outflow?.known_weight_kg) }}</text></view>
							<view class="brief__detail-row"><text>大罐差额</text><text>{{ evidenceWeight(tankLoss.estimated_loss_kg) }}</text></view>
							<text v-for="(issue, index) in tankLoss.issues" :key="index" class="brief__loss-issue">{{ issue.message }}</text>
						</template>
						<view class="brief__outflow-footer">
							<AppButton :disabled="tankLossLoading" size="sm" kind="ghost" @click="refreshTankLoss">重新核算</AppButton>
							<button v-if="canView('/pages/gas-in/list')" role="button" tabindex="0" class="brief__text-button" @click="navigateTo('/pages/gas-in/list')" @keydown="activateOnKey($event, navigateTo, false, '/pages/gas-in/list')">入库记录 →</button>
							<button v-if="canView('/pages/gas-closure/index')" role="button" tabindex="0" class="brief__text-button" @click="navigateTo('/pages/gas-closure/index')" @keydown="activateOnKey($event, navigateTo, false, '/pages/gas-closure/index')">天然气闭环 →</button>
						</view>
					</view>

					<view v-if="canReadCycle" class="brief__cycle">
						<view class="brief__section-heading">
							<text class="brief__label">钢瓶物理闭环（{{ periodNoun }}）</text>
							<button role="button" tabindex="0" class="brief__text-button" @click="navigateTo('/pages/bottle/loss')" @keydown="activateOnKey($event, navigateTo, false, '/pages/bottle/loss')">闭环看板 →</button>
						</view>
						<view v-if="cycle" class="brief__cycle-grid">
							<view><text class="brief__meta">已闭环 / 在途</text><text class="brief__cycle-val">{{ number(cycle.totals?.closed_count, 0) }} / {{ number(cycle.totals?.open_count, 0) }}</text></view>
							<view><text class="brief__meta">实测出瓶损耗</text><text class="brief__cycle-val">{{ cycleLossText(cycle.segments?.out_loss?.measured_ble) }}</text></view>
							<view><text class="brief__meta">实测回瓶损耗</text><text class="brief__cycle-val">{{ cycleLossText(cycle.segments?.return_loss?.measured_customer_ble) }}</text></view>
						</view>
						<text v-else-if="cycleLoading" class="brief__meta">正在读取闭环数据…</text>
						<button v-if="cycleMissedUnloadCount > 0 && canView('/pages/vehicle/list')" role="button" tabindex="0" class="brief__action-pill brief__action-pill--warn" @click="navigateTo('/pages/vehicle/list')" @keydown="activateOnKey($event, navigateTo, false, '/pages/vehicle/list')">
							<text>漏扫卸车 {{ number(cycleMissedUnloadCount, 0) }} 瓶</text>
							<text class="brief__link">去车辆调度补卸 →</text>
						</button>
						<button v-if="cycleBypassOutCount > 0" role="button" tabindex="0" class="brief__action-pill brief__action-pill--warn" @click="navigateTo('/pages/bottle/loss')" @keydown="activateOnKey($event, navigateTo, false, '/pages/bottle/loss')">
							<text>漏复秤/旁路出瓶 {{ number(cycleBypassOutCount, 0) }} 瓶{{ cycleBypassBottlePreview ? `（${cycleBypassBottlePreview}）` : '' }}</text>
							<text class="brief__link">去闭环看板核查 →</text>
						</button>
					</view>
				</view>
			</view>

			<view class="brief__col">
				<view v-if="showBusiness || showCash" class="brief__panel">
					<template v-if="showBusiness">
						<view class="brief__section-heading">
							<text class="brief__section-title">{{ periodNoun }}货款</text>
							<button role="button" :tabindex="result ? 0 : -1" :disabled="!result" :aria-expanded="expanded === 'business'" class="brief__text-button" @click="toggleDetail('business')" @keydown="activateOnKey($event, toggleDetail, !result, 'business')">{{ expanded === 'business' ? '收起' : '明细 →' }}</button>
						</view>
						<view class="brief__hero">
							<text class="brief__amount">{{ briefValueText(result?.business, 'net') }}</text>
							<view v-if="result?.business?.negative != null && result?.business?.negative !== 0" class="brief__net-equation">
								<text>正 {{ briefValueText(result?.business, 'positive') }}</text>
								<text>− 负 {{ briefValueText(result?.business, 'negative') }}</text>
							</view>
						</view>
						<view class="brief__settlement">
							<view class="brief__settlement-grid">
								<view><text class="brief__meta">已抵货款</text><text class="brief__subamount">{{ briefValueText(settlement, 'allocated') }}</text></view>
								<view><text class="brief__meta">抹零</text><text class="brief__subamount">{{ briefValueText(settlement, 'rounding') }}</text></view>
								<view><text class="brief__meta">还欠</text><text class="brief__subamount">{{ briefValueText(settlement, 'outstanding') }}</text></view>
							</view>
						</view>
						<view v-if="expanded === 'business' && result" class="brief__detail">
							<view class="brief__detail-row"><text>独立计费销售</text><text>{{ amountFor(result.business, 'sales') }}</text></view>
							<view class="brief__detail-row"><text>有效流量结算</text><text>{{ amountFor(result.business, 'flow') }}</text></view>
							<view class="brief__detail-row"><text>销售抹零 / 收款抹零</text><text>{{ amountFor(settlement, 'sale_rounding') }} / {{ amountFor(settlement, 'receipt_rounding') }}</text></view>
							<button v-if="canView('/pages/sale/list')" role="button" tabindex="0" class="brief__text-button" @click="navigateTo('/pages/sale/list')" @keydown="activateOnKey($event, navigateTo, false, '/pages/sale/list')">查看销售记录 →</button>
						</view>
					</template>

					<view v-if="showCash" class="brief__divider" :class="{ 'brief__divider--first': !showBusiness }">
						<view class="brief__section-heading">
							<text class="brief__section-title">{{ periodNoun }}收款</text>
							<button v-if="showCashDestinations" role="button" :tabindex="result ? 0 : -1" :disabled="!result" class="brief__text-button" :aria-expanded="expanded === 'cash'" @click="toggleDetail('cash')" @keydown="activateOnKey($event, toggleDetail, !result, 'cash')">去向 {{ expanded === 'cash' ? '−' : '+' }}</button>
						</view>
						<view class="brief__cash-grid">
							<view><text class="brief__meta">登记收款</text><text class="brief__subamount">{{ briefValueText(result?.cash, 'received') }}</text></view>
							<view v-if="!noCashRefund"><text class="brief__meta">退款</text><text class="brief__subamount">{{ briefValueText(result?.cash, 'refund') }}</text></view>
							<view v-if="!noCashRefund"><text class="brief__meta">净收款</text><text class="brief__subamount">{{ briefValueText(result?.cash, 'net') }}</text></view>
						</view>
						<view v-if="showCashDestinations && expanded === 'cash'" class="brief__detail">
							<template v-if="destinations?.complete">
								<view v-for="row in destinationRows" :key="row.key" class="brief__detail-row"><text>{{ row.label }}</text><text>{{ money(row.amount) }}</text></view>
							</template>
							<text v-else class="brief__loss-issue">有异常收款单需先处理，见下方待办。</text>
							<button v-if="canView('/pages/cashier/receipt-intake')" role="button" tabindex="0" class="brief__text-button" @click="navigateTo('/pages/cashier/receipt-intake')" @keydown="activateOnKey($event, navigateTo, false, '/pages/cashier/receipt-intake')">打开收款登记 →</button>
						</view>
					</view>

					<view v-if="reviewItems.length" class="brief__todo-wrap">
						<button role="button" tabindex="0" class="brief__action-pill brief__action-pill--warn" :aria-expanded="expanded === 'review'" @click="toggleDetail('review')" @keydown="activateOnKey($event, toggleDetail, false, 'review')">
							<text>{{ periodNoun }}有 {{ reviewItems.length }} 笔异常单据需处理</text>
							<text class="brief__link">{{ expanded === 'review' ? '收起' : '定位原单 →' }}</text>
						</button>
						<view v-if="expanded === 'review'" class="brief__review-list">
							<view v-for="item in reviewItems" :key="item.key" class="brief__review-item">
								<view>
									<text v-if="item.context" class="brief__label">{{ item.context }}</text>
									<text class="brief__note">{{ item.label }} · {{ item.message }}</text>
								</view>
								<view class="brief__review-actions">
									<button v-for="action in allowedActions(item)" :key="action.route" role="button" tabindex="0" class="brief__text-button" @click="navigateTo(action.route)" @keydown="activateOnKey($event, navigateTo, false, action.route)">{{ action.label }} →</button>
								</view>
							</view>
						</view>
					</view>
				</view>

				<view v-if="canReadCurrent" class="brief__panel">
					<view class="brief__section-heading">
						<text class="brief__section-title">当前客户资金</text>
						<text class="brief__meta">{{ currentTimeLabel }}</text>
					</view>
					<view v-if="currentError" class="brief__issue" role="alert">
						<text>{{ readableError(currentError) }}</text>
						<AppButton size="sm" kind="ghost" :disabled="currentLoading" @click="refreshCurrent">重试</AppButton>
					</view>
					<text v-else-if="currentLoading && !current" class="brief__meta" role="status">正在读取客户资金…</text>

					<view v-if="currentMetrics.length" class="brief__balances">
						<view v-for="item in currentMetrics" :key="item.key">
							<text class="brief__meta">{{ item.label }}</text>
							<text class="brief__balance-value">{{ money(item.amount) }}</text>
						</view>
					</view>

					<view v-if="displayRanking" class="brief__ranking">
						<view class="brief__section-heading">
							<text class="brief__label">欠款前三</text>
							<text v-if="displayRanking.items.length" class="brief__meta">占总欠款 {{ percentage(topShare) }}</text>
						</view>
						<template v-if="displayRanking.items.length">
							<button v-for="(item, index) in displayRanking.items" :key="item.customer_id" role="button" :tabindex="canView('/pages/customer/statement') ? 0 : -1" :disabled="!canView('/pages/customer/statement')" class="brief__rank-row" @click="openCustomer(item.customer_id)" @keydown="activateOnKey($event, openCustomer, !canView('/pages/customer/statement'), item.customer_id)">
								<text class="brief__rank">{{ index + 1 }}</text>
								<view class="brief__rank-name">
									<view class="brief__rank-title">
										<text>{{ item.name }}</text>
										<text v-if="item.has_pending_issues" class="brief__tag">待平</text>
									</view>
									<text v-if="item.code" class="brief__meta">{{ item.code }}</text>
								</view>
								<view class="brief__rank-amount">
									<text>{{ money(item.amount) }}</text>
									<text class="brief__meta">{{ percentage(item.share_of_total) }} <text v-if="canView('/pages/customer/statement')">→</text></text>
								</view>
							</button>
						</template>
						<text v-else class="brief__empty">暂无客户欠款</text>
					</view>

					<button v-if="current?.pending?.complete && current.pending.count > 0" role="button" tabindex="0" class="brief__action-pill" @click="navigateTo('/pages/cashier/receipt-intake')" @keydown="activateOnKey($event, navigateTo, false, '/pages/cashier/receipt-intake')">
						<text>待匹配收款 {{ number(current.pending.count, 0) }} 笔 · {{ money(current.pending.amount) }}</text>
						<text class="brief__link">去处理 →</text>
					</button>

					<view v-if="currentReviewItems.length" class="brief__todo-wrap">
						<button role="button" tabindex="0" class="brief__action-pill" :aria-expanded="expanded === 'current-review'" @click="toggleDetail('current-review')" @keydown="activateOnKey($event, toggleDetail, false, 'current-review')">
							<text>{{ pendingDebtCustomerCount > 0 ? `${pendingDebtCustomerCount} 户历史账待平` : `${currentReviewItems.length} 项客户账待处理` }}</text>
							<text class="brief__link">{{ expanded === 'current-review' ? '收起' : '逐户处理 →' }}</text>
						</button>
						<view v-if="expanded === 'current-review'" class="brief__review-list">
							<view v-for="item in currentReviewItems" :key="item.key" class="brief__review-item">
								<view>
									<text v-if="item.context" class="brief__label">{{ item.context }}</text>
									<text class="brief__note">{{ item.message }}</text>
								</view>
								<view class="brief__review-actions">
									<button v-for="action in allowedActions(item)" :key="action.route" role="button" tabindex="0" class="brief__text-button" @click="navigateTo(action.route)" @keydown="activateOnKey($event, navigateTo, false, action.route)">{{ action.label }} →</button>
								</view>
							</view>
						</view>
					</view>
				</view>
			</view>
		</view>

		<view v-if="showReportSection" class="brief__report">
			<button role="button" tabindex="0" class="brief__report-toggle" :aria-expanded="reportOpen" @click="toggleReport" @keydown="activateOnKey($event, toggleReport)"><text>业务明细与导出</text><text class="brief__link">{{ reportOpen ? '收起 −' : '展开 +' }}</text></button>
			<view v-if="reportOpen" class="brief__report-content">
				<view class="brief__report-toolbar">
					<view class="brief__report-periods"><button role="button" v-for="item in reportPeriods" :key="item.value" class="brief__text-button" :class="{ 'brief__text-button--active': reportPreset === item.value }" :aria-pressed="reportPreset === item.value" :tabindex="exporting ? -1 : 0" :aria-disabled="exporting" :disabled="exporting" @click="selectReportPreset(item.value)" @keydown="activateOnKey($event, selectReportPreset, exporting, item.value)">{{ item.label }}</button></view>
					<AppButton v-if="canReportExport" size="sm" kind="neutral" :disabled="!reportCanExport || downloading" :loading="exporting || downloading" @click="exportReport">导出完整日报</AppButton>
				</view>
				<text class="brief__meta">{{ dateRange(reportRange) }} · {{ report ? `${report.rows.length} 天` : '读取中' }}</text>
				<view v-if="reportError || exportError || downloadError" class="brief__issue" role="alert"><text>{{ readableError(reportError || exportError || downloadError) }}</text><AppButton v-if="reportError" size="sm" kind="ghost" :disabled="reportLoading" @click="refreshReport">重试</AppButton></view>
				<text v-if="canReportExport && report && report.exportEvidence && !report.exportEvidence.complete" class="brief__loss-issue">{{ report.exportEvidence?.issues?.[0]?.message || '存在未平账务，暂不能导出。' }}</text>
				<scroll-view v-if="report" scroll-x class="brief__report-scroll">
					<view class="brief__table" :style="reportTableStyle">
						<view class="brief__table-row brief__table-head" :style="reportRowStyle"><text>日期</text><template v-if="canReportSales"><text>销售净气量</text><text>交易客户</text></template><template v-if="canReportFillings"><text>钢瓶充装</text><text>地方车</text><text>车辆燃气加注</text><text>其他出罐</text></template></view>
						<view v-for="row in report.rows" :key="row.date" class="brief__table-row" :style="reportRowStyle">
							<text>{{ row.date.slice(5) }}</text>
							<template v-if="canReportSales">
								<view><text>{{ weight(row.saleWeightKg) }}</text><text class="brief__meta">{{ number(row.saleBottleCount) }} 瓶</text></view>
								<text>{{ number(row.saleCustomerCount) }} 户</text>
							</template>
							<template v-if="canReportFillings">
								<view><text>{{ weight(row.fillBottleWeightKg) }}</text><text class="brief__meta">{{ number(row.fillBottleCount) }} 瓶次</text></view>
								<view><text>{{ weight(row.localWeightKg) }}</text><text class="brief__meta">{{ number(row.localCount) }} 次</text></view>
								<view><text>{{ weight(row.vehicleWeightKg) }}</text><text class="brief__meta">{{ number(row.vehicleCount) }} 次</text></view>
								<view><text>{{ weight(row.otherWeightKg) }}</text><text class="brief__meta">{{ number(row.otherCount) }} 次</text></view>
							</template>
						</view>
					</view>
				</scroll-view>
			</view>
		</view>

		<view class="brief__footer">
			<text class="brief__meta">{{ result ? `更新于 ${dateTime(result.updated_at)}` : '' }}</text>
			<button role="button" tabindex="0" class="brief__text-button" :aria-expanded="showScope" @click="toggleScope" @keydown="activateOnKey($event, toggleScope)">{{ showScope ? '收起口径' : '口径说明' }}</button>
		</view>
		<view v-if="showScope" class="brief__scope">
			<text>期间切换仅影响销售、货款、收款、气量与物理闭环；当前客户欠款与可用款按实时原单余额汇总（含历史待平户），不互抵。</text>
			<text>大罐估算取期初与期末 15 分钟内最近一次主罐有效采样；钢瓶物理闭环按 M0–M4 蓝牙复秤实测口径统计 4 段损耗。</text>
		</view>
	</view>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { onHide, onShow } from '@dcloudio/uni-app'
import AppButton from '@/components/base/AppButton.vue'
import OperatingBriefInsights from './OperatingBriefInsights.vue'
import OperatingOutflowChart from './OperatingOutflowChart.vue'
import OperatingBriefSources from './OperatingBriefSources.vue'
import { useOperatingBrief } from '@/composables/dashboard/useOperatingBrief'
import { getBottleCycleDashboardV1 } from '@/services/api/bottleCycle'
import { tankLossPresentation, operatingReviewItems } from '@/services/mappers/operatingBrief'
import { buildDailyReportWorkbookXml, buildDailyReportExportFileName, downloadWorkbookFile } from './exportDailyReportWorkbook'

const props = defineProps({ canView: { type: Function, required: true } })
const emit = defineEmits(['navigate'])
const canReadSales = computed(() => props.canView('/pages/sale/list'))
const canReadStatement = computed(() => props.canView('/pages/customer/statement'))
const canReadBusiness = computed(() => canReadSales.value && canReadStatement.value)
const canReadCash = computed(() => props.canView('/pages/cashier/receipt-intake'))
const canReadFillings = computed(() => props.canView('/pages/filling/list'))
const canReadGasIn = computed(() => props.canView('/pages/gas-in/list'))
const canReadBrief = computed(() => canReadSales.value || canReadBusiness.value || canReadCash.value)
const canReadTankLoss = computed(() => canReadGasIn.value && canReadFillings.value)
const canReadDailyReport = computed(() => canReadSales.value || canReadFillings.value)
const canReadCurrent = computed(() => props.canView('/pages/customer/list'))
const canReadCycle = computed(() => props.canView('/pages/bottle/loss'))

const {
	sources, sourceQuery, sourcesLoading, sourcesError, openSources, closeSources, moreSources,
	period, result, loading, error, stale, selectPeriod, setVisible, refreshAll, refresh,
	current, currentLoading, currentError, refreshCurrent,
	tankLoss, tankLossLoading, tankLossError, tankLossStale, refreshTankLoss, measuredInterval, setMeasuredInterval,
	cycle, cycleLoading,
	reportOpen, reportPreset, reportRange, report, reportLoading, reportError,
	reportCanExport, exporting, exportError, toggleReport, selectReportPreset, refreshReport, prepareExport
} = useOperatingBrief({
	canReadBrief: () => canReadBrief.value,
	canReadTankLoss: () => canReadTankLoss.value,
	canReadDailyReport: () => canReadDailyReport.value,
	canReadCurrent: () => canReadCurrent.value,
	canReadCycle: () => canReadCycle.value,
	fetchCycle: getBottleCycleDashboardV1
})

function canSection(authKey, paths) {
	const flag = result.value?.authorized?.[authKey]
	if (flag === false) return false
	if (flag === true) return true
	return paths.every((p) => props.canView(p))
}
const showBusiness = computed(() => canSection('business', ['/pages/sale/list', '/pages/customer/statement']))
const showCash = computed(() => canSection('cash', ['/pages/cashier/receipt-intake']))
const showCashDestinations = computed(() => showCash.value && showBusiness.value)
const showGasSection = computed(() => canReadTankLoss.value)
const showReportSection = computed(() => canReadDailyReport.value)
const canReportSales = computed(() => report.value?.authorized?.sales ?? canReadSales.value)
const canReportFillings = computed(() => report.value?.authorized?.fillings ?? canReadFillings.value)
const canReportExport = computed(() => canReadSales.value && canReadFillings.value)
const reportColumnCount = computed(() => 1 + (canReportSales.value ? 2 : 0) + (canReportFillings.value ? 4 : 0))
const reportTableStyle = computed(() => ({ minWidth: `${Math.max(360, reportColumnCount.value * 110)}px` }))
const reportRowStyle = computed(() => {
	const cols = ['70px']
	if (canReportSales.value) cols.push('minmax(100px, 1fr)', '75px')
	if (canReportFillings.value) cols.push('repeat(4, minmax(110px, 1fr))')
	return { gridTemplateColumns: cols.join(' ') }
})

function readableError(value) {
	const text = String(value || '').trim()
	if (!text) return ''
	const lower = text.toLowerCase()
	if (lower.includes('timeout') || lower.includes('timed out') || text.includes('超时')) return '请求超时，请稍后重试'
	if (lower.includes('request:fail') || lower.includes('network') || lower.includes('failed to fetch') || lower.includes('econn')) return '网络异常，请重试'
	if (/\b50[0234]\b/.test(text)) return '服务繁忙，请稍后重试'
	if (/^[\x20-\x7e]+$/.test(text)) return '读取失败，请点击重试'
	return text
}
function briefValueText(domain, key) {
	if (loading.value && !result.value) return '读取中…'
	if (!result.value) return '—'
	return amountFor(domain, key)
}

const boilerChannel = computed(() => tankLoss.value?.outflow?.channels?.find(row => row.key === 'boiler'))
const boilerIncomplete = computed(() => Boolean(boilerChannel.value && boilerChannel.value.complete === false))
const gasOutflowLabel = computed(() => tankLoss.value?.outflow?.complete === false && tankLoss.value.outflow.known_weight_kg != null ? '已登记出罐（不含未抄锅炉）' : '已登记出罐')
const gasOutflowText = computed(() => {
	if (tankLossLoading.value && !tankLoss.value) return '读取中…'
	if (!tankLoss.value) return '—'
	return weight(tankLoss.value.outflow?.weight_kg ?? tankLoss.value.outflow?.known_weight_kg)
})
const tankLossSummaryLabel = computed(() => {
	if (tankLoss.value?.status === 'available' || tankLoss.value?.status === 'needs_review') return '大罐估算差额'
	return '主罐液位变化'
})
const tankLevelChangeText = computed(() => {
	const lvl = tankLoss.value?.level_change_kpa
	if (typeof lvl !== 'number') return '—'
	return `${lvl > 0 ? '+' : ''}${number(lvl, 2)} kPa`
})
const lossPresentation = computed(() => tankLossPresentation(tankLoss.value))
const lossValueText = computed(() => {
	if (tankLossLoading.value && !tankLoss.value) return '读取中…'
	const amount = lossPresentation.value.amount
	if (amount != null) return amount === 0 ? '0 kg' : amount < 1 ? '不足 1 kg' : `约 ${number(amount, 0)} kg`
	if (lossPresentation.value.needsReview && tankLoss.value?.estimated_loss_kg != null) return `${number(tankLoss.value.estimated_loss_kg, 0)} kg`
	if (typeof tankLoss.value?.level_change_kpa === 'number') return tankLevelChangeText.value
	return '—'
})
const tankConsumption = computed(() => tankLoss.value?.estimated_consumption_kg)

const cycleMissedUnloadCount = computed(() => Number(cycle.value?.totals?.missed_unload_pending_count || 0))
const cycleBypassOutCount = computed(() => Number(cycle.value?.totals?.bypass_out_count || 0))
const cycleBypassBottlePreview = computed(() => {
	const items = Array.isArray(cycle.value?.rankings?.bypass_out_items) ? cycle.value.rankings.bypass_out_items : []
	const unique = [...new Set(items.map(row => String(row?.bottle_no || '').trim()).filter(Boolean))]
	if (!unique.length) return ''
	return unique.length > 5 ? `${unique.slice(0, 5).join('、')} 等` : unique.join('、')
})
function cycleLossText(bucket) {
	if (!bucket || !bucket.count) return '暂无实测'
	const kg = Number(bucket.net_loss_kg || 0)
	return `${kg > 0 ? '+' : ''}${number(kg, 1)} kg (${bucket.count}瓶)`
}

const periods = [{ value: 'yesterday', label: '昨天' }, { value: 'today', label: '今天' }, { value: 'month', label: '本月' }]
const reportPeriods = [{ value: 'today', label: '今天' }, { value: 'yesterday', label: '昨天' }, { value: 'last3', label: '近三日' }, { value: 'last5', label: '近五日' }, { value: 'lastMonth', label: '上月' }, { value: 'month', label: '本月' }]
const expanded = ref('')
const showScope = ref(false)
const downloading = ref(false)
const downloadError = ref('')
let pageVisible = true

function number(value, digits = 3) {
	if (value == null || value === '' || !Number.isFinite(Number(value))) return '—'
	return Number(value).toLocaleString('en-US', { maximumFractionDigits: digits })
}
function money(value) { return value == null ? '—' : `¥${Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 })}` }
function weight(value) { return value == null ? '—' : `${number(value)} kg` }
function evidenceWeight(value) { return value == null ? '—' : weight(value) }
function tankSampleText(row) { return row ? `${dateTime(row.observed_at)} · ${number(row.level_kpa)} kPa` : '15分钟内无采样' }
function dateRange(range) { return range?.start === range?.end ? range?.start || '' : `${range?.start || ''} — ${range?.end || ''}` }
function dateTime(value) {
	if (value == null || value === '') return ''
	const date = typeof value === 'number' ? new Date(value < 1e12 ? value * 1000 : value) : new Date(value)
	if (!Number.isFinite(date.getTime())) return ''
	return new Date(date.getTime() + 8 * 3600000).toISOString().slice(5, 16).replace('T', ' ')
}
const rangeLabel = computed(() => result.value ? dateRange(result.value.range) : '')
const periodNoun = computed(() => period.value === 'month' ? '本月' : period.value === 'today' ? '今日' : '昨日')
function amountFor(domain, key, values = domain) { return domain?.complete === false ? '—' : money(values?.[key]) }
function percentage(value) { return `${number(value * 100, 1)}%` }
const settlement = computed(() => result.value?.business?.positive_settlement)
const destinations = computed(() => result.value?.cash?.destinations)
const noCashRefund = computed(() => result.value?.cash?.complete === true && result.value.cash.refund === 0 && result.value.cash.received === result.value.cash.net)

// 优先使用全量原单口径（含22户历史待平户），兼容旧后端自动回退到 verified_subtotal / debt_ranking
const currentMetrics = computed(() => {
	const cur = current.value?.current
	if (!cur) return []
	const out = []
	const debtAmount = cur.debt?.all_total ?? cur.debt?.verified_subtotal ?? cur.receivable
	if (debtAmount != null) out.push({ key: 'debt', label: '客户总欠款', amount: debtAmount })
	const fundsAmount = cur.available_funds?.all_total ?? cur.available_funds?.verified_subtotal ?? cur.prepay
	if (fundsAmount != null) out.push({ key: 'funds', label: '客户可用款', amount: fundsAmount })
	return out
})
const displayRanking = computed(() => {
	const cur = current.value?.current
	if (!cur) return null
	if (cur.debt_ranking_all) return cur.debt_ranking_all
	if (cur.debt_ranking?.complete) return cur.debt_ranking
	return null
})
const topShare = computed(() => (displayRanking.value?.items || []).reduce((sum, item) => sum + Number(item.share_of_total || 0), 0))
const currentTimeLabel = computed(() => current.value ? `实时 · ${dateTime(current.value.updated_at)}` : '实时')
const pendingDebtCustomerCount = computed(() => Number(current.value?.current?.debt?.coverage?.pending_customers || 0))

const destinationRows = computed(() => [
	['same_period', `${periodNoun.value}货款`], ['prior_period', '往期货款'], ['future_period', '后来货款'],
	['other', '其他账单'], ['refunded_after_or_current', '后续已退'], ['remaining_prepay', '预收未使用'],
	['remaining_settlement', '待匹配账单'], ['remaining_unknown', '余款待确认']
].map(([key, label]) => ({ key, label, amount: destinations.value?.[key] })))

// 本期真实单据异常（不含无主的历史背书）
const reviewItems = computed(() => {
	const data = result.value
	return operatingReviewItems([
		['货款', data?.business], ['结算', data?.business?.positive_settlement], ['收款', data?.cash],
		['收款凭据', data?.cash?.evidence], ['收款去向', data?.cash?.destinations], ['销售量', data?.operations]
	])
})
// 客户级真实待平事项（彻底排除 1-8 月历史 chain_evidence！）
const currentReviewItems = computed(() => operatingReviewItems([
	['客户欠款', current.value?.current?.debt],
	['客户可用款', current.value?.current?.available_funds],
	['待匹配收款', current.value?.pending]
]))

function allowedActions(item) { return item.actions.filter(action => props.canView(action.route.split('?')[0])) }
function openCustomer(id) { navigateTo(`/pages/customer/statement?_id=${encodeURIComponent(id)}`) }
function activateOnKey(event, action, disabled = false, value) {
	if (disabled || !['Enter', ' '].includes(event?.key)) return
	event.preventDefault()
	if (!event.repeat) action(value)
}
function navigateTo(route) { emit('navigate', route) }
function toggleScope() { showScope.value = !showScope.value }
function toggleDetail(value) { expanded.value = expanded.value === value ? '' : value }
function changePeriod(value) { expanded.value = ''; selectPeriod(value) }
async function exportReport() {
	if (downloading.value) return
	downloadError.value = ''
	const prepared = await prepareExport()
	if (!prepared || !prepared.isCurrent()) return
	downloading.value = true
	try {
		const workbook = buildDailyReportWorkbookXml({ summaryRows: prepared.summaryRows, salesRows: prepared.salesRows, periodLabel: dateRange(prepared.range) })
		if (!prepared.isCurrent()) return
		const downloaded = await downloadWorkbookFile(workbook, buildDailyReportExportFileName({ dateStart: prepared.range.start, dateEnd: prepared.range.end }))
		if (!downloaded && prepared.isCurrent()) downloadError.value = '当前端不支持文件下载，请在网页版导出'
	} catch (err) {
		if (prepared.isCurrent()) downloadError.value = err?.message || '导出失败'
	} finally { downloading.value = false }
}
function updateVisibility() { setVisible(pageVisible && (typeof document === 'undefined' || !document.hidden)) }
onShow(() => { pageVisible = true; updateVisibility() })
onHide(() => { pageVisible = false; updateVisibility() })
onMounted(() => {
	updateVisibility()
	if (typeof document !== 'undefined') document.addEventListener('visibilitychange', updateVisibility)
})
onBeforeUnmount(() => {
	pageVisible = false
	setVisible(false)
	if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', updateVisibility)
})
defineExpose({ refreshAll })
</script>

<style scoped>
.brief { min-width: 0; padding: 18px 20px; color: var(--crm-text); background: var(--crm-surface); border: 1px solid var(--crm-border); border-radius: var(--crm-radius-lg); }
.brief button { margin: 0; line-height: 1.5; font: inherit; color: inherit; cursor: pointer; box-sizing: border-box; }
.brief button::after { border: 0; }
.brief button:focus-visible { outline: 2px solid var(--crm-primary); outline-offset: 2px; }
.brief button[disabled] { cursor: default; }
.brief__heading, .brief__section-heading, .brief__footer, .brief__report-toolbar { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px 12px; }
.brief__title-row { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.brief__head-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.brief__title { font-size: 18px; font-weight: 600; }
.brief__periods { display: flex; padding: 3px; gap: 2px; background: var(--crm-bg); border-radius: 8px; }
.brief__period { min-height: 32px; padding: 4px 14px; border: 0; border-radius: 6px; background: transparent; color: var(--crm-text-muted) !important; font-size: 13px !important; }
.brief__period--active { color: var(--crm-primary) !important; background: var(--crm-surface); box-shadow: var(--crm-shadow-sm); font-weight: 500; }
.brief__meta { font-size: 12px; color: var(--crm-text-muted); line-height: 1.5; }
.brief__issue { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 12px; margin: 10px 0; padding: 8px 12px; border-radius: 6px; background: #fff8ed; color: #8b5014; font-size: 12px; }

/* 双端差异化布局：桌面双列紧凑网格，手机单列极简竖排 */
.brief__grid { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); gap: 16px; margin-top: 14px; align-items: start; }
.brief__col { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.brief__panel { padding: 14px 16px; border: 1px solid var(--crm-border-weak); border-radius: var(--crm-radius-md, 10px); background: var(--crm-surface); min-width: 0; }
.brief__divider { margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--crm-border-weak); }
.brief__divider--first { margin-top: 0; padding-top: 0; border-top: 0; }

.brief__section-title { font-size: 14px; font-weight: 600; }
.brief__label { font-size: 13px; font-weight: 600; }
.brief__amount { max-width: 100%; overflow-wrap: anywhere; font-size: clamp(22px, 2.4vw, 28px); font-weight: 600; line-height: 1.25; font-variant-numeric: tabular-nums; letter-spacing: -0.4px; }
.brief__link { color: var(--crm-primary); font-size: 12px; white-space: nowrap; flex-shrink: 0; }
.brief__loss-issue { display: block; color: #86500f; font-size: 12px; line-height: 1.6; margin-top: 6px; }
.brief__loss-detail { margin-top: 10px; }
.brief__loss-detail .brief__detail-row > text:last-child { flex-shrink: 0; }
.brief__gas-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 12px; margin-top: 4px; }
.brief__gas-summary { width: 100%; display: grid; grid-template-columns: 1.2fr 1fr auto; align-items: center; gap: 10px; border: 0; background: var(--crm-bg); padding: 9px 10px; border-radius: 6px; margin-top: 10px !important; text-align: left; min-height: 44px; }
.brief__gas-summary > view { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.brief__gas-summary .brief__subamount { font-size: 16px; }
.brief__outflow-footer { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 12px; padding-top: 6px; }

/* 钢瓶物理闭环摘要条 */
.brief__cycle { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--crm-border-weak); }
.brief__cycle-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin-top: 6px; }
.brief__cycle-grid > view { display: flex; flex-direction: column; gap: 2px; padding: 8px; border-radius: 6px; background: var(--crm-bg); }
.brief__cycle-val { font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; }

.brief__hero { display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px 12px; margin-top: 6px; }
.brief__net-equation { display: flex; flex-wrap: wrap; gap: 4px 10px; font-size: 12px; color: var(--crm-text-muted); font-variant-numeric: tabular-nums; }
.brief__settlement { padding: 10px 12px; margin-top: 8px; border-radius: 8px; background: var(--crm-bg); }
.brief__settlement-grid, .brief__cash-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin-top: 4px; }
.brief__settlement-grid > view, .brief__cash-grid > view, .brief__balances > view { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.brief__subamount { font-size: clamp(14px, 1.4vw, 18px); line-height: 1.35; font-weight: 600; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }

.brief__balances { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 14px; margin: 10px 0 6px; padding: 10px 12px; border-radius: 8px; background: var(--crm-bg); }
.brief__balance-value { font-size: clamp(16px, 1.7vw, 20px); font-weight: 600; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.brief__ranking { margin-top: 10px; }
.brief__rank-row { width: 100%; display: flex; align-items: center; gap: 8px; border: 0; border-top: 1px solid var(--crm-border-weak); background: transparent; padding: 7px 0; text-align: left; min-height: 42px; }
.brief__rank { color: var(--crm-text-muted); font-size: 12px; font-weight: 600; width: 16px; }
.brief__rank-name { flex: 1; min-width: 0; display: flex; flex-direction: column; font-size: 13px; overflow-wrap: anywhere; }
.brief__rank-title { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.brief__tag { font-size: 10px; padding: 1px 5px; border-radius: 4px; background: #fff3e0; color: #b45309; font-weight: 500; }
.brief__rank-amount { display: flex; flex-direction: column; align-items: flex-end; font-size: 14px; font-weight: 600; font-variant-numeric: tabular-nums; }
.brief__empty { display: block; padding: 10px 0 2px; font-size: 12px; color: var(--crm-text-muted); }

.brief__todo-wrap { margin-top: 10px; }
.brief__action-pill { width: 100%; display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 8px 10px; margin-top: 8px !important; border: 1px solid var(--crm-border-weak); border-radius: 6px; background: var(--crm-bg); color: var(--crm-text) !important; font-size: 12px; text-align: left; min-height: 40px; }
.brief__action-pill--warn { background: #fff8ed; border-color: #f3d7a8; color: #8b5014 !important; }
.brief__review-list { margin-top: 6px; padding: 4px 10px 8px; border-radius: 6px; background: var(--crm-bg); }
.brief__review-item { display: flex; flex-direction: column; gap: 2px; border-top: 1px solid var(--crm-border-weak); padding-top: 8px; margin-top: 6px; }
.brief__review-item:first-child { border-top: 0; margin-top: 0; padding-top: 4px; }
.brief__review-actions { display: flex; flex-wrap: wrap; gap: 0 12px; }
.brief__review-actions .brief__text-button { padding-left: 0; }

.brief__detail { display: flex; flex-direction: column; gap: 8px; padding: 12px; margin-top: 10px; border: 1px solid var(--crm-border-weak); border-radius: 8px; background: var(--crm-bg); }
.brief__detail-row { display: flex; justify-content: space-between; gap: 12px; font-size: 12px; font-variant-numeric: tabular-nums; }
.brief__note { display: block; color: var(--crm-text-muted); font-size: 12px; line-height: 1.5; }
.brief__text-button { min-height: 34px; padding: 4px 6px; border: 0; background: transparent; color: var(--crm-primary) !important; font-size: 12px !important; }
.brief__text-button--warn { color: #b45309 !important; font-weight: 500; }

.brief__report { margin-top: 12px; border-top: 1px solid var(--crm-border-weak); }
.brief__report-toggle { width: 100%; display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 10px 0 0; border: 0; background: transparent; text-align: left; font-size: 13px !important; font-weight: 500; }
.brief__report-content { display: flex; flex-direction: column; gap: 10px; padding-top: 10px; }
.brief__report-periods { display: flex; flex-wrap: wrap; gap: 3px; }
.brief__report-periods .brief__text-button { color: var(--crm-text-muted) !important; }
.brief__report-periods .brief__text-button--active { background: var(--crm-primary-weak); border-radius: 6px; color: var(--crm-primary) !important; }
.brief__report-scroll { width: 100%; min-width: 0; }
.brief__table { min-width: 720px; border: 1px solid var(--crm-border); border-radius: 6px; overflow: hidden; }
.brief__table-row { display: grid; grid-template-columns: 70px minmax(100px, 1fr) 75px repeat(4, minmax(110px, 1fr)); align-items: center; min-height: 52px; font-size: 12px; text-align: center; font-variant-numeric: tabular-nums; }
.brief__table-row + .brief__table-row { border-top: 1px solid var(--crm-border-weak); }
.brief__table-row > view { display: flex; flex-direction: column; gap: 2px; padding: 6px 4px; }
.brief__table-head { min-height: 34px; background: var(--crm-bg); color: var(--crm-text-muted); }

.brief__footer { margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--crm-border-weak); }
.brief__scope { display: flex; flex-direction: column; gap: 4px; margin-top: 6px; color: var(--crm-text-muted); font-size: 12px; line-height: 1.6; }

@media (max-width: 1024px) {
	.brief__grid { grid-template-columns: 1fr; gap: 12px; }
}
@media (max-width: 600px) {
	.brief { padding: 14px 12px 10px; }
	.brief__panel { padding: 12px; }
	.brief__title { font-size: 17px; }
	.brief__period { min-height: 38px; padding: 6px 14px; }
	.brief__settlement-grid, .brief__cash-grid { grid-template-columns: 1fr; gap: 6px; }
	.brief__settlement-grid > view, .brief__cash-grid > view { flex-direction: row; align-items: baseline; justify-content: space-between; }
	.brief__balances { grid-template-columns: 1fr; gap: 6px; }
	.brief__balances > view { flex-direction: row; align-items: baseline; justify-content: space-between; }
	.brief__cycle-grid { grid-template-columns: 1fr; gap: 6px; }
	.brief__cycle-grid > view { flex-direction: row; align-items: baseline; justify-content: space-between; }
	.brief__gas-summary { grid-template-columns: 1.15fr 1fr auto; gap: 6px; padding: 8px; }
	.brief__gas-summary .brief__subamount { font-size: 15px; }
}
</style>
