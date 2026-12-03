<template>
	<AppPage class="statement-theme" title="客户对账" :subtitle="subtitle" icon="wallet">
		<template #headerActions>
			<view class="statement-header-actions">
				<picker class="header-date-picker" mode="date" :value="datePickerValue(rowFilters.dateFrom)" @change="onRowsDateFromChange">
					<AppButton size="sm" kind="neutral" :disabled="rowsLoading || rowSummaryLoading || analysisLoading">{{ headerRowsDateFromText }}</AppButton>
				</picker>
				<picker class="header-date-picker" mode="date" :value="datePickerValue(rowFilters.dateTo)" @change="onRowsDateToChange">
					<AppButton size="sm" kind="neutral" :disabled="rowsLoading || rowSummaryLoading || analysisLoading">{{ headerRowsDateToText }}</AppButton>
				</picker>
				<AppButton size="sm" kind="primary" :loading="rowsLoading || rowSummaryLoading || analysisLoading" @click="searchRows(true)">查询日期</AppButton>
				<AppButton
					size="sm"
					:kind="rowsDatePreset === 'year' ? 'primary' : 'ghost'"
					:disabled="rowsLoading || rowSummaryLoading || analysisLoading"
					@click="onRowsYearQuick"
				>
					本年累计
				</AppButton>
				<AppButton
					size="sm"
					:kind="rowsDatePreset === 'month' ? 'primary' : 'ghost'"
					:disabled="rowsLoading || rowSummaryLoading || analysisLoading"
					@click="onRowsMonthQuick"
				>
					本月累计
				</AppButton>
				<AppButton
					size="sm"
					kind="outline"
					:loading="exportingStatement"
					:disabled="loading || rowsLoading || analysisLoading"
					@click="onExportStatement"
				>
					导出对账单
				</AppButton>
				<AppButton
					size="sm"
					kind="outline"
					:loading="exportingAccountingLedger"
					:disabled="loading || rowsLoading || analysisLoading"
					@click="onExportAccountingLedger"
				>
					会计导出
				</AppButton>
				<AppButton size="sm" kind="neutral" :disabled="loading || rowsLoading || analysisLoading" @click="refreshAll">刷新</AppButton>
				<AppButton size="sm" kind="neutral" @click="onBack">返回</AppButton>
			</view>
		</template>

		<template #highlights>
			<view class="summary-row">
				<AppStatCard class="summary-card" label="应收余额(未扣冲抵)" :value="formatSummaryMoney(summaryReceivableBalanceDisplay)" hint="元" icon="alert" />
				<AppStatCard class="summary-card" label="可抵扣余额" :value="formatSummaryMoney(summaryDeductibleBalanceDisplay)" hint="元" icon="check-circle" />
				<AppStatCard class="summary-card" label="净欠款(扣抵扣后)" :value="formatSummaryMoney(summaryNetBalanceDisplay)" hint="元" icon="wallet" @click="onOpenNetDebtSaleSources" />
				<AppStatCard class="summary-card" label="最近回款" :value="summaryLastReceiptText" hint="日期" icon="calendar" />
			</view>
		</template>

		<view class="content-shell">
			<text v-if="refreshingAfterSave" class="section-hint">已保存，正在刷新账务数据…</text>
			<AppSection title="客户总览">
				<view class="overview-grid overview-grid--identity">
					<view class="overview-item">
						<text class="overview-label">客户名称</text>
						<text class="overview-value">{{ customer.name || '-' }}</text>
					</view>
					<view class="overview-item">
						<text class="overview-label">联系人</text>
						<text class="overview-value">{{ customer.contact || '-' }}</text>
					</view>
					<view class="overview-item">
						<text class="overview-label">电话</text>
						<text class="overview-value">{{ customer.phone || '-' }}</text>
					</view>
					<view class="overview-item">
						<text class="overview-label">计价单位</text>
						<text class="overview-value">{{ priceUnitText(customer.default_price_unit) }}</text>
					</view>
					<view class="overview-item">
						<text class="overview-label">默认单价</text>
						<text class="overview-value">{{ defaultUnitPriceText }}</text>
					</view>
				</view>
				<view class="overview-grid overview-grid--finance">
					<view class="overview-item">
						<view class="overview-label-line"><text class="overview-label">{{ periodIsYear ? '本年营收' : '期间营收' }}</text><AppButton class="revenue-detail-button" size="sm" kind="ghost" :disabled="!periodReport" @click="revenueDetailOpen = true">明细</AppButton></view>
						<text class="overview-value">{{ periodMoney('business_revenue') }}</text>
						<text class="overview-meta">不含历史转入</text>
					</view>
					<view class="overview-item">
						<text class="overview-label">期间应收合计</text>
						<text class="overview-value">{{ periodMoney('receivable_total') }}</text>
						<text class="overview-meta">含历史款项 {{ periodMoney('historical_receivable') }}</text>
					</view>
					<view class="overview-item">
						<text class="overview-label">{{ periodIsYear ? '本年实际收款' : '期间实际收款' }}</text>
						<text class="overview-value">{{ periodMoney('cash_received') }}</text>
						<text class="overview-meta">其中收回历史欠款 {{ periodMoney('historical_debt_collected') }}</text>
						<text class="overview-meta">{{ periodIsYear ? '本年' : '期间' }}{{ hasAdjustmentSummary ? '净抹零' : '抹零汇总' }} {{ netRoundingText }} · 不计实际收款</text>
						<text v-if="periodReport?.settlement_fee_total > 0" class="overview-meta">收款手续费 {{ periodMoney('settlement_fee_total') }} · 不计到账或抹零</text>
						<text class="overview-meta">按收款日期</text>
					</view>
					<view class="overview-pair">
						<view class="overview-item">
							<text class="overview-label">其中预付款</text>
							<text class="overview-value money-inline"><text class="money-symbol">¥</text><text class="money-number">{{ formatMoney(overviewPrepayManualBalance) }}</text></text>
						</view>
						<view class="overview-item">
							<text class="overview-label">其中待分配收款</text>
							<text class="overview-value money-inline"><text class="money-symbol">¥</text><text class="money-number">{{ formatMoney(overviewReceiptUnallocatedBalance) }}</text></text>
						</view>
					</view>
					<view class="overview-pair">
						<view class="overview-item">
							<text class="overview-label">其中冲抵池</text>
							<text class="overview-value money-inline"><text class="money-symbol">¥</text><text class="money-number">{{ formatMoney(overviewOffsetCreditBalance) }}</text></text>
						</view>
						<view class="overview-item">
							<text class="overview-label">期间退款</text>
							<text class="overview-value">{{ periodMoney('refund_total') }}</text>
							<text class="overview-meta">扣除退款后的净收款 {{ periodMoney('net_cash_received') }}</text>
							<text v-if="periodReport?.refund_source_pending_total > 0" class="overview-meta">当前退款来源待核 ¥{{ formatMoney(periodReport.refund_source_pending_total) }}，余额尚未扣除，请先补关联。</text>
						</view>
					</view>
				</view>
				<view class="overview-scope">
					<text class="overview-meta">统计{{ periodScopeText }}</text>
					<text v-if="overviewScopeText !== periodScopeText" class="overview-meta">预付款、待分配收款与冲抵池{{ overviewScopeText }}</text>
				</view>
				<view v-if="periodReport?.manual_review || outstandingPeriodIssues(periodReport).length" class="overview-review" :class="{ 'overview-review--pending': outstandingPeriodIssues(periodReport).length }">
						<text v-if="periodReport?.manual_review" class="overview-meta">{{ periodReport.manual_review.note }}</text>
						<text v-if="outstandingPeriodIssues(periodReport).length" class="overview-meta">{{ outstandingPeriodIssues(periodReport).length }} 项账务依据待核，相关合计暂不显示</text>
						<text v-for="(issue, index) in outstandingPeriodIssues(periodReport).slice(0, 3)" :key="index" class="overview-meta">{{ describePeriodSummaryIssue(issue) }}</text>
				</view>

			</AppSection>

			<view id="statement-workspace-nav" class="workspace-nav">
				<view class="workspace-context"><text class="workspace-customer">{{ customer.name || '客户对账' }}</text><text>{{ periodScopeText }}</text><text class="workspace-debt-link" role="button" tabindex="0" @click="onOpenNetDebtSaleSources" @keydown.enter="onOpenNetDebtSaleSources">净欠款 <text class="workspace-balance">{{ formatSummaryMoney(summaryNetBalanceDisplay) }}</text></text></view>
				<view class="workspace-tabs" role="tablist" aria-label="客户对账工作区">
					<button v-for="tab in workspaceTabs" :key="tab.value" class="workspace-tab" :class="{ 'workspace-tab--active': activeWorkspace === tab.value }" role="tab" :aria-selected="activeWorkspace === tab.value" @click="onWorkspaceChange(tab.value)">{{ tab.label }}</button>
				</view>
			</view>

			<view class="workspace-panels">
			<view v-show="activeWorkspace === 'operations'" id="statement-operation-section">
				<AppSection class="operation-section" title="账务操作">
					<template #actions>
					<view v-if="activeOperationTab === 'opening_debt'" class="section-actions">
						<AppButton size="sm" kind="ghost" @click="resetOpeningDebtForm">重置</AppButton>
						<AppButton v-if="isEditingOpeningDebt" size="sm" kind="outline" @click="cancelOpeningDebtEditing">取消编辑</AppButton>
						<AppButton size="sm" kind="primary" :loading="openingDebtSubmitting" @click="onCreateOpeningDebtEntry">
							{{ openingDebtPrimaryActionLabel }}
						</AppButton>
					</view>
					<view v-else-if="activeOperationTab === 'other_fee'" class="section-actions">
						<AppButton size="sm" kind="ghost" @click="resetOtherFeeForm">重置</AppButton>
						<AppButton v-if="isEditingOtherFee" size="sm" kind="outline" @click="cancelOtherFeeEditing">取消编辑</AppButton>
						<AppButton size="sm" kind="primary" :loading="otherFeeSubmitting" @click="onCreateOtherFeeEntry">
							{{ otherFeePrimaryActionLabel }}
						</AppButton>
					</view>
					<view v-else-if="activeOperationTab === 'prepay'" class="section-actions">
						<AppButton size="sm" kind="ghost" @click="resetPrepayForm">重置</AppButton>
						<AppButton size="sm" kind="primary" :loading="prepaySubmitting" @click="onCreatePrepayEntry">录入预付</AppButton>
					</view>
					<view v-else-if="activeOperationTab === 'offset_entry'" class="section-actions">
						<AppButton size="sm" kind="ghost" @click="resetOffsetEntryForm">重置</AppButton>
						<AppButton size="sm" kind="neutral" @click="activeOperationTab = 'offset'">去冲抵分配</AppButton>
						<AppButton size="sm" kind="primary" :loading="offsetEntrySubmitting" @click="onCreateOffsetEntry">录入冲抵池</AppButton>
					</view>
					<view v-else-if="activeOperationTab === 'offset'" class="section-actions">
						<AppButton size="sm" kind="ghost" @click="onResetOffsetAction">重置</AppButton>
						<AppButton v-if="isOffsetAdjustmentActive" size="sm" kind="outline" @click="cancelOffsetAdjustment">取消调整</AppButton>
						<AppButton size="sm" kind="neutral" :loading="offsetPoolLoading || offsetHistoryLoading" @click="refreshOffsetSection(true)">刷新冲抵</AppButton>
						<AppButton
							size="sm"
							kind="primary"
							:loading="offsetAllocating"
							:disabled="!isOffsetAdjustmentActive && !offsetPendingBatch && !offsetPendingRelease && !offsetRecoveryError && selectedOffsetReceiptCount <= 0"
							@click="onSubmitOffsetAction"
						>
							{{ offsetPendingRelease ? '查询删除结果' : (isOffsetAdjustmentActive ? '保存调整' : (offsetPendingBatch || offsetRecoveryError ? '继续上次冲抵' : '提交冲抵')) }}
						</AppButton>
					</view>
					<view v-else-if="activeOperationTab === 'receipt'" class="section-actions">
						<AppButton size="sm" kind="ghost" @click="onResetReceiptAction">重置</AppButton>
						<AppButton v-if="isReceiptAdjustmentActive" size="sm" kind="outline" @click="cancelReceiptEditing">取消</AppButton>
						<AppButton size="sm" kind="neutral" :disabled="isEditingReceipt" :loading="previewing" @click="onPreview">预览分配</AppButton>
						<AppButton size="sm" kind="primary" :disabled="loading || refreshingAfterSave" :loading="receiptPrimaryActionLoading" @click="onCreateAutoReceipt">{{ receiptPrimaryActionLabel }}</AppButton>
						<AppButton size="sm" kind="outline" :disabled="isReceiptAdjustmentActive || !receiptPreviewReady || previewing || loading || refreshingAfterSave" :loading="confirming" @click="onConfirmAllocation">确认入账</AppButton>
					</view>
				</template>

				<view class="operation-head">
					<text class="operation-current">当前操作：{{ activeOperationTabLabel }}</text>
				</view>
				<view class="operation-tabs-scroll">
					<AppTabs :model-value="activeOperationTab" :items="operationTabs" @update:modelValue="onOperationTabChange" />
				</view>
				<view class="operation-content">
				<view v-if="operationSummaryItems.length" class="operation-summary-strip">
					<view
						v-for="item in operationSummaryItems"
						:key="item.key"
						class="operation-summary-card"
						:class="[
							`operation-summary-card--${item.tone || 'neutral'}`,
							{ 'operation-summary-card--pending': item.pending }
						]"
					>
						<text class="operation-summary-card__label">{{ item.label }}</text>
						<text class="operation-summary-card__value">{{ item.value }}</text>
						<text v-if="item.meta" class="operation-summary-card__meta">{{ item.meta }}</text>
					</view>
				</view>
				<text v-if="['receipt', 'prepay', 'deposit'].includes(activeOperationTab)" class="section-hint section-hint--warning">
					财务手工收款、预付和押金入口继续保留；若款项已有出纳到账原单，请到“出纳到账”处理原气款或查看押金流水，避免重复登记。
				</text>

				<view v-if="activeOperationTab === 'receipt'" class="operation-panel receipt-workspace">
					<view class="receipt-workspace__form">
					<view class="receipt-grid receipt-grid--four">
						<AppInput
							v-model="receiptForm.amount"
							label="收款金额(元)"
							:placeholder="moneyInputPlaceholder"
							size="sm"
							:readonly="isReceiptAmountReadonly"
							@blur="onReceiptAmountBlur"
						/>
						<AppInput
							v-model="receiptForm.roundingAmount"
							label="抹零金额(元)"
							:placeholder="moneyInputPlaceholder"
							size="sm"
							:readonly="isReceiptRoundingReadonly"
							@blur="onReceiptRoundingAmountBlur"
						/>
						<picker class="picker-block" mode="date" :value="datePickerValue(receiptForm.bizDate)" :disabled="isReceiptImmutableReadonly" @change="onBizDateChange">
							<AppInput v-model="receiptForm.bizDate" label="业务日期" placeholder="选择日期" prefix-icon="calendar" readonly size="sm" />
						</picker>
						<picker
							class="picker-block"
							mode="selector"
							:range="receiptPaymentMethodOptions"
							range-key="label"
							:value="receiptPaymentMethodIndex"
							:disabled="isReceiptImmutableReadonly"
							@change="onReceiptPaymentMethodChange"
						>
							<AppInput :model-value="receiptPaymentMethodLabel" label="收款方式" placeholder="请选择收款方式" readonly size="sm" />
						</picker>
						<picker
							class="picker-block"
							mode="selector"
							:range="receiptAllocationModeOptions"
							range-key="label"
							:value="receiptAllocationModeIndex"
							@change="onReceiptAllocationModeChange"
						>
							<AppInput :model-value="receiptAllocationModeLabel" label="分配模式" placeholder="请选择模式" readonly size="sm" />
						</picker>
						<picker v-if="receiptForm.allocationMode === 'period'" class="picker-block" mode="date" :value="datePickerValue(receiptForm.allocationStartDate)" @change="onAllocationStartDateChange">
							<AppInput v-model="receiptForm.allocationStartDate" label="分配开始日期" placeholder="选择日期" prefix-icon="calendar" readonly size="sm" />
						</picker>
						<picker v-if="receiptForm.allocationMode === 'period'" class="picker-block" mode="date" :value="datePickerValue(receiptForm.allocationEndDate)" @change="onAllocationEndDateChange">
							<AppInput v-model="receiptForm.allocationEndDate" label="分配结束日期" placeholder="选择日期" prefix-icon="calendar" readonly size="sm" />
						</picker>
						<AppInput v-model="receiptForm.note" class="grid-span-4" label="备注" placeholder="可选" size="sm" :readonly="isReceiptImmutableReadonly" />
					</view>
					<text v-if="receiptForm.allocationMode === 'period'" class="section-hint">分配口径：仅冲销所选日期区间内应收；现金超出部分保留为待分配收款，抹零需全部落到应收目标。</text>
					<text v-if="receiptForm.allocationMode === 'period'" class="section-hint">
						{{ receiptPeriodRangeHintText }}
					</text>
					<text v-else class="section-hint">分配口径：仅冲销勾选单据；现金剩余保留为待分配收款，抹零需全部落到勾选目标。</text>
					<text v-if="isEditingCashierReceipt" class="section-hint section-hint--warning">当前收款单来源于出纳登记，仅支持调整分配和抹零；金额、业务日期、收款方式与备注请在“出纳收款登记”处理。</text>
					<text v-if="isEditingReceipt" class="section-hint section-hint--warning">当前为整单调整，原目标已在本次编辑中释放；取消会保留原分配，保存会按当前选择重新入账。</text>
					<text v-if="isStartingPrepayReceiptAllocation" class="section-hint section-hint--warning">当前为收款单分配，使用该收款单待分配金额冲销欠款，可同时录入抹零。</text>
					<text v-if="isAppendingPrepayReceiptAllocation" class="section-hint section-hint--warning">当前为继续分配，追加消费待分配金额并可同时录入抹零，不回滚已分配记录。</text>

					</view>
					<view class="receipt-workspace__evidence">
						<view class="evidence-heading"><text>分配依据</text><text class="section-hint">{{ receiptAllocationModeLabel }}</text></view>
						<view v-if="receiptForm.allocationMode === 'period'" class="evidence-summary">
							<text class="section-hint">{{ receiptOperationSummaryItems[0]?.meta }}</text>
							<text>待冲欠款 {{ receiptOperationSummaryItems[0]?.value }}</text>
							<text v-if="!previewPlan" class="section-hint">填写金额后点击“预览分配”，查看本次涉及的具体单据。</text>
						</view>
						<text v-if="receiptPreviewStale" class="section-hint section-hint--warning">输入已变更，原预览已失效，请重新预览分配。</text>
					<view v-if="receiptForm.allocationMode === 'checked'" class="checked-target-box">
						<view class="checked-target-head">
							<text>勾选待分配单据（按日期升序自动分配）</text>
							<text>跨页已选 {{ checkedAllocationSelectedCount }} 笔 · 累计 ¥{{ formatMoney(checkedAllocationSelectedTotal) }}</text>
						</view>
						<checkbox-group class="checked-target-list" @change="onCheckedTargetsChange">
							<label v-for="row in receiptTargetPageRows" :key="row.key" class="checked-target-item">
								<checkbox :value="row.key" :checked="isAllocationTargetChecked(row.key)" color="#2563eb" />
								<view class="checked-target-item__body">
									<view class="checked-target-item__title-row">
										<text class="checked-target-item__title">{{ row.title }}</text>
										<text class="checked-target-item__debt">欠款 ¥{{ formatMoney(row.outstanding) }}</text>
									</view>
									<text class="checked-target-item__meta">日期 {{ row.date || '-' }}</text>
								</view>
							</label>
						</checkbox-group>
						<StatementPager v-model:page="receiptTargetPage" :total="checkedTargetCandidates.length" />
						<text class="section-hint">候选来自已加载的近期单据；完整时间范围请用时间段分配。</text>
						<text v-if="checkedTargetCandidates.length === 0" class="preview-empty">当前无可勾选欠款单据，可切换到时间段分配。</text>
					</view>

					<view v-if="previewPlan" class="preview-box">
						<view v-if="editableAllocations.length" class="alloc-list">
							<view v-for="row in allocationPreviewPageRows" :key="row.key" class="alloc-row">
								<view class="alloc-row__top">
									<text class="alloc-row__title">{{ row.targetTitle }}</text>
									<text class="alloc-row__debt">欠款前 ¥{{ formatMoney(row.outstandingBefore) }}</text>
								</view>
								<view class="alloc-row__bottom">
									<text class="alloc-row__meta">{{ row.targetMeta }}</text>
									<view class="alloc-row__amount">
										<text class="alloc-row__amount-label">分配金额</text>
										<AppInput
											:model-value="row.allocateAmount"
											placeholder="0"
											size="sm"
											@update:model-value="(value) => onAllocationInput(row.key, value)"
										/>
									</view>
								</view>
							</view>
						</view>
						<text v-else class="preview-empty">当前预览无可冲销欠款，登记后将全部留存为剩余待分配。</text>
						<StatementPager v-model:page="allocationPreviewPage" :total="editableAllocations.length" />
					</view>
					</view>
				</view>

					<view v-else-if="activeOperationTab === 'offset'" class="operation-panel">
						<text v-if="isOffsetAdjustmentActive" class="section-hint section-hint--warning">
							正在调整冲抵历史：{{ offsetAdjustmentSourceText }}。原目标已在本次编辑中释放；取消会保留原分配，保存会按当前选择重新冲抵。
						</text>
						<view v-if="!isOffsetAdjustmentActive" class="checked-target-box">
							<view class="checked-target-head">
								<text>冲抵来源池（仅可用余额）</text>
								<text>已选 {{ selectedOffsetReceiptCount }} 笔 · 共 {{ offsetPoolPager.total }} 条 · 第 {{ offsetPoolPager.page }} / {{ offsetPoolTotalPages }} 页</text>
							</view>
							<AppList :loading="offsetPoolLoading" :empty="offsetPoolRows.length === 0" empty-title="暂无可用冲抵来源">
								<AppListItem
								v-for="row in offsetPoolRows"
								:key="row._id"
								:title="`${row.source_sale_date || row.biz_date || '-'} · 冲抵来源`"
								:subtitle="`单据 ${row._id}`"
								status="冲抵池"
								status-kind="warning"
								icon="wallet"
								icon-class="bg-warning"
							>
								<template #right>
									<view class="mini-amounts">
										<text>来源 ¥{{ formatMoney(row.amount) }}</text>
										<text>已分配 ¥{{ formatMoney(row.allocated_amount) }}</text>
										<text>可用 ¥{{ formatMoney(row.unallocated_amount) }}</text>
									</view>
								</template>
								<template #default>
									<text v-if="row.note" class="row-detail">{{ row.note }}</text>
								</template>
								<template #footer>
									<view class="row-actions">
										<AppButton
											size="sm"
											:kind="isOffsetSourceSelected(row) ? 'primary' : 'ghost'"
											@click="onToggleOffsetReceipt(row)"
										>
											{{ isOffsetSourceSelected(row) ? '已选择' : '选择来源' }}
										</AppButton>
									</view>
								</template>
							</AppListItem>
						</AppList>
						<view v-if="offsetPoolPager.total > 0" class="pager-row">
							<AppButton size="sm" kind="neutral" :disabled="offsetPoolLoading || offsetPoolPager.page <= 1" @click="onOffsetPoolPrev">上一页</AppButton>
								<AppButton size="sm" kind="neutral" :disabled="offsetPoolLoading || !offsetPoolPager.hasMore" @click="onOffsetPoolNext">下一页</AppButton>
							</view>
						</view>

						<view class="checked-target-box">
							<view class="checked-target-head">
								<text>冲抵历史（可调整已分配）</text>
								<view class="checked-target-head__actions">
									<text>共 {{ offsetHistoryPager.total }} 条 · 第 {{ offsetHistoryPager.page }} / {{ offsetHistoryTotalPages }} 页</text>
									<AppButton size="sm" kind="neutral" @click="toggleOffsetHistory">
										{{ offsetHistoryExpanded ? '收起历史' : '查看冲抵历史' }}
									</AppButton>
								</view>
							</view>
							<AppList v-if="offsetHistoryExpanded" :loading="offsetHistoryLoading" :empty="offsetHistoryRows.length === 0" empty-title="暂无冲抵历史">
								<AppListItem
									v-for="row in offsetHistoryRows"
									:key="`offset-history-${row._id}`"
									:title="`${row.source_sale_date || row.biz_date || '-'} · 冲抵来源`"
									:subtitle="`单据 ${row._id}`"
									status="冲抵历史"
									status-kind="warning"
									icon="wallet"
									icon-class="bg-warning"
								>
									<template #right>
										<view class="mini-amounts">
											<text>来源 ¥{{ formatMoney(row.amount) }}</text>
											<text>已冲抵 ¥{{ formatMoney(row.allocated_amount) }}</text>
											<text>可用 ¥{{ formatMoney(row.unallocated_amount) }}</text>
										</view>
									</template>
									<template #default>
										<text class="row-detail row-detail--source">来源：{{ receiptSourceTypeText(row.source_type) }}</text>
										<text class="row-detail">{{ offsetHistoryTargetText(row) }}</text>
										<text v-if="row.note" class="row-detail">{{ row.note }}</text>
									</template>
									<template #footer>
										<view class="row-actions">
											<AppButton
												size="sm"
												kind="ghost"
												:disabled="isOpeningPrepayReceipt(row) || isDepositTransferReceipt(row) || (isOffsetAdjustmentActive && normalizeString(offsetAdjustingReceiptId) !== normalizeString(row._id))"
												@click="onBeginOffsetAdjustment(row)"
											>
												{{ normalizeString(offsetAdjustingReceiptId) === normalizeString(row._id) ? '调整中' : '调整分配' }}
											</AppButton>
											<AppButton
												size="sm"
												kind="outline"
												:disabled="isOpeningPrepayReceipt(row) || isDepositTransferReceipt(row) || isOffsetAdjustmentActive || toNumber(row.allocated_amount, 0) <= 0"
												@click="onRemoveOffsetAllocation(row)"
											>
												删除冲抵
											</AppButton>
										</view>
									</template>
								</AppListItem>
							</AppList>
							<view v-if="offsetHistoryExpanded && offsetHistoryPager.total > 0" class="pager-row">
								<AppButton size="sm" kind="neutral" :disabled="offsetHistoryLoading || offsetHistoryPager.page <= 1" @click="onOffsetHistoryPrev">上一页</AppButton>
								<AppButton size="sm" kind="neutral" :disabled="offsetHistoryLoading || !offsetHistoryPager.hasMore" @click="onOffsetHistoryNext">下一页</AppButton>
							</view>
						</view>

					<view class="receipt-grid receipt-grid--four">
						<AppInput :model-value="selectedOffsetReceiptSummary" label="已选来源" placeholder="请选择冲抵来源" readonly size="sm" />
						<AppInput
							v-model="offsetAllocateForm.amount"
							label="本次冲抵金额(元)"
							:placeholder="moneyInputPlaceholder"
							size="sm"
							:readonly="isOffsetAdjustmentActive"
							@blur="onOffsetAllocateAmountBlur"
						/>
						<picker
							class="picker-block"
							mode="selector"
							:range="offsetAllocationModeOptions"
							range-key="label"
							:value="offsetAllocationModeIndex"
							@change="onOffsetAllocationModeChange"
						>
							<AppInput :model-value="offsetAllocationModeLabel" label="分配模式" placeholder="请选择模式" readonly size="sm" />
						</picker>
						<picker v-if="offsetAllocateForm.allocationMode === 'period'" class="picker-block" mode="date" :value="datePickerValue(offsetAllocateForm.allocationStartDate)" @change="onOffsetAllocationStartDateChange">
							<AppInput v-model="offsetAllocateForm.allocationStartDate" label="分配开始日期" placeholder="选择日期" prefix-icon="calendar" readonly size="sm" />
						</picker>
						<picker v-if="offsetAllocateForm.allocationMode === 'period'" class="picker-block" mode="date" :value="datePickerValue(offsetAllocateForm.allocationEndDate)" @change="onOffsetAllocationEndDateChange">
							<AppInput v-model="offsetAllocateForm.allocationEndDate" label="分配结束日期" placeholder="选择日期" prefix-icon="calendar" readonly size="sm" />
						</picker>
					</view>
					<text v-if="offsetAllocateForm.allocationMode === 'period'" class="section-hint">
						分配口径：单笔来源 + 时间段。仅冲销区间内应收，剩余保留在该来源可用余额中。
					</text>
					<text v-if="offsetAllocateForm.allocationMode === 'period'" class="section-hint">
						{{ offsetPeriodRangeHintText }}
					</text>
					<text v-else class="section-hint">
						分配口径：单笔来源 + 勾选目标（支持多选）。仅消耗本来源可用余额，不回滚历史分配。
					</text>

					<view v-if="offsetAllocateForm.allocationMode === 'checked'" class="checked-target-box">
						<view class="checked-target-head">
							<text>勾选冲抵目标（销售/流量/历史欠款/其他费用）</text>
							<text>已选 {{ offsetCheckedTargetSelectedCount }} 笔 · 累计 ¥{{ formatMoney(offsetCheckedTargetSelectedTotal) }}</text>
						</view>
						<checkbox-group class="checked-target-list" @change="onOffsetCheckedTargetsChange">
							<label v-for="row in checkedTargetCandidates" :key="`offset-${row.key}`" class="checked-target-item">
								<checkbox :value="row.key" :checked="isOffsetAllocationTargetChecked(row.key)" color="#2563eb" />
								<view class="checked-target-item__body">
									<view class="checked-target-item__title-row">
										<text class="checked-target-item__title">{{ row.title }}</text>
										<text class="checked-target-item__debt">欠款 ¥{{ formatMoney(row.outstanding) }}</text>
									</view>
									<text class="checked-target-item__meta">日期 {{ row.date || '-' }}</text>
								</view>
							</label>
						</checkbox-group>
						<text v-if="checkedTargetCandidates.length === 0" class="preview-empty">当前无可冲抵欠款目标，可切换到时间段分配。</text>
					</view>
				</view>

				<view v-else-if="activeOperationTab === 'prepay'" class="operation-panel">
					<view class="receipt-grid">
						<AppInput
							v-model="prepayForm.amount"
							label="预付金额(元)"
							:placeholder="moneyInputPlaceholder"
							size="sm"
							@blur="onPrepayAmountBlur"
						/>
						<picker class="picker-block" mode="date" :value="datePickerValue(prepayForm.bizDate)" @change="onPrepayBizDateChange">
							<AppInput v-model="prepayForm.bizDate" label="业务日期" placeholder="选择日期" prefix-icon="calendar" readonly size="sm" />
						</picker>
						<picker class="picker-block" mode="selector" :range="receiptPaymentMethodOptions" range-key="label" :value="prepayPaymentMethodIndex" @change="onPrepayPaymentMethodChange">
							<AppInput :model-value="prepayPaymentMethodLabel" label="收款方式" placeholder="请选择收款方式" readonly size="sm" />
						</picker>
						<picker class="picker-block" mode="selector" :range="prepayApplyStrategyOptions" range-key="label" :value="prepayApplyStrategyIndex" @change="onPrepayApplyStrategyChange">
							<AppInput :model-value="prepayApplyStrategyLabel" label="抵扣策略" placeholder="请选择策略" readonly size="sm" />
						</picker>
						<picker v-if="prepayForm.applyStrategy === 'allocate_period'" class="picker-block" mode="date" :value="datePickerValue(prepayForm.allocationStartDate)" @change="onPrepayAllocationStartDateChange">
							<AppInput v-model="prepayForm.allocationStartDate" label="分配开始日期" placeholder="选择日期" prefix-icon="calendar" readonly size="sm" />
						</picker>
						<picker v-if="prepayForm.applyStrategy === 'allocate_period'" class="picker-block" mode="date" :value="datePickerValue(prepayForm.allocationEndDate)" @change="onPrepayAllocationEndDateChange">
							<AppInput v-model="prepayForm.allocationEndDate" label="分配结束日期" placeholder="选择日期" prefix-icon="calendar" readonly size="sm" />
						</picker>
						<AppInput v-model="prepayForm.note" label="备注" placeholder="可选" size="sm" />
					</view>
					<text class="section-hint">
						当前策略：{{ prepayApplyStrategyLabel }}。仅入预付时不冲历史欠款/其他费用；立即按区间冲欠时仅冲销区间内应收，剩余金额自动保留为预付款。
					</text>
				</view>

				<view v-else-if="activeOperationTab === 'offset_entry'" class="operation-panel">
					<view class="receipt-grid">
						<AppInput
							v-model="offsetEntryForm.amount"
							label="冲抵金额(元)"
							:placeholder="moneyInputPlaceholder"
							size="sm"
							@blur="onOffsetEntryAmountBlur"
						/>
						<picker class="picker-block" mode="date" :value="datePickerValue(offsetEntryForm.bizDate)" @change="onOffsetEntryBizDateChange">
							<AppInput v-model="offsetEntryForm.bizDate" label="业务日期" placeholder="选择日期" prefix-icon="calendar" readonly size="sm" />
						</picker>
						<picker class="picker-block" mode="selector" :range="receiptPaymentMethodOptions" range-key="label" :value="offsetEntryPaymentMethodIndex" @change="onOffsetEntryPaymentMethodChange">
							<AppInput :model-value="offsetEntryPaymentMethodLabel" label="赔付方式" placeholder="请选择方式" readonly size="sm" />
						</picker>
						<AppInput v-model="offsetEntryForm.note" label="备注" placeholder="建议写明赔偿原因" size="sm" />
					</view>
					<text class="section-hint">该金额仅入冲抵池，不自动冲销；可在“冲抵分配”中手工分配到目标欠款。</text>
				</view>

				<view v-else-if="activeOperationTab === 'opening_debt'" class="operation-panel">
					<view class="receipt-grid">
						<AppInput
							v-model="openingDebtForm.amount"
							label="欠款金额(元)"
							:placeholder="moneyInputPlaceholder"
							size="sm"
							@blur="onOpeningDebtAmountBlur"
						/>
						<picker class="picker-block" mode="date" :value="datePickerValue(openingDebtForm.bizDate)" @change="onOpeningDebtBizDateChange">
							<AppInput v-model="openingDebtForm.bizDate" label="业务日期" placeholder="选择日期" prefix-icon="calendar" readonly size="sm" />
						</picker>
						<AppInput v-model="openingDebtForm.note" class="grid-span-2" label="备注" placeholder="可选" size="sm" />
					</view>

					<view class="recent-toggle-row">
						<text class="section-hint">近20条历史欠款默认收起</text>
						<AppButton size="sm" kind="neutral" @click="toggleOpeningDebtRecent">
							{{ openingDebtRecentExpanded ? '收起记录' : '查看最近记录' }}
						</AppButton>
					</view>
					<AppList v-if="openingDebtRecentExpanded" :loading="loading" :empty="recentOpeningDebts.length === 0" empty-title="暂无历史欠款">
						<AppListItem
							v-for="row in recentOpeningDebts"
							:key="row._id"
							:title="`${row.biz_date || '-'} · 历史欠款`"
							:subtitle="`单据 ${row._id}`"
							:status="paymentStatusText(row.payment_status)"
							:status-kind="paymentStatusKind(row.payment_status)"
							icon="alert"
							icon-class="bg-warning"
						>
							<template #right>
								<view class="mini-amounts">
									<text>应收 ¥{{ formatMoney(row.amount) }}</text>
									<text v-if="resolveOpeningDebtRoundingAmount(row) > 0" class="mini-amounts__rounding">
										抹零 ¥{{ formatMoney(resolveOpeningDebtRoundingAmount(row)) }}（计费应收 ¥{{ formatMoney(resolveOpeningDebtEffectiveShouldReceive(row)) }}）
									</text>
									<text>已收 ¥{{ formatMoney(row.amount_received) }}</text>
									<text v-if="toNumber(row.receipt_rounding_amount, 0) > 0" class="mini-amounts__receipt-rounding">收款抹零 ¥{{ formatMoney(row.receipt_rounding_amount) }}</text>
									<text>未收 ¥{{ formatMoney(row.outstanding) }}</text>
								</view>
							</template>
							<template #default>
								<text v-if="row.note" class="row-detail">{{ row.note }}</text>
							</template>
							<template #footer>
								<view class="row-actions">
									<AppButton size="sm" kind="ghost" @click="onEditOpeningDebt(row)">编辑</AppButton>
									<AppButton size="sm" kind="outline" @click="onRemoveOpeningDebt(row)">删除</AppButton>
								</view>
							</template>
						</AppListItem>
					</AppList>
				</view>

				<view v-else-if="activeOperationTab === 'other_fee'" class="operation-panel">
					<view class="receipt-grid">
						<AppInput
							v-model="otherFeeForm.amount"
							label="费用金额(元)"
							:placeholder="moneyInputPlaceholder"
							size="sm"
							@blur="onOtherFeeAmountBlur"
						/>
						<picker class="picker-block" mode="date" :value="datePickerValue(otherFeeForm.bizDate)" @change="onOtherFeeBizDateChange">
							<AppInput v-model="otherFeeForm.bizDate" label="业务日期" placeholder="选择日期" prefix-icon="calendar" readonly size="sm" />
						</picker>
						<AppInput v-model="otherFeeForm.note" class="grid-span-2" label="备注" placeholder="可选" size="sm" />
					</view>

					<view class="recent-toggle-row">
						<text class="section-hint">近20条其他费用默认收起</text>
						<AppButton size="sm" kind="neutral" @click="toggleOtherFeeRecent">
							{{ otherFeeRecentExpanded ? '收起记录' : '查看最近记录' }}
						</AppButton>
					</view>
					<AppList v-if="otherFeeRecentExpanded" :loading="loading" :empty="recentOtherFees.length === 0" empty-title="暂无其他费用">
						<AppListItem
							v-for="row in recentOtherFees"
							:key="row._id"
							:title="`${row.biz_date || '-'} · 其他费用`"
							:subtitle="`单据 ${row._id}`"
							:status="paymentStatusText(row.payment_status)"
							:status-kind="paymentStatusKind(row.payment_status)"
							icon="wallet"
							icon-class="bg-warning"
						>
							<template #right>
								<view class="mini-amounts">
									<text>应收 ¥{{ formatMoney(row.amount) }}</text>
									<text>已收 ¥{{ formatMoney(row.amount_received) }}</text>
									<text v-if="toNumber(row.receipt_rounding_amount, 0) > 0" class="mini-amounts__receipt-rounding">收款抹零 ¥{{ formatMoney(row.receipt_rounding_amount) }}</text>
									<text>未收 ¥{{ formatMoney(row.outstanding) }}</text>
								</view>
							</template>
							<template #default>
								<text v-if="row.note" class="row-detail">{{ row.note }}</text>
							</template>
							<template #footer>
								<view class="row-actions">
									<AppButton size="sm" kind="ghost" @click="onEditOtherFee(row)">编辑</AppButton>
									<AppButton size="sm" kind="outline" @click="onRemoveOtherFee(row)">删除</AppButton>
								</view>
							</template>
						</AppListItem>
					</AppList>
				</view>

				<CashierIntakeRecords
					v-else-if="activeOperationTab === 'cashier_intake'"
					:customer-id="recordId"
					:date-from="rowFilters.dateFrom"
					:date-to="rowFilters.dateTo"
					@continue-receipt="onContinuePrepayReceipt"
					@open-deposit="onOpenDepositFromIntake"
				/>
				<CustomerRefundPanel v-else-if="activeOperationTab === 'refund'" :customer-id="recordId" @changed="refreshAll" />
				<CustomerAdjustmentPanel v-else-if="['rounding_reversal', 'prepay_writeoff'].includes(activeOperationTab)" :customer-id="recordId" :kind="activeOperationTab" @changed="refreshAll" />
				<CustomerDepositPanel
					v-else-if="activeOperationTab === 'deposit'"
					:customer-id="recordId"
					:date-from="rowFilters.dateFrom"
					:date-to="rowFilters.dateTo"
					@changed="refreshAll"
				/>
				<view v-else class="operation-panel">
					<view class="recent-toggle-row">
						<text class="section-hint">最近{{ recentReceipts.length }}条收款单（最多20条） · 每页5条</text>
					</view>
					<AppList :loading="loading" :empty="recentReceipts.length === 0" empty-title="暂无收款单">
						<AppListItem
							v-for="row in pagedRecentReceipts"
							:key="row._id"
							class="receipt-history-item"
							:title="`${row.biz_date || '-'} · ${receiptDocumentLabel(row)}`"
							:subtitle="`单据 ${row._id}`"
							:status="isDepositTransferReceipt(row) ? '押金转入' : (isOpeningPrepayReceipt(row) ? '期初转入' : paymentMethodText(row.payment_method))"
							status-kind="info"
							icon="wallet"
							:icon-class="receiptAllocationIconClass(row)"
						>
							<template #right>
								<view class="mini-amounts mini-amounts--receipt-compact">
									<text>{{ receiptAmountLabel(row) }} ¥{{ formatMoney(row.amount) }}</text>
									<text v-if="toNumber(row.rounding_allocated_amount, 0) > 0">抹零 ¥{{ formatMoney(row.rounding_allocated_amount) }}</text>
									<text>已分配 ¥{{ formatMoney(row.allocated_amount) }}</text>
									<text :class="{ 'mini-amounts__remaining': toNumber(row.unallocated_amount, 0) > 0 }">{{ receiptRemainingBalanceLabel(row) }} ¥{{ formatMoney(row.unallocated_amount) }}</text>
								</view>
							</template>
							<template #meta>
								<view class="receipt-history-meta">
									<text v-if="receiptSourceTypeText(row.source_type || row.meta?.source_type)" class="row-detail row-detail--source">
										来源：{{ receiptSourceTypeText(row.source_type || row.meta?.source_type) }}
									</text>
									<text v-if="isCashierReceiptRow(row) && (row.intake_id || row.meta?.intake_id)" class="row-detail">
										出纳到账单 {{ row.intake_id || row.meta?.intake_id }} · 来源用途（仅作来源记录）：{{ receiptPurposeText(row.purpose || row.meta?.purpose) }}
									</text>
									<text class="row-detail">{{ receiptAllocationText(row) }}</text>
									<text class="row-detail row-detail--alloc-scope">{{ receiptAllocationDateScopeText(row) }}</text>
									<text v-if="row.note" class="row-detail">{{ row.note }}</text>
								</view>
							</template>
							<template #footer>
								<view class="row-actions">
									<AppButton v-if="canStartPrepayReceiptAllocation(row)" size="sm" kind="primary" @click="onContinuePrepayReceipt(row)">分配</AppButton>
									<AppButton v-if="canContinuePrepayReceipt(row)" size="sm" kind="primary" @click="onContinuePrepayReceipt(row)">继续分配</AppButton>
									<AppButton v-if="canEditReceiptAllocation(row)" size="sm" kind="outline" @click="onEditReceipt(row)">
										调整整单
									</AppButton>
									<AppButton size="sm" kind="outline" :disabled="isCashierReceiptRow(row) || isOpeningPrepayReceipt(row) || isDepositTransferReceipt(row)" @click="onRemoveReceipt(row)">删除</AppButton>
								</view>
							</template>
						</AppListItem>
					</AppList>
					<view v-if="recentReceipts.length > 0" class="pager-row">
						<AppButton size="sm" kind="neutral" :disabled="loading || refreshingAfterSave || receiptRecentPage <= 1" @click="receiptRecentPage -= 1">上一页</AppButton>
						<text class="section-hint">第 {{ receiptRecentPage }} / {{ receiptRecentPageCount }} 页</text>
						<AppButton size="sm" kind="neutral" :disabled="loading || refreshingAfterSave || receiptRecentPage >= receiptRecentPageCount" @click="receiptRecentPage += 1">下一页</AppButton>
					</view>
				</view>
				</view>
				</AppSection>
			</view>

			<AppSection v-if="isFlowCustomer" v-show="activeWorkspace === 'flow'" title="流量结算">
				<template #actions>
					<AppButton size="sm" kind="ghost" @click="resetFlowForm()">重置</AppButton>
					<AppButton v-if="isEditingFlowSettlement" size="sm" kind="outline" @click="cancelFlowEditing">取消编辑</AppButton>
					<AppButton size="sm" kind="neutral" :loading="flowPreviewLoading" @click="onPreviewFlowSettlement">预览</AppButton>
					<AppButton size="sm" kind="primary" :loading="flowSubmitting" @click="onCreateFlowSettlement">{{ flowPrimaryActionLabel }}</AppButton>
				</template>

				<view class="flow-grid">
					<picker class="picker-block" mode="date" :value="datePickerValue(flowForm.bizDate)" @change="onFlowBizDateChange">
						<AppInput v-model="flowForm.bizDate" label="结算日期" placeholder="选择日期" prefix-icon="calendar" readonly size="sm" />
					</picker>
					<AppInput v-model="flowForm.flowIndexPrev" label="上次表数" placeholder="请输入上次表数" size="sm" />
					<AppInput v-model="flowForm.flowIndexCurr" label="本次表数" placeholder="请输入本次表数" size="sm" />
					<AppInput :model-value="flowMeterDiffText" label="表数差值" placeholder="自动计算" readonly size="sm" />
					<AppInput v-model="flowForm.flowTheoryRatio" label="理论系数" placeholder="默认空" size="sm" />
					<view class="flow-grid__note">
						<AppInput v-model="flowForm.note" label="备注" placeholder="可选" size="sm" />
					</view>
				</view>
				<text class="formula-hint">公式：表数差值 = 本次表数 - 上次表数；理论重量 = 表数差值 × 理论系数；阶段亏损 = 阶段实际重量 - 理论重量</text>

				<view v-if="flowPreview" class="preview-box">
					<view class="preview-summary">
						<text>重量统计：{{ flowPeriodText }}</text>
						<text>表数起点：{{ flowMeterStartText }}</text>
						<text>纳入销售 {{ flowPreview.period_sale_count || 0 }} 笔</text>
					</view>
					<text v-if="flowPreview.period_note" class="preview-note">{{ flowPreview.period_note }}</text>
					<view class="analysis-grid">
						<view class="analysis-card">
							<text class="analysis-card__label">用气量</text>
							<text class="analysis-card__value">{{ formatFlowNumber(flowPreview.flow_volume_m3) }} m3</text>
						</view>
						<view class="analysis-card">
							<text class="analysis-card__label">理论重量</text>
							<text class="analysis-card__value">{{ formatNullableWeight(flowPreview.theory_weight_kg) }}</text>
						</view>
						<view class="analysis-card">
							<text class="analysis-card__label">阶段实际重量</text>
							<text class="analysis-card__value">{{ formatNullableWeight(flowPreview.actual_weight_kg) }}</text>
						</view>
						<view class="analysis-card">
							<text class="analysis-card__label">阶段亏损</text>
							<text class="analysis-card__value">{{ formatNullableWeight(flowPreview.loss_weight_kg) }}</text>
						</view>
						<view class="analysis-card">
							<text class="analysis-card__label">本次应收</text>
							<text class="analysis-card__value">¥{{ formatMoney(flowPreview.should_receive) }}</text>
						</view>
					</view>
				</view>
			</AppSection>

			<AppSection v-if="isKgCustomer || isBottleCustomer" v-show="activeWorkspace === 'analysis'" title="经营分析">
				<text v-if="analysisStale" class="section-hint">请点击查询分析，获取当前结果。</text>
				<view class="quick-date-strip">
					<AppDatePresetBar v-model="analysisDatePreset" :disabled="analysisLoading" @update:modelValue="onAnalysisDatePresetChange" />
				</view>
				<view class="analysis-filter-grid">
					<picker class="picker-block" mode="date" :value="datePickerValue(analysisFilters.dateFrom)" @change="onAnalysisDateFromChange">
						<AppInput v-model="analysisFilters.dateFrom" label="开始日期" placeholder="选择开始日期" prefix-icon="calendar" readonly size="sm" />
					</picker>
					<picker class="picker-block" mode="date" :value="datePickerValue(analysisFilters.dateTo)" @change="onAnalysisDateToChange">
						<AppInput v-model="analysisFilters.dateTo" label="结束日期" placeholder="选择结束日期" prefix-icon="calendar" readonly size="sm" />
					</picker>
					<AppButton size="sm" kind="primary" :loading="analysisLoading" @click="searchAnalysis">查询分析</AppButton>
				</view>
				<text v-if="isKgCustomer" class="section-hint">当前按所选时间范围统计；全历史汇总待后续接预计算</text>
				<view v-if="analysisLoading" class="analysis-placeholder">经营分析加载中...</view>

				<template v-else-if="!analysisStale">
					<view v-if="isKgCustomer" class="analysis-grid">
						<view class="analysis-card analysis-card--accent">
							<text class="analysis-card__label">客户阶段理论损耗</text>
							<text v-if="analysis.requires_date_range" class="analysis-card__value">待选择日期范围</text>
							<text v-else class="analysis-card__value">{{ formatNullableWeight(analysis.kg_loss_weight) }}</text>
							<text v-if="analysis.requires_date_range" class="analysis-card__hint">请选择开始日期和结束日期后再计算，避免全历史统计过慢</text>
							<text v-else class="analysis-card__hint">仅统计钢瓶理论正损耗，不并入整车差异</text>
						</view>
					</view>

					<template v-if="isBottleCustomer">
						<view class="bottle-compare-grid">
							<AppInput
								v-model="bottleReferencePrice"
								label="每公斤参考售价"
								placeholder="仅本页分析使用"
								size="sm"
							/>
						</view>
						<view class="analysis-grid">
							<view class="analysis-card">
								<text class="analysis-card__label">阶段销售重量</text>
								<text class="analysis-card__value">{{ formatNullableWeight(analysis.bottle_reference_weight) }}</text>
							</view>
							<view class="analysis-card">
								<text class="analysis-card__label">按瓶应收</text>
								<text class="analysis-card__value">¥{{ formatMoney(analysis.bottle_should_receive_total) }}</text>
							</view>
							<view class="analysis-card">
								<text class="analysis-card__label">参考kg金额</text>
								<text class="analysis-card__value">{{ bottleReferenceAmountText }}</text>
							</view>
							<view class="analysis-card">
								<text class="analysis-card__label">按瓶/按kg价差</text>
								<text class="analysis-card__value">{{ bottleReferenceGapText }}</text>
								<text class="analysis-card__hint">仅用于经营对比，不参与账务</text>
							</view>
						</view>
					</template>
				</template>
			</AppSection>

			<AppSection v-if="showFlowWorkspace" v-show="activeWorkspace === 'flow'" title="流量结算单（近20条）">
				<text v-if="!isFlowCustomer" class="section-hint">当前按 {{ priceUnitText(customerPriceUnit) }} 结算，以下为历史流量记录，仅供查看。</text>
				<AppList :loading="loading" :empty="recentFlowSettlements.length === 0" empty-title="暂无流量结算单">
					<AppListItem
						v-for="row in flowHistoryPageRows"
						:key="row._id"
						:title="`${row.biz_date || '-'} · 流量结算`"
						:subtitle="`单据 ${row._id}`"
						:status="paymentStatusText(row.payment_status)"
						:status-kind="paymentStatusKind(row.payment_status)"
						icon="chart-bar"
						icon-class="bg-info"
					>
						<template #right>
							<view class="mini-amounts">
								<text>应收 ¥{{ formatMoney(row.should_receive, 3) }}</text>
								<text>实收 ¥{{ formatMoney(row.amount_received, 3) }}</text>
								<text v-if="toNumber(row.receipt_rounding_amount, 0) > 0" class="mini-amounts__receipt-rounding">收款抹零 ¥{{ formatMoney(row.receipt_rounding_amount, 3) }}</text>
								<text>未收 ¥{{ formatMoney(row.outstanding, 3) }}</text>
							</view>
						</template>
						<template #default>
							<view class="row-detail-grid">
								<text>用气量 {{ formatFlowNumber(row.flow_volume_m3) }} m3</text>
								<text>上次表数 {{ formatFlowNumber(row.flow_index_prev) }}</text>
								<text>本次表数 {{ formatFlowNumber(row.flow_index_curr) }}</text>
								<text>理论重量 {{ formatNullableWeight(row.theory_weight_kg) }}</text>
								<text>实际重量 {{ formatNullableWeight(row.actual_weight_kg) }}</text>
								<text>阶段亏损 {{ formatNullableWeight(row.loss_weight_kg) }}</text>
								<text v-if="row.note">{{ row.note }}</text>
							</view>
						</template>
						<template v-if="isFlowCustomer" #footer>
							<view class="row-actions">
								<AppButton size="sm" kind="ghost" @click="onEditFlowSettlement(row)">编辑</AppButton>
								<AppButton size="sm" kind="outline" @click="onRemoveFlowSettlement(row)">删除</AppButton>
							</view>
						</template>
					</AppListItem>
				</AppList>
				<StatementPager v-model:page="flowHistoryPage" :total="recentFlowSettlements.length" :size="5" :disabled="loading" />
			</AppSection>

			<view v-show="activeWorkspace === 'sales'" id="statement-sales-detail-section">
				<AppSection :title="salesDetailSectionTitle">
					<template #actions>
						<AppButton size="sm" kind="neutral" @click="scrollToOperationSection">回到账务操作</AppButton>
						<view v-if="salesDetailMode === 'net_debt' || quickRoundingSmallCandidateCount > 0" class="section-actions">
							<text v-if="salesDetailMode === 'net_debt'" class="section-hint">{{ salesDetailLocatedHint }}</text>
							<text v-if="quickRoundingSmallCandidateCount > 0" class="section-hint">
								小额待抹零 {{ quickRoundingSmallCandidateCount }} 笔 · ¥{{ formatMoney(quickRoundingSmallCandidateTotal) }}
							</text>
							<AppButton
								v-if="quickRoundingSmallCandidateCount > 0"
								size="sm"
								kind="primary"
								:loading="quickRoundingSubmitting"
								@click="onBatchQuickRoundSmallSalesDetails"
							>
								本页小额抹零
							</AppButton>
							<AppButton v-if="salesDetailMode === 'net_debt'" size="sm" kind="neutral" @click="clearSalesDetailLocateMode">查看全部</AppButton>
						</view>
					</template>
					<StatementRecordTable :rows="salesPageRows" :columns="salesColumns" :row-key="salesRecordKey" :loading="loading" :empty-title="salesDetailEmptyTitle" label="销售明细">
						<template #type="{ row }"><view class="record-document"><text class="record-type">{{ bizModeText(row.biz_mode) }} · {{ isSaleRecordRow(row) ? '销售单' : '结算单' }}</text><text class="record-reference" selectable>记录 ID：{{ row._id || '—' }}</text></view></template>
                        <template #outstanding="{ row }"><text class="record-balance" :class="{ 'record-balance--due': toNumber(row.outstanding, 0) > 0 }">¥{{ formatRecordMoney(row.outstanding, row) }}</text></template>
                        <template #status="{ row }"><AppTag :kind="paymentStatusKind(row.payment_status)">{{ paymentStatusText(row.payment_status) }}</AppTag></template>
                        <template #detail="{ row }"><text class="section-hint">单据 {{ row._id }}</text>
							<view class="mini-amounts mini-amounts--left">
								<text>应收 ¥{{ formatRecordMoney(row.should_receive, row) }}</text>
									<text v-if="resolveSaleRoundingAmount(row) > 0" class="mini-amounts__rounding">
										抹零 ¥{{ formatMoney(resolveSaleRoundingAmount(row)) }}（计费应收 ¥{{ formatMoney(resolveSaleEffectiveShouldReceive(row)) }}）
									</text>
									<text>实收 ¥{{ formatRecordMoney(isSaleRecordRow(row) ? resolveSaleManualReceived(row) : row.amount_received, row) }}</text>
									<text v-if="resolveSaleReceiptAllocated(row) > 0" class="mini-amounts__receipt-allocation">
										收款分配 ¥{{ formatMoney(resolveSaleReceiptAllocated(row)) }}
									</text>
									<text v-if="toNumber(row.receipt_rounding_amount, 0) > 0" class="mini-amounts__receipt-rounding">收款抹零 ¥{{ formatRecordMoney(row.receipt_rounding_amount, row) }}</text>
									<text v-if="resolveSaleOffsetApplied(row) > 0" class="mini-amounts__offset">
										{{ formatSaleOffsetLine(row) }}
									</text>
									<text v-if="resolveSaleOffsetTargetApplied(row) > 0" class="mini-amounts__offset-target">
										{{ formatSaleOffsetTargetLine(row) }}
									</text>
									<text v-if="isSaleRecordRow(row) && resolveSalePostedReceived(row) !== resolveSaleManualReceived(row)" class="mini-amounts__posted">
										入账 ¥{{ formatMoney(resolveSalePostedReceived(row)) }}
									</text>
									<text>未收 ¥{{ formatRecordMoney(row.outstanding, row) }}</text>
								<text v-if="isSaleRecordRow(row)" class="mini-amounts__movement">
									本单出瓶 {{ resolveSaleOutBottleCount(row) }} · 本单回瓶 {{ resolveSaleBackBottleCount(row) }} · 存瓶(截止本单) {{ resolveSaleDepositBalanceCount(row) }}<text v-if="row.deposit_pending_bottles?.length"> 已确认，待核 {{ row.deposit_pending_bottles.join('、') }}</text>
								</text>
								<text v-if="resolveSaleDeliveryLocationText(row)" class="mini-amounts__delivery">
									{{ resolveSaleDeliveryLocationText(row) }}
								</text>
								<text v-if="isSaleRecordRow(row)" class="mini-amounts__detail">
									本单出瓶明细：{{ resolveSaleOutDetailText(row) }}
								</text>
								<text v-if="isSaleRecordRow(row)" class="mini-amounts__detail">
									本单回瓶明细：{{ resolveSaleBackDetailText(row) }}
								</text>
								<text v-if="isSaleRecordRow(row) && resolveSaleDepositDetailText(row)" class="mini-amounts__deposit-detail">
									存瓶明细：{{ resolveSaleDepositDetailText(row) }}
								</text>
								<text
									v-if="resolveSaleOffsetApplied(row) <= 0 && resolveSaleOverCollected(row) > 0 && resolveSaleOffsetEnabled(row, true)"
									class="mini-amounts__warning"
								>
									多收 ¥{{ formatMoney(resolveSaleOverCollected(row)) }}（可入冲抵池，需手工分配）
								</text>
								<text
									v-if="resolveSaleOffsetApplied(row) <= 0 && resolveSaleOverCollected(row) > 0 && !resolveSaleOffsetEnabled(row, true)"
									class="mini-amounts__warning"
								>
									多收 ¥{{ formatMoney(resolveSaleOverCollected(row)) }}（未入冲抵池）
								</text>
							</view>
						</template>
						<template #actions="{ row }">
							<AppButton
								v-if="canQuickRoundSalesDetailRow(row)"
								size="sm"
								kind="outline"
								:disabled="quickRoundingSubmitting"
								@click="onQuickRoundSalesDetailRow(row)"
							>
								抹零结清 ¥{{ formatMoney(resolveSalesDetailOutstanding(row)) }}
							</AppButton>
							<AppButton v-if="isSaleRecordRow(row)" size="sm" kind="ghost" @click="onOpenSale(row._id)">查看销售单</AppButton>
							<AppButton v-else-if="isFlowCustomer" size="sm" kind="ghost" @click="onEditFlowSettlement(row)">编辑结算单</AppButton>
						</template>
					</StatementRecordTable>
					<StatementPager v-model:page="salesPage" :total="salesDetailRows.length" :disabled="loading" />
				</AppSection>
			</view>

			<AppSection v-show="activeWorkspace === 'ledger'" title="账务流水">
				<template #actions>
					<view class="section-actions">
						<text class="section-hint">共 {{ rowsPager.total }} 条 · 第 {{ rowsPager.page }} / {{ rowsTotalPages }} 页</text>
					</view>
				</template>
				<view class="quick-date-strip">
					<AppDatePresetBar v-model="rowsDatePreset" :items="rowsDatePresetItems" :disabled="rowsLoading || rowSummaryLoading" @update:modelValue="onRowsDatePresetChange" />
					<picker class="ledger-type-filter" :range="ledgerTypeOptions" range-key="label" :value="ledgerTypeIndex" :disabled="rowsLoading || rowSummaryLoading" @change="onLedgerTypeChange"><AppButton size="sm" kind="neutral" :disabled="rowsLoading || rowSummaryLoading">{{ ledgerTypeOptions[ledgerTypeIndex].label }} ▾</AppButton></picker>
				</view>
				<view v-if="rowFilters.rowType" class="ledger-period-summary"><text>{{ rowFilters.dateFrom || '起始' }} ~ {{ rowFilters.dateTo || '至今' }} · {{ ledgerTypeOptions[ledgerTypeIndex].label }}</text><text v-if="ledgerPeriodSubtotal !== null">期间小计 ¥{{ formatMoney(ledgerPeriodSubtotal) }}</text><text v-else>期间小计待核</text><text class="section-hint">完整期间 · 非当前页合计</text></view>

				<StatementRecordTable :rows="statementRows" :columns="ledgerColumns" :row-key="ledgerRecordKey" :loading="rowsLoading" empty-title="暂无流水" label="账务流水">
                        <template #type="{ row }"><view class="record-document"><text class="record-type">{{ ledgerColumns[1].value(row) }}</text><text class="record-reference" selectable>记录 ID：{{ row.row_id || '—' }}</text></view></template>
                        <template #status="{ row }"><AppTag :kind="statementRowStatusKind(row)">{{ statementRowStatus(row) }}</AppTag></template>
                        <template #outstanding="{ row }"><text class="record-balance" :class="{ 'record-balance--due': toNumber(row.outstanding, 0) > 0 }">{{ ledgerColumns[3].value(row) }}</text></template>
					<template #detail="{ row }"><text class="section-hint">{{ statementRowTitle(row) }} · {{ row.row_id }}</text>
							<view class="mini-amounts">
								<text v-if="row.row_type === 'sale'">应收 ¥{{ formatMoney(row.amount) }}</text>
								<text v-if="row.row_type === 'sale' && toNumber(row.receipt_rounding_amount, 0) > 0" class="mini-amounts__receipt-rounding">收款抹零 ¥{{ formatMoney(row.receipt_rounding_amount) }}</text>
								<text v-if="row.row_type === 'sale'">未收 ¥{{ formatMoney(row.outstanding) }}</text>
								<text v-if="row.row_type === 'flow_settlement'">应收 ¥{{ formatRecordMoney(row.amount, row) }}</text>
								<text v-if="row.row_type === 'flow_settlement' && toNumber(row.receipt_rounding_amount, 0) > 0" class="mini-amounts__receipt-rounding">收款抹零 ¥{{ formatRecordMoney(row.receipt_rounding_amount, row) }}</text>
								<text v-if="row.row_type === 'flow_settlement'">未收 ¥{{ formatRecordMoney(row.outstanding, row) }}</text>
								<text v-if="row.row_type === 'opening_debt'">应收 ¥{{ formatMoney(row.amount) }}</text>
								<text v-if="row.row_type === 'opening_debt' && resolveOpeningDebtRoundingAmount(row) > 0" class="mini-amounts__rounding">
									抹零 ¥{{ formatMoney(resolveOpeningDebtRoundingAmount(row)) }}（计费应收 ¥{{ formatMoney(resolveOpeningDebtEffectiveShouldReceive(row)) }}）
								</text>
								<text v-if="row.row_type === 'opening_debt' && toNumber(row.receipt_rounding_amount, 0) > 0" class="mini-amounts__receipt-rounding">收款抹零 ¥{{ formatMoney(row.receipt_rounding_amount) }}</text>
								<text v-if="row.row_type === 'opening_debt'">未收 ¥{{ formatMoney(row.outstanding) }}</text>
								<text v-if="['other_fee', 'balance_adjustment'].includes(row.row_type)">应收 ¥{{ formatMoney(row.amount) }}</text>
								<text v-if="['other_fee', 'balance_adjustment'].includes(row.row_type) && toNumber(row.receipt_rounding_amount, 0) > 0" class="mini-amounts__receipt-rounding">收款抹零 ¥{{ formatMoney(row.receipt_rounding_amount) }}</text>
								<text v-if="['other_fee', 'balance_adjustment'].includes(row.row_type)">未收 ¥{{ formatMoney(row.outstanding) }}</text>
								<text v-if="row.row_type === 'receipt'">{{ receiptAmountLabel(row) }} ¥{{ formatMoney(row.amount) }}</text>
								<text v-if="row.row_type === 'receipt' && toNumber(row.rounding_allocated_amount, 0) > 0">抹零 ¥{{ formatMoney(row.rounding_allocated_amount) }}</text>
								<text v-if="row.row_type === 'receipt'">{{ receiptRemainingBalanceLabel(row) }} ¥{{ formatMoney(row.prepay_delta) }}</text>
								<text v-if="row.row_type === 'allocation'">分配 ¥{{ formatMoney(row.amount) }}</text>
							</view>

							<text v-if="statementRowDetail(row)" class="row-detail">{{ statementRowDetail(row) }}</text>
							<view v-if="isAdjustmentRow(row)" class="adjustment-source-detail"><text>来源：{{ adjustmentSourceLabel(row) }}</text><text class="record-reference" selectable>来源单据：{{ adjustmentSourceId(row) }}</text><text>原因：{{ row.note || '—' }}</text><text>依据：{{ adjustmentEvidenceText(row.meta?.adjustment_evidence ?? row.meta?.evidence) }}</text><text v-if="row.meta?.adjustment_operation_id || row.meta?.operation_id" class="record-reference" selectable>操作号：{{ row.meta.adjustment_operation_id || row.meta.operation_id }}</text><text class="section-hint">本次实际收付款不变</text></view>
						</template>
				</StatementRecordTable>
				<view v-if="rowsPager.total > 0" class="pager-row">
					<AppButton size="sm" kind="neutral" :disabled="rowsLoading || rowSummaryLoading || rowsPager.page <= 1" @click="onRowsPrev">上一页</AppButton>
					<AppButton size="sm" kind="neutral" :disabled="rowsLoading || rowSummaryLoading || !rowsPager.hasMore" @click="onRowsNext">下一页</AppButton>
				</view>
			</AppSection>
			</view>
		</view>
		<AppModal v-model="revenueDetailOpen" :title="periodIsYear ? '本年营收明细' : '期间营收明细'">
			<view class="revenue-details">
				<text class="section-hint">{{ rowFilters.dateFrom || '起始' }} ~ {{ rowFilters.dateTo || '至今' }}</text>
				<view class="revenue-detail-row"><view><text class="revenue-detail-label">气款营收</text><text class="section-hint">沿用现有业务营收口径，不含历史转入</text></view><text class="revenue-detail-value">{{ periodMoney('business_revenue') }}</text><AppButton size="sm" kind="ghost" @click="openRevenueSales">查看销售</AppButton></view>
				<view class="revenue-detail-row"><view><text class="revenue-detail-label">多收款结清收益</text><text class="section-hint">单独列示，不计气款营收或本次实收</text></view><text class="revenue-detail-value">{{ periodMoney('settlement_writeoff_income') }}</text><AppButton size="sm" kind="ghost" :disabled="!hasAdjustmentSummary" @click="openAdjustmentLedger('prepay_writeoff')">查看流水</AppButton></view>
				<text v-if="!hasAdjustmentSummary" class="section-hint">当前汇总版本尚未提供结清收益，请刷新后查看。</text>
			</view>
		</AppModal>
	</AppPage>
</template>

<script setup>
import { normalizeCustomerPeriodSummary, customerNetRounding, outstandingPeriodIssues, periodReviewLabel, describePeriodSummaryIssue } from '@/services/mappers/customerPeriodSummary.js'
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, toRef, watch } from 'vue'
import AppPage from '@/components/base/AppPage.vue'
import AppSection from '@/components/base/AppSection.vue'
import StatementPager from './StatementPager.vue'
import StatementRecordTable from './StatementRecordTable.vue'
import AppTag from '@/components/base/AppTag.vue'
import { useStatementPage, mergeVisibleSelection } from '@/composables/useStatementWorkspace'
import AppTabs from '@/components/base/AppTabs.vue'
import AppButton from '@/components/base/AppButton.vue'
import AppInput from '@/components/base/AppInput.vue'
import AppList from '@/components/base/AppList.vue'
import AppListItem from '@/components/base/AppListItem.vue'
import AppStatCard from '@/components/base/AppStatCard.vue'
import AppDatePresetBar from '@/components/base/AppDatePresetBar.vue'
import AppModal from '@/components/base/AppModal.vue'
import CustomerAdjustmentPanel from '@/components/domain/customer/statement/CustomerAdjustmentPanel.vue'
import CustomerRefundPanel from '@/components/domain/customer/statement/CustomerRefundPanel.vue'
import CustomerDepositPanel from '@/components/domain/customer/statement/CustomerDepositPanel.vue'
import CashierIntakeRecords from '@/components/domain/customer/statement/CashierIntakeRecords.vue'
import { buildDatePresetRange, detectDatePreset } from '@/utils/datePreset'
import { getUser } from '@/services/auth'
import { createOffsetAllocationBatch, readOffsetAllocationBatch, resumeOffsetAllocationBatch, offsetAllocationProgress } from '@/services/models/offsetAllocationRecovery'
import { readOffsetRelease, resumeOffsetRelease } from '@/services/models/offsetReleaseRecovery'
import {
	allocateOffsetCreditV1,
	getOffsetCreditOperationV1,
	getOffsetReleaseOperationV1,
	allocatePrepayReceiptV1,
	beginReceiptAdjustmentV1,
	cancelReceiptAdjustmentV1,
	confirmAllocationV1,
	createOpeningDebtEntryV1,
	createOtherFeeEntryV1,
	createPrepayEntryV1,
	createFlowSettlementV1,
	createReceiptV1,
	exportCustomerAccountingLedgerV1,
	exportCustomerStatementV1,
	getCustomerStatementAnalysisV1,
	getCustomerStatementV1,
	listOffsetCreditPoolV1,
	listCustomerStatementRowsV1,
	previewAllocationV1,
	previewFlowSettlementV1,
	removeOpeningDebtEntryV1,
	removeOtherFeeEntryV1,
	removeFlowSettlementV1,
	removeOffsetCreditAllocationV1,
	removeReceiptV1,
	updateOpeningDebtEntryV1,
	updateOtherFeeEntryV1,
	updateFlowSettlementV1,
	updateReceiptV1
} from '@/services/customerSettlement'
import {
	buildCustomerAccountingLedgerExportFileName,
	buildCustomerAccountingLedgerWorkbookXml,
	buildCustomerStatementExportFileName,
	buildCustomerStatementWorkbookXml,
	downloadWorkbookFile
} from '@/components/domain/customer/statement/exportWorkbook'

const props = defineProps({
	recordId: { type: String, default: '' },
	scene: { type: String, default: '' },
	saleId: { type: String, default: '' }
})

const recordId = toRef(props, 'recordId')
const scene = toRef(props, 'scene')
const saleId = toRef(props, 'saleId')
const loading = ref(false)
const refreshingAfterSave = ref(false)
const analysisStale = ref(true)
let analysisRequestSeq = 0
let poolRequestSeq = 0
let historyRequestSeq = 0
const rowsLoading = ref(false)
const rowSummaryLoading = ref(false)
const analysisLoading = ref(false)
const previewing = ref(false)
const submitting = ref(false)
const confirming = ref(false)
const prepaySubmitting = ref(false)
const offsetEntrySubmitting = ref(false)
const exportingStatement = ref(false)
const exportingAccountingLedger = ref(false)
const flowPreviewLoading = ref(false)
const flowSubmitting = ref(false)
const openingDebtSubmitting = ref(false)
const otherFeeSubmitting = ref(false)
const offsetPoolLoading = ref(false)
const offsetHistoryLoading = ref(false)
const offsetAllocating = ref(false)
const offsetPendingBatch = ref(null)
const offsetPendingRelease = ref(null)
const offsetRecoveryError = ref('')
const prepayReceiptAllocating = ref(false)
const quickRoundingSubmitting = ref(false)
let receiptPeriodSummaryTimer = null
let offsetPeriodSummaryTimer = null

const customer = ref({})
const recentSales = ref([])
const netDebtSourceSales = ref([])
const recentReceipts = ref([])
const recentFlowSettlements = ref([])
const netDebtSourceFlowSettlements = ref([])
const recentOpeningDebts = ref([])
const recentOtherFees = ref([])
const previewPlan = ref(null)
const editableAllocations = ref([])
const receiptPeriodSummary = reactive(createPeriodAllocationSummaryState())
const offsetPeriodSummary = reactive(createPeriodAllocationSummaryState())
const statementRows = ref([])
const flowPreview = ref(null)
const bottleReferencePrice = ref('')
const checkedAllocationTargetKeys = ref([])
const offsetCheckedTargetKeys = ref([])
const offsetPoolRows = ref([])
const offsetHistoryRows = ref([])
const selectedOffsetReceipts = ref([])
const quickSceneApplied = ref(false)
const salesDetailMode = ref('all')
const editingReceiptId = ref('')
const editingReceiptSourceType = ref('')
const editingReceiptOperationId = ref('')
const receiptAdjustmentReleasedTargets = ref([])
const continuingPrepayReceiptId = ref('')
const continuingPrepayAvailableAmount = ref(0)
const continuingPrepayReceiptMode = ref('')
const offsetAdjustingReceiptId = ref('')
const offsetAdjustingReceiptRow = ref(null)
const editingFlowSettlementId = ref('')
const editingOpeningDebtId = ref('')
const editingOtherFeeId = ref('')
const activeOperationTab = ref('receipt')
const offsetHistoryExpanded = ref(false)
const openingDebtRecentExpanded = ref(false)
const otherFeeRecentExpanded = ref(false)
const receiptRecentPage = ref(1)
const receiptRecentPageSize = 5
const receiptRecentPageCount = computed(() => Math.max(1, Math.ceil(recentReceipts.value.length / receiptRecentPageSize)))
const pagedRecentReceipts = computed(() => {
	const start = (receiptRecentPage.value - 1) * receiptRecentPageSize
	return recentReceipts.value.slice(start, start + receiptRecentPageSize)
})
const rowsSearchRequestSeq = ref(0)
const operationTabs = [
	{ label: '登记收款/分配', value: 'receipt' },
	{ label: '出纳到账', value: 'cashier_intake' },
	{ label: '冲抵分配', value: 'offset' },
	{ label: '预付录入', value: 'prepay' },
	{ label: '押金', value: 'deposit' },
	{ label: '退款登记', value: 'refund' },
	{ label: '冲抵池录入', value: 'offset_entry' },
	{ label: '历史欠款登记', value: 'opening_debt' },
	{ label: '其他费用', value: 'other_fee' },
	{ label: '收款单', value: 'receipt_list' },
	{ label: '抹零冲回', value: 'rounding_reversal' },
	{ label: '多收款结清', value: 'prepay_writeoff' }
]
const QUICK_ROUNDING_SMALL_LIMIT = 20
const analysis = reactive({
	customer_price_unit: 'kg',
	requires_date_range: false,
	kg_loss_weight: 0,
	bottle_reference_weight: 0,
	bottle_reference_amount: null,
	bottle_reference_gap: null,
	bottle_should_receive_total: 0
})

const summary = reactive({
	receivable_balance: 0,
	prepay_balance: 0,
	prepay_manual_balance: 0,
	receipt_unallocated_balance: 0,
	offset_credit_balance: 0,
	net_balance: 0,
	should_receive_total: 0,
	amount_received_total: 0,
	last_receipt_at: null
})
const summaryScope = reactive({
	date_from: '',
	date_to: '',
	receivable_balance: 0,
	prepay_balance: 0,
	prepay_manual_balance: 0,
	receipt_unallocated_balance: 0,
	offset_credit_balance: 0,
	net_balance: 0,
	should_receive_total: 0,
	amount_received_total: 0,
	last_receipt_at: null
})

const receiptForm = reactive({
	amount: '',
	roundingAmount: '',
	bizDate: '',
	allocationMode: 'period',
	allocationStartDate: '',
	allocationEndDate: '',
	paymentMethod: 'cash',
	note: ''
})
const receiptPaymentMethodOptions = [
	{ label: '现金', value: 'cash' },
	{ label: '银行转账', value: 'bank' },
	{ label: '微信', value: 'wechat' },
	{ label: '支付宝', value: 'alipay' },
	{ label: '支票', value: 'check' }
]
const receiptAllocationModeOptions = [
	{ label: '时间段分配', value: 'period' },
	{ label: '勾选分配', value: 'checked' }
]
const offsetAllocationModeOptions = [
	{ label: '勾选分配（可多选）', value: 'checked' },
	{ label: '时间段分配', value: 'period' }
]
const prepayApplyStrategyOptions = [
	{ label: '仅入预付', value: 'hold_only' },
	{ label: '立即按区间冲欠', value: 'allocate_period' }
]

const prepayForm = reactive({
	amount: '',
	bizDate: '',
	paymentMethod: 'cash',
	applyStrategy: 'hold_only',
	allocationStartDate: '',
	allocationEndDate: '',
	note: ''
})
const offsetEntryForm = reactive({
	amount: '',
	bizDate: '',
	paymentMethod: 'cash',
	note: ''
})

const flowForm = reactive({
	bizDate: '',
	flowIndexPrev: '',
	flowIndexCurr: '',
	flowTheoryRatio: '',
	note: ''
})
const openingDebtForm = reactive({
	amount: '',
	bizDate: '',
	note: ''
})
const otherFeeForm = reactive({
	amount: '',
	bizDate: '',
	note: ''
})
const offsetAllocateForm = reactive({
	amount: '',
	allocationMode: 'checked',
	allocationStartDate: '',
	allocationEndDate: ''
})

const analysisFilters = reactive({
	dateFrom: '',
	dateTo: ''
})
const analysisDatePreset = ref('custom')

const rowFilters = reactive({
	dateFrom: '',
	dateTo: '',
	rowType: ''
})
const revenueDetailOpen = ref(false)
const ledgerTypeOptions = [{ label: '全部流水', value: '' }, { label: '抹零冲回', value: 'rounding_reversal' }, { label: '多收款结清', value: 'prepay_writeoff' }]
const ledgerTypeIndex = computed(() => Math.max(0, ledgerTypeOptions.findIndex(item => item.value === rowFilters.rowType)))
const hasAdjustmentSummary = computed(() => periodReport.value?.rule_version === 'customer-period-summary/2026-10-12.1')
const netRoundingText = computed(() => {
	const value = customerNetRounding(periodReport.value)
	return value === null ? '待核' : `¥${formatMoney(value)}`
})
const ledgerPeriodSubtotal = computed(() => {
	const key = rowFilters.rowType === 'rounding_reversal' ? 'rounding_reversal_total' : rowFilters.rowType === 'prepay_writeoff' ? 'settlement_writeoff_income' : ''
	const amount = periodReport.value?.[key]
	return typeof amount === 'number' && Number.isFinite(amount) ? amount : null
})
const rowsDatePreset = ref('custom')
const rowsDatePresetItems = [
	{ label: '本年累计', value: 'year' },
	{ label: '本月累计', value: 'month' },
	{ label: '本周', value: 'week' },
	{ label: '今日', value: 'today' },
	{ label: '自定义', value: 'custom' }
]

const rowsPager = reactive({
	page: 1,
	pageSize: 10,
	total: 0,
	hasMore: false
})
const offsetPoolPager = reactive({
	page: 1,
	pageSize: 10,
	total: 0,
	hasMore: false
})
const offsetHistoryPager = reactive({
	page: 1,
	pageSize: 10,
	total: 0,
	hasMore: false
})

const subtitle = computed(() => {
	if (!customer.value?.name) return '客户账务总览与流水'
	return `${customer.value.name} · 对账流水`
})
const activeOperationTabLabel = computed(() => {
	return operationTabs.find((item) => item.value === activeOperationTab.value)?.label || '登记收款/分配'
})

const rowsTotalPages = computed(() => {
	const pages = Math.ceil(Number(rowsPager.total || 0) / Number(rowsPager.pageSize || 10))
	return pages > 0 ? pages : 1
})
const headerRowsDateFromText = computed(() => `开始 ${normalizeDate(rowFilters.dateFrom) || '--'}`)
const headerRowsDateToText = computed(() => `结束 ${normalizeDate(rowFilters.dateTo) || '--'}`)
const offsetPoolTotalPages = computed(() => {
	const pages = Math.ceil(Number(offsetPoolPager.total || 0) / Number(offsetPoolPager.pageSize || 10))
	return pages > 0 ? pages : 1
})
const offsetHistoryTotalPages = computed(() => {
	const pages = Math.ceil(Number(offsetHistoryPager.total || 0) / Number(offsetHistoryPager.pageSize || 10))
	return pages > 0 ? pages : 1
})
const isEditingReceipt = computed(() => Boolean(normalizeString(editingReceiptId.value)))
const isContinuingPrepayReceipt = computed(() => Boolean(normalizeString(continuingPrepayReceiptId.value)))
const isStartingPrepayReceiptAllocation = computed(() => isContinuingPrepayReceipt.value && continuingPrepayReceiptMode.value === 'start')
const isAppendingPrepayReceiptAllocation = computed(() => isContinuingPrepayReceipt.value && continuingPrepayReceiptMode.value === 'continue')
const isOffsetAdjustmentActive = computed(() => Boolean(normalizeString(offsetAdjustingReceiptId.value)))
const isReceiptAdjustmentActive = computed(() => isEditingReceipt.value || isContinuingPrepayReceipt.value)
const isEditingCashierReceipt = computed(() => isCashierReceiptSourceType(editingReceiptSourceType.value))
const isEditingFlowSettlement = computed(() => Boolean(normalizeString(editingFlowSettlementId.value)))
const isEditingOpeningDebt = computed(() => Boolean(normalizeString(editingOpeningDebtId.value)))
const isEditingOtherFee = computed(() => Boolean(normalizeString(editingOtherFeeId.value)))
const isReceiptAmountReadonly = computed(() => isEditingCashierReceipt.value || isContinuingPrepayReceipt.value)
const isReceiptRoundingReadonly = computed(() => false)
const isReceiptImmutableReadonly = computed(() => isEditingCashierReceipt.value || isContinuingPrepayReceipt.value)
const receiptPrimaryActionLoading = computed(() => (
	isContinuingPrepayReceipt.value ? prepayReceiptAllocating.value : submitting.value
))
const receiptPrimaryActionLabel = computed(() => {
	if (isContinuingPrepayReceipt.value) return '保存分配'
	if (!isEditingReceipt.value) return '登记收款'
	return '保存整单调整'
})
const flowPrimaryActionLabel = computed(() => (isEditingFlowSettlement.value ? '保存结算单' : '生成结算单'))
const openingDebtPrimaryActionLabel = computed(() => (isEditingOpeningDebt.value ? '保存欠款' : '登记欠款'))
const otherFeePrimaryActionLabel = computed(() => (isEditingOtherFee.value ? '保存费用' : '登记费用'))

const hasSummaryScope = computed(() => Boolean(summaryScope.date_from && summaryScope.date_to))
const summaryReceivableBalanceDisplay = computed(() => (
	hasSummaryScope.value ? toNumber(summaryScope.receivable_balance, toNumber(summary.receivable_balance, 0)) : toNumber(summary.receivable_balance, 0)
))
const summaryDeductibleBalanceDisplay = computed(() => (
	hasSummaryScope.value ? toNumber(summaryScope.prepay_balance, toNumber(summary.prepay_balance, 0)) : toNumber(summary.prepay_balance, 0)
))
const summaryNetBalanceDisplay = computed(() => (
	hasSummaryScope.value ? toNumber(summaryScope.net_balance, toNumber(summary.net_balance, 0)) : toNumber(summary.net_balance, 0)
))
const summaryLastReceiptAtDisplay = computed(() => {
	if (hasSummaryScope.value) {
		const scopedTs = Number(summaryScope.last_receipt_at || 0)
		if (Number.isFinite(scopedTs) && scopedTs > 0) return scopedTs
	}
	const fallbackTs = Number(summary.last_receipt_at || 0)
	return Number.isFinite(fallbackTs) && fallbackTs > 0 ? fallbackTs : 0
})
const summaryLastReceiptText = computed(() => {
	const ts = Number(summaryLastReceiptAtDisplay.value || 0)
	if (!Number.isFinite(ts) || ts <= 0) return '-'
	const d = new Date(ts)
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
})
const periodSummary = ref(null)
let statementSummaryRequestSeq = 0
const periodReport = computed(() => normalizeCustomerPeriodSummary(periodSummary.value, {
	dateFrom: normalizeDate(rowFilters.dateFrom), dateTo: normalizeDate(rowFilters.dateTo)
}))
const periodScopeText = computed(() => `口径：${normalizeDate(rowFilters.dateFrom) || '--'} ~ ${normalizeDate(rowFilters.dateTo) || '--'}`)
const periodIsYear = computed(() => normalizeDate(rowFilters.dateFrom) === `${new Date().getFullYear()}-01-01` && normalizeDate(rowFilters.dateTo) === todayYmd())
function periodMoney(key) {
	const value = periodReport.value?.[key]
	if (['rounding_reversal_total', 'rounding_net_total', 'settlement_writeoff_income'].includes(key) && !(typeof value === 'number' && Number.isFinite(value))) return '待核'
	return typeof value === 'number' && Number.isFinite(value) ? `¥${formatMoney(value)}` : (periodReviewLabel(periodReport.value) || (periodReport.value ? '待核' : '未完成'))
}

const overviewScopeText = computed(() => (
	hasSummaryScope.value ? `口径：${summaryScope.date_from} ~ ${summaryScope.date_to}` : '口径：全量'
))
const overviewShouldReceiveTotal = computed(() => (
	hasSummaryScope.value ? toNumber(summaryScope.should_receive_total, 0) : toNumber(summary.should_receive_total, 0)
))
const overviewAmountReceivedTotal = computed(() => (
	hasSummaryScope.value ? toNumber(summaryScope.amount_received_total, 0) : toNumber(summary.amount_received_total, 0)
))
const overviewPrepayManualBalance = computed(() => (
	hasSummaryScope.value
		? toNumber(summaryScope.prepay_manual_balance, toNumber(summary.prepay_manual_balance, 0))
		: toNumber(summary.prepay_manual_balance, 0)
))
const overviewReceiptUnallocatedBalance = computed(() => (
	hasSummaryScope.value
		? toNumber(summaryScope.receipt_unallocated_balance, toNumber(summary.receipt_unallocated_balance, 0))
		: toNumber(summary.receipt_unallocated_balance, 0)
))
const overviewOffsetCreditBalance = computed(() => (
	hasSummaryScope.value
		? toNumber(summaryScope.offset_credit_balance, toNumber(summary.offset_credit_balance, 0))
		: toNumber(summary.offset_credit_balance, 0)
))

const customerPriceUnit = computed(() => normalizeString(customer.value?.default_price_unit) || 'kg')
const isFlowCustomer = computed(() => customerPriceUnit.value === 'm3')
const showFlowWorkspace = computed(() => isFlowCustomer.value || recentFlowSettlements.value.length > 0)
const currentMoneyScale = computed(() => (isFlowCustomer.value ? 3 : 2))
const isKgCustomer = computed(() => customerPriceUnit.value === 'kg')
const isBottleCustomer = computed(() => customerPriceUnit.value === 'bottle')
const defaultUnitPriceText = computed(() => {
	const value = toNullableNumber(customer.value?.default_unit_price)
	if (value == null) return '-'
	return `¥${formatMoney(value)} / ${priceUnitText(customerPriceUnit.value)}`
})
const latestFlowIndexCurr = computed(() => {
	const row = recentFlowSettlements.value[0]
	return row ? toNullableNumber(row.flow_index_curr) : null
})
const flowPeriodText = computed(() => {
	if (!flowPreview.value) return '-'
	const start = normalizeString(flowPreview.value.period_start_date)
	const end = normalizeString(flowPreview.value.period_end_date)
	if (start && end) return `${start} ~ ${end}`
	return end || start || '-'
})
const flowMeterStartText = computed(() => {
	if (!flowPreview.value) return '-'
	return normalizeString(flowPreview.value.meter_period_label) || '历史上次表数'
})
const flowMeterDiffText = computed(() => calcFlowMeterDiff(flowForm.flowIndexPrev, flowForm.flowIndexCurr))
const bottleReferenceAmount = computed(() => {
	const price = toNullableNumber(bottleReferencePrice.value)
	if (price == null || price < 0) return null
	return fix2(toNumber(analysis.bottle_reference_weight, 0) * price)
})
const bottleReferenceGap = computed(() => {
	if (bottleReferenceAmount.value == null) return null
	return fix2(toNumber(analysis.bottle_should_receive_total, 0) - bottleReferenceAmount.value)
})
const bottleReferenceAmountText = computed(() => {
	if (bottleReferenceAmount.value == null) return '待输入参考单价'
	return `¥${formatMoney(bottleReferenceAmount.value)}`
})
const bottleReferenceGapText = computed(() => {
	if (bottleReferenceGap.value == null) return '待输入参考单价'
	return `¥${formatMoney(bottleReferenceGap.value)}`
})
const receiptPaymentMethodIndex = computed(() => {
	const normalized = normalizeReceiptPaymentMethod(receiptForm.paymentMethod)
	const idx = receiptPaymentMethodOptions.findIndex((item) => item.value === normalized)
	return idx >= 0 ? idx : 0
})
const receiptPaymentMethodLabel = computed(() => {
	return receiptPaymentMethodOptions[receiptPaymentMethodIndex.value]?.label || '现金'
})
const receiptAllocationModeIndex = computed(() => {
	const normalized = normalizeReceiptAllocationMode(receiptForm.allocationMode)
	const idx = receiptAllocationModeOptions.findIndex((item) => item.value === normalized)
	return idx >= 0 ? idx : 0
})
const receiptAllocationModeLabel = computed(() => {
	return receiptAllocationModeOptions[receiptAllocationModeIndex.value]?.label || '时间段分配'
})
const offsetAllocationModeIndex = computed(() => {
	const normalized = normalizeReceiptAllocationMode(offsetAllocateForm.allocationMode)
	const idx = offsetAllocationModeOptions.findIndex((item) => item.value === normalized)
	return idx >= 0 ? idx : 0
})
const offsetAllocationModeLabel = computed(() => {
	return offsetAllocationModeOptions[offsetAllocationModeIndex.value]?.label || '勾选分配（可多选）'
})
const prepayPaymentMethodIndex = computed(() => {
	const normalized = normalizeReceiptPaymentMethod(prepayForm.paymentMethod)
	const idx = receiptPaymentMethodOptions.findIndex((item) => item.value === normalized)
	return idx >= 0 ? idx : 0
})
const prepayPaymentMethodLabel = computed(() => {
	return receiptPaymentMethodOptions[prepayPaymentMethodIndex.value]?.label || '现金'
})
const offsetEntryPaymentMethodIndex = computed(() => {
	const normalized = normalizeReceiptPaymentMethod(offsetEntryForm.paymentMethod)
	const idx = receiptPaymentMethodOptions.findIndex((item) => item.value === normalized)
	return idx >= 0 ? idx : 0
})
const offsetEntryPaymentMethodLabel = computed(() => {
	return receiptPaymentMethodOptions[offsetEntryPaymentMethodIndex.value]?.label || '现金'
})
const prepayApplyStrategyIndex = computed(() => {
	const normalized = normalizePrepayApplyStrategy(prepayForm.applyStrategy)
	const idx = prepayApplyStrategyOptions.findIndex((item) => item.value === normalized)
	return idx >= 0 ? idx : 0
})
const prepayApplyStrategyLabel = computed(() => {
	return prepayApplyStrategyOptions[prepayApplyStrategyIndex.value]?.label || '仅入预付'
})
const moneyInputPlaceholder = computed(() => (isFlowCustomer.value ? '请输入正数（最多3位小数）' : '请输入正数'))
const checkedTargetCandidates = computed(() => {
	const saleRows = (Array.isArray(recentSales.value) ? recentSales.value : [])
		.filter((row) => toNumber(row?.outstanding, 0) > 0)
		.map((row) => {
			const targetId = normalizeString(row?._id)
			return {
				key: `sale:${targetId}`,
				targetType: 'sale',
				targetId,
				date: normalizeString(row?.date),
				title: `销售单 ${normalizeString(row?.date) || '-'} / ${targetId.slice(-6)}`,
				outstanding: fix2(toNumber(row?.outstanding, 0))
			}
		})
		.filter((row) => Boolean(row.targetId))
	const flowRows = (Array.isArray(recentFlowSettlements.value) ? recentFlowSettlements.value : [])
		.filter((row) => toNumber(row?.outstanding, 0) > 0)
		.map((row) => {
			const targetId = normalizeString(row?._id)
			return {
				key: `flow_settlement:${targetId}`,
				targetType: 'flow_settlement',
				targetId,
				date: normalizeString(row?.biz_date),
				title: `流量结算 ${normalizeString(row?.biz_date) || '-'} / ${targetId.slice(-6)}`,
				outstanding: fix2(toNumber(row?.outstanding, 0))
			}
		})
		.filter((row) => Boolean(row.targetId))
	const openingDebtRows = (Array.isArray(recentOpeningDebts.value) ? recentOpeningDebts.value : [])
		.filter((row) => toNumber(row?.outstanding, 0) > 0)
		.map((row) => {
			const targetId = normalizeString(row?._id)
			return {
				key: `opening_debt:${targetId}`,
				targetType: 'opening_debt',
				targetId,
				date: normalizeString(row?.biz_date),
				title: `历史欠款 ${normalizeString(row?.biz_date) || '-'} / ${targetId.slice(-6)}`,
				outstanding: fix2(toNumber(row?.outstanding, 0))
			}
		})
		.filter((row) => Boolean(row.targetId))
	const otherFeeRows = (Array.isArray(recentOtherFees.value) ? recentOtherFees.value : [])
		.filter((row) => toNumber(row?.outstanding, 0) > 0)
		.map((row) => {
			const targetId = normalizeString(row?._id)
			return {
				key: `other_fee:${targetId}`,
				targetType: 'other_fee',
				targetId,
				date: normalizeString(row?.biz_date),
				title: `其他费用 ${normalizeString(row?.biz_date) || '-'} / ${targetId.slice(-6)}`,
				outstanding: fix2(toNumber(row?.outstanding, 0))
			}
		})
		.filter((row) => Boolean(row.targetId))
	const releasedRows = (Array.isArray(receiptAdjustmentReleasedTargets.value) ? receiptAdjustmentReleasedTargets.value : [])
		.map((row) => {
			const targetType = normalizeReceivableTargetTypeForForm(row?.target_type || row?.targetType)
			const targetId = normalizeString(row?.target_id || row?.targetId)
			if (!targetId) return null
			const date = normalizeString(row?.target_date || row?.date)
			return {
				key: `${targetType}:${targetId}`,
				targetType,
				targetId,
				date,
				title: normalizeString(row?.target_title || row?.title) || `${targetTypeText(targetType)} ${date || '-'} / ${targetId.slice(-6)}`,
				outstanding: fix2(toNumber(row?.outstanding, row?.amount || 0))
			}
		})
		.filter((row) => row && row.targetId && toNumber(row.outstanding, 0) > 0)
	const candidateMap = new Map()
	for (const row of [...saleRows, ...flowRows, ...openingDebtRows, ...otherFeeRows, ...releasedRows]) {
		const key = normalizeString(row?.key)
		if (!key) continue
		const current = candidateMap.get(key)
		if (!current) {
			candidateMap.set(key, { ...row })
			continue
		}
		candidateMap.set(key, {
			...current,
			outstanding: fix2(toNumber(current.outstanding, 0) + toNumber(row.outstanding, 0)),
			title: current.title || row.title,
			date: current.date || row.date
		})
	}
	return Array.from(candidateMap.values()).sort((a, b) => {
		if (a.date !== b.date) return a.date < b.date ? -1 : 1
		return a.key < b.key ? -1 : 1
	})
})
const checkedTargetOutstandingMap = computed(() => {
	const map = new Map()
	;(Array.isArray(checkedTargetCandidates.value) ? checkedTargetCandidates.value : []).forEach((row) => {
		const key = normalizeString(row?.key)
		if (!key) return
		map.set(key, fix2(toNumber(row?.outstanding, 0)))
	})
	return map
})
const checkedAllocationSelectedCount = computed(() => {
	const keys = Array.isArray(checkedAllocationTargetKeys.value) ? checkedAllocationTargetKeys.value : []
	const uniqueKeys = Array.from(new Set(keys.map((item) => normalizeString(item)).filter(Boolean)))
	return uniqueKeys.filter((key) => checkedTargetOutstandingMap.value.has(key)).length
})
const checkedAllocationSelectedTotal = computed(() => {
	const keys = Array.isArray(checkedAllocationTargetKeys.value) ? checkedAllocationTargetKeys.value : []
	const uniqueKeys = Array.from(new Set(keys.map((item) => normalizeString(item)).filter(Boolean)))
	const total = uniqueKeys.reduce((sum, key) => {
		if (!checkedTargetOutstandingMap.value.has(key)) return sum
		return sum + toNumber(checkedTargetOutstandingMap.value.get(key), 0)
	}, 0)
	return fix2(total)
})
const offsetCheckedTargetSelectedCount = computed(() => {
	const keys = Array.isArray(offsetCheckedTargetKeys.value) ? offsetCheckedTargetKeys.value : []
	const uniqueKeys = Array.from(new Set(keys.map((item) => normalizeString(item)).filter(Boolean)))
	return uniqueKeys.filter((key) => checkedTargetOutstandingMap.value.has(key)).length
})
const offsetCheckedTargetSelectedTotal = computed(() => {
	const keys = Array.isArray(offsetCheckedTargetKeys.value) ? offsetCheckedTargetKeys.value : []
	const uniqueKeys = Array.from(new Set(keys.map((item) => normalizeString(item)).filter(Boolean)))
	const total = uniqueKeys.reduce((sum, key) => {
		if (!checkedTargetOutstandingMap.value.has(key)) return sum
		return sum + toNumber(checkedTargetOutstandingMap.value.get(key), 0)
	}, 0)
	return fix2(total)
})
const selectedOffsetReceiptIds = computed(() => {
	return Array.from(
		new Set(
			(Array.isArray(selectedOffsetReceipts.value) ? selectedOffsetReceipts.value : [])
				.map((row) => normalizeString(row?._id))
				.filter(Boolean)
		)
	)
})
const selectedOffsetReceiptCount = computed(() => selectedOffsetReceiptIds.value.length)
const selectedOffsetReceiptAvailableTotal = computed(() => {
	return fix2(
		(Array.isArray(selectedOffsetReceipts.value) ? selectedOffsetReceipts.value : []).reduce(
			(sum, row) => sum + toNumber(row?.unallocated_amount, 0),
			0
		)
	)
})
const selectedOffsetReceiptSummary = computed(() => {
	if (isOffsetAdjustmentActive.value) return offsetAdjustmentSourceText.value
	if (selectedOffsetReceiptCount.value <= 0) return '-'
	return `已选 ${selectedOffsetReceiptCount.value} 笔（可用合计 ¥${formatMoney(selectedOffsetReceiptAvailableTotal.value)}）`
})
const offsetAdjustmentSourceText = computed(() => {
	const row = offsetAdjustingReceiptRow.value || {}
	const receiptId = normalizeString(row?._id || offsetAdjustingReceiptId.value)
	if (!receiptId) return '-'
	const sourceDate = normalizeDate(row?.source_sale_date) || normalizeDate(row?.biz_date) || '-'
	const amount = formatMoney(row?.amount)
	return `${sourceDate} · ¥${amount} · ${receiptId.slice(-6)}`
})
const receiptPeriodSummaryKey = computed(() => buildReceiptPeriodSummaryKey())
const offsetPeriodSummaryKey = computed(() => buildOffsetPeriodSummaryKey())
const receiptPeriodSummaryReady = computed(() => (
	Boolean(receiptPeriodSummaryKey.value)
	&& receiptPeriodSummary.loaded
	&& receiptPeriodSummary.key === receiptPeriodSummaryKey.value
))
const offsetPeriodSummaryReady = computed(() => (
	Boolean(offsetPeriodSummaryKey.value)
	&& offsetPeriodSummary.loaded
	&& offsetPeriodSummary.key === offsetPeriodSummaryKey.value
))
const receiptPeriodSummaryPending = computed(() => (
	normalizeReceiptAllocationMode(receiptForm.allocationMode) === 'period'
	&& Boolean(receiptPeriodSummaryKey.value)
	&& receiptPeriodSummary.loading
	&& receiptPeriodSummary.key === receiptPeriodSummaryKey.value
	&& !receiptPeriodSummaryReady.value
))
const offsetPeriodSummaryPending = computed(() => (
	normalizeReceiptAllocationMode(offsetAllocateForm.allocationMode) === 'period'
	&& Boolean(offsetPeriodSummaryKey.value)
	&& offsetPeriodSummary.loading
	&& offsetPeriodSummary.key === offsetPeriodSummaryKey.value
	&& !offsetPeriodSummaryReady.value
))
const receiptOperationTargetTotal = computed(() => {
	if (normalizeReceiptAllocationMode(receiptForm.allocationMode) === 'period') {
		return receiptPeriodSummaryReady.value ? receiptPeriodSummary.totalOutstanding : 0
	}
	return checkedAllocationSelectedTotal.value
})
const receiptOperationTargetCount = computed(() => {
	if (normalizeReceiptAllocationMode(receiptForm.allocationMode) === 'period') {
		return receiptPeriodSummaryReady.value ? receiptPeriodSummary.targetCount : 0
	}
	return checkedAllocationSelectedCount.value
})
const receiptOperationTargetMeta = computed(() => {
	const mode = normalizeReceiptAllocationMode(receiptForm.allocationMode)
	if (mode === 'period') {
		const start = normalizeDate(receiptForm.allocationStartDate)
		const end = normalizeDate(receiptForm.allocationEndDate)
		const scope = start && end ? `${start} ~ ${end}` : '日期未完整'
		if (!start || !end || start > end) return `${scope} · 待校验`
		if (receiptPeriodSummaryPending.value) return `${scope} · 校验中`
		if (receiptPeriodSummary.error && receiptPeriodSummary.key === receiptPeriodSummaryKey.value) return `${scope} · 汇总失败`
		if (!receiptPeriodSummaryReady.value) return `${scope} · 待校验`
		return `${scope} · ${receiptOperationTargetCount.value} 笔`
	}
	return `已选 ${receiptOperationTargetCount.value} 笔`
})
const receiptOperationTargetValue = computed(() => {
	if (normalizeReceiptAllocationMode(receiptForm.allocationMode) !== 'period') {
		return formatOperationSummaryMoney(receiptOperationTargetTotal.value)
	}
	if (receiptPeriodSummaryPending.value) return '校验中'
	if (receiptPeriodSummary.error && receiptPeriodSummary.key === receiptPeriodSummaryKey.value) return '汇总失败'
	if (!receiptPeriodSummaryReady.value) return '待校验'
	return formatOperationSummaryMoney(receiptOperationTargetTotal.value)
})
const receiptPeriodRangeHintText = computed(() => {
	if (receiptPeriodSummaryPending.value) return '当前区间累计欠款：校验中'
	if (receiptPeriodSummary.error && receiptPeriodSummary.key === receiptPeriodSummaryKey.value) return '当前区间累计欠款：汇总失败'
	if (!receiptPeriodSummaryReady.value) return '当前区间累计欠款：待校验'
	return `当前区间累计欠款：¥${formatMoney(receiptOperationTargetTotal.value)}（${receiptOperationTargetCount.value} 笔）`
})
const receiptEstimatedRemainingPrepay = computed(() => {
	if (normalizeReceiptAllocationMode(receiptForm.allocationMode) === 'period') {
		return receiptPeriodSummaryReady.value ? receiptPeriodSummary.prepayAmount : 0
	}
	const receiptAmount = operationPositiveAmount(receiptForm.amount)
	if (!(receiptAmount > 0)) return 0
	const targetAmount = toNumber(receiptOperationTargetTotal.value, 0)
	return fix2(Math.max(receiptAmount - Math.max(targetAmount, 0), 0))
})
const receiptEstimatedRemainingPrepayValue = computed(() => {
	if (normalizeReceiptAllocationMode(receiptForm.allocationMode) !== 'period') {
		return formatOperationSummaryMoney(receiptEstimatedRemainingPrepay.value)
	}
	if (receiptPeriodSummaryPending.value) return '校验中'
	if (receiptPeriodSummary.error && receiptPeriodSummary.key === receiptPeriodSummaryKey.value) return '汇总失败'
	if (!receiptPeriodSummaryReady.value) return '待校验'
	return formatOperationSummaryMoney(receiptEstimatedRemainingPrepay.value)
})
const receiptOperationSummaryItems = computed(() => {
	return [
		{
			key: 'receipt-target',
			label: '待冲欠款',
			value: receiptOperationTargetValue.value,
			meta: receiptOperationTargetMeta.value,
			tone: 'debt',
			pending: receiptPeriodSummaryPending.value
		},
		{
			key: 'receipt-amount',
			label: '本次收款',
			value: formatOperationSummaryInput(receiptForm.amount),
			meta: receiptPaymentMethodLabel.value,
			tone: 'primary',
			pending: operationPositiveAmount(receiptForm.amount) <= 0
		},
		{
			key: 'receipt-rounding',
			label: '本次抹零',
			value: formatOperationSummaryMoney(toNumber(receiptForm.roundingAmount, 0)),
			meta: '需全部落到应收目标',
			tone: 'credit'
		},
		{
			key: 'receipt-prepay',
			label: '预计剩余待分配',
			value: receiptEstimatedRemainingPrepayValue.value,
			meta: normalizeReceiptAllocationMode(receiptForm.allocationMode) === 'period' ? '按后端全量范围校验' : '按当前选择自动估算',
			tone: 'result',
			pending: operationPositiveAmount(receiptForm.amount) <= 0 || receiptPeriodSummaryPending.value
		}
	]
})
const offsetOperationTargetTotal = computed(() => {
	if (normalizeReceiptAllocationMode(offsetAllocateForm.allocationMode) === 'period') {
		return offsetPeriodSummaryReady.value ? offsetPeriodSummary.totalOutstanding : 0
	}
	return offsetCheckedTargetSelectedTotal.value
})
const offsetOperationTargetCount = computed(() => {
	if (normalizeReceiptAllocationMode(offsetAllocateForm.allocationMode) === 'period') {
		return offsetPeriodSummaryReady.value ? offsetPeriodSummary.targetCount : 0
	}
	return offsetCheckedTargetSelectedCount.value
})
const offsetOperationTargetMeta = computed(() => {
	const mode = normalizeReceiptAllocationMode(offsetAllocateForm.allocationMode)
	if (mode === 'period') {
		const start = normalizeDate(offsetAllocateForm.allocationStartDate)
		const end = normalizeDate(offsetAllocateForm.allocationEndDate)
		const scope = start && end ? `${start} ~ ${end}` : '日期未完整'
		if (!start || !end || start > end) return `${scope} · 待校验`
		if (offsetPeriodSummaryPending.value) return `${scope} · 校验中`
		if (offsetPeriodSummary.error && offsetPeriodSummary.key === offsetPeriodSummaryKey.value) return `${scope} · 汇总失败`
		if (!offsetPeriodSummaryReady.value) return `${scope} · 待校验`
		return `${scope} · ${offsetOperationTargetCount.value} 笔`
	}
	return `已选 ${offsetOperationTargetCount.value} 笔`
})
const offsetOperationTargetValue = computed(() => {
	if (normalizeReceiptAllocationMode(offsetAllocateForm.allocationMode) !== 'period') {
		return formatOperationSummaryMoney(offsetOperationTargetTotal.value)
	}
	if (offsetPeriodSummaryPending.value) return '校验中'
	if (offsetPeriodSummary.error && offsetPeriodSummary.key === offsetPeriodSummaryKey.value) return '汇总失败'
	if (!offsetPeriodSummaryReady.value) return '待校验'
	return formatOperationSummaryMoney(offsetOperationTargetTotal.value)
})
const offsetPeriodRangeHintText = computed(() => {
	if (offsetPeriodSummaryPending.value) return '当前区间累计欠款：校验中'
	if (offsetPeriodSummary.error && offsetPeriodSummary.key === offsetPeriodSummaryKey.value) return '当前区间累计欠款：汇总失败'
	if (!offsetPeriodSummaryReady.value) return '当前区间累计欠款：待校验'
	return `当前区间累计欠款：¥${formatMoney(offsetOperationTargetTotal.value)}（${offsetOperationTargetCount.value} 笔）`
})
const offsetOperationAvailableAmount = computed(() => (
	isOffsetAdjustmentActive.value
		? operationPositiveAmount(offsetAllocateForm.amount)
		: selectedOffsetReceiptAvailableTotal.value
))
const offsetEstimatedAllocatableAmount = computed(() => {
	const amount = operationPositiveAmount(offsetAllocateForm.amount)
	const available = toNumber(offsetOperationAvailableAmount.value, 0)
	const target = toNumber(offsetOperationTargetTotal.value, 0)
	if (!(amount > 0) || !(available > 0) || !(target > 0)) return 0
	return fix2(Math.min(amount, available, target))
})
const offsetEstimatedAllocatableText = computed(() => {
	if (normalizeReceiptAllocationMode(offsetAllocateForm.allocationMode) === 'period') {
		if (offsetPeriodSummaryPending.value) return '校验中'
		if (offsetPeriodSummary.error && offsetPeriodSummary.key === offsetPeriodSummaryKey.value) return '汇总失败'
		if (!offsetPeriodSummaryReady.value) return '待校验'
	}
	if (operationPositiveAmount(offsetAllocateForm.amount) <= 0) return '待输入'
	if (toNumber(offsetOperationAvailableAmount.value, 0) <= 0) return '暂无来源'
	if (toNumber(offsetOperationTargetTotal.value, 0) <= 0) return '暂无欠款'
	return formatOperationSummaryMoney(offsetEstimatedAllocatableAmount.value)
})
const offsetOperationSummaryItems = computed(() => [
	{
		key: 'offset-available',
		label: '来源可用',
		value: formatOperationSummaryMoney(offsetOperationAvailableAmount.value),
		meta: isOffsetAdjustmentActive.value ? '调整当前冲抵来源' : `已选 ${selectedOffsetReceiptCount.value} 笔`,
		tone: 'credit',
		pending: toNumber(offsetOperationAvailableAmount.value, 0) <= 0
	},
	{
		key: 'offset-amount',
		label: '本次冲抵',
		value: formatOperationSummaryInput(offsetAllocateForm.amount),
		meta: offsetAllocationModeLabel.value,
		tone: 'primary',
		pending: operationPositiveAmount(offsetAllocateForm.amount) <= 0
	},
	{
		key: 'offset-target',
		label: '待冲欠款',
		value: offsetOperationTargetValue.value,
		meta: offsetOperationTargetMeta.value,
		tone: 'debt',
		pending: offsetPeriodSummaryPending.value
	},
	{
		key: 'offset-estimated',
		label: '预计可冲抵',
		value: offsetEstimatedAllocatableText.value,
		meta: '按当前选择估算，提交前校验',
		tone: 'result',
		pending: offsetEstimatedAllocatableAmount.value <= 0
	}
])
const operationSummaryItems = computed(() => {
	if (activeOperationTab.value === 'receipt') return receiptOperationSummaryItems.value
	if (activeOperationTab.value === 'offset') return offsetOperationSummaryItems.value
	return []
})
const allocationDecisionStickyVisible = computed(() => {
	return ['receipt', 'offset'].includes(activeOperationTab.value) && operationSummaryItems.value.length > 0
})
const allocationDecisionModeLabel = computed(() => {
	if (activeOperationTab.value === 'receipt') return receiptAllocationModeLabel.value
	if (activeOperationTab.value === 'offset') return offsetAllocationModeLabel.value
	return ''
})
const allocationDecisionStickyTitle = computed(() => {
	const mode = allocationDecisionModeLabel.value
	return mode ? `${activeOperationTabLabel.value} · ${mode}` : activeOperationTabLabel.value
})
const recentSalesDisplayRows = computed(() => {
	const saleRows = buildSaleDetailSaleRows(recentSales.value)
	const flowRows = buildSaleDetailFlowRows(recentFlowSettlements.value)
	return sortSaleDetailRows([...flowRows, ...saleRows]).slice(0, 100)
})
const netDebtSalesDetailRows = computed(() =>
	buildNetDebtSalesDetailSourceRows().filter((row) => isNetDebtSalesDetailRow(row))
)
const salesDetailRows = computed(() => (
	salesDetailMode.value === 'net_debt'
		? netDebtSalesDetailRows.value
		: recentSalesDisplayRows.value
))
const salesDetailSectionTitle = computed(() => (
	salesDetailMode.value === 'net_debt'
		? '销售明细（净欠款来源）'
		: '销售明细（近100条）'
))
const salesDetailLocatedHint = computed(() => {
	const count = netDebtSalesDetailRows.value.length
	if (count <= 0) return '当前日期范围暂无净欠款来源'
	const scope = resolveSalesDetailScopeText()
	return `${scope} · ${count} 条`
})
const salesDetailEmptyTitle = computed(() => (
	salesDetailMode.value === 'net_debt' ? '当前日期范围暂无净欠款来源销售单' : '暂无销售明细'
))
const activeWorkspace = ref('operations')
const workspaceTabs = computed(() => [
	{ label: '账务操作', value: 'operations' },
	{ label: '销售明细', value: 'sales' },
	{ label: '账务流水', value: 'ledger' },
	...(showFlowWorkspace.value ? [{ label: isFlowCustomer.value ? '流量结算' : '历史流量', value: 'flow' }] : []),
	...(isKgCustomer.value || isBottleCustomer.value ? [{ label: '经营分析', value: 'analysis' }] : [])
])
const { page: salesPage, visible: salesPageRows } = useStatementPage(salesDetailRows)
const { page: flowHistoryPage, visible: flowHistoryPageRows } = useStatementPage(recentFlowSettlements, 5)
const { page: receiptTargetPage, visible: receiptTargetPageRows } = useStatementPage(checkedTargetCandidates)
const { page: allocationPreviewPage, visible: allocationPreviewPageRows } = useStatementPage(editableAllocations)
const salesRecordKey = row => row.record_key || row._id
const ledgerRecordKey = row => `${row.row_type}:${row.row_id}`
const salesColumns = [
	{ key: 'date', label: '日期', value: row => row.date || '-' },
	{ key: 'type', label: '业务 / 单据', value: row => bizModeText(row.biz_mode) },
	{ key: 'receivable', label: '应收', value: row => `¥${formatRecordMoney(row.should_receive, row)}` },
	{ key: 'received', label: '实收', value: row => `¥${formatRecordMoney(isSaleRecordRow(row) ? resolveSaleManualReceived(row) : row.amount_received, row)}` },
	{ key: 'outstanding', label: '未收', value: row => `¥${formatRecordMoney(row.outstanding, row)}` },
	{ key: 'status', label: '状态', value: row => paymentStatusText(row.payment_status) }
]
const ledgerColumns = [
	{ key: 'date', label: '日期', value: row => row.biz_date || '-' },
	{ key: 'type', label: '单据', value: row => row.row_type === 'receipt' ? receiptDocumentLabel(row) : ({sale:'销售单',allocation:'收款分配',flow_settlement:'流量结算',opening_debt:'历史欠款',balance_adjustment:'非现金余额调整',other_fee:'其他费用',rounding_reversal:'抹零冲回',prepay_writeoff:'多收款结清'}[row.row_type] || '其他') },
	{ key: 'amount', label: '发生金额', value: row => `¥${formatRecordMoney(row.amount, row)}` },
	{ key: 'outstanding', label: '未收', value: row => ['sale', 'flow_settlement', 'opening_debt', 'other_fee', 'balance_adjustment', 'rounding_reversal'].includes(row.row_type) ? `¥${formatRecordMoney(row.outstanding, row)}` : '—' },
	{ key: 'rounding', label: '收款抹零', value: row => row.row_type === 'receipt' ? `¥${formatMoney(row.rounding_allocated_amount || 0)}` : (row.receipt_rounding_amount > 0 ? `¥${formatRecordMoney(row.receipt_rounding_amount, row)}` : '—') },
	{ key: 'status', label: '状态', value: row => statementRowStatus(row) }
]
const receiptPreviewStale = ref(false)
const receiptPreviewKey = ref('')
const receiptInputKey = computed(() => JSON.stringify([
	recordId.value, receiptForm.amount, receiptForm.roundingAmount, receiptForm.bizDate,
	receiptForm.allocationMode, receiptForm.allocationStartDate, receiptForm.allocationEndDate,
	receiptForm.paymentMethod, receiptForm.note, [...checkedAllocationTargetKeys.value].sort()
]))
const receiptPreviewReady = computed(() => Boolean(previewPlan.value) && receiptPreviewKey.value === receiptInputKey.value && !receiptPreviewStale.value)
let receiptPreviewRequestSeq = 0
function invalidateReceiptPreview() {
	receiptPreviewRequestSeq += 1
	if (receiptPreviewKey.value || previewPlan.value || previewing.value) receiptPreviewStale.value = true
	previewPlan.value = null
	editableAllocations.value = []
	receiptPreviewKey.value = ''
	allocationPreviewPage.value = 1
}
watch(receiptInputKey, invalidateReceiptPreview, { flush: 'sync' })
watch(salesDetailMode, () => { salesPage.value = 1 })

async function onWorkspaceChange(value, reveal = false) {
	if (!workspaceTabs.value.some(tab => tab.value === value)) return
	activeWorkspace.value = value
	if (reveal) {
		await nextTick()
		uni.pageScrollTo({ selector: '#statement-workspace-nav', duration: 200, offsetTop: -44 })
	}
}

const quickRoundingSmallCandidates = computed(() => (
	(Array.isArray(salesPageRows.value) ? salesPageRows.value : [])
		.filter((row) => canQuickRoundSalesDetailRow(row))
		.filter((row) => resolveSalesDetailOutstanding(row) <= QUICK_ROUNDING_SMALL_LIMIT)
))
const quickRoundingSmallCandidateCount = computed(() => quickRoundingSmallCandidates.value.length)
const quickRoundingSmallCandidateTotal = computed(() => fix2(
	quickRoundingSmallCandidates.value.reduce((sum, row) => sum + resolveSalesDetailOutstanding(row), 0)
))

function toNumber(value, fallback = 0) {
	const num = Number(value)
	return Number.isFinite(num) ? num : fallback
}

function toNullableNumber(value) {
	if (value === '' || value == null) return null
	const num = Number(value)
	return Number.isFinite(num) ? num : null
}

function fix2(value) {
	const num = Number(value)
	return Number.isFinite(num) ? Number(num.toFixed(2)) : 0
}

function fixCurrentMoney(value) {
	const scale = currentMoneyScale.value
	if (scale === 3) {
		const truncated = truncateDecimal(value, 3)
		return truncated == null ? 0 : truncated
	}
	return fix2(value)
}

function operationPositiveAmount(value) {
	const amount = Number(value)
	if (!Number.isFinite(amount) || amount <= 0) return 0
	return fixCurrentMoney(amount)
}

function formatOperationSummaryMoney(value) {
	return `¥${formatMoney(value)}`
}

function formatOperationSummaryInput(value, pendingText = '待输入') {
	const amount = operationPositiveAmount(value)
	if (!(amount > 0)) return pendingText
	return formatOperationSummaryMoney(amount)
}

function createPeriodAllocationSummaryState() {
	return {
		key: '',
		loading: false,
		loaded: false,
		error: '',
		totalOutstanding: 0,
		targetCount: 0,
		targetDateStart: '',
		targetDateEnd: '',
		allocatedTotal: 0,
		receiptAllocatedTotal: 0,
		roundingAllocatedTotal: 0,
		prepayAmount: 0
	}
}

function resetPeriodAllocationSummary(state, key = '', loading = false) {
	state.key = key
	state.loading = loading
	state.loaded = false
	state.error = ''
	state.totalOutstanding = 0
	state.targetCount = 0
	state.targetDateStart = ''
	state.targetDateEnd = ''
	state.allocatedTotal = 0
	state.receiptAllocatedTotal = 0
	state.roundingAllocatedTotal = 0
	state.prepayAmount = 0
}

function normalizeSummaryAmount(value) {
	const amount = Number(value)
	if (!Number.isFinite(amount) || amount < 0) return 0
	return fixCurrentMoney(amount)
}

function buildReceiptPeriodSummaryParams() {
	const customerId = normalizeString(recordId.value)
	const mode = normalizeReceiptAllocationMode(receiptForm.allocationMode)
	const start = normalizeDate(receiptForm.allocationStartDate)
	const end = normalizeDate(receiptForm.allocationEndDate)
	if (!customerId || mode !== 'period' || !start || !end || start > end) return null
	const amount = normalizeSummaryAmount(receiptForm.amount)
	const roundingAmount = normalizeSummaryAmount(receiptForm.roundingAmount)
	return {
		key: ['receipt', customerId, start, end, amount, roundingAmount].join('|'),
		customerId,
		amount,
		roundingAmount,
		start,
		end
	}
}

function buildOffsetPeriodSummaryParams() {
	const customerId = normalizeString(recordId.value)
	const mode = normalizeReceiptAllocationMode(offsetAllocateForm.allocationMode)
	const start = normalizeDate(offsetAllocateForm.allocationStartDate)
	const end = normalizeDate(offsetAllocateForm.allocationEndDate)
	if (!customerId || mode !== 'period' || !start || !end || start > end) return null
	const amount = normalizeSummaryAmount(offsetAllocateForm.amount)
	return {
		key: ['offset', customerId, start, end, amount].join('|'),
		customerId,
		amount,
		roundingAmount: 0,
		start,
		end
	}
}

function buildReceiptPeriodSummaryKey() {
	return buildReceiptPeriodSummaryParams()?.key || ''
}

function buildOffsetPeriodSummaryKey() {
	return buildOffsetPeriodSummaryParams()?.key || ''
}

function applyPeriodAllocationSummaryPlan(state, key, plan = {}) {
	if (!key) return
	state.key = key
	state.loading = false
	state.loaded = true
	state.error = ''
	state.totalOutstanding = fixCurrentMoney(toNumber(plan?.total_outstanding_before, 0))
	state.targetCount = Math.max(toNumber(plan?.target_count, 0), 0)
	state.targetDateStart = normalizeDate(plan?.target_date_start)
	state.targetDateEnd = normalizeDate(plan?.target_date_end)
	state.allocatedTotal = fixCurrentMoney(toNumber(plan?.allocated_total, 0))
	state.receiptAllocatedTotal = fixCurrentMoney(toNumber(plan?.receipt_allocated_total, 0))
	state.roundingAllocatedTotal = fixCurrentMoney(toNumber(plan?.rounding_allocated_total, 0))
	state.prepayAmount = fixCurrentMoney(toNumber(plan?.prepay_amount, 0))
}

function failPeriodAllocationSummary(state, key, err) {
	if (state.key !== key) return
	state.loading = false
	state.loaded = false
	state.error = normalizeString(err?.message || err) || '汇总失败'
}

async function loadPeriodAllocationSummary(state, params) {
	if (!params?.key) return
	try {
		const res = await previewAllocationV1({
			customerId: params.customerId,
			amount: params.amount,
			roundingAmount: params.roundingAmount,
			allocationMode: 'period',
			allocationStartDate: params.start,
			allocationEndDate: params.end,
			summaryOnly: true
		})
		if (state.key !== params.key) return
		if (res?.code !== 0) {
			failPeriodAllocationSummary(state, params.key, res?.msg || '汇总失败')
			return
		}
		applyPeriodAllocationSummaryPlan(state, params.key, res?.data || {})
	} catch (err) {
		failPeriodAllocationSummary(state, params.key, err)
	}
}

function scheduleReceiptPeriodSummary() {
	if (receiptPeriodSummaryTimer) clearTimeout(receiptPeriodSummaryTimer)
	const params = activeOperationTab.value === 'receipt' ? buildReceiptPeriodSummaryParams() : null
	if (!params) {
		resetPeriodAllocationSummary(receiptPeriodSummary)
		return
	}
	resetPeriodAllocationSummary(receiptPeriodSummary, params.key, true)
	receiptPeriodSummaryTimer = setTimeout(() => {
		loadPeriodAllocationSummary(receiptPeriodSummary, params)
	}, 350)
}

function scheduleOffsetPeriodSummary() {
	if (offsetPeriodSummaryTimer) clearTimeout(offsetPeriodSummaryTimer)
	const params = activeOperationTab.value === 'offset' ? buildOffsetPeriodSummaryParams() : null
	if (!params) {
		resetPeriodAllocationSummary(offsetPeriodSummary)
		return
	}
	resetPeriodAllocationSummary(offsetPeriodSummary, params.key, true)
	offsetPeriodSummaryTimer = setTimeout(() => {
		loadPeriodAllocationSummary(offsetPeriodSummary, params)
	}, 350)
}

function syncReceiptPeriodSummaryFromPlan(plan) {
	const params = buildReceiptPeriodSummaryParams()
	if (!params) return
	applyPeriodAllocationSummaryPlan(receiptPeriodSummary, params.key, plan || {})
}

function syncOffsetPeriodSummaryFromPlan(plan) {
	const params = buildOffsetPeriodSummaryParams()
	if (!params) return
	applyPeriodAllocationSummaryPlan(offsetPeriodSummary, params.key, plan || {})
}

function normalizeDecimalText(value) {
	const raw = value == null ? '' : String(value).trim()
	if (!raw) return ''
	if (/^[+-]?\d+(?:\.\d+)?$/.test(raw)) return raw
	const num = Number(raw)
	if (!Number.isFinite(num)) return ''
	return String(num)
}

function pow10BigInt(digits) {
	const value = Number(digits)
	if (!Number.isFinite(value) || value <= 0) return 1n
	return 10n ** BigInt(Math.floor(value))
}

function scaleBigInt(value, fromScale, toScale) {
	if (fromScale === toScale) return value
	if (fromScale < toScale) {
		return value * pow10BigInt(toScale - fromScale)
	}
	return value / pow10BigInt(fromScale - toScale)
}

function toScaledBigInt(value, scaleDigits) {
	const normalized = normalizeDecimalText(value)
	if (!normalized) return null
	const sourceScale = countDecimalPlaces(normalized)
	const parsed = parseScaledBigInt(normalized, sourceScale)
	if (parsed == null) return null
	const digits = Math.max(Math.floor(Number(scaleDigits || 0)), 0)
	return scaleBigInt(parsed, sourceScale, digits)
}

function formatScaledBigIntFixed(value, scaleDigits) {
	const digits = Math.max(Math.floor(Number(scaleDigits || 0)), 0)
	const negative = value < 0n
	const absValue = negative ? -value : value
	const source = absValue.toString().padStart(digits + 1, '0')
	if (digits <= 0) return `${negative ? '-' : ''}${source}`
	const integerPart = source.slice(0, -digits) || '0'
	const decimalPart = source.slice(-digits)
	return `${negative ? '-' : ''}${integerPart}.${decimalPart}`
}

function truncateDecimal(value, scale = 2) {
	const digits = Math.max(Math.floor(Number(scale || 0)), 0)
	const scaled = toScaledBigInt(value, digits)
	if (scaled == null) return null
	const factor = 10 ** digits
	if (!Number.isFinite(factor) || factor <= 0) return Number(scaled)
	return Number(scaled) / factor
}

function formatMoney(value, precision = isFlowCustomer.value ? 3 : 2) {
	const scaled = toScaledBigInt(value, precision)
	if (scaled == null) return formatScaledBigIntFixed(0n, precision)
	return formatScaledBigIntFixed(scaled, precision)
}

function formatRecordMoney(value, row) {
	return formatMoney(value, (row?.record_type || row?.row_type) === 'flow_settlement' ? 3 : currentMoneyScale.value)
}

function formatSummaryMoney(value) {
	return formatMoney(value)
}

function formatNullableNumber(value) {
	const num = toNullableNumber(value)
	if (num == null) return '-'
	return String(num)
}

function formatFlowNumber(value) {
	const scaled = toScaledBigInt(value, 4)
	if (scaled == null) return '-'
	return formatScaledBigIntFixed(scaled, 4)
}

function formatFlowInput(value) {
	const scaled = toScaledBigInt(value, 3)
	if (scaled == null) return ''
	return formatScaledBigIntFixed(scaled, 3)
}

function formatNullableWeight(value) {
	const num = toNullableNumber(value)
	if (num == null) return '-'
	return `${num} kg`
}

function normalizeString(value) {
	if (value == null) return ''
	return String(value).trim()
}

function datePickerValue(value) {
	const text = normalizeString(value)
	if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return ''
	const [year, month, day] = text.split('-').map((item) => Number(item))
	if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return ''
	if (month < 1 || month > 12) return ''
	const maxDay = new Date(year, month, 0).getDate()
	if (day < 1 || day > maxDay) return ''
	return text
}

function normalizeDate(value) {
	const text = normalizeString(value)
	if (!text) return ''
	const matched = text.match(/^(\d{4})-(\d{2})-(\d{2})$/)
	if (matched) return matched[0]
	const parsed = Date.parse(text)
	if (!Number.isFinite(parsed) || parsed <= 0) return ''
	const date = new Date(parsed)
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function countDecimalPlaces(text) {
	const source = normalizeString(text)
	const dotIndex = source.indexOf('.')
	if (dotIndex < 0) return 0
	return Math.max(source.length - dotIndex - 1, 0)
}

function parseScaledBigInt(text, scaleDigits) {
	const source = normalizeString(text)
	if (!source) return null
	const match = source.match(/^([+-]?)(\d+)(?:\.(\d+))?$/)
	if (!match) return null
	const sign = match[1] === '-' ? -1n : 1n
	const integerPart = match[2] || '0'
	const decimalPart = (match[3] || '').padEnd(scaleDigits, '0').slice(0, scaleDigits)
	const combined = `${integerPart}${decimalPart}`.replace(/^0+(?=\d)/, '') || '0'
	return sign * BigInt(combined)
}

function formatScaledBigInt(value, scaleDigits) {
	const negative = value < 0n
	const absValue = negative ? -value : value
	const source = absValue.toString().padStart(scaleDigits + 1, '0')
	if (scaleDigits <= 0) return `${negative ? '-' : ''}${source}`
	const integerPart = source.slice(0, -scaleDigits) || '0'
	const decimalPart = source.slice(-scaleDigits).replace(/0+$/, '')
	return `${negative ? '-' : ''}${integerPart}${decimalPart ? `.${decimalPart}` : ''}`
}

function calcFlowMeterDiff(prevValue, currValue) {
	const prevText = normalizeString(prevValue)
	const currText = normalizeString(currValue)
	if (!prevText || !currText) return ''
	const scaleDigits = Math.max(countDecimalPlaces(prevText), countDecimalPlaces(currText))
	const prev = parseScaledBigInt(prevText, scaleDigits)
	const curr = parseScaledBigInt(currText, scaleDigits)
	if (prev == null || curr == null) return ''
	const diff = curr - prev
	return formatScaledBigInt(diff >= 0n ? diff : 0n, scaleDigits)
}

function normalizePaymentStatus(value) {
	const text = normalizeString(value)
	if (text === 'paid' || text === '已结清') return 'paid'
	if (text === 'partial' || text === '部分付') return 'partial'
	return 'unpaid'
}

function normalizeReceiptPaymentMethod(value) {
	const text = normalizeString(value).toLowerCase()
	if (text === 'unknown') return 'unknown'
	if (text === 'cash' || text === '现金') return 'cash'
	if (text === 'bank' || text === '银行' || text === '转账' || text === '银行转账') return 'bank'
	if (text === 'wechat' || text === '微信') return 'wechat'
	if (text === 'alipay' || text === '支付宝') return 'alipay'
	if (text === 'check' || text === 'cheque' || text === '支票') return 'check'
	return 'cash'
}

function normalizeReceiptAllocationMode(value) {
	const text = normalizeString(value).toLowerCase()
	if (text === 'checked') return 'checked'
	return 'period'
}

function normalizePrepayApplyStrategy(value) {
	const text = normalizeString(value).toLowerCase()
	if (text === 'allocate_period' || text === 'period' || text === '立即按区间冲欠') return 'allocate_period'
	return 'hold_only'
}

function paymentStatusText(value) {
	const status = normalizePaymentStatus(value)
	if (status === 'paid') return '已结清'
	if (status === 'partial') return '部分付'
	return '未付款'
}

function paymentStatusKind(value) {
	const status = normalizePaymentStatus(value)
	if (status === 'paid') return 'success'
	if (status === 'partial') return 'warning'
	return 'danger'
}

function paymentMethodText(value) {
	if (normalizeString(value).toLowerCase() === 'unknown') return '渠道待核'
	const method = normalizeReceiptPaymentMethod(value)
	if (method === 'bank') return '银行转账'
	if (method === 'wechat') return '微信'
	if (method === 'alipay') return '支付宝'
	if (method === 'check') return '支票'
	return '现金'
}

function receiptPurposeText(value) {
	const purpose = normalizeString(value)
	if (purpose === 'prepay') return '预付'
	if (purpose === 'settlement') return '结账'
	if (!purpose || purpose === 'unspecified') return '未注明'
	return purpose
}

function receiptSourceTypeText(value) {
	const sourceType = normalizeString(value)
	if (!sourceType) return ''
	if (sourceType === 'cashier_intake') return '出纳登记'
	if (sourceType === 'customer_statement' || sourceType === 'customer_statement_manual') return '客户对账登记'
	if (sourceType === 'customer_statement_quick_rounding') return '客户对账快捷抹零'
	if (sourceType === 'settlement_fee') return '收款手续费（非到账、非抹零）'
	if (sourceType === 'opening_prepay') return '期初预付款转入'
	if (sourceType === 'deposit_transfer') return '押金转气款（非新收款）'
	if (sourceType === 'accountant_reconciliation') return '会计依据重建'
	if (sourceType === 'customer_prepay_manual') return '预付录入'
	if (sourceType === 'customer_offset_credit_manual_compensation') return '冲抵池录入'
	if (sourceType === 'offset_manual_allocate') return '冲抵分配'
	if (sourceType === 'prepay_manual_allocate') return '预付款继续分配'
	if (sourceType === 'receipt_unallocated_allocate') return '待分配收款分配'
	if (sourceType === 'sale_auto_prepay' || sourceType === 'flow_auto_prepay') return '自动冲销'
	if (sourceType.startsWith('sale_offset_credit')) return '销售冲抵入池'
	return sourceType
}

function isCashierReceiptSourceType(value) {
	return normalizeString(value) === 'cashier_intake'
}

function isCashierReceiptRow(row) {
	return isCashierReceiptSourceType(row?.source_type || row?.meta?.source_type)
}

function isOffsetCreditReceiptRow(row) {
	const entryKind = normalizeString(row?.entry_kind || row?.meta?.entry_kind).toLowerCase()
	const sourceType = normalizeString(row?.source_type || row?.meta?.source_type).toLowerCase()
	return entryKind === 'offset_credit' || sourceType.includes('offset_credit')
}

function isOpeningPrepayReceipt(row) {
	return normalizeString(row?.source_type || row?.meta?.source_type) === 'opening_prepay'
}

function isDepositTransferReceipt(row) {
	return normalizeString(row?.source_type || row?.meta?.source_type) === 'deposit_transfer'
}

function receiptDocumentLabel(row) {
	if (isDepositTransferReceipt(row)) return '押金转气款单'
	return isOpeningPrepayReceipt(row) ? '期初预付款转入' : '收款单'
}

function receiptAmountLabel(row) {
	return isOpeningPrepayReceipt(row) || isDepositTransferReceipt(row) ? '转入' : '收款'
}

function isManualPrepayReceiptRow(row) {
	const sourceType = normalizeString(row?.source_type || row?.meta?.source_type)
	return sourceType === 'customer_prepay_manual' || isOpeningPrepayReceipt(row) || isDepositTransferReceipt(row)
}

function receiptAllocatedProgressAmount(row) {
	return fix2(toNumber(row?.allocated_amount, 0) + toNumber(row?.rounding_allocated_amount, 0))
}

function isReceiptUnallocated(row) {
	return receiptAllocatedProgressAmount(row) <= 0 && toNumber(row?.unallocated_amount, 0) > 0
}

function isReceiptPartiallyAllocated(row) {
	return receiptAllocatedProgressAmount(row) > 0 && toNumber(row?.unallocated_amount, 0) > 0
}

function isReceiptFullyAllocated(row) {
	return receiptAllocatedProgressAmount(row) > 0 && toNumber(row?.unallocated_amount, 0) <= 0
}

function receiptAllocationIconClass(row) {
	if (isReceiptUnallocated(row)) return 'bg-warning'
	if (isReceiptPartiallyAllocated(row)) return 'bg-info'
	if (isReceiptFullyAllocated(row)) return 'bg-success'
	return 'bg-success'
}

function canStartPrepayReceiptAllocation(row) {
	return isReceiptUnallocated(row) && !isOffsetCreditReceiptRow(row)
}

function canContinuePrepayReceipt(row) {
	return isReceiptPartiallyAllocated(row) && !isOffsetCreditReceiptRow(row)
}

function canEditReceiptAllocation(row) {
	return receiptAllocatedProgressAmount(row) > 0 && !isOffsetCreditReceiptRow(row) && !isOpeningPrepayReceipt(row) && !isDepositTransferReceipt(row)
}

function receiptRemainingBalanceLabel(row) {
	if (isOffsetCreditReceiptRow(row)) return '剩余冲抵'
	if (isManualPrepayReceiptRow(row)) return '剩余预付款'
	return '待分配收款'
}

function receiptAllocationText(row) {
	const roundingAllocated = toNumber(row?.rounding_allocated_amount, 0)
	const amount = toNumber(row?.amount, 0)
	const mode = normalizeReceiptAllocationMode(row?.allocation_mode)
	const sourceType = normalizeString(row?.source_type || row?.meta?.source_type)
	const sourceText = receiptSourceTypeText(sourceType)
	if (mode === 'checked') {
		const count = Array.isArray(row?.allocation_targets) ? row.allocation_targets.length : 0
		const modeText = `分配模式：勾选分配（${count} 笔目标）`
		if (roundingAllocated > 0) {
			return sourceText
				? `${receiptAmountLabel(row)} ¥${formatMoney(amount)}，抹零 ¥${formatMoney(roundingAllocated)} · 来源 ${sourceText} · ${modeText}`
				: `${receiptAmountLabel(row)} ¥${formatMoney(amount)}，抹零 ¥${formatMoney(roundingAllocated)} · ${modeText}`
		}
		return sourceText ? `${modeText} · 来源 ${sourceText}` : modeText
	}
	const start = normalizeDate(row?.allocation_start_date)
	const end = normalizeDate(row?.allocation_end_date)
	const modeText = start && end ? `分配模式：时间段 ${start} ~ ${end}` : '分配模式：时间段'
	if (roundingAllocated > 0) {
		return sourceText
			? `${receiptAmountLabel(row)} ¥${formatMoney(amount)}，抹零 ¥${formatMoney(roundingAllocated)} · 来源 ${sourceText} · ${modeText}`
			: `${receiptAmountLabel(row)} ¥${formatMoney(amount)}，抹零 ¥${formatMoney(roundingAllocated)} · ${modeText}`
	}
	return sourceText ? `${modeText} · 来源 ${sourceText}` : modeText
}

function offsetHistoryTargetText(row) {
	const targets = Array.isArray(row?.allocation_target_summary) ? row.allocation_target_summary : []
	if (!targets.length) return '尚未冲抵到目标'
	const preview = targets.slice(0, 3).map((item) => {
		const title = normalizeString(item?.target_title) || `${targetTypeText(item?.target_type)} ${normalizeDate(item?.target_date) || '-'}`
		return `${title} ¥${formatMoney(item?.amount)}`
	})
	const suffix = targets.length > 3 ? ` 等 ${targets.length} 笔` : ''
	return `已冲抵：${preview.join('；')}${suffix}`
}

function buildOffsetHistoryTargetKeys(row) {
	const explicitTargets = Array.isArray(row?.allocation_targets) ? row.allocation_targets : []
	const source = explicitTargets.length > 0
		? explicitTargets
		: (Array.isArray(row?.allocation_target_summary) ? row.allocation_target_summary : [])
	return Array.from(
		new Set(
			source
				.map((item) => {
					const targetType = normalizeReceivableTargetTypeForForm(item?.target_type || item?.targetType)
					const targetId = normalizeString(item?.target_id || item?.targetId)
					if (!targetId) return ''
					return `${targetType}:${targetId}`
				})
				.filter(Boolean)
		)
	)
}

function receiptAllocationDateScopeText(row) {
	const allocatedAmount = toNumber(row?.allocated_amount, 0) + toNumber(row?.rounding_allocated_amount, 0)
	if (!(allocatedAmount > 0)) return '分配日期：暂未分配'
	const targetStart = normalizeDate(row?.allocation_target_date_start)
	const targetEnd = normalizeDate(row?.allocation_target_date_end)
	const targetDateCount = Math.max(toNumber(row?.allocation_target_date_count, 0), 0)
	if (targetStart && targetEnd) {
		if (targetStart === targetEnd) return `分配到销售日期：${targetStart}`
		const suffix = targetDateCount > 0 ? `（共${targetDateCount}天）` : ''
		return `分配到销售日期：${targetStart} ~ ${targetEnd}${suffix}`
	}
	const mode = normalizeReceiptAllocationMode(row?.allocation_mode)
	if (mode === 'period') {
		const start = normalizeDate(row?.allocation_start_date)
		const end = normalizeDate(row?.allocation_end_date)
		if (start && end) return start === end ? `分配日期范围：${start}` : `分配日期范围：${start} ~ ${end}`
		if (start) return `分配日期范围：${start}`
	}
	const checkedCount = Array.isArray(row?.allocation_targets) ? row.allocation_targets.length : 0
	if (checkedCount > 0) return `分配到销售单：${checkedCount}笔`
	return '分配日期：已分配'
}

function showConfirmModal({ title, content, confirmText = '确认' }) {
	return new Promise((resolve) => {
		uni.showModal({
			title,
			content,
			confirmText,
			cancelText: '取消',
			success: (res) => resolve(Boolean(res?.confirm)),
			fail: () => resolve(false)
		})
	})
}

function priceUnitText(value) {
	const text = normalizeString(value)
	if (text === 'm3') return 'm3'
	if (text === 'bottle') return '瓶'
	return 'kg'
}

function bizModeText(value) {
	const text = normalizeString(value)
	if (text === 'flow_settlement') return '流量结算'
	if (text === 'truck') return '整车'
	if (text === 'agent_sale') return '代理销售'
	return '瓶装'
}

function normalizeReceivableTargetTypeForForm(value) {
	const text = normalizeString(value)
	if (text === 'flow_settlement' || text === 'opening_debt' || text === 'other_fee' || text === 'balance_adjustment') return text
	return 'sale'
}

function targetTypeText(value) {
	const text = normalizeReceivableTargetTypeForForm(value)
	if (text === 'flow_settlement') return '流量结算'
	if (text === 'opening_debt') return '历史欠款'
	if (text === 'balance_adjustment') return '非现金余额调整'
	if (text === 'other_fee') return '其他费用'
	return '销售单'
}

function isSaleRecordRow(row) {
	return normalizeString(row?.record_type || 'sale') === 'sale'
}

function buildSaleDetailSaleRows(rows = []) {
	return (Array.isArray(rows) ? rows : []).map((row) => ({
		...row,
		record_type: 'sale',
		record_key: `sale:${normalizeString(row?._id)}`
	}))
}

function buildSaleDetailFlowRows(rows = []) {
	return (Array.isArray(rows) ? rows : []).map((row) => ({
		...row,
		date: normalizeDate(row?.biz_date),
		biz_mode: 'flow_settlement',
		record_type: 'flow_settlement',
		record_key: `flow_settlement:${normalizeString(row?._id)}`
	}))
}

function sortSaleDetailRows(rows = []) {
	return [...rows].sort((a, b) => {
		const leftDate = normalizeDate(a?.date)
		const rightDate = normalizeDate(b?.date)
		if (leftDate !== rightDate) return leftDate < rightDate ? 1 : -1
		const leftId = normalizeString(a?._id)
		const rightId = normalizeString(b?._id)
		return leftId < rightId ? 1 : -1
	})
}

function buildNetDebtSalesDetailSourceRows() {
	const sourceSales = netDebtSourceSales.value.length ? netDebtSourceSales.value : recentSales.value
	const saleRows = buildSaleDetailSaleRows(sourceSales)
	const flowRows = buildSaleDetailFlowRows(
		netDebtSourceFlowSettlements.value.length
			? netDebtSourceFlowSettlements.value
			: recentFlowSettlements.value
	)
	return sortSaleDetailRows([...flowRows, ...saleRows])
}

function resolveSalesDetailScope() {
	return {
		dateFrom: normalizeDate(summaryScope.date_from || rowFilters.dateFrom),
		dateTo: normalizeDate(summaryScope.date_to || rowFilters.dateTo)
	}
}

function resolveSalesDetailScopeText() {
	const { dateFrom, dateTo } = resolveSalesDetailScope()
	if (dateFrom && dateTo) return `${dateFrom} ~ ${dateTo}`
	if (dateFrom) return `${dateFrom} 起`
	if (dateTo) return `截至 ${dateTo}`
	return '全量口径'
}

function isRowInSalesDetailScope(row) {
	const date = normalizeDate(row?.date || row?.biz_date)
	if (!date) return false
	const { dateFrom, dateTo } = resolveSalesDetailScope()
	if (dateFrom && date < dateFrom) return false
	if (dateTo && date > dateTo) return false
	return true
}

function resolveSalesDetailOutstanding(row) {
	const outstanding = fix2(toNumber(row?.outstanding, 0))
	return outstanding > 0 ? outstanding : 0
}

function resolveQuickRoundingTarget(row) {
	if (!isSaleRecordRow(row) && !isFlowCustomer.value) return null
	const targetId = normalizeString(row?._id)
	if (!targetId) return null
	const outstanding = resolveSalesDetailOutstanding(row)
	if (!(outstanding > 0)) return null
	const targetType = isSaleRecordRow(row) ? 'sale' : normalizeString(row?.record_type)
	if (targetType !== 'sale' && targetType !== 'flow_settlement') return null
	const date = normalizeDate(row?.date || row?.biz_date) || todayYmd()
	const title = targetType === 'flow_settlement'
		? `流量结算 ${date} / ${targetId.slice(-6)}`
		: `销售单 ${date} / ${targetId.slice(-6)}`
	return {
		key: `${targetType}:${targetId}`,
		targetType,
		targetId,
		date,
		title,
		outstanding
	}
}

function canQuickRoundSalesDetailRow(row) {
	return Boolean(resolveQuickRoundingTarget(row))
}

function dedupeQuickRoundingTargets(rows = []) {
	const map = new Map()
	;(Array.isArray(rows) ? rows : []).forEach((row) => {
		const target = resolveQuickRoundingTarget(row)
		if (!target || map.has(target.key)) return
		map.set(target.key, target)
	})
	return Array.from(map.values())
}

function groupQuickRoundingTargetsByDate(targets = []) {
	const map = new Map()
	;(Array.isArray(targets) ? targets : []).forEach((target) => {
		const date = normalizeDate(target?.date) || todayYmd()
		if (!map.has(date)) map.set(date, [])
		map.get(date).push(target)
	})
	return Array.from(map.entries()).map(([date, list]) => ({ date, list }))
}

async function createQuickRoundingReceipts(targets = []) {
	const groups = groupQuickRoundingTargetsByDate(targets)
	let total = 0
	let count = 0
	for (const group of groups) {
		const list = Array.isArray(group.list) ? group.list : []
		const roundingAmount = fix2(list.reduce((sum, row) => sum + toNumber(row?.outstanding, 0), 0))
		if (!(roundingAmount > 0)) continue
		const res = await createReceiptV1({
			customerId: recordId.value,
			amount: 0,
			roundingAmount,
			bizDate: group.date,
			allocationMode: 'checked',
			allocationTargets: list.map((row) => ({
				target_type: row.targetType,
				target_id: row.targetId
			})),
			paymentMethod: 'cash',
			note: `客户对账快捷抹零：${list.length}笔`,
			sourceType: 'customer_statement_quick_rounding'
		})
		if (res?.code !== 0) {
			throw new Error(res?.msg || `${group.date} 抹零失败`)
		}
		total = fix2(total + roundingAmount)
		count += list.length
	}
	return { count, total }
}

function isNetDebtSalesDetailRow(row) {
	if (!isRowInSalesDetailScope(row)) return false
	return toNumber(row?.outstanding, 0) > 0
}

function isLocatedSalesDetailRow(row) {
	return salesDetailMode.value === 'net_debt' && isNetDebtSalesDetailRow(row)
}

function resolveSaleEffectiveShouldReceive(row) {
	const effective = toNullableNumber(row?.should_receive_effective)
	if (effective != null) return fix2(effective)
	return fix2(toNumber(row?.should_receive, 0))
}

function resolveSalePostedReceived(row) {
	const posted = toNullableNumber(row?.posted_amount_received)
	if (posted != null) return fix2(posted)
	return fix2(toNumber(row?.amount_received, 0))
}

function resolveSaleOffsetApplied(row) {
	return fix2(toNumber(row?.offset_applied_amount, 0))
}

function resolveSaleReceiptAllocated(row) {
	return fix2(toNumber(row?.receipt_allocated_amount ?? row?.receipt_allocation_amount, 0))
}

function resolveSaleOffsetEnabled(row, fallback = false) {
	const raw = row?.offset_enabled
	if (raw == null || raw === '') return Boolean(fallback)
	if (typeof raw === 'boolean') return raw
	if (typeof raw === 'number') return raw !== 0
	const text = normalizeString(raw).toLowerCase()
	if (!text) return Boolean(fallback)
	if (['1', 'true', 'yes', 'y', 'on'].includes(text)) return true
	if (['0', 'false', 'no', 'n', 'off'].includes(text)) return false
	return Boolean(fallback)
}

function sortSaleOffsetSources(list = []) {
	return (list || []).slice().sort((a, b) => {
		const left = normalizeDate(a?.date)
		const right = normalizeDate(b?.date)
		if (left === right) return 0
		if (!left) return 1
		if (!right) return -1
		return left < right ? -1 : 1
	})
}

function resolveSaleOffsetSources(row) {
	const source = Array.isArray(row?.offset_sources) ? row.offset_sources : []
	const grouped = new Map()
	source.forEach((item) => {
		const date = normalizeDate(item?.date)
		const amount = fix2(toNumber(item?.amount, 0))
		if (!(amount > 0)) return
		grouped.set(date, fix2(toNumber(grouped.get(date), 0) + amount))
	})
	return sortSaleOffsetSources(
		Array.from(grouped.entries()).map(([date, amount]) => ({ date, amount }))
	)
}

function formatSaleOffsetSourcesText(row) {
	const list = resolveSaleOffsetSources(row)
	if (!list.length) return ''
	const datedRows = list.filter((item) => normalizeDate(item?.date))
	if (!datedRows.length) return ''
	return datedRows.map((item) => `${item.date}¥${formatMoney(item.amount)}`).join(' + ')
}

function resolveSaleOffsetTargetApplied(row) {
	return fix2(toNumber(row?.offset_target_amount, 0))
}

function resolveSaleOffsetTargets(row) {
	const source = Array.isArray(row?.offset_targets) ? row.offset_targets : []
	const grouped = new Map()
	source.forEach((item) => {
		const date = normalizeDate(item?.date)
		const amount = fix2(toNumber(item?.amount, 0))
		if (!(amount > 0)) return
		grouped.set(date, fix2(toNumber(grouped.get(date), 0) + amount))
	})
	return sortSaleOffsetSources(
		Array.from(grouped.entries()).map(([date, amount]) => ({ date, amount }))
	)
}

function formatSaleOffsetTargetsText(row) {
	const list = resolveSaleOffsetTargets(row)
	if (!list.length) return ''
	const datedRows = list.filter((item) => normalizeDate(item?.date))
	if (!datedRows.length) return ''
	return datedRows.map((item) => `${item.date}¥${formatMoney(item.amount)}`).join(' + ')
}

function resolveSaleManualReceived(row) {
	const manual = toNullableNumber(row?.manual_amount_received)
	if (manual != null) return fix2(manual)
	const posted = resolveSalePostedReceived(row)
	if (posted < 0) return posted
	return fix2(Math.max(posted - resolveSaleOffsetApplied(row) - resolveSaleReceiptAllocated(row), 0))
}

function formatSaleOffsetLine(row) {
	const offsetAmount = resolveSaleOffsetApplied(row)
	const sourceText = formatSaleOffsetSourcesText(row)
	if (sourceText) return `冲抵 ¥${formatMoney(offsetAmount)}（${sourceText}）`
	return `冲抵 ¥${formatMoney(offsetAmount)}`
}

function formatSaleOffsetTargetLine(row) {
	const offsetAmount = resolveSaleOffsetTargetApplied(row)
	const targetText = formatSaleOffsetTargetsText(row)
	if (targetText) return `已冲抵到 ¥${formatMoney(offsetAmount)}（${targetText}）`
	return `已冲抵到 ¥${formatMoney(offsetAmount)}`
}

function resolveSaleOverCollected(row) {
	const effectiveShouldReceive = resolveSaleEffectiveShouldReceive(row)
	if (effectiveShouldReceive <= 0) return 0
	const amountReceived = resolveSalePostedReceived(row)
	const overCollected = fix2(amountReceived - effectiveShouldReceive)
	return overCollected > 0 ? overCollected : 0
}

function resolveSaleRoundingAmount(row) {
	const direct = toNullableNumber(row?.rounding_amount)
	if (direct != null) {
		const rounded = fix2(direct)
		return rounded > 0 ? rounded : 0
	}
	const shouldReceive = fix2(toNumber(row?.should_receive, 0))
	const effectiveShouldReceive = resolveSaleEffectiveShouldReceive(row)
	const diff = fix2(Math.abs(shouldReceive - effectiveShouldReceive))
	return diff > 0 ? diff : 0
}

function resolveOpeningDebtRoundingAmount(row) {
	const direct = toNullableNumber(row?.rounding_amount ?? row?.meta?.rounding_amount)
	if (direct != null) return Math.max(toNumber(direct, 0), 0)
	const rawAmount = toNumber(row?.amount, 0)
	const effective = toNullableNumber(row?.should_receive_effective ?? row?.meta?.should_receive_effective)
	if (effective == null) return 0
	const diff = toNumber(rawAmount - toNumber(effective, 0), 0)
	return diff > 0 ? diff : 0
}

function resolveOpeningDebtEffectiveShouldReceive(row) {
	const direct = toNullableNumber(row?.should_receive_effective ?? row?.meta?.should_receive_effective)
	if (direct != null) return Math.max(toNumber(direct, 0), 0)
	const rawAmount = toNumber(row?.amount, 0)
	const rounding = resolveOpeningDebtRoundingAmount(row)
	const effective = toNumber(rawAmount - rounding, 0)
	return effective > 0 ? effective : 0
}

function resolveSaleOutBottleCount(row) {
	const count = Math.floor(toNumber(row?.out_bottle_count, 0))
	return count > 0 ? count : 0
}

function resolveSaleBackBottleCount(row) {
	const count = Math.floor(toNumber(row?.back_bottle_count, 0))
	return count > 0 ? count : 0
}

function resolveSaleDepositBalanceCount(row) {
	const count = Math.floor(toNumber(row?.deposit_balance_count, 0))
	return count > 0 ? count : 0
}

function resolveSaleDeliveryLocationText(row) {
	if (!isSaleRecordRow(row)) return ''
	const deliveryName = normalizeString(row?.delivery_customer_name || row?.meta?.delivery_customer_name)
	if (!deliveryName) return ''
	const settlementName = normalizeString(row?.customer_name || row?.meta?.customer_name || customer.value?.name)
	if (settlementName && deliveryName === settlementName) return ''
	return `送达地点：${deliveryName}`
}

function formatSaleBottlePreviewText(previewList, total, truncated) {
	const list = Array.isArray(previewList)
		? previewList.map((item) => normalizeString(item).toUpperCase()).filter(Boolean)
		: []
	if (!list.length) return '无'
	const text = list.join('、')
	if (truncated || total > list.length) return `${text} 等${total}只`
	return text
}

function resolveSaleOutDetailText(row) {
	const total = resolveSaleOutBottleCount(row)
	const previewList = Array.isArray(row?.out_bottles_preview) ? row.out_bottles_preview : []
	return formatSaleBottlePreviewText(previewList, total, Boolean(row?.out_bottles_truncated))
}

function resolveSaleBackDetailText(row) {
	const total = resolveSaleBackBottleCount(row)
	const previewList = Array.isArray(row?.back_bottles_preview) ? row.back_bottles_preview : []
	return formatSaleBottlePreviewText(previewList, total, Boolean(row?.back_bottles_truncated))
}

function resolveSaleDepositDetailText(row) {
	const previewList = Array.isArray(row?.deposit_balance_bottles_preview)
		? row.deposit_balance_bottles_preview
			.map((item) => normalizeString(item).toUpperCase())
			.filter(Boolean)
		: []
	if (!previewList.length) return ''
	const total = resolveSaleDepositBalanceCount(row)
	const truncated = Boolean(row?.deposit_balance_bottles_truncated) || total > previewList.length
	const text = previewList.join('、')
	if (truncated) return `${text} 等${total}只`
	return text
}

function todayYmd() {
	const d = new Date()
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function currentMonthRange() {
	const d = new Date()
	const start = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`
	return {
		dateFrom: start,
		dateTo: todayYmd()
	}
}

function currentYearRange() {
	const d = new Date()
	const start = `${d.getFullYear()}-01-01`
	return {
		dateFrom: start,
		dateTo: todayYmd()
	}
}

async function onOperationTabChange(value) {
	const next = normalizeString(value)
	if (next === activeOperationTab.value || !operationTabs.some((item) => item.value === next)) return
	if (isOffsetAdjustmentActive.value && next !== 'offset') {
		const confirmed = await showConfirmModal({
			title: '放弃冲抵调整',
			content: '切换操作前需要放弃本次冲抵调整，并保留原冲抵分配。确认继续吗？',
			confirmText: '放弃调整'
		})
		if (!confirmed) return
		const cancelled = await cancelOffsetAdjustment({ silent: true })
		if (!cancelled) return
	}
	if (isEditingReceipt.value) {
		const confirmed = await showConfirmModal({
			title: '放弃整单调整',
			content: '切换操作前需要放弃本次整单调整，并恢复进入调整前的原分配。确认继续吗？',
			confirmText: '放弃调整'
		})
		if (!confirmed) return
		const cancelled = await cancelReceiptEditing({ silent: true })
		if (!cancelled) return
	} else if (isContinuingPrepayReceipt.value) {
		resetReceiptForm()
	}
	if (next === 'receipt_list') receiptRecentPage.value = 1
	activeOperationTab.value = next
}

function onOpenDepositFromIntake() {
	void onOperationTabChange('deposit')
}

function toggleOpeningDebtRecent() {
	openingDebtRecentExpanded.value = !openingDebtRecentExpanded.value
}

function toggleOtherFeeRecent() {
	otherFeeRecentExpanded.value = !otherFeeRecentExpanded.value
}

function toggleOffsetHistory() {
	offsetHistoryExpanded.value = !offsetHistoryExpanded.value
	if (offsetHistoryExpanded.value) loadOffsetCreditHistory()
}

function resetReceiptForm() {
	receiptPreviewRequestSeq += 1
	receiptPreviewKey.value = ''
	previewPlan.value = null
	editingReceiptId.value = ''
	editingReceiptSourceType.value = ''
	editingReceiptOperationId.value = ''
	receiptAdjustmentReleasedTargets.value = []
	continuingPrepayReceiptId.value = ''
	continuingPrepayAvailableAmount.value = 0
	continuingPrepayReceiptMode.value = ''
	const today = todayYmd()
	receiptForm.amount = ''
	receiptForm.roundingAmount = ''
	receiptForm.note = ''
	receiptForm.bizDate = today
	receiptForm.allocationMode = 'period'
	receiptForm.allocationStartDate = today
	receiptForm.allocationEndDate = today
	receiptForm.paymentMethod = 'cash'
	checkedAllocationTargetKeys.value = []
	previewPlan.value = null
	editableAllocations.value = []
	receiptPreviewStale.value = false
	receiptTargetPage.value = 1
	allocationPreviewPage.value = 1
}

function isAllocationTargetChecked(key) {
	const text = normalizeString(key)
	if (!text) return false
	return checkedAllocationTargetKeys.value.includes(text)
}

function isOffsetAllocationTargetChecked(key) {
	const text = normalizeString(key)
	if (!text) return false
	return offsetCheckedTargetKeys.value.includes(text)
}

function onCheckedTargetsChange(e) {
	const values = Array.isArray(e?.detail?.value) ? e.detail.value : []
	const normalized = values.map((item) => normalizeString(item)).filter(Boolean)
	checkedAllocationTargetKeys.value = mergeVisibleSelection(checkedAllocationTargetKeys.value, receiptTargetPageRows.value.map(row => row.key), normalized)
	previewPlan.value = null
	editableAllocations.value = []
}

function onOffsetCheckedTargetsChange(e) {
	const values = Array.isArray(e?.detail?.value) ? e.detail.value : []
	const normalized = values.map((item) => normalizeString(item)).filter(Boolean)
	offsetCheckedTargetKeys.value = Array.from(new Set(normalized))
}

function onOffsetAllocationModeChange(e) {
	const idx = Number(e?.detail?.value)
	const item = offsetAllocationModeOptions[idx]
	const nextMode = normalizeReceiptAllocationMode(item?.value)
	offsetAllocateForm.allocationMode = nextMode
	if (nextMode === 'checked') {
		offsetAllocateForm.allocationStartDate = ''
		offsetAllocateForm.allocationEndDate = ''
		return
	}
	const selectedRows = Array.isArray(selectedOffsetReceipts.value) ? selectedOffsetReceipts.value : []
	const dates = selectedRows
		.map((row) => normalizeDate(row?.source_sale_date) || normalizeDate(row?.biz_date))
		.filter(Boolean)
		.sort()
	const fallbackStart = dates[0] || todayYmd()
	const fallbackEnd = dates[dates.length - 1] || fallbackStart
	if (!offsetAllocateForm.allocationStartDate) offsetAllocateForm.allocationStartDate = fallbackStart
	if (!offsetAllocateForm.allocationEndDate) offsetAllocateForm.allocationEndDate = fallbackEnd
}

function onReceiptAllocationModeChange(e) {
	const idx = Number(e?.detail?.value)
	const item = receiptAllocationModeOptions[idx]
	const nextMode = normalizeReceiptAllocationMode(item?.value)
	receiptForm.allocationMode = nextMode
	previewPlan.value = null
	editableAllocations.value = []
	if (nextMode === 'checked') {
		receiptForm.allocationStartDate = ''
		receiptForm.allocationEndDate = ''
		return
	}
	if (!receiptForm.allocationStartDate) receiptForm.allocationStartDate = receiptForm.bizDate || todayYmd()
	if (!receiptForm.allocationEndDate) receiptForm.allocationEndDate = receiptForm.bizDate || todayYmd()
	checkedAllocationTargetKeys.value = []
}

function parseAllocationTargetKeys(keys = []) {
	return keys
		.map((key) => normalizeString(key))
		.filter(Boolean)
		.map((key) => {
			const parts = key.split(':')
			if (parts.length < 2) return null
			const rawType = normalizeString(parts[0])
			const targetType = rawType === 'flow_settlement' || rawType === 'opening_debt' || rawType === 'other_fee' || rawType === 'balance_adjustment'
				? rawType
				: 'sale'
			const targetId = parts.slice(1).join(':')
			if (!targetId) return null
			return {
				target_type: targetType,
				target_id: targetId
			}
		})
		.filter(Boolean)
}

function buildCheckedAllocationTargets() {
	const keys = Array.isArray(checkedAllocationTargetKeys.value) ? checkedAllocationTargetKeys.value : []
	return parseAllocationTargetKeys(keys)
}

function buildOffsetAllocationTargets() {
	const keys = Array.isArray(offsetCheckedTargetKeys.value) ? offsetCheckedTargetKeys.value : []
	return parseAllocationTargetKeys(keys)
}

function validateOffsetAllocationRange() {
	const start = normalizeString(offsetAllocateForm.allocationStartDate)
	const end = normalizeString(offsetAllocateForm.allocationEndDate)
	if (!start || !end) {
		uni.showToast({ title: '请选择冲抵开始/结束日期', icon: 'none' })
		return null
	}
	if (start > end) {
		uni.showToast({ title: '冲抵开始日期不能晚于结束日期', icon: 'none' })
		return null
	}
	return { start, end }
}

function buildOffsetAllocationPayload() {
	const mode = normalizeReceiptAllocationMode(offsetAllocateForm.allocationMode)
	if (mode === 'period') {
		const range = validateOffsetAllocationRange()
		if (!range) return null
		return {
			allocationMode: 'period',
			allocationStartDate: range.start,
			allocationEndDate: range.end,
			allocationTargets: []
		}
	}
	const targets = buildOffsetAllocationTargets()
	if (!targets.length) {
		uni.showToast({ title: '请先勾选冲抵目标', icon: 'none' })
		return null
	}
	return {
		allocationMode: 'checked',
		allocationStartDate: '',
		allocationEndDate: '',
		allocationTargets: targets
	}
}

function buildReceiptAllocationPayload() {
	const mode = normalizeReceiptAllocationMode(receiptForm.allocationMode)
	if (mode === 'period') {
		const range = validateReceiptAllocationRange()
		if (!range) return null
		return {
			allocationMode: 'period',
			allocationStartDate: range.start,
			allocationEndDate: range.end,
			allocationTargets: []
		}
	}
	const targets = buildCheckedAllocationTargets()
	if (!targets.length) {
		uni.showToast({ title: '请先勾选待分配单据', icon: 'none' })
		return null
	}
	return {
		allocationMode: 'checked',
		allocationStartDate: '',
		allocationEndDate: '',
		allocationTargets: targets
	}
}

function applyQuickReceiveScene() {
	if (quickSceneApplied.value) return
	if (normalizeString(scene.value) !== 'quickReceive') return
	const targetSaleId = normalizeString(saleId.value)
	if (!targetSaleId) return
	activeOperationTab.value = 'receipt'
	receiptForm.allocationMode = 'checked'
	receiptForm.allocationStartDate = ''
	receiptForm.allocationEndDate = ''
	checkedAllocationTargetKeys.value = [`sale:${targetSaleId}`]
	if (!receiptForm.bizDate) receiptForm.bizDate = todayYmd()
	quickSceneApplied.value = true
}

function resetPrepayForm() {
	const today = todayYmd()
	prepayForm.amount = ''
	prepayForm.bizDate = today
	prepayForm.paymentMethod = 'cash'
	prepayForm.applyStrategy = 'hold_only'
	prepayForm.allocationStartDate = today
	prepayForm.allocationEndDate = today
	prepayForm.note = ''
}

function resetOffsetEntryForm() {
	const today = todayYmd()
	offsetEntryForm.amount = ''
	offsetEntryForm.bizDate = today
	offsetEntryForm.paymentMethod = 'cash'
	offsetEntryForm.note = ''
}

function validateReceiptAllocationRange() {
	const start = normalizeString(receiptForm.allocationStartDate)
	const end = normalizeString(receiptForm.allocationEndDate)
	if (!start || !end) {
		uni.showToast({ title: '请选择分配开始/结束日期', icon: 'none' })
		return null
	}
	if (start > end) {
		uni.showToast({ title: '分配开始日期不能晚于结束日期', icon: 'none' })
		return null
	}
	return { start, end }
}

function validatePrepayAllocationRange() {
	const start = normalizeString(prepayForm.allocationStartDate)
	const end = normalizeString(prepayForm.allocationEndDate)
	if (!start || !end) {
		uni.showToast({ title: '请选择预付分配开始/结束日期', icon: 'none' })
		return null
	}
	if (start > end) {
		uni.showToast({ title: '预付分配开始日期不能晚于结束日期', icon: 'none' })
		return null
	}
	return { start, end }
}

function syncFlowFormDefaults() {
	if (!flowForm.bizDate) flowForm.bizDate = todayYmd()
	if (!normalizeString(flowForm.flowIndexPrev) && latestFlowIndexCurr.value != null) {
		flowForm.flowIndexPrev = formatFlowInput(latestFlowIndexCurr.value)
	}
}

function resetFlowForm(options = {}) {
	editingFlowSettlementId.value = ''
	const preservePrev = options.preservePrev !== false
	flowForm.bizDate = todayYmd()
	flowForm.flowIndexPrev = preservePrev && latestFlowIndexCurr.value != null ? formatFlowInput(latestFlowIndexCurr.value) : ''
	flowForm.flowIndexCurr = ''
	flowForm.flowTheoryRatio = ''
	flowForm.note = ''
	flowPreview.value = null
}

function resetOpeningDebtForm() {
	editingOpeningDebtId.value = ''
	openingDebtForm.amount = ''
	openingDebtForm.bizDate = todayYmd()
	openingDebtForm.note = ''
}

function resetOtherFeeForm() {
	editingOtherFeeId.value = ''
	otherFeeForm.amount = ''
	otherFeeForm.bizDate = todayYmd()
	otherFeeForm.note = ''
}

function dedupeOffsetSourceRows(rows = []) {
	const map = new Map()
	for (const row of Array.isArray(rows) ? rows : []) {
		const id = normalizeString(row?._id)
		if (!id) continue
		map.set(id, { ...row, _id: id })
	}
	return Array.from(map.values())
}

function isOffsetSourceSelected(row) {
	const id = normalizeString(row?._id)
	if (!id) return false
	return selectedOffsetReceiptIds.value.includes(id)
}

function syncOffsetAmountWithAvailable({ force = false } = {}) {
	const total = selectedOffsetReceiptAvailableTotal.value
	if (!force) {
		const current = Number(offsetAllocateForm.amount)
		if (Number.isFinite(current) && current > total) {
			offsetAllocateForm.amount = total > 0 ? formatMoney(total) : ''
			return
		}
		if (normalizeString(offsetAllocateForm.amount)) return
	}
	offsetAllocateForm.amount = total > 0 ? formatMoney(total) : ''
}

function resetOffsetAllocateForm(options = {}) {
	const keepSelection = Boolean(options.keepSelection)
	if (!keepSelection) {
		selectedOffsetReceipts.value = []
	}
	const today = todayYmd()
	offsetAllocateForm.amount = ''
	offsetAllocateForm.allocationMode = 'checked'
	offsetAllocateForm.allocationStartDate = today
	offsetAllocateForm.allocationEndDate = today
	offsetCheckedTargetKeys.value = []
	syncOffsetAmountWithAvailable({ force: true })
}

function clearOffsetAdjustmentState() {
	offsetAdjustingReceiptId.value = ''
	offsetAdjustingReceiptRow.value = null
	receiptAdjustmentReleasedTargets.value = []
}

function applyOffsetAdjustmentRowToForm(row) {
	const current = row || {}
	selectedOffsetReceipts.value = []
	offsetAllocateForm.amount = formatMoney(current?.amount)
	const mode = normalizeReceiptAllocationMode(current?.allocation_mode)
	offsetAllocateForm.allocationMode = mode
	if (mode === 'checked') {
		offsetAllocateForm.allocationStartDate = ''
		offsetAllocateForm.allocationEndDate = ''
		offsetCheckedTargetKeys.value = buildOffsetHistoryTargetKeys(current)
		return
	}
	const sourceDate = normalizeDate(current?.source_sale_date) || normalizeDate(current?.biz_date) || todayYmd()
	offsetAllocateForm.allocationStartDate = normalizeDate(current?.allocation_start_date) || sourceDate
	offsetAllocateForm.allocationEndDate = normalizeDate(current?.allocation_end_date) || sourceDate
	offsetCheckedTargetKeys.value = []
}

function onResetOffsetAction() {
	if (isOffsetAdjustmentActive.value) {
		applyOffsetAdjustmentRowToForm(offsetAdjustingReceiptRow.value)
		return
	}
	resetOffsetAllocateForm()
}

function onToggleOffsetReceipt(row) {
	const receiptId = normalizeString(row?._id)
	if (!receiptId) return
	if (isOffsetSourceSelected(row)) {
		selectedOffsetReceipts.value = selectedOffsetReceipts.value.filter((item) => normalizeString(item?._id) !== receiptId)
		syncOffsetAmountWithAvailable({ force: true })
		return
	}
	selectedOffsetReceipts.value = dedupeOffsetSourceRows([...selectedOffsetReceipts.value, row])
	offsetCheckedTargetKeys.value = []
	if (normalizeReceiptAllocationMode(offsetAllocateForm.allocationMode) === 'period') {
		const sourceDate = normalizeDate(row?.source_sale_date) || normalizeDate(row?.biz_date)
		if (sourceDate) {
			if (!offsetAllocateForm.allocationStartDate || offsetAllocateForm.allocationStartDate > sourceDate) {
				offsetAllocateForm.allocationStartDate = sourceDate
			}
			if (!offsetAllocateForm.allocationEndDate || offsetAllocateForm.allocationEndDate < sourceDate) {
				offsetAllocateForm.allocationEndDate = sourceDate
			}
		}
	}
	syncOffsetAmountWithAvailable({ force: true })
}

function cancelOpeningDebtEditing() {
	resetOpeningDebtForm()
}

function onEditOpeningDebt(row) {
	const debtId = normalizeString(row?._id)
	if (!debtId) return
	activeOperationTab.value = 'opening_debt'
	editingOpeningDebtId.value = debtId
	openingDebtForm.amount = formatMoney(row?.amount)
	openingDebtForm.bizDate = normalizeDate(row?.biz_date) || todayYmd()
	openingDebtForm.note = normalizeString(row?.note)
	uni.showToast({ title: '已加载历史欠款，修改后点保存欠款', icon: 'none' })
}

async function onRemoveOpeningDebt(row) {
	const debtId = normalizeString(row?._id)
	if (!debtId || !recordId.value) return
	const confirmed = await showConfirmModal({
		title: '删除历史欠款',
		content: '删除后将回退该笔历史欠款，确认继续吗？',
		confirmText: '删除'
	})
	if (!confirmed) return
	const res = await removeOpeningDebtEntryV1({
		openingDebtId: debtId,
		customerId: recordId.value
	})
	if (res?.code !== 0) {
		uni.showToast({ title: res?.msg || '删除失败', icon: 'none' })
		return
	}
	if (normalizeString(editingOpeningDebtId.value) === debtId) resetOpeningDebtForm()
	uni.showToast({ title: res?.msg || '历史欠款已删除', icon: 'success' })
	await refreshAll()
}

async function onCreateOpeningDebtEntry() {
	if (!recordId.value || openingDebtSubmitting.value) return
	const amount = Number(openingDebtForm.amount)
	if (!Number.isFinite(amount) || amount <= 0) {
		uni.showToast({ title: '请输入大于0的欠款金额', icon: 'none' })
		return
	}
	openingDebtSubmitting.value = true
	try {
		const isEditing = isEditingOpeningDebt.value
		const res = isEditing
			? await updateOpeningDebtEntryV1({
				openingDebtId: editingOpeningDebtId.value,
				customerId: recordId.value,
				amount,
				bizDate: openingDebtForm.bizDate,
				note: openingDebtForm.note,
				sourceType: 'customer_opening_debt_manual'
			})
			: await createOpeningDebtEntryV1({
				customerId: recordId.value,
				amount,
				bizDate: openingDebtForm.bizDate,
				note: openingDebtForm.note,
				sourceType: 'customer_opening_debt_manual'
			})
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || (isEditing ? '保存失败' : '登记失败'), icon: 'none' })
			return
		}
		uni.showToast({ title: res?.msg || (isEditing ? '历史欠款已保存' : '历史欠款已登记'), icon: 'success' })
		resetOpeningDebtForm()
		await refreshAll()
	} finally {
		openingDebtSubmitting.value = false
	}
}

function cancelOtherFeeEditing() {
	resetOtherFeeForm()
}

function onEditOtherFee(row) {
	const otherFeeId = normalizeString(row?._id)
	if (!otherFeeId) return
	activeOperationTab.value = 'other_fee'
	editingOtherFeeId.value = otherFeeId
	otherFeeForm.amount = formatMoney(row?.amount)
	otherFeeForm.bizDate = normalizeDate(row?.biz_date) || todayYmd()
	otherFeeForm.note = normalizeString(row?.note)
	uni.showToast({ title: '已加载其他费用，修改后点保存费用', icon: 'none' })
}

async function onRemoveOtherFee(row) {
	const otherFeeId = normalizeString(row?._id)
	if (!otherFeeId || !recordId.value) return
	const confirmed = await showConfirmModal({
		title: '删除其他费用',
		content: '删除后将回退该笔其他费用，确认继续吗？',
		confirmText: '删除'
	})
	if (!confirmed) return
	const res = await removeOtherFeeEntryV1({
		otherFeeId,
		customerId: recordId.value
	})
	if (res?.code !== 0) {
		uni.showToast({ title: res?.msg || '删除失败', icon: 'none' })
		return
	}
	if (normalizeString(editingOtherFeeId.value) === otherFeeId) resetOtherFeeForm()
	uni.showToast({ title: res?.msg || '其他费用已删除', icon: 'success' })
	await refreshAll()
}

async function onCreateOtherFeeEntry() {
	if (!recordId.value || otherFeeSubmitting.value) return
	const amount = Number(otherFeeForm.amount)
	if (!Number.isFinite(amount) || amount <= 0) {
		uni.showToast({ title: '请输入大于0的费用金额', icon: 'none' })
		return
	}
	otherFeeSubmitting.value = true
	try {
		const isEditing = isEditingOtherFee.value
		const res = isEditing
			? await updateOtherFeeEntryV1({
				otherFeeId: editingOtherFeeId.value,
				customerId: recordId.value,
				amount,
				bizDate: otherFeeForm.bizDate,
				note: otherFeeForm.note,
				sourceType: 'customer_other_fee_manual'
			})
			: await createOtherFeeEntryV1({
				customerId: recordId.value,
				amount,
				bizDate: otherFeeForm.bizDate,
				note: otherFeeForm.note,
				sourceType: 'customer_other_fee_manual'
			})
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || (isEditing ? '保存失败' : '登记失败'), icon: 'none' })
			return
		}
		uni.showToast({ title: res?.msg || (isEditing ? '其他费用已保存' : '其他费用已登记'), icon: 'success' })
		resetOtherFeeForm()
		await refreshAll()
	} finally {
		otherFeeSubmitting.value = false
	}
}

function syncAnalysisFilterDefaults(force = false) {
	if (customerPriceUnit.value !== 'kg') return
	if (!force && analysisFilters.dateFrom && analysisFilters.dateTo) return
	const range = currentMonthRange()
	analysisFilters.dateFrom = range.dateFrom
	analysisFilters.dateTo = range.dateTo
	syncAnalysisDatePreset()
}

function syncRowsFilterDefaults(force = false) {
	if (!force && rowFilters.dateFrom && rowFilters.dateTo) return
	const range = currentYearRange()
	rowFilters.dateFrom = range.dateFrom
	rowFilters.dateTo = range.dateTo
	syncRowsDatePreset()
}

function buildStatementSummaryScopeParams() {
	const dateFrom = normalizeDate(rowFilters.dateFrom)
	const dateTo = normalizeDate(rowFilters.dateTo)
	if (!dateFrom || !dateTo || dateFrom > dateTo) return { summaryDateFrom: '', summaryDateTo: '' }
	return { summaryDateFrom: dateFrom, summaryDateTo: dateTo }
}

function applyStatementSummary(data = {}) {
	periodSummary.value = normalizeCustomerPeriodSummary(data.period_summary)
	const nextSummary = data.summary || {}
	summary.receivable_balance = toNumber(nextSummary.receivable_balance, 0)
	summary.prepay_balance = toNumber(nextSummary.prepay_balance, 0)
	summary.prepay_manual_balance = toNumber(nextSummary.prepay_manual_balance, 0)
	summary.receipt_unallocated_balance = toNumber(
		nextSummary.receipt_unallocated_balance,
		Math.max(
			toNumber(nextSummary.prepay_balance, 0)
				- toNumber(nextSummary.prepay_manual_balance, 0)
				- toNumber(nextSummary.offset_credit_balance, 0),
			0
		)
	)
	summary.offset_credit_balance = toNumber(
		nextSummary.offset_credit_balance,
		Math.max(
			toNumber(nextSummary.prepay_balance, 0)
				- toNumber(nextSummary.prepay_manual_balance, 0)
				- toNumber(nextSummary.receipt_unallocated_balance, 0),
			0
		)
	)
	summary.net_balance = toNumber(nextSummary.net_balance, 0)
	summary.should_receive_total = toNumber(nextSummary.should_receive_total, 0)
	summary.amount_received_total = toNumber(nextSummary.amount_received_total, 0)
	summary.last_receipt_at = nextSummary.last_receipt_at == null ? null : Number(nextSummary.last_receipt_at) || null

	const nextScope = data.summary_scope || {}
	const dateFrom = normalizeDate(nextScope.date_from)
	const dateTo = normalizeDate(nextScope.date_to)
	if (dateFrom && dateTo && dateFrom <= dateTo) {
		summaryScope.date_from = dateFrom
		summaryScope.date_to = dateTo
		summaryScope.receivable_balance = toNumber(nextScope.receivable_balance, toNumber(nextSummary.receivable_balance, 0))
		summaryScope.prepay_balance = toNumber(nextScope.prepay_balance, toNumber(nextSummary.prepay_balance, 0))
		summaryScope.prepay_manual_balance = toNumber(
			nextScope.prepay_manual_balance,
			toNumber(nextSummary.prepay_manual_balance, 0)
		)
		summaryScope.receipt_unallocated_balance = toNumber(
			nextScope.receipt_unallocated_balance,
			toNumber(nextSummary.receipt_unallocated_balance, 0)
		)
		summaryScope.offset_credit_balance = toNumber(
			nextScope.offset_credit_balance,
			Math.max(
				toNumber(nextScope.prepay_balance, toNumber(nextSummary.prepay_balance, 0))
					- toNumber(nextScope.prepay_manual_balance, toNumber(nextSummary.prepay_manual_balance, 0))
					- toNumber(nextScope.receipt_unallocated_balance, toNumber(nextSummary.receipt_unallocated_balance, 0)),
				0
			)
		)
		summaryScope.net_balance = toNumber(nextScope.net_balance, toNumber(nextSummary.net_balance, 0))
		summaryScope.should_receive_total = toNumber(nextScope.should_receive_total, 0)
		summaryScope.amount_received_total = toNumber(nextScope.amount_received_total, 0)
		summaryScope.last_receipt_at = nextScope.last_receipt_at == null
			? (nextSummary.last_receipt_at == null ? null : Number(nextSummary.last_receipt_at) || null)
			: Number(nextScope.last_receipt_at) || null
	} else {
		summaryScope.date_from = ''
		summaryScope.date_to = ''
		summaryScope.receivable_balance = 0
		summaryScope.prepay_balance = 0
		summaryScope.prepay_manual_balance = 0
		summaryScope.receipt_unallocated_balance = 0
		summaryScope.offset_credit_balance = 0
		summaryScope.net_balance = 0
		summaryScope.should_receive_total = 0
		summaryScope.amount_received_total = 0
		summaryScope.last_receipt_at = null
	}
}

function nextRowsSearchRequestSeq() {
	rowsSearchRequestSeq.value += 1
	return rowsSearchRequestSeq.value
}

function isLatestRowsSearchRequest(requestSeq) {
	return !requestSeq || requestSeq === rowsSearchRequestSeq.value
}

function isTimeoutRequestError(err) {
	const text = [
		err?.name,
		err?.message,
		err?.errMsg,
		err?.cause?.message
	].filter(Boolean).join(' ')
	return /timeout|timed out|HttpClientRequestTimeout/i.test(text)
}

function logCloudRequestError(scope, err) {
	console.warn(`[CustomerStatementModule] ${scope} failed`, {
		cloudFunction: err?.cloudFunction,
		action: err?.action,
		request_id: err?.request_id || err?.requestId,
		timeout: err?.timeout,
		message: err?.message || err?.errMsg || String(err || '')
	}, err)
}

function showCloudRequestError(scope, err) {
	logCloudRequestError(scope, err)
	uni.showToast({
		title: isTimeoutRequestError(err) ? `${scope}超时，请缩小日期范围或重试` : `${scope}失败，请重试`,
		icon: 'none'
	})
}

async function loadStatement({ summaryOnly = false, requestSeq = 0, includeRows = false } = {}) {
	if (!recordId.value) return
	if (!summaryOnly) invalidateReceiptPreview()
	const summaryRequestSeq = ++statementSummaryRequestSeq
	periodSummary.value = null
	if (!summaryOnly) loading.value = true
	else rowSummaryLoading.value = true
	try {
		const summaryScopeParams = buildStatementSummaryScopeParams()
		const res = await getCustomerStatementV1({
			customerId: recordId.value,
			summaryDateFrom: summaryScopeParams.summaryDateFrom,
			summaryDateTo: summaryScopeParams.summaryDateTo,
			summaryOnly, includeRows: includeRows && !rowFilters.rowType,
			...(includeRows ? { page: rowsPager.page, pageSize: rowsPager.pageSize } : {})
		})
		if (summaryRequestSeq !== statementSummaryRequestSeq || (summaryOnly && !isLatestRowsSearchRequest(requestSeq))) return
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || (summaryOnly ? '账务摘要刷新失败' : '加载失败'), icon: 'none' })
			return
		}
		const data = res?.data || {}
		customer.value = data.customer || customer.value || {}
		applyStatementSummary(data)
		if (includeRows) {
			if (!rowFilters.rowType && Array.isArray(data.statement_rows) && data.rows_paging) {
				statementRows.value = data.statement_rows
				Object.assign(rowsPager, data.rows_paging)
			} else {
				// A rolling cloud deployment may temporarily return a legacy instance.
				await loadRows({ requestSeq: requestSeq || nextRowsSearchRequestSeq() })
				if (summaryRequestSeq !== statementSummaryRequestSeq) return
			}
		}
		if (summaryOnly) return true
		recentSales.value = Array.isArray(data.recent_sales) ? data.recent_sales : []
		netDebtSourceSales.value = Array.isArray(data.net_debt_source_sales) ? data.net_debt_source_sales : []
		recentReceipts.value = Array.isArray(data.recent_receipts) ? data.recent_receipts : []
		receiptRecentPage.value = Math.min(receiptRecentPage.value, receiptRecentPageCount.value)
		recentFlowSettlements.value = Array.isArray(data.recent_flow_settlements) ? data.recent_flow_settlements : []
		netDebtSourceFlowSettlements.value = Array.isArray(data.net_debt_source_flow_settlements) ? data.net_debt_source_flow_settlements : []
		recentOpeningDebts.value = Array.isArray(data.recent_opening_debts) ? data.recent_opening_debts : []
		recentOtherFees.value = Array.isArray(data.recent_other_fees) ? data.recent_other_fees : []
		syncFlowFormDefaults()
		syncAnalysisFilterDefaults()
		console.info('[crm-ui]', JSON.stringify({ stage: 'statement_ready', at: Date.now(), request_id: res.query_performance?.request_id }))
		return true
	} catch (err) {
		if (summaryRequestSeq !== statementSummaryRequestSeq) return
		if (!summaryOnly || isLatestRowsSearchRequest(requestSeq)) {
			showCloudRequestError(summaryOnly ? '账务摘要刷新' : '客户账务加载', err)
		}
	} finally {
		if (summaryRequestSeq !== statementSummaryRequestSeq) return
		if (!summaryOnly) loading.value = false
		else if (isLatestRowsSearchRequest(requestSeq)) rowSummaryLoading.value = false
	}
}

async function loadAnalysis() {
	analysisStale.value = true
	if (!recordId.value) return
	const customerId = recordId.value
	const generation = ++analysisRequestSeq
	if (customerPriceUnit.value === 'kg' && (!analysisFilters.dateFrom || !analysisFilters.dateTo)) {
		analysis.customer_price_unit = 'kg'
		analysis.requires_date_range = true
		analysis.kg_loss_weight = null
		analysis.bottle_reference_weight = 0
		analysis.bottle_reference_amount = null
		analysis.bottle_reference_gap = null
		analysis.bottle_should_receive_total = 0
		return
	}
	analysisLoading.value = true
	try {
		const res = await getCustomerStatementAnalysisV1({
			customerId: recordId.value,
			dateFrom: analysisFilters.dateFrom,
			dateTo: analysisFilters.dateTo,
			bottleReferencePrice: bottleReferencePrice.value
		})
		if (generation !== analysisRequestSeq || customerId !== recordId.value) return
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || '经营分析加载失败', icon: 'none' })
			analysis.customer_price_unit = normalizeString(customer.value?.default_price_unit) || 'kg'
			analysis.requires_date_range = false
			analysis.kg_loss_weight = 0
			analysis.bottle_reference_weight = 0
			analysis.bottle_reference_amount = null
			analysis.bottle_reference_gap = null
			analysis.bottle_should_receive_total = 0
			return
		}
		analysisStale.value = false
		const data = res?.data || {}
		analysis.customer_price_unit = normalizeString(data.customer_price_unit) || 'kg'
		analysis.requires_date_range = Boolean(data.requires_date_range)
		analysis.kg_loss_weight = data.kg_loss_weight == null ? null : toNumber(data.kg_loss_weight, 0)
		analysis.bottle_reference_weight = toNumber(data.bottle_reference_weight, 0)
		analysis.bottle_reference_amount = data.bottle_reference_amount == null ? null : toNumber(data.bottle_reference_amount, 0)
		analysis.bottle_reference_gap = data.bottle_reference_gap == null ? null : toNumber(data.bottle_reference_gap, 0)
		analysis.bottle_should_receive_total = toNumber(data.bottle_should_receive_total, 0)
	} finally {
		if (generation === analysisRequestSeq) analysisLoading.value = false
	}
}

async function loadRows({ requestSeq = nextRowsSearchRequestSeq() } = {}) {
	if (!recordId.value) return
	const rowType = rowFilters.rowType
	rowsLoading.value = true
	try {
		const res = await listCustomerStatementRowsV1({
			customerId: recordId.value,
			dateFrom: rowFilters.dateFrom,
			dateTo: rowFilters.dateTo,
			rowType,
			page: rowsPager.page,
			pageSize: rowsPager.pageSize
		})
		if (!isLatestRowsSearchRequest(requestSeq)) return
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || '流水加载失败', icon: 'none' })
			return
		}
		const nextRows = Array.isArray(res.data) ? res.data : []
		if (rowType && (!hasAdjustmentSummary.value || nextRows.some(row => row.row_type !== rowType))) {
			statementRows.value = []
			Object.assign(rowsPager, { total: 0, hasMore: false })
			uni.showToast({ title: '类型筛选尚未完成，请刷新后重试', icon: 'none' })
			return
		}
		statementRows.value = nextRows
		const paging = res.paging || {}
		rowsPager.page = Number(paging.page || rowsPager.page || 1)
		rowsPager.pageSize = Number(paging.pageSize || rowsPager.pageSize || 10)
		rowsPager.total = Number(paging.total || res.total || 0)
		rowsPager.hasMore = Boolean(paging.hasMore)
	} catch (err) {
		if (isLatestRowsSearchRequest(requestSeq)) {
			showCloudRequestError('账务流水加载', err)
		}
	} finally {
		if (isLatestRowsSearchRequest(requestSeq)) rowsLoading.value = false
	}
}

async function loadOffsetCreditPool(reset = false) {
	if (!recordId.value) return
	const customerId = recordId.value
	const generation = ++poolRequestSeq
	if (reset) offsetPoolPager.page = 1
	offsetPoolLoading.value = true
	try {
		const res = await listOffsetCreditPoolV1({
			customerId: recordId.value,
			onlyUnallocated: true,
			page: offsetPoolPager.page,
			pageSize: offsetPoolPager.pageSize
		})
		if (generation !== poolRequestSeq || customerId !== recordId.value) return
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || '冲抵来源加载失败', icon: 'none' })
			offsetPoolRows.value = []
			offsetPoolPager.total = 0
			offsetPoolPager.hasMore = false
			return
		}
		offsetPoolRows.value = Array.isArray(res.data) ? res.data : []
		const paging = res.paging || {}
		offsetPoolPager.page = Number(paging.page || offsetPoolPager.page || 1)
		offsetPoolPager.pageSize = Number(paging.pageSize || offsetPoolPager.pageSize || 10)
		offsetPoolPager.total = Number(paging.total || res.total || 0)
		offsetPoolPager.hasMore = Boolean(paging.hasMore)
		const selectedMap = new Map(
			(Array.isArray(selectedOffsetReceipts.value) ? selectedOffsetReceipts.value : [])
				.map((row) => [normalizeString(row?._id), row])
				.filter((entry) => Boolean(entry[0]))
		)
		for (const row of offsetPoolRows.value) {
			const id = normalizeString(row?._id)
			if (id && selectedMap.has(id)) selectedMap.set(id, { ...row })
		}
		selectedOffsetReceipts.value = dedupeOffsetSourceRows(Array.from(selectedMap.values()))
			.filter((row) => toNumber(row?.unallocated_amount, 0) > 0)
		if (offsetPoolPager.total <= 0) selectedOffsetReceipts.value = []
		syncOffsetAmountWithAvailable()
	} finally {
		if (generation === poolRequestSeq) offsetPoolLoading.value = false
	}
}

async function loadOffsetCreditHistory(reset = false) {
	if (!recordId.value) return
	const customerId = recordId.value
	const generation = ++historyRequestSeq
	if (reset) offsetHistoryPager.page = 1
	offsetHistoryLoading.value = true
	try {
		const res = await listOffsetCreditPoolV1({
			customerId: recordId.value,
			onlyUnallocated: false,
			page: offsetHistoryPager.page,
			pageSize: offsetHistoryPager.pageSize
		})
		if (generation !== historyRequestSeq || customerId !== recordId.value) return
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || '冲抵历史加载失败', icon: 'none' })
			offsetHistoryRows.value = []
			offsetHistoryPager.total = 0
			offsetHistoryPager.hasMore = false
			return
		}
		offsetHistoryRows.value = Array.isArray(res.data) ? res.data : []
		const paging = res.paging || {}
		offsetHistoryPager.page = Number(paging.page || offsetHistoryPager.page || 1)
		offsetHistoryPager.pageSize = Number(paging.pageSize || offsetHistoryPager.pageSize || 10)
		offsetHistoryPager.total = Number(paging.total || res.total || 0)
		offsetHistoryPager.hasMore = Boolean(paging.hasMore)
		const adjustingId = normalizeString(offsetAdjustingReceiptId.value)
		if (adjustingId) {
			const latestRow = offsetHistoryRows.value.find((row) => normalizeString(row?._id) === adjustingId)
			if (latestRow) offsetAdjustingReceiptRow.value = latestRow
		}
	} finally {
		if (generation === historyRequestSeq) offsetHistoryLoading.value = false
	}
}

async function refreshOffsetSection(reset = false) {
	await Promise.all([
		loadOffsetCreditPool(reset),
		offsetHistoryExpanded.value ? loadOffsetCreditHistory(reset) : Promise.resolve()
	])
}

async function refreshAll() {
	syncRowsFilterDefaults()
	const loaded = await loadStatement({ includeRows: true })
	if (activeOperationTab.value === 'offset') await refreshOffsetSection()
	return loaded
}

async function refreshAfterSave() {
	const started = Date.now()
	analysisStale.value = true
	refreshingAfterSave.value = true
	try {
		const loaded = await refreshAll()
		if (!loaded) uni.showToast({ title: '已保存，数据刷新失败，请点刷新重试', icon: 'none' })
	} catch (err) {
		uni.showToast({ title: '已保存，数据刷新失败，请点刷新重试', icon: 'none' })
	} finally { refreshingAfterSave.value = false; console.info('[crm-ui]', JSON.stringify({ stage: 'saved_refresh_finished', at: Date.now(), elapsed_ms: Date.now() - started })) }
}

async function refreshReceiptAdjustmentEntry() {
	syncRowsFilterDefaults()
	await loadStatement({ includeRows: true })
}

function onOffsetPoolPrev() {
	if (offsetPoolPager.page <= 1) return
	offsetPoolPager.page -= 1
	loadOffsetCreditPool()
}

function onOffsetPoolNext() {
	if (!offsetPoolPager.hasMore) return
	offsetPoolPager.page += 1
	loadOffsetCreditPool()
}

function onOffsetHistoryPrev() {
	if (offsetHistoryPager.page <= 1) return
	offsetHistoryPager.page -= 1
	loadOffsetCreditHistory()
}

function onOffsetHistoryNext() {
	if (!offsetHistoryPager.hasMore) return
	offsetHistoryPager.page += 1
	loadOffsetCreditHistory()
}

async function searchAnalysis() {
	await loadAnalysis()
}

async function onPreviewFlowSettlement() {
	if (!recordId.value || flowPreviewLoading.value) return
	flowPreviewLoading.value = true
	try {
		const res = await previewFlowSettlementV1({
			customerId: recordId.value,
			bizDate: flowForm.bizDate,
			flowIndexPrev: flowForm.flowIndexPrev,
			flowIndexCurr: flowForm.flowIndexCurr,
			flowTheoryRatio: flowForm.flowTheoryRatio,
			note: flowForm.note
		})
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || '预览失败', icon: 'none' })
			return
		}
		flowPreview.value = res?.data || null
	} finally {
		flowPreviewLoading.value = false
	}
}

async function onCreateFlowSettlement() {
	if (!recordId.value || flowSubmitting.value) return
	flowSubmitting.value = true
	try {
		const isEditing = isEditingFlowSettlement.value
		const res = isEditing
			? await updateFlowSettlementV1({
				flowSettlementId: editingFlowSettlementId.value,
				customerId: recordId.value,
				bizDate: flowForm.bizDate,
				flowIndexPrev: flowForm.flowIndexPrev,
				flowIndexCurr: flowForm.flowIndexCurr,
				flowTheoryRatio: flowForm.flowTheoryRatio,
				note: flowForm.note
			})
			: await createFlowSettlementV1({
				customerId: recordId.value,
				bizDate: flowForm.bizDate,
				flowIndexPrev: flowForm.flowIndexPrev,
				flowIndexCurr: flowForm.flowIndexCurr,
				flowTheoryRatio: flowForm.flowTheoryRatio,
				note: flowForm.note
			})
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || (isEditing ? '保存结算单失败' : '生成结算单失败'), icon: 'none' })
			return
		}
		uni.showToast({ title: res?.msg || (isEditing ? '流量结算单已保存' : '流量结算单已创建'), icon: 'success' })
		const nextPrev = toNullableNumber(res?.data?.flow_index_curr)
		resetFlowForm({ preservePrev: false })
		if (nextPrev != null) flowForm.flowIndexPrev = formatFlowInput(nextPrev)
		await refreshAll()
	} finally {
		flowSubmitting.value = false
	}
}

function cancelFlowEditing() {
	resetFlowForm()
}

function onEditFlowSettlement(row) {
	if (!isFlowCustomer.value) return
	activeWorkspace.value = 'flow'
	const flowId = normalizeString(row?._id)
	if (!flowId) return
	editingFlowSettlementId.value = flowId
	flowForm.bizDate = normalizeDate(row?.biz_date) || todayYmd()
	flowForm.flowIndexPrev = formatFlowInput(row?.flow_index_prev)
	flowForm.flowIndexCurr = formatFlowInput(row?.flow_index_curr)
	flowForm.flowTheoryRatio = row?.flow_theory_ratio == null ? '' : String(row.flow_theory_ratio)
	flowForm.note = normalizeString(row?.note)
	flowPreview.value = null
	uni.showToast({ title: '已加载结算单，修改后点保存结算单', icon: 'none' })
}

async function onRemoveFlowSettlement(row) {
	if (!isFlowCustomer.value) return
	const flowId = normalizeString(row?._id)
	if (!flowId || !recordId.value) return
	const confirmed = await showConfirmModal({
		title: '删除流量结算单',
		content: '删除后会从对账中移除该结算单，确认继续吗？',
		confirmText: '删除'
	})
	if (!confirmed) return
	const res = await removeFlowSettlementV1({
		flowSettlementId: flowId,
		customerId: recordId.value
	})
	if (res?.code !== 0) {
		uni.showToast({ title: res?.msg || '删除失败', icon: 'none' })
		return
	}
	if (normalizeString(editingFlowSettlementId.value) === flowId) resetFlowForm()
	uni.showToast({ title: res?.msg || '流量结算单已删除', icon: 'success' })
	await refreshAll()
}

async function onPreview() {
	if (!recordId.value || previewing.value) return
	const amount = receiptForm.amount === '' ? 0 : Number(receiptForm.amount)
	const roundingAmount = receiptForm.roundingAmount === '' ? 0 : Number(receiptForm.roundingAmount)
	if (!Number.isFinite(amount) || amount < 0) {
		uni.showToast({ title: '收款金额不能小于0', icon: 'none' })
		return
	}
	if (!Number.isFinite(roundingAmount) || roundingAmount < 0) {
		uni.showToast({ title: '抹零金额不能小于0', icon: 'none' })
		return
	}
	if (!(amount > 0 || roundingAmount > 0)) {
		uni.showToast({ title: '收款金额和抹零金额不能同时为0', icon: 'none' })
		return
	}
	const allocationPayload = buildReceiptAllocationPayload()
	if (!allocationPayload) return
	const requestKey = receiptInputKey.value
	const requestSeq = ++receiptPreviewRequestSeq
	previewing.value = true
	try {
		const res = await previewAllocationV1({
			customerId: recordId.value,
			amount,
			roundingAmount,
			allocationMode: allocationPayload.allocationMode,
			allocationStartDate: allocationPayload.allocationStartDate,
			allocationEndDate: allocationPayload.allocationEndDate,
			allocationTargets: allocationPayload.allocationTargets
		})
		if (requestSeq !== receiptPreviewRequestSeq || requestKey !== receiptInputKey.value) return
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || '预览失败', icon: 'none' })
			return
		}
		receiptPreviewKey.value = requestKey
		receiptPreviewStale.value = false
		allocationPreviewPage.value = 1
		previewPlan.value = res.data || null
		if (allocationPayload.allocationMode === 'period') syncReceiptPeriodSummaryFromPlan(res.data || {})
		const alloc = Array.isArray(res?.data?.allocations) ? res.data.allocations : []
		editableAllocations.value = alloc.map((item) => {
			const targetType = normalizeString(item.target_type) || 'sale'
			const targetId = normalizeString(item.target_id || item.sale_id)
			const targetDate = normalizeDate(item.target_date || item.sale_date)
			return {
				key: `${targetType}:${targetId}`,
				targetType,
				targetId,
				targetTitle: normalizeString(item.target_title) || `${normalizeString(item.sale_date)} / ${String(targetId).slice(-6)}`,
				targetDate,
				targetMeta: `日期 ${targetDate || '-'}`,
				outstandingBefore: toNumber(item.outstanding_before, 0),
				allocateAmount: formatMoney(item.allocate_amount)
			}
		})
	} finally {
		previewing.value = false
	}
}

function buildManualAllocations() {
	return editableAllocations.value
		.map((item) => ({
			target_type: item.targetType,
			target_id: item.targetId,
			allocate_amount: Number(item.allocateAmount)
		}))
		.filter((item) => Number.isFinite(item.allocate_amount) && item.allocate_amount > 0)
}

async function onCreateAutoReceipt() {
	if (isContinuingPrepayReceipt.value) {
		await onAllocatePrepayReceipt()
		return
	}
	if (!recordId.value || submitting.value || loading.value || refreshingAfterSave.value) return
	if (isEditingReceipt.value && ['opening_prepay', 'deposit_transfer', 'settlement_fee'].includes(normalizeString(editingReceiptSourceType.value))) return
	const amount = receiptForm.amount === '' ? 0 : Number(receiptForm.amount)
	const roundingAmount = receiptForm.roundingAmount === '' ? 0 : Number(receiptForm.roundingAmount)
	if (!Number.isFinite(amount) || amount < 0) {
		uni.showToast({ title: '收款金额不能小于0', icon: 'none' })
		return
	}
	if (!Number.isFinite(roundingAmount) || roundingAmount < 0) {
		uni.showToast({ title: '抹零金额不能小于0', icon: 'none' })
		return
	}
	if (!(amount > 0 || roundingAmount > 0)) {
		uni.showToast({ title: '收款金额和抹零金额不能同时为0', icon: 'none' })
		return
	}
	const allocationPayload = buildReceiptAllocationPayload()
	if (!allocationPayload) return
	const savingCustomerId = recordId.value
	submitting.value = true
	try {
		if (isEditingReceipt.value) {
			const confirmed = await showConfirmModal({
				title: '保存整单调整',
				content: '当前原目标已在本次编辑中释放。保存后会按当前金额和目标重新分配整张收款单；当前范围冲不完的现金仍会保留为待分配收款。取消会保留进入调整前的原分配。',
				confirmText: '保存'
			})
			if (!confirmed) return
		} else {
			const confirmed = await confirmReceiptPrepayIfNeeded(amount, roundingAmount, allocationPayload)
			if (!confirmed) return
		}
		if (recordId.value !== savingCustomerId) return
		const isEditing = isEditingReceipt.value
		const res = isEditing
			? await updateReceiptV1({
				receiptId: editingReceiptId.value,
				customerId: recordId.value,
				operationId: editingReceiptOperationId.value,
				amount,
				roundingAmount,
				bizDate: receiptForm.bizDate,
				allocationMode: allocationPayload.allocationMode,
				allocationStartDate: allocationPayload.allocationStartDate,
				allocationEndDate: allocationPayload.allocationEndDate,
				allocationTargets: allocationPayload.allocationTargets,
				paymentMethod: receiptForm.paymentMethod,
				note: receiptForm.note
			})
			: await createReceiptV1({
				customerId: recordId.value,
				amount,
				roundingAmount,
				bizDate: receiptForm.bizDate,
				allocationMode: allocationPayload.allocationMode,
				allocationStartDate: allocationPayload.allocationStartDate,
				allocationEndDate: allocationPayload.allocationEndDate,
				allocationTargets: allocationPayload.allocationTargets,
				paymentMethod: receiptForm.paymentMethod,
				note: receiptForm.note,
				sourceType: 'customer_statement'
			})
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || (isEditing ? '保存失败' : '登记失败'), icon: 'none' })
			return
		}
		uni.showToast({ title: res?.msg || (isEditing ? '整单调整已保存' : '登记成功'), icon: 'success' })
		resetReceiptForm()
		void refreshAfterSave()
	} finally {
		submitting.value = false
	}
}

async function confirmReceiptPrepayIfNeeded(amount, roundingAmount, allocationPayload) {
	const res = await previewAllocationV1({
		customerId: recordId.value,
		amount,
		roundingAmount,
		allocationMode: allocationPayload.allocationMode,
		allocationStartDate: allocationPayload.allocationStartDate,
		allocationEndDate: allocationPayload.allocationEndDate,
		allocationTargets: allocationPayload.allocationTargets
	})
	if (res?.code !== 0) {
		uni.showToast({ title: res?.msg || '待分配校验失败', icon: 'none' })
		return false
	}
	const plan = res.data || null
	if (allocationPayload.allocationMode === 'period') syncReceiptPeriodSummaryFromPlan(plan || {})
	const prepayAmount = toNumber(plan?.prepay_amount, 0)
	if (!(prepayAmount > 0)) return true
	previewPlan.value = plan
	const confirmed = await showConfirmModal({
		title: '确认保留待分配收款',
		content: `本次登记后将剩余 ¥${formatMoney(prepayAmount)} 保留为待分配收款，后续可在收款单上点“分配/继续分配”冲欠款。`,
		confirmText: '继续'
	})
	return Boolean(confirmed)
}

async function onAllocatePrepayReceipt() {
	if (!recordId.value || prepayReceiptAllocating.value) return
	const receiptId = normalizeString(continuingPrepayReceiptId.value)
	const available = fixCurrentMoney(toNumber(continuingPrepayAvailableAmount.value, 0))
	if (!receiptId || !(available > 0)) {
		uni.showToast({ title: '当前收款单无待分配余额', icon: 'none' })
		return
	}
	const amount = receiptForm.amount === '' ? available : fixCurrentMoney(Number(receiptForm.amount))
	if (!Number.isFinite(amount) || amount <= 0) {
		uni.showToast({ title: '本次分配金额必须大于0', icon: 'none' })
		return
	}
	if (amount > available) {
		uni.showToast({ title: '本次分配金额不能超过待分配余额', icon: 'none' })
		return
	}
	const roundingAmount = receiptForm.roundingAmount === '' ? 0 : Number(receiptForm.roundingAmount)
	if (!Number.isFinite(roundingAmount) || roundingAmount < 0) {
		uni.showToast({ title: '抹零金额不能小于0', icon: 'none' })
		return
	}
	const allocationPayload = buildReceiptAllocationPayload()
	if (!allocationPayload) return
	prepayReceiptAllocating.value = true
	try {
		const res = await allocatePrepayReceiptV1({
			receiptId,
			customerId: recordId.value,
			amount,
			roundingAmount,
			allocationMode: allocationPayload.allocationMode,
			allocationStartDate: allocationPayload.allocationStartDate,
			allocationEndDate: allocationPayload.allocationEndDate,
			allocationTargets: allocationPayload.allocationTargets
		})
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || '分配失败', icon: 'none' })
			return
		}
		uni.showToast({ title: res?.msg || '分配成功', icon: 'success' })
		resetReceiptForm()
		void refreshAfterSave()
	} finally {
		prepayReceiptAllocating.value = false
	}
}

async function cancelReceiptEditing(options = {}) {
	if (isEditingReceipt.value) {
		const receiptId = normalizeString(editingReceiptId.value)
		if (!receiptId || !recordId.value) return false
		const res = await cancelReceiptAdjustmentV1({
			receiptId,
			customerId: recordId.value
		})
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || '恢复原分配失败', icon: 'none' })
			return false
		}
		resetReceiptForm()
		void refreshAfterSave()
		if (!options.silent) uni.showToast({ title: res?.msg || '已恢复原分配', icon: 'success' })
		return true
	}
	resetReceiptForm()
	return true
}

async function onResetReceiptAction() {
	if (isEditingReceipt.value) {
		const confirmed = await showConfirmModal({
			title: '放弃整单调整',
			content: '重置会放弃本次整单调整，并恢复进入调整前的原分配。确认继续吗？',
			confirmText: '放弃调整'
		})
		if (!confirmed) return
		await cancelReceiptEditing()
		return
	}
	resetReceiptForm()
}

function onContinuePrepayReceipt(row) {
	const receiptId = normalizeString(row?._id)
	const available = fixCurrentMoney(toNumber(row?.unallocated_amount, 0))
	if (!receiptId || !(available > 0) || isOffsetCreditReceiptRow(row)) return
	activeOperationTab.value = 'receipt'
	editingReceiptId.value = ''
	editingReceiptSourceType.value = ''
	editingReceiptOperationId.value = ''
	receiptAdjustmentReleasedTargets.value = []
	continuingPrepayReceiptId.value = receiptId
	continuingPrepayAvailableAmount.value = available
	continuingPrepayReceiptMode.value = isReceiptUnallocated(row) ? 'start' : 'continue'
	receiptForm.amount = formatMoney(available)
	receiptForm.roundingAmount = ''
	receiptForm.bizDate = normalizeDate(row?.biz_date) || todayYmd()
	receiptForm.paymentMethod = normalizeReceiptPaymentMethod(row?.payment_method)
	receiptForm.note = normalizeString(row?.note)
	receiptForm.allocationMode = 'checked'
	receiptForm.allocationStartDate = ''
	receiptForm.allocationEndDate = ''
	checkedAllocationTargetKeys.value = []
	previewPlan.value = null
	editableAllocations.value = []
	uni.showToast({ title: `已加载${receiptRemainingBalanceLabel(row)} ¥${formatMoney(available)}`, icon: 'none' })
}

async function onEditReceipt(row) {
	const receiptId = normalizeString(row?._id)
	if (!receiptId) return
	if (isOpeningPrepayReceipt(row) || isDepositTransferReceipt(row)) {
		uni.showToast({ title: isDepositTransferReceipt(row) ? '押金转气款请在押金流水核对，只可继续分配可用余额' : '期初转入单只可继续分配可用余额', icon: 'none' })
		return
	}
	const confirmed = await showConfirmModal({
		title: '调整整单',
		content: '进入调整后，原目标会在本次编辑中重新出现在待分配欠款里；取消会保留原分配，保存会按当前选择重新入账。如果只是分配未分配余额，请点“继续分配”。',
		confirmText: '进入调整'
	})
	if (!confirmed) return
	uni.showLoading({ title: '进入调整...', mask: true })
	const beginRes = await beginReceiptAdjustmentV1({
		receiptId,
		customerId: recordId.value
	})
	uni.hideLoading()
	if (beginRes?.code !== 0) {
		uni.showToast({ title: beginRes?.msg || '进入调整失败', icon: 'none' })
		return
	}
	activeOperationTab.value = 'receipt'
	editingReceiptId.value = receiptId
	editingReceiptSourceType.value = normalizeString(row?.source_type || row?.meta?.source_type)
	editingReceiptOperationId.value = normalizeString(beginRes?.data?.adjustment_id)
	receiptAdjustmentReleasedTargets.value = Array.isArray(beginRes?.data?.released_targets)
		? beginRes.data.released_targets
		: []
	continuingPrepayReceiptId.value = ''
	continuingPrepayAvailableAmount.value = 0
	receiptForm.amount = formatMoney(row?.amount)
	const roundingAmount = toNumber(row?.rounding_amount, 0)
	receiptForm.roundingAmount = roundingAmount > 0 ? formatMoney(roundingAmount) : ''
	receiptForm.bizDate = normalizeDate(row?.biz_date) || todayYmd()
	receiptForm.paymentMethod = normalizeReceiptPaymentMethod(row?.payment_method)
	receiptForm.note = normalizeString(row?.note)
	const mode = normalizeReceiptAllocationMode(row?.allocation_mode)
	receiptForm.allocationMode = mode
	if (mode === 'checked') {
		receiptForm.allocationStartDate = ''
		receiptForm.allocationEndDate = ''
		const targets = Array.isArray(row?.allocation_targets) ? row.allocation_targets : []
		checkedAllocationTargetKeys.value = targets
			.map((item) => {
				const rawType = normalizeString(item?.target_type)
				const targetType = rawType === 'flow_settlement' || rawType === 'opening_debt' || rawType === 'other_fee' || rawType === 'balance_adjustment'
					? rawType
					: 'sale'
				const targetId = normalizeString(item?.target_id)
				if (!targetId) return ''
				return `${targetType}:${targetId}`
			})
			.filter(Boolean)
	} else {
		receiptForm.allocationStartDate = normalizeDate(row?.allocation_start_date) || receiptForm.bizDate
		receiptForm.allocationEndDate = normalizeDate(row?.allocation_end_date) || receiptForm.bizDate
		checkedAllocationTargetKeys.value = []
	}
	previewPlan.value = null
	editableAllocations.value = []
	await refreshReceiptAdjustmentEntry()
	uni.showToast({
		title: beginRes?.msg || '原目标已可重新选择',
		icon: 'none'
	})
}

async function onRemoveReceipt(row) {
	const receiptId = normalizeString(row?._id)
	if (!receiptId || !recordId.value) return
	if (isOpeningPrepayReceipt(row) || isDepositTransferReceipt(row)) {
		uni.showToast({ title: isDepositTransferReceipt(row) ? '押金转气款请在押金流水办理作废' : '期初转入单不可通过普通收款入口删除', icon: 'none' })
		return
	}
	if (isCashierReceiptRow(row)) {
		uni.showToast({ title: '出纳登记来源收款单请在出纳登记中作废处理', icon: 'none' })
		return
	}
	const confirmed = await showConfirmModal({
		title: '删除收款单',
		content: '删除后会回滚该收款单分配，确认继续吗？',
		confirmText: '删除'
	})
	if (!confirmed) return
	const res = await removeReceiptV1({
		receiptId,
		customerId: recordId.value
	})
	if (res?.code !== 0) {
		uni.showToast({ title: res?.msg || '删除失败', icon: 'none' })
		return
	}
	if (normalizeString(editingReceiptId.value) === receiptId) resetReceiptForm()
	uni.showToast({ title: res?.msg || '收款单已作废', icon: 'success' })
	void refreshAfterSave()
}

async function onConfirmAllocation() {
	if (!recordId.value || confirming.value || !receiptPreviewReady.value || previewing.value || loading.value || refreshingAfterSave.value) return
	const amount = receiptForm.amount === '' ? 0 : Number(receiptForm.amount)
	const roundingAmount = receiptForm.roundingAmount === '' ? 0 : Number(receiptForm.roundingAmount)
	if (!Number.isFinite(amount) || amount < 0) {
		uni.showToast({ title: '收款金额不能小于0', icon: 'none' })
		return
	}
	if (!Number.isFinite(roundingAmount) || roundingAmount < 0) {
		uni.showToast({ title: '抹零金额不能小于0', icon: 'none' })
		return
	}
	if (!(amount > 0 || roundingAmount > 0)) {
		uni.showToast({ title: '收款金额和抹零金额不能同时为0', icon: 'none' })
		return
	}
	const allocationPayload = buildReceiptAllocationPayload()
	if (!allocationPayload) return
	confirming.value = true
	try {
		const res = await confirmAllocationV1({
			customerId: recordId.value,
			amount,
			roundingAmount,
			bizDate: receiptForm.bizDate,
			allocationMode: allocationPayload.allocationMode,
			allocationStartDate: allocationPayload.allocationStartDate,
			allocationEndDate: allocationPayload.allocationEndDate,
			allocationTargets: allocationPayload.allocationTargets,
			paymentMethod: receiptForm.paymentMethod,
			note: receiptForm.note,
			sourceType: 'customer_statement_manual',
			allocations: buildManualAllocations()
		})
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || '确认入账失败', icon: 'none' })
			return
		}
		uni.showToast({ title: res?.msg || '确认入账成功', icon: 'success' })
		resetReceiptForm()
		void refreshAfterSave()
	} finally {
		confirming.value = false
	}
}

async function onCreatePrepayEntry() {
	if (!recordId.value || prepaySubmitting.value) return
	const amount = Number(prepayForm.amount)
	if (!Number.isFinite(amount) || amount <= 0) {
		uni.showToast({ title: '请输入大于0的预付金额', icon: 'none' })
		return
	}
	const strategy = normalizePrepayApplyStrategy(prepayForm.applyStrategy)
	let range = null
	if (strategy === 'allocate_period') {
		range = validatePrepayAllocationRange()
		if (!range) return
	}
	prepaySubmitting.value = true
	try {
		const res = await createPrepayEntryV1({
			customerId: recordId.value,
			amount,
			bizDate: prepayForm.bizDate,
			paymentMethod: prepayForm.paymentMethod,
			note: prepayForm.note,
			applyStrategy: strategy,
			allocationMode: 'period',
			allocationStartDate: range?.start || '',
			allocationEndDate: range?.end || '',
			sourceType: 'customer_prepay_manual'
		})
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || '预付录入失败', icon: 'none' })
			return
		}
		uni.showToast({ title: res?.msg || '预付录入成功', icon: 'success' })
		resetPrepayForm()
		void refreshAfterSave()
	} finally {
		prepaySubmitting.value = false
	}
}

async function onCreateOffsetEntry() {
	if (!recordId.value || offsetEntrySubmitting.value) return
	const amount = Number(offsetEntryForm.amount)
	if (!Number.isFinite(amount) || amount <= 0) {
		uni.showToast({ title: '请输入大于0的冲抵金额', icon: 'none' })
		return
	}
	offsetEntrySubmitting.value = true
	try {
		const res = await createPrepayEntryV1({
			customerId: recordId.value,
			amount,
			bizDate: offsetEntryForm.bizDate,
			paymentMethod: offsetEntryForm.paymentMethod,
			note: offsetEntryForm.note,
			applyStrategy: 'hold_only',
			entryKind: 'offset_credit',
			allocationMode: 'period',
			allocationStartDate: offsetEntryForm.bizDate,
			allocationEndDate: offsetEntryForm.bizDate,
			sourceType: 'customer_offset_credit_manual_compensation'
		})
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || '冲抵池录入失败', icon: 'none' })
			return
		}
		uni.showToast({ title: '冲抵池录入成功', icon: 'success' })
		resetOffsetEntryForm()
		void refreshAfterSave()
		activeOperationTab.value = 'offset'
	} finally {
		offsetEntrySubmitting.value = false
	}
}

function resolveStatementExportRange() {
	const dateFrom = normalizeString(rowFilters.dateFrom)
	const dateTo = normalizeString(rowFilters.dateTo)
	if (!dateFrom || !dateTo) {
		uni.showToast({ title: '请先选择流水开始和结束日期', icon: 'none' })
		return null
	}
	if (dateFrom > dateTo) {
		uni.showToast({ title: '开始日期不能晚于结束日期', icon: 'none' })
		return null
	}
	return { dateFrom, dateTo }
}

async function onExportStatement() {
	if (!recordId.value || exportingStatement.value) return
	const range = resolveStatementExportRange()
	if (!range) return
	exportingStatement.value = true
	uni.showLoading({ title: '正在导出...', mask: true })
	try {
		const res = await exportCustomerStatementV1({
			customerId: recordId.value,
			dateFrom: range.dateFrom,
			dateTo: range.dateTo
		})
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || '导出失败', icon: 'none' })
			return
		}
		const payload = res?.data || {}
		const workbookText = buildCustomerStatementWorkbookXml(payload)
		const fileName = buildCustomerStatementExportFileName(payload)
		const downloaded = await downloadWorkbookFile(workbookText, fileName)
		if (!downloaded) {
			uni.showToast({ title: '当前端暂不支持导出，请联系管理员', icon: 'none', duration: 2800 })
			return
		}
		uni.showToast({ title: '对账单已导出', icon: 'success' })
	} finally {
		uni.hideLoading()
		exportingStatement.value = false
	}
}

async function onExportAccountingLedger() {
	if (!recordId.value || exportingAccountingLedger.value) return
	const range = resolveStatementExportRange()
	if (!range) return
	exportingAccountingLedger.value = true
	uni.showLoading({ title: '正在导出...', mask: true })
	try {
		const res = await exportCustomerAccountingLedgerV1({
			customerId: recordId.value,
			dateFrom: range.dateFrom,
			dateTo: range.dateTo
		})
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || '会计导出失败', icon: 'none' })
			return
		}
		const payload = res?.data || {}
		const workbookText = buildCustomerAccountingLedgerWorkbookXml(payload)
		const fileName = buildCustomerAccountingLedgerExportFileName(payload)
		const downloaded = await downloadWorkbookFile(workbookText, fileName)
		if (!downloaded) {
			uni.showToast({ title: '当前端暂不支持导出，请联系管理员', icon: 'none', duration: 2800 })
			return
		}
		uni.showToast({ title: '会计明细账已导出', icon: 'success' })
	} finally {
		uni.hideLoading()
		exportingAccountingLedger.value = false
	}
}

function onAllocationInput(key, value) {
	editableAllocations.value = editableAllocations.value.map((item) => {
		if (item.key !== key) return item
		return {
			...item,
			allocateAmount: String(value || '')
		}
	})
}

function statementRowTitle(row) {
	if (isAdjustmentRow(row)) return row.row_type === 'rounding_reversal' ? '抹零冲回' : '多收款结清'
	if (row?.row_type === 'receipt') return `${receiptDocumentLabel(row)} ${row?.receipt_id || row?.row_id || ''}`
	if (row?.row_type === 'allocation') {
		const targetTitle = normalizeString(row?.meta?.target_title)
		if (targetTitle) return `分配到 ${targetTitle}`
		return `分配到销售单 ${row?.sale_id || ''}`
	}
	if (row?.row_type === 'flow_settlement') return `流量结算单 ${row?.row_id || ''}`
	if (row?.row_type === 'opening_debt') return `历史欠款 ${row?.row_id || ''}`
	if (row?.row_type === 'balance_adjustment') return `非现金余额调整 ${row?.row_id || ''}`
	if (row?.row_type === 'other_fee') return `其他费用 ${row?.row_id || ''}`
	return `销售单 ${row?.sale_id || row?.row_id || ''}`
}

function statementRowStatus(row) {
	if (isAdjustmentRow(row)) return row.status === 'void' || row.meta?.status === 'void' ? '已作废' : row.row_type === 'prepay_writeoff' ? '已结清' : paymentStatusText(row?.meta?.payment_status || row?.payment_status)
	if (row?.row_type === 'receipt') return isDepositTransferReceipt(row) ? '押金转入' : (isOpeningPrepayReceipt(row) ? '期初转入' : '收款')
	if (row?.row_type === 'allocation') return '分配'
	if (row?.row_type === 'flow_settlement') return paymentStatusText(row?.meta?.payment_status)
	if (row?.row_type === 'opening_debt') return paymentStatusText(row?.meta?.payment_status || row?.payment_status)
	if (row?.row_type === 'other_fee') return paymentStatusText(row?.meta?.payment_status || row?.payment_status)
	return paymentStatusText(row?.meta?.payment_status || row?.payment_status)
}

function statementRowStatusKind(row) {
	if (isAdjustmentRow(row)) return row.status === 'void' || row.meta?.status === 'void' ? 'warning' : 'info'
	if (row?.row_type === 'receipt') return 'success'
	if (row?.row_type === 'allocation') return 'warning'
	if (row?.row_type === 'flow_settlement') return paymentStatusKind(row?.meta?.payment_status)
	if (row?.row_type === 'opening_debt') return paymentStatusKind(row?.meta?.payment_status || row?.payment_status)
	if (row?.row_type === 'other_fee') return paymentStatusKind(row?.meta?.payment_status || row?.payment_status)
	return paymentStatusKind(row?.meta?.payment_status || row?.payment_status)
}

function statementRowDetail(row) {
	if (isAdjustmentRow(row)) return row.row_type === 'rounding_reversal' ? `恢复应收 ¥${formatMoney(row.amount)}` : `多收款结清收益 ¥${formatMoney(row.amount)}`
	if (row?.row_type === 'receipt') {
		const parts = []
		const roundingAllocated = toNumber(row?.rounding_allocated_amount, 0)
		if (roundingAllocated > 0) {
			parts.push(`${receiptAmountLabel(row)} ¥${formatMoney(row?.amount)}，抹零 ¥${formatMoney(roundingAllocated)}`)
		}
		const sourceText = receiptSourceTypeText(row?.meta?.source_type)
		if (sourceText) parts.push(`来源 ${sourceText}`)
		const method = normalizeString(row?.meta?.payment_method)
		if (method && !isOpeningPrepayReceipt(row) && !isDepositTransferReceipt(row)) parts.push(`方式 ${paymentMethodText(method)}`)
		const startDate = normalizeString(row?.meta?.allocation_start_date)
		const endDate = normalizeString(row?.meta?.allocation_end_date)
		if (startDate && endDate) parts.push(`分配区间 ${startDate}~${endDate}`)
		const note = normalizeString(row?.note)
		if (note) parts.push(note)
		return parts.join(' · ')
	}
	if (row?.row_type === 'flow_settlement') {
		const parts = []
		const volume = toNullableNumber(row?.meta?.flow_volume_m3)
		const loss = toNullableNumber(row?.meta?.loss_weight_kg)
		if (volume != null) parts.push(`用气量 ${formatFlowNumber(volume)} m3`)
		if (loss != null) parts.push(`阶段亏损 ${loss} kg`)
		return parts.join(' · ')
	}
	if (row?.row_type === 'allocation') {
		const sourceType = normalizeString(row?.meta?.source_type)
		const kind = normalizeString(row?.meta?.allocate_kind)
		const kindText = kind === 'rounding' ? '抹零分配' : '收款分配'
		const sourceText = receiptSourceTypeText(sourceType)
		if (sourceText) return `${kindText} · 来源 ${sourceText}`
		return kindText
	}
	if (row?.row_type === 'opening_debt') {
		const parts = []
		const roundingAmount = resolveOpeningDebtRoundingAmount(row)
		if (roundingAmount > 0) {
			parts.push(`抹零 ¥${formatMoney(roundingAmount)}`)
		}
		const note = normalizeString(row?.note)
		if (note) parts.push(note)
		return parts.join(' · ')
	}
	if (row?.row_type === 'other_fee') {
		return normalizeString(row?.note)
	}
	return normalizeString(row?.note)
}

function isAdjustmentRow(row) { return ['rounding_reversal', 'prepay_writeoff'].includes(row?.row_type) }
function adjustmentSourceLabel(row) { const source = row?.meta?.adjustment_source; return source?.label || source?.type || '原始来源' }
function adjustmentSourceId(row) { const source = row?.meta?.adjustment_source; return source?.id || source?.source_key || '—' }
function adjustmentEvidenceText(value) { return typeof value === 'string' ? value || '—' : value?.note || value?.reference || '—' }

async function onLedgerTypeChange(event) {
	if (rowsLoading.value || rowSummaryLoading.value) return
	rowFilters.rowType = ledgerTypeOptions[Number(event?.detail?.value)]?.value || ''
	statementRows.value = []
	await searchRows(true)
}
async function openAdjustmentLedger(type) {
	if (rowsLoading.value || rowSummaryLoading.value) return
	revenueDetailOpen.value = false
	rowFilters.rowType = type
	statementRows.value = []
	await onWorkspaceChange('ledger', true)
	await searchRows(true)
}
async function openRevenueSales() {
	revenueDetailOpen.value = false
	salesDetailMode.value = 'all'
	salesPage.value = 1
	await onWorkspaceChange('sales', true)
}

function onRowsDateFromChange(e) {
	if (rowsLoading.value || rowSummaryLoading.value) return
	rowFilters.dateFrom = normalizeString(e?.detail?.value)
	syncRowsDatePreset()
}

function onRowsDateToChange(e) {
	if (rowsLoading.value || rowSummaryLoading.value) return
	rowFilters.dateTo = normalizeString(e?.detail?.value)
	syncRowsDatePreset()
}

function onBizDateChange(e) {
	receiptForm.bizDate = normalizeString(e?.detail?.value)
	if (normalizeReceiptAllocationMode(receiptForm.allocationMode) !== 'period') return
	if (!receiptForm.allocationStartDate) receiptForm.allocationStartDate = receiptForm.bizDate
	if (!receiptForm.allocationEndDate) receiptForm.allocationEndDate = receiptForm.bizDate
}

function normalizeFlowMoneyInput(value) {
	const text = normalizeString(value)
	if (!text) return ''
	const normalized = text.replace(/,/g, '')
	const scaled = toScaledBigInt(normalized, 3)
	if (scaled == null) return text
	return formatScaledBigIntFixed(scaled, 3)
}

function onPrepayAmountBlur() {
	if (!isFlowCustomer.value) return
	prepayForm.amount = normalizeFlowMoneyInput(prepayForm.amount)
}

function onOffsetEntryAmountBlur() {
	if (!isFlowCustomer.value) return
	offsetEntryForm.amount = normalizeFlowMoneyInput(offsetEntryForm.amount)
}

function onReceiptAmountBlur() {
	if (!isFlowCustomer.value) return
	receiptForm.amount = normalizeFlowMoneyInput(receiptForm.amount)
}

function onReceiptRoundingAmountBlur() {
	if (!isFlowCustomer.value) return
	receiptForm.roundingAmount = normalizeFlowMoneyInput(receiptForm.roundingAmount)
}

function onOpeningDebtAmountBlur() {
	if (!isFlowCustomer.value) return
	openingDebtForm.amount = normalizeFlowMoneyInput(openingDebtForm.amount)
}

function onOtherFeeAmountBlur() {
	if (!isFlowCustomer.value) return
	otherFeeForm.amount = normalizeFlowMoneyInput(otherFeeForm.amount)
}

function onOffsetAllocateAmountBlur() {
	if (!isFlowCustomer.value) return
	offsetAllocateForm.amount = normalizeFlowMoneyInput(offsetAllocateForm.amount)
}

function onOffsetAllocationStartDateChange(e) {
	offsetAllocateForm.allocationStartDate = normalizeString(e?.detail?.value)
}

function onOffsetAllocationEndDateChange(e) {
	offsetAllocateForm.allocationEndDate = normalizeString(e?.detail?.value)
}

function onOpeningDebtBizDateChange(e) {
	openingDebtForm.bizDate = normalizeString(e?.detail?.value)
}

function onOtherFeeBizDateChange(e) {
	otherFeeForm.bizDate = normalizeString(e?.detail?.value)
}

function onPrepayBizDateChange(e) {
	prepayForm.bizDate = normalizeString(e?.detail?.value)
	if (prepayForm.applyStrategy !== 'allocate_period') return
	if (!prepayForm.allocationStartDate) prepayForm.allocationStartDate = prepayForm.bizDate
	if (!prepayForm.allocationEndDate) prepayForm.allocationEndDate = prepayForm.bizDate
}

function onOffsetEntryBizDateChange(e) {
	offsetEntryForm.bizDate = normalizeString(e?.detail?.value)
}

function onAllocationStartDateChange(e) {
	receiptForm.allocationStartDate = normalizeString(e?.detail?.value)
	previewPlan.value = null
	editableAllocations.value = []
}

function onAllocationEndDateChange(e) {
	receiptForm.allocationEndDate = normalizeString(e?.detail?.value)
	previewPlan.value = null
	editableAllocations.value = []
}

function onReceiptPaymentMethodChange(e) {
	const idx = Number(e?.detail?.value)
	const item = receiptPaymentMethodOptions[idx]
	if (!item) return
	receiptForm.paymentMethod = item.value
}

function onPrepayPaymentMethodChange(e) {
	const idx = Number(e?.detail?.value)
	const item = receiptPaymentMethodOptions[idx]
	if (!item) return
	prepayForm.paymentMethod = item.value
}

function onOffsetEntryPaymentMethodChange(e) {
	const idx = Number(e?.detail?.value)
	const item = receiptPaymentMethodOptions[idx]
	if (!item) return
	offsetEntryForm.paymentMethod = item.value
}

function onPrepayApplyStrategyChange(e) {
	const idx = Number(e?.detail?.value)
	const item = prepayApplyStrategyOptions[idx]
	if (!item) return
	prepayForm.applyStrategy = item.value
	if (item.value === 'allocate_period') {
		if (!prepayForm.allocationStartDate) prepayForm.allocationStartDate = prepayForm.bizDate || todayYmd()
		if (!prepayForm.allocationEndDate) prepayForm.allocationEndDate = prepayForm.bizDate || todayYmd()
	}
}

function onPrepayAllocationStartDateChange(e) {
	prepayForm.allocationStartDate = normalizeString(e?.detail?.value)
}

function onPrepayAllocationEndDateChange(e) {
	prepayForm.allocationEndDate = normalizeString(e?.detail?.value)
}

function onFlowBizDateChange(e) {
	flowForm.bizDate = normalizeString(e?.detail?.value)
}

function onAnalysisDateFromChange(e) {
	analysisFilters.dateFrom = normalizeString(e?.detail?.value)
	syncAnalysisDatePreset()
}

function onAnalysisDateToChange(e) {
	analysisFilters.dateTo = normalizeString(e?.detail?.value)
	syncAnalysisDatePreset()
}

async function onAnalysisDatePresetChange(value) {
	analysisDatePreset.value = value
	if (value === 'custom') return
	const range = buildDatePresetRange(value, new Date())
	analysisFilters.dateFrom = range.dateStart
	analysisFilters.dateTo = range.dateEnd
}

function syncAnalysisDatePreset() {
	analysisDatePreset.value = detectDatePreset(analysisFilters.dateFrom, analysisFilters.dateTo, new Date())
}

async function applyRowsDatePreset(value) {
	if (rowsLoading.value || rowSummaryLoading.value) return
	const preset = normalizeString(value) || 'custom'
	rowsDatePreset.value = preset
	if (preset === 'custom') return
	const range = buildDatePresetRange(preset, new Date())
	rowFilters.dateFrom = range.dateStart
	rowFilters.dateTo = range.dateEnd
	await searchRows(true)
}

async function onRowsYearQuick() {
	await applyRowsDatePreset('year')
}

async function onRowsMonthQuick() {
	await applyRowsDatePreset('month')
}

async function onRowsDatePresetChange(value) {
	await applyRowsDatePreset(value)
}

function syncRowsDatePreset() {
	rowsDatePreset.value = detectDatePreset(rowFilters.dateFrom, rowFilters.dateTo, new Date(), { includeYear: true })
}

async function searchRows(reset = false) {
	if (rowsLoading.value || rowSummaryLoading.value) return
	const requestSeq = nextRowsSearchRequestSeq()
	if (reset) rowsPager.page = 1
	await loadStatement({ summaryOnly: true, requestSeq, includeRows: true })
}

function onRowsPrev() {
	if (rowsLoading.value || rowSummaryLoading.value) return
	if (rowsPager.page <= 1) return
	rowsPager.page -= 1
	loadRows()
}

function onRowsNext() {
	if (rowsLoading.value || rowSummaryLoading.value) return
	if (!rowsPager.hasMore) return
	rowsPager.page += 1
	loadRows()
}

function offsetRecoveryKey(customerId) {
	return `customer-offset-pending:${getUser()?._id || 'unknown'}:${customerId}`
}

function restoreOffsetAllocation(customerId) {
	offsetPendingBatch.value = null
	offsetPendingRelease.value = null
	offsetRecoveryError.value = ''
	if (!customerId) return
	try {
		offsetPendingBatch.value = readOffsetAllocationBatch(uni.getStorageSync(offsetRecoveryKey(customerId)), customerId)
		offsetPendingRelease.value = readOffsetRelease(uni.getStorageSync(`${offsetRecoveryKey(customerId)}:release`), customerId)
	} catch (error) {
		offsetRecoveryError.value = error.message || '无法读取上次冲抵结果，请核对后再处理。'
	}
}

function saveOffsetAllocation(batch, key) {
	uni.setStorageSync(key, batch)
	const saved = readOffsetAllocationBatch(uni.getStorageSync(key), batch.customer_id)
	if (JSON.stringify(saved) !== JSON.stringify(batch)) throw new Error('无法保存冲抵恢复记录，本次未继续提交。')
	if (recordId.value === batch.customer_id) offsetPendingBatch.value = saved
}

async function runPendingOffsetAllocation(batch, key) {
	const customerId = batch.customer_id
	const result = await resumeOffsetAllocationBatch(batch, {
		persist: next => saveOffsetAllocation(next, key),
		allocate: allocateOffsetCreditV1,
		query: getOffsetCreditOperationV1
	})
	let recoveryCleanupPending = false
	if (result.status !== 'pending') {
		try { uni.removeStorageSync(key) } catch (_) { recoveryCleanupPending = true }
	}
	if (recordId.value !== customerId) return
	offsetPendingBatch.value = result.status === 'pending' || recoveryCleanupPending ? result.batch : null
	if (result.status !== 'pending') {
		offsetCheckedTargetKeys.value = []
		resetOffsetAllocateForm()
	}
	await refreshAfterSave()
	if (result.status === 'complete' && !result.message && !recoveryCleanupPending) {
		uni.showToast({ title: `冲抵成功（来源 ${result.applied_source_count} 笔，合计 ¥${formatMoney(result.allocated_total)}）`, icon: 'success' })
	} else {
		await uni.showModal({
			title: result.status === 'pending' ? '冲抵结果待确认' : (result.status === 'rejected' ? '冲抵未全部完成' : '冲抵已保存'),
			content: `已确认冲抵 ¥${formatMoney(result.allocated_total)}。${result.message}${result.status === 'pending' ? '再次点击“继续上次冲抵”将查询原请求并按原操作号继续。' : ''}${recoveryCleanupPending ? '本地恢复记录暂未清理，已完成的冲抵不会重新提交。' : ''}`,
			showCancel: false, confirmText: '知道了'
		})
	}
}

async function onAllocateOffsetCredit() {
	if (!recordId.value || offsetAllocating.value) return
	const customerId = recordId.value
	const storageKey = offsetRecoveryKey(customerId)
	// Read again before a new batch; another page may have persisted an unfinished request.
	restoreOffsetAllocation(customerId)
	if (offsetPendingRelease.value) {
		await uni.showModal({ title: '请先查询删除结果', content: '上次删除冲抵尚未确认，请先完成原操作。', showCancel: false })
		return
	}
	if (offsetRecoveryError.value) {
		await uni.showModal({ title: '请先核对上次冲抵', content: offsetRecoveryError.value, showCancel: false })
		return
	}
	offsetAllocating.value = true
	try {
		if (offsetPendingBatch.value) {
			const batch = offsetPendingBatch.value
			const progress = offsetAllocationProgress(batch)
			const confirmed = await showConfirmModal({
				title: '继续上次冲抵',
				content: `上次计划冲抵 ¥${formatMoney(batch.amount)}，已确认 ¥${formatMoney(progress.allocated_total)}。将查询原请求结果，并按上次保存的金额和目标继续；不会使用当前重新选择的内容。`,
				confirmText: '查询并继续'
			})
			if (confirmed && customerId === recordId.value) await runPendingOffsetAllocation(batch, storageKey)
			return
		}
		const selectedSources = dedupeOffsetSourceRows(selectedOffsetReceipts.value)
			.filter(row => toNumber(row?.unallocated_amount, 0) > 0)
			.sort((a, b) => {
				const leftDate = normalizeDate(a?.source_sale_date) || normalizeDate(a?.biz_date)
				const rightDate = normalizeDate(b?.source_sale_date) || normalizeDate(b?.biz_date)
				if (leftDate !== rightDate) return leftDate < rightDate ? -1 : 1
				return normalizeString(a?._id).localeCompare(normalizeString(b?._id))
			})
		if (!selectedSources.length) {
			uni.showToast({ title: '请先选择至少一笔冲抵来源', icon: 'none' })
			return
		}
		const allocationPayload = buildOffsetAllocationPayload()
		if (!allocationPayload) return
		const available = fixCurrentMoney(selectedSources.reduce((sum, row) => sum + toNumber(row?.unallocated_amount, 0), 0))
		let amount = Number(offsetAllocateForm.amount)
		if (!Number.isFinite(amount) || amount <= 0 || !(available > 0)) {
			uni.showToast({ title: '请输入有效金额并核对来源可用余额', icon: 'none' })
			return
		}
		amount = Math.min(amount, available)
		const previewRes = await previewAllocationV1({ customerId, amount, ...allocationPayload })
		if (customerId !== recordId.value) return
		if (previewRes?.code !== 0) {
			uni.showToast({ title: previewRes?.msg || '冲抵分配失败', icon: 'none' })
			return
		}
		if (allocationPayload.allocationMode === 'period') syncOffsetPeriodSummaryFromPlan(previewRes?.data || {})
		const maxAllocatable = toNumber(previewRes?.data?.allocated_total, 0)
		if (!(maxAllocatable > 0)) {
			uni.showToast({ title: '当前选择范围无可冲抵欠款', icon: 'none' })
			return
		}
		const batch = createOffsetAllocationBatch({ customerId, sources: selectedSources, amount: fixCurrentMoney(Math.min(amount, maxAllocatable)),
			allocation: allocationPayload, scale: currentMoneyScale.value,
			makeId: () => `offset-${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}` })
		saveOffsetAllocation(batch, storageKey)
		await runPendingOffsetAllocation(batch, storageKey)
	} catch (error) {
		await uni.showModal({ title: '冲抵处理未完成', content: error.message || '请查询原操作结果后再处理。', showCancel: false })
	} finally {
		offsetAllocating.value = false
	}
}

async function onBeginOffsetAdjustment(row) {
	const receiptId = normalizeString(row?._id)
	if (!recordId.value || !receiptId || offsetAllocating.value) return
	if (offsetPendingBatch.value || offsetPendingRelease.value || offsetRecoveryError.value) {
		uni.showToast({ title: '请先继续上次冲抵并确认结果', icon: 'none' })
		return
	}
	if (isOpeningPrepayReceipt(row) || isDepositTransferReceipt(row)) return
	if (normalizeString(offsetAdjustingReceiptId.value) === receiptId) return
	const confirmed = await showConfirmModal({
		title: '调整冲抵分配',
		content: '进入后可重新选择这笔冲抵来源要冲抵的目标；取消会保留原冲抵分配，保存后才按新目标重算。确认继续吗？',
		confirmText: '进入调整'
	})
	if (!confirmed) return
	uni.showLoading({ title: '进入调整...', mask: true })
	const beginRes = await beginReceiptAdjustmentV1({
		receiptId,
		customerId: recordId.value
	})
	uni.hideLoading()
	if (beginRes?.code !== 0) {
		uni.showToast({ title: beginRes?.msg || '进入冲抵调整失败', icon: 'none' })
		return
	}
	activeOperationTab.value = 'offset'
	offsetAdjustingReceiptId.value = receiptId
	offsetAdjustingReceiptRow.value = { ...row, _id: receiptId }
	receiptAdjustmentReleasedTargets.value = Array.isArray(beginRes?.data?.released_targets)
		? beginRes.data.released_targets
		: []
	applyOffsetAdjustmentRowToForm(offsetAdjustingReceiptRow.value)
	await refreshReceiptAdjustmentEntry()
	uni.showToast({ title: beginRes?.msg || '原冲抵目标已可重新选择', icon: 'none' })
}

async function cancelOffsetAdjustment(options = {}) {
	const receiptId = normalizeString(offsetAdjustingReceiptId.value)
	if (!receiptId) {
		clearOffsetAdjustmentState()
		resetOffsetAllocateForm()
		return true
	}
	const res = await cancelReceiptAdjustmentV1({
		receiptId,
		customerId: recordId.value
	})
	if (res?.code === 409) {
		await uni.showModal({ title: '原冲抵调整仍待核对',
			content: `${res.msg || '该历史冲抵调整不能自动取消。'}\n本次仅退出页面编辑，没有恢复或改写原分配；请保留该笔待核记录。`, showCancel: false, confirmText: '退出编辑' })
		clearOffsetAdjustmentState()
		resetOffsetAllocateForm()
		void refreshAfterSave()
		return true
	}
	if (res?.code !== 0) {
		uni.showToast({ title: res?.msg || '放弃冲抵调整失败', icon: 'none' })
		return false
	}
	clearOffsetAdjustmentState()
	resetOffsetAllocateForm()
	void refreshAfterSave()
	if (!options.silent) uni.showToast({ title: res?.msg || '已保留原冲抵分配', icon: 'success' })
	return true
}

async function onSaveOffsetAdjustment() {
	if (!recordId.value || offsetAllocating.value) return
	const receiptId = normalizeString(offsetAdjustingReceiptId.value)
	const row = offsetAdjustingReceiptRow.value || {}
	if (!receiptId) return
	if (isOpeningPrepayReceipt(row) || isDepositTransferReceipt(row)) return
	const allocationPayload = buildOffsetAllocationPayload()
	if (!allocationPayload) return
	const amount = Number(offsetAllocateForm.amount)
	if (!Number.isFinite(amount) || amount <= 0) {
		uni.showToast({ title: '冲抵来源金额无效', icon: 'none' })
		return
	}
	offsetAllocating.value = true
	try {
		const res = await updateReceiptV1({
			customerId: recordId.value,
			receiptId,
			amount,
			roundingAmount: 0,
			bizDate: normalizeDate(row?.biz_date) || todayYmd(),
			paymentMethod: normalizeReceiptPaymentMethod(row?.payment_method),
			note: normalizeString(row?.note),
			allocationMode: allocationPayload.allocationMode,
			allocationStartDate: allocationPayload.allocationStartDate,
			allocationEndDate: allocationPayload.allocationEndDate,
			allocationTargets: allocationPayload.allocationTargets
		})
		if (res?.code !== 0) {
			uni.showToast({ title: res?.msg || '冲抵调整保存失败', icon: 'none' })
			return
		}
		clearOffsetAdjustmentState()
		resetOffsetAllocateForm()
		void refreshAfterSave()
		uni.showToast({ title: res?.msg || '冲抵分配已调整', icon: 'success' })
	} finally {
		offsetAllocating.value = false
	}
}

async function onSubmitOffsetAction() {
	if (offsetPendingRelease.value) { await onRemoveOffsetAllocation(null); return }
	if (isOffsetAdjustmentActive.value) {
		await onSaveOffsetAdjustment()
		return
	}
	await onAllocateOffsetCredit()
}

async function onRemoveOffsetAllocation(row) {
	if (!recordId.value || offsetAllocating.value) return
	const customerId = recordId.value
	const key = `${offsetRecoveryKey(customerId)}:release`
	restoreOffsetAllocation(customerId)
	if (offsetPendingBatch.value || offsetRecoveryError.value) {
		uni.showToast({ title: offsetRecoveryError.value || '请先继续上次冲抵并确认结果', icon: 'none' })
		return
	}
	if (isOffsetAdjustmentActive.value) {
		uni.showToast({ title: '请先完成或取消当前冲抵调整', icon: 'none' })
		return
	}
	offsetAllocating.value = true
	try {
		let operation = offsetPendingRelease.value
		if (operation) {
			const confirmed = await showConfirmModal({ title: '查询上次删除冲抵', content: '将查询上次删除结果；若尚未保存，将按原操作号和原来源继续，不会处理本次另选的来源。', confirmText: '查询并继续' })
			if (!confirmed || recordId.value !== customerId) return
		} else {
			const receiptId = normalizeString(row?._id)
			if (!receiptId || isOpeningPrepayReceipt(row) || isDepositTransferReceipt(row)) return
			if (!row.source_version) throw Error('缺少冲抵来源版本，请刷新冲抵后重新确认。')
			const allocatedAmount = fixCurrentMoney(toNumber(row.allocated_amount, 0) + toNumber(row.rounding_allocated_amount, 0))
			if (!(allocatedAmount > 0)) throw Error('该冲抵来源暂无已分配记录。')
			const confirmed = await showConfirmModal({ title: '删除冲抵分配', content: `将删除这笔来源当前已冲抵的 ¥${formatMoney(allocatedAmount)}，恢复对应欠款并退回本来源可用余额。冲抵来源本身不会作废。确认继续吗？`, confirmText: '删除冲抵' })
			if (!confirmed || recordId.value !== customerId) return
			operation = { version: 1, customer_id: customerId, receipt_id: receiptId, expected_source_version: row.source_version,
				operation_id: `offset-release-${Date.now()}-${Math.random().toString(36).slice(2)}`, attempted: false }
		}
		const persist = next => {
			uni.setStorageSync(key, next)
			const saved = readOffsetRelease(uni.getStorageSync(key), customerId)
			if (JSON.stringify(saved) !== JSON.stringify(next)) throw Error('无法保存删除冲抵的恢复记录，本次未继续提交。')
			if (recordId.value === customerId) offsetPendingRelease.value = saved
		}
		persist(operation)
		const result = await resumeOffsetRelease(operation, { persist, submit: removeOffsetCreditAllocationV1, query: getOffsetReleaseOperationV1 })
		let cleanupPending = false
		if (result.status !== 'pending') { try { uni.removeStorageSync(key) } catch (_) { cleanupPending = true } }
		if (recordId.value !== customerId) return
		offsetPendingRelease.value = result.status === 'pending' || cleanupPending ? result.operation : null
		if (result.status === 'complete') resetOffsetAllocateForm()
		await refreshAfterSave()
		if (result.status === 'complete') {
			await uni.showModal({ title: '冲抵分配已删除', content: `已退回可用冲抵余额 ¥${formatMoney(result.data.released_total)}。${result.data.balance_refresh_pending ? '客户汇总刷新待完成，请刷新核对。' : ''}${cleanupPending ? '本地恢复记录暂未清理，已完成操作不会重复执行。' : ''}`, showCancel: false })
		} else {
			await uni.showModal({ title: result.status === 'pending' ? '删除结果待确认' : '冲抵分配未删除', content: result.message, showCancel: false })
		}
	} catch (error) {
		await uni.showModal({ title: '请核对删除冲抵结果', content: error.message || '请查询原操作结果后再处理。', showCancel: false })
	} finally { offsetAllocating.value = false }
}

async function onQuickRoundSalesDetailRow(row) {
	if (!recordId.value || quickRoundingSubmitting.value) return
	const target = resolveQuickRoundingTarget(row)
	if (!target) return
	const confirmed = await showConfirmModal({
		title: '抹零结清',
		content: `将把 ${target.title} 的未收 ¥${formatMoney(target.outstanding)} 作为抹零结清，并按单据日期 ${target.date} 生成0元抹零收款单。确认继续吗？`,
		confirmText: '抹零结清'
	})
	if (!confirmed) return
	quickRoundingSubmitting.value = true
	try {
		const result = await createQuickRoundingReceipts([target])
		void refreshAfterSave()
		uni.showToast({
			title: `已抹零 ¥${formatMoney(result.total)}`,
			icon: 'success'
		})
	} catch (err) {
		uni.showToast({ title: err?.message || '抹零失败', icon: 'none' })
	} finally {
		quickRoundingSubmitting.value = false
	}
}

async function onBatchQuickRoundSmallSalesDetails() {
	if (!recordId.value || quickRoundingSubmitting.value) return
	const targets = dedupeQuickRoundingTargets(quickRoundingSmallCandidates.value)
	const total = fix2(targets.reduce((sum, row) => sum + toNumber(row?.outstanding, 0), 0))
	if (!targets.length || !(total > 0)) return
	const confirmed = await showConfirmModal({
		title: '本页小额抹零',
		content: `将把当前销售明细中未收不超过 ¥${formatMoney(QUICK_ROUNDING_SMALL_LIMIT)} 的 ${targets.length} 笔作为抹零结清，合计 ¥${formatMoney(total)}。确认继续吗？`,
		confirmText: '批量抹零'
	})
	if (!confirmed) return
	quickRoundingSubmitting.value = true
	uni.showLoading({ title: '正在抹零...', mask: true })
	try {
		const result = await createQuickRoundingReceipts(targets)
		void refreshAfterSave()
		uni.hideLoading()
		uni.showToast({
			title: `已抹零 ${result.count} 笔 ¥${formatMoney(result.total)}`,
			icon: 'success'
		})
	} catch (err) {
		uni.showToast({ title: err?.message || '批量抹零失败', icon: 'none' })
	} finally {
		uni.hideLoading()
		quickRoundingSubmitting.value = false
	}
}

function onOpenSale(id) {
	const saleId = normalizeString(id)
	if (!saleId) return
	uni.navigateTo({ url: `/pages/sale/detail?_id=${encodeURIComponent(saleId)}` })
}

function scrollToOperationSection() {
	void onWorkspaceChange('operations', true)
}

function scrollToSalesDetailSection() {
	void onWorkspaceChange('sales', true)
}

function clearSalesDetailLocateMode() {
	salesDetailMode.value = 'all'
	scrollToSalesDetailSection()
}

function onOpenNetDebtSaleSources() {
	salesDetailMode.value = 'net_debt'
	scrollToSalesDetailSection()
	if (netDebtSalesDetailRows.value.length <= 0) {
		uni.showToast({
			title: '当前日期范围暂无净欠款来源销售单',
			icon: 'none'
		})
	}
}

function onBack() {
	uni.navigateBack({ delta: 1 })
}

watch(
	recordId,
	async (id) => {
		statementSummaryRequestSeq += 1
		nextRowsSearchRequestSeq()
		analysisRequestSeq += 1
		poolRequestSeq += 1
		historyRequestSeq += 1
		rowsLoading.value = false
		rowSummaryLoading.value = false
		analysisLoading.value = false
		offsetPoolLoading.value = false
		offsetHistoryLoading.value = false
		activeWorkspace.value = 'operations'
		recentSales.value = []
		netDebtSourceSales.value = []
		recentReceipts.value = []
		recentFlowSettlements.value = []
		netDebtSourceFlowSettlements.value = []
		recentOpeningDebts.value = []
		recentOtherFees.value = []
		statementRows.value = []
		rowFilters.rowType = ''
		revenueDetailOpen.value = false
		rowsPager.page = 1
		rowsPager.total = 0
		salesPage.value = 1
		flowHistoryPage.value = 1
		receiptTargetPage.value = 1
		allocationPreviewPage.value = 1
		restoreOffsetAllocation(id)
		if (!id) return
		quickSceneApplied.value = false
		salesDetailMode.value = 'all'
		activeOperationTab.value = 'receipt'
		offsetHistoryExpanded.value = false
		openingDebtRecentExpanded.value = false
		otherFeeRecentExpanded.value = false
		receiptRecentPage.value = 1
		resetReceiptForm()
		resetPrepayForm()
		resetOffsetEntryForm()
		resetFlowForm({ preservePrev: false })
		resetOpeningDebtForm()
		resetOtherFeeForm()
		clearOffsetAdjustmentState()
		resetOffsetAllocateForm()
		offsetPoolRows.value = []
		offsetPoolPager.page = 1
		offsetPoolPager.total = 0
		offsetPoolPager.hasMore = false
		offsetHistoryRows.value = []
		offsetHistoryPager.page = 1
		offsetHistoryPager.total = 0
		offsetHistoryPager.hasMore = false
		analysisFilters.dateFrom = ''
		analysisFilters.dateTo = ''
		analysisDatePreset.value = 'custom'
		rowsDatePreset.value = detectDatePreset(rowFilters.dateFrom, rowFilters.dateTo, new Date(), { includeYear: true })
		await refreshAll()
		if (id === recordId.value) applyQuickReceiveScene()
	},
	{ immediate: true }
)

watch(() => [recordId.value, analysisFilters.dateFrom, analysisFilters.dateTo, bottleReferencePrice.value], () => {
	analysisStale.value = true
	analysisRequestSeq += 1
	analysisLoading.value = false
}, { flush: 'sync' })

watch(activeOperationTab, (tab) => {
	if (tab === 'offset') refreshOffsetSection()
})

watch(
	() => [
		recordId.value,
		activeOperationTab.value,
		receiptForm.allocationMode,
		receiptForm.allocationStartDate,
		receiptForm.allocationEndDate,
		receiptForm.amount,
		receiptForm.roundingAmount
	],
	() => {
		scheduleReceiptPeriodSummary()
	},
	{ immediate: true }
)

watch(
	() => [
		recordId.value,
		activeOperationTab.value,
		offsetAllocateForm.allocationMode,
		offsetAllocateForm.allocationStartDate,
		offsetAllocateForm.allocationEndDate,
		offsetAllocateForm.amount
	],
	() => {
		scheduleOffsetPeriodSummary()
	},
	{ immediate: true }
)

onMounted(() => {
	console.info('[crm-ui]', JSON.stringify({ stage: 'statement_shell', at: Date.now() }))
	if (!receiptForm.bizDate) receiptForm.bizDate = todayYmd()
	if (!prepayForm.bizDate) prepayForm.bizDate = todayYmd()
	if (!offsetEntryForm.bizDate) offsetEntryForm.bizDate = todayYmd()
	if (!flowForm.bizDate) flowForm.bizDate = todayYmd()
	if (!openingDebtForm.bizDate) openingDebtForm.bizDate = todayYmd()
	if (!otherFeeForm.bizDate) otherFeeForm.bizDate = todayYmd()
})

onBeforeUnmount(() => {
	if (receiptPeriodSummaryTimer) clearTimeout(receiptPeriodSummaryTimer)
	if (offsetPeriodSummaryTimer) clearTimeout(offsetPeriodSummaryTimer)
})
</script>

<style scoped>
.overview-label-line { display:flex; align-items:center; justify-content:space-between; gap:8px; height:18px; }
.statement-theme .overview-label-line :deep(.revenue-detail-button.btn) { height:18px; min-height:18px; padding:0; margin:0; font-size:12px; line-height:18px; border:0; background:transparent; }
.revenue-details { display:flex; flex-direction:column; gap:18px; }
.revenue-detail-row { display:grid; grid-template-columns:minmax(0,1fr) auto auto; gap:12px; align-items:center; padding:4px 0 18px; border-bottom:1px solid var(--crm-border); }
.revenue-detail-row > view { display:flex; flex-direction:column; gap:6px; }
.revenue-detail-label { font-size:14px; color:var(--crm-text); font-weight:600; }
.revenue-detail-value { font-size:16px; font-variant-numeric:tabular-nums; }
.revenue-detail-row :deep(.btn) { font-size:12px; padding:0 8px; height:32px; min-height:32px; }
.ledger-type-filter { margin-left:auto; }
.ledger-period-summary { display:flex; flex-wrap:wrap; gap:8px 20px; padding:10px 12px; margin-bottom:12px; background:#f5f8fc; border-radius:6px; font-size:13px; }
.adjustment-source-detail { display:flex; flex-direction:column; gap:6px; margin-top:12px; font-size:13px; line-height:1.6; overflow-wrap:anywhere; }
@media(max-width:600px) { .revenue-detail-row { grid-template-columns:minmax(0,1fr) auto; } .revenue-detail-row :deep(.btn) { grid-column:1 / -1; justify-self:start; min-height:44px; } .ledger-type-filter { margin-left:0; } }
.workspace-panels { display:flex; flex-direction:column; gap:16rpx; min-height:calc(100vh - 140px); overflow-anchor:none; }
.workspace-nav { position:sticky; top:44px; z-index:20; background:#fff; border:1px solid #e7ecf2; border-radius:10px; box-shadow:0 3px 12px rgba(20,40,70,.04); }
.workspace-context { display:flex; flex-wrap:wrap; align-items:center; gap:6px 24px; padding:10px 16px; border-bottom:1px solid #edf0f4; font-size:12px; color:#64748b; }
.workspace-debt-link { color:#2563a6; cursor:pointer; }
.workspace-customer { font-size:14px; font-weight:600; color:#243247; }
.workspace-balance { color:#243247; font-weight:600; font-variant-numeric:tabular-nums; }
.workspace-tabs { display:flex; flex-wrap:wrap; gap:4px; padding:4px 10px; }
.workspace-tab { margin:0; padding:10px 18px; background:transparent; color:#64748b; font-size:14px; font-weight:600; line-height:22px; border:0; border-radius:6px; }
.workspace-tab::after { border:0; }
.workspace-tab--active { color:#2563eb; background:#eff6ff; font-weight:600; }
.workspace-tab:focus-visible { outline:2px solid #2563eb; outline-offset:1px; }
#statement-operation-section { container-type:inline-size; }
.operation-panel.receipt-workspace { display:grid; grid-template-columns:minmax(0,1fr); gap:12rpx; align-items:start; }
.receipt-workspace__form, .receipt-workspace__evidence { min-width:0; }
.receipt-workspace__evidence { padding:18px; background:#f8fafc; border:1px solid #e7ecf2; border-radius:8px; }
.evidence-heading { display:flex; flex-wrap:wrap; justify-content:space-between; gap:8px; color:#243247; font-weight:600; margin-bottom:14px; }
.evidence-summary { display:flex; flex-direction:column; gap:8px; margin-bottom:14px; }
@container (min-width:1100px) {
	.operation-panel.receipt-workspace { grid-template-columns:minmax(0,1fr) minmax(0,1fr); }
	.receipt-workspace .receipt-grid--four { grid-template-columns:repeat(2,minmax(0,1fr)); }
	.receipt-workspace__evidence { margin-top:25px; /* 18px label + 7px field gap */ }
}
.receipt-workspace .checked-target-list, .receipt-workspace .alloc-list { max-height:none; overflow:visible; }
@media(max-width:600px) {
	.workspace-context { gap:4px 12px; padding:8px 10px; }
	.workspace-tab { padding:8px 10px; font-size:13px; }
	.receipt-workspace__evidence { padding:12px; }
}

.content-shell {
	display: flex;
	flex-direction: column;
	gap: 16rpx;
	padding-bottom: 48rpx;
}

.summary-row {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(220rpx, 1fr));
	gap: 16rpx;
	width: 100%;
}

.quick-date-strip {
	display: flex;
	align-items: center;
	justify-content: flex-start;
	overflow-x: auto;
	padding-bottom: 8rpx;
}

.operation-head {
	margin-bottom: 8rpx;
}

.operation-current {
	font-size: 22rpx;
	color: var(--crm-text-muted);
}

.operation-tabs-scroll {
	overflow-x: auto;
	padding-bottom: 8rpx;
}

.operation-tabs-scroll :deep(.tabs) {
	min-width: max-content;
}

.operation-summary-strip {
	display: grid;
	grid-template-columns: repeat(4, minmax(0, 1fr));
	gap: 12rpx;
	margin: 12rpx 0 16rpx;
}

.operation-summary-card {
	position: relative;
	min-width: 0;
	overflow: hidden;
	display: flex;
	flex-direction: column;
	gap: 8rpx;
	padding: 14rpx 16rpx 14rpx 20rpx;
	border: 1rpx solid #e2e8f0;
	border-radius: var(--crm-radius-md);
	background: #ffffff;
}

.operation-summary-card::before {
	content: '';
	position: absolute;
	left: 0;
	top: 0;
	bottom: 0;
	width: 5rpx;
	background: #94a3b8;
}

.operation-summary-card--primary::before {
	background: var(--crm-primary);
}

.operation-summary-card--debt::before {
	background: #0b5cab;
}

.operation-summary-card--credit::before {
	background: #0f766e;
}

.operation-summary-card--result::before {
	background: var(--crm-success);
}

.operation-summary-card--pending {
	background: #f8fafc;
}

.operation-summary-card__label {
	font-size: 21rpx;
	color: var(--crm-text-muted);
	line-height: 1.2;
}

.operation-summary-card__value {
	max-width: 100%;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: 31rpx;
	font-weight: 800;
	color: #0f172a;
	line-height: 1.15;
}

.operation-summary-card--pending .operation-summary-card__value {
	color: #64748b;
}

.operation-summary-card__meta {
	max-width: 100%;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: 20rpx;
	color: #64748b;
	line-height: 1.25;
}

.allocation-decision-sticky {
	position: sticky;
	top: 0;
	z-index: 12;
	display: flex;
	flex-direction: column;
	gap: 12rpx;
	margin-bottom: 12rpx;
	padding: 14rpx 16rpx;
	border: 1rpx solid #dbe7ff;
	border-left: 5rpx solid var(--crm-primary);
	border-radius: var(--crm-radius-md);
	background: rgba(255, 255, 255, 0.96);
	box-shadow: 0 8rpx 20rpx rgba(15, 23, 42, 0.08);
}

.allocation-decision-sticky__head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 16rpx;
}

.allocation-decision-sticky__title-wrap {
	display: flex;
	flex-direction: column;
	gap: 4rpx;
	min-width: 0;
}

.allocation-decision-sticky__eyebrow {
	font-size: 20rpx;
	color: var(--crm-text-muted);
	line-height: 1.2;
}

.allocation-decision-sticky__title {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: 25rpx;
	font-weight: 800;
	color: #0f172a;
	line-height: 1.2;
}

.allocation-decision-sticky__items {
	display: grid;
	grid-template-columns: repeat(4, minmax(0, 1fr));
	gap: 8rpx;
}

.allocation-decision-sticky__item {
	position: relative;
	min-width: 0;
	display: flex;
	flex-direction: column;
	gap: 4rpx;
	padding: 10rpx 12rpx 10rpx 16rpx;
	border: 1rpx solid #e2e8f0;
	border-radius: 10rpx;
	background: #ffffff;
	overflow: hidden;
}

.allocation-decision-sticky__item::before {
	content: '';
	position: absolute;
	left: 0;
	top: 0;
	bottom: 0;
	width: 4rpx;
	background: #94a3b8;
}

.allocation-decision-sticky__item--primary::before {
	background: var(--crm-primary);
}

.allocation-decision-sticky__item--debt::before {
	background: #0b5cab;
}

.allocation-decision-sticky__item--credit::before {
	background: #0f766e;
}

.allocation-decision-sticky__item--result::before {
	background: var(--crm-success);
}

.allocation-decision-sticky__item--pending {
	background: #f8fafc;
}

.allocation-decision-sticky__label {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: 19rpx;
	color: var(--crm-text-muted);
	line-height: 1.2;
}

.allocation-decision-sticky__value {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: 25rpx;
	font-weight: 800;
	color: #0f172a;
	line-height: 1.15;
}

.allocation-decision-sticky__item--pending .allocation-decision-sticky__value {
	color: #64748b;
}

.allocation-decision-sticky__meta {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: 18rpx;
	color: #64748b;
	line-height: 1.2;
}

.operation-panel {
	display: flex;
	flex-direction: column;
}

.statement-header-actions {
	display: flex;
	flex-wrap: wrap;
	gap: 12rpx;
	justify-content: flex-end;
}

.header-date-picker {
	display: block;
}

.recent-toggle-row {
	margin-top: 12rpx;
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12rpx;
}

:deep(.summary-card .stat__content) {
	align-items: center;
	gap: 16rpx;
}

:deep(.summary-card .stat__value-wrap) {
	align-items: flex-start;
}

:deep(.summary-card .stat__value) {
	text-align: left;
	font-size: 24px;
}

:deep(.summary-card .stat__icon) {
	margin-left: 12rpx;
}

.overview-grid,
.analysis-grid {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(260rpx, 1fr));
	gap: 12rpx;
}

.overview-grid--identity { grid-template-columns: repeat(5, minmax(0, 1fr)); }
.overview-grid--finance { grid-template-columns: repeat(5, minmax(0, 1fr)); margin-top: 12px; align-items: stretch; }
.overview-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; min-width: 0; }
.statement-theme .overview-pair .overview-item { padding: 14px 10px; }
.overview-pair .money-inline { white-space: normal; flex-wrap: wrap; column-gap: 3px; }
.overview-pair .money-number { overflow-wrap: anywhere; line-height: 1.35; }
.overview-scope { display: flex; flex-wrap: wrap; gap: 4px 20px; margin-top: 10px; }
.overview-grid--supplement { grid-template-columns: repeat(3, minmax(0, 1fr)); margin-top: 12px; }
.overview-review { display: flex; flex-direction: column; gap: 6px; margin-top: 12px; padding: 12px 16px; border-radius: 8px; background: #f8fafc; overflow-wrap: anywhere; }
.overview-review--pending { background: #fffbeb; border: 1px solid #fde68a; }
.overview-review--pending .overview-meta { color: #92400e; }
.overview-item { min-width: 0; overflow-wrap: anywhere; }
.overview-grid--finance .overview-item { padding: 14px 16px; gap: 6px; }
.overview-grid--finance .overview-value { margin-bottom: 2px; }
@media (max-width: 1200px) {
	.overview-grid--identity, .overview-grid--finance, .overview-grid--supplement { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 480px) {
	.overview-grid--finance, .overview-grid--supplement { grid-template-columns: minmax(0, 1fr); }
}

.overview-item,
.analysis-card {
	display: flex;
	flex-direction: column;
	gap: 6rpx;
	padding: 16rpx;
	border: 1rpx solid var(--crm-border);
	border-radius: 12rpx;
	background: #f8fafc;
}

.analysis-card--accent {
	background: #eff6ff;
	border-color: #bfdbfe;
}

.overview-label,
.analysis-card__label {
	font-size: 21rpx;
	color: var(--crm-text-muted);
}

.overview-value,
.analysis-card__value {
	font-size: 26rpx;
	font-weight: 700;
	color: var(--crm-text);
}

.money-inline {
	display: inline-flex;
	align-items: baseline;
	gap: 6rpx;
	white-space: nowrap;
}

.money-symbol {
	font-size: 0.9em;
	line-height: 1;
}

.money-number {
	line-height: 1;
}

.overview-meta {
	font-size: 20rpx;
	color: #64748b;
}

.analysis-card__hint {
	font-size: 21rpx;
	color: var(--crm-text-muted);
}

.analysis-placeholder {
	font-size: 22rpx;
	color: var(--crm-text-muted);
}

.receipt-grid,
.filter-grid,
.flow-grid,
.bottle-compare-grid,
.analysis-filter-grid {
	display: grid;
	grid-template-columns: repeat(2, minmax(0, 1fr));
	gap: 12rpx;
}

.receipt-grid--four {
	grid-template-columns: repeat(4, minmax(0, 1fr));
}

.grid-span-4 {
	grid-column: 1 / -1;
}

.grid-span-2 {
	grid-column: 1 / -1;
}

.filter-grid {
	grid-template-columns: repeat(3, minmax(0, 1fr));
	align-items: end;
}

.analysis-filter-grid {
	grid-template-columns: repeat(3, minmax(0, 1fr));
	align-items: end;
	margin-bottom: 12rpx;
}

.flow-grid {
	grid-template-columns: repeat(4, minmax(0, 1fr));
	align-items: end;
}

.flow-grid__note {
	grid-column: span 3;
}

.section-actions {
	display: flex;
	align-items: center;
	gap: 12rpx;
}

.picker-block {
	display: block;
	width: 100%;
}

.formula-hint,
.section-hint,
.preview-empty,
.row-detail {
	font-size: 22rpx;
	color: var(--crm-text-muted);
}

.formula-hint {
	display: block;
	margin-top: 12rpx;
}

.section-hint--warning {
	color: #b45309;
	font-weight: 600;
}

.row-detail--source {
	color: #0f766e;
	font-weight: 700;
}

.row-detail--alloc-scope {
	color: #0f766e;
	font-weight: 600;
}

.receipt-history-item {
	padding: 16rpx 18rpx;
	gap: 8rpx;
}

.receipt-history-item :deep(.item__main) {
	gap: 16rpx;
}

.receipt-history-item :deep(.item__icon-wrapper) {
	width: 64rpx;
	height: 64rpx;
}

.receipt-history-item :deep(.item__icon-wrapper .app-icon) {
	width: 34rpx;
	height: 34rpx;
}

.receipt-history-item :deep(.item__title) {
	font-size: 25rpx;
	line-height: 1.25;
}

.receipt-history-item :deep(.item__subtitle) {
	font-size: 21rpx;
	line-height: 1.25;
}

.receipt-history-item :deep(.item__right) {
	gap: 4rpx;
}

.receipt-history-item :deep(.item__meta) {
	margin-top: 4rpx;
	gap: 0;
}

.receipt-history-item :deep(.item__footer) {
	margin-top: 0;
	gap: 8rpx;
}

.receipt-history-meta {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 4rpx 12rpx;
	min-width: 0;
}

.receipt-history-meta .row-detail {
	font-size: 20rpx;
	line-height: 1.3;
}

.preview-box {
	margin-top: 12rpx;
	padding: 12rpx;
	border-radius: 12rpx;
	background: #f8fafc;
	border: 1rpx solid #e2e8f0;
	display: flex;
	flex-direction: column;
	gap: 10rpx;
}

.preview-summary {
	display: flex;
	flex-wrap: wrap;
	gap: 12rpx;
	font-size: 22rpx;
	color: #334155;
}

.preview-note {
	font-size: 22rpx;
	color: #475569;
}

.checked-target-box {
	margin-top: 12rpx;
	padding: 12rpx;
	border-radius: 12rpx;
	background: #f8fafc;
	border: 1rpx solid #e2e8f0;
	display: flex;
	flex-direction: column;
	gap: 10rpx;
}

.checked-target-head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12rpx;
	font-size: 22rpx;
	color: #334155;
}

.checked-target-head__actions {
	display: flex;
	align-items: center;
	justify-content: flex-end;
	gap: 12rpx;
	flex-wrap: wrap;
}

.checked-target-list {
	display: flex;
	flex-direction: column;
	gap: 8rpx;
}

.checked-target-item {
	display: flex;
	align-items: center;
	gap: 10rpx;
	padding: 8rpx 10rpx;
	border-radius: 10rpx;
	border: 1rpx solid #dbe7ff;
	background: #ffffff;
}

.checked-target-item__body {
	display: flex;
	flex-direction: column;
	gap: 4rpx;
	min-width: 0;
	flex: 1;
}

.checked-target-item__title-row {
	display: flex;
	align-items: center;
	justify-content: flex-start;
	gap: 56rpx;
	min-width: 0;
}

.checked-target-item__title {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: 22rpx;
	font-weight: 700;
	color: #0f172a;
}

.checked-target-item__debt {
	flex: 0 0 auto;
	font-size: 22rpx;
	font-weight: 800;
	color: #dc2626;
}

.checked-target-item__meta {
	font-size: 20rpx;
	color: #64748b;
}

.alloc-list {
	display: flex;
	flex-direction: column;
	gap: 8rpx;
}

.alloc-row {
	display: flex;
	flex-direction: column;
	gap: 8rpx;
	padding: 10rpx 0;
	border-bottom: 1rpx solid #e2e8f0;
}

.alloc-row:last-child {
	border-bottom: none;
}

.alloc-row__top,
.alloc-row__bottom {
	display: flex;
	align-items: center;
	gap: 16rpx;
	min-width: 0;
}

.alloc-row__top {
	justify-content: flex-start;
}

.alloc-row__bottom {
	justify-content: space-between;
}

.alloc-row__title {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: 22rpx;
	font-weight: 700;
	color: #0f172a;
}

.alloc-row__debt {
	flex: 0 0 auto;
	font-size: 22rpx;
	font-weight: 700;
	color: #0f172a;
}

.alloc-row__meta {
	font-size: 20rpx;
	color: #64748b;
}

.alloc-row__amount {
	display: grid;
	grid-template-columns: auto minmax(160rpx, 280rpx);
	align-items: center;
	gap: 10rpx;
}

.alloc-row__amount-label {
	font-size: 20rpx;
	color: #64748b;
}

.mini-amounts {
	display: flex;
	flex-direction: column;
	align-items: flex-end;
	gap: 4rpx;
	font-size: 21rpx;
	color: #0f172a;
}

.mini-amounts--left {
	align-items: flex-start;
}

.mini-amounts--receipt-compact {
	display: grid;
	grid-template-columns: repeat(2, max-content);
	align-items: center;
	justify-items: end;
	gap: 3rpx 14rpx;
	font-size: 20rpx;
	line-height: 1.2;
}

.mini-amounts__warning {
	color: #b45309;
	font-weight: 700;
}

.mini-amounts__offset {
	color: #b45309;
	font-weight: 700;
}

.mini-amounts__offset-target {
	color: #92400e;
	font-weight: 700;
}

.mini-amounts__receipt-allocation {
	color: #1d4ed8;
	font-weight: 700;
}

.mini-amounts__rounding {
	color: #0f766e;
	font-weight: 700;
}

.mini-amounts__receipt-rounding {
	color: #0f766e;
	font-weight: 700;
}

.mini-amounts__remaining {
	color: #b45309;
	font-weight: 700;
}

.mini-amounts__posted {
	color: #1d4ed8;
	font-weight: 700;
}

.mini-amounts__movement {
	color: #475569;
}

.mini-amounts__delivery {
	color: #0f766e;
	font-weight: 700;
}

.mini-amounts__detail {
	color: #475569;
	max-width: 720rpx;
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
}

.mini-amounts__deposit-detail {
	color: #64748b;
	max-width: 720rpx;
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
}

.row-actions {
	display: flex;
	flex-wrap: wrap;
	gap: 10rpx;
	justify-content: flex-end;
}

.statement-sale-row--located {
	border-color: #f59e0b;
	background: #fffbeb;
	box-shadow: 0 0 0 2rpx rgba(245, 158, 11, 0.16);
}

.row-detail-grid {
	display: flex;
	flex-wrap: wrap;
	gap: 12rpx;
	font-size: 22rpx;
	color: var(--crm-text-muted);
}

.pager-row {
	margin-top: 12rpx;
	display: flex;
	justify-content: flex-end;
	gap: 12rpx;
}

@media (max-width: 760px) {
	.operation-summary-strip {
		grid-template-columns: repeat(2, minmax(0, 1fr));
	}

	.allocation-decision-sticky {
		padding: 12rpx;
	}

	.allocation-decision-sticky__head {
		align-items: flex-start;
		flex-wrap: wrap;
	}

	.allocation-decision-sticky__title {
		white-space: normal;
	}

	.allocation-decision-sticky__items {
		display: flex;
		overflow-x: auto;
		padding-bottom: 2rpx;
	}

	.allocation-decision-sticky__item {
		flex: 0 0 230rpx;
	}

	.receipt-grid,
	.filter-grid,
	.flow-grid,
	.bottle-compare-grid,
	.analysis-filter-grid {
		grid-template-columns: 1fr;
	}

	.flow-grid__note {
		grid-column: auto;
	}

	.alloc-row {
		gap: 8rpx;
	}

	.checked-target-item__title-row,
	.alloc-row__top,
	.alloc-row__bottom {
		align-items: flex-start;
		flex-direction: column;
		gap: 6rpx;
	}

	.checked-target-item__title,
	.alloc-row__title {
		white-space: normal;
	}

	.checked-target-item__debt,
	.alloc-row__debt {
		font-size: 21rpx;
	}

	.alloc-row__amount {
		width: 100%;
		grid-template-columns: minmax(0, 1fr);
		gap: 6rpx;
	}

	.receipt-history-item :deep(.item__row) {
		align-items: flex-start;
		flex-direction: column;
		gap: 8rpx;
	}

	.receipt-history-item :deep(.item__right) {
		align-items: flex-start;
	}

	.mini-amounts--receipt-compact {
		justify-items: start;
	}

	.section-actions {
		flex-direction: column;
		align-items: flex-start;
	}

	.statement-header-actions {
		justify-content: flex-start;
	}

	.recent-toggle-row {
		flex-direction: column;
		align-items: flex-start;
	}

	.receipt-grid--four {
		grid-template-columns: repeat(2, minmax(0, 1fr));
	}

	.receipt-grid--four .grid-span-4 {
		grid-column: 1 / -1;
	}
}

@media (max-width: 420px) {
	.operation-summary-strip {
		grid-template-columns: 1fr;
	}

	.allocation-decision-sticky__item {
		flex-basis: 260rpx;
	}

	.receipt-grid--four {
		grid-template-columns: 1fr;
	}
}

/* This page shares the refund form's visual language; other pages are unchanged. */
.statement-theme {
 --crm-border:#e2e7ee;
 --crm-radius-sm:6px;
 --crm-text:#263445;
 --crm-text-muted:#64748b;
}
.statement-theme :deep(.card), .statement-theme :deep(.section) { border-radius:10px; border-color:#e2e7ee; }
.statement-theme :deep(.card__header), .statement-theme :deep(.section__header) { background:#fff; padding:16px 20px; border-bottom:1px solid #edf0f4; }
.statement-theme :deep(.card__title), .statement-theme :deep(.section__title) { font-size:15px; color:#243247; font-weight:600; }
.statement-theme :deep(.section__body), .statement-theme :deep(.card__body) { padding:20px; }
.statement-theme :deep(.btn) { margin:0; flex:none; height:36px; padding:0 16px; border-radius:6px; font-size:13px; }
.statement-theme :deep(.btn--md) { height:40px; }
.statement-theme :deep(.field) { gap:7px; }
.statement-theme :deep(.field__label) { font-size:12px; line-height:18px; color:#64748b; }
.statement-theme :deep(.field__control) { box-sizing:border-box; height:40px; min-height:40px; padding:0 12px; border:1px solid #d7dfe8; border-radius:6px; }
.statement-theme :deep(.field__input) { font-size:14px; }
.statement-theme :deep(.deposit-form) { padding:22px; gap:20px; border-radius:10px; }
.statement-theme :deep(.deposit-grid) { gap:18px 20px; }
.statement-theme :deep(.deposit-hint), .statement-theme :deep(.deposit-preview), .statement-theme :deep(.deposit-summary-item) { font-size:13px; }
.statement-theme :deep(.deposit-summary-item), .statement-theme .overview-item, .statement-theme .analysis-card { background:#f8fafc; border:1px solid #e7ecf2; border-radius:8px; padding:14px 16px; }
.statement-theme .overview-label, .statement-theme .analysis-card__label { font-size:12px; color:#64748b; }
.statement-theme .overview-value { color:#243247; }
.statement-theme .receipt-grid, .statement-theme .flow-grid, .statement-theme .filter-grid { gap:18px 20px; }
.statement-theme .section-hint, .statement-theme .row-detail { font-size:13px; line-height:1.6; color:#64748b; }
.statement-theme .preview-box, .statement-theme .checked-target-box { border-radius:8px; border-color:#e7ecf2; }
.statement-theme :deep(.item) { border-color:#e7ecf2; border-radius:8px; }
@media(max-width:720px) {
 .statement-theme :deep(.section__body), .statement-theme :deep(.card__body) { padding:12px; }
 .statement-theme :deep(.deposit-form) { padding:16px; }
 .statement-theme .receipt-grid, .statement-theme .flow-grid, .statement-theme .filter-grid { gap:14px 12px; }
}

/* Dates are fields; the query action keeps its natural width. */
.statement-theme .analysis-filter-grid { grid-template-columns:minmax(180px,240px) minmax(180px,240px) max-content; justify-content:start; gap:12px; margin-top:14px; margin-bottom:14px; }
.statement-theme .analysis-filter-grid :deep(.btn) { height:40px; justify-self:start; }
@media(max-width:640px) { .statement-theme .analysis-filter-grid { grid-template-columns:repeat(2,minmax(0,1fr)); } .statement-theme .analysis-filter-grid :deep(.btn) { grid-column:1 / -1; } }
@media(max-width:380px) { .statement-theme .analysis-filter-grid { grid-template-columns:minmax(0,1fr); } }
@media (max-width: 760px) {
 .statement-theme :deep(.section__header) { flex-wrap:wrap; gap:10px; }
 .statement-theme :deep(.section__actions) { max-width:100%; }
 .section-actions { flex-direction:row; flex-wrap:wrap; gap:6px; }
 .operation-summary-strip { grid-template-columns:repeat(2,minmax(0,1fr)); }
}

/* Keep the title's own row when the action group needs to wrap. */
.statement-theme :deep(.header__top) { flex-wrap:wrap; }
.statement-theme :deep(.header__icon-box) { flex-shrink:0; }
.statement-theme :deep(.header__content) { min-width:180px; }
.statement-theme :deep(.header__actions) { min-width:0; max-width:100%; }
.record-document { display:flex; flex-direction:column; align-items:flex-start; gap:6px; }
.record-reference { color:#64748b; font-size:12px; font-weight:400; line-height:1.5; overflow-wrap:anywhere; user-select:text; }
.record-type { display:inline-block; padding:3px 8px; border-radius:5px; background:#edf3fa; color:#516780; font-size:12px; }
.record-table :deep(.tag) { display:inline-flex; border-radius:5px; padding:3px 8px; }
.record-balance { font-weight:600; }
.record-balance--due { color:#b45309; }
@media (max-width:1100px) {
 .statement-theme :deep(.header__actions) { flex:1 0 100%; }
 .statement-header-actions { width:100%; justify-content:flex-start; }
}
@media (max-width:600px) {
 .statement-theme :deep(.header__top) { gap:12px; }
 .statement-theme :deep(.header__content) { min-width:0; }
 .statement-theme :deep(.header__label) { overflow-wrap:anywhere; }
 .statement-header-actions { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px; }
 .statement-header-actions :deep(.btn) { width:100%; box-sizing:border-box; }
}

/* Reserve a screen of content so short forms cannot clamp the page scroll. */
.operation-content { min-height:calc(100vh - 260px); overflow-anchor:none; }
.operation-section :deep(.section__actions) { min-height:36px; }
.operation-tabs-scroll :deep(.tab-label) { font-weight:600; }
.operation-tabs-scroll :deep(.tab-item) { transition:color .15s ease; }
@media(max-width:760px) {
 .operation-section :deep(.section__header) { display:grid; grid-template-columns:minmax(0,1fr); }
 .operation-section :deep(.section__actions) { min-height:78px; align-items:flex-start; }
}

/* H5 mobile layout; keep desktop and native layouts intact. */
/* #ifdef H5 */
@media (max-width: 767px) {
 .flow-grid__note { grid-column:1 / -1; }
 .analysis-filter-grid, .bottle-compare-grid, .deposit-grid, .filter-grid, .flow-grid, .receipt-grid, .receipt-grid--four { grid-template-columns:minmax(0,1fr); min-width:0; }
 .summary-row { grid-template-columns:repeat(2,minmax(0,1fr)); gap:12px; min-width:0; }
 .pager-row, .row-actions, .section-actions { flex-wrap:wrap; min-width:0; max-width:100%; gap:8px; }
}
/* #endif */

/* #ifdef H5 */
@media (max-width:767px) {
 .statement-theme .analysis-filter-grid, .statement-theme .receipt-grid, .statement-theme .flow-grid, .statement-theme .filter-grid { grid-template-columns:minmax(0,1fr); }
 .statement-theme :deep(.btn) { height:auto; min-height:44px; font-size:14px; padding:10px 12px; }
 .statement-theme :deep(.field__control) { height:44px; min-height:44px; }
 .statement-theme :deep(.field__input) { font-size:16px; }
 .statement-theme :deep(.field__label) { font-size:14px; }
 .statement-theme :deep(.header__content) { min-width:0; }
 .overview-grid--identity, .overview-grid--finance, .overview-grid--supplement, .overview-pair { grid-template-columns:minmax(0,1fr); }
 .allocation-decision-sticky__items { grid-template-columns:repeat(2,minmax(0,1fr)); }
 .mini-amounts--receipt-compact { grid-template-columns:minmax(0,1fr); justify-items:start; }
 .workspace-nav { position:static; }
 .workspace-tabs { flex-wrap:nowrap; overflow-x:auto; }
 .workspace-tab { flex:0 0 auto; min-height:44px; }
 .statement-header-actions { display:flex; flex-wrap:wrap; }
 .statement-header-actions :deep(.btn) { width:auto; }
 .operation-section :deep(.section__actions) { min-height:0; }
 .statement-theme :deep(.section__header) { padding:12px; }
 .statement-theme :deep(.section__body) { padding:12px; }
}
/* #endif */
</style>
