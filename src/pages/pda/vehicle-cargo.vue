<template>
  <PdaVehicleCargoView v-if="session && direction" :key="session" ref="view" :direction="direction" />
  <view v-else-if="message" class="load-error">
    <text>{{ message }}</text><button size="mini" @click="show">重新读取车辆</button>
  </view>
</template>
<script setup>
import { nextTick, ref } from 'vue'
import { onLoad, onShow, onHide, onUnload } from '@dcloudio/uni-app'
import { getUser, getToken, syncCurrentUser } from '@/services/auth'
import { watchMobileSaleContext } from '@/services/pda/sale'
import PdaVehicleCargoView from '@/components/domain/pda/PdaVehicleCargoView.vue'

const direction = ref(''), view = ref(null), session = ref(''), message = ref('')
let lifecycle = 0
onLoad(options => {
  if (!['load', 'unload'].includes(options?.direction)) return uni.navigateBack()
  direction.value = options.direction
  uni.setNavigationBarTitle({ title: options.direction === 'load' ? '装车扫码' : '卸车扫码' })
})
async function show() {
  const version = ++lifecycle, token = getToken()
  const current = () => version === lifecycle && token === getToken()
  try {
    // The existing sales service owns deferred rebindings at the ticket boundary.
    const due = getUser()?.mobile_sale_pending_vehicle?.apply_by
    if (due > 0 && due <= Date.now()) {
      const result = await watchMobileSaleContext('', '', current)
      if (!current()) return
      if (result.code !== 0) throw Error(result.msg)
      const auth = await syncCurrentUser({ force: true })
      if (!current()) return
      if (auth.code !== 0) throw Error(auth.msg)
    }
    const user = getUser()
    if (!user?.mobile_sale_defaults?.vehicle_id) throw Error('请使用已绑定车辆的账号')
    session.value = JSON.stringify([user._id, user.mobile_sale_defaults.vehicle_id, token])
    await nextTick()
    if (current()) await view.value?.activate()
  } catch (error) {
    if (current()) { session.value = ''; message.value = error.message || '车辆读取失败' }
  }
}
onShow(show)
function hide() { lifecycle++; void view.value?.deactivate() }
onHide(hide)
onUnload(hide)
</script>
<style scoped>
.load-error {padding:16px}.load-error button {display:block;margin:12px 0}
</style>
