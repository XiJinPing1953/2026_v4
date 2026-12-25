<template>
	<AppPage class="pda-compact-page pda-compact-page--inner native-sale" hideBottleQuery>
		<text v-if="sale.crewNotice.value" class="warning-text">{{ sale.crewNotice.value }}</text>
		<text v-if="sale.contextIssue.value || sale.vehicleNotice.value" class="warning-text">{{ sale.contextIssue.value || sale.vehicleNotice.value }}</text>
		<AppButton v-if="sale.contextIssue.value && !submissionLocked" kind="outline" :disabled="busy" @click="sale.restartContext()">重新核对销售资料</AppButton>
		<AppButton v-if="sale.vehicleRevoked.value && !submissionLocked" kind="outline" :disabled="busy" @click="discard">放弃本单草稿</AppButton>
		<view v-if="!flow" class="printer-bar">
			<text class="printer-status">{{ driverSaleFeedback(printer.status.value, '打印机连接异常，请重新连接。') }}</text>
			<AppButton kind="ghost" :disabled="printer.busy.value || printer.connecting.value" @click="printer.connect">{{ printer.connecting.value ? '连接中…' : printer.connected.value ? '更换打印机' : '连接打印机' }}</AppButton>
			<AppButton v-if="printer.busy.value" kind="outline" @click="printer.stop">停止打印</AppButton>
		</view>
		<view v-if="!receipt && !draftStatus.available" class="sale-steps" aria-label="销售步骤">
			<view v-for="(title, index) in titles" :key="title" :class="['sale-step', step === index + 1 && 'sale-step--active']">
				<text>{{ index + 1 }} {{ title }}</text>
			</view>
		</view>
		<view v-if="draftStatus.available" class="notice">
			<text class="strong">有一单还没处理完</text>
			<view class="buttons"><AppButton @click="restore">继续这单</AppButton><AppButton kind="outline" @click="discard">放弃草稿</AppButton></view>
		</view>
		<text v-if="draftStatus.state === 'error'" class="error">{{ driverSaleFeedback(draftStatus.message, '无法读取草稿，请联系办公室。') }}</text>
		<view v-if="receipt" class="notice" aria-live="polite">
			<text class="strong">{{ receipt.sourceSaved ? '销售单已保存' : submitting ? '正在确认保存结果' : receipt.sourceSaved === false ? '本单需核对' : '保存结果待确认' }}</text>
			<text v-if="receipt.sourceSaved || !submitting">{{ driverReceiptSummary(receipt) }}</text>
			<text v-for="(warning, index) in driverReceiptWarnings(receipt)" :key="index" class="error">{{ warning }}</text>
			<view class="receipt-actions">
				<AppButton v-if="!flow && receipt.sourceSaved === true && receipt.sourceExists !== false && receipt.saleId" :disabled="busy || submitting || printer.busy.value" @click="startAppend(receipt.saleId)">补录本单</AppButton>
				<AppButton v-if="receipt.sourceSaved === true" :disabled="submitting || printer.busy.value" @click="openNext">开下一单</AppButton>
				<AppButton v-if="!flow && receipt.sourceSaved === true && receipt.sourceExists !== false && receipt.saleId" kind="outline" :disabled="printer.busy.value" @click="printer.print(receipt.saleId)">补打两联</AppButton>
			</view>
		</view>
		<view v-if="changes.length" class="notice">
			<text class="strong">资料有变化，请核对</text>
			<text v-for="change in changes" :key="change">{{ driverSaleFeedback(change, '请重新核对客户和钢瓶资料。') }}</text>
			<AppButton :disabled="busy || locked" @click="applyChanges">更新资料，返回核对</AppButton>
		</view>
		<text v-if="error && (receipt?.sourceSaved === true || (step !== 2 && step !== 3))" class="error" role="alert">{{ driverSaleFeedback(error) }}</text>
		<view v-if="!draftStatus.available && receipt?.sourceSaved !== true" :class="['sale-content', locked && 'sale-content--locked']" :inert="locked || undefined">
			<view v-if="supportsNetworkLocation && !locationConsent && step < 4" class="notice">
				<text class="strong">出回瓶定位授权</text>
				<text>{{ locationDisclosure }}</text>
				<AppButton kind="ghost" @click="openLocationPolicy">高德定位隐私说明</AppButton>
				<view class="buttons"><AppButton @click="setLocationConsent('amap')">同意定位</AppButton><AppButton kind="outline" @click="setLocationConsent('declined')">暂不授权</AppButton></view>
			</view>
			<view v-if="form.appendSource" class="notice">
				<text class="strong">补录本单 · {{ form.customerName }}</text>
				<text>原单 {{ form.appendSource.id }}<text v-if="!form.mobileHidePriceOnReceipt">　单价 {{ form.unitPrice }} {{ bottleSale ? '元/瓶' : '元/kg' }}</text></text>
				<view v-if="step === 2 || step === 3" class="buttons">
					<AppButton :kind="step === 2 ? 'primary' : 'outline'" :disabled="busy || locked" @click="changeStep(2)">补出瓶</AppButton>
					<AppButton :kind="step === 3 ? 'primary' : 'outline'" :disabled="busy || locked" @click="changeStep(3)">补回瓶</AppButton>
				</view>
				<AppButton v-if="step === 4" kind="outline" :disabled="busy || locked" @click="startAppend(form.appendSource.id, true)">重新核对原单</AppButton>
			</view>
			<template v-if="step === 1">
				<AppSection title="选客户">
					<PdaLookupSuggestField confirm-search :selected-id="form.customerId" :model-value="customerKeyword" label="客户名称" placeholder="手写客户名，或扫客户码" :disabled="busy || locked" :fetcher="searchCustomers" :map-item="mapCustomer" @update:modelValue="sale.setCustomerKeyword" @select="selectCustomer" />
					<view v-if="selectedCustomer" class="customer">
						<text class="strong">{{ selectedCustomer.name }}</text>
						<text v-if="selectedCustomer.contact || selectedCustomer.phone">{{ selectedCustomer.contact }} {{ selectedCustomer.phone }}</text>
						<text v-if="flow">按 m³ 流量结算，出瓶扫灌装复秤码，不打印小票</text>
						<text v-else-if="bottleSale">按瓶出售 · 单价 {{ form.unitPrice || '未设置' }} 元/瓶（扫瓶码或手输瓶号出回瓶，小票不显示公斤）</text>
						<text v-else>单价 {{ form.unitPrice || '未设置' }} 元/kg</text>
					</view>
					<text v-if="!selectedCustomer" class="customer-line">请先选择档案客户</text>
					<text v-if="sale.termsNotice.value" class="customer-line">{{ sale.termsNotice.value }}</text>
					<text v-if="pricingWarning" class="error">{{ pricingWarning }}</text>
				</AppSection>
				<view v-if="nonTodayDate" class="notice">
					<text class="error">当前销售日期为 {{ form.date }}，不是今天（{{ currentDate }}），请核对日期后再开单。</text>
					<AppButton kind="outline" :disabled="busy || locked" @click="useTodayDate">改为今天（{{ currentDate }}）</AppButton>
				</view>
				<AppButton kind="outline" :disabled="busy || locked" @click="otherOpen = !otherOpen">其他信息 {{ otherOpen ? '收起' : '展开' }}</AppButton>
				<view v-if="otherOpen" class="details">
					<AppButton v-if="supportsNetworkLocation && locationConsent" kind="outline" @click="manageLocationConsent">{{ locationConsent === 'amap' ? '撤回定位授权' : '授权出回瓶定位' }}</AppButton>
					<AppButton v-if="supportsNetworkLocation && locationConsent" kind="ghost" @click="openLocationPolicy">高德定位隐私说明</AppButton>
					<text>销售日期</text>
					<picker mode="date" :value="form.date" :disabled="busy || locked" @change="form.date = $event.detail.value"><view class="date-field">{{ form.date }}</view></picker>
					<PdaLookupSuggestField v-for="slot in ['delivery1', 'delivery2']" :key="slot" v-model="form[slot]" :label="slot === 'delivery1' ? '配送员一' : '配送员二'" :disabled="busy || locked" :fetcher="searchDeliveries" :map-item="mapDelivery" @select="sale.applyDeliverySelection(slot, $event)" />
					<text v-if="sale.boundVehicleOnly.value">车辆：{{ form.vehicleNo || '尚未绑定' }}</text>
					<PdaLookupSuggestField v-else v-model="form.vehicleNo" label="车辆" :disabled="busy || locked" :fetcher="searchVehicles" :map-item="mapVehicle" @select="sale.applyVehicleSelection" />
					<AppInput v-model="form.remark" label="备注（选填）" :disabled="busy || locked" />
				</view>
			</template>
			<template v-else-if="step === 2 || step === 3">
				<view class="direction-heading"><text class="strong">{{ directionLabel }}</text><text>{{ deferred || bottleSale ? `已登记 ${completeCount} 瓶` : `已称 ${completeCount} 瓶` }}</text></view>
				<text class="customer-line">客户：{{ form.customerName }}</text>
				<text v-if="deferred" class="notice">{{ bottleSale ? '扫瓶码或手输瓶号登记回瓶，回站后补称余气。' : '扫码登记回瓶，结算净重为 0 kg。回站后补称。' }}</text>
				<text v-else-if="bottleSale && direction === 'out'" class="notice">扫瓶码或手输瓶号登记出瓶，无需连接吊秤。</text>
				<text v-else-if="flow && direction === 'out'" class="notice">请扫描灌装复秤码，核对出瓶重量。</text>
				<PdaWeighScale v-else :minimum-weight="captureMinimum" :snapshot="snapshot" :selected="Boolean(current)" :captured="Boolean(current && weighed(current))" :locked-sample="Boolean(current && weighed(current))" :gross="current?.gross" :tare="current?.tare" :positive-net="direction === 'out'" :busy="busy" :disabled="locked" @connect="connect" @disconnect="disconnect" />
				<view class="current-bottle" aria-live="polite">
					<text class="strong">{{ current ? `${current.bottleNo} 号瓶` : `请扫描${directionLabel}` }}</text>
					<text v-if="current" :class="['weigh-label', weighed(current) ? 'weigh-label--ready' : 'weigh-label--pending']">{{ weighed(current) ? (deferred ? '待回站补称' : bottleSale ? '已登记' : current.weightSource === 'filling_reweigh' ? '已带入复秤' : '已称好') : '还没称好' }}</text>
					<text v-if="error" class="error" role="alert">{{ driverSaleFeedback(error) }}</text>
					<text v-else-if="message">{{ driverSaleFeedback(message) }}</text>
					<view v-if="!bottleSale && current && weighed(current)" class="weights"><text>毛重 {{ current.gross }}</text><text>皮重 {{ current.tare }}</text><text>净重 {{ current.net }} kg</text></view>
					<view v-if="current" class="buttons"><AppButton v-if="!deferred && !flow && !bottleSale" kind="outline" :disabled="busy || locked" @click="reweigh(current)">重新称重</AppButton><AppButton kind="ghost" :disabled="busy || locked" @click="remove(current)">删除</AppButton></view>
				</view>
				<view class="buttons"><AppButton v-if="(!deferred || bottleSale) && !flow" kind="ghost" :disabled="busy || locked" @click="toggleManual">{{ manualOpen ? '取消手输' : '手输瓶号' }}</AppButton><AppButton v-if="rows.length" kind="outline" @click="recordsOpen = !recordsOpen">本单 {{ rows.length }} 瓶 {{ recordsOpen ? '收起' : '查看' }}</AppButton></view>
				<view v-if="manualOpen && (!deferred || bottleSale) && !flow" class="manual-bottle">
					<PdaBottleSuggestField v-model="bottleInput" focus label="瓶号" placeholder="输入钢瓶编号" :disabled="busy || locked" @select="selectManualBottle" @confirm="addManualBottle">
						<template #action><AppButton :disabled="busy || locked || !bottleInput.trim()" @click="addManualBottle">确认瓶号</AppButton></template>
					</PdaBottleSuggestField>
				</view>
				<view v-if="recordsOpen && rows.length" class="bottle-list">
					<view v-for="row in rows" :key="row.rowId" :class="['bottle-row', row.rowId === currentId && 'bottle-row--current']">
						<view class="row-heading"><text class="strong">{{ row.bottleNo }} 号</text><text :class="['weigh-label', weighed(row) ? 'weigh-label--ready' : 'weigh-label--pending']">{{ weighed(row) ? (deferred ? '待回站补称' : bottleSale ? '已登记' : row.weightSource === 'filling_reweigh' ? '已带入复秤' : '已称好') : '还没称好' }}</text></view>
						<view v-if="!bottleSale" class="weights"><text>毛重 {{ row.gross || '—' }}</text><text>皮重 {{ row.tare || '—' }}</text><text>净重 {{ row.net || '—' }} kg</text></view>
						<view class="buttons"><AppButton v-if="!deferred && !flow && !bottleSale" kind="outline" :disabled="busy || locked" @click="reweigh(row)">重新称重</AppButton><AppButton kind="ghost" :disabled="busy || locked" @click="remove(row)">删除</AppButton></view>
					</view>
				</view>
			</template>
			<template v-else>
				<view v-if="form.appendSource" class="details"><text class="strong">原单明细</text><view v-for="group in originalGroups" :key="group.title"><text>{{ group.title }} {{ group.rows.length }} 瓶</text><view v-for="row in group.rows" :key="row.bottle_no"><text v-if="bottleSale">{{ row.bottle_no }} 号</text><text v-else>{{ row.bottle_no }} 号　毛 {{ row.gross }}　皮 {{ row.tare }}　净 {{ row.net }} kg</text></view></view><text class="strong">本次新增</text></view>
				<view class="customer"><text class="strong">{{ form.customerName }}</text><text>销售日期：{{ form.date }}</text><text>出瓶 {{ combinedOutCount }} 瓶 · 回瓶 {{ originalGroups[1].rows.length + backRows.length }} 瓶</text><text v-if="form.appendSource && !bottleSale">补录后净售 {{ combinedNet.toFixed(1) }} kg</text><text v-if="sale.termsNotice.value">{{ sale.termsNotice.value }}</text><text>结算客户：{{ selectedCustomer?.effective_settlement_customer_name || form.customerName }}</text><text v-if="!flow && !form.mobileHidePriceOnReceipt && bottleSale">单价 {{ form.unitPrice }} 元/瓶 · 计费 {{ combinedOutCount }} 瓶 · {{ form.appendSource ? '补录后整单气款' : '预计气款' }} {{ previewAmount }} 元</text><text v-else-if="!flow && !form.mobileHidePriceOnReceipt">单价 {{ form.unitPrice }} 元/kg · {{ form.appendSource ? '补录后整单气款' : '预计气款' }} {{ previewAmount }} 元</text></view>
				<view v-if="nonTodayDate" class="notice">
					<text class="error">当前销售日期为 {{ form.date }}，不是今天（{{ currentDate }}），请核对日期后再保存。</text>
					<AppButton kind="outline" :disabled="busy || locked" @click="useTodayDate">改为今天（{{ currentDate }}）</AppButton>
				</view>
				<text v-if="flow">本单不收款、不出票，流量在网页端结算。</text><text v-else-if="bottleSale">保存后直接打印两联（不体现公斤数）：留底联、客户联，底部可签名。</text><text v-else>保存后直接打印两联：留底联、客户联，底部可签名。</text>
				<view v-for="group in previewGroups" :key="group.title" class="details">
					<text class="strong">{{ group.title }} {{ group.rows.length }} 瓶</text>
					<text v-if="!group.rows.length">本次没有{{ group.title }}</text>
					<view v-for="row in group.rows" :key="row.rowId" class="preview-row"><text class="strong">{{ row.bottleNo }} 号</text><view v-if="!bottleSale" class="weights"><text>毛重 {{ row.gross }}</text><text>皮重 {{ row.tare }}</text><text>净重 {{ row.net }} kg</text></view></view>
				</view>
				<AppButton kind="outline" @click="previewDetailsOpen = !previewDetailsOpen">配送信息 {{ previewDetailsOpen ? '收起' : '展开' }}</AppButton>
				<view v-if="previewDetailsOpen" class="details">
					<text>日期：{{ form.date }}</text><text>配送员：{{ form.delivery1 || '未填写' }} {{ form.delivery2 }}</text><text>车辆：{{ form.vehicleNo || '未填写' }}</text>
					<text v-if="form.remark">备注：{{ form.remark }}</text>
				</view>
			</template>
			<view :class="['sale-footer', (keyboardOpen || manualOpen) && 'sale-footer--keyboard']">
				<AppButton v-if="step > (form.appendSource ? 2 : 1)" kind="outline" :disabled="busy || locked" @click="previous">上一步</AppButton>
				<AppButton v-if="step < 4" :loading="busy" :disabled="locked || !!sale.contextIssue.value || pendingManual || (step === 1 ? !form.customerId || !selectedCustomer || selectedCustomer.is_active === false || !!pricingWarning : rows.some(row => !weighed(row))) || (step === 3 && !rows.length && !outRows.length)" @click="advance">{{ nextLabel }}</AppButton>
				<AppButton v-else :loading="submitting" :disabled="busy || locked || !!sale.contextIssue.value || printer.busy.value" @click="save(false)">{{ flow ? '保存销售单' : form.appendSource ? '保存补录并打印两联' : '保存并打印两联' }}</AppButton>
			</view>
		</view>
	</AppPage>
</template>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import { driverSaleFeedback, driverReceiptWarnings, driverReceiptSummary } from '@/services/pda/driverSaleFeedback'
import PdaWeighScale from './PdaWeighScale.vue'
import AppPage from '@/components/base/AppPage.vue'
import AppSection from '@/components/base/AppSection.vue'
import AppButton from '@/components/base/AppButton.vue'
import AppInput from '@/components/base/AppInput.vue'
import PdaLookupSuggestField from './PdaLookupSuggestField.vue'
import PdaBottleSuggestField from './PdaBottleSuggestField.vue'
import { createSaleLocationSession, readSaleLocationConsent, saveSaleLocationConsent } from '@/services/pda/amapSaleLocation'
import { getPdaBottleScanLocation } from '@/services/pda/location'
import { getUser } from '@/services/auth'
import { usePdaNativeSale } from '@/composables/pda/usePdaNativeSale'
import { listPdaCustomers, resolvePdaCustomerPricing } from '@/services/pda/customer'
import { listPdaDeliveries } from '@/services/pda/delivery'
import { listPdaVehicles } from '@/services/pda/vehicle'
import { todayDate } from '@/services/pda/shared'

const iosSale = uni.getSystemInfoSync().platform === 'ios'
const supportsNetworkLocation = !iosSale
const accountId = () => String(getUser()?._id || getUser()?.id || '')
const locationOwner = accountId()
const locationConsent = ref(readSaleLocationConsent(locationOwner))
const locationDisclosure = '登记出瓶和回瓶时，高德会使用附近 Wi-Fi、可用基站、设备及位置信息估算瓶子的位置。授权后每只瓶自动记录，可在“其他信息”撤回授权。'
const locationSession = createSaleLocationSession(() => supportsNetworkLocation && Boolean(locationOwner) && accountId() === locationOwner && locationConsent.value === 'amap')
function openLocationPolicy() {
	plus.runtime.openURL('https://lbs.amap.com/pages/privacy/')
}
function setLocationConsent(choice) {
	if (!locationOwner || accountId() !== locationOwner) return
	try { saveSaleLocationConsent(locationOwner, choice) }
	catch { uni.showToast({ title: '定位授权未保存，请重试', icon: 'none' }); return }
	locationConsent.value = choice
	if (choice !== 'amap') locationSession.cancel()
}
function manageLocationConsent() {
	if (locationConsent.value === 'amap') {
		setLocationConsent('declined')
		return
	}
	uni.showModal({ title: '出回瓶定位授权', content: locationDisclosure, confirmText: '同意定位', cancelText: '暂不授权',
		success: result => { if (result.confirm) setLocationConsent('amap') } })
}
const { printer, captureMinimum, sale, step, direction, outRows, backRows, rows, current, currentId, snapshot, busy, locked, error, message, changes, weighed,
	chooseBottle, selectCustomer, go, connect, disconnect, reweigh, remove, save, query, restore, discard, startAppend, nextSale, applyChanges, activate, deactivate } = usePdaNativeSale({ locate: iosSale ? getPdaBottleScanLocation : locationSession.locate, stopLocation: locationSession.cancel })
const { form, selectedCustomer, customerKeyword, draftStatus, receipt, submissionLocked, submitting } = sale
const titles = ['客户', '出瓶', '回瓶', '确认']
const manualOpen = ref(false), recordsOpen = ref(false)
const otherOpen = ref(false)
const previewDetailsOpen = ref(false)
const bottleInput = ref('')
const keyboardOpen = ref(false)
const currentDate = ref(todayDate())
const nonTodayDate = computed(() => !form.value.appendSource && Boolean(form.value.date) && form.value.date !== currentDate.value)
function refreshCurrentDate() { currentDate.value = todayDate() }
function useTodayDate() { refreshCurrentDate(); sale.resetDateToToday() }
const flow = computed(() => form.value.settlementMode === 'customer_flow')
const bottleSale = computed(() => form.value.priceUnit === 'bottle')
const deferred = computed(() => step.value === 3 && form.value.mobileBackWeightDeferred)
const pendingManual = computed(() => manualOpen.value && Boolean(bottleInput.value.trim()))
function toggleManual() {
	manualOpen.value = !manualOpen.value
	if (!manualOpen.value) { bottleInput.value = ''; uni.hideKeyboard() }
}
async function changeStep(next) {
	refreshCurrentDate()
	await go(next)
	if (step.value === next) { manualOpen.value = false; bottleInput.value = ''; recordsOpen.value = false }
}
function advance() { if (!pendingManual.value) return changeStep(step.value + 1) }
function previous() { return changeStep(step.value - 1) }
const directionLabel = computed(() => direction.value === 'back' ? '回瓶' : '出瓶')
const completeCount = computed(() => rows.value.filter(weighed).length)
const pricingWarning = computed(() => selectedCustomer.value ? resolvePdaCustomerPricing(selectedCustomer.value).msg || '' : '')
const originalGroups = computed(() => [
	{ title: '出瓶', rows: form.value.appendSource?.out || [] }, { title: '回瓶', rows: form.value.appendSource?.back || [] }
])
const combinedOutCount = computed(() => originalGroups.value[0].rows.length + outRows.value.length)
const combinedNet = computed(() => {
	const sum = rows => rows.reduce((total, row) => total + Number(row.net || 0), 0)
	return sum(outRows.value) + sum(originalGroups.value[0].rows) - sum(backRows.value) - sum(originalGroups.value[1].rows)
})
const previewAmount = computed(() => ((bottleSale.value ? combinedOutCount.value : combinedNet.value) * Number(form.value.unitPrice || 0)).toFixed(2))
const previewGroups = computed(() => [{ title: '出瓶', rows: outRows.value }, { title: '回瓶', rows: backRows.value }])
const nextLabel = computed(() => step.value === 1 ? '下一步：出瓶' : step.value === 2 ? (rows.value.length ? '下一步：回瓶' : '没有出瓶，跳过') : rows.value.length ? '下一步：确认' : outRows.value.length ? '没有回瓶，跳过' : '请先称一只瓶')
const mapCustomer = item => ({ key: item._id, title: item.name, subtitle: [item.contact, item.phone, item.address].filter(Boolean).join(' · '), raw: item })
const mapDelivery = item => ({ key: item._id, title: item.name, raw: item })
const mapVehicle = item => ({ key: item._id, title: item.plate_no, raw: item })
async function searchCustomers(keyword) {
	try {
		const result = await listPdaCustomers({ keyword, page: 1, pageSize: 12, isActive: true, includeDeposit: false })
		if (result?.code !== 0) throw new Error(result?.msg || '客户查询失败')
		return result.data || []
	} catch (cause) {
		if (step.value === 1 && !selectedCustomer.value && keyword === customerKeyword.value) error.value = cause.message || '客户查询失败，请重试'
		return []
	}
}
async function searchDeliveries(keyword) { const result = await listPdaDeliveries({ keyword, page: 1, pageSize: 12, isActive: true }); return result?.code === 0 ? result.data || [] : [] }
async function searchVehicles(keyword) { const result = await listPdaVehicles({ keyword, page: 1, pageSize: 12, isActive: true }); return result?.code === 0 ? result.data || [] : [] }
async function confirmManualBottle(value) {
	if (!manualOpen.value || busy.value || locked.value || !value?.trim()) return
	if (await chooseBottle(value)) {
		bottleInput.value = ''
		manualOpen.value = false
		uni.hideKeyboard()
	}
}
function addManualBottle(event) { return confirmManualBottle(event?.detail?.value ?? bottleInput.value) }
function selectManualBottle(bottle) { return confirmManualBottle(bottle?.bottle_no) }
async function openNext() { if (await nextSale()) { manualOpen.value = false; recordsOpen.value = false; bottleInput.value = ''; otherOpen.value = false; previewDetailsOpen.value = false } }
function keyboardChanged(event) { keyboardOpen.value = Number(event.height) > 0 }
if (typeof uni.onKeyboardHeightChange === 'function') uni.onKeyboardHeightChange(keyboardChanged)
onBeforeUnmount(() => { if (typeof uni.offKeyboardHeightChange === 'function') uni.offKeyboardHeightChange(keyboardChanged) })
async function activateView() { refreshCurrentDate(); return activate() }
defineExpose({ activateBarcodeSession: activateView, deactivateBarcodeSession: deactivate, startAppend })
</script>

<style lang="scss" scoped>
@import './pdaCompact.scss';
.native-sale { font-size: 16px; color: #213448; }
.printer-bar, .buttons, .receipt-actions, .sale-steps, .sale-footer, .weights { display: grid; grid-gap: 8px; align-items: center; }
.printer-bar { grid-template-columns: minmax(0, 1fr) auto; background: #fff; border: 1px solid #d9e2ec; border-radius: 10px; padding: 0 10px; margin-bottom: 12px; }
.printer-status, .customer-line { color: #47596c; font-size: 14px; line-height: 1.5; }
.sale-steps { grid-template-columns: repeat(4, minmax(0, 1fr)); grid-gap: 4px; margin-bottom: 14px; }
.sale-step { text-align: center; padding: 6px 0 8px; border-bottom: 3px solid #d9e2ec; color: #526475; font-size: 14px; }
.sale-step--active { border-color: #0666ad; color: #075ba0; font-weight: 700; }
.sale-content, .details, .customer, .current-bottle, .notice, .bottle-list, .bottle-row { display: grid; grid-template-columns: minmax(0, 1fr); grid-gap: 12px; align-content: start; }
.sale-content { padding-bottom: calc(72px + env(safe-area-inset-bottom)); }
.sale-content--locked { pointer-events: none; opacity: .65; }
.notice, .details, .customer, .current-bottle, .bottle-row { padding: 14px; border: 1px solid #d9e2ec; border-radius: 10px; background: #fff; }
.notice { margin-bottom: 12px; line-height: 1.5; }
.strong { font-size: 18px; font-weight: 700; }
.error { display: block; padding: 10px 12px; background: #fff4eb; color: #932f17; line-height: 1.5; overflow-wrap: break-word; }
.buttons, .receipt-actions { grid-template-columns: repeat(auto-fit, minmax(106px, 1fr)); }
.receipt-actions > :first-child { grid-column: 1 / -1; }
.direction-heading, .row-heading { display: flex; align-items: center; justify-content: space-between; }
.direction-heading .strong { font-size: 22px; }
.current-bottle { background: #f2f8fd; border-color: #b7d4e9; }
.weigh-label { font-size: 15px; font-weight: 700; }
.weigh-label--ready { color: #166534; }
.weigh-label--pending { color: #922d1b; }
.weights { grid-template-columns: repeat(3,minmax(0,1fr)); font-size: 14px; }
.manual-bottle { padding: 12px; border: 1px solid #b7d4e9; border-radius: 10px; background: #fff; }
.bottle-row--current { border-left: 3px solid #075db3; }
.date-field { padding: 12px; background: #edf3f8; border-radius: 6px; }
.preview-row { padding-top: 8px; border-top: 1px solid #e2e8f0; }
.sale-footer { position: fixed; bottom: 0; left: 0; right: 0; grid-template-columns: auto minmax(0, 1fr); padding: 8px 12px calc(8px + env(safe-area-inset-bottom)); background: #fff; border-top: 1px solid #cbd5e1; z-index: 20; }
.sale-footer > :only-child { grid-column: 1 / -1; }
.sale-footer--keyboard { position: static; padding: 12px 0; background: transparent; }
.native-sale :deep(.btn) { min-height: 48px; height: auto; padding: 8px 12px; line-height: 1.25; font-size: 16px; }
.native-sale :deep(.controls) { display: grid; grid-template-columns: repeat(auto-fit,minmax(90px,1fr)); grid-gap: 8px; }
.native-sale :deep(.reading .number) { margin-right: 6px; }
.native-sale :deep(.field__input) { font-size: 16px; }
.native-sale :deep(.field__label) { font-size: 14px; }
.native-sale :deep(.section__title) { font-size: 18px; }
</style>
