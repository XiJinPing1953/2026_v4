<template>
	<AppPage title="钢瓶闭环与分段损耗" :subtitle="policySubtitle" icon="chart">
		<template #headerActions>
			<AppButton size="sm" kind="ghost" @click="showScope = !showScope">{{ showScope ? '收起口径' : '口径' }}</AppButton>
			<AppButton size="sm" kind="neutral" :disabled="loading" @click="load(false)">{{ loading ? '刷新中…' : '刷新' }}</AppButton>
		</template>

		<view class="closure">
			<!-- 折叠口径：默认零占位，不铺满屏免责小字 -->
			<view v-if="showScope" class="closure__scope">
				<text>实灌净增 = 罐装复秤 − 充前回瓶复秤；出瓶损耗 = 罐装复秤(或同车转售上一回瓶毛重) − 销售出瓶；回站损耗 = 销售回瓶(或延期回站补称) − 下轮回瓶复秤。正值为损耗，负值为胀重。</text>
				<text>硬件吊秤实测、扫标签免复核、同车转售、电脑手工补录与人工复位分栏核算；若司机漏扫卸车直接到复秤台，复秤台直接接管闭环并记录车辆漏扫异常。</text>
			</view>

			<!-- 一行控制栏 -->
			<view class="closure__toolbar">
				<view class="closure__presets">
					<button
						v-for="p in presets"
						:key="p.key"
						class="chip"
						:class="{ 'chip--active': activePreset === p.key }"
						@click="applyPreset(p.key)"
					>{{ p.label }}</button>
				</view>
				<view class="closure__inputs">
					<picker mode="date" :value="filters.dateStart" @change="onDateChange('dateStart', $event)">
						<view class="date-pill">{{ filters.dateStart || '开始日期' }}</view>
					</picker>
					<text class="sep">—</text>
					<picker mode="date" :value="filters.dateEnd" @change="onDateChange('dateEnd', $event)">
						<view class="date-pill">{{ filters.dateEnd || '结束日期' }}</view>
					</picker>
					<input v-model="filters.bottleNo" class="text-pill" placeholder="瓶号" confirm-type="search" @confirm="load(true)" />
					<input v-model="filters.plate" class="text-pill" placeholder="车牌" confirm-type="search" @confirm="load(true)" />
					<AppButton size="sm" kind="primary" :disabled="loading" @click="load(true)">查</AppButton>
				</view>
			</view>

			<view v-if="error" class="closure__alert">{{ error }}</view>
			<view v-else-if="dashboard && dashboard.complete === false" class="closure__alert">{{ dashboard.msg }}</view>

			<!-- 四段核心大数卡片：一卡一段，不复述 -->
			<view class="kpi-grid">
				<view class="kpi-card">
					<text class="kpi-card__label">实灌净增</text>
					<text class="kpi-card__value">{{ fmtKg(seg?.filling?.fill_net_total_kg) }}</text>
					<text class="kpi-card__meta">{{ num(seg?.filling?.cycle_count) }} 轮 · 客户用气 {{ fmtKg(seg?.customer_usage?.total_kg) }}</text>
				</view>
				<view class="kpi-card">
					<text class="kpi-card__label">出瓶实测损</text>
					<text class="kpi-card__value" :class="deltaClass(seg?.out_loss?.measured_ble?.net_loss_kg)">{{ fmtSignedKg(seg?.out_loss?.measured_ble?.net_loss_kg) }}</text>
					<text class="kpi-card__meta">实测 {{ num(seg?.out_loss?.measured_ble?.count) }} · 标签 {{ num(seg?.out_loss?.carried_label_count) }} · 补录 {{ num(seg?.out_loss?.web_manual?.count) }}</text>
				</view>
				<view class="kpi-card">
					<text class="kpi-card__label">回站实测损</text>
					<text class="kpi-card__value" :class="deltaClass(seg?.return_loss?.measured_all?.net_loss_kg)">{{ fmtSignedKg(seg?.return_loss?.measured_all?.net_loss_kg) }}</text>
					<text class="kpi-card__meta">常规 {{ fmtSignedKg(seg?.return_loss?.measured_customer_ble?.net_loss_kg) }} · 延期双称 {{ fmtSignedKg(seg?.return_loss?.measured_deferred_station?.net_loss_kg) }}</text>
				</view>
				<view class="kpi-card kpi-card--clickable" @click="activeTab = 'radar'">
					<text class="kpi-card__label">滞留卡点</text>
					<text v-if="!radarReady" class="kpi-card__value">待核查</text>
					<text v-else class="kpi-card__value" :class="radarStuckCount > 0 ? 'tone-danger' : 'tone-ok'">{{ radarStuckCount > 0 ? `${radarStuckCount} 瓶` : '畅通' }}</text>
					<text class="kpi-card__meta">在环追踪 {{ num(dashboard?.radar?.total_tracked) }} 瓶 · 异常 {{ num(dashboard?.totals?.anomaly_count) }}</text>
				</view>
			</view>

			<!-- 三分区页签：绝不竖向堆叠 8 块 -->
			<view class="tabs">
				<button class="tab" :class="{ 'tab--active': activeTab === 'cycles' }" @click="activeTab = 'cycles'">
					轮次明细 ({{ num(dashboard?.pagination?.total) }})
				</button>
				<button class="tab" :class="{ 'tab--active': activeTab === 'rank' }" @click="activeTab = 'rank'">
					归因排行
				</button>
				<button class="tab" :class="{ 'tab--active': activeTab === 'radar' }" @click="activeTab = 'radar'">
					现态与滞留{{ radarStuckCount > 0 ? ` (${radarStuckCount})` : '' }}
				</button>
			</view>

			<!-- 页签 1：轮次明细 + 点击展开 7 步重量阶梯 -->
			<view v-if="activeTab === 'cycles'" class="panel">
				<view class="quality-strip">
					<button
						v-for="q in qualityFilters"
						:key="q.value"
						class="chip chip--sm"
						:class="{ 'chip--active': filters.quality === q.value }"
						@click="selectQuality(q.value)"
					>{{ q.label }}</button>
				</view>

				<view v-if="loading && !items.length" class="empty">读取中…</view>
				<view v-else-if="!items.length" class="empty">当前范围暂无闭环轮次</view>
				<view v-else class="cycle-list">
					<view v-for="item in items" :key="item._id" class="cycle-row">
						<view class="cycle-row__main" @click="toggleExpand(item._id)">
							<view class="cycle-row__left">
								<text class="cycle-row__bottle">{{ item.bottle_no }} 号瓶</text>
								<text class="badge" :class="`badge--${item.badge?.kind || 'neutral'}`">{{ item.badge?.label }}</text>
								<text class="cycle-row__sub">{{ item.plate || '无车' }} · {{ item.customer_name || '-' }} · {{ item.closed_day || item.first_fill_day || item.opened_day }}</text>
							</view>
							<view class="cycle-row__nums">
								<view class="mini-metric">
									<text class="mini-metric__k">实灌</text>
									<text class="mini-metric__v">{{ fmtKg(item.metrics?.fill_net_total_kg) }}</text>
								</view>
								<view class="mini-metric">
									<text class="mini-metric__k">出瓶损</text>
									<text class="mini-metric__v" :class="deltaClass(item.metrics?.out_loss_kg)">{{ fmtSignedKg(item.metrics?.out_loss_kg) }}</text>
								</view>
								<view class="mini-metric">
									<text class="mini-metric__k">回站损</text>
									<text class="mini-metric__v" :class="deltaClass(item.metrics?.return_loss_kg)">{{ fmtSignedKg(item.metrics?.return_loss_kg) }}</text>
								</view>
							</view>
						</view>

						<view v-if="expandedId === item._id" class="step-ladder">
							<view v-for="(st, idx) in item.steps" :key="idx" class="step-item">
								<text class="step-item__name">{{ idx + 1 }}. {{ st.label }}</text>
								<text class="step-item__time">{{ fmtTime(st.at) }}</text>
								<text class="step-item__weight">{{ st.gross_kg != null ? `${st.gross_kg} kg` : '—' }}</text>
								<text v-if="st.delta_kg != null" class="step-item__delta" :class="deltaClass(st.delta_kg)">
									{{ st.step.startsWith('fill') ? `+${st.delta_kg} kg` : fmtSignedKg(st.delta_kg) }}
								</text>
							</view>
						</view>
					</view>
				</view>

				<view v-if="(dashboard?.pagination?.totalPages || 1) > 1" class="pager">
					<AppButton size="sm" kind="ghost" :disabled="page <= 1 || loading" @click="turnPage(page - 1)">上一页</AppButton>
					<text class="pager__info">{{ page }} / {{ dashboard.pagination.totalPages }}</text>
					<AppButton size="sm" kind="ghost" :disabled="page >= dashboard.pagination.totalPages || loading" @click="turnPage(page + 1)">下一页</AppButton>
				</view>
			</view>

			<!-- 页签 2：归因排行（按车牌 / 按秤 / 按瓶号 / 车辆漏扫卸车） -->
			<view v-if="activeTab === 'rank'" class="panel">
				<view class="quality-strip">
					<button class="chip chip--sm" :class="{ 'chip--active': rankDim === 'by_plate' }" @click="rankDim = 'by_plate'">按车牌</button>
					<button class="chip chip--sm" :class="{ 'chip--active': rankDim === 'by_device' }" @click="rankDim = 'by_device'">按秤设备</button>
					<button class="chip chip--sm" :class="{ 'chip--active': rankDim === 'by_bottle' }" @click="rankDim = 'by_bottle'">按瓶号 TOP</button>
					<button class="chip chip--sm" :class="{ 'chip--active': rankDim === 'missed_unload_by_plate' }" @click="rankDim = 'missed_unload_by_plate'">
						漏扫卸车{{ missedUnloadCount > 0 ? ` (${missedUnloadCount})` : '' }}
					</button>
					<button class="chip chip--sm" :class="{ 'chip--active': rankDim === 'bypass_out_items' }" @click="rankDim = 'bypass_out_items'">
						漏复秤/旁路{{ bypassOutCount > 0 ? ` (${bypassOutCount})` : '' }}
					</button>
				</view>
				<template v-if="rankDim === 'bypass_out_items'">
					<view v-if="!bypassOutRows.length" class="empty">当前范围暂无漏复秤或旁路出瓶记录</view>
					<view v-else class="rank-table">
						<view class="rank-row rank-row--head">
							<text>瓶号</text>
							<text>日期</text>
							<text>车牌</text>
							<text>客户</text>
							<text>原因</text>
						</view>
						<view v-for="row in bypassOutRows" :key="row.cycle_id" class="rank-row" @click="filterByBottle(row.bottle_no)">
							<text class="rank-row__name">{{ row.bottle_no }} 号</text>
							<text>{{ row.day || '-' }}</text>
							<text>{{ row.plate || '无车' }}</text>
							<text>{{ row.customer_name || '-' }}</text>
							<text class="tone-danger">{{ row.reason_text || '旁路出瓶' }}</text>
						</view>
					</view>
				</template>
				<template v-else-if="rankDim === 'missed_unload_by_plate'">
					<view v-if="!missedUnloadRows.length" class="empty">当前范围暂无漏扫空瓶卸车记录</view>
					<view v-else class="rank-table">
						<view class="rank-row rank-row--head">
							<text>车牌</text>
							<text>漏扫总次</text>
							<text>待补卸</text>
							<text>已补证</text>
							<text>处理状态</text>
						</view>
						<view v-for="row in missedUnloadRows" :key="row.plate" class="rank-row">
							<text class="rank-row__name">{{ row.plate }}</text>
							<text>{{ row.count }} 次</text>
							<text :class="row.pending_count > 0 ? 'tone-danger' : ''">{{ row.pending_count || 0 }} 次</text>
							<text class="tone-ok">{{ row.resolved_count || 0 }} 次</text>
							<text>{{ row.pending_count > 0 ? `复秤台已接管，待车辆调度补卸 ${row.pending_count} 次` : '复秤台已接管，历史卸车已全部补证' }}</text>
						</view>
					</view>
				</template>
				<template v-else>
					<view v-if="!activeRankRows.length" class="empty">暂无实测排行数据</view>
					<view v-else class="rank-table">
						<view class="rank-row rank-row--head">
							<text>对象</text>
							<text>轮次</text>
							<text>出瓶实测</text>
							<text>回站实测</text>
							<text>净损合计</text>
						</view>
						<view v-for="row in activeRankRows" :key="row.key" class="rank-row">
							<text class="rank-row__name">{{ row.label }}</text>
							<text>{{ row.cycle_count }}</text>
							<text :class="deltaClass(row.out_ble?.net_loss_kg)">{{ row.out_ble?.count ? fmtSignedKg(row.out_ble.net_loss_kg) : '—' }}</text>
							<text :class="deltaClass((row.return_ble?.net_loss_kg || 0) + (row.return_deferred?.net_loss_kg || 0))">
								{{ (row.return_ble?.count + row.return_deferred?.count) ? fmtSignedKg((row.return_ble?.net_loss_kg || 0) + (row.return_deferred?.net_loss_kg || 0)) : '—' }}
							</text>
							<text class="rank-row__strong" :class="deltaClass(row.measured_net_loss_kg)">{{ fmtSignedKg(row.measured_net_loss_kg) }}</text>
						</view>
					</view>
				</template>
			</view>

			<!-- 页签 3：现态分布 + 滞留卡点雷达 + 超级管理员受控复位 -->
			<view v-if="activeTab === 'radar'" class="panel">
				<view class="state-strip">
					<view v-for="entry in stateDistribution" :key="entry.key" class="state-pill">
						<text class="state-pill__label">{{ entry.label }}</text>
						<text class="state-pill__count">{{ entry.count }}</text>
					</view>
				</view>

				<view class="subhead">超期滞留清单</view>
				<view v-if="!stuckItems.length" class="empty">当前无超期滞留钢瓶</view>
				<view v-else class="rank-table">
					<view class="rank-row rank-row--head">
						<text>瓶号</text>
						<text>当前状态</text>
						<text>车牌/客户</text>
						<text>已停留</text>
					</view>
					<view v-for="st in stuckItems" :key="st.bottle_id" class="rank-row">
						<text class="rank-row__name">{{ st.bottle_no }}</text>
						<text>{{ st.state_label }}</text>
						<text>{{ st.plate || st.customer_name || '在站' }}</text>
						<text class="tone-danger">{{ st.elapsed_hours }} h</text>
					</view>
				</view>

				<view v-if="isSuperAdmin" class="admin-box">
					<view class="subhead">管理员盘点复位（版本锁定 + 留痕审计）</view>
					<view class="admin-form">
						<input v-model="resetForm.bottle_no" class="text-pill" placeholder="瓶号（如 42）" @input="clearLoadedResetHead" />
						<AppButton size="sm" kind="ghost" :disabled="resetLoadingHead" @click="loadResetHead">{{ resetLoadingHead ? '读取中…' : '核对现态' }}</AppButton>
						<text v-if="resetLoadedHead" class="admin-feedback">
							现态：{{ resetLoadedHead.state_label || '未建环' }}（版本 v{{ resetLoadedHead.revision }}）
						</text>
						<picker :range="resetStateOptions" range-key="label" :value="resetStateIndex" @change="onResetStatePick">
							<view class="date-pill">{{ resetStateOptions[resetStateIndex].label }}</view>
						</picker>
						<input v-if="resetTargetState === 'at_customer'" v-model="resetForm.customer_id" class="text-pill" placeholder="客户 ID" />
						<input v-if="resetTargetState === 'on_truck_full' || resetTargetState === 'on_truck_empty'" v-model="resetForm.plate" class="text-pill" placeholder="车牌号" />
						<input v-if="resetTargetState === 'at_station_full'" v-model="resetForm.gross_weight" class="text-pill" placeholder="毛重 kg" />
						<input v-model="resetForm.reason" class="text-pill text-pill--wide" placeholder="必填：现场盘点或纠偏原因" />
						<AppButton size="sm" kind="primary" :disabled="resetBusy || !resetLoadedHead" @click="submitReset">{{ resetBusy ? '提交中…' : '确认复位' }}</AppButton>
					</view>
					<text v-if="resetFeedback" class="admin-feedback">{{ resetFeedback }}</text>
				</view>
			</view>
		</view>
	</AppPage>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import AppPage from '@/components/base/AppPage.vue'
import AppButton from '@/components/base/AppButton.vue'
import { getUser } from '@/services/auth'
import { getBottleCycleDashboardV1, getBottleCycleDetailV1, resetBottleCycleAdminV1 } from '@/services/api/bottleCycle'

const currentUser = getUser() || {}
const isSuperAdmin = computed(() => currentUser.role === 'superadmin')

function bjtDay(offsetDays = 0) {
	const ms = Date.now() + 8 * 3600000 + offsetDays * 86400000
	return new Date(ms).toISOString().slice(0, 10)
}

const presets = [
	{ key: '7d', label: '近7天' },
	{ key: '30d', label: '近30天' },
	{ key: 'month', label: '本月' }
]
const qualityFilters = [
	{ value: '', label: '全部' },
	{ value: 'clean_ble', label: '全硬件闭环' },
	{ value: 'deferred_double', label: '延期双称' },
	{ value: 'direct_resale', label: '同车转售' },
	{ value: 'label_carried', label: '标签出瓶' },
	{ value: 'web_manual', label: '电脑补录' },
	{ value: 'anomaly', label: '待核异常' }
]
const resetStateOptions = [
	{ value: 'at_station_unloaded', label: '在站空瓶(待回秤)' },
	{ value: 'at_station_full', label: '在站重瓶(待装车)' },
	{ value: 'on_truck_full', label: '在车重瓶' },
	{ value: 'on_truck_empty', label: '在车空瓶' },
	{ value: 'at_customer', label: '在客户' },
	{ value: '', label: '仅关闭本轮(报废/遗失)' }
]

const activePreset = ref('7d')
const activeTab = ref('cycles')
const rankDim = ref('by_plate')
const showScope = ref(false)
const expandedId = ref('')
const loading = ref(false)
const error = ref('')
const page = ref(1)
const dashboard = ref(null)

const filters = ref({
	dateStart: bjtDay(-6),
	dateEnd: bjtDay(0),
	bottleNo: '',
	plate: '',
	quality: ''
})

const resetStateIndex = ref(0)
const resetBusy = ref(false)
const resetLoadingHead = ref(false)
const resetLoadedHead = ref(null)
const resetFeedback = ref('')
const resetForm = ref({ bottle_no: '', reason: '', customer_id: '', plate: '', gross_weight: '' })
const resetTargetState = computed(() => resetStateOptions[resetStateIndex.value]?.value || '')
let loadSeq = 0
let resetDraftKey = ''
let resetDraftOpId = ''

const seg = computed(() => dashboard.value?.segments || null)
const items = computed(() => dashboard.value?.items || [])
const stuckItems = computed(() => dashboard.value?.radar?.stuck_items || [])
const radarReady = computed(() => !error.value && dashboard.value?.complete === true && Boolean(dashboard.value?.radar))
const radarStuckCount = computed(() => Number(dashboard.value?.radar?.stuck_count || 0))
const activeRankRows = computed(() => dashboard.value?.rankings?.[rankDim.value] || [])
const missedUnloadRows = computed(() => dashboard.value?.rankings?.missed_unload_by_plate || [])
const missedUnloadCount = computed(() => Number(dashboard.value?.totals?.missed_unload_scan_count || 0))
const bypassOutRows = computed(() => dashboard.value?.rankings?.bypass_out_items || [])
const bypassOutCount = computed(() => Number(dashboard.value?.totals?.bypass_out_count || 0))
function filterByBottle(bottleNo) {
	if (!bottleNo) return
	filters.value.bottleNo = String(bottleNo)
	activeTab.value = 'cycles'
	void load(true)
}

const policySubtitle = computed(() => {
	const p = dashboard.value?.policy
	if (!p) return '全链路四段损耗 · 实时轮次'
	if (p.enabled === false) return '闭环写入已暂停（运维开关）'
	return p.mode === 'enforced'
		? `闭环门禁已生效（切点 ${p.cutoff_day || '-'}）`
		: '伴跑记录模式（已入主事务，不强制拦截）'
})

const stateDistribution = computed(() => {
	const counts = dashboard.value?.radar?.state_counts || {}
	const labels = dashboard.value?.state_labels || {}
	return Object.keys(counts).map(key => ({ key, label: labels[key] || key, count: counts[key] || 0 }))
})

function num(v) {
	return v == null || !Number.isFinite(Number(v)) ? '0' : String(Number(v))
}

function fmtKg(v) {
	if (v == null || !Number.isFinite(Number(v))) return '—'
	return `${Number(v).toFixed(1)} kg`
}

function fmtSignedKg(v) {
	if (v == null || !Number.isFinite(Number(v))) return '—'
	const n = Number(v)
	return `${n > 0 ? '+' : ''}${n.toFixed(1)} kg`
}

function deltaClass(v) {
	const n = Number(v)
	if (!Number.isFinite(n) || n === 0) return ''
	return n > 0 ? 'tone-danger' : 'tone-ok'
}

function fmtTime(ms) {
	if (!(Number(ms) > 0)) return ''
	return new Date(Number(ms) + 8 * 3600000).toISOString().slice(5, 16).replace('T', ' ')
}

function applyPreset(key) {
	activePreset.value = key
	const today = bjtDay(0)
	if (key === '7d') { filters.value.dateStart = bjtDay(-6); filters.value.dateEnd = today }
	else if (key === '30d') { filters.value.dateStart = bjtDay(-29); filters.value.dateEnd = today }
	else { filters.value.dateStart = `${today.slice(0, 7)}-01`; filters.value.dateEnd = today }
	load(true)
}

function onDateChange(field, event) {
	activePreset.value = ''
	filters.value[field] = event?.detail?.value || ''
}

function selectQuality(val) {
	filters.value.quality = val
	load(true)
}

function toggleExpand(id) {
	expandedId.value = expandedId.value === id ? '' : id
}

function turnPage(next) {
	page.value = next
	load(false)
}

async function load(resetPage = false) {
	if (resetPage) page.value = 1
	const seq = ++loadSeq
	loading.value = true
	error.value = ''
	try {
		const res = await getBottleCycleDashboardV1({ ...filters.value, page: page.value, pageSize: 30 })
		if (seq !== loadSeq) return
		if (res?.code !== 0) {
			dashboard.value = null
			error.value = res?.msg || '闭环损耗读取失败'
			return
		}
		dashboard.value = res.data
	} catch (err) {
		if (seq !== loadSeq) return
		dashboard.value = null
		error.value = err?.message || '网络异常，请重试'
	} finally {
		if (seq === loadSeq) loading.value = false
	}
}

function onResetStatePick(event) {
	resetStateIndex.value = Number(event?.detail?.value || 0)
}

function getStableResetOperationId(payload) {
	const draftKey = JSON.stringify([payload.bottle_no, payload.target_state, payload.customer_id, payload.plate, payload.gross_weight, payload.reason])
	if (draftKey !== resetDraftKey || !resetDraftOpId) {
		resetDraftKey = draftKey
		resetDraftOpId = `web_reset_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
	}
	return resetDraftOpId
}

function clearLoadedResetHead() {
	resetLoadedHead.value = null
}

async function loadResetHead() {
	resetFeedback.value = ''
	const bottleNo = resetForm.value.bottle_no.trim()
	if (!bottleNo) {
		resetFeedback.value = '请先输入瓶号再核对现态'
		return
	}
	resetLoadingHead.value = true
	try {
		const detailRes = await getBottleCycleDetailV1({ bottleNo })
		if (detailRes?.code !== 0) {
			resetLoadedHead.value = null
			resetFeedback.value = detailRes?.msg || '读取钢瓶现态失败，禁止盲目复位'
			return
		}
		const head = detailRes?.data?.head || null
		resetLoadedHead.value = {
			bottle_no: bottleNo.toUpperCase(),
			state_label: head?.state_label || '未建环',
			revision: Number(head?.revision || 0)
		}
	} catch (err) {
		resetLoadedHead.value = null
		resetFeedback.value = err?.message || '读取钢瓶现态失败，请重试'
	} finally {
		resetLoadingHead.value = false
	}
}

async function submitReset() {
	resetFeedback.value = ''
	const bottleNo = resetForm.value.bottle_no.trim()
	const reason = resetForm.value.reason.trim()
	if (!bottleNo || !reason) {
		resetFeedback.value = '请填写瓶号与复位原因'
		return
	}
	if (!resetLoadedHead.value || resetLoadedHead.value.bottle_no !== bottleNo.toUpperCase()) {
		resetFeedback.value = '请先点击「核对现态」确认当前版本后再提交复位'
		return
	}
	const targetState = resetTargetState.value
	if (targetState === 'at_customer' && !resetForm.value.customer_id.trim()) {
		resetFeedback.value = '复位为「在客户」时必须填写客户 ID'
		return
	}
	if ((targetState === 'on_truck_full' || targetState === 'on_truck_empty') && !resetForm.value.plate.trim()) {
		resetFeedback.value = '复位为「在车」状态时必须填写车牌号'
		return
	}
	if (targetState === 'at_station_full' && !(Number(resetForm.value.gross_weight) > 0)) {
		resetFeedback.value = '复位为「在站重瓶」时必须填写有效毛重'
		return
	}
	resetBusy.value = true
	try {
		const payload = {
			bottle_no: bottleNo,
			target_state: targetState,
			customer_id: resetForm.value.customer_id.trim(),
			plate: resetForm.value.plate.trim(),
			gross_weight: resetForm.value.gross_weight ? Number(resetForm.value.gross_weight) : undefined,
			reason,
			expected_revision: resetLoadedHead.value.revision
		}
		const operationId = getStableResetOperationId(payload)
		const res = await resetBottleCycleAdminV1({
			...payload,
			operation_id: operationId
		})
		resetFeedback.value = res?.code === 0 ? '已完成盘点复位' : (res?.msg || '复位失败')
		if (res?.code === 0) {
			resetDraftKey = ''
			resetDraftOpId = ''
			resetLoadedHead.value = null
			resetForm.value = { bottle_no: '', reason: '', customer_id: '', plate: '', gross_weight: '' }
			await load(false)
		}
	} catch (err) {
		resetFeedback.value = err?.message || '复位失败'
	} finally {
		resetBusy.value = false
	}
}

onMounted(() => load(true))
</script>

<style scoped>
.closure { display: flex; flex-direction: column; gap: 14px; }
.closure__scope { padding: 10px 12px; border-radius: 8px; background: var(--crm-bg); color: var(--crm-text-muted); font-size: 12px; line-height: 1.6; display: flex; flex-direction: column; gap: 4px; }
.closure__toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
.closure__presets, .closure__inputs, .quality-strip { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.chip { border: 1px solid var(--crm-border); background: #fff; color: var(--crm-text); border-radius: 999px; padding: 4px 12px; font-size: 12px; line-height: 1.4; }
.chip--sm { padding: 3px 10px; font-size: 12px; }
.chip--active { background: var(--crm-primary); border-color: var(--crm-primary); color: #fff; }
.date-pill, .text-pill { height: 32px; line-height: 32px; padding: 0 10px; border: 1px solid var(--crm-border); border-radius: 6px; background: #fff; font-size: 12px; color: var(--crm-text); }
.text-pill { width: 92px; }
.text-pill--wide { width: 220px; }
.sep { color: var(--crm-text-muted); font-size: 12px; }
.closure__alert { padding: 10px 12px; border-radius: 8px; background: #fff7ed; color: #c2410c; font-size: 13px; }
.kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
.kpi-card { background: #fff; border: 1px solid var(--crm-border); border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 4px; }
.kpi-card--clickable { cursor: pointer; }
.kpi-card__label { font-size: 12px; color: var(--crm-text-muted); }
.kpi-card__value { font-size: 20px; font-weight: 700; font-variant-numeric: tabular-nums; color: var(--crm-text); }
.kpi-card__meta { font-size: 11px; color: var(--crm-text-muted); }
.tone-danger { color: #dc2626; }
.tone-ok { color: #15803d; }
.tabs { display: flex; gap: 8px; border-bottom: 1px solid var(--crm-border); }
.tab { background: transparent; border: 0; border-bottom: 2px solid transparent; padding: 8px 12px; font-size: 13px; color: var(--crm-text-muted); }
.tab--active { border-bottom-color: var(--crm-primary); color: var(--crm-primary); font-weight: 600; }
.panel { background: #fff; border: 1px solid var(--crm-border); border-radius: 10px; padding: 12px; display: flex; flex-direction: column; gap: 12px; }
.empty { padding: 24px 0; text-align: center; color: var(--crm-text-muted); font-size: 13px; }
.cycle-list { display: flex; flex-direction: column; gap: 8px; }
.cycle-row { border: 1px solid var(--crm-border-weak, #eef2f7); border-radius: 8px; overflow: hidden; }
.cycle-row__main { padding: 10px 12px; display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px; cursor: pointer; }
.cycle-row__left { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.cycle-row__bottle { font-size: 14px; font-weight: 600; }
.cycle-row__sub { font-size: 12px; color: var(--crm-text-muted); }
.cycle-row__nums { display: flex; gap: 16px; }
.mini-metric { display: flex; flex-direction: column; align-items: flex-end; }
.mini-metric__k { font-size: 11px; color: var(--crm-text-muted); }
.mini-metric__v { font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; }
.badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; }
.badge--success { background: #dcfce7; color: #166534; }
.badge--info { background: #dbeafe; color: #1d4ed8; }
.badge--warning { background: #fef3c7; color: #92400e; }
.badge--danger { background: #fee2e2; color: #b91c1c; }
.badge--neutral { background: #f1f5f9; color: #475569; }
.step-ladder { background: #f8fafc; border-top: 1px solid #eef2f7; padding: 8px 12px; display: flex; flex-direction: column; gap: 6px; }
.step-item { display: grid; grid-template-columns: 1.5fr 1fr 0.7fr 0.7fr; gap: 8px; font-size: 12px; font-variant-numeric: tabular-nums; }
.step-item__time { color: var(--crm-text-muted); }
.step-item__weight, .step-item__delta { text-align: right; font-weight: 500; }
.rank-table { display: flex; flex-direction: column; }
.rank-row { display: grid; grid-template-columns: 1.3fr 0.6fr 0.9fr 0.9fr 0.9fr; gap: 8px; padding: 8px 4px; border-bottom: 1px solid #f1f5f9; font-size: 13px; font-variant-numeric: tabular-nums; align-items: center; }
.rank-row--head { font-size: 11px; color: var(--crm-text-muted); font-weight: 600; }
.rank-row__name, .rank-row__strong { font-weight: 600; }
.state-strip { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 8px; }
.state-pill { padding: 8px 10px; border-radius: 8px; background: #f8fafc; display: flex; justify-content: space-between; align-items: center; font-size: 12px; }
.state-pill__count { font-size: 15px; font-weight: 700; }
.subhead { font-size: 13px; font-weight: 600; color: var(--crm-text); margin-top: 4px; }
.admin-box { margin-top: 8px; padding-top: 12px; border-top: 1px dashed var(--crm-border); display: flex; flex-direction: column; gap: 8px; }
.admin-form { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.admin-feedback { font-size: 12px; color: var(--crm-primary); }
.pager { display: flex; justify-content: center; align-items: center; gap: 12px; padding-top: 6px; }
.pager__info { font-size: 12px; color: var(--crm-text-muted); }
@media (max-width: 768px) {
	.kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
	.rank-row { grid-template-columns: 1.2fr 0.5fr 0.8fr 0.8fr 0.8fr; font-size: 12px; }
}
</style>
