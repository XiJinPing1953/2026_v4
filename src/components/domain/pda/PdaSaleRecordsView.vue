<template>
 <view class="sale-records">
  <view class="row"><AppButton kind="outline" @click="back">返回</AppButton><text class="title">销售记录</text></view>
  <view class="row filter-row"><picker mode="date" :value="date" @change="date=$event.detail.value"><view class="date">{{ date }}</view></picker><input v-model="customer" placeholder="客户名称" confirm-type="search" @confirm="search"/><AppButton :disabled="loading" @click="search">查询</AppButton></view>
  <!-- #ifdef APP-PLUS -->
  <view class="printer-row"><text>{{ driverSaleFeedback(printer.status.value) }}</text><AppButton kind="ghost" :disabled="printer.busy.value || printer.connecting.value" @click="printer.connect">{{ printer.connecting.value ? '连接中…' : printer.connected.value ? '更换打印机' : '连接打印机' }}</AppButton><AppButton v-if="printer.busy.value" @click="printer.stop">停止打印</AppButton></view>
  <!-- #endif -->
  <text v-if="error" class="error">{{ driverSaleFeedback(error) }}</text>
  <view v-if="detail" class="card">
   <text class="title">{{ detail.delivery_customer_name || detail.customer_name }}</text><text>{{ detail.date }}　{{ detail.car_no }}　{{ detail.delivery_man }}</text>
   <text v-if="detail.settlement_mode === 'customer_flow'">流量结算 · 不出票</text>
   <text v-else-if="detail.price_unit === 'bottle'">按瓶出售 · 单价 {{ detail.unit_price }} 元/瓶　应收 {{ detail.effective_should_receive }} 元</text>
   <text v-else>单价 {{ detail.unit_price }} 元/kg　应收 {{ detail.effective_should_receive }} 元</text>
   <template v-for="group in [{name:'出瓶',rows:detail.out_items||[]},{name:'回瓶',rows:detail.back_items||[]}]" :key="group.name"><text class="title">{{ group.name }} {{ group.rows.length }} 瓶</text><text v-for="(r,i) in group.rows" :key="i">{{ detail.price_unit === 'bottle' ? `${r.bottle_no || r.bottleNo}号` : `${r.bottle_no || r.bottleNo}号　毛 ${r.gross}　皮 ${r.tare}　净 ${r.net} kg` }}</text></template>
   <text v-for="r in (detail.back_items || []).filter(r => r.deferred_back_weigh)" :key="r.bottle_id">
    {{ r.bottle_no }} 号 · {{ r.station_back_weigh_status === 'completed' ? '回站实测毛重 ' + r.station_back_gross + ' kg，净重 ' + r.station_back_net + ' kg' : '待回站补称' }}
   </text>
   <!-- #ifdef APP-PLUS -->
   <PdaDeferredBackWeighView v-if="active && detail.mobile_back_weight_deferred" :sale="detail" :key="detail._id" @saved="open" />
   <AppButton v-if="detail.append_info && detail.settlement_mode !== 'customer_flow'" :disabled="printer.busy.value" @click="append(detail._id)">补录本单</AppButton>
   <AppButton v-if="detail.settlement_mode !== 'customer_flow' && ['kg', 'bottle'].includes(detail.price_unit)" :disabled="printer.busy.value" @click="printer.print(detail._id)">{{ printer.busy.value ? '正在打印…' : '打印两联' }}</AppButton>
   <!-- #endif -->
   <AppButton kind="outline" @click="detail=null">收起明细</AppButton>
  </view>
  <view v-for="r in rows" :key="r.id" class="card" @click="open(r.id)"><text class="title">{{ r.customer }}</text><text>{{ r.date }}　{{ r.vehicle }}</text><text>出瓶 {{ r.out_count }}　回瓶 {{ r.back_count }}</text><text v-if="r.pending_back_weigh_count">待回站补称 {{ r.pending_back_weigh_count }} 瓶</text><text v-if="r.settlement_mode === 'customer_flow'">流量结算</text><text v-else>金额 {{ r.amount == null ? '待核对' : r.amount }} 元</text><AppButton kind="outline" :disabled="loading" @click.stop="open(r.id)">{{ isNative && r.settlement_mode !== 'customer_flow' ? '查看明细 / 打印' : '查看明细' }}</AppButton></view>
  <text v-if="!loading && !rows.length && !error">当天没有销售记录</text><AppButton v-if="hasMore" :disabled="loading" @click="load(true)">加载更多</AppButton>
 </view>
</template>
<script setup>
import { driverSaleFeedback } from '@/services/pda/driverSaleFeedback'
import { ref } from 'vue'
import AppButton from '@/components/base/AppButton.vue'
import { getUser } from '@/services/auth'
import { listPdaSales, getPdaSale } from '@/services/pda/saleRecords'
import { isPdaAppMode } from '@/services/pda/entry'
// #ifdef APP-PLUS
import PdaDeferredBackWeighView from './PdaDeferredBackWeighView.vue'
import { usePdaSalePrinter } from '@/composables/pda/usePdaSalePrinter'
// #endif
const emit=defineEmits(['back']),active=ref(false),date=ref(''),customer=ref(''),rows=ref([]),detail=ref(null),loading=ref(false),error=ref(''),hasMore=ref(false)
const owner=String(getUser()?._id||''),valid=()=>active.value&&owner===String(getUser()?._id||'')
const isNative = isPdaAppMode()
// #ifdef APP-PLUS
const printer=usePdaSalePrinter(valid)
// #endif
let epoch=0,page=1,filter=null
async function load(more=false){if(!valid()||loading.value)return;const ticket=epoch;loading.value=true;error.value='';if(!more){page=1;rows.value=[];detail.value=null;filter={date:date.value,customer:customer.value}}
 try{const result=await listPdaSales({...filter,page}, { shouldContinue: () => ticket === epoch && valid() });if(ticket!==epoch||!valid())return;if(result.code!==0)throw Error(result.msg);rows.value=more?[...rows.value,...result.data.rows]:result.data.rows;hasMore.value=result.data.has_more;if(hasMore.value)page++}catch(e){if(ticket===epoch)error.value=e.message}finally{if(ticket===epoch)loading.value=false}}
function append(id) { uni.navigateTo({ url: '/pages/pda/sale-create?append_sale_id=' + encodeURIComponent(id) }) }
function search(){return load(false)}
async function open(id){if(!valid()||loading.value)return;const ticket=epoch;loading.value=true;try{const result=await getPdaSale(id, { shouldContinue: () => ticket === epoch && valid() });if(ticket!==epoch||!valid())return;if(result.code!==0)throw Error(result.msg);detail.value=result.data
 const row=rows.value.find(r=>r.id===id)
 if(row) row.pending_back_weigh_count=result.data.pending_back_weigh_count
}catch(e){if(ticket===epoch)error.value=e.message}finally{if(ticket===epoch)loading.value=false}}
function activate(){active.value=true;epoch++
 // #ifdef APP-PLUS
 void printer.resume()
 // #endif
 const d=new Date();date.value=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;return search()}
function deactivate(){active.value=false;epoch++;loading.value=false
 // #ifdef APP-PLUS
 printer.close()
 // #endif
}
function back(){deactivate();emit('back')}
defineExpose({activate,deactivate})
</script>
<style scoped>
.sale-records{display:grid;grid-template-columns:minmax(0,1fr);grid-gap:12px;align-content:start;padding:12px;font-size:16px}.row,.printer-row{display:grid;grid-template-columns:auto minmax(0,1fr);grid-gap:8px;align-items:center}.printer-row{grid-template-columns:minmax(0,1fr) auto;padding:6px 10px;background:#fff;border-radius:8px}.row.filter-row{grid-template-columns:auto minmax(0,1fr) auto}.row input{min-width:0;background:#fff;padding:12px}.date{padding:12px;background:#eef2f6}.card{display:grid;grid-template-columns:minmax(0,1fr);grid-gap:10px;padding:14px;background:white;border:1px solid #dbe3ed;border-radius:10px}.title{font-size:18px;font-weight:700}.error{color:#b42318}.sale-records :deep(.btn){min-height:48px;font-size:16px}
</style>
