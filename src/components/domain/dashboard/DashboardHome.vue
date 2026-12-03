<template>
	<AppPage hideNav :bodyPadding="false">
		<view class="dashboard">
			<view
				v-if="navDrawerOpen"
				class="sidebar-backdrop"
				@click="closeNavDrawer({ restoreFocus: true })"
			></view>

			<view
				id="dashboard-sidebar"
				role="navigation"
				class="dashboard__sidebar"
				:class="{ 'dashboard__sidebar--open': navDrawerOpen }"
				:aria-hidden="drawerHidden ? 'true' : undefined"
				:inert="drawerHidden || undefined"
				aria-label="功能导航"
			>
				<view class="sidebar-menu">
					<view class="brand-row">
						<view class="brand">
							<view class="brand__icon">
								<AppIcon name="home" size="32rpx" />
							</view>
							<view class="brand__text">
								<text class="brand__name">新拓能源</text>
							</view>
						</view>
						<view
							id="dashboard-drawer-close"
							role="button"
							:tabindex="drawerHidden ? -1 : 0"
							aria-label="关闭功能导航"
							class="drawer-close"
							@click="closeNavDrawer({ restoreFocus: true })"
							@keydown="onActivateKey($event, closeNavDrawer, { restoreFocus: true })"
						>
							<text>×</text>
						</view>
					</view>

					<view v-for="group in navGroups" :key="group.key" class="nav-group">
						<text class="nav-title">{{ group.title }}</text>
						<view
							v-for="item in group.items"
							:key="item.url"
							role="button"
							:tabindex="drawerHidden ? -1 : 0"
							class="nav-item"
							:class="{ 'nav-item--active': item.url === '/pages/index/index' }"
							:aria-current="item.url === '/pages/index/index' ? 'page' : undefined"
							@click="selectNavItem(item)"
							@keydown="onActivateKey($event, selectNavItem, item)"
						>
							<AppIcon :name="item.icon" size="24rpx" />
							<text class="nav-item__label">{{ item.label }}</text>
						</view>
					</view>
				</view>
			</view>

			<view class="dashboard__main">
				<view class="dashboard__topbar">
					<view class="topbar-left">
						<view
							id="dashboard-drawer-trigger"
							role="button"
							tabindex="0"
							class="drawer-trigger"
							:aria-expanded="navDrawerOpen"
							aria-controls="dashboard-sidebar"
							aria-label="打开功能导航"
							@click="toggleNavDrawer"
							@keydown="onActivateKey($event, toggleNavDrawer)"
						>
							<AppIcon name="list" size="26rpx" />
							<text>导航</text>
						</view>
						<view class="topbar-title-wrap">
							<text class="breadcrumb">新拓能源 / 工作台</text>
							<text class="page-title">工作台</text>
						</view>
					</view>
					<view class="topbar-right">
						<CustomerDirectorySwitch v-if="isDirectoryAdmin" :key="authRevision" :activation="boilerActivation" />
						<AppButton
							size="sm"
							kind="ghost"
							:disabled="quickLoading"
							@click="refreshAllDashboard"
						>
							{{ quickLoading ? '刷新中…' : '刷新' }}
						</AppButton>
						<view class="session-chip">
							<text class="session-chip__name">{{ currentUsername }}</text>
							<text class="session-chip__role">{{ currentRoleLabel }}</text>
						</view>
						<AppButton size="sm" kind="outline" @click="onLogout">退出登录</AppButton>
					</view>
				</view>

				<view v-if="dashboardIssue" class="dashboard-alert" role="alert">
					<text class="dashboard-alert__text">
						{{ dashboardIssue }}{{ quickLoaded ? '；以下保留上次成功读取结果。' : '；运营指标尚未更新。' }}
					</text>
					<AppButton size="sm" kind="outline" :disabled="quickLoading" @click="refreshQuickStatus">
						重试
					</AppButton>
				</view>

				<view class="dashboard__workspace">
					<view v-if="canViewTank || canViewBoiler || quickActions.length" class="workspace-field">
						<view v-if="canViewTank" class="rail-card tank-card area-tank">
							<view class="tank-card__head">
								<text class="rail-title">储罐监控</text>
								<text :class="['tank-status', tankCardState.statusClass]">{{ tankCardState.statusLabel }}</text>
							</view>
							<view class="tank-card__body">
								<view class="tank-gauge">
									<view class="tank-gauge__shell">
										<view class="tank-gauge__fill" :style="{ height: tankCardState.fillHeight }"></view>
										<text class="tank-gauge__percent">{{ tankCardState.percentText }}</text>
									</view>
									<view class="tank-gauge__legs">
										<view></view>
										<view></view>
									</view>
									<text class="tank-gauge__label">PLC 原始比例</text>
								</view>
								<view class="tank-metrics">
									<view class="tank-kpi-strip">
										<view class="tank-metric tank-metric--primary">
											<text class="tank-metric__label">修正液位</text>
											<text class="tank-metric__value">{{ tankLevelText }}</text>
										</view>
										<view class="tank-metric-pair">
											<view class="tank-metric">
												<text class="tank-metric__label">估算储罐重量</text>
												<text class="tank-metric__value">{{ tankWeightText }}</text>
											</view>
											<view class="tank-metric">
												<text class="tank-metric__label">储罐压力</text>
												<text class="tank-metric__value">{{ tankCardState.pressureText }}</text>
											</view>
										</view>
									</view>
									<view class="tank-meta">
										<text>{{ tankCardState.sampledAtText }}</text>
										<text :class="{ 'tank-meta__warn': tankCardState.isStale || Boolean(tankIssue) }">{{ tankCardState.messageText }}</text>
									</view>
								</view>
							</view>
							<view v-if="tankIssue || tankCardState.isStale" class="tank-card__actions">
								<AppButton size="sm" kind="outline" :disabled="quickLoading" @click="refreshQuickStatus({ telemetryOnly: true })">
									重试采样
								</AppButton>
							</view>
						</view>

						<view v-if="canViewBoiler" class="workspace-section area-boiler">
							<BoilerGasCard
								:key="authRevision"
								ref="boilerRef"
								:activation="boilerActivation"
								@ledger="go('/pages/boiler/ledger')"
							/>
						</view>

						<view v-if="quickActions.length" class="workspace-section area-actions">
							<view class="section-head">
								<text class="section-head__title">高频工作入口</text>
								<text class="section-head__hint">{{ currentRoleLabel }}常用</text>
							</view>
							<view class="quick-grid">
								<view
									v-for="action in quickActions"
									:key="action.key"
									role="button"
									tabindex="0"
									class="quick-tile"
									@click="openQuickAction(action)"
									@keydown="onActivateKey($event, openQuickAction, action)"
								>
									<view class="quick-tile__icon" :class="action.tone">
										<AppIcon :name="action.icon" color="#fff" size="28rpx" />
									</view>
									<text class="quick-tile__label">{{ action.label }}</text>
								</view>
							</view>
						</view>
					</view>

					<view v-if="hasKpiCards || showBrief" class="workspace-office">
						<view v-if="hasKpiCards" class="workspace-section area-kpi">
							<view class="kpi-row">
								<AppStatCard
									v-if="canViewAnomaly"
									class="kpi-card"
									label="异常监控"
									:value="stats.anomaly"
									hint="全站待处理"
									icon="alert"
									:delta="kpiDelta.anomaly"
									:trend="kpiTrend.anomaly"
									:clickable="true"
									@click="go('/pages/bottle/anomaly')"
								/>
								<AppStatCard
									v-if="canViewInspection"
									class="kpi-card"
									label="检验到期提醒"
									:value="stats.inspectionDue"
									:hint="inspectionDueHint"
									icon="calendar"
									:delta="kpiDelta.inspectionDue"
									:clickable="true"
									@click="goAllInspectionDue"
								/>
								<AppStatCard
									v-if="canViewBottles"
									class="kpi-card"
									label="在户资产"
									:value="stats.atCustomer"
									hint="瓶"
									icon="user"
									:delta="kpiDelta.atCustomer"
									:trend="kpiTrend.atCustomer"
									:clickable="false"
								/>
								<AppStatCard
									v-if="canViewBottles"
									class="kpi-card"
									label="在站库存"
									:value="stats.inStation"
									hint="瓶"
									icon="bottle"
									:delta="kpiDelta.inStation"
									:trend="kpiTrend.inStation"
									:clickable="false"
								/>
							</view>

							<view v-if="canViewInspection" class="inspection-chips" aria-label="检验分项入口">
								<text class="inspection-chips__label">检验分项（已过期或60天内到期）：</text>
								<view
									role="button"
									tabindex="0"
									class="inspection-chip"
									@click="goInspectionDue('bottle')"
									@keydown="onActivateKey($event, goInspectionDue, 'bottle')"
								>
									<text class="inspection-chip__name">瓶检</text>
									<text class="inspection-chip__count">{{ formatInspectionDueCount(inspectionDue.bottle) }}</text>
								</view>
								<view
									role="button"
									tabindex="0"
									class="inspection-chip"
									@click="goInspectionDue('gauge')"
									@keydown="onActivateKey($event, goInspectionDue, 'gauge')"
								>
									<text class="inspection-chip__name">表检</text>
									<text class="inspection-chip__count">{{ formatInspectionDueCount(inspectionDue.gauge) }}</text>
								</view>
								<view
									role="button"
									tabindex="0"
									class="inspection-chip"
									@click="goInspectionDue('valve')"
									@keydown="onActivateKey($event, goInspectionDue, 'valve')"
								>
									<text class="inspection-chip__name">阀检</text>
									<text class="inspection-chip__count">{{ formatInspectionDueCount(inspectionDue.valve) }}</text>
								</view>
							</view>
						</view>

						<view v-if="canViewAnomaly || canViewInspection" class="rail-card area-todo">
							<text class="rail-title">今日待办</text>
							<view class="todo-list">
								<view
									v-if="canViewAnomaly"
									role="button"
									tabindex="0"
									class="todo-item"
									@click="go('/pages/bottle/anomaly')"
									@keydown="onActivateKey($event, go, '/pages/bottle/anomaly')"
								>
									<view class="todo-dot bg-alert"></view>
									<text class="todo-text">异常待处理</text>
									<text class="todo-count">{{ stats.anomaly }}</text>
								</view>
								<view
									v-if="canViewInspection"
									role="button"
									tabindex="0"
									class="todo-item"
									@click="goAllInspectionDue"
									@keydown="onActivateKey($event, goAllInspectionDue)"
								>
									<view class="todo-dot bg-asset"></view>
									<text class="todo-text">全部到期待检（按瓶/全项）</text>
									<text class="todo-count">{{ stats.inspectionDue }}</text>
								</view>
								<view
									v-if="canViewInspection"
									role="button"
									tabindex="0"
									class="todo-item"
									@click="goInspectionDue('bottle')"
									@keydown="onActivateKey($event, goInspectionDue, 'bottle')"
								>
									<view class="todo-dot bg-asset"></view>
									<text class="todo-text">瓶检到期</text>
									<text class="todo-count">{{ formatInspectionDueCount(inspectionDue.bottle) }}</text>
								</view>
								<view
									v-if="canViewInspection"
									role="button"
									tabindex="0"
									class="todo-item"
									@click="goInspectionDue('gauge')"
									@keydown="onActivateKey($event, goInspectionDue, 'gauge')"
								>
									<view class="todo-dot bg-asset"></view>
									<text class="todo-text">表检到期</text>
									<text class="todo-count">{{ formatInspectionDueCount(inspectionDue.gauge) }}</text>
								</view>
								<view
									v-if="canViewInspection"
									role="button"
									tabindex="0"
									class="todo-item"
									@click="goInspectionDue('valve')"
									@keydown="onActivateKey($event, goInspectionDue, 'valve')"
								>
									<view class="todo-dot bg-asset"></view>
									<text class="todo-text">阀检到期</text>
									<text class="todo-count">{{ formatInspectionDueCount(inspectionDue.valve) }}</text>
								</view>
							</view>
						</view>

						<view v-if="showBrief" class="workspace-section area-brief">
							<OperatingBrief
								:key="authRevision"
								ref="briefRef"
								:can-view="canView"
								@navigate="go"
							/>
						</view>
					</view>
				</view>
			</view>
		</view>
	</AppPage>
</template>

<script setup>
import BoilerGasCard from '@/components/domain/boiler/BoilerGasCard.vue'
import { onShow, onHide } from '@dcloudio/uni-app'
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import AppPage from '@/components/base/AppPage.vue'
import AppStatCard from '@/components/base/AppStatCard.vue'
import AppIcon from '@/components/base/AppIcon.vue'
import AppButton from '@/components/base/AppButton.vue'
import OperatingBrief from './OperatingBrief.vue'
import CustomerDirectorySwitch from './CustomerDirectorySwitch.vue'
import { useAuthGuard } from '@/composables/useAuthGuard'
import { getDashboardSummaryV1 } from '@/services/dashboard'
import { mapTankDisplay } from '@/services/mappers/tankDisplay'
import { deriveTankCardState } from '@/services/mappers/tankCardState'
import { friendlyDashboardError } from '@/services/mappers/dashboardError'
import { buildDashboardNavGroups, buildRoleQuickActions } from '@/services/dashboardNavigation'
import { clearAuth, getUser, onAuthChange } from '@/services/auth'
import { goLogin } from '@/services/navigation'
import { normalizeRoleTemplate } from '@/services/pageAclRegistry'

const { requireLogin, canPageAction, canViewPage } = useAuthGuard()
requireLogin()
const currentUser = ref(getUser() || null)
const authRevision = ref(0)
const navDrawerOpen = ref(false)
const DRAWER_MAX_WIDTH = 1199
const isCompactViewport = ref(typeof window !== 'undefined' ? window.innerWidth <= DRAWER_MAX_WIDTH : false)
const drawerHidden = computed(() => isCompactViewport.value && !navDrawerOpen.value)
const briefRef = ref(null)
const boilerRef = ref(null)

const stats = reactive({
	anomaly: '-',
	inspectionDue: '-',
	atCustomer: '-',
	inStation: '-'
})

const inspectionDueHint = ref('项')

const kpiDelta = reactive({
	anomaly: '',
	inspectionDue: '',
	atCustomer: '',
	inStation: ''
})

const kpiTrend = reactive({
	anomaly: '',
	inspectionDue: '',
	atCustomer: '',
	inStation: ''
})

const inspectionDue = reactive({
	bottle: null,
	gauge: null,
	valve: null
})

const tankTelemetry = reactive({
	levelKpa: null,
	correctedLevelKpa: null,
	levelM: null,
	levelPercent: null,
	pressureMpa: null,
	lngWeightT: null,
	estimatedWeightT: null,
	estimateVersion: '',
	estimateStatus: 'unavailable',
	displayStatus: '',
	sourceSampledAt: null,
	status: 'empty',
	sampledAt: null,
	updatedAt: null,
	message: ''
})

const QUICK_REFRESH_MS = 15000
const KPI_REFRESH_MS = 90000
const STALE_TICK_MS = 5000
let quickTimer = null
let staleTickTimer = null
let pageVisible = false
let quickPolling = false
let quickRevision = 0
let lastFullAttempt = 0
let disposed = false
let stopAuthWatch = null

const quickLoading = ref(false)
const quickLoaded = ref(false)
const dashboardIssue = ref('')
const tankIssue = ref('')
const nowMs = ref(Date.now())

const normalizedRole = computed(() =>
	normalizeRoleTemplate(currentUser.value?.role_template || currentUser.value?.role || 'user')
)

const isDirectoryAdmin = computed(() => normalizedRole.value === 'superadmin' || currentUser.value?.role === 'superadmin')

const currentUsername = computed(() =>
	String(currentUser.value?.nickname || currentUser.value?.username || '当前账号')
)
const currentRoleLabel = computed(() => {
	const role = normalizedRole.value
	if (role === 'superadmin') return '超级管理员'
	if (role === 'admin') return '管理员'
	if (role === 'finance') return '财务'
	if (role === 'pda_operator') return 'PDA 操作员'
	if (role === 'safety_inspector') return '安全巡检员'
	return '普通用户'
})

function canView(pagePath) {
	void authRevision.value
	return Boolean(currentUser.value) && canViewPage(pagePath)
}

function canAction(pagePath, action) {
	void authRevision.value
	return Boolean(currentUser.value) && canPageAction(pagePath, action)
}

const canViewAnomaly = computed(() => canView('/pages/bottle/anomaly'))
const canViewInspection = computed(() => canView('/pages/bottle/inspection'))
const canViewBottles = computed(() => canView('/pages/bottle/list'))
const canViewTank = computed(() => canView('/pages/gas-in/list'))
const canViewBoiler = computed(() => canView('/pages/boiler/ledger'))
const hasKpiCards = computed(() => canViewAnomaly.value || canViewInspection.value || canViewBottles.value)
const hasQuickPermission = computed(() =>
	canViewAnomaly.value || canViewInspection.value || canViewBottles.value || canViewTank.value
)
const showBrief = computed(() =>
	canView('/pages/sale/list') ||
	canView('/pages/cashier/receipt-intake') ||
	canView('/pages/filling/list') ||
	canView('/pages/customer/list') ||
	(canView('/pages/gas-in/list') && canView('/pages/filling/list'))
)

const navGroups = computed(() => buildDashboardNavGroups({ canView }))
const quickActions = computed(() =>
	buildRoleQuickActions({
		role: normalizedRole.value,
		canView,
		canAction
	})
)

const tankCardState = computed(() =>
	deriveTankCardState(tankTelemetry, {
		now: nowMs.value,
		quickLoading: quickLoading.value,
		quickLoaded: quickLoaded.value,
		quickError: tankIssue.value
	})
)
const tankLevelText = computed(() => formatTankValue(tankTelemetry.correctedLevelKpa, 'kPa'))
const tankWeightText = computed(() => formatTankValue(tankTelemetry.estimatedWeightT, '吨', 3))

function formatNumber(value) {
	if (value == null || value === '') return '-'
	const num = Number(value)
	if (!Number.isFinite(num)) return '-'
	return Math.round(num).toLocaleString('zh-CN')
}

function formatTankValue(value, unit, digits = 2) {
	const num = Number(value)
	if (value == null || value === '' || !Number.isFinite(num)) return `-- ${unit}`
	return `${num.toFixed(digits)} ${unit}`
}

function normalizeTankStatus(value) {
	const text = String(value || '').trim()
	if (text === 'online' || text === 'stale' || text === 'error' || text === 'empty') return text
	return 'empty'
}

function applyTankTelemetry(raw) {
	const input = raw && typeof raw === 'object' ? raw : {}
	const tank = typeof mapTankDisplay === 'function' ? mapTankDisplay(input) : input
	const toNullableNumber = (value) => {
		if (value == null || value === '') return null
		const num = Number(value)
		return Number.isFinite(num) ? num : null
	}
	tankTelemetry.levelKpa = toNullableNumber(tank.level_kpa ?? tank.levelKpa)
	tankTelemetry.correctedLevelKpa = toNullableNumber(tank.corrected_level_kpa)
	tankTelemetry.levelM = toNullableNumber(tank.level_m ?? tank.levelM)
	tankTelemetry.levelPercent = toNullableNumber(tank.level_percent ?? tank.levelPercent)
	tankTelemetry.pressureMpa = toNullableNumber(tank.pressure_mpa ?? tank.pressureMpa)
	tankTelemetry.lngWeightT = toNullableNumber(tank.lng_weight_t ?? tank.lngWeightT)
	tankTelemetry.estimatedWeightT = toNullableNumber(tank.estimated_weight_t)
	tankTelemetry.estimateVersion = String(tank.estimate_version || '')
	tankTelemetry.estimateStatus = String(tank.estimate_status || 'unavailable')
	tankTelemetry.displayStatus = String(tank.display_status || '')
	tankTelemetry.sourceSampledAt = toNullableNumber(tank.source_sampled_at ?? tank.sourceSampledAt)
	tankTelemetry.status = normalizeTankStatus(tank.status)
	tankTelemetry.sampledAt = toNullableNumber(tank.sampled_at ?? tank.sampledAt)
	tankTelemetry.updatedAt = toNullableNumber(tank.updated_at ?? tank.updatedAt)
	tankTelemetry.message = String(tank.message || '').trim()
}

function applyQuickStatus(data) {
	const kpi = data.kpi || {}
	stats.anomaly = formatNumber(kpi.anomaly_open)
	stats.atCustomer = formatNumber(kpi.at_customer)
	stats.inStation = formatNumber(kpi.in_station)

	const dueData = data.inspection_due || null
	if (dueData) {
		const dueTotal = dueData.total || {}
		const itemTotal = formatNumber(dueTotal.total)
		const breakdown = formatInspectionDueCount(dueTotal)
		const bottleStats = dueData.bottles
		if (bottleStats?.total != null && formatNumber(bottleStats.total) !== '-') {
			inspectionDueHint.value = '瓶'
			stats.inspectionDue = formatNumber(bottleStats.total)
			kpiDelta.inspectionDue = `${itemTotal}项 · ${breakdown}`
		} else {
			inspectionDueHint.value = '项'
			stats.inspectionDue = itemTotal
			kpiDelta.inspectionDue = breakdown
		}
		inspectionDue.bottle = dueData.bottle
		inspectionDue.gauge = dueData.gauge
		inspectionDue.valve = dueData.valve
	} else {
		stats.inspectionDue = '-'
		inspectionDueHint.value = '项'
		kpiDelta.inspectionDue = ''
		inspectionDue.bottle = null
		inspectionDue.gauge = null
		inspectionDue.valve = null
	}

	applyTankTelemetry(data.tank || {})
}

async function refreshQuickStatus({ telemetryOnly = false } = {}) {
	if (!hasQuickPermission.value || quickPolling || !pageVisible || disposed) return
	const section = telemetryOnly ? 'tank' : 'quick'
	if (!telemetryOnly) lastFullAttempt = Date.now()
	const revision = ++quickRevision
	quickPolling = true
	quickLoading.value = true
	try {
		const res = await getDashboardSummaryV1({ section })
		if (revision !== quickRevision || !pageVisible || disposed) return
		if (res?.code !== 0 || res.data?.section !== section) {
			throw new Error(res?.msg || '运营状态读取未完成')
		}
		if (telemetryOnly) applyTankTelemetry(res.data.tank || {})
		else {
			applyQuickStatus(res.data)
			dashboardIssue.value = ''
			quickLoaded.value = true
		}
		nowMs.value = Date.now()
		tankIssue.value = ''
	} catch (err) {
		if (revision === quickRevision && pageVisible && !disposed) {
			nowMs.value = Date.now()
			tankIssue.value = friendlyDashboardError(err, '储罐状态读取失败，请点击重试')
			if (!telemetryOnly) dashboardIssue.value = friendlyDashboardError(err, '运营状态读取失败，请点击重试')
		}
	} finally {
		if (revision === quickRevision) {
			quickPolling = false
			quickLoading.value = false
		}
	}
}

function stopStaleTick() {
	if (staleTickTimer) clearInterval(staleTickTimer)
	staleTickTimer = null
}

function startStaleTick() {
	if (disposed || !pageVisible || !canViewTank.value || staleTickTimer) return
	nowMs.value = Date.now()
	staleTickTimer = setInterval(() => {
		nowMs.value = Date.now()
	}, STALE_TICK_MS)
}

function stopDashboardPolling() {
	if (quickTimer) clearInterval(quickTimer)
	quickTimer = null
	stopStaleTick()
	quickRevision += 1
	quickPolling = false
	quickLoading.value = false
}

function startDashboardPolling() {
	if (disposed || !pageVisible || (typeof document !== 'undefined' && document.hidden)) return
	if (canViewTank.value) startStaleTick()
	if (!hasQuickPermission.value || quickTimer) return
	refreshQuickStatus()
	quickTimer = setInterval(() => {
		refreshQuickStatus({ telemetryOnly: canViewTank.value && Date.now() - lastFullAttempt < KPI_REFRESH_MS })
	}, canViewTank.value ? QUICK_REFRESH_MS : KPI_REFRESH_MS)
}

function refreshAllDashboard() {
	if (hasQuickPermission.value) refreshQuickStatus()
	if (showBrief.value && briefRef.value?.refreshAll) briefRef.value.refreshAll()
	if (canViewBoiler.value && boilerRef.value?.refresh) boilerRef.value.refresh({ force: true })
}

function onVisibilityChange() {
	if (typeof document !== 'undefined' && document.hidden) stopDashboardPolling()
	else startDashboardPolling()
}

function onWindowResize() {
	if (typeof window === 'undefined') return
	const compact = window.innerWidth <= DRAWER_MAX_WIDTH
	isCompactViewport.value = compact
	if (!compact && navDrawerOpen.value) navDrawerOpen.value = false
}

function onWindowKeydown(event) {
	if (event?.key === 'Escape' && navDrawerOpen.value) {
		closeNavDrawer({ restoreFocus: true })
	}
	if (event?.key !== 'Tab' || !navDrawerOpen.value || typeof document === 'undefined') return
	const items = document.getElementById('dashboard-sidebar')?.querySelectorAll('[tabindex="0"]')
	if (!items?.length) return
	const first = items[0], last = items[items.length - 1]
	if ((event.shiftKey && document.activeElement === first) || (!event.shiftKey && document.activeElement === last)) {
		event.preventDefault()
		if (event.shiftKey) last.focus()
		else first.focus()
	}
}

function dashboardScope(user) {
	return JSON.stringify([user?._id, user?.username, user?.role, user?.role_template, user?.page_permissions])
}
let currentScope = dashboardScope(currentUser.value)
function syncUserSnapshot(next = getUser() || null) {
	const scope = dashboardScope(next)
	currentUser.value = next
	if (currentScope === scope) return
	currentScope = scope
	stopDashboardPolling()
	applyQuickStatus({})
	applyTankTelemetry({})
	quickLoaded.value = false
	dashboardIssue.value = ''
	tankIssue.value = ''
	authRevision.value += 1
	startDashboardPolling()
}

const boilerActivation = ref(0)
onShow(() => {
	onWindowResize()
	syncUserSnapshot()
	boilerActivation.value++
	pageVisible = true
	startDashboardPolling()
})
onHide(() => {
	pageVisible = false
	closeNavDrawer()
	stopDashboardPolling()
})
onMounted(() => {
	onWindowResize()
	pageVisible = true
	stopAuthWatch = onAuthChange(syncUserSnapshot)
	startDashboardPolling()
	if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityChange)
	if (typeof window !== 'undefined') {
		window.addEventListener('keydown', onWindowKeydown)
		window.addEventListener('resize', onWindowResize)
	}
})
onBeforeUnmount(() => {
	disposed = true
	pageVisible = false
	stopDashboardPolling()
	if (stopAuthWatch) {
		stopAuthWatch()
		stopAuthWatch = null
	}
	if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange)
	if (typeof window !== 'undefined') {
		window.removeEventListener('keydown', onWindowKeydown)
		window.removeEventListener('resize', onWindowResize)
	}
})

function focusElementById(id) {
	if (typeof document === 'undefined') return
	const target = document.getElementById(id)
	if (target && typeof target.focus === 'function') {
		target.focus()
	}
}

function openNavDrawer() {
	navDrawerOpen.value = true
	nextTick(() => focusElementById('dashboard-drawer-close'))
}

function toggleNavDrawer() {
	if (navDrawerOpen.value) {
		closeNavDrawer({ restoreFocus: true })
	} else {
		openNavDrawer()
	}
}

function closeNavDrawer({ restoreFocus = false } = {}) {
	if (!navDrawerOpen.value) return
	navDrawerOpen.value = false
	if (restoreFocus) {
		nextTick(() => focusElementById('dashboard-drawer-trigger'))
	}
}

function selectNavItem(item) {
	closeNavDrawer({ restoreFocus: false })
	if (!item?.url || item.url === '/pages/index/index') return
	go(item.url)
}

function onActivateKey(event, handler, arg) {
	if (!['Enter', ' '].includes(event?.key)) return
	event.preventDefault()
	if (!event.repeat) handler(arg)
}

function go(url) {
	uni.navigateTo({ url })
}

function openQuickAction(action) {
	if (action.key !== 'boiler_reading') return go(action.url)
	if (!boilerRef.value?.openReading()) return
	nextTick(() => uni.pageScrollTo({ selector: '.area-boiler', duration: 0 }))
}

async function onLogout() {
	const confirmed = await new Promise((resolve) => {
		uni.showModal({
			title: '退出登录',
			content: '确认退出当前账号吗？',
			success: (res) => resolve(Boolean(res.confirm)),
			fail: () => resolve(false)
		})
	})
	if (!confirmed) return
	clearAuth()
	goLogin()
}

function formatInspectionDueCount(row) {
	if (!row) return '过-/近-'
	return `过${formatNumber(row.overdue)}/近${formatNumber(row.due_60d)}`
}

function goAllInspectionDue() {
	go('/pages/bottle/inspection?inspection_due_state=overdue_or_due_60d')
}

function goInspectionDue(module) {
	go(`/pages/bottle/inspection?inspection_due_module=${encodeURIComponent(module)}&inspection_due_state=overdue_or_due_60d`)
}
</script>

<style scoped>
.dashboard {
	position: relative;
	min-height: 100vh;
	background: #f5f7fb;
	display: grid;
	grid-template-columns: 240px minmax(0, 1fr);
	gap: 18px;
	padding: 20px;
	box-sizing: border-box;
}

.sidebar-backdrop {
	display: none;
}

.dashboard__sidebar {
	background: #fff;
	border: 1px solid #eef1f5;
	border-radius: 20px;
	padding: 18px 16px;
	display: flex;
	flex-direction: column;
	gap: 18px;
	box-shadow: 0 12px 28px rgba(15, 23, 42, 0.05);
	align-self: start;
	position: sticky;
	top: 20px;
	max-height: calc(100vh - 40px);
	overflow-y: auto;
}

.sidebar-menu {
	display: flex;
	flex-direction: column;
	gap: 18px;
}

.brand-row {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 10px;
}

.brand {
	display: flex;
	gap: 10px;
	align-items: center;
}

.brand__icon {
	width: 38px;
	height: 38px;
	border-radius: 12px;
	background: #eef2ff;
	display: flex;
	align-items: center;
	justify-content: center;
	color: var(--crm-primary);
}

.brand__text {
	display: flex;
	flex-direction: column;
	gap: 2px;
}

.brand__name {
	font-size: 17px;
	font-weight: 700;
	color: #0f172a;
}

.drawer-close {
	display: none;
	min-width: 36px;
	min-height: 36px;
	align-items: center;
	justify-content: center;
	border-radius: 10px;
	border: 1px solid #e2e8f0;
	color: #334155;
	font-size: 20px;
	line-height: 1;
	cursor: pointer;
}

.nav-group {
	display: flex;
	flex-direction: column;
	gap: 4px;
}

.nav-title {
	font-size: 11px;
	color: #94a3b8;
	padding: 0 8px;
	margin-bottom: 4px;
	letter-spacing: 0.6px;
}

.nav-item {
	display: flex;
	align-items: center;
	gap: 10px;
	min-height: 40px;
	padding: 8px 10px;
	border-radius: 10px;
	color: #475569;
	font-size: 13px;
	cursor: pointer;
	transition: background-color 0.15s ease, color 0.15s ease;
}

.nav-item__label {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

@media (hover: hover) {
	.nav-item:hover {
		background: #f1f5f9;
		color: #0f172a;
	}
}

.nav-item:active {
	background: rgba(15, 23, 42, 0.06);
}

.nav-item--active {
	background: rgba(1, 118, 211, 0.12);
	color: var(--crm-primary);
	font-weight: 600;
}

.nav-item:focus-visible,
.drawer-trigger:focus-visible,
.drawer-close:focus-visible,
.quick-tile:focus-visible,
.inspection-chip:focus-visible,
.todo-item:focus-visible {
	outline: 2px solid var(--crm-primary);
	outline-offset: 2px;
}

.dashboard__main {
	display: flex;
	flex-direction: column;
	gap: 16px;
	min-width: 0;
}

.dashboard__topbar {
	background: #fff;
	border: 1px solid #eef1f5;
	border-radius: 18px;
	padding: 14px 18px;
	display: flex;
	align-items: center;
	gap: 14px;
	justify-content: space-between;
	flex-wrap: wrap;
	box-shadow: 0 12px 28px rgba(15, 23, 42, 0.05);
}

.topbar-left {
	display: flex;
	align-items: center;
	gap: 12px;
	min-width: 0;
}

.topbar-title-wrap {
	display: flex;
	flex-direction: column;
	gap: 2px;
}

.drawer-trigger {
	display: none;
	align-items: center;
	gap: 6px;
	min-height: 40px;
	padding: 0 12px;
	border-radius: 10px;
	border: 1px solid #cbd5e1;
	background: #f8fafc;
	color: #0f172a;
	font-size: 13px;
	font-weight: 600;
	cursor: pointer;
}

.topbar-right {
	display: flex;
	align-items: center;
	justify-content: flex-end;
	gap: 10px;
	flex-wrap: wrap;
}

.breadcrumb {
	font-size: 12px;
	color: #94a3b8;
}

.page-title {
	font-size: 20px;
	font-weight: 700;
	color: #0f172a;
}

.session-chip {
	display: flex;
	flex-direction: column;
	align-items: flex-end;
	gap: 1px;
	padding: 5px 10px;
	border-radius: 10px;
	border: 1px solid #e2e8f0;
	background: #f8fafc;
}

.session-chip__name {
	font-size: 13px;
	font-weight: 600;
	color: #0f172a;
}

.session-chip__role {
	font-size: 11px;
	color: #64748b;
}

.dashboard-alert {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
	flex-wrap: wrap;
	padding: 12px 16px;
	border-radius: 14px;
	border: 1px solid #fed7aa;
	background: #fff7ed;
	color: #9a3412;
}

.dashboard-alert__text {
	font-size: 13px;
	line-height: 1.5;
	flex: 1;
	min-width: 200px;
}

.dashboard__workspace,
.workspace-field,
.workspace-office {
	display: flex;
	flex-direction: column;
	gap: 16px;
	min-width: 0;
}

.workspace-section {
	min-width: 0;
}

.section-head {
	display: flex;
	align-items: baseline;
	justify-content: space-between;
	gap: 8px;
	margin-bottom: 10px;
}

.section-head__title {
	font-size: 15px;
	font-weight: 600;
	color: #0f172a;
}

.section-head__hint {
	font-size: 12px;
	color: #64748b;
}

.quick-grid {
	display: grid;
	grid-template-columns: repeat(auto-fill, minmax(136px, 1fr));
	gap: 10px;
}

.quick-tile {
	display: flex;
	align-items: center;
	gap: 10px;
	min-height: 48px;
	padding: 10px 12px;
	border-radius: 14px;
	background: #fff;
	border: 1px solid #e2e8f0;
	box-shadow: 0 6px 16px rgba(15, 23, 42, 0.04);
	cursor: pointer;
	transition: transform 0.15s ease, border-color 0.15s ease, background-color 0.15s ease;
}

@media (hover: hover) {
	.quick-tile:hover {
		border-color: #93c5fd;
		background: #f8fafc;
	}
}

.quick-tile:active {
	transform: scale(0.98);
}

.quick-tile__icon {
	width: 32px;
	height: 32px;
	border-radius: 10px;
	display: flex;
	align-items: center;
	justify-content: center;
	flex-shrink: 0;
}

.quick-tile__label {
	font-size: 13px;
	font-weight: 600;
	color: #0f172a;
	min-width: 0;
	overflow-wrap: anywhere;
}

.kpi-row {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
	gap: 12px;
}

:deep(.kpi-card .stat__content) {
	align-items: center;
	gap: 14px;
}

:deep(.kpi-card .stat__value-wrap) {
	align-items: flex-start;
}

:deep(.kpi-card .stat__value) {
	text-align: left;
	font-size: 24px;
}

:deep(.kpi-card .stat__icon) {
	margin-left: 10px;
}

.inspection-chips {
	margin-top: 10px;
	padding: 10px 12px;
	border-radius: 14px;
	background: #fff;
	border: 1px solid #eef1f5;
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 8px;
}

.inspection-chips__label {
	font-size: 12px;
	color: #64748b;
}

.inspection-chip {
	display: inline-flex;
	align-items: center;
	gap: 6px;
	min-height: 36px;
	padding: 4px 10px;
	border-radius: 999px;
	background: #f1f5f9;
	color: #0f172a;
	font-size: 12px;
	cursor: pointer;
	transition: background-color 0.15s ease;
}

@media (hover: hover) {
	.inspection-chip:hover {
		background: #e2e8f0;
	}
}

.inspection-chip__name {
	font-weight: 600;
}

.inspection-chip__count {
	color: #475569;
	font-variant-numeric: tabular-nums;
}

.rail-card {
	background: #fff;
	border: 1px solid #eef1f5;
	border-radius: 16px;
	padding: 14px;
	display: flex;
	flex-direction: column;
	gap: 10px;
	box-shadow: 0 10px 24px rgba(15, 23, 42, 0.06);
	min-width: 0;
}

.rail-title {
	font-size: 14px;
	font-weight: 600;
	color: #0f172a;
}

.tank-card {
	gap: 12px;
}

.tank-card__head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
}

.tank-status {
	flex-shrink: 0;
	padding: 4px 8px;
	border-radius: 999px;
	font-size: 12px;
	font-weight: 600;
}

.tank-status--empty {
	background: #f1f5f9;
	color: #64748b;
}

.tank-status--online {
	background: #dcfce7;
	color: #166534;
}

.tank-status--stale {
	background: #fef3c7;
	color: #92400e;
}

.tank-status--error {
	background: #fee2e2;
	color: #991b1b;
}

.tank-card__body {
	display: grid;
	grid-template-columns: 98px minmax(0, 1fr);
	align-items: center;
	gap: 12px;
}

.tank-gauge {
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 6px;
}

.tank-gauge__shell {
	position: relative;
	width: 82px;
	height: 140px;
	overflow: hidden;
	border: 5px solid #1d4ed8;
	border-radius: 41px 41px 20px 20px;
	background: #f8fafc;
	box-shadow: inset 0 0 0 1px rgba(15, 23, 42, 0.08);
}

.tank-gauge__fill {
	position: absolute;
	left: 0;
	right: 0;
	bottom: 0;
	min-height: 0;
	background: linear-gradient(180deg, #60a5fa 0%, #2563eb 100%);
	transition: height 0.3s ease;
}

.tank-gauge__percent {
	position: absolute;
	inset: 0;
	z-index: 1;
	display: flex;
	align-items: center;
	justify-content: center;
	font-size: 19px;
	font-weight: 700;
	color: #0f172a;
	text-shadow: 0 1px 2px rgba(255, 255, 255, 0.72);
}

.tank-gauge__legs {
	display: flex;
	justify-content: space-between;
	width: 54px;
}

.tank-gauge__legs view {
	width: 10px;
	height: 16px;
	border-radius: 0 0 6px 6px;
	background: #94a3b8;
}

.tank-gauge__label {
	font-size: 12px;
	color: #64748b;
	white-space: nowrap;
}

.tank-metrics {
	display: flex;
	flex-direction: column;
	gap: 8px;
	min-width: 0;
}

.tank-kpi-strip {
	display: grid;
	grid-template-columns: minmax(150px, 1.1fr) minmax(0, 2fr);
	gap: 8px;
	min-width: 0;
}

.tank-metric-pair {
	display: grid;
	grid-template-columns: repeat(2, minmax(0, 1fr));
	gap: 8px;
	min-width: 0;
}

.tank-metric {
	display: flex;
	flex-direction: column;
	gap: 2px;
	padding: 8px 10px;
	border-radius: 10px;
	background: #f8fafc;
	border: 1px solid #eef2f7;
	min-width: 0;
}

.tank-metric--primary {
	background: #eff6ff;
	border-color: #bfdbfe;
}

.tank-metric__label {
	font-size: 11px;
	color: #64748b;
}

.tank-metric__value {
	font-size: 16px;
	font-weight: 700;
	color: #1d4ed8;
	line-height: 1.25;
	font-variant-numeric: tabular-nums;
	overflow-wrap: anywhere;
}

.tank-metric--primary .tank-metric__value {
	font-size: 20px;
}

.tank-meta {
	display: flex;
	flex-direction: row;
	flex-wrap: wrap;
	gap: 4px 16px;
	font-size: 12px;
	line-height: 1.45;
	color: #64748b;
	overflow-wrap: anywhere;
}

.tank-meta__warn {
	color: #92400e;
	font-weight: 500;
}

.tank-card__actions {
	display: flex;
	justify-content: flex-end;
}

.todo-list {
	background: transparent;
}

.todo-item {
	display: flex;
	align-items: center;
	gap: 10px;
	min-height: 44px;
	padding: 8px 6px;
	border-radius: 8px;
	border-bottom: 1px solid #eef2f7;
	cursor: pointer;
	transition: background-color 0.15s ease;
}

@media (hover: hover) {
	.todo-item:hover {
		background: #f8fafc;
	}
}

.todo-item:last-child {
	border-bottom: none;
}

.todo-dot {
	width: 9px;
	height: 9px;
	border-radius: 50%;
	flex-shrink: 0;
}

.todo-text {
	flex: 1;
	min-width: 0;
	font-size: 13px;
	color: #1e293b;
}

.todo-count {
	font-size: 13px;
	font-weight: 600;
	color: #475569;
	font-variant-numeric: tabular-nums;
}

.bg-sales { background: var(--crm-action-sales); }
.bg-customer { background: var(--crm-action-customer); }
.bg-asset { background: var(--crm-action-asset); }
.bg-alert { background: var(--crm-action-alert); }
.bg-finance { background: var(--crm-action-finance); }

@media (max-width: 1280px) {
	.dashboard {
		grid-template-columns: 220px minmax(0, 1fr);
		gap: 16px;
		padding: 16px;
	}
}

@media (max-width: 1199px) {
	.dashboard {
		grid-template-columns: 1fr;
		padding: 14px;
	}

	.drawer-trigger {
		display: inline-flex;
	}

	.drawer-close {
		display: inline-flex;
	}

	.sidebar-backdrop {
		display: block;
		position: fixed;
		inset: var(--window-top, 0px) 0 0;
		z-index: 40;
		background: rgba(15, 23, 42, 0.45);
	}

	.dashboard__sidebar {
		position: fixed;
		top: var(--window-top, 0px);
		left: 0;
		bottom: 0;
		z-index: 50;
		width: min(296px, 84vw);
		height: calc(100vh - var(--window-top, 0px));
		max-height: calc(100dvh - var(--window-top, 0px));
		align-self: auto;
		box-sizing: border-box;
		border-radius: 0 20px 20px 0;
		transform: translateX(-105%);
		visibility: hidden;
		pointer-events: none;
		transition: transform 0.2s ease;
	}

	.dashboard__sidebar--open {
		transform: translateX(0);
		visibility: visible;
		pointer-events: auto;
	}

	.kpi-row {
		grid-template-columns: repeat(2, minmax(0, 1fr));
	}
}

@media (min-width: 1025px) {
	.dashboard {
		width: 100%;
		max-width: 1840px;
		margin-inline: auto;
	}

	.dashboard__workspace {
		display: grid;
		grid-template-columns: minmax(0, 1fr) clamp(320px, 31%, 436px);
		align-items: start;
	}

	.workspace-office {
		grid-area: 1 / 1;
		container: office / inline-size;
	}

	.workspace-field {
		grid-area: 1 / 2;
	}

	.workspace-office:only-child,
	.workspace-field:only-child {
		grid-column: 1 / -1;
	}

	.workspace-field:only-child {
		width: 100%;
		max-width: 760px;
	}

	.kpi-row,
	.quick-grid {
		grid-template-columns: repeat(2, minmax(0, 1fr));
	}

	.kpi-card {
		display: flex;
		flex-direction: column;
	}

	:deep(.kpi-card .stat__content) {
		margin-top: auto;
	}

	:deep(.kpi-card .stat__meta) {
		flex-wrap: wrap;
		gap: 4px 6px;
	}

	.kpi-card:only-child {
		grid-column: 1 / -1;
	}

	.quick-tile {
		box-sizing: border-box;
		min-height: 46px;
		padding: 7px 10px;
	}

	.tank-card__body {
		grid-template-columns: 70px minmax(0, 1fr);
		gap: 10px;
	}

	.tank-gauge__shell {
		width: 58px;
		height: 94px;
		border-width: 4px;
	}

	.tank-kpi-strip {
		grid-template-columns: minmax(0, 1fr);
	}

	.tank-metric {
		padding: 6px 8px;
	}

	.todo-list {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 4px 12px;
	}

	.todo-item {
		box-sizing: border-box;
		border-bottom: 0;
		background: #f8fafc;
		padding-inline: 10px;
	}
}

@container office (min-width: 720px) {
	.kpi-row {
		grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
	}

	.todo-list {
		grid-template-columns: repeat(3, minmax(0, 1fr));
	}
}

@media (max-width: 768px) {
	.dashboard {
		padding: 10px;
	}

	.dashboard__main {
		gap: 10px;
	}

	.dashboard__topbar {
		padding: 8px 12px;
		gap: 8px;
	}

	.topbar-title-wrap {
		display: none;
	}

	.topbar-right {
		flex: 1;
		min-width: 0;
		gap: 6px;
		justify-content: space-between;
	}

	.session-chip {
		align-items: flex-start;
		min-width: 0;
		max-width: 9em;
		overflow-wrap: anywhere;
	}

	.dashboard__workspace,
	.workspace-field,
	.workspace-office {
		gap: 10px;
	}

	.section-head {
		margin-bottom: 6px;
	}

	.quick-grid {
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 8px;
	}

	.quick-tile {
		box-sizing: border-box;
		min-height: 46px;
		padding: 7px 10px;
		gap: 8px;
	}

	.quick-tile__icon {
		width: 28px;
		height: 28px;
	}

	.kpi-row {
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 10px;
	}

	.rail-card {
		padding: 12px;
		gap: 8px;
	}

	.tank-card__body {
		grid-template-columns: 74px minmax(0, 1fr);
		gap: 10px;
		align-items: start;
	}

	.tank-gauge__shell {
		width: 68px;
		height: 92px;
		border-width: 4px;
	}

	.tank-gauge__legs {
		width: 44px;
	}

	.tank-gauge__legs view {
		height: 10px;
	}

	.tank-kpi-strip {
		grid-template-columns: 1fr;
		gap: 6px;
	}

	.tank-meta {
		flex-direction: column;
		gap: 4px;
	}

	.tank-metric {
		padding: 6px 8px;
	}

	.todo-item {
		min-height: 40px;
		padding: 6px 4px;
	}

	.todo-item .todo-text {
		flex: 0 1 auto;
	}
}

@media (max-width: 360px) {
	.kpi-row,
	.tank-metric-pair {
		grid-template-columns: 1fr;
	}
}
</style>
