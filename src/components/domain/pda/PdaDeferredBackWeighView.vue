<template>
 <view class="station">
  <text class="heading">回站补称 · 待称 {{ pending.length }} 瓶</text>
  <text>实测重量用于灌装核对，结算净重保持 0 kg。</text>
  <text v-if="notice" role="status">{{ notice }}</text>
  <text v-if="error" class="error" role="alert">{{ error }}</text>
  <template v-if="operation">
   <AppButton :disabled="busy" @click="recover">查询原操作</AppButton>
   <AppButton v-if="retry" kind="outline" :disabled="busy" @click="send(false)">用原操作号重试</AppButton>
  </template>
  <template v-else-if="pending.length && !blocked">
   <PdaWeighScale :snapshot="snapshot" :selected="!!target" :busy="busy"
    :minimum-weight="target ? Number(target.row.tare) / 2 : 0" @connect="connect" @disconnect="disconnect" />
   <text>{{ target ? target.row.bottle_no + ' 号瓶，完全吊起后保持稳定 3 秒' : '选择待称瓶号，每次换瓶后重新选择' }}</text>
   <AppButton v-for="r in pending" :key="r.bottle_id" :disabled="busy || !snapshot.is_connected"
    :kind="r.bottle_id === target?.row.bottle_id ? 'primary' : 'outline'" @click="select(r)">
    {{ r.bottle_no }} 号 · 皮重 {{ r.tare }} kg{{ weights[r.bottle_id] ? ' · 已称 ' + weights[r.bottle_id].gross + ' kg，点此重称' : '' }}
   </AppButton>
   <AppButton :disabled="busy || !count || !!target" @click="submit">提交本批 {{ count }} 瓶并核对卸车</AppButton>
  </template>
 </view>
</template>
<script setup>
import { computed, ref, onMounted, onBeforeUnmount } from 'vue'
import AppButton from '@/components/base/AppButton.vue'
import PdaWeighScale from './PdaWeighScale.vue'
import { getUser } from '@/services/auth'
import { createAutoReweighWeight } from '@/services/pda/autoReturnWeight'
import { createPdaBleScaleSession, createEmptyPdaBleScaleSnapshot, ensurePdaBleRuntimePermission } from '@/services/pda/bleScale'
import { recordDeferredBackWeights, reconcileDeferredBackWeigh } from '@/services/pda/saleRecords'

const props = defineProps({ sale: { type: Object, required: true } })
const emit = defineEmits(['saved'])
const saleId = props.sale._id, owner = getUser()?._id
const key = 'pda-back-weigh-v1-' + owner + '-' + saleId
const pending = computed(() => (props.sale.back_items || []).filter(r => r.deferred_back_weigh && r.station_back_weigh_status === 'pending'))
const weights = ref({}), count = computed(() => Object.keys(weights.value).length)
const target = ref(null), busy = ref(false), operation = ref(null), retry = ref(false), blocked = ref(false)
const snapshot = ref(createEmptyPdaBleScaleSnapshot()), notice = ref(''), error = ref('')
const auto = createAutoReweighWeight()
let closed = false, timer, polls = 0
const valid = () => !closed && !!owner && owner === getUser()?._id && props.sale._id === saleId
const scale = createPdaBleScaleSession({ preserveMeasurementOnReadTimeout:true, deviceNamePrefix:'NVK', divisionStepKg:0.5, displayDecimals:1, onWeightFrame:frame => {
 const current = target.value
 if (!valid() || !current || busy.value || !snapshot.value.is_connected || !frame.device_id ||
     frame.session_id !== current.session || frame.sampled_at < current.start) return
 const row = current.row, tare = Number(row.tare), gross = auto.feed(frame, tare)
 if (gross == null || !Number.isInteger(gross * 2)) return
 weights.value[row.bottle_id] = {
  bottle_id:row.bottle_id, bottle_no:row.bottle_no, gross, tare, net:(Math.round(gross*10)-Math.round(tare*10))/10,
  weight_source:'ble_scale', weight_sampled_at:frame.sampled_at, scale_device_id:frame.device_id,
  scale_session_id:frame.session_id, scale_stable_seq:1
 }
 target.value = null
 notice.value = row.bottle_no + ' 号已锁重 ' + gross + ' kg，请核对后提交'
}})
const unsubscribe = scale.onSnapshot(next => {
 snapshot.value = next
 if (!next.is_connected || (target.value && next.session_id !== target.value.session)) target.value = null
})
function select(row) {
 if (!valid() || busy.value || operation.value || !snapshot.value.is_connected) return
 delete weights.value[row.bottle_id]
 auto.reset()
 target.value = { row, session:scale.beginMeasurement(), start:Date.now() }
 notice.value = error.value = ''
}
async function disconnect() {
 target.value = null
 await scale.stop()
}
async function connect(pick) {
 if (!valid() || busy.value) return
 busy.value = true
 error.value = ''
 try {
  await disconnect()
  const permission = await ensurePdaBleRuntimePermission()
  if (permission?.code !== 0) throw Error(permission?.msg || '请允许蓝牙权限')
  if (!valid()) return
  let device = uni.getStorageSync('pda_ble_scale_bound_device_v1')
  if (pick || !device?.deviceId) {
   const found = await scale.discoverDevices()
   if (!valid()) return
   if (!found.data?.length) throw Error(found.msg || '未发现吊秤')
   const itemList = found.data.map(d => (d.name || '吊秤') + ' ' + d.deviceId.slice(-6))
   const index = await new Promise(resolve => uni.showActionSheet({ itemList, success:r=>resolve(r.tapIndex), fail:()=>resolve(-1) }))
   if (!valid() || index < 0) return
   device = found.data[index]
  }
  const result = await scale.connect({preferredDeviceId:device.deviceId})
  if (!valid()) return disconnect()
  if (result.code !== 0) throw Error(result.msg || '连接失败')
  uni.setStorageSync('pda_ble_scale_bound_device_v1', {deviceId:device.deviceId, name:device.name || ''})
 } catch (cause) { error.value = cause.message || '连接失败' }
 finally { busy.value = false }
}
function submit() {
 if (!valid() || busy.value || !count.value || operation.value || target.value) return
 const batch = {sale_id:saleId, operation_id:'dbw-'+Date.now()+'-'+Math.random().toString(36).slice(2), items:Object.values(weights.value)}
 try {
  if (uni.getStorageSync(key)) throw Error()
  uni.setStorageSync(key, batch)
  if (uni.getStorageSync(key)?.operation_id !== batch.operation_id) throw Error()
  operation.value = batch
 } catch { error.value = '未能保存操作号，请重新打开原单核对，本次未提交'; return }
 polls = 0
 return send(false)
}
function recover() { polls = 0; return send(true) }
async function send(query) {
 if (!valid() || !operation.value || busy.value) return
 clearTimeout(timer)
 busy.value = true
 error.value = ''
 retry.value = false
 const {operation_id, sale_id} = operation.value
 const options = {shouldContinue:valid}
 try {
  const res = query ? await reconcileDeferredBackWeigh({sale_id,operation_id},options) : await recordDeferredBackWeights(operation.value, options)
  if (!valid()) return
  if (res.code === 0 && res.data?.weigh_saved === true) {
   const state = res.data.followup_state
   weights.value = {}
   notice.value = '称重已保存，无需重称。' + (state === 'completed' ? '关联处理完成，自动卸车 ' + res.data.unloaded_count + ' 瓶' :
    state === 'manual_review' ? '关联处理需办公室核对' : '关联处理中')
   emit('saved',saleId)
   if (state === 'processing') return schedule()
  } else if (!query && [400,409,422].includes(res.code) && res.error_code !== 'MOBILE_SALE_OPERATION_CONFLICT') {
   error.value = res.msg || '本次未保存，请核对重量'
  } else {
   retry.value = query && res.code === 404 && res.data?.weigh_saved === null
   error.value = res.msg || '结果未确认，请查询原操作，勿重称'
   if (!retry.value && ![401,403,409].includes(res.code)) schedule()
   return
  }
  if (uni.getStorageSync(key)?.operation_id === operation_id) uni.removeStorageSync(key)
  operation.value = null
 } catch {
  error.value = '暂时无法确认，请联网后查询原操作，勿重称'
  schedule()
 } finally { busy.value = false }
}
function schedule() {
 if (polls++ < 3) timer = setTimeout(() => send(true), polls * 3000)
}
onMounted(() => {
 try {
  const batch = uni.getStorageSync(key)
  if (batch && (batch.sale_id !== saleId || !batch.operation_id || !Array.isArray(batch.items))) throw Error()
  if (batch) {
   operation.value = batch
   weights.value = Object.fromEntries(batch.items.map(item => [item.bottle_id,item]))
   void recover()
  }
 } catch { blocked.value = true; error.value = '本机回执读取失败，请重新打开原单' }
})
onBeforeUnmount(() => { closed = true; clearTimeout(timer); unsubscribe(); void disconnect() })
</script>
<style scoped>
.station{display:grid;grid-gap:10px;border-top:1px solid #dbe3ed;padding-top:12px}
.heading{font-size:18px;font-weight:700}.error{color:#b42318}
</style>
