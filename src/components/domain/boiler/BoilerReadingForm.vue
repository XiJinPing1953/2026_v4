<template>
	<view class="meter-form">
		<text class="form-heading">{{ title }}</text>
		<view v-if="pending" class="notice" role="status">
			<text>{{ pending.data.day }} · 表数 <text class="reading-number">{{ groupLongReading(pending.data.value) || pending.data.value }} m³</text>，保存结果待确认。</text>
			<AppButton size="sm" :loading="busy" @click="recover">查询原提交结果</AppButton>
			<AppButton v-if="retryable" size="sm" kind="outline" :disabled="busy" @click="submitPending">
				按原内容重试
			</AppButton>
		</view>
		<template v-else>
			<view class="fields">
				<label>
					<text>{{ swap ? '换表日期' : '晨读日期' }}</text>
					<picker
						mode="date"
						:value="form.day"
						:end="today"
						:disabled="!!record"
						@change="form.day = $event.detail.value">
						<view class="control">{{ form.day }}</view>
					</picker>
				</label>
				<template v-if="swap">
					<label>
						<text>换表时间</text>
						<picker
							mode="time"
							:value="form.time"
							:disabled="!!record"
							@change="form.time = $event.detail.value">
							<view class="control">{{ form.time }}</view>
						</picker>
					</label>
					<label>
						<text>与当天晨读的顺序</text>
						<picker
							:range="['晨读之后', '晨读之前']"
							:value="form.side === 'after' ? 0 : 1"
							:disabled="!!record"
							@change="form.side = Number($event.detail.value) === 0 ? 'after' : 'before'">
							<view class="control">{{ form.side === 'after' ? '晨读之后' : '晨读之前' }}</view>
						</picker>
					</label>
					<label class="meter-field">
						<text>旧表止数（m³）</text>
						<input v-model="form.closing" class="control number-input" type="digit" placeholder="缺失可留空" />
						<text v-if="closingCheck" class="reading-check">核对　{{ closingCheck }} m³</text>
					</label>
				</template>
				<label class="meter-field">
					<text>{{ swap ? '新表起数' : '累计表数' }}（m³）</text>
					<input v-model="form.value" class="control number-input" type="digit" placeholder="照表输入完整数字" />
					<text v-if="readingCheck" class="reading-check">核对　{{ readingCheck }} m³</text>
				</label>
				<label v-if="record || swap">
					<text>{{ record ? '更正原因' : '换表原因' }}</text>
					<input v-model="form.reason" class="control" maxlength="200" placeholder="请填写原因" />
				</label>
			</view>
			<text v-if="form.value && !context && !previewError" class="hint" role="status">正在核对表数…</text>
			<text v-if="context?.prior" class="hint">
				上次晨读 {{ context.prior.day }} · <text class="reading-number">{{ volume(context.prior.value) }} m³</text>
			</text>
			<text v-if="context?.next" class="hint">
				后一笔{{ context.next.kind === 'reading' ? '晨读' : '换表' }} {{ context.next.day }} ·
				<text class="reading-number">{{ volume(context.next.kind === 'reading' ? context.next.value : context.next.closing) }} m³</text>
			</text>
			<text v-if="context?.interval" class="hint">
				{{ intervalLabel
				}}{{ context.interval.amount == null ? '换表资料待补' : volume(context.interval.amount) + ' m³' }}
			</text>
			<text v-else-if="context && !context.prior && !swap" class="hint">此笔为起始晨读。</text>
			<text v-if="existingOther" class="notice">
				该日已登记 <text class="reading-number">{{ volume(context.existing.value) }} m³</text>，如需修改请到台账更正。
			</text>
			<view class="actions">
				<AppButton size="sm" :disabled="!ready || busy" :loading="busy" @click="save">
					{{ record ? '保存更正' : swap ? '保存换表' : '保存表数' }}
				</AppButton>
				<AppButton size="sm" kind="outline" :disabled="busy" @click="$emit('cancel')">取消</AppButton>
			</view>
		</template>
		<text v-if="error || previewError" role="alert" class="error">{{ error || previewError }}</text>
	</view>
</template>
<script setup>
import { computed, reactive, ref, watch, onBeforeUnmount } from 'vue'
import AppButton from '@/components/base/AppButton.vue'
import { boilerCall, stationNow, volume, pendingKey, pendingOperation } from '@/services/api/boiler'
const props = defineProps({ record: Object, exchange: Boolean, date: String })
const emit = defineEmits(['saved', 'cancel'])
const swap = props.exchange || props.record?.kind === 'exchange'
const today = computed(() => props.date || stationNow().slice(0, 10))
const title = props.record ? (swap ? '更正换表记录' : '更正晨读') : swap ? '登记换表或归零' : '登记晨读'
const row = props.record
const form = reactive({
	kind: swap ? 'exchange' : 'reading',
	day: row?.day || props.date || today.value,
	time: row?.time || stationNow().slice(11),
	side: row?.side || 'after',
	value: row ? String(row.value / 10000) : '',
	closing: row?.closing != null ? String(row.closing / 10000) : '',
	reason: ''
})
// 仅分组显示核对值，提交和更正继续使用输入框内的原始字符串。
function groupLongReading(input) {
	const match = /^(\d{5,10})(\.\d{1,4})?$/.exec(input)
	return match ? match[1].replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (match[2] || '') : ''
}
const readingCheck = computed(() => groupLongReading(form.value))
const closingCheck = computed(() => groupLongReading(form.closing))
const context = ref(null),
	error = ref(''),
	previewError = ref(''),
	busy = ref(false)
const pending = ref(pendingOperation()),
	retryable = ref(false)
const existingOther = computed(() => {
	const existing = context.value?.existing
	if (row || !existing || !form.value.trim()) return false
	return (
		Number(form.value) !== existing.value / 10000 ||
		(swap &&
			((form.closing === '' ? null : Number(form.closing)) !==
				(existing.closing == null ? null : existing.closing / 10000) ||
				form.reason.trim() !== existing.reason))
	)
})
const ready = computed(
	() => context.value && !existingOther.value && form.value.trim() && (!(row || swap) || form.reason.trim())
)
const intervalLabel = computed(() => {
	const i = context.value.interval
	return (i.from === i.to ? i.from + ' 用量' : i.from + ' 至 ' + i.to + ' 合计') + ' · '
})
let ticket = 0,
	timer
watch(
	[form, pending],
	() => {
		const id = ++ticket
		clearTimeout(timer)
		context.value = null
		previewError.value = ''
		if (pending.value) return
		timer = setTimeout(async () => {
			try {
				const result = await boilerCall('boilerPreview', { ...form })
				if (id === ticket) context.value = result
			} catch (e) {
				if (id === ticket) previewError.value = e.message
			}
		}, 220)
	},
	{ deep: true, immediate: true, flush: 'sync' }
)
onBeforeUnmount(() => {
	ticket++
	clearTimeout(timer)
})
const storage = pendingKey()
function clearPending() {
	const stored = uni.getStorageSync(storage)
	if (stored?.data?.operationId === pending.value?.data?.operationId) uni.removeStorageSync(storage)
	pending.value = null
	retryable.value = false
}
function finish(result) {
	clearPending()
	emit('saved', result)
}
async function recover() {
	if (busy.value || !pending.value) return
	busy.value = true
	error.value = ''
	try {
		const { result } = await boilerCall('boilerReceipt', { operationId: pending.value.data.operationId })
		if (result) finish(result)
		else {
			retryable.value = true
			error.value = '尚未查到回执，可以按原内容重试。'
		}
	} catch (e) {
		error.value = e.message
	} finally {
		busy.value = false
	}
}
async function submitPending() {
	if (busy.value || !pending.value) return
	busy.value = true
	error.value = ''
	try {
		const p = pending.value
		const result = await boilerCall(p.action, p.data)
		finish(result)
	} catch (e) {
		error.value = e.message
		if ([400, 403, 409].includes(e.code)) clearPending()
	} finally {
		busy.value = false
	}
}
async function save() {
	if (!ready.value || busy.value || pending.value) return
	const existing = pendingOperation()
	if (existing) {
		pending.value = existing
		return
	}
	const data = {
		...form,
		version: row?.version ?? null,
		operationId: 'boiler_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2)
	}
	const p = { action: row ? 'boilerCorrect' : swap ? 'boilerExchange' : 'boilerCreate', data }
	try {
		uni.setStorageSync(storage, p)
	} catch {
		error.value = '无法保存本次操作号，请检查浏览器存储'
		return
	}
	pending.value = p
	await submitPending()
}
</script>
<style scoped>
.meter-form,
.notice {
	display: flex;
	flex-direction: column;
	gap: 10px;
}
.meter-form {
	padding: 16px 0 4px;
	border-top: 1px solid var(--crm-border);
	margin-top: 12px;
}
.form-heading {
	font-size: 16px;
	font-weight: 600;
}
.fields,
.actions {
	display: flex;
	gap: 10px;
	flex-wrap: wrap;
	align-items: flex-end;
}
.fields label {
	display: grid;
	gap: 5px;
	font-size: 14px;
	min-width: 145px;
	max-width: 100%;
}
.control {
	box-sizing: border-box;
	min-width: 0;
	padding: 8px 10px;
	border: 1px solid var(--crm-border);
	border-radius: 5px;
	background: #fff;
	font-size: 16px;
	height: 40px;
}
.hint,
.notice,
.error {
	font-size: 14px;
	line-height: 1.5;
}
.hint {
	color: #43566a;
}
.number-input, .reading-number, .reading-check {
	font-variant-numeric: tabular-nums;
}
.reading-number, .reading-check {
	white-space: nowrap;
}
.reading-check {
	color: #43566a;
	font-size: 14px;
}
.error,
.notice {
	color: #884508;
}
@media (max-width: 550px) {
	.fields {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(135px, 1fr));
	}
	.fields label {
		min-width: 0;
	}
	.fields .meter-field {
		grid-column: 1 / -1;
	}
	.control {
		width: 100%;
	}
}
</style>
