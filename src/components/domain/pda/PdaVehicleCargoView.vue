<template>
  <AppPage :title="title" :subtitle="plate" icon="truck" hideBottleQuery>
    <view class="cargo">
      <AppSection :title="'本批 ' + draft.bottles.length + ' 瓶'">
        <text v-if="board?.pilotRevision" class="line">{{ direction === 'load' ? '单车试点 · 在站内装入已灌装重瓶' : '单车试点 · 在站内卸下销售回收的空瓶' }}</text>
        <text class="line">{{ resolving ? '正在识别 ' + resolving + ' 个瓶号' : scannerMessage }}</text>
        <PdaBottleInput v-model="manualNo" label="手输瓶号" placeholder="输入完整瓶号" confirm-hold
          :disabled="locked || !board" @confirm="addManual">
          <template #action>
            <AppButton kind="outline" :disabled="locked || !board || !manualNo.trim()" @click="addManual">加入本批</AppButton>
          </template>
        </PdaBottleInput>
        <view v-for="b in orderedCargoBottles(draft.bottles)" :key="b.id" class="row">
          <text>{{ b.no }}</text><AppButton size="sm" kind="ghost" :disabled="locked" @click="remove(b.id)">移除</AppButton>
        </view>
        <text v-if="message" class="notice" role="status">{{ message }}</text>
        <AppButton v-if="draft.pending" :disabled="busy" @click="submit">按原单重试</AppButton>
        <AppButton v-else :disabled="locked || resolving > 0 || !!manualNo.trim() || !draft.bottles.length || !board || reading || !!readError" @click="submit">
          {{ direction === 'load' ? '完成装车并打印' : '完成卸车' }}
        </AppButton>
      </AppSection>
      <AppSection v-if="direction === 'load'" title="装车单打印">
        <text class="line" role="status">{{ printer.status.value }}</text>
        <AppButton kind="outline" :disabled="printer.connecting.value || printer.busy.value || busy" @click="printer.connect">选择打印机</AppButton>
      </AppSection>
      <AppSection>
        <VehicleCargoDetails :board="board" :reading="reading" :error="readError" @refresh="read()" @older="read(true)">
          <template #action="{ batch }">
            <AppButton v-if="direction === 'load' && batch.direction === 'load'" size="sm" kind="outline"
              :disabled="busy || printer.busy.value || !printer.connected.value" @click="printer.print(batch.id)">补打装车单</AppButton>
          </template>
        </VehicleCargoDetails>
      </AppSection>
    </view>
  </AppPage>
</template>
<script setup>
import AppButton from '@/components/base/AppButton.vue'
import AppPage from '@/components/base/AppPage.vue'
import AppSection from '@/components/base/AppSection.vue'
import { orderedCargoBottles } from '@/services/pda/vehicleCargoPrint'
import PdaBottleInput from './PdaBottleInput.vue'
import VehicleCargoDetails from '@/components/domain/vehicle/VehicleCargoDetails.vue'
import { useVehicleCargo } from '@/composables/pda/useVehicleCargo'
const props = defineProps({ direction: { type: String, required: true } })
const { plate, title, draft, board, reading, readError, read, message, scannerMessage, busy, resolving,
  locked, printer, activate, deactivate, remove, manualNo, addManual, submit } = useVehicleCargo(props.direction)
defineExpose({ activate, deactivate })
</script>
<style scoped>
.cargo {display:flex;flex-direction:column;gap:12px}
.row {display:flex;align-items:center;justify-content:space-between;padding:4px 0;border-bottom:1px solid #dce4e8}
.notice,.line {display:block;margin-bottom:10px;line-height:1.5}.notice {color:#694110}
</style>
