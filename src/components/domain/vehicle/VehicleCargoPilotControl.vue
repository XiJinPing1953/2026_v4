<template>
  <view v-if="isAdmin" class="pilot-control">
    <text v-if="control">{{ control.vehicleId ? '当前试点车：' + control.plate : '尚未开始单车试点' }}</text>
    <text v-if="error" role="status">{{ error }}</text>
    <AppButton v-if="control" kind="outline" size="sm" :disabled="busy" @click="change">
      {{ selected ? '结束本车试点' : '选这辆车试点' }}
    </AppButton>
    <AppButton v-else-if="error" kind="neutral" size="sm" :disabled="busy" @click="load">重新读取</AppButton>
  </view>
</template>
<script setup>
import { computed, onMounted, ref } from 'vue'
import AppButton from '@/components/base/AppButton.vue'
import { vehicleCargo } from '@/services/api/vehicleCargo'
import { getUser, getToken } from '@/services/auth'
const props = defineProps({ vehicleId: { type: String, required: true }, plate: String })
const emit = defineEmits(['changed'])
const token = getToken(), isAdmin = getUser()?.role === 'superadmin'
const control = ref(null), busy = ref(false), error = ref('')
const selected = computed(() => control.value?.vehicleId === props.vehicleId)
async function load() {
  if (!isAdmin || token !== getToken()) return
  try {
    const res = await vehicleCargo('cargoPilotScope', {}, () => token === getToken())
    if (res.code !== 0) throw Error(res.msg)
    control.value = res.data
    error.value = ''
  } catch (e) { error.value = e.message || '试点状态读取失败' }
}
async function change() {
  if (busy.value || !control.value || token !== getToken()) return
  busy.value = true
  const vehicleId = selected.value ? '' : props.vehicleId, revision = control.value.revision
  try {
    const ok = await new Promise(resolve => uni.showModal({ title: vehicleId ? '切换试点车辆' : '结束试点',
      content: vehicleId ? '确认车上清空、在途销售单已处理，从下一趟开始在' + props.plate + '试点？' : '确认本车本趟已结束？',
      success: r => resolve(r.confirm), fail: () => resolve(false) }))
    if (!ok || getToken() !== token) return
    const res = await vehicleCargo('cargoPilotSelect', { vehicleId, revision }, () => token === getToken())
    if (res.code !== 0) throw Error(res.msg)
    control.value = res.data
    error.value = ''
    emit('changed')
  } catch (e) { await load(); error.value = e.message || '切换结果待核' }
  finally { busy.value = false }
}
onMounted(load)
</script>
<style scoped>
.pilot-control {display:flex;align-items:center;flex-wrap:wrap;gap:8px}
</style>
