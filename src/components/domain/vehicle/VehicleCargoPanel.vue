<template>
  <view>
    <VehicleCargoPilotControl :vehicle-id="vehicleId" :plate="plate" @changed="read()" />
    <VehicleCargoDetails :board="board" :reading="reading" :error="readError" @refresh="read()" @older="read(true)" />
  </view>
</template>
<script setup>
import { onBeforeUnmount, onMounted } from 'vue'
import { onHide, onShow } from '@dcloudio/uni-app'
import { getToken, onAuthChange } from '@/services/auth'
import { useVehicleCargoBoard } from '@/composables/useVehicleCargoBoard'
import VehicleCargoPilotControl from './VehicleCargoPilotControl.vue'
import VehicleCargoDetails from './VehicleCargoDetails.vue'

const props = defineProps({ vehicleId: { type: String, required: true }, plate: String })
const token = getToken()
let active = false, timer
const { board, reading, readError, read, invalidate } = useVehicleCargoBoard(props.vehicleId, () => active && getToken() === token)
function refresh() { if (!document.hidden && !reading.value) void read() }
function show() {
  if (active) return
  active = true
  refresh()
  timer = setInterval(refresh, 30000)
  document.addEventListener('visibilitychange', refresh)
}
function hide() {
  active = false
  invalidate()
  clearInterval(timer)
  document.removeEventListener('visibilitychange', refresh)
}
const unwatch = onAuthChange(() => {
  if (getToken() !== token) { board.value = null; hide() }
})
onBeforeUnmount(unwatch)
onMounted(show)
onShow(show)
onHide(hide)
onBeforeUnmount(hide)
</script>
<style scoped>
@media (min-width: 768px) {
  :deep(.record) {
    display: grid;
    grid-template-columns: minmax(130px, 1fr) minmax(175px, 1fr) minmax(160px, 2fr);
    align-items: baseline;
    gap: 16px;
  }
}
</style>
