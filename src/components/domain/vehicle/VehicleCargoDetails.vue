<template>
  <view class="cargo-details">
    <view class="cargo-heading">
      <text class="cargo-title">车上清单</text>
      <AppButton size="sm" kind="neutral" :disabled="reading" @click="$emit('refresh')">刷新</AppButton>
    </view>
    <text v-if="error" class="warning" role="status">{{ error }}{{ board ? '（显示上次读取结果）' : '' }}</text>
    <template v-if="board">
      <text v-if="!board.revision">尚无装卸记录</text>
      <template v-else>
        <text>当前 {{ board.bottles.length }} 瓶</text>
        <text v-if="board.bottles.length" class="numbers">{{ orderedCargoBottles(board.bottles).map(b => b.no + (b.kind === 'full' ? '（重瓶）' : b.kind === 'empty' ? '（空瓶）' : '')).join('、') }}</text>
        <text class="cargo-title">装卸流水</text>
        <view class="record" v-for="batch in board.history" :key="batch.id">
          <text>{{ cargoReversalLabel(batch) || labels[batch.direction] || '车辆流水' }} {{ batch.bottles.length }} 瓶 · 第 {{ batch.revision }} 单</text>
          <text class="meta">{{ cargoTime(batch.at) }}　{{ batch.operator }}</text>
          <text class="numbers">{{ orderedCargoBottles(batch.bottles).map(b => b.no).join('、') }}</text>
          <slot name="action" :batch="batch" />
        </view>
        <AppButton v-if="board.more" size="sm" kind="neutral" :disabled="reading" @click="$emit('older')">更早流水</AppButton>
      </template>
    </template>
    <text v-else-if="reading">正在读取车上清单…</text>
  </view>
</template>
<script setup>
import { cargoReversalLabel } from '@/services/mappers/cargoReversalLabel'
import AppButton from '@/components/base/AppButton.vue'
import { cargoTime, orderedCargoBottles } from '@/services/pda/vehicleCargoPrint'
const labels = { load: '装车', unload: '卸车', sale_out: '销售出瓶', sale_back: '销售回瓶' }
defineProps({ board: Object, reading: Boolean, error: String })
defineEmits(['refresh', 'older'])
</script>
<style scoped>
.cargo-details,.record {display:flex;flex-direction:column;align-items:stretch;gap:8px}
.cargo-heading {display:flex;align-items:center;justify-content:space-between;gap:12px}
.cargo-details :deep(.btn) {align-self:flex-start}
.cargo-title {font-weight:700}.record {border-top:1px solid #dce4e8;padding:10px 0}
.meta {font-size:13px;color:#52616b}.numbers {line-height:1.5;overflow-wrap:anywhere}.warning {color:#8c4212}
</style>
