<template>
	<view class="ledger">
		<AppSection title="用气统计">
			<template #actions>
				<picker
					mode="date"
					fields="month"
					:value="month"
					:end="stationNow().slice(0, 10)"
					@change="changeMonth">
					<view class="month">{{ month }} ▾</view>
				</picker>
			</template>
			<view v-if="report" class="totals">
				<view>
					<text class="muted">{{ totalLabel }}</text>
					<text class="total">{{ report.knownIntervals ? volume(report.known) + ' m³' : '—' }}</text>
				</view>
				<text v-if="report.current && report.through" class="muted">
					统计区间 {{ report.from }} 至 {{ report.through }}
				</text>
				<text v-if="report.pendingDays" class="muted">{{ report.pendingDays }} 天的逐日用量待核</text>
				<text v-if="!report.firstDay" class="muted">登记首笔晨读后开始统计。</text>
			</view>
			<text v-else>{{ error || '读取中…' }}</text>
			<view class="tools">
				<AppButton v-if="error" size="sm" kind="outline" @click="refresh">重试</AppButton>
				<AppButton v-if="canCreate" size="sm" @click="edit('reading')">登记表数</AppButton>
				<AppButton v-if="canUpdate" kind="outline" size="sm" @click="edit('exchange')">登记换表</AppButton>
			</view>
		</AppSection>
		<AppSection v-if="editor" :key="editorKey" class="editor" title="抄表登记">
			<BoilerReadingForm
				:record="selected"
				:exchange="editor === 'exchange'"
				@saved="saved"
				@cancel="editor = ''" />
		</AppSection>
		<template v-if="report">
			<AppSection v-if="report.intervals.length" title="跨日实抄区间">
				<view v-for="i in report.intervals" :key="i.start" class="line">
					<text>{{ i.start }} 至 {{ i.end }}</text>
					<text>{{ i.amount == null ? '换表资料待核' : volume(i.amount) + ' m³' }}</text>
					<text class="muted">{{ i.inside ? '计入本期已核量' : '跨月待分' }}</text>
				</view>
			</AppSection>
			<AppSection title="逐日用量">
				<text v-if="!report.days.length" class="muted">本月暂无可统计的用气日。</text>
				<view v-for="day in report.days" :key="day.day" class="line">
					<text>{{ day.day }}</text>
					<view class="readings muted">
						<text class="reading-number">起 {{ volume(day.start) }}{{ day.start == null ? '' : ' m³' }}</text>
						<text class="reading-number">止 {{ volume(day.end) }}{{ day.end == null ? '' : ' m³' }}</text>
						<text v-if="day.exchanges">含换表</text>
					</view>
					<text :class="day.amount == null ? 'pending' : 'measure'">
						{{ day.status || volume(day.amount) + ' m³' }}
					</text>
				</view>
			</AppSection>
			<AppSection title="原始抄表与换表记录">
				<text v-if="!report.records.length" class="muted">所选月份暂无登记。</text>
				<view v-for="r in report.records" :key="r._id" class="line">
					<view>
						<text>{{ r.day }} {{ r.kind === 'reading' ? '晨读' : r.time + ' 换表' }}</text>
						<text class="muted block">
							{{ r.actor }}{{ r.version > 1 ? ' · 已更正' : ''
							}}{{ r.reason ? ' · ' + r.reason : '' }}
						</text>
					</view>
					<view class="readings">
						<text v-if="r.kind === 'exchange'" class="reading-number">旧 {{ volume(r.closing) }} m³</text>
						<text class="reading-number">{{ r.kind === 'exchange' ? '新 ' : '' }}{{ volume(r.value) }} m³</text>
					</view>
					<AppButton v-if="canUpdate" size="sm" kind="outline" @click="edit(r.kind, r)">更正</AppButton>
				</view>
			</AppSection>
		</template>
	</view>
</template>
<script setup>
import { ref, computed, watch, nextTick, onBeforeUnmount } from 'vue'
import AppSection from '@/components/base/AppSection.vue'
import AppButton from '@/components/base/AppButton.vue'
import BoilerReadingForm from './BoilerReadingForm.vue'
import { boilerCall, boilerPath, stationNow, volume } from '@/services/api/boiler'
import { canPageAction } from '@/services/pageAcl'
const props = defineProps({ visible: Boolean })
const month = ref(stationNow().slice(0, 7)),
	report = ref(null),
	error = ref('')
const editor = ref(''),
	selected = ref(null),
	editorKey = ref(0)
const canCreate = computed(() => canPageAction(boilerPath, 'create')),
	canUpdate = computed(() => canPageAction(boilerPath, 'update'))
const totalLabel = computed(() =>
	report.value.complete ? (report.value.current ? '本月累计' : '整月用量') : '已核用量'
)
let ticket = 0
async function refresh() {
	const id = ++ticket
	error.value = ''
	try {
		const result = await boilerCall('boilerMonth', { month: month.value })
		if (id === ticket) report.value = result
	} catch (e) {
		if (id === ticket) {
			report.value = null
			error.value = e.message
		}
	}
}
function changeMonth(e) {
	const value = e.detail.value.slice(0, 7)
	if (month.value === value) return
	month.value = value
	editor.value = ''
	report.value = null
}
watch(
	[() => props.visible, month],
	([visible]) => {
		if (visible) refresh()
		else ticket++
	},
	{ immediate: true }
)
onBeforeUnmount(() => {
	ticket++
})
function edit(mode, record = null) {
	editor.value = mode
	selected.value = record
	editorKey.value++
	nextTick(() => uni.pageScrollTo({ selector: '.editor', duration: 180 }))
}
function saved() {
	editor.value = ''
	uni.showToast({ title: '已保存', icon: 'success' })
	refresh()
}
</script>
<style scoped>
.ledger {
	display: grid;
	gap: 14px;
	max-width: 1000px;
	margin: auto;
}
.month {
	font-size: 16px;
	color: #145b65;
	padding: 8px;
}
.totals,
.tools,
.line {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 10px 20px;
}
.total {
	display: block;
	font-size: 26px;
	font-weight: 650;
	color: #164d55;
	font-variant-numeric: tabular-nums;
}
.tools {
	margin-top: 12px;
	gap: 8px;
}
.muted,
.pending {
	font-size: 14px;
	color: #516173;
}
.pending {
	color: #865511;
}
.line {
	display: grid;
	grid-template-columns: minmax(100px, 1fr) minmax(190px, 1.5fr) minmax(100px, 1fr);
	padding: 10px 0;
	border-bottom: 1px solid var(--crm-border-weak);
	font-size: 15px;
}
.line:last-child {
	border: 0;
}
.line button {
	justify-self: start;
}
.measure {
	font-weight: 600;
}
.block {
	display: block;
}
.readings {
	display: flex;
	flex-wrap: wrap;
	gap: 2px 12px;
	align-items: baseline;
}
.reading-number {
	white-space: nowrap;
	font-variant-numeric: tabular-nums;
}
@media (max-width: 580px) {
	.line {
		grid-template-columns: 1fr auto;
		gap: 4px 8px;
	}
	.line > :nth-child(2) {
		grid-row: 2;
		grid-column: 1/-1;
	}
	.line > :nth-child(3) {
		grid-row: 1;
		grid-column: 2;
		text-align: right;
	}
	.totals {
		align-items: flex-start;
		flex-direction: column;
		gap: 5px;
	}
}
</style>
