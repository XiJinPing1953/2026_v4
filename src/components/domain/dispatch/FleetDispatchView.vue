<template>
  <AppPage title="车辆调度" icon="truck">
    <view class="dispatch">
      <view v-if="message" class="notice" role="status">{{ message }}</view>
      <view v-if="!board"><text>{{ busy ? '正在读取车辆和账号…' : '未能读取调度表。' }}</text><button v-if="!busy" @click="reload">重新读取</button></view>
      <template v-else>
        <view class="heading">
          <view>
            <text class="title">当前出车安排</text>
            <text class="muted">共 {{ board.rows.length }} 辆车 · 机动车辆可置空司机（出车时临时选） · 保存后从下一张销售单生效</text>
          </view>
          <view class="heading-actions" v-if="board.canSave">
            <button v-if="changed" :disabled="locked" @click="resetChanges">还原修改</button>
            <button class="primary" :disabled="locked || !valid || !changed || needsAccounts" @click="begin('crew')">保存调度</button>
          </view>
        </view>
        <view v-for="warning in board.warnings" :key="warning" class="notice">{{ warning }}</view>
        <view class="sheet">
          <view class="row labels"><text>车辆 / 账号 / 车上余瓶</text><text>司机</text><text>随车搭档</text><text>状态</text></view>
          <view v-for="row in board.rows" :key="row.plate" class="entry" :class="{ modified: isRowChanged(row) }">
            <view class="row">
              <view>
                <view class="plate-line">
                  <text class="plate">{{ row.plate }}</text>
                  <text v-if="isRowChanged(row)" class="tag-dirty">待保存</text>
                </view>
                <text class="muted">{{ row.username }}</text>
                <view class="badge-row">
                  <button
                    type="button"
                    class="cargo-tag"
                    :class="row.cargo?.total ? 'cargo-tag--active' : 'cargo-tag--empty'"
                    :disabled="!row.vehicleId"
                    @click="toggleCargoPanel(row)"
                  >
                    {{ formatCargo(row.cargo) }} {{ expandedPlate === row.plate ? '▴' : '▾' }}
                  </button>
                  <button
                    v-if="row.missingLoads?.length"
                    type="button"
                    class="cargo-tag cargo-tag--warn"
                    :disabled="!row.vehicleId"
                    @click="toggleCargoPanel(row)"
                  >
                    近3日漏装 {{ row.missingLoads.length }} 单
                  </button>
                </view>
              </view>
              <label v-for="(label,i) in ['司机','搭档']" :key="label"><span class="mobile-label">{{ label }}</span>
                <select :aria-label="row.plate + label" :disabled="locked || !board.canSave" v-model="crew[row.plate][i]">
                  <option value="">{{ i ? '无搭档' : '不固定（机动待命）' }}</option>
                  <option v-for="s in choices" :key="s._id" :value="s._id">{{ staffLabel(s) }}</option>
                  <option v-if="crew[row.plate][i] && !choices.some(s=>s._id===crew[row.plate][i])" :value="crew[row.plate][i]" disabled>{{ row.assignedNames[i] || '无效档案' }}（须重选）</option>
                </select>
              </label>
              <text :class="row.status==='ready'?'ready':'issue'">{{ statuses[row.status] }}</text>
            </view>
            <text v-if="!row.assigned[0] && row.suggested[0]" class="hint">司机按首次名单预填，待保存</text>
            <text v-else-if="!crew[row.plate][0] && !crew[row.plate][1]" class="hint">机动待命：出车开单时临时选择配送员</text>
            <text v-for="msg in errors[row.plate] || []" :key="msg" class="issue line">{{ msg }}</text>
            <text v-for="msg in [...row.issues,...row.differences]" :key="msg" class="issue line">{{ msg }}</text>
            <view v-if="expandedPlate === row.plate" class="cargo-panel">
              <view class="cargo-panel__head">
                <text class="cargo-panel__title">{{ row.plate }} 车上清单与近期流水</text>
                <view class="cargo-panel__actions">
                  <button type="button" class="btn-sm" :disabled="cargoLoading" @click="loadCargoDetail(row)">刷新车上清单</button>
                  <button type="button" class="btn-sm" @click="closeCargoPanel">收起</button>
                </view>
              </view>
              <text v-if="cargoError" class="issue line">{{ cargoError }}</text>
              <view v-if="row.missingLoads?.length" class="cargo-section cargo-section--warn">
                <text class="cargo-section__title">近 3 日漏扫装车单提醒（{{ row.missingLoads.length }} 单）</text>
                <view v-for="m in row.missingLoads" :key="m.saleId" class="cargo-hist-row">
                  <view class="cargo-section__head">
                    <text class="cargo-hist-row__meta"><b>{{ m.date }} {{ m.customerName }}</b> · 缺装车 {{ m.missingNos.length }} / {{ m.outCount }} 瓶</text>
                    <view class="cargo-panel__actions">
                      <button type="button" class="btn-sm" @click="copyBottleNos(m.missingNos)">复制瓶号</button>
                      <button v-if="board.canCargoBackfill" type="button" class="btn-sm primary" :disabled="cargoBusy" @click="previewSaleLoadBackfill(row, m)">
                        核查并补记装车出库
                      </button>
                    </view>
                  </view>
                  <text class="muted selectable-text" selectable>未匹配装车瓶号：{{ m.missingNos.join('、') }}</text>
                </view>
              </view>
              <text v-if="cargoLoading && !cargoDetail" class="muted">正在读取车上清单…</text>
              <template v-else-if="cargoDetail">
                <view class="cargo-section">
                  <view class="cargo-section__head">
                    <text class="cargo-section__title">当前车上重瓶（{{ cargoFullBottles.length }} 只）</text>
                    <view v-if="board.canCargoBackfill && cargoFullBottles.length" class="cargo-panel__actions">
                      <button v-if="selectedUnloadFullNos.length" type="button" class="btn-sm" @click="selectedUnloadFullNos = []; cargoPreview = null">取消勾选</button>
                      <button type="button" class="btn-sm" :disabled="cargoBusy || !selectedUnloadFullNos.length" @click="previewCargoBackfill(row, 'unload_full')">
                        原重瓶退站核查（{{ selectedUnloadFullNos.length }}）
                      </button>
                    </view>
                  </view>
                  <view v-if="cargoFullBottles.length" class="bottle-chips">
                    <button
                      v-for="b in cargoFullBottles"
                      :key="'f-' + b.id"
                      type="button"
                      class="chip chip--full"
                      :class="{ 'is-selected-full': selectedUnloadFullNos.includes(b.no) }"
                      @click="board.canCargoBackfill && toggleUnloadFullNo(b.no)"
                    >
                      {{ board.canCargoBackfill ? (selectedUnloadFullNos.includes(b.no) ? '☑ ' : '☐ ') : '' }}{{ b.no }}
                    </button>
                  </view>
                  <text v-if="board.canCargoBackfill && cargoFullBottles.length" class="muted">提示：若重瓶未卖出且已原瓶卸回站内，可勾选后点「原重瓶退站核查」</text>
                  <text v-else-if="!cargoFullBottles.length" class="muted">车上暂无重瓶</text>
                </view>

                <view class="cargo-section">
                  <view class="cargo-section__head">
                    <text class="cargo-section__title">当前车上空瓶（{{ cargoEmptyBottles.length }} 只）</text>
                    <view v-if="board.canCargoBackfill && cargoEmptyBottles.length" class="cargo-panel__actions">
                      <button type="button" class="btn-sm" @click="selectAllEmpty(true)">全选</button>
                      <button type="button" class="btn-sm" @click="selectAllEmpty(false)">清空</button>
                      <button type="button" class="btn-sm primary" :disabled="cargoBusy || !selectedUnloadNos.length" @click="previewCargoBackfill(row, 'unload')">
                        核查并卸下已选空瓶（{{ selectedUnloadNos.length }}）
                      </button>
                    </view>
                  </view>
                  <view v-if="cargoEmptyBottles.length" class="bottle-chips">
                    <button
                      v-for="b in cargoEmptyBottles"
                      :key="'e-' + b.id"
                      type="button"
                      class="chip chip--empty"
                      :class="{ 'is-selected': selectedUnloadNos.includes(b.no) }"
                      @click="board.canCargoBackfill && toggleUnloadNo(b.no)"
                    >
                      {{ board.canCargoBackfill ? (selectedUnloadNos.includes(b.no) ? '☑ ' : '☐ ') : '' }}{{ b.no }}
                    </button>
                  </view>
                  <text v-else class="muted">车上暂无空瓶</text>
                </view>

                <view v-if="board.canCargoBackfill" class="cargo-section cargo-section--backfill">
                  <text class="cargo-section__title">电脑端补录装车（重瓶）</text>
                  <view class="cargo-input-row">
                    <input
                      class="cargo-input"
                      v-model="loadInputText"
                      :disabled="cargoBusy"
                      placeholder="输入或粘贴瓶号，支持顿号/逗号/空格分隔，如：236、235、242"
                    />
                    <button type="button" class="btn-sm primary" :disabled="cargoBusy || !loadInputText.trim()" @click="previewCargoBackfill(row, 'load')">
                      核查装车瓶号
                    </button>
                  </view>
                </view>

                <view v-if="cargoPreview" class="cargo-preview">
                  <view class="cargo-panel__head">
                    <text class="cargo-section__title">
                      {{ cargoPreviewTitle(cargoPreview) }}（{{ cargoPreview.checks.length }} 只）
                    </text>
                    <button type="button" class="btn-sm" :disabled="cargoBusy" @click="cargoPreview = null">关闭核查</button>
                  </view>
                  <view v-if="cargoPreview.blockReasons.length" class="cargo-preview__danger">
                    <text class="issue line" v-for="(msg, idx) in cargoPreview.blockReasons" :key="'cb-' + idx">• {{ msg }}</text>
                  </view>
                  <view class="cargo-preview__list">
                    <view v-for="c in cargoPreview.checks" :key="'chk-' + c.no" class="cargo-preview__row">
                      <text class="cargo-preview__no">{{ c.no }}</text>
                      <text :class="c.ok ? 'ready' : 'issue'">{{ c.detail }}</text>
                    </view>
                  </view>
                  <text class="muted">
                    预计提交后车上：{{ cargoPreview.projectedOnboard.total ? (cargoPreview.projectedOnboard.full + ' 重 · ' + cargoPreview.projectedOnboard.empty + ' 空') : '0 瓶' }}
                  </text>
                  <view class="cargo-preview__footer">
                    <button type="button" class="btn-sm" :disabled="cargoBusy" @click="cargoPreview = null">取消</button>
                    <button
                      type="button"
                      class="btn-sm primary"
                      :disabled="cargoBusy || !cargoPreview.canCommit"
                      @click="submitCargoBackfill(row)"
                    >
                      {{ cargoBusy ? '正在原子提交…' : cargoPreviewConfirmLabel(cargoPreview) }}
                    </button>
                  </view>
                </view>

                <view class="cargo-section">
                  <text class="cargo-section__title">最近装卸 / 销售流水</text>
                  <text v-if="!cargoDetail.history?.length" class="muted">暂无流水记录</text>
                  <view v-for="item in (cargoDetail.history || []).slice(0, 8)" :key="item.id" class="cargo-hist-row">
                    <text class="cargo-hist-row__meta">
                      <b>#{{ item.revision }} {{ cargoReversalLabel(item) || cargoDirLabel(item.direction) }}</b> · {{ item.bottles?.length || 0 }} 瓶 · {{ formatTime(item.at) }} · {{ item.operator }}
                    </text>
                    <text class="muted">{{ (item.bottles || []).map(b => b.no).join('、') }}</text>
                  </view>
                </view>
              </template>
            </view>
          </view>
        </view>
        <view class="tools" v-if="board.canSave">
          <select v-model="swapMode" :disabled="locked" aria-label="互换方式">
            <option value="driver">互换司机</option>
            <option value="partner">互换搭档</option>
            <option value="both">整组对调</option>
          </select>
          <select v-model="swapA" :disabled="locked" aria-label="第一辆车"><option value="">选择第一辆车</option><option v-for="r in board.rows" :key="r.plate">{{ r.plate }}</option></select>
          <span class="muted">与</span>
          <select v-model="swapB" :disabled="locked" aria-label="第二辆车"><option value="">选择第二辆车</option><option v-for="r in board.rows" :key="r.plate">{{ r.plate }}</option></select>
          <button :disabled="locked || !swapA || !swapB || swapA===swapB" @click="swap">执行互换</button>
        </view>
        <text class="line"><b>未派车人员</b>　{{ freeStaff.map(staffLabel).join('、') || '全部已安排' }}</text>
        <view v-if="needsAccounts && board.canProvision" class="tools">
          <label v-if="missing">新账号初始密码 <input type="password" v-model="password" autocomplete="new-password" placeholder="输入本批约定密码" /></label>
          <button :disabled="locked || board.rows.some(r=>r.issues.length) || (missing && password.length<6)" @click="begin('accounts')">预检并补齐车辆账号</button>
        </view>
        <view v-if="pending" class="tools pending-box">
          <text>有一批操作等待核实。</text>
          <button :disabled="busy" @click="recover">查询批次结果</button>
          <template v-if="retryable">
            <label v-if="pending.mode==='accounts' && missing">重新输入初始密码 <input type="password" v-model="password" autocomplete="new-password" placeholder="6位以上密码" /></label>
            <button :disabled="busy || (pending.mode==='accounts' && missing && password.length<6)" @click="sendPending">按原批次重试</button>
          </template>
        </view>
        <button v-if="conflict && !pending" :disabled="busy" @click="reload">载入最新安排并重新核对</button>
        <view class="history">
          <view class="history-head">
            <text class="title">调整记录</text>
            <select v-model="historyPlate" aria-label="按车牌筛选调整记录">
              <option value="">全部车辆</option>
              <option v-for="r in board.rows" :key="'filter-' + r.plate" :value="r.plate">{{ r.plate }}</option>
            </select>
          </view>
          <text v-if="!filteredHistory.length" class="muted">{{ historyPlate ? '当前已加载记录中暂无 ' + historyPlate + ' 的调整' : '暂无调整记录' }}</text>
          <view v-for="h in filteredHistory" :key="h.batchId" class="record">
            <text><b>{{ h.operator }}</b> · {{ h.mode==='accounts'?'批量配置车辆账号':'保存调度' }}</text><text class="muted">{{ formatTime(h.createdAt) }}</text>
            <text class="line" v-for="c in h.visibleChanges" :key="c.plate">{{ c.plate }}　{{ h.mode==='accounts' ? (c.status==='missing'?'已创建账号 ':'已校正账号 ') + c.username : ((c.before.filter(Boolean).join('、') || '机动待命') + ' → ' + (c.after.filter(Boolean).join('、') || '机动待命（临时选择）')) }}</text>
          </view>
          <button v-if="hasMore" :disabled="busy" @click="older">更早记录</button>
        </view>
      </template>
    </view>
  </AppPage>
</template>
<script setup>
import { cargoReversalLabel } from '@/services/mappers/cargoReversalLabel'
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import AppPage from '@/components/base/AppPage.vue'
import { dispatchRequest, vehicleCargoRequest } from '@/services/api/fleetDispatch'
import { getUser, getToken } from '@/services/auth'

const owner=getUser()?._id, token=getToken(), key='crm_fleet_pending_v1_'+owner
const board=ref(null), crew=ref({}), pending=ref(null), history=ref([]), hasMore=ref(false)
const busy=ref(false), conflict=ref(false), message=ref(''), password=ref(''), retryable=ref(false)
const swapMode=ref('driver'), swapA=ref(''), swapB=ref(''), historyPlate=ref('')
const expandedPlate=ref(''), cargoDetail=ref(null), cargoLoading=ref(false), cargoBusy=ref(false), cargoError=ref('')
const loadInputText=ref(''), selectedUnloadNos=ref([]), selectedUnloadFullNos=ref([]), cargoPreview=ref(null)
let alive=true
const current=()=>alive && owner && getUser()?._id===owner && getToken()===token
const locked=computed(()=>busy.value || !!pending.value || conflict.value)
const choices=computed(()=>board.value?.staff.filter(p=>p.is_active) || [])
const freeStaff=computed(()=>choices.value.filter(s=>!Object.values(crew.value).flat().includes(s._id)))
const missing=computed(()=>board.value?.rows.some(r=>r.status==='missing'))
const needsAccounts=computed(()=>board.value?.rows.some(r=>r.status!=='ready'))
const statuses={ready:'已绑定',missing:'待开通',repair:'待校正',conflict:'需核对'}
const isRowChanged=(row)=>JSON.stringify(crew.value[row.plate])!==JSON.stringify(row.assigned)
const changed=computed(()=>board.value?.rows.some(isRowChanged))
const filteredHistory=computed(()=>history.value.map(h=>{
  const visibleChanges=historyPlate.value ? (h.changes||[]).filter(c=>c.plate===historyPlate.value) : (h.changes||[])
  return {...h,visibleChanges}
}).filter(h=>h.visibleChanges.length>0))
const errors=computed(()=>{
  const issues={}, used=new Map()
  const add=(plate,msg)=>{(issues[plate] ||= new Set()).add(msg)}
  for(const [plate,ids] of Object.entries(crew.value)){
    if(!ids[0] && ids[1]) add(plate,'请先选择司机，或将搭档一并置空为机动待命')
    for(const id of ids.filter(Boolean)){
      const person=choices.value.find(s=>s._id===id)
      if(!person) add(plate,'人员档案已停用或超出名单，请重新选择')
      if(used.has(id)){
        const other=used.get(id)
        const msg=(person?.name || '该人员')+(other===plate?'不能兼任同车两个位置':'同时安排在 '+other+' 和 '+plate)
        add(plate,msg);add(other,msg)
      } else used.set(id,plate)
    }
  }
  return Object.fromEntries(Object.entries(issues).map(([p,set])=>[p,[...set]]))
})
const valid=computed(()=>!Object.keys(errors.value).length)
const cargoFullBottles=computed(()=>(cargoDetail.value?.bottles||[]).filter(b=>(b.kind||'full')==='full'))
const cargoEmptyBottles=computed(()=>(cargoDetail.value?.bottles||[]).filter(b=>(b.kind||'full')==='empty'))
function cargoDirLabel(dir){return {load:'装车',unload:'卸车',sale_out:'销售出库',sale_back:'销售回瓶',claim_release:'库存更正'}[dir]||dir}
function cargoPreviewTitle(pv){
  if(pv.direction==='sale_load_out') return `补记装车+出库核查（${pv.sale?.date || ''} ${pv.sale?.customerName || ''}）`
  if(pv.direction==='unload_full') return '原重瓶退站核查结果'
  return pv.direction==='load' ? '补录装车核查结果' : '补录卸车核查结果'
}
function cargoPreviewConfirmLabel(pv){
  if(pv.direction==='sale_load_out') return '确认原子补记装车出库'
  if(pv.direction==='unload_full') return '确认原重瓶退站'
  return pv.direction==='load' ? '确认原子装车' : '确认原子卸车'
}
function copyBottleNos(nos){
  const text=(nos||[]).join('、')
  if(!text)return
  if(typeof navigator!=='undefined' && navigator.clipboard?.writeText){
    navigator.clipboard.writeText(text).then(()=>{uni.showToast({title:'已复制瓶号',icon:'success'})}).catch(()=>{uni.setClipboardData({data:text})})
    return
  }
  uni.setClipboardData({data:text})
}
function closeCargoPanel(){expandedPlate.value='';cargoDetail.value=null;cargoError.value='';cargoPreview.value=null;loadInputText.value='';selectedUnloadNos.value=[];selectedUnloadFullNos.value=[]}
async function toggleCargoPanel(row){
  if(!row?.vehicleId)return
  if(expandedPlate.value===row.plate){closeCargoPanel();return}
  expandedPlate.value=row.plate;cargoDetail.value=null;cargoError.value='';cargoPreview.value=null;loadInputText.value='';selectedUnloadNos.value=[];selectedUnloadFullNos.value=[]
  await loadCargoDetail(row)
}
async function loadCargoDetail(row){
  if(!row?.vehicleId || cargoLoading.value)return
  cargoLoading.value=true;cargoError.value=''
  try{
    const r=await vehicleCargoRequest('cargoBoard',{vehicleId:row.vehicleId,cargoProtocol:2})
    if(!current())return
    if(r.code!==0)throw Error(r.msg || '读取车上清单失败')
    cargoDetail.value=r.data
    selectedUnloadNos.value=(r.data?.bottles||[]).filter(b=>(b.kind||'full')==='empty').map(b=>b.no)
    selectedUnloadFullNos.value=[]
  }catch(e){
    if(current())cargoError.value=e.message || '读取车上清单失败'
  }finally{if(alive)cargoLoading.value=false}
}
function toggleUnloadNo(no){
  const set=new Set(selectedUnloadNos.value)
  if(set.has(no))set.delete(no);else set.add(no)
  selectedUnloadNos.value=[...set]
  cargoPreview.value=null
}
function toggleUnloadFullNo(no){
  const set=new Set(selectedUnloadFullNos.value)
  if(set.has(no))set.delete(no);else set.add(no)
  selectedUnloadFullNos.value=[...set]
  cargoPreview.value=null
}
function selectAllEmpty(all){
  selectedUnloadNos.value=all ? cargoEmptyBottles.value.map(b=>b.no) : []
  cargoPreview.value=null
}
async function previewSaleLoadBackfill(row, missingSale){
  if(cargoBusy.value || !row?.vehicleId || !missingSale?.saleId)return
  cargoBusy.value=true;cargoError.value='';cargoPreview.value=null
  try{
    const r=await vehicleCargoRequest('cargoWebSaleLoadBackfillPreview',{vehicleId:row.vehicleId,saleId:missingSale.saleId})
    if(!current())return
    if(r.code!==0)throw Error(r.msg || '核查失败')
    cargoPreview.value=r.data
  }catch(e){
    if(current())cargoError.value=e.message || '核查失败'
  }finally{if(alive)cargoBusy.value=false}
}
async function previewCargoBackfill(row, direction){
  if(cargoBusy.value || !row?.vehicleId)return
  const payload=direction==='load'
    ? {vehicleId:row.vehicleId,direction:'load',bottlesText:loadInputText.value}
    : direction==='unload_full'
      ? {vehicleId:row.vehicleId,direction:'unload_full',bottleNos:selectedUnloadFullNos.value}
      : {vehicleId:row.vehicleId,direction:'unload',bottleNos:selectedUnloadNos.value}
  cargoBusy.value=true;cargoError.value='';cargoPreview.value=null
  try{
    const r=await vehicleCargoRequest('cargoWebBackfillPreview',payload)
    if(!current())return
    if(r.code!==0)throw Error(r.msg || '核查失败')
    cargoPreview.value=r.data
  }catch(e){
    if(current())cargoError.value=e.message || '核查失败'
  }finally{if(alive)cargoBusy.value=false}
}
async function submitCargoBackfill(row){
  if(cargoBusy.value || !cargoPreview.value?.canCommit || !row?.vehicleId)return
  const pv=cargoPreview.value
  const bottleNos=pv.checks.map(c=>c.no)
  if(pv.direction==='unload_full'){
    const ans=await new Promise(resolve=>uni.showModal({
      title:'二次确认：原重瓶退回站内',
      content:`确认 ${bottleNos.join('、')} 这 ${bottleNos.length} 只重瓶未卖出且已原瓶卸回站内？`,
      success:resolve,fail:()=>resolve({confirm:false})
    }))
    if(!ans.confirm || !current())return
  }
  cargoBusy.value=true;cargoError.value=''
  try{
    const r=pv.direction==='sale_load_out'
      ? await vehicleCargoRequest('cargoWebSaleLoadBackfillSubmit',{
          vehicleId:row.vehicleId,saleId:pv.sale.id,revision:pv.vehicle.revision,batchId:makeBatchId()
        })
      : await vehicleCargoRequest('cargoWebBackfillSubmit',{
          vehicleId:row.vehicleId,direction:pv.direction,revision:pv.vehicle.revision,batchId:makeBatchId(),bottleNos
        })
    if(!current())return
    if(r.code!==0)throw Error(r.msg || '提交失败')
    cargoPreview.value=null
    if(pv.direction==='load')loadInputText.value=''
    if(pv.direction==='unload_full')selectedUnloadFullNos.value=[]
    const doneLabel=pv.direction==='sale_load_out'?'补记装车+出库':pv.direction==='unload_full'?'原重瓶退站':pv.direction==='load'?'补录装车':'补录卸车'
    message.value=`${row.plate} 已完成${doneLabel}（${bottleNos.length} 瓶）。`
    await loadCargoDetail(row)
    await fetchBoard({ preserveCrew: true })
  }catch(e){
    if(current())cargoError.value=e.message || '提交失败'
  }finally{if(alive)cargoBusy.value=false}
}
function makeBatchId(){
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return 'fleet_' + crypto.randomUUID()
  return 'fleet_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6)
}
function staffLabel(p){return choices.value.filter(x=>x.name===p.name).length>1?p.name+' · '+p._id.slice(-6):p.name}
function formatTime(ms){return new Date(ms).toLocaleString('zh-CN',{hour12:false})}
function formatCargo(cargo){
  if(!cargo || !cargo.total) return '车上 0 瓶'
  return `车上 ${cargo.full} 重 · ${cargo.empty} 空`
}
function resetChanges(){
  if(!board.value)return
  crew.value=Object.fromEntries(board.value.rows.map(r=>[r.plate,[...r.assigned]]))
  message.value='已还原为当前已保存排班。'
}
function swap(){
  const plateA=swapA.value, plateB=swapB.value
  const a=crew.value[plateA], b=crew.value[plateB]
  if(!a || !b) return
  if(swapMode.value==='driver') [a[0],b[0]]=[b[0],a[0]]
  else if(swapMode.value==='partner') [a[1],b[1]]=[b[1],a[1]]
  else { [a[0],b[0]]=[b[0],a[0]]; [a[1],b[1]]=[b[1],a[1]] }
  const modeLabel={driver:'司机',partner:'搭档',both:'整组人员'}[swapMode.value]
  swapA.value=''; swapB.value=''
  message.value=`已互换 ${plateA} 与 ${plateB} 的${modeLabel}，请点击「保存调度」生效。`
}
function showBoard(value, preserveCrew = false){
  const prevBoard = board.value
  const prevCrew = crew.value || {}
  board.value=value
  crew.value=Object.fromEntries(value.rows.map(r=>{
    if (preserveCrew && prevBoard) {
      const oldRow = prevBoard.rows.find(x => x.plate === r.plate)
      const draft = prevCrew[r.plate]
      if (oldRow && draft && JSON.stringify(draft) !== JSON.stringify(oldRow.assigned)) {
        return [r.plate, [...draft]]
      }
    }
    return [r.plate,[...r.suggested]]
  }))
  history.value=value.history;hasMore.value=value.moreHistory;conflict.value=false
}
async function fetchBoard({ preserveCrew = false } = {}){
  const r=await dispatchRequest('fleetBoardV1')
  if(!current())return
  if(r.code!==0)throw Error(r.msg || '读取失败')
  showBoard(r.data, preserveCrew)
}
async function work(fn){
  if(busy.value || !current())return
  busy.value=true
  try{await fn()}catch(e){if(current())message.value=e.message || '网络异常，请重试'}finally{if(alive)busy.value=false}
}
function reload(){return work(async()=>{message.value='';await fetchBoard()})}
function older(){return work(async()=>{
  const r=await dispatchRequest('fleetBoardV1',{before:history.value[history.value.length-1]?.revision})
  if(!current())return
  if(r.code!==0)throw Error(r.msg)
  history.value.push(...r.data.history);hasMore.value=r.data.moreHistory
})}
function begin(mode){return work(async()=>{
  if(pending.value || conflict.value)return
  const rows=board.value.rows
  const changes=rows.filter(r=>mode==='accounts'?r.status!=='ready':JSON.stringify(crew.value[r.plate])!==JSON.stringify(r.assigned))
  const text=changes.map(r=>r.plate+'　'+(mode==='accounts'?(r.status==='missing'?'开通 '+r.username:r.differences.join('、')):(crew.value[r.plate].map(id=>choices.value.find(p=>p._id===id)?.name).filter(Boolean).join('、') || '机动待命（临时选择）'))).join('\n')
  const answer=await new Promise(resolve=>uni.showModal({title:mode==='accounts'?'确认车辆账号配置':'确认五车调度',content:text,success:resolve,fail:()=>resolve({confirm:false})}))
  if(!answer.confirm || !current())return
  const packet={mode,batchId:makeBatchId(),revision:board.value.revision,versions:Object.fromEntries(rows.map(r=>[r.plate,r.version]))}
  if(mode==='crew')packet.assignments=JSON.parse(JSON.stringify(crew.value))
  uni.setStorageSync(key,packet);pending.value=packet;retryable.value=false
  await transmit()
})}
function clearPending(){uni.removeStorageSync(key);pending.value=null;retryable.value=false}
async function finished(note){
  // Provisioning only touches accounts. Carry unsaved crew choices across its readback.
  const edits = {}
  if (pending.value?.mode==='accounts' && board.value) {
    for (const row of board.value.rows) {
      if (JSON.stringify(crew.value[row.plate])!==JSON.stringify(row.suggested)) {
        edits[row.plate]={baseline:row.assigned.slice(),selection:crew.value[row.plate].slice()}
      }
    }
  }
  clearPending();password.value='';message.value=note
  await fetchBoard()
  if (!current()) return
  for(const row of board.value.rows){
    const edit=edits[row.plate]
    if(edit && JSON.stringify(row.assigned)===JSON.stringify(edit.baseline)) crew.value[row.plate]=edit.selection
  }
}
async function transmit(){
  const p=pending.value
  if(!p)return
  const r=await dispatchRequest(p.mode==='crew'?'fleetSaveV1':'fleetProvisionV1',{...p,...(p.mode==='accounts'?{password:password.value}:{})})
  if(!current())return
  if(r.code===0)return finished(p.mode==='accounts'?'车辆账号已核实，请核对人员后保存调度。':'调度已保存。')
  if([400,403,409,422].includes(r.code)){
    clearPending()
    conflict.value=r.code===409
    message.value=[r.msg,...(r.data?.changed || []),...Object.entries(r.data?.errors || {}).map(([plate,msg])=>plate+' '+msg.join('、'))].join('　')
  }else message.value='结果尚待核实，请查询原批次。'
}
function sendPending(){return work(transmit)}
function recover(){return work(checkReceipt)}
async function checkReceipt(){
  if(!pending.value)return
  const r=await dispatchRequest('fleetResultV1',{batchId:pending.value.batchId})
  if(!current())return
  if(r.code===0)return finished('已核实，这批操作已保存。')
  retryable.value=r.code===404;message.value=r.msg || '查询失败，请重试'
}
onMounted(()=>work(async()=>{pending.value=uni.getStorageSync(key)||null;await fetchBoard();if(current() && pending.value)await checkReceipt()}))
onBeforeUnmount(()=>{alive=false;password.value=''})
</script>
<style scoped>
.dispatch{box-sizing:border-box;width:100%;max-width:1100px;margin:auto;color:#17312e;padding:24px 16px 60px;font-family:inherit}
.heading,.heading-actions,.tools,.history-head{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.heading,.history-head{justify-content:space-between}.heading{margin-bottom:20px}.history-head{margin-bottom:8px}
.title{display:block;font-weight:700;font-size:23px}.muted,.hint{display:block;color:#566d69;font-size:13px;margin-top:4px}
.sheet,.history{border:1px solid #d5dfdc;border-radius:10px;background:white;overflow:hidden}
.row{display:grid;grid-template-columns:1.4fr 1fr 1fr .7fr;align-items:center;gap:18px}
.labels{padding:10px 18px;background:#edf3f0;color:#44605b;font-size:13px}.entry{padding:13px 18px;border-top:1px solid #e2e8e5;transition:background .15s}.entry.modified{background:#f2f8ff}
.plate-line{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.plate{font-size:17px;font-weight:700;letter-spacing:.02em}.ready{color:#166553}.issue{color:#963e21}.issue.line{font-size:13px;margin-top:5px}
.tag-dirty{display:inline-block;padding:2px 7px;border-radius:99px;background:#dbeafe;color:#1d4ed8;font-size:11px;font-weight:600}
.badge-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:6px}
.cargo-tag{display:inline-block;padding:3px 10px;border-radius:6px;font-size:12px;font-weight:600;border:none;cursor:pointer;line-height:1.4}
.cargo-tag--empty{background:#edf3f0;color:#3d5a55}.cargo-tag--active{background:#fef3c7;color:#92400e}.cargo-tag--warn{background:#fee2e2;color:#b91c1c}
.cargo-section--warn{background:#fef2f2;border-color:#fecaca}
.cargo-panel{margin-top:14px;padding:14px 16px;border-radius:8px;background:#f8faf9;border:1px solid #d5dfdc;display:flex;flex-direction:column;gap:12px}
.cargo-panel__head,.cargo-section__head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.cargo-panel__title{font-size:15px;font-weight:700;color:#17312e}
.cargo-panel__actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.cargo-section{padding:10px 12px;border-radius:6px;background:white;border:1px solid #e2e8e5;display:flex;flex-direction:column;gap:8px}
.cargo-section--backfill{background:#f3f8f6;border-color:#c6dcd4}
.cargo-section__title{font-size:13px;font-weight:700;color:#27443f}
.bottle-chips{display:flex;flex-wrap:wrap;gap:6px}
.chip{display:inline-block;padding:4px 9px;border-radius:6px;font-size:13px;font-weight:600;border:1px solid transparent;line-height:1.2}
.chip--full{background:#e0f2fe;color:#0369a1;border-color:#bae6fd;cursor:pointer}
.chip--full.is-selected-full{background:#bae6fd;border-color:#0284c7;box-shadow:0 0 0 1px #0284c7}
.selectable-text{user-select:text;-webkit-user-select:text}
.chip--empty{background:#fff7ed;color:#9a3412;border-color:#fed7aa;cursor:pointer}
.chip--empty.is-selected{background:#ffedd5;border-color:#ea580c;box-shadow:0 0 0 1px #ea580c}
.cargo-input-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.cargo-input{flex:1;min-width:220px;height:36px;padding:0 10px;border:1px solid #a0b4ad;border-radius:6px;background:white;font-size:13px}
.btn-sm{padding:6px 11px;font-size:12px;border-radius:5px;border:1px solid #cbd5e1;background:white;color:#17312e}
.btn-sm.primary{background:#176855;color:white;border-color:#176855}
.cargo-preview{padding:12px;border-radius:6px;background:#fff;border:1px solid #93c5fd;display:flex;flex-direction:column;gap:8px}
.cargo-preview__danger{padding:8px 10px;border-radius:6px;background:#fef2f2;border:1px solid #fecaca}
.cargo-preview__list{display:flex;flex-direction:column;gap:4px}
.cargo-preview__row{display:flex;gap:10px;font-size:13px;line-height:1.4}
.cargo-preview__no{min-width:48px;font-weight:700}
.cargo-preview__footer{display:flex;justify-content:flex-end;gap:8px;margin-top:4px}
.cargo-hist-row{padding:6px 0;border-top:1px dashed #e2e8e5;display:flex;flex-direction:column;gap:2px}
.cargo-hist-row:first-of-type{border-top:none}
.cargo-hist-row__meta{font-size:13px;color:#1e293b}
.mobile-label{display:none}.tools{margin:18px 0}.pending-box{padding:12px 14px;border-radius:8px;background:#fff8eb;border:1px solid #f5d7a1}.line{display:block}.history{margin-top:24px;padding:18px}.record{padding:12px 0;border-bottom:1px solid #e2e8e5}
button{margin:0;font:inherit;font-size:14px;line-height:1.3;padding:9px 14px;border-radius:6px}button.primary{background:#176855;color:white}button[disabled]{opacity:.55}
select,input{font:inherit;color:inherit;background:white;border:1px solid #a0b4ad;border-radius:5px;padding:8px;max-width:100%;box-sizing:border-box}.row select{width:100%}.tools input{display:inline-block;height:36px;vertical-align:middle}
.notice{background:#fff3de;color:#684819;padding:11px 14px;margin-bottom:14px;border-radius:6px}
@media(max-width:650px){.dispatch{padding:12px 4px}.labels{display:none}.row{grid-template-columns:1fr 1fr;gap:8px}.row>view{grid-column:1}.row>text{grid-column:2;grid-row:1;text-align:right}.mobile-label{display:block;font-size:12px;color:#566d69}.entry{padding:12px}.title{font-size:20px}}
</style>
