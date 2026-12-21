'use strict'
const test = require('node:test'), assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm')
const { createRequire } = require('node:module')
const ROOT = process.env.MOBILE_SALE_TEST_ROOT || path.resolve(__dirname, '..')
const { makeDb } = require(path.join(ROOT, 'scripts/lib/accountingTestHarness.cjs'))
const M = require(path.join(ROOT, 'uniCloud-alipay/cloudfunctions/crm-sale/mobileSaleCreate.js'))
const Effects = require(path.join(ROOT, 'uniCloud-alipay/cloudfunctions/common/mobileSaleEffects.js'))
const { hasPagePermission } = require(path.join(ROOT, 'uniCloud-alipay/cloudfunctions/common/pageAcl.js'))
const clone = value => structuredClone(value)
function database(tables, hooks = {}) {
  const writes = [], calls = []; let serial = 0, commits = 0
  function api(state, journal = null) {
    const base = makeDb(state, { get: async (name, rows, opts) => {
      if (hooks.read) await hooks.read(name, rows, opts)
      return { data: clone(rows) }
    } })
    base.command.set = value => ({ $set: value })
    function wrap(name, query) {
      return new Proxy(query, { get(q, key) {
        if (['where','doc','field','orderBy','skip','limit'].includes(key)) return (...args) => wrap(name, q[key](...args))
        if (key === 'add') return async input => {
          const ids = []
          for (const raw of Array.isArray(input) ? input : [input]) {
            const row = clone({ ...raw, _id: raw._id || `new-${++serial}` })
            if ((state[name] || []).some(r => r._id === row._id)) throw Error('duplicate key E11000')
            if (journal && hooks.txWrite) await hooks.txWrite(name, row)
            if (!journal && hooks.write) await hooks.write(name, row)
            ;(state[name] ||= []).push(row)
            ;(journal || writes).push({ kind:'add', name, id:row._id, row:clone(row) })
            ids.push(row._id)
          }
          return Array.isArray(input) ? { ids } : { id: ids[0] }
        }
        if (key === 'update') return async patch => {
          const rows = (await q.get()).data
          for (const found of rows) {
            if (journal && hooks.txWrite) await hooks.txWrite(name, patch)
            if (!journal && hooks.write) await hooks.write(name, patch)
            const row = state[name].find(r => r._id === found._id), before = clone(row)
            for (const [field, value] of Object.entries(clone(patch))) {
              if (value && typeof value === 'object' && field === 'mobile_sale_vehicle_ticket' && row[field] === null && !('$set' in value)) {
                throw Error('Cannot create a nested field in a null ticket')
              }
              row[field] = value && typeof value === 'object' && '$set' in value ? value.$set : value
            }
            ;(journal || writes).push({ kind:'update', name, id:row._id, before, row:clone(row) })
          }
          return { updated: rows.length }
        }
        if (key === 'remove') return async () => {
          const rows = (await q.get()).data
          for (const row of rows) {
            state[name] = state[name].filter(r => r._id !== row._id)
            ;(journal || writes).push({ kind:'remove', name, id:row._id, before:clone(row) })
          }
          return { deleted:rows.length }
        }
        return q[key]
      } })
    }
    return { ...base, collection:name=>wrap(name,base.collection(name)) }
  }
  const db = api(tables)
  db.startTransaction = async () => {
    const local = clone(tables), journal = []; let ended = false
    return { ...api(local, journal), rollback:async()=>{ if(ended) throw Error('transaction ended'); ended=true }, commit:async()=>{
      if(ended) throw Error('transaction ended')
      if(hooks.beforeCommit) await hooks.beforeCommit(journal)
      const next=clone(tables)
      for(const change of journal) {
        const rows=next[change.name] ||= [], index=rows.findIndex(row=>row._id===change.id)
        if(change.kind==='add') { if(index>=0) throw Error('duplicate key at commit'); rows.push(clone(change.row)) }
        else {
          if(index<0 || JSON.stringify(rows[index])!==JSON.stringify(change.before)) throw Error('transaction write conflict')
          if(change.kind==='remove') rows.splice(index,1); else rows[index]=clone(change.row)
        }
      }
      for(const key of Object.keys(tables)) delete tables[key]
      Object.assign(tables,next);writes.push(...journal);ended=true;commits++
      if(hooks.afterCommit) await hooks.afterCommit(journal,commits)
      return { ok:true }
    } }
  }
  return { db, writes, calls }
}
const todayBjt = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
function payload() {
  return { base: { date:todayBjt(), customerId:'customer-1', settlementCustomerId:'customer-1', customerName:'Synthetic customer', delivery1:'Driver', delivery2:'', vehicleId:'', carNo:'TEST', remark:'',
    bizMode:'bottle', priceUnit:'kg', settlementMode:'sale', unitPrice:5, paymentStatus:'unpaid', paymentMethod:'on_account', amountReceived:0, roundingAmount:0, applyOffsetCredit:false, offsetEnabled:false },
    outRows:[{bottle_no:'B1',bottle_id:'bottle-1',gross:12.5,tare:2,net:10.5,weight_source:'web_ble',weight_sampled_at:1792000000000,scale_session_id:'session-1',scale_stable_seq:2,
      scan_location:{status:'failed',captured_at:1792000000000,source:'mobile_bottle_scan',error_code:'permission_denied',error_message:'定位被拒绝'}}],
    backRows:[], depositRows:[{bottle_no:'B1'}], agentSaleRows:[] }
}
function harness(hooks = {}) {
  const todayMonth = todayBjt().slice(0, 7)
  const periods = [{_id:'period-2026-10',period:'2026-10',status:'open',version:1,revision:1}]
  if (todayMonth !== '2026-10') periods.push({_id:'period-'+todayMonth,period:todayMonth,status:'open',version:1,revision:1})
  const tables = { crm_users:[{_id:'operator-1',token:'operator',role:'pda_operator',mobile_sale_defaults:{vehicle_id:'vehicle-test',vehicle_no:'TEST'}}, {_id:'admin',token:'admin',role:'superadmin'},
    {_id:'other',token:'other',role:'pda_operator'}, {_id:'reader',token:'reader',role:'user',page_permissions:{'/pages/pda/sale-create':{view:true,create:false}}}],
    crm_accounts:['1122','6001','1001'].map(code=>({_id:'account-'+code,code,name:'Synthetic '+code,type:code==='6001'?'revenue':'asset',direction:code==='6001'?'credit':'debit',level:1,parent_code:null,is_active:true,version:1})),
    crm_periods:periods,
    crm_customers:[{_id:'customer-1',name:'Synthetic customer',default_price_unit:'kg',default_unit_price:5,is_active:true}],
    crm_bottles:[{_id:'bottle-1',bottle_no:'B1',tare_weight:2,is_active:true,status:'in_station'}], crm_sale_records:[], [M.OPERATIONS]:[] }
  const h=database(tables,hooks), filename=path.join(ROOT,'uniCloud-alipay/cloudfunctions/crm-sale/index.js')
  let TestDate = Date
  if (hooks.now != null) {
    const RealDate=Date, realStart=RealDate.now()
    const baseNow=typeof hooks.now==='number' ? hooks.now : RealDate.parse(hooks.now)
    const currentNow=()=>baseNow+(RealDate.now()-realStart)
    TestDate=class extends RealDate {
      constructor(...args){ super(...(args.length ? args : [currentNow()])) }
      static now(){ return currentNow() }
    }
  }
  const context={exports:{},require:createRequire(filename),uniCloud:{database:()=>h.db,callFunction:async request=>{
    h.calls.push(clone(request)); if(hooks.cloud) return hooks.cloud(request)
    return {result:{code:0,data:{job_id:'test-job',done:true,status:'completed',applied_amount:0,unresolved_count:0}}}
  }},console:{log(){},warn(){},error(){}}, Date:TestDate,Math,Set,Map,Buffer,process,setTimeout,clearTimeout}
  vm.runInNewContext(fs.readFileSync(filename,'utf8'),context,{filename})
  return {...h,tables,invoke:(action,data,token='operator')=>context.exports.main({action,data,token},{}),
    input:(operation='mobile-test-0001')=>({operation_id:operation,payload:payload()})}
}
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve}}

test('mobile sale keeps the original operation while waiting for a slow regulatory receipt', async () => {
  const entered = deferred(), reply = deferred()
  const h = harness({cloud: async request => {
    if (request.name === 'crm-reg-bridge') {
      entered.resolve()
      await reply.promise
    }
    return {result:{code:0,data:{job_id:'test-job',done:true,status:'completed',applied_amount:0}}}
  }})
  const input = h.input()
  const submission = h.invoke('createMobileV1', input)
  await entered.promise
  try {
    await new Promise(resolve => setTimeout(resolve, 1350))
    const pending = await h.invoke('getMobileCreateResultV1', {operation_id:input.operation_id})
    assert.equal(pending.data.source_saved, true)
    assert.equal(pending.data.processing_state, 'processing')
  } finally { reply.resolve() }
  const saved = await submission
  assert.equal(saved.data.processing_state, 'completed')
  assert.deepEqual(Array.from(saved.data.warnings), [])
  const retry = await h.invoke('createMobileV1', input)
  assert.equal(retry.data.sale_id, saved.data.sale_id)
  assert.equal(h.tables.crm_sale_records.length, 1)
  assert.equal(h.calls.filter(request => request.name === 'crm-reg-bridge').length, 1)
})

test('a regulatory rejection keeps the saved mobile sale in review and does not repeat the enqueue', async () => {
  const h = harness({cloud: async request => request.name === 'crm-reg-bridge'
    ? {result:{code:503,msg:'监管队列暂不可用'}}
    : {result:{code:0,data:{job_id:'test-job',done:true,status:'completed',applied_amount:0}}}})
  const input = h.input()
  const receipt = await h.invoke('createMobileV1', input)
  assert.equal(receipt.data.source_saved, true)
  assert.equal(receipt.data.processing_state, 'pending_review')
  assert.ok(receipt.data.warnings.includes('监管队列暂不可用'))
  assert.equal((await h.invoke('createMobileV1', input)).data.sale_id, receipt.data.sale_id)
  assert.equal(h.calls.filter(request => request.name === 'crm-reg-bridge').length, 1)
})

function loadDownstream(name, db) {
  const filename=path.join(ROOT,`uniCloud-alipay/cloudfunctions/${name}/index.js`)
  const context={exports:{},require:createRequire(filename),uniCloud:{database:()=>db},
    console:{log(){},warn(){},error(){}},Date,Math,Set,Map,Buffer,process,setTimeout,clearTimeout}
  vm.runInNewContext(fs.readFileSync(filename,'utf8'),context,{filename})
  return event=>context.exports.main(event,{})
}

function effectHarness(hooks = {}) {
  const capability={operation_key:'a'.repeat(24),token:Effects.newToken()}
  const user={_id:'operator',role:'pda_operator',page_permissions:{'/pages/pda/sale-create':{view:true,create:true}}}
  const sale={_id:capability.operation_key,created_by:user._id,mobile_create_operation_key:capability.operation_key,mobile_create_state:'processing',
    source:M.SOURCE,biz_mode:'bottle',price_unit:'kg',settlement_mode:'sale',amount_received:0,apply_offset_credit:false,offset_enabled:false,
    customer_id:'customer',out_items:[{bottle_no:'B1'}],back_items:[{bottle_no:'B2'}],deposit_rows:[{bottle_no:'B3'}]}
  const operation={_id:capability.operation_key,sale_id:sale._id,created_by:user._id,processing_state:'processing',side_effect_token_hash:Effects.tokenHash(capability.token),side_effect_claims:[]}
  const tables={[M.OPERATIONS]:[operation],crm_sale_records:[sale]}
  const db=database(tables,hooks)
  const args={db:db.db,user,hasPagePermission,capability,cloudFunction:'crm-customer-settlement',action:'autoApplyPrepayToSaleV1',data:{sale_id:sale._id,exclude_offset_credit:true}}
  return {...db,tables,user,sale,operation,capability,args,authorize:()=>Effects.authorizeMobileSaleEffect(args)}
}

test('server capability grants only exact saved-source steps once and is never returned or stored in plaintext',async()=>{
  const h=harness(),res=await h.invoke('createMobileV1',h.input())
  const calls=h.calls.filter(call=>call.data.mobile_sale_capability)
  assert.deepEqual(calls.map(call=>call.data.action).sort(),['autoApplyPrepayToSaleV1','touchV2'])
  assert.equal(h.calls.some(call=>call.data.action==='repairOffsetCreditsV1'),false)
  const capability=calls[0].data.mobile_sale_capability
  assert.match(capability.token,/^[a-f0-9]{64}$/)
  assert.equal(h.tables[M.OPERATIONS][0].side_effect_token_hash,Effects.tokenHash(capability.token))
  assert.equal(JSON.stringify(h.tables).includes(capability.token),false)
  assert.equal(JSON.stringify(res).includes(capability.token),false)
  const one=effectHarness()
  assert.equal((await one.authorize()).ok,true)
  assert.deepEqual(one.tables[M.OPERATIONS][0].side_effect_claims,['crm-customer-settlement:autoApplyPrepayToSaleV1'])
  assert.equal((await one.authorize()).code,403)
})

test('capability rejects forged credentials, owner/source/state changes, broader scope and historical repair',async()=>{
  for(const mutate of [h=>h.args.capability=null,h=>h.args.capability={...h.capability,token:'b'.repeat(64)},
    h=>h.user._id='other',h=>h.user.page_permissions['/pages/pda/sale-create'].create=false,
    h=>h.operation.processing_state='completed',h=>h.sale.mobile_create_state='pending_review',h=>h.sale.created_by='other',
    h=>h.sale.mobile_create_operation_key='b'.repeat(24),h=>h.sale.source='manual-v4',h=>h.sale.amount_received=1,
    h=>h.args.data.sale_id='other',h=>h.args.data.exclude_offset_credit=false,h=>h.args.data.customer_id='other',
    h=>{h.args.action='repairOffsetCreditsV1';h.args.data={customer_id:'customer',date_from:'2026-10-01',date_to:'2026-10-16',execute:true,auto_apply:false}},
    h=>{h.args.cloudFunction='crm-filling';h.args.action='syncStartLossAdjustmentsV1';h.args.data={bottle_nos:['B1']}},
    h=>{h.args.cloudFunction='crm-filling';h.args.action='syncStartLossAdjustmentsV1';h.args.data={bottle_nos:['B2'],filling_ids:['other']}}]) {
    const h=effectHarness();mutate(h)
    const result=await h.authorize()
    assert.equal(result.code,403,JSON.stringify(result));assert.equal(h.writes.length,0)
  }
  const h=effectHarness();h.args.cloudFunction='crm-filling';h.args.action='syncStartLossAdjustmentsV1';h.args.data={bottle_nos:['B2']}
  assert.equal((await h.authorize()).ok,true)
  h.args.cloudFunction='crm-bottle-anomaly';h.args.action='touchV2';h.args.data={bottle_nos:['B1','B2','B3'],truck_nos:[],batch_size:120,max_events_per_round:800,max_ms_per_round:2200,max_writes_per_round:120}
  assert.equal((await h.authorize()).ok,true)
})

test('concurrent claims and a lost claim response never execute a downstream step twice',async()=>{
  const h=effectHarness(),results=await Promise.all([h.authorize(),h.authorize()])
  assert.equal(results.filter(result=>result.ok).length,1)
  assert.equal(h.writes.length,1)
  const lost=effectHarness({afterCommit:async()=>{throw Error('claim response lost')}})
  assert.equal((await lost.authorize()).code,503)
  assert.equal(lost.tables[M.OPERATIONS][0].side_effect_claims.length,1)
  assert.equal((await lost.authorize()).code,403)
  assert.equal(lost.writes.length,1)
})

test('minimal account traverses real downstream ACLs without gaining direct financial, anomaly or filling access',async()=>{
  let h
  const handlers=new Map(),results=[]
  h=harness({cloud:async request=>{
    if(request.name==='crm-reg-bridge')return {result:{code:0}}
    if(!handlers.has(request.name))handlers.set(request.name,loadDownstream(request.name,h.db))
    const result=await handlers.get(request.name)(request.data)
    results.push({name:request.name,result})
    return {result}
  }})
  h.tables.crm_bottles.push({_id:'bottle-2',bottle_no:'B2',tare_weight:2,is_active:true,status:'at_customer',current_customer_id:'customer-1'})
  const input=h.input();input.payload.outRows=[];input.payload.depositRows=[]
  input.payload.backRows=[{...payload().outRows[0],bottle_no:'B2',bottle_id:'bottle-2',gross:2.5,tare:2,net:0.5}]
  input.payload.ignore_bottle_flow_warning=true
  const response=await h.invoke('createMobileV1',input)
  assert.equal(response.data.source_saved,true,JSON.stringify(response))
  assert.equal(response.data.processing_state,'completed',JSON.stringify(response))
  assert.equal((await h.invoke('getV2',{_id:response.data.sale_id},'admin')).data.should_receive,-2.5)
  assert.equal(results.length,3,JSON.stringify(results))
  for(const entry of results)assert.equal(entry.result.code,0,JSON.stringify(entry))
  assert.equal(h.tables[M.OPERATIONS][0].side_effect_claims.length,3)
  for(const request of h.calls.filter(call=>call.data.mobile_sale_capability)) {
    const {mobile_sale_capability,...event}=request.data
    assert.equal((await handlers.get(request.name)(event)).code,403)
    assert.equal((await handlers.get(request.name)({...event,mobile_sale_capability:{...mobile_sale_capability,token:'b'.repeat(64)}})).code,403)
    assert.equal((await handlers.get(request.name)(request.data)).code,403)
  }
  const settlement=handlers.get('crm-customer-settlement')
  assert.equal((await settlement({token:'operator',action:'repairOffsetCreditsV1',data:{customer_id:'customer-1',execute:true,date_from:'2026-10-01',date_to:'2026-10-16'}})).code,403)
})

function queuedRefreshHarness(initialState = 'pending') {
  const {jobKey}=require(path.join(ROOT,'uniCloud-alipay/cloudfunctions/crm-bottle-anomaly/refreshJobs.js'))
  const crypto=require('node:crypto')
  let h
  h=harness({cloud:async request=>{
    if(request.name!=='crm-bottle-anomaly')return {result:{code:0,data:{applied_amount:0}}}
    const event=request.data,bottleNos=event.data.bottle_nos.slice().sort()
    const targets=bottleNos.map(no=>({kind:'bottle',no}))
    const id=jobKey('operator-1',event.request_id,targets)
    ;(h.tables.crm_anomaly_refresh_jobs ||= []).push({_id:id,created_by:'operator-1',request_id:event.request_id,
      targets,targets_hash:crypto.createHash('sha256').update(JSON.stringify(targets)).digest('hex'),
      bottle_nos:bottleNos,truck_nos:[],target_index:0,status:initialState})
    return {result:{code:0,data:{job_id:id,status:initialState,done:false}}}
  }})
  return h
}
test('accepted refresh remains processing then query settles both rows without replaying effects',async()=>{
  const h=queuedRefreshHarness(),input=h.input(),created=await h.invoke('createMobileV1',input)
  assert.equal(created.data.processing_state,'processing',JSON.stringify(created))
  const op=h.tables[M.OPERATIONS][0],job=h.tables.crm_anomaly_refresh_jobs[0]
  assert.equal(op.anomaly_refresh_job_id,job._id);assert.equal(op.anomaly_refresh_state,'pending')
  assert.equal(job.request_id,`mobile-sale-${op._id}`);assert.equal(op.warnings.length,0)
  assert.equal(h.tables.crm_sale_records[0].mobile_create_state,'processing')
  const calls=h.calls.length,before=h.writes.length
  assert.equal((await h.invoke('getMobileCreateResultV1',{operation_id:input.operation_id})).data.processing_state,'processing')
  assert.equal(h.writes.length,before)
  job.status='complete';job.target_index=job.targets.length
  const results=await Promise.all([h.invoke('getMobileCreateResultV1',{operation_id:input.operation_id}),h.invoke('getMobileCreateResultV1',{operation_id:input.operation_id})])
  for(const result of results)assert.equal(result.data.processing_state,'completed',JSON.stringify(result))
  assert.equal(h.tables[M.OPERATIONS][0].processing_state,'completed')
  assert.equal(h.tables[M.OPERATIONS][0].anomaly_refresh_state,'complete')
  assert.equal(h.tables.crm_sale_records[0].mobile_create_state,'completed')
  assert.equal(h.calls.length,calls)
  assert.ok(h.writes.slice(before).every(row=>[M.OPERATIONS,'crm_sale_records'].includes(row.name)))
  const settled=h.writes.length
  assert.equal((await h.invoke('createMobileV1',input)).data.processing_state,'completed')
  assert.equal(h.writes.length,settled);assert.equal(h.calls.length,calls)
})
test('failed, missing, mismatched and incomplete refresh facts enter review without completing another sale',async()=>{
  const failed=queuedRefreshHarness('failed'),failedResult=await failed.invoke('createMobileV1',failed.input())
  assert.equal(failedResult.data.processing_state,'pending_review')
  assert.equal(failedResult.data.anomaly_refresh_job_id,failed.tables.crm_anomaly_refresh_jobs[0]._id)
  assert.equal(failedResult.data.anomaly_refresh_state,'failed')
  for(const mutate of [h=>{h.tables.crm_anomaly_refresh_jobs[0].status='failed'},
    h=>{h.tables.crm_anomaly_refresh_jobs=[]},h=>{h.tables.crm_anomaly_refresh_jobs[0].created_by='other'},
    h=>{h.tables.crm_anomaly_refresh_jobs[0].request_id='another-sale'},
    h=>{h.tables.crm_anomaly_refresh_jobs[0].targets[0].no='B2'},
    h=>{const job=h.tables.crm_anomaly_refresh_jobs[0];job.targets[0].kind='truck';job.targets_hash=require('node:crypto').createHash('sha256').update(JSON.stringify(job.targets)).digest('hex')},
    h=>{h.tables.crm_anomaly_refresh_jobs[0].targets_hash='wrong'},
    h=>{h.tables.crm_anomaly_refresh_jobs[0].target_index=0}]) {
    const h=queuedRefreshHarness(),input=h.input();await h.invoke('createMobileV1',input)
    const job=h.tables.crm_anomaly_refresh_jobs[0];job.status='complete';job.target_index=job.targets.length
    mutate(h)
    const calls=h.calls.length,before=h.writes.length
    const result=await h.invoke('getMobileCreateResultV1',{operation_id:input.operation_id})
    assert.equal(result.data.processing_state,'pending_review',JSON.stringify(result));assert.ok(result.data.warnings.length)
    assert.equal(h.tables[M.OPERATIONS][0].processing_state,'pending_review')
    assert.equal(h.tables.crm_sale_records[0].mobile_create_state,'pending_review')
    assert.equal(h.calls.length,calls)
    assert.ok(h.writes.slice(before).every(row=>[M.OPERATIONS,'crm_sale_records'].includes(row.name)))
  }
})

test('new mobile sales reject both directions sharing a normalized bottle before writes', async () => {
  const h = harness(), input = h.input()
  input.payload.backRows = [{ ...input.payload.outRows[0], bottle_no: ' b1 ' }]
  const result = await h.invoke('createMobileV1', input)
  assert.equal(result.data.source_saved, false)
  assert.match(result.msg, /同一销售单既出又回/)
  assert.equal(h.tables.crm_sale_records.length, 0)
  assert.equal(h.tables[M.OPERATIONS].length, 0)
})

test('mobile context and reservations use actual ACL and transactional source confirmation', async () => {
  const h = harness(), id = 'test-sale-ticket', input = h.input()
  const action = 'setMobileSaleVehicleTicketV1'
  const args = { mode:'claim', ticket:id, vehicleId:'vehicle-test', vehicleNo:'TEST' }
  const read = await h.invoke('watchMobileSaleContextV1', { customerId: 'customer-1' })
  assert.equal(read.data.customer.default_unit_price, 5)
  assert.equal(read.data.vehicleNo, 'TEST')
  assert.equal((await h.invoke(action, args, 'reader')).code, 403)
  assert.equal((await h.invoke(action, args)).code, 0)
  assert.equal((await h.invoke(action, {...args, ticket:'other-sale-ticket'})).code, 409)
  input.payload.base.vehicleTicket = id
  const result = await h.invoke('createMobileV1', input)
  assert.equal(result.data.source_saved, true, result.msg)
  const account = () => h.tables.crm_users.find(row => row.token === 'operator')
  assert.equal(account().mobile_sale_vehicle_ticket.saved, true)
  account().mobile_sale_pending_vehicle = { vehicle_id:'next', vehicle_no:'NEXT' }
  assert.equal((await h.invoke(action, { mode:'release', ticket:id })).code, 0)
  assert.equal(account().mobile_sale_defaults.vehicle_no, 'NEXT')
  assert.equal((await h.invoke('createMobileV1', input)).data.sale_id, result.data.sale_id)
  assert.equal(h.tables.crm_sale_records.length, 1)
})

test('revoked sales access can acknowledge only the original user’s operation without exposing the sale', async () => {
  const h = harness(), input = h.input()
  assert.equal((await h.invoke('createMobileV1', input)).data.source_saved, true)
  const owner = h.tables.crm_users.find(row => row.token === 'operator')
  owner.role = 'user'
  owner.page_permissions = {'/pages/pda/sale-create': {view:false, create:false}}
  const result = await h.invoke('getMobileCreateResultV1',{operation_id:input.operation_id})
  assert.equal(result.data.source_saved,true)
  assert.deepEqual(Object.keys(result.data).sort(),['operation_id','processing_state','source_saved'])
  assert.equal((await h.invoke('createMobileV1',h.input('another-operation'))).code,403)
})

test('closing a missing operation wins against a delayed source commit or returns the actual winner', async () => {
  const entered = deferred(), proceed = deferred()
  const h = harness({beforeCommit: async journal => {
    if (journal.some(x => x.name === M.OPERATIONS && x.kind === 'add')) {entered.resolve(); await proceed.promise}
  }})
  const input=h.input()
  const sending=h.invoke('createMobileV1',input)
  await entered.promise
  const closed=await h.invoke('closeMissingMobileV1',{operation_id:input.operation_id})
  assert.equal(closed.error_code,'MOBILE_SALE_CLOSED_UNSAVED')
  proceed.resolve()
  assert.equal((await sending).data.source_saved,false)
  assert.equal((await h.invoke('createMobileV1',input)).data.source_saved,false)
  assert.equal(h.tables.crm_sale_records.length,0)
  const fresh=h.input('fresh-sale-operation')
  const saved=await h.invoke('createMobileV1',fresh)
  assert.equal(saved.data.source_saved,true)
  assert.equal((await h.invoke('closeMissingMobileV1',{operation_id:fresh.operation_id})).data.sale_id,saved.data.sale_id)
  assert.equal(h.tables.crm_sale_records.length,1)
})

test('changing billing parent never moves the delivery site’s physical bottle stock', async () => {
  const h=harness()
  h.tables.crm_customers.push({_id:'new-parent',name:'New billing parent',default_unit_price:9,default_price_unit:'kg'})
  h.tables.crm_customers[0].settlement_customer_id='new-parent'
  delete h.tables.crm_customers[0].default_unit_price
  const ctx=await h.invoke('watchMobileSaleContextV1',{customerId:'customer-1'})
  assert.equal(ctx.data.customer.effective_settlement_customer_id,'new-parent')
  assert.equal(ctx.data.customer.default_unit_price,9)
  h.tables.crm_sale_records.push({_id:'other-sale',customer_id:'new-parent',delivery_customer_id:'unrelated-site',date:'2026-10-01',out_items:[{bottle_no:'OTHER'}]})
  const inventory=await h.invoke('getCustomerDepositV1',{customerId:'customer-1',date:todayBjt()})
  assert.equal(inventory.data.customer_id,'customer-1')
  assert.ok(!inventory.data.bottles.includes('OTHER'))
})

test('legacy create after a reservation expires respects the due binding and clears the old draft claim', async () => {
  for (const pending of [false,true]) {
    const h=harness(), user=h.tables.crm_users[0], input=h.input()
    user.mobile_sale_vehicle_ticket={id:'expired-ticket',vehicle_id:'vehicle-test',saved:false,expires_at:Date.now()-1}
    if (pending) {
      user.mobile_sale_pending_vehicle={vehicle_id:'new-v',vehicle_no:'NEW',apply_by:Date.now()-1}
      const old=await h.invoke('createMobileV1',input)
      assert.equal(old.data.source_saved,false)
      input.payload.base.carNo='NEW';input.payload.base.vehicleId='new-v'
    }
    assert.equal((await h.invoke('createMobileV1',input)).data.source_saved,true)
    assert.equal(h.tables.crm_users[0].mobile_sale_vehicle_ticket,null)
  }
})

test('actual mobile handler saves sale and receipt, reuses accounting and preserves capture evidence',async()=>{
  const h=harness(),input=h.input(),res=await h.invoke('createMobileV1',input)
  assert.equal(res.code,0,res.msg);assert.equal(res.data.processing_state,'completed',JSON.stringify(res))
  assert.equal(res.data.source_saved,true);assert.match(res.data.sale_id,/^[a-f0-9]{24}$/)
  assert.equal(h.tables.crm_sale_records.length,1);assert.equal(h.tables[M.OPERATIONS].length,1)
  const sale=h.tables.crm_sale_records[0]
  assert.equal(sale.source,M.SOURCE);assert.equal(sale.out_items[0].net,10.5);assert.equal(sale.out_items[0].scale_session_id,'session-1')
  assert.equal(sale.out_items[0].scan_location.status,'failed');assert.equal(h.tables.crm_bottle_movements.length,1)
  const detail=await h.invoke('getV2',{_id:sale._id},'admin');assert.equal(detail.data.should_receive,52.5)
  assert.equal(h.tables.crm_vouchers.length,1)
  const before=h.writes.length,again=await h.invoke('createMobileV1',input)
  assert.equal(again.data.idempotent,true);assert.equal(again.data.sale_id,sale._id);assert.equal(h.writes.length,before)
})
test('signed and return-only weights match desktop accounting and retain same-operation idempotency',async()=>{
  for(const [outNet,net,expectedAmount] of [[10.5,0,52.5],[10.5,-0.5,55],[0,-0.5,2.5],[0,0,0],[0,0.5,-2.5]]) {
    const mobile=harness(),desktop=harness(),input=mobile.input()
    for(const h of [mobile,desktop]) h.tables.crm_bottles.push({_id:'bottle-2',bottle_no:'B2',tare_weight:2,is_active:true,status:'at_customer',current_customer_id:'customer-1'})
    if(!outNet) { input.payload.outRows=[];input.payload.depositRows=[] }
    input.payload.backRows=[{...payload().outRows[0],bottle_no:'B2',bottle_id:'bottle-2',gross:2+net,tare:2,net}]
    if(!outNet) {
      const warning=await mobile.invoke('createMobileV1',input),ordinaryWarning=await desktop.invoke('createV2',clone(input.payload),'admin')
      assert.equal(warning.code,409);assert.equal(warning.data.confirmable,true);assert.equal(warning.data.source_saved,false)
      assert.equal(ordinaryWarning.code,409);assert.deepEqual(clone(warning.data.warning_items),clone(ordinaryWarning.data.warning_items))
      assert.equal(mobile.writes.length,0);assert.equal(desktop.writes.length,0)
    }
    input.payload.ignore_bottle_flow_warning=true
    const created=await mobile.invoke('createMobileV1',input)
    assert.equal(created.data.processing_state,'completed',JSON.stringify(created))
    const ordinary=await desktop.invoke('createV2',clone(input.payload),'admin')
    assert.equal(ordinary.code,0,JSON.stringify(ordinary))
    const sale=mobile.tables.crm_sale_records[0],desktopSale=desktop.tables.crm_sale_records[0]
    assert.equal(sale.back_items[0].net,net)
    assert.equal(sale.out_items.length,outNet?1:0)
    assert.equal(sale.payment_status,'unpaid');assert.equal(sale.payment_method,'on_account');assert.equal(sale.amount_received,0)
    assert.equal(mobile.tables.crm_bottle_movements.length,outNet?2:1)
    assert.equal(mobile.tables.crm_bottle_movements.filter(row=>row.type==='back').length,1)
    assert.equal(mobile.tables.crm_bottle_movements.find(row=>row.type==='back').net_weight,net)
    const detail=(await mobile.invoke('getV2',{_id:sale._id},'admin')).data
    const desktopDetail=(await desktop.invoke('getV2',{_id:desktopSale._id},'admin')).data
    for(const key of ['out_net_total','back_net_total','total_net_weight','out_amount','back_amount','should_receive','effective_should_receive']) assert.equal(detail[key],desktopDetail[key],key)
    assert.equal(detail.back_net_total,net);assert.equal(detail.back_amount,net*5);assert.equal(detail.should_receive,expectedAmount)
    const writes=mobile.writes.length,calls=mobile.calls.length
    const retry=await mobile.invoke('createMobileV1',input)
    assert.equal(retry.data.idempotent,true);assert.equal(retry.data.sale_id,sale._id)
    assert.equal(mobile.writes.length,writes);assert.equal(mobile.calls.length,calls)
    assert.equal(mobile.tables.crm_sale_records.length,1);assert.equal(mobile.tables[M.OPERATIONS].length,1)
  }
})
test('signed return net still requires registered bottle, finite tenths and consistent physical weights',async()=>{
  for(const patch of [{net:null},{net:NaN},{net:-Infinity},{net:-0.51},{net:-0.6},
    {gross:0,tare:0.5},{gross:1,tare:-0.5,net:1.5},{bottle_id:'missing'},{bottle_no:'wrong'}]) {
    const h=harness(),input=h.input()
    input.payload.backRows=[{...payload().outRows[0],bottle_no:'B1',bottle_id:'bottle-1',gross:1.5,tare:2,net:-0.5,...patch}]
    const result=await h.invoke('createMobileV1',input)
    assert.equal(result.code,400,JSON.stringify(result));assert.equal(result.data.source_saved,false)
    assert.equal(h.writes.length,0);assert.equal(h.calls.length,0)
  }
})
test('same operation and altered payload is conflict; existing result precedes mutable master validation',async()=>{
  const h=harness(),input=h.input();await h.invoke('createMobileV1',input)
  h.tables.crm_bottles=[];h.tables.crm_customers=[]
  const original=await h.invoke('createMobileV1',input);assert.equal(original.data.source_saved,true)
  input.payload.base.remark='different'
  const conflict=await h.invoke('createMobileV1',input)
  assert.equal(conflict.code,409);assert.equal(conflict.error_code,'MOBILE_SALE_OPERATION_CONFLICT');assert.notEqual(conflict.data.source_saved,false)
  input.payload.outRows[0].gross=-1
  const invalid=await h.invoke('createMobileV1',input);assert.equal(invalid.error_code,'MOBILE_SALE_OPERATION_CONFLICT')
})
test('strict mobile payload rejects invalid weight, duplicates, unsupported mode and unbound bottle before all writes',async()=>{
  for(const mutate of [p=>p.outRows[0].net=10.4,p=>p.outRows[0].gross=NaN,p=>p.outRows[0].tare=2.01,
    p=>p.outRows=[],
    p=>Object.assign(p.outRows[0],{gross:2,tare:2,net:0}),p=>Object.assign(p.outRows[0],{gross:1.5,tare:2,net:-0.5}),
    p=>p.outRows.push(clone(p.outRows[0])),p=>p.base.priceUnit='m3',p=>p.base.amountReceived=10,
    p=>p.outRows[0].bottle_id='missing',p=>p.outRows[0].bottle_no='wrong',p=>p.outRows[0].bottle_id='',p=>p.depositRows=[{bottle_no:'missing'}]]) {
    const h=harness(),input=h.input();mutate(input.payload)
    const res=await h.invoke('createMobileV1',input);assert.equal(res.code,400,JSON.stringify(res));assert.equal(res.data.source_saved,false)
    assert.equal(h.writes.length,0);assert.equal(h.tables.crm_bottles.length,1)
  }
})
test('flow warning stays confirmable and definitely unsaved; explicit confirmation can freeze a new payload',async()=>{
  const h=harness(),input=h.input()
  h.tables.crm_bottle_movements=[{_id:'old',bottle_no:'B1',type:'out',date:'2026-10-14',event_day:'2026-10-14',event_at:1791900000000,created_at:1791900000000,customer_id:'elsewhere'}]
  const res=await h.invoke('createMobileV1',input)
  assert.equal(res.code,409,JSON.stringify(res));assert.equal(res.data.confirmable,true);assert.equal(res.data.source_saved,false);assert.equal(h.writes.length,0)
  input.payload.ignore_bottle_flow_warning=true
  assert.equal((await h.invoke('createMobileV1',input)).data.source_saved,true)
})
test('transaction failure after receipt insert rolls back both objects; same id can retry',async()=>{
  let fail=true;const h=harness({txWrite:async name=>{if(fail&&name==='crm_sale_records')throw Error('injected source insert failure')}}),input=h.input()
  const result=await h.invoke('createMobileV1',input);assert.equal(result.data.source_saved,null);assert.equal(result.error_code,'MOBILE_SALE_RESULT_UNKNOWN')
  assert.equal(h.tables.crm_sale_records.length,0);assert.equal(h.tables[M.OPERATIONS].length,0);assert.equal(h.calls.length,0)
  fail=false;assert.equal((await h.invoke('createMobileV1',input)).data.processing_state,'completed')
})
test('concurrent same id has one transaction winner and one execution of side effects',async()=>{
  const gate=deferred();let enters=0
  const h=harness({beforeCommit:async journal=>{if(journal.some(c=>c.kind==='add'&&c.name===M.OPERATIONS)){if(++enters===2)gate.resolve();await gate.promise}}}),input=h.input()
  const responses=await Promise.all([h.invoke('createMobileV1',input),h.invoke('createMobileV1',input)])
  assert.equal(responses.every(r=>r.code===0),true,JSON.stringify(responses));assert.equal(h.tables.crm_sale_records.length,1)
  assert.equal(h.tables[M.OPERATIONS].length,1);assert.equal(h.tables.crm_bottle_movements.length,1);assert.equal(h.tables.crm_vouchers.length,1)
  assert.equal(h.calls.filter(c=>c.name==='crm-bottle-anomaly').length,1)
})
test('post-save failure retains source and receipt, marks pending, never retries side effects',async()=>{
  const h=harness({write:async name=>{if(name==='crm_bottle_movements')throw Error('injected movement failure')}}),input=h.input()
  const result=await h.invoke('createMobileV1',input)
  assert.equal(result.code,0);assert.equal(result.data.source_saved,true);assert.equal(result.data.processing_state,'pending_review')
  assert.match(result.data.warnings.join(' '),/movement failure/)
  const before=h.writes.length,again=await h.invoke('createMobileV1',input)
  assert.equal(again.data.processing_state,'pending_review');assert.equal(h.writes.length,before)
})
test('side warning text becomes durable warnings and does not look completed',async()=>{
  const h=harness({cloud:async()=>({result:{code:503,msg:'外部关联暂不可用'}})}),res=await h.invoke('createMobileV1',h.input())
  assert.equal(res.data.source_saved,true);assert.equal(res.data.processing_state,'pending_review');assert.ok(res.data.warnings.length)
  const query=await h.invoke('getMobileCreateResultV1',{operation_id:'mobile-test-0001'});assert.equal(query.data.warnings.length,res.data.warnings.length)
})
test('lost transaction commit response returns saved processing without running side effects',async()=>{
  const h=harness({afterCommit:async(journal,count)=>{if(count===1)throw Error('commit response lost')}}),res=await h.invoke('createMobileV1',h.input())
  assert.equal(res.code,0);assert.equal(res.data.source_saved,true);assert.equal(res.data.processing_state,'processing')
  assert.equal(h.tables.crm_sale_records.length,1);assert.equal(h.tables.crm_bottle_movements,undefined);assert.equal(h.calls.length,0)
})
test('processing guard blocks ordinary edit, settlement, collection and delete while worker is active',async()=>{
  const entered=deferred(),resume=deferred();let once=false
  const h=harness({write:async name=>{if(name==='crm_bottle_movements'&&!once){once=true;entered.resolve();await resume.promise}}})
  const save=h.invoke('createMobileV1',h.input());await entered.promise
  const id=h.tables.crm_sale_records[0]._id
  for(const action of ['updateV2','updateSettlementV1','quickReceiveV1','removeV2']) {
    const blocked=await h.invoke(action,{recordId:id,payload:payload(),amountReceived:1},'admin')
    assert.equal(blocked.error_code,'MOBILE_SALE_PROCESSING',JSON.stringify(blocked))
  }
  resume.resolve();assert.equal((await save).data.processing_state,'completed')
})
test('receipt survives real removeV2, so delayed create does not resurrect a deleted sale',async()=>{
  const h=harness(),input=h.input(),created=await h.invoke('createMobileV1',input)
  assert.equal(h.tables.crm_bottles[0].current_customer_id,'customer-1')
  const removed=await h.invoke('removeV2',{recordId:created.data.sale_id},'admin');assert.equal(removed.code,0,JSON.stringify(removed))
  assert.equal(h.tables.crm_bottles[0].current_customer_id,null)
  assert.equal(h.tables.crm_bottles[0].current_customer_name,'')
  assert.equal(h.tables.crm_sale_records.length,0);assert.equal(h.tables[M.OPERATIONS].length,1)
  const before=h.writes.length,replayed=await h.invoke('createMobileV1',input)
  assert.equal(replayed.data.source_saved,true);assert.equal(replayed.data.source_exists,false);assert.equal(replayed.data.processing_state,'pending_review');assert.equal(h.writes.length,before)
})
test('removing a sale keeps a bottle held by an earlier remaining sale',async()=>{
  const h=harness()
  h.tables.crm_sale_records.push({_id:'earlier',customer_id:'customer-1',delivery_customer_id:'customer-1',date:'2026-10-01',created_at:1,biz_mode:'bottle',price_unit:'kg',settlement_mode:'sale',out_items:[{bottle_no:'B1'}],back_items:[]})
  const created=await h.invoke('createMobileV1',h.input())
  assert.equal(created.code,0,JSON.stringify(created))
  const removed=await h.invoke('removeV2',{recordId:created.data.sale_id},'admin')
  assert.equal(removed.code,0,JSON.stringify(removed))
  assert.equal(h.tables.crm_bottles[0].current_customer_id,'customer-1')
  assert.equal(h.tables.crm_bottles[0].status,'at_customer')
  assert.equal(h.tables.crm_sale_records.length,1)
})
test('creator query is isolated, read-only role cannot create, and a missing result never unlocks draft',async()=>{
  const h=harness();await h.invoke('createMobileV1',h.input())
  const other=await h.invoke('getMobileCreateResultV1',{operation_id:'mobile-test-0001'},'other')
  assert.equal(other.code,404);assert.equal(other.data.source_saved,null);assert.equal(other.data.sale_id,undefined)
  assert.equal((await h.invoke('createMobileV1',h.input('reader-test-0001'),'reader')).code,403)
  assert.equal((await h.invoke('getMobileCreateResultV1',{operation_id:'mobile-test-0001'})).data.source_saved,true)
})
test('existing desktop createV2 remains compatible and has no mobile receipt or strict mobile restrictions',async()=>{
  const h=harness(),p=payload();p.outRows=[{bottle_no:'new-desktop',gross:12,tare:2,net:10}];p.depositRows=[]
  const res=await h.invoke('createV2',p,'admin');assert.equal(res.code,0,JSON.stringify(res))
  assert.equal(h.tables.crm_sale_records[0].mobile_create_operation_key,undefined);assert.equal(h.tables[M.OPERATIONS].length,0)
  assert.equal(h.tables.crm_bottles.some(b=>b.bottle_no==='NEW-DESKTOP'),true)
  assert.equal(h.calls.some(call=>call.data.action==='repairOffsetCreditsV1'),false)
  assert.equal(h.calls.some(call=>call.data.action==='syncSaleOffsetCreditV1' && call.data.data.sale_id===h.tables.crm_sale_records[0]._id),true)
  assert.equal(h.calls.some(call=>call.data.mobile_sale_capability),false)
})
test('schema declares captured fields, both mirrored schemas match, operation index matches canonical schema',()=>{
  const dir=path.join(ROOT,'uniCloud-alipay/database')
  for(const name of ['crm_sale_records','crm_mobile_sale_operations']) {
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,name+'.schema.json'))),JSON.parse(fs.readFileSync(path.join(dir,'schema',name+'.schema.json'))))
  }
  const schema=JSON.parse(fs.readFileSync(path.join(dir,'crm_sale_records.schema.json')))
  for(const row of ['out_items','back_items']) for(const key of ['weight_source','weight_sampled_at','scale_session_id','scale_stable_seq','scan_location']) assert.ok(schema.properties[row].items.properties[key])
  const {buildIndexFile}=require(path.join(ROOT,'scripts/syncDomainContracts.cjs'))
  assert.deepEqual(buildIndexFile(JSON.parse(fs.readFileSync(path.join(dir,M.OPERATIONS+'.schema.json')))),JSON.parse(fs.readFileSync(path.join(dir,M.OPERATIONS+'.index.json'))))
})

test('same-key insert collision with winner not yet visible stays unknown and never releases frozen content',async()=>{
  const h=harness({txWrite:async name=>{if(name===M.OPERATIONS)throw Error('duplicate key E11000: concurrent winner not visible')}})
  const result=await h.invoke('createMobileV1',h.input())
  assert.equal(result.code,503);assert.equal(result.error_code,'MOBILE_SALE_RESULT_UNKNOWN');assert.equal(result.data.source_saved,null)
  assert.equal(h.tables.crm_sale_records.length,0);assert.equal(h.calls.length,0)
  const queried=await h.invoke('getMobileCreateResultV1',{operation_id:'mobile-test-0001'})
  assert.equal(queried.code,404);assert.equal(queried.data.source_saved,null)
})
test('pending-review sale allows authorized ordinary mutation and preserves original receipt on retry',async()=>{
  for(const action of ['updateV2','updateSettlementV1','quickReceiveV1','removeV2']) {
    let failOnce=true
    const h=harness({write:async name=>{if(name==='crm_bottle_movements'&&failOnce){failOnce=false;throw Error('failed movement')}}})
    const input=h.input(), result=await h.invoke('createMobileV1',input)
    assert.equal(result.data.processing_state,'pending_review')
    const detail=await h.invoke('getV2',{_id:result.data.sale_id},'admin')
    assert.equal(detail.data.mobile_create_review.mutation_blocked,false)
    assert.match(detail.data.mobile_create_review.warnings.join(' '),/failed movement/)
    assert.equal(JSON.stringify(detail).includes('side_effect_token_hash'),false)
    const mutation=await h.invoke(action,{recordId:result.data.sale_id,payload:payload(),amountReceived:1},'admin')
    assert.notEqual(mutation.error_code,'MOBILE_SALE_PROCESSING',JSON.stringify(mutation))
    if(['updateV2','removeV2'].includes(action)) assert.equal(mutation.code,0,JSON.stringify(mutation))
    const before=h.writes.length, replay=await h.invoke('createMobileV1',input)
    assert.equal(replay.data.processing_state,'pending_review');assert.equal(h.writes.length,before)
    assert.equal(h.tables[M.OPERATIONS].length,1)
  }
})
test('first edit of an expired interrupted create accepts own receipt closure but rejects concurrent business changes',async()=>{
  for(const concurrent of [false,true]) {
    let armed=false,changed=false
    const h=harness({afterCommit:async(journal,count)=>{if(count===1)throw Error('commit response lost')},
      read:async name=>{
        if(armed&&concurrent&&!changed&&name==='crm_customers'&&h.tables.crm_sale_records[0]?.mobile_create_state==='pending_review') {
          changed=true;h.tables.crm_sale_records[0].remark='concurrent business change'
        }
      }})
    await h.invoke('createMobileV1',h.input())
    const source=h.tables.crm_sale_records[0]
    source.created_at=Date.now()-8*60*1000
    h.tables[M.OPERATIONS][0].created_at=source.created_at
    const p=payload();p.base.remark='first edit';armed=true
    const edit=h.invoke('updateV2',{recordId:source._id,payload:p},'admin')
    let result
    if(concurrent) await assert.rejects(edit,/销售单已变化/)
    else result=await edit
    assert.equal(h.tables.crm_sale_records[0].mobile_create_state,'pending_review')
    if(concurrent) {
      assert.equal(changed,true)
      assert.equal(h.tables.crm_sale_records[0].remark,'concurrent business change')
    } else {
      assert.equal(result.code,0,JSON.stringify(result))
      assert.equal(h.tables.crm_sale_records[0].remark,'first edit')
    }
  }
})
test('expired interrupted create unlocks, closes old capability, and never recreates after deletion',async()=>{
  const h=harness({afterCommit:async(journal,count)=>{if(count===1)throw Error('commit response lost')}}),input=h.input()
  const result=await h.invoke('createMobileV1',input),source=h.tables.crm_sale_records[0]
  source.created_at=Date.now()-8*60*1000
  h.tables[M.OPERATIONS][0].created_at=source.created_at
  const detail=await h.invoke('getV2',{_id:source._id},'admin')
  assert.equal(detail.data.mobile_create_review.processing_state,'pending_review')
  assert.match(detail.data.mobile_create_review.warnings.join(' '),/执行时限/)
  const removed=await h.invoke('removeV2',{recordId:result.data.sale_id},'admin')
  assert.equal(removed.code,0,JSON.stringify(removed))
  assert.equal(h.tables[M.OPERATIONS][0].processing_state,'pending_review')
  const before=h.writes.length,replay=await h.invoke('createMobileV1',input)
  assert.equal(replay.data.source_exists,false);assert.equal(h.writes.length,before)
})
test('ordinary sale permissions remain required to review or modify a mobile sale',async()=>{
  const h=harness(),result=await h.invoke('createMobileV1',h.input())
  for(const action of ['getV2','updateV2','removeV2']) {
    const response=await h.invoke(action,{_id:result.data.sale_id,recordId:result.data.sale_id,payload:payload()})
    assert.equal(response.code,403,JSON.stringify(response))
  }
})
test('receipt lookup outage before processing preserves unknown; no frozen request can be replaced',async()=>{
  const h=harness({read:async name=>{if(name===M.OPERATIONS)throw Error('lookup unavailable')}})
  const result=await h.invoke('createMobileV1',h.input())
  assert.equal(result.error_code,'MOBILE_SALE_RESULT_UNKNOWN');assert.equal(result.data.source_saved,null);assert.equal(h.writes.length,0)
})

test('filling label source is verified again at submit; correction or newer-filling race rolls back source',async()=>{
 for (const race of [false,'correct','newer']) {
  let h
  const proof={ filling_id:'fill-1',operation_id:'fill-op-1',source_version:1,label_token:'a'.repeat(48),bottle_no:'B1',tare_weight:2,gross_weight:12.5,net_weight:10.5 }
  h=harness({cloud:async request=>{
   if(request.data.action==='resolveFillingLabelV1') {
    assert.equal(request.data.data.token,proof.label_token)
    if(race === 'correct') h.tables.crm_fillings[0].source_version=2
    if(race === 'newer') h.tables.crm_fillings.push({_id:'fill-2',operation_id:'fill-op-2',source_version:1,bottle_no:'B1',created_at:101})
    return {result:{code:0,data:proof}}
   }
   return {result:{code:0,data:{job_id:'test-job',done:true,status:'completed',applied_amount:0,unresolved_count:0}}}
  }})
  h.tables.crm_fillings=[{_id:'fill-1',operation_id:'fill-op-1',source_version:1,bottle_no:'B1',created_at:100,filling_time:'2026-10-29-09'}]
  const input=h.input();Object.assign(input.payload.outRows[0],{weight_source:'filling_reweigh',filling_label_token:proof.label_token})
  const response=await h.invoke('createMobileV1',input)
  if(race) {assert.notEqual(response.code,0);assert.equal(h.tables.crm_sale_records.length,0);assert.equal(h.tables[M.OPERATIONS].length,0)}
  else {assert.equal(response.code,0);assert.equal(h.tables.crm_sale_records[0].mobile_filling_label_sources[0].label_token,proof.label_token);assert.equal(h.tables.crm_sale_records[0].mobile_filling_label_sources[0].filling_time,'2026-10-29-09')}
 }
 const h=harness({cloud:async()=>({result:{code:409,msg:'已更正'}})})
 const input=h.input();Object.assign(input.payload.outRows[0],{weight_source:'filling_reweigh',filling_label_token:'a'.repeat(48)})
 assert.equal((await h.invoke('createMobileV1',input)).code,409);assert.equal(h.tables.crm_sale_records.length,0)
})

test('camelCase filling source cannot bypass return direction or missing token validation', async()=>{
 for(const direction of ['outRows','backRows']) for(const hasToken of [false,true]) {
  if(direction==='outRows'&&hasToken)continue
  const h=harness(),input=h.input(),row={...input.payload.outRows[0],weightSource:'filling_reweigh'}
  delete row.weight_source
  if(hasToken)row.filling_label_token='a'.repeat(48)
  input.payload.outRows=direction==='outRows'?[row]:[];input.payload.backRows=direction==='backRows'?[row]:[]
  const response=await h.invoke('createMobileV1',input)
  assert.notEqual(response.code,0);assert.equal(h.tables.crm_sale_records.length,0);assert.equal(h.tables[M.OPERATIONS].length,0)
 }
})

test('unchanged PDA context returns after one snapshot, with immediate current data after a price update',async()=>{
 let reads=0
 const h=harness({read:async name=>{if(name==='crm_customers') reads++}})
 const initial=await h.invoke('watchMobileSaleContextV1',{customerId:'customer-1'})
 assert.equal(initial.code,0)
 const once=reads; reads=0
 const unchanged=await h.invoke('watchMobileSaleContextV1',{customerId:'customer-1',version:initial.data.version})
 assert.equal(unchanged.code,304); assert.equal(reads,once)
 h.tables.crm_customers[0].default_unit_price=9
 const updated=await h.invoke('watchMobileSaleContextV1',{customerId:'customer-1',version:initial.data.version})
 assert.equal(updated.code,0);assert.equal(updated.data.customer.default_unit_price,9)
})

test('only a superadmin can advance or reverify bottle sale history coverage', async () => {
  const h = harness(), action = 'advanceSaleBottleIndexV1'
  for (const token of ['reader', 'operator']) {
    assert.equal((await h.invoke(action, { reverify:true }, token)).code, 403)
  }
  assert.equal(h.tables.crm_sale_bottle_refs?.length || 0, 0)
  assert.equal((await h.invoke(action, {}, 'admin')).data.phase, 'verify')
  assert.equal((await h.invoke(action, {}, 'admin')).data.phase, 'ready')
})

test('null vehicle reservation after the preceding print can be claimed by the next draft', async () => {
  const h = harness(), owner = h.tables.crm_users[0]
  owner.mobile_sale_vehicle_ticket = null
  const claim = { mode:'claim', ticket:'new-draft-ticket', vehicleId:'vehicle-test', vehicleNo:'TEST' }
  assert.equal((await h.invoke('setMobileSaleVehicleTicketV1', claim)).code, 0)
  assert.equal(h.tables.crm_users[0].mobile_sale_vehicle_ticket.id, claim.ticket)
})

test('original weighed draft can recover a lost reservation and retries save only once', async () => {
  const h = harness(), input = h.input('retry-after-vehicle-rejection')
  h.tables.crm_users[0].mobile_sale_vehicle_ticket = null
  Object.assign(input.payload.base, { vehicleId:'vehicle-test', vehicleTicket:'original-weighing-ticket' })
  const first = await h.invoke('createMobileV1', input)
  assert.equal(first.data.source_saved, true, first.msg)
  assert.equal(h.tables.crm_users[0].mobile_sale_vehicle_ticket.saved, true)
  assert.equal((await h.invoke('createMobileV1', input)).data.sale_id, first.data.sale_id)
  await h.invoke('setMobileSaleVehicleTicketV1', { mode:'release', ticket:input.payload.base.vehicleTicket })
  const replay = await h.invoke('createMobileV1', { ...input, operation_id:'different-operation-after-print' })
  assert.equal(replay.data.sale_id, first.data.sale_id)
  assert.equal(h.tables.crm_sale_records.length, 1)
})

test('lost reservation recovery rejects a wrong car, missing vehicle ID, scheduled move and a competing draft', async () => {
  for (const scenario of ['car','id','missing-id','pending','occupied']) {
    const h = harness(), input = h.input()
    Object.assign(input.payload.base, {vehicleId:'vehicle-test',vehicleTicket:'original-weighing-ticket'})
    const user = h.tables.crm_users[0]
    user.mobile_sale_vehicle_ticket = null
    if (scenario === 'car') input.payload.base.carNo = 'OTHER'
    if (scenario === 'id') input.payload.base.vehicleId = 'other'
    if (scenario === 'missing-id') delete input.payload.base.vehicleId
    if (scenario === 'pending') user.mobile_sale_pending_vehicle = {vehicle_no:'NEXT',vehicle_id:'next',apply_by:Date.now()+60000}
    if (scenario === 'occupied') user.mobile_sale_vehicle_ticket = { id:'competing-ticket', vehicle_id:'vehicle-test', saved:false }
    assert.equal((await h.invoke('createMobileV1',input)).data.source_saved,false,scenario)
    assert.equal(h.tables.crm_sale_records.length,0)
  }
})

test('original mixed delivery after another sale survives a rotated operation and keeps both measured rows', async () => {
  const h = harness()
  h.tables.crm_bottles.push({_id:'bottle-2',bottle_no:'B2',tare_weight:2,is_active:true,status:'in_station'})
  const preceding = h.input('preceding-customer-sale')
  Object.assign(preceding.payload.outRows[0], {bottle_no:'B2',bottle_id:'bottle-2'})
  preceding.payload.depositRows = []
  assert.equal((await h.invoke('createMobileV1',preceding)).data.source_saved, true)
  h.tables.crm_customers[0].default_unit_price = 8.5
  const input = h.input('second-operation-after-rejection'), body = input.payload
  Object.assign(body.base, {vehicleId:'vehicle-test',vehicleTicket:'original-mixed-ticket',unitPrice:8.5})
  Object.assign(body.outRows[0], {gross:64,net:62})
  body.backRows = [{...body.outRows[0],bottle_id:'bottle-2',bottle_no:'B2',gross:2.5,net:0.5}]
  h.tables.crm_users[0].mobile_sale_vehicle_ticket = null
  const res = await h.invoke('createMobileV1', input)
  assert.equal(res.data.source_saved, true, res.msg)
  const sale = h.tables.crm_sale_records.find(row => row._id === res.data.sale_id)
  assert.equal(sale.out_items.length,1)
  assert.equal(sale.back_items.length,1)
  assert.equal((sale.out_items[0].net - sale.back_items[0].net) * sale.unit_price,522.75)
  await h.invoke('setMobileSaleVehicleTicketV1', {mode:'release',ticket:body.base.vehicleTicket})
  const retry = await h.invoke('createMobileV1',{...input,operation_id:'third-operation-after-print'})
  assert.equal(retry.data.sale_id, res.data.sale_id)
  assert.equal(h.tables.crm_sale_records.length,2)
})

test('reclaiming a printed draft cannot recreate a deleted sale under a fresh operation ID', async () => {
  const h = harness(), input = h.input('rotated-operation-on-first-save')
  const ticket = 'stable-ticket-before-rejection'
  const claim = {mode:'claim',ticket,vehicleId:'vehicle-test',vehicleNo:'TEST'}
  Object.assign(input.payload.base, {vehicleId:'vehicle-test',vehicleTicket:ticket})
  const first = await h.invoke('createMobileV1',input)
  assert.equal(first.data.source_saved, true)
  await h.invoke('setMobileSaleVehicleTicketV1',{mode:'release',ticket})
  h.tables.crm_sale_records.length = 0
  assert.equal((await h.invoke('setMobileSaleVehicleTicketV1',claim)).code,0)
  const restored = await h.invoke('createMobileV1',{...input,operation_id:'new-operation-on-restored-draft'})
  assert.equal(restored.data.sale_id,first.data.sale_id)
  assert.equal(restored.data.source_exists,false)
  assert.equal(h.tables.crm_sale_records.length,0)
})

test('rotating pilot records a real PDA sale and historical customer return atomically, and leaves other vehicles outside the trial', async () => {
  const h = harness()
  const truck = 'vehicle-test', plate = 'TEST'
  h.tables.crm_vehicles = [{ _id: truck, plate_no: plate }, { _id: 'second', plate_no: 'OTHER' }]
  h.tables.crm_bottles.push({ _id:'legacy', bottle_no:'EX3', tare_weight:2, is_active:true, status:'at_customer', current_customer_id:'customer-1' })
  const time = Date.now() - 3600000
  h.tables.crm_fillings = [{ _id:'fill-1', bottle_no:'B1', fill_weight:10, status:'completed', created_at:time }]
  h.tables.crm_bottle_movements = [{ _id:'move-1', type:'fill', bottle_no:'B1', source_type:'filling', source_id:'fill-1',
    date:'2026-10-14', event_day:'2026-10-14', event_at:time, created_at:time, type_order:20 }]
  const vehicle = loadDownstream('crm-vehicle', h.db)
  const run = (action,data,token='operator') => vehicle({action,data,token})
  const select = (vehicleId, revision, token='admin') => run('cargoPilotSelect',{vehicleId,revision},token)
  const board = async () => (await run('cargoBoard',{vehicleId:truck,cargoProtocol:2})).data
  const station = (direction, revision, id, no, op) => run('cargoSubmit', {vehicleId:truck,direction,revision,pilotRevision:1,bottles:[{id,no}],operationId:'station-pilot-'+op})
  assert.equal((await select(truck,0,'operator')).code,403)
  assert.equal((await select(truck,0)).data.revision,1)
  assert.equal((await station('load',0,'legacy','EX3','customer')).code,422)
  assert.equal((await station('load',0,'bottle-1','B1','load')).code,0)
  assert.equal((await select('second',1)).code,422)
  // Unsold full bottle can unload back to station, release the fill lock, and reload cleanly.
  assert.equal((await station('unload',1,'bottle-1','B1','full')).code,0)
  assert.equal((await board()).bottles.length,0)
  assert.equal((await station('load',2,'bottle-1','B1','reload')).code,0)
  const input = h.input('pilot-save-00001')
  input.payload.base.date = new Date(Date.now()+8*3600000).toISOString().slice(0,10)
  input.payload.ignore_bottle_flow_warning = true
  input.payload.backRows = [{...input.payload.outRows[0], bottle_no:'EX3', bottle_id:'legacy',gross:2,tare:2,net:0}]
  const invalid = structuredClone(input)
  invalid.operation_id = 'pilot-invalid-0001'
  h.tables.crm_bottles.find(b => b._id === 'legacy').current_customer_id='another-customer'
  const failed = await h.invoke('createMobileV1',invalid)
  assert.notEqual(failed.code,0)
  assert.equal(h.tables.crm_sale_records.length,0)
  assert.deepEqual(Array.from((await board()).bottles,r=>r.no),['B1'])
  assert.equal((await board()).revision,3)
  h.tables.crm_bottles.find(b => b._id === 'legacy').current_customer_id='customer-1'
  const saved = await h.invoke('createMobileV1',input)
  assert.equal(saved.code,0,JSON.stringify(saved))
  const again = await h.invoke('createMobileV1',input)
  assert.equal(again.data.sale_id,saved.data.sale_id)
  const snapshot = await board()
  assert.deepEqual(Array.from(snapshot.history, r => r.direction),['sale_back','sale_out','load','unload','load'])
  assert.deepEqual(Array.from(snapshot.bottles, r => [r.no,r.kind]),[['EX3','empty']])
  const beforeRemove = h.writes.length
  const removal = await h.invoke('removeV2',{_id:saved.data.sale_id},'admin')
  assert.equal(removal.code,422,JSON.stringify(removal))
  assert.equal(h.writes.length,beforeRemove)
  assert.equal((await station('unload',5,'legacy','EX3','empty')).code,0)
  assert.equal((await board()).bottles.length,0)
  assert.equal((await select('second',1)).data.revision,2)
  assert.equal((await select(truck,1)).code,422)
  assert.equal((await board()).pilotRevision,0)
  assert.equal((await station('load',6,'bottle-1','B1','stale')).code,422)
  const legacy = await run('cargoBoard',{vehicleId:truck})
  assert.deepEqual(Array.from(legacy.data.history, r => r.direction),['unload','load','unload','load'])
  h.tables.crm_bottles.push({_id:'bottle-ordinary',bottle_no:'B9',tare_weight:2,is_active:true,status:'in_station'})
  const ordinary=h.input('ordinary-sale-0002')
  ordinary.payload.outRows[0]={...ordinary.payload.outRows[0],bottle_id:'bottle-ordinary',bottle_no:'B9'}
  ordinary.payload.depositRows=[{bottle_no:'B9'}]
  ordinary.payload.ignore_bottle_flow_warning=true
  const unaffected=await h.invoke('createMobileV1',ordinary)
  assert.equal(unaffected.code,0,JSON.stringify(unaffected))
  assert.equal((await board()).revision,6)
  assert.equal((await select('',2)).data.vehicleId,'')
})

function billingPickupFixture(hooks) {
  const h = harness(hooks)
  const date = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
  const period = date.slice(0, 7)
  if (!h.tables.crm_periods.some(row => row.period === period)) {
    h.tables.crm_periods.push({ _id:'period-' + period, period, status:'open', version:1, revision:1 })
  }
  for (const [id, parent] of [['A','B'], ['B',''], ['C','B'], ['X','']]) {
    h.tables.crm_customers.push({ ...h.tables.crm_customers[0], _id:id, name:'Test ' + id, settlement_customer_id:parent })
  }
  h.tables.crm_vehicles = [{ _id:'vehicle-test', plate_no:'TEST', is_active:true }]
  h.tables.crm_vehicle_cargo_pilot = [{ _id:'active', revision:1, vehicleId:'vehicle-test', plate:'TEST', changedAt:Date.now()-30000 }]
  const weighed = no => ({ bottle_no:no, bottle_id:'test-'+no, gross:2, tare:2, net:0, weight_source:'ble_scale',
    scale_session_id:'scale-'+no, scale_stable_seq:1, weight_sampled_at:Date.now() })
  for (const [owner, numbers] of [['A',['A1','A2']], ['B',['B9']], ['C',['C1']], ['X',['X1']]]) {
    h.tables.crm_sale_records.push({ _id:'prior-'+owner, customer_id:owner==='X'?'X':'B', delivery_customer_id:owner,
      date:'2026-09-20', created_at:1, biz_mode:'bottle', out_items:numbers.map(weighed), back_items:[] })
    h.tables.crm_bottles.push(...numbers.map(no => ({_id:'test-'+no,bottle_no:no,tare_weight:2,is_active:true,status:'at_customer',current_customer_id:owner})))
  }
  function input(id, numbers, customer='B') {
    const request=h.input(id)
    Object.assign(request.payload.base,{ date, customerId:customer, customerName:'Test '+customer, settlementCustomerId:customer==='C'?'B':customer, vehicleId:'vehicle-test' })
    Object.assign(request.payload,{outRows:[], backRows:numbers.map(weighed), depositRows:[]})
    return request
  }
  const stock = async (owner, until=date) => {
    const res=await h.invoke('getCustomerDepositV1',{customerId:owner,date:until})
    assert.equal(res.code,0,JSON.stringify(res))
    return Array.from(res.data.bottles)
  }
  return { ...h, input, stock, weighed }
}

test('pilot PDA collects A and C bottles at billing customer B on one formal sale and preserves site stocks on replay and after pilot ends', async () => {
  const h=billingPickupFixture(), request=h.input('billing-return-0001',['A1','C1'])
  const result=await h.invoke('createMobileV1',request)
  assert.equal(result.code,0,JSON.stringify(result))
  assert.equal(result.data.processing_state,'completed',JSON.stringify(result))
  const id=result.data.sale_id, sale=h.tables.crm_sale_records.find(row=>row._id===id)
  assert.equal(sale.customer_id,'B')
  assert.equal(sale.delivery_customer_id,'B')
  assert.deepEqual(sale.pilot_return_origins.map(row=>[row.bottle_no,row.customer_id]),[['A1','A'],['C1','C']])
  assert.equal((await h.invoke('createMobileV1',request)).data.sale_id,id)
  assert.equal(h.tables.crm_vehicle_cargo_batches.filter(row=>row.saleId===id).length,1)
  assert.deepEqual(h.tables.crm_vehicle_cargo_bottles.map(row=>row.no).sort(),['A1','C1'])
  assert.deepEqual(h.tables.crm_bottle_movements.filter(row=>row.source_id===id).map(row=>[row.bottle_no,row.customer_id]),[['A1','A'],['C1','C']])
  assert.equal(h.tables.crm_bottles.find(row=>row.bottle_no==='A1').current_customer_id,null)
  assert.deepEqual(await h.stock('A','2026-09-20'),['A1','A2'])
  Object.assign(h.tables.crm_vehicle_cargo_pilot.find(row=>row._id==='active'),{vehicleId:'',revision:2})
  assert.deepEqual(await h.stock('A'),['A2'])
  assert.deepEqual(await h.stock('C'),[])
  assert.deepEqual(await h.stock('B'),['B9'])
  assert.deepEqual(await h.stock('X'),['X1'])
})

test('pilot billing pickup rejects unrelated, sibling, disabled customer, foreign web rows and partially eligible batches atomically',async()=>{
  for (const [customer,numbers,mode] of [['B',['A1','X1'],'mixed'],['C',['A1'],'sibling'],['B',['A1'],'web'],['B',['A1'],'inactive'],['B',['A1'],'off']]) {
    const h=billingPickupFixture(), request=h.input('billing-reject-0001',numbers,customer)
    request.payload.ignore_bottle_flow_warning=true
    if(mode==='web') request.payload.backRows[0].weight_source='web_ble'
    if(mode==='inactive') h.tables.crm_customers.find(row=>row._id==='A').is_active=false
    const original=process.env.CRM_PILOT_BILLING_RETURNS
    try {
      if(mode==='off') process.env.CRM_PILOT_BILLING_RETURNS='off'
      const result=await h.invoke('createMobileV1',request)
      assert.notEqual(result.code,0,mode + JSON.stringify(result))
    } finally {
      if(original===undefined) delete process.env.CRM_PILOT_BILLING_RETURNS
      else process.env.CRM_PILOT_BILLING_RETURNS=original
    }
    assert.equal(h.tables.crm_sale_records.length,4,mode)
    assert.equal(h.tables.crm_vehicle_cargo_batches?.length||0,0)
    assert.equal(h.tables.crm_vehicle_cargo_pilot.length,1)
    assert.deepEqual(await h.stock('A'),['A1','A2'])
  }
})

test('two PDA sales collecting the same child bottle on its billing account commit one claim and one original return',async()=>{
  const h=billingPickupFixture()
  const requests=['billing-compete-001','billing-compete-002'].map(id=>h.invoke('createMobileV1',h.input(id,['A1'])))
  const results=await Promise.all(requests)
  assert.equal(results.filter(r=>r.code===0).length,1,JSON.stringify(results))
  assert.equal(h.tables.crm_sale_records.length,5)
  assert.equal(h.tables.crm_vehicle_cargo_bottles.length,1)
  assert.equal(h.tables.crm_vehicle_cargo_pilot.filter(r=>r._id.startsWith('pickup-')).length,1)
  assert.deepEqual(await h.stock('A'),['A2'])
})

test('billing statement has one formal collection at B and the next A delivery starts from its reduced deposit balance', async()=>{
  const h=billingPickupFixture()
  const saved=await h.invoke('createMobileV1',h.input('statement-billing-0001',['A1']))
  assert.equal(saved.code,0,JSON.stringify(saved))
  const sale=h.tables.crm_sale_records.find(row=>row._id===saved.data.sale_id)
  h.tables.crm_sale_records.push({...h.tables.crm_sale_records.find(row=>row._id==='prior-A'),_id:'next-A',
    date:sale.date,created_at:sale.created_at+1,out_items:[{...h.weighed('A3'),net:1,gross:3}]})
  for(const row of h.tables.crm_sale_records){
    Object.assign(row,{price_unit:'kg',unit_price:5,settlement_mode:'sale',amount_received:0,payment_status:'unpaid',payment_method:'on_account'})
  }
  const result=await loadDownstream('crm-customer-settlement',h.db)({action:'getCustomerStatementV1',token:'admin',data:{customer_id:'B'}})
  assert.equal(result.code,0,JSON.stringify(result))
  const rows=result.data.recent_sales
  assert.deepEqual(Array.from(rows.find(row=>row._id==='next-A').deposit_balance_bottles_preview),['A2','A3'])
  assert.deepEqual(Array.from(rows.find(row=>row._id===sale._id).deposit_balance_bottles_preview),['B9'])
  assert.equal(rows.filter(row=>row._id===sale._id).length,1)
  assert.equal(rows.length,5)
})

test('reassigning A to another billing customer during submission prevents a stale cross-return from committing',async()=>{
  let h, changed=false
  h=billingPickupFixture({beforeCommit:async writes=>{
    if(!changed && writes.some(w=>w.kind==='add' && w.name==='crm_sale_records')){
      changed=true
      h.tables.crm_customers.find(row=>row._id==='A').settlement_customer_id='X'
    }
  }})
  const req=h.input('billing-reparent-001',['A1'])
  assert.notEqual((await h.invoke('createMobileV1',req)).code,0)
  assert.equal(changed,true)
  assert.equal(h.tables.crm_sale_records.length,4)
  assert.equal(h.tables.crm_vehicle_cargo_bottles?.length || 0,0)
  assert.equal(h.tables.crm_vehicle_cargo_pilot.length,1)
  assert.deepEqual(await h.stock('A'),['A1','A2'])
})

function pilotOpeningLoadFixture() {
  const h = harness({ read(name, rows, opts) {
    // On Alipay, _id in([historical sale IDs]) can return no rows even for a single existing ID.
    if (name === 'crm_sale_records' && opts.where?._id?.$in) rows.length = 0
    if (name === 'crm_sale_bottle_refs' && rows.length > 17) rows.length = 17
  } })
  const number='H250', vehicleId='vehicle-test', plate='TEST', now=Date.now()
  const today=new Date(now+8*3600000).toISOString().slice(0,10)
  const priorDay=new Date(now+8*3600000-86400000).toISOString().slice(0,10)
  h.tables.crm_vehicles=[{_id:vehicleId,plate_no:plate}]
  h.tables.crm_bottles.push({_id:'h250',bottle_no:number,is_active:true,tare_weight:2,status:'in_station'},
    {_id:'legacy-return',bottle_no:'B8',is_active:true,tare_weight:2,status:'at_customer',current_customer_id:'customer-1'})
  h.tables.crm_fillings=[{_id:'prior-fill',bottle_no:number,fill_weight:10,status:'completed',created_at:now-86400000}]
  h.tables.crm_bottle_movements=[{_id:'prior-fill-move',bottle_no:number,type:'fill',source_type:'filling',source_id:'prior-fill',created_at:now-86400000,event_at:now-86400000}]
  h.tables.crm_vehicle_cargo_pilot=[{_id:'active',vehicleId,plate,revision:1,changedAt:now-60000}]
  const hash=id=>require('node:crypto').createHash('sha256').update(id).digest('hex').slice(0,32)
  const refs=h.tables.crm_sale_bottle_refs=[]
  for(let i=0;i<96;i++){
    const id='historical-'+i
    refs.push({_id:hash(number)+hash(id),sale_id:id,bottle_no:number})
    h.tables.crm_sale_records.push({_id:id,date:priorDay,created_at:now-2*86400000-i,
      customer_id:'customer-1',delivery_customer_id:'customer-1',biz_mode:'bottle',out_items:[],back_items:[{bottle_no:number}]})
  }
  const finalId=[...refs].sort((a,b)=>a._id.localeCompare(b._id)).at(-1).sale_id
  const vehicle=loadDownstream('crm-vehicle',h.db)
  const request={operationId:'opening-load-from-yesterday',vehicleId,pilotRevision:1,revision:0,direction:'load',bottles:[{id:'h250',no:number}]}
  const load=()=>vehicle({token:'operator',action:'cargoSubmit',data:request})
  const sale=h.input('pilot-retry-original-sale')
  Object.assign(sale.payload.base,{date:today,vehicleId})
  Object.assign(sale.payload.outRows[0],{bottle_no:number,bottle_id:'h250',weight_source:'ble_scale'})
  sale.payload.backRows=[{...sale.payload.outRows[0],bottle_no:'B8',bottle_id:'legacy-return',gross:2,net:0}]
  sale.payload.depositRows=[{bottle_no:number,bottle_id:'h250'}]
  sale.payload.ignore_bottle_flow_warning=true
  return {h,load,sale,finalId}
}

test('weighed sale can leave without a load scan and still records its customer return once', async()=>{
  const {h,sale}=pilotOpeningLoadFixture()
  const submit=()=>h.invoke('createMobileV1',sale)
  const result=await submit()
  assert.equal(result.code,0,JSON.stringify(result))
  assert.equal((await submit()).data.sale_id,result.data.sale_id)
  assert.equal(h.tables.crm_sale_records.length,97)
  assert.deepEqual(h.tables.crm_vehicle_cargo_batches.map(row=>row.direction),['sale_back'])
  assert.deepEqual(h.tables.crm_vehicle_cargo_heads[0].bottles.map(row=>[row.no,row.kind]),[['B8','empty']])
})

test('a stale truck claim does not prevent a genuine billing-site return or move the existing truck entry', async()=>{
  const h=billingPickupFixture()
  h.tables.crm_vehicle_cargo_bottles=[{_id:'test-A1',no:'A1',vehicleId:'other',pilotRevision:1,kind:'empty'}]
  const result=await h.invoke('createMobileV1',h.input('claim-independent-001',['A1']))
  assert.equal(result.code,0,JSON.stringify(result))
  assert.deepEqual(await h.stock('A'),['A2'])
  assert.equal(h.tables.crm_vehicle_cargo_bottles[0].vehicleId,'other')
  assert.equal(h.tables.crm_vehicle_cargo_batches?.length || 0,0)
})

test('opening load refuses a later indexed sale on the final short page and refuses missing source evidence',async()=>{
  for (const missing of [false,true]) {
    const {h,load,finalId}=pilotOpeningLoadFixture()
    const index=h.tables.crm_sale_records.findIndex(row=>row._id===finalId)
    if(missing) h.tables.crm_sale_records.splice(index,1)
    else h.tables.crm_sale_records[index].created_at=Date.now()
    const result=await load().catch(error=>({code:500,msg:error.message}))
    assert.notEqual(result.code,0)
    if (!missing) assert.match(result.msg,/已有销售原单/)
    assert.equal(h.tables.crm_vehicle_cargo_bottles?.length||0,0)
    assert.equal(h.tables.crm_vehicle_cargo_heads?.length||0,0)
    assert.equal(h.tables.crm_vehicle_cargo_batches?.filter(row=>row.revision>0).length||0,0)
  }
})

test('PDA create preserves the archive of a bottle carried forward only in the delivery site stock list', async () => {
  const h = harness()
  const held = { _id: 'other-348', bottle_no: '348', current_customer_id: 'other', current_customer_name: 'Other site',
    status: 'at_customer', updated_at: 151, tare_weight: 2, is_active: true }
  h.tables.crm_bottles.push({ ...held })
  h.tables.crm_sale_records.push({ _id: 'historic-source', date: '2026-08-17', customer_id: 'customer-1',
    delivery_customer_id: 'customer-1', out_items: [{ bottle_no: '348' }], back_items: [] })
  const input = h.input('mobile-owner-history-0001')
  input.payload.depositRows.push({ bottle_id: held._id, bottle_no: held.bottle_no })
  const result = await h.invoke('createMobileV1', input)
  assert.equal(result.data.processing_state, 'completed', JSON.stringify(result))
  const source = h.tables.crm_sale_records.find(row => row._id === result.data.sale_id)
  assert.ok(source.deposit_rows.some(row => row.bottle_no === '348'))
  assert.deepEqual(h.tables.crm_bottles.find(row => row._id === held._id), held)
})

test('new PDA receipt freezes independently derived stock after a cross-site return and keeps the original on reprint', async () => {
  const h = harness(), input = h.input('stock-ticket-verified-0001')
  const {customerId}=input.payload.base
  const no=input.payload.outRows[0].bottle_no
  h.tables.crm_sale_records.push(
    {_id:'origin',date:'2026-08-17',customer_id:customerId,out_items:[{bottle_no:'348'}]},
    {_id:'other-site',date:'2026-08-24',customer_id:'other-delivery',back_items:[{bottle_no:'348'}]})
  const made=await h.invoke('createMobileV1',input)
  assert.equal(made.code,0,JSON.stringify(made))
  const sale=h.tables.crm_sale_records.find(s=>s._id===made.data.sale_id)
  assert.equal(sale.stock_receipt_version,1)
  const read=()=>h.invoke('getPdaV1',{id:sale._id},'admin')
  const first=await read()
  assert.equal(first.code,0,JSON.stringify(first));assert.deepEqual(Array.from(first.data.deposit_rows,x=>x.bottle_no),[no])
  h.tables.crm_sale_records.push({_id:'late-source',date:'2026-09-25',customer_id:customerId,out_items:[{bottle_no:'EXTRA'}]})
  assert.deepEqual(Array.from((await read()).data.deposit_rows,x=>x.bottle_no),[no])
  assert.equal(h.tables.crm_operation_logs.filter(row=>row.action==='customer_bottle_stock_ticket').length,1)
})

test('unrelated pending custody is itemized without preventing a PDA from preparing its sale', async () => {
  const h = harness(), site = 'customer-1'
  h.tables.crm_sale_records.push({_id:'ambiguous', date:'2026-09-20', customer_id:site,
    out_items:[{bottle_no:'335'}],back_items:[{bottle_no:'335'}]})
  const result = await h.invoke('getCustomerDepositV1',{customerId:site,date:'2026-09-21'})
  assert.equal(result.code,0);assert.equal(result.data.complete,false)
  assert.deepEqual(Array.from(result.data.pending),['335']);assert.ok(!result.data.bottles.includes('335'))
  assert.match(result.data.raw,/待核：335/)
})

test('five vehicle accounts post sale and return only to their own cargo, including ordinary station loads', async () => {
  const h = harness()
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
  const opened = Date.now() - 60000
  const station = loadDownstream('crm-vehicle', h.db)
  const plates = ['冀A11MZ2','冀A24036','冀A19E6T','冀A38U7G','冀AB57Y2']
  h.tables.crm_vehicles = []
  h.tables.crm_vehicle_cargo_pilot = []
  h.tables.crm_vehicle_cargo_heads = []
  h.tables.crm_vehicle_cargo_bottles = []
  h.tables.crm_vehicle_cargo_batches = []
  h.tables.crm_periods.push({ _id:'fleet-period', period:today.slice(0,7), status:'open', version:1, revision:1 })
  const requests = []
  for (const [i, plate] of plates.entries()) {
    const truck = 'truck-' + i, token = 'fleet-driver-' + i, owner = 'customer-' + truck
    const id = 'out-' + i, number = 'FULL' + i, empty = 'BACK' + i
    h.tables.crm_users.push({ _id:token, token, role:'pda_operator', mobile_sale_defaults:{ vehicle_id:truck, vehicle_no:plate } })
    h.tables.crm_customers.push({ ...h.tables.crm_customers[0], _id:owner, name:owner })
    h.tables.crm_vehicles.push({ _id:truck, plate_no:plate, is_active:true })
    h.tables.crm_vehicle_cargo_pilot.push({ _id:'fleet-' + truck, vehicleId:truck, plate, changedAt:opened, revision:opened })
    h.tables.crm_bottles.push({ _id:id, bottle_no:number, is_active:true, tare_weight:2, status:'in_station' },
      { _id:'back-' + i, bottle_no:empty, is_active:true, tare_weight:2, status:'at_customer', current_customer_id:owner })
    if (i === 3) {
      h.tables.crm_vehicle_cargo_pilot.push({ _id:'active', vehicleId:truck, plate, changedAt:opened, revision:1 })
      h.tables.crm_vehicle_cargo_heads.push({ _id:truck, revision:1, bottles:[{ id, no:number, kind:'full' }] })
      h.tables.crm_vehicle_cargo_bottles.push({ _id:id, vehicleId:truck, no:number, kind:'full', pilotRevision:1 })
    } else if (i !== 4) {
      const load = await station({ token, action:'cargoSubmit', data:{ vehicleId:truck, direction:'load', revision:0,
        operationId:'station-fleet-load-' + i, bottles:[{ id, no:number }] } })
      assert.equal(load.code,0,JSON.stringify(load))
    }
    const request = h.input('fleet-mobile-sale-' + i), input = request.payload
    Object.assign(input.base,{ date:today, customerId:owner, settlementCustomerId:owner, customerName:owner, vehicleId:truck, carNo:plate })
    const weighed = { ...input.outRows[0], weight_source:'ble_scale', scan_location:{
      ...input.outRows[0].scan_location, source:i % 2 ? 'pda_bottle_scan' : 'pda_bottle_manual' } }
    input.outRows = i === 4 ? [] : [{ ...weighed, bottle_no:number, bottle_id:id }]
    input.backRows = [{ ...weighed, bottle_no:empty, bottle_id:'back-' + i, gross:2, net:0 }]
    input.depositRows = input.outRows.map(row=>({ bottle_no:row.bottle_no }))
    input.ignore_bottle_flow_warning = true
    requests.push({ token, request, truck, empty })
  }
  const results = await Promise.all(requests.map(({request,token})=>h.invoke('createMobileV1',request,token)))
  for (const [i,{token,request,truck,empty}] of requests.entries()) {
    const result = results[i]
    assert.equal(result.code,0,JSON.stringify(result))
    assert.equal((await h.invoke('createMobileV1',request,token)).data.sale_id,result.data.sale_id)
    assert.deepEqual(h.tables.crm_vehicle_cargo_heads.find(row=>row._id===truck).bottles.map(r=>[r.no,r.kind]),[[empty,'empty']])
    assert.deepEqual(h.tables.crm_vehicle_cargo_bottles.filter(r=>r.vehicleId===truck).map(r=>r.no),[empty])
    assert.deepEqual(h.tables.crm_vehicle_cargo_batches.filter(b=>b.saleId===result.data.sale_id).map(b=>[b.vehicleId,b.direction]),
      (i===4?['sale_back']:['sale_out','sale_back']).map(d=>[truck,d]))
    if(i!==3){
      const result=await station({token,action:'cargoBoard',data:{vehicleId:truck}})
      assert.equal(result.code,0,JSON.stringify(result))
      assert.deepEqual(Array.from(result.data.bottles,r=>r.no),[empty])
      const unload=await station({token,action:'cargoSubmit',data:{vehicleId:truck,direction:'unload',revision:result.data.revision,
        operationId:'station-fleet-unload-'+i,bottles:[{id:'back-'+i,no:empty}]}})
      assert.equal(unload.code,0,JSON.stringify(unload))
    }
  }
  assert.equal(h.tables.crm_sale_records.length,5)
})

test('a missing load on one fleet vehicle preserves its sale and the full bottle on the other truck',async()=>{
  const h=harness(), truck='vehicle-test', other='other-truck', time=Date.now()-10000
  const request=h.input('fleet-no-cross-001')
  request.payload.base.date=new Date(time+8*3600000).toISOString().slice(0,10)
  request.payload.ignore_bottle_flow_warning=true
  request.payload.outRows[0].weight_source='ble_scale'
  h.tables.crm_vehicles=[{_id:truck,plate_no:'TEST'},{_id:other,plate_no:'OTHER'}]
  h.tables.crm_vehicle_cargo_pilot=[{_id:'fleet-'+truck,vehicleId:truck,plate:'TEST',revision:time,changedAt:time}]
  h.tables.crm_vehicle_cargo_heads=[{_id:other,revision:1,bottles:[{id:'bottle-1',no:'B1'}]}]
  h.tables.crm_vehicle_cargo_bottles=[{_id:'bottle-1',vehicleId:other}]
  const result=await h.invoke('createMobileV1',request)
  assert.equal(result.code,0,JSON.stringify(result))
  assert.equal(h.tables.crm_sale_records.length,1)
  assert.deepEqual(h.tables.crm_vehicle_cargo_heads,[{_id:other,revision:1,bottles:[{id:'bottle-1',no:'B1'}]}])
  assert.deepEqual(h.tables.crm_vehicle_cargo_bottles,[{_id:'bottle-1',vehicleId:other}])
})

test('office sales and browser weighing post once to fleet cargo, including the station pilot', async () => {
  for (const pilot of [false, true]) {
    for (const channel of ['office', 'browser']) {
      const h = harness()
      const truck = 'vehicle-test', plate = 'TEST', now = Date.now() - 60000
      const day = new Date(now + 8 * 3600000).toISOString().slice(0, 10)
      const cfg = { vehicleId:truck, plate, changedAt:now, revision:now }
      h.tables.crm_vehicle_cargo_pilot = [{ _id:'fleet-' + truck, ...cfg }]
      if (pilot) h.tables.crm_vehicle_cargo_pilot.push({ _id:'active', ...cfg })
      h.tables.crm_vehicles = [{ _id:truck, plate_no:plate }]
      h.tables.crm_bottles.push({ _id:'return', bottle_no:'B2', tare_weight:2, is_active:true,
        status:'at_customer', current_customer_id:'customer-1' })
      h.tables.crm_vehicle_cargo_heads = [{ _id:truck, revision:1, bottles:[{ id:'bottle-1', no:'B1', kind:'full' }] }]
      h.tables.crm_vehicle_cargo_bottles = [{ _id:'bottle-1', vehicleId:truck, no:'B1', kind:'full', pilotRevision:now }]
      h.tables.crm_periods.push({ _id:'open-month', period:day.slice(0,7), status:'open', version:1, revision:1 })
      const request = h.input(), input = request.payload
      Object.assign(input.base, { date:day, vehicleId:truck, carNo:plate })
      input.backRows = [{ ...input.outRows[0], bottle_no:'B2', bottle_id:'return', gross:2, net:0 }]
      input.ignore_bottle_flow_warning = true
      // Identify the office entry point even with copied native weight metadata.
      if (channel === 'office') {
        input.base.vehicleId = ''
        input.source = 'mobile-sale-v1'
        for (const row of [...input.outRows, ...input.backRows]) row.weight_source = 'ble_scale'
      }
      const save = () => channel === 'office'
        ? h.invoke('saveWebV1', { operation_id:'web-fleet-sale-1210', save_action:'createV2', payload:input }, 'admin')
        : h.invoke('createMobileV1', request)
      const result = await save()
      assert.equal((await save()).code, 0)
      assert.equal(result.code, 0, JSON.stringify(result))
      assert.equal(h.tables.crm_sale_records.length, 1)
      assert.deepEqual(h.tables.crm_vehicle_cargo_heads[0].bottles.map(b => [b.no,b.kind]), [['B2','empty']])
      assert.deepEqual(h.tables.crm_vehicle_cargo_bottles.map(b => [b._id,b.vehicleId]), [['return',truck]])
      assert.deepEqual(h.tables.crm_vehicle_cargo_batches.map(b => [b.direction,b.saleChannel]), [['sale_out','web'],['sale_back','web']])
      assert.ok(h.tables.crm_vehicle_cargo_pilot.some(r => r.sharedFleetSale))
    }
  }
})

test('office edits to an existing PDA sale preserve its cargo and cannot remove a linked bottle', async () => {
  const h = harness(), truck = 'vehicle-test'
  const write = require(path.join(ROOT, 'uniCloud-alipay/cloudfunctions/crm-sale/saleSourceWrite')).writeSaleSource
  const id = 'existing-mobile-sale', cfg = { vehicleId:truck, revision:1, plate:'TEST', changedAt:1 }
  const base = { _id:id, date:'2026-12-06', source:'mobile-sale-v1', mobile_create_operation_key:'server-key',
    vehicle_id:truck, car_no:'TEST', biz_mode:'bottle', customer_id:'customer-1',
    out_items:[{ bottle_no:'B1', bottle_id:'bottle-1', weight_source:'ble_scale' }], back_items:[] }
  h.tables.crm_sale_records.push(base)
  h.tables.crm_vehicle_cargo_pilot = [{ _id:'fleet-' + truck, ...cfg }, { _id:'sale-' + id, ...cfg }]
  const next = { ...base, back_items:[{ bottle_no:'EX2', weight_source:'ble_scale' }] }
  const update = (before, after) => write(h.db, before, after, tx => tx.collection('crm_sale_records').doc(id).update(after))
  await update(base, next)
  assert.equal(h.tables.crm_sale_records[0].back_items.length, 1)
  assert.equal(h.tables.crm_vehicle_cargo_batches?.length || 0, 0)
  const replacement = { ...next, out_items:[] }
  await assert.rejects(() => update(next, replacement), /不能移除或替换原瓶/)
  assert.equal(h.tables.crm_sale_records[0].out_items.length, 1)
})

test('cleaning site can sell at its own price and bill its suspended parent', async () => {
  const h = harness()
  const site = h.tables.crm_customers[0]
  const parentId = '694045c0adf6dbd796e261d2'
  Object.assign(site, { _id: '694045c0adf6dbd796e261d1', settlement_customer_id: parentId, default_unit_price: 8.5 })
  h.tables.crm_customers.push({ _id: parentId, name: 'Billing account', is_active: false })
  const watch = id => h.invoke('watchMobileSaleContextV1', { customerId: id })
  const context = await watch(site._id)
  assert.equal(context.data.issue, '')
  assert.equal(context.data.customer.default_unit_price, 8.5)
  assert.equal(context.data.customer.effective_settlement_customer_id, parentId)
  const input = h.input()
  Object.assign(input.payload.base, { customerId: site._id, settlementCustomerId: parentId, unitPrice: 8.5 })
  input.payload.outRows[0].weight_source = 'ble_scale'
  const saved = await h.invoke('createMobileV1', input)
  assert.equal(saved.code, 0, JSON.stringify(saved))
  const [sale] = h.tables.crm_sale_records
  assert.equal(sale.customer_id, parentId)
  assert.equal(sale.delivery_customer_id, site._id)
  assert.equal(sale.unit_price, 8.5)
  assert.equal(sale.out_items.length, 1)
  assert.ok((await watch(parentId)).data.issue)
  h.tables.crm_customers.find(customer => customer._id === site._id).is_active = false
  assert.ok((await watch(site._id)).data.issue)
})

test('PDA appends to the original sale, charges one extra bottle, deducts 10 kg returned, and replays one receipt', async () => {
  const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0,10)
  const authorizedSteps = new Set()
  const h = harness({ cloud: async request => {
    const { mobile_sale_capability: capability, action, data } = request.data
    if (capability?.append_key) {
      const user = h.tables.crm_users.find(row => row._id === 'operator-1')
      const access = { db:h.db, user, hasPagePermission, cloudFunction:request.name, action, data, capability }
      assert.equal((await Effects.authorizeMobileSaleEffect(access)).ok, true, action)
      assert.equal((await Effects.authorizeMobileSaleEffect({ ...access, capability:{ ...capability, lease:'0'.repeat(32) } })).code,403)
      assert.equal((await Effects.authorizeMobileSaleEffect({ ...access, data:{ ...data, customer_id:'unrelated' } })).code,403)
      authorizedSteps.add(action)
    }
    return { result: { code:0, data:{ job_id:'test-job', done:true, status:'completed', completion:'complete', applied_amount:0 } } }
  } })
  const input = h.input()
  Object.assign(input.payload.base, {date:day, vehicleId:'vehicle-test'})
  Object.assign(input.payload.outRows[0], {weight_source:'ble_scale', gross:62,net:60})
  const row = (id,net) => ({bottle_no:'B'+id,bottle_id:'bottle-'+id,gross:net+2,tare:2,net,
    weight_source:'ble_scale',weight_sampled_at:Date.now(),scale_session_id:'scale-'+id,scale_stable_seq:1})
  const extra = row(2,20), returned = row(3,10)
  h.tables.crm_bottles.push({_id:'bottle-2',bottle_no:'B2',tare_weight:2,is_active:true,status:'in_station'},
    {_id:'bottle-3',bottle_no:'B3',tare_weight:2,is_active:true,status:'at_customer',current_customer_id:'customer-1'})
  h.tables.crm_sale_records.push({...input.payload.base,_id:'prior-delivery',customer_id:'customer-1',delivery_customer_id:'customer-1',
    date:'2026-10-01',created_at:1,out_items:[returned],back_items:[],deposit_rows:[returned],biz_mode:'bottle',price_unit:'kg',settlement_mode:'sale'})
  input.payload.depositRows.push({bottle_no:'B3',bottle_id:'bottle-3'})
  const created = await h.invoke('createMobileV1',input)
  assert.equal(created.code,0,JSON.stringify(created))
  const id = created.data.sale_id
  const detail = async () => (await h.invoke('getPdaV1',{id})).data
  const original = await detail()
  const beforeMoves = h.tables.crm_bottle_movements.filter(r=>r.source_id===id).map(r=>({...r}))
  const first = {sale_id:id,base_version:original.append_info.version,operation_id:'append-extra-0001',outRows:[extra],backRows:[]}
  const submit = data => h.invoke('appendMobileV1',data)
  h.tables.crm_users[0].mobile_sale_vehicle_ticket = { id:first.operation_id, vehicle_id:'vehicle-test', saved:false }
  const [a, duplicate] = await Promise.all([submit(first),submit(first)])
  assert.equal(duplicate.code,0,JSON.stringify(duplicate))
  assert.equal(duplicate.data.sale_id,id)
  assert.equal(a.code,0,JSON.stringify(a)); assert.equal(a.data.sale_id,id)
  assert.equal(a.data.processing_state,'complete',JSON.stringify(h.tables.crm_web_sale_operations[0].last_error))
  assert.equal(h.tables.crm_users[0].mobile_sale_vehicle_ticket.saved,true)
  assert.equal((await submit(first)).data.sale_id,id)
  assert.equal((await h.invoke('getMobileAppendResultV1',{operation_id:first.operation_id})).data.sale_id,id)
  const second = {sale_id:id,base_version:(await detail()).append_info.version,operation_id:'append-return-0001',outRows:[],backRows:[returned]}
  assert.equal((await submit({...second, base_version:first.base_version})).code,409)
  assert.equal((await h.invoke('appendMobileV1',second,'other')).code,403)
  const b = await submit(second); assert.equal(b.code,0,JSON.stringify(b))
  assert.equal(b.data.processing_state,'complete',JSON.stringify(h.tables.crm_web_sale_operations[1].last_error))
  const end = await detail()
  assert.deepEqual([...authorizedSteps].sort(),['autoApplyPrepayToSaleV1','syncStartLossJobV1','touchV2'])
  assert.equal(end.pda_append_revision,2)
  assert.equal(end.should_receive,350)
  assert.deepEqual([...end.deposit_rows].map(r=>r.bottle_no).sort(),['B1','B2'])
  assert.equal(h.tables.crm_sale_records.length,2)
  assert.equal(h.tables.crm_web_sale_operations.length,2)
  const moves = h.tables.crm_bottle_movements.filter(r=>r.source_id===id)
  assert.equal(moves.length,3)
  assert.deepEqual(moves.find(r=>r.bottle_no==='B1'),beforeMoves[0])
  assert.equal((await submit({...second, operation_id:'append-dupe-0001',base_version:end.append_info.version})).code,409)
  assert.equal((await h.invoke('getMobileAppendResultV1',{operation_id:first.operation_id},'other')).code,404)
  assert.equal((await submit({...first,backRows:[returned]})).data.source_saved,null)
  h.tables.crm_customer_allocations=[{_id:'settled',target_id:id,status:'posted'}]
  h.tables.crm_bottles.push({_id:'bottle-4',bottle_no:'B4',tare_weight:2,is_active:true})
  const blocked = await submit({...first, operation_id:'append-paid-0001', base_version:end.append_info.version, outRows:[row(4,1)]})
  assert.equal(blocked.code,409,JSON.stringify(blocked))
  assert.match(blocked.msg,/收款|冲抵/)
  assert.equal((await detail()).pda_append_revision,2)
})

const weighAction = 'recordDeferredBackWeightsV1', recoverAction = 'reconcileDeferredBackWeighV1'
const weighOps = 'crm_deferred_back_weigh_ops'
function stationFixture(tracked = true, hooks = {}) {
  const h = harness({cloud:async()=>({result:{code:0,data:{completion:'complete'}}}),...hooks})
  const t = h.tables, now = Date.now(), car = 'vehicle-test'
  t.crm_vehicles = [{_id:car,plate_no:'TEST',is_active:true}]
  const row = {bottle_id:'bottle-1',bottle_no:'B1',tare:117,net:0,gross:117,added_at:now-60000,
    deferred_back_weigh:true,weight_source:'deferred_back_scan',station_back_weigh_status:'pending'}
  t.crm_bottles[0].tare_weight = 117
  t.crm_sale_records.push({_id:'s1',date:'2026-10-15',vehicle_id:car,car_no:'TEST',customer_id:'customer-1',created_at:now-61000,
    mobile_create_state:'completed',mobile_back_weight_deferred:true,cargo_tracked_on_create:tracked,back_items:[row],out_items:[],should_receive:52.5})
  t.crm_bottle_movements = [{_id:'back',source_id:'s1',source_type:'sale',type:'back',bottle_no:'B1',net_weight:0}]
  const onboard = {id:'bottle-1',no:'B1',saleId:'s1',kind:'empty'}
  t.crm_vehicle_cargo_heads = [{_id:car,revision:2,bottles:tracked?[onboard]:[]}]
  t.crm_vehicle_cargo_bottles = tracked?[{...onboard,vehicleId:car,_id:onboard.id}]:[]
  h.batch = {sale_id:'s1',operation_id:'weigh-test-001',items:[{bottle_id:'bottle-1',bottle_no:'B1',gross:122.5,tare:117,net:5.5,
    weight_source:'ble_scale',weight_sampled_at:now-20000,scale_device_id:'NVK',scale_session_id:'session1',scale_stable_seq:1}]}
  h.handle = {sale_id:'s1',operation_id:h.batch.operation_id}
  return h
}
test('station commit saves the separate reading, unloads once, and can replay after vehicle change', async()=>{
 const h=stationFixture(),t=h.tables
 const result=await h.invoke(weighAction,h.batch)
 assert.equal(result.code,0,JSON.stringify(result))
 assert.equal(result.data.followup_state,'completed',JSON.stringify(t[weighOps]))
 assert.equal(result.data.unloaded_count,1)
 const sale=t.crm_sale_records[0],row=sale.back_items[0]
 assert.deepEqual([row.gross,row.net,row.station_back_gross,row.station_back_net,sale.should_receive,sale.deferred_back_revision],[117,0,122.5,5.5,52.5,1])
 assert.equal(t.crm_bottle_movements[0].station_back_net,5.5)
 assert.equal(t.crm_vehicle_cargo_heads[0].bottles.length,0)
 t.crm_users[0].mobile_sale_defaults={}
 assert.equal((await h.invoke(weighAction,h.batch)).data.weigh_saved,true)
 assert.equal((await h.invoke(recoverAction,h.handle)).data.followup_state,'completed')
 h.batch.items[0].gross=124
 assert.equal((await h.invoke(weighAction,h.batch)).code,409)
 assert.equal(t.crm_vehicle_cargo_batches.length,1)
})
test('station rejects invalid samples, occupancy, wrong vehicle and ambiguous filling without any partial receipt',async()=>{
 for(const [change,expected] of [
  [(_,x)=>x.tare=10,400],[(_,x)=>x.gross=58,400],[(_,x)=>x.gross=122.3,400],
  [(_,x)=>x.weight_sampled_at-=50000,409],[t=>t.crm_vehicle_cargo_bottles[0].kind='full',409],
  [t=>t.crm_users[0].mobile_sale_defaults={},403],[t=>t.crm_sale_records[0].mobile_create_state='processing',409],
  [t=>t.crm_fillings=[{bottle_no:'B1',date:new Date(Date.now()+28800000).toISOString().slice(0,10),created_at:Date.now()}],409],
  [t=>t.crm_vehicle_cargo_heads[0].bottles[0].saleId='other',409]
 ]) {
  const h=stationFixture(), t=h.tables
  change(t,h.batch.items[0])
  const res=await h.invoke(weighAction,h.batch)
  assert.equal(res.code,expected,String(change)+JSON.stringify(res))
  assert.equal(t[weighOps]?.length||0,0)
  assert.equal(t.crm_vehicle_cargo_heads[0].revision,2)
 }
})
test('untracked car and manual unload evidence leave no new unload, same reading cannot serve another sale',async()=>{
 for(const tracked of [true,false]){
  const h=stationFixture(tracked),t=h.tables
  t.crm_vehicle_cargo_bottles=[];t.crm_vehicle_cargo_heads[0].bottles=[]
  const at=Date.now()-18000
  t.crm_vehicle_cargo_pilot=[{_id:'unload-bottle-1',at,receivedFrom:'s1',vehicleId:'vehicle-test'}]
  const res=await h.invoke(weighAction,h.batch)
  assert.equal(res.data?.unloaded_count,0,JSON.stringify(res))
  assert.equal(t.crm_vehicle_cargo_pilot[0].at,at)
  const second=clone(t.crm_sale_records[0]);second._id='s2';second.back_items[0].station_back_weigh_status='pending'
  t.crm_sale_records.push(second)
  const conflict=await h.invoke(weighAction,{...h.batch,sale_id:'s2'})
  assert.equal(conflict.code,409);assert.match(conflict.msg,/读数/)
 }
})
test('station partial job renews the lease once, blocks stale grants, and stops at manual review',async()=>{
 let calls=0
 const h=stationFixture(false,{cloud:async()=>({result:{code:0,data:{completion:++calls===1?'busy':'blocked'}}})})
 const res=await h.invoke(weighAction,h.batch)
 assert.equal(res.data?.followup_state,'processing',JSON.stringify(res))
 const auth=require('../uniCloud-alipay/cloudfunctions/crm-filling/deferredBackAuth.js')
 const request=h.calls[0].data
 assert.equal((await auth.authorize(h.db,h.tables.crm_users[0],request.action,request.data,request.deferred_back_weigh)).ok,false)
 await Promise.all([h.invoke(recoverAction,h.handle),h.invoke(recoverAction,h.handle)])
 assert.equal((await h.invoke(recoverAction,h.handle)).data.followup_state,'manual_review')
 assert.equal(calls,2)
 assert.notEqual(h.calls[0].data.deferred_back_weigh.token,h.calls[1].data.deferred_back_weigh.token)
})
function deferredInput(h) {
 const input=h.input()
 Object.assign(h.tables.crm_customers[0],{mobile_back_weight_deferred:true,mobile_hide_price_on_receipt:true})
 Object.assign(input.payload.base,{mobileBackWeightDeferred:true,mobileHidePriceOnReceipt:true,vehicleId:'vehicle-test'})
 h.tables.crm_bottles.push({_id:'bottle-2',bottle_no:'B2',tare_weight:117,is_active:true,status:'at_customer',current_customer_id:'customer-1'})
 h.tables.crm_sale_records.push({_id:'prior',date:'2026-10-01',customer_id:'customer-1',biz_mode:'bottle',out_items:[{bottle_id:'bottle-2',bottle_no:'B2'}],back_items:[],deposit_rows:[{bottle_no:'B2'}]})
 input.payload.backRows=[{bottle_id:'bottle-2',bottle_no:'B2',weight_source:'deferred_back_scan',gross:117,tare:117,net:0}]
 return input
}
test('mobile receipt snapshots deferred return and hides prices for legacy clients even after master switch is removed',async()=>{
 const h=harness(),input=deferredInput(h)
 const res=await h.invoke('createMobileV1',input)
 assert.equal(res.code,0,JSON.stringify(res))
 const sale=h.tables.crm_sale_records.find(r=>r._id!=='prior')
 assert.equal((await h.invoke('getV2',{_id:sale._id},'admin')).data.should_receive,52.5)
 assert.equal(sale.back_items[0].station_back_weigh_status,'pending')
 assert.ok(sale.back_items[0].added_at)
 h.tables.crm_customers[0].mobile_hide_price_on_receipt=false
 assert.equal((await h.invoke('getPdaV1',{id:sale._id})).code,426)
 const detail=await h.invoke('getPdaV1',{id:sale._id,client_capabilities:['hide_price_receipt_v1']})
 assert.equal(detail.data?.pending_back_weigh_count,1,JSON.stringify(detail))
 assert.equal(detail.data.mobile_hide_price_on_receipt,true)
})
test('mobile m3 is gated independently, keeps zero-price flow and cannot append',async()=>{
 const prior=process.env.MOBILE_M3_SALE_ENABLED
 try {
  const h=harness(),input=deferredInput(h)
  Object.assign(input.payload.base,{priceUnit:'m3',settlementMode:'customer_flow',unitPrice:0})
  Object.assign(h.tables.crm_customers[0],{default_price_unit:'m3',default_unit_price:0})
  input.payload.outRows=[];input.payload.depositRows=[]
  delete process.env.MOBILE_M3_SALE_ENABLED
  const paused=await h.invoke('createMobileV1',input)
  assert.notEqual(paused.code,0);assert.match(paused.msg,/暂未开放/)
  process.env.MOBILE_M3_SALE_ENABLED='true'
  input.operation_id='test-flow-002'
  const res=await h.invoke('createMobileV1',input)
  assert.equal(res.code,0,JSON.stringify(res))
  const sale=h.tables.crm_sale_records.find(r=>r._id!=='prior')
  assert.deepEqual([sale.price_unit,sale.unit_price,sale.settlement_mode,(await h.invoke('getV2',{_id:sale._id},'admin')).data.should_receive,sale.amount_received],['m3',0,'customer_flow',0,0])
  const detail=await h.invoke('getPdaV1',{id:sale._id,client_capabilities:['hide_price_receipt_v1']})
  assert.equal(detail.data.append_info,null)
 } finally {if(prior==null) delete process.env.MOBILE_M3_SALE_ENABLED;else process.env.MOBILE_M3_SALE_ENABLED=prior}
})


test('deferred original sale can be annotated but cannot lose or change a weighed row or overwrite a new revision',async()=>{
 const h=harness(), input=deferredInput(h)
 const created=await h.invoke('createMobileV1',input)
 const id=created.data.sale_id, source=()=>h.tables.crm_sale_records.find(row=>row._id===id)
 const args={recordId:id,payload:input.payload,expected_pda_append_revision:0,expected_deferred_back_revision:0,expected_updated_at:source().updated_at}
 args.payload.base.remark='改备注'
 const edit=data=>h.invoke('updateV2',data,'admin')
 assert.equal((await edit({...args,expected_updated_at:undefined})).code,409)
 assert.equal((await edit({...args,expected_deferred_back_revision:1})).code,409)
 for(const change of [rows=>rows.pop(),rows=>rows[0].bottle_id='other',rows=>rows[0].net=2,rows=>rows.push({...rows[0],bottle_id:'other'})]){
  const draft=clone(args);change(draft.payload.backRows)
  assert.equal((await edit(draft)).code,400)
 }
 const saved=await edit(args)
 assert.equal(saved.code,0,JSON.stringify(saved))
 assert.equal(source().back_items[0].station_back_weigh_status,'pending')
 assert.ok(source().back_items[0].added_at)
})
test('special pricing keeps child unit, same-unit priority, explicit false and historical kg fallback',()=>{
 const terms=require('../uniCloud-alipay/cloudfunctions/common/mobileSaleTerms.js')
 const site={default_price_unit:'m3',default_unit_price:8,mobile_hide_price_on_receipt:false,mobile_back_weight_deferred:null}
 const parent={default_price_unit:'m3',default_unit_price:5,mobile_hide_price_on_receipt:true,mobile_back_weight_deferred:true}
 const refs={deliveryCustomer:site,billingCustomer:parent}
 assert.deepEqual(terms.options(refs),{mobile_hide_price_on_receipt:false,mobile_back_weight_deferred:true})
 assert.deepEqual(terms.pricing(refs),{priceUnit:'m3',unitPrice:8})
 site.default_unit_price=0
 assert.equal(terms.pricing(refs).unitPrice,5)
 parent.default_price_unit='kg'
 assert.deepEqual(terms.pricing(refs),{priceUnit:'m3',unitPrice:0})
 site.default_price_unit='kg';parent.default_price_unit='bottle'
 assert.deepEqual(terms.pricing(refs),{priceUnit:'bottle',unitPrice:5})
})
test('deferred manual unload permits only provable pre-fill late uploads and keeps original unload time', async()=>{
 for(const mode of ['late','post','aboard']){
  const h=stationFixture(),t=h.tables,now=Date.now()
  const fillTime=now-(mode==='post'?30000:5000)
  t.crm_fillings=[{_id:'f1',record_type:'normal_fill',date:new Date(now+28800000).toISOString().slice(0,10),bottle_no:'B1',
   filling_time:new Date(fillTime).toISOString(),created_at:fillTime}]
  if(mode!=='aboard'){
   t.crm_vehicle_cargo_heads[0].bottles=[];t.crm_vehicle_cargo_bottles=[]
   t.crm_vehicle_cargo_pilot=[{_id:'unload-bottle-1',receivedFrom:'s1',vehicleId:'vehicle-test',at:now-40000}]
  }
  const res=await h.invoke(weighAction,h.batch)
  assert.equal(res.code,mode==='late'?0:409,mode+JSON.stringify(res))
  if(mode==='late') assert.equal(t.crm_vehicle_cargo_pilot[0].at,now-40000)
 }
})


test('deferred paid weight stays fixed after back-only append, while extra output increases the whole-sale ticket',async()=>{
 const h=harness({cloud:async()=>({result:{code:0,data:{completion:'complete',job_id:'job',status:'completed',done:true,applied_amount:0}}})})
 const input=deferredInput(h),p=input.payload
 p.base.date=new Date(Date.now()+28800000).toISOString().slice(0,10)
 p.outRows[0].weight_source='ble_scale'
 const [back]=p.backRows;p.backRows=[];p.depositRows.push({bottle_no:'B2',bottle_id:'bottle-2'})
 h.tables.crm_bottles.push({_id:'bottle-3',bottle_no:'B3',tare_weight:2,is_active:true,status:'in_station'})
 const saved=await h.invoke('createMobileV1',input)
 assert.equal(saved.code,0,JSON.stringify(saved))
 const id=saved.data.sale_id,read=async()=> (await h.invoke('getPdaV1',{id,client_capabilities:['hide_price_receipt_v1']})).data
 const first=await read()
 h.tables.crm_customers[0].mobile_back_weight_deferred=false
 const append=async (original,outRows,backRows,operation_id)=>{
  const res=await h.invoke('appendMobileV1',{sale_id:id,base_version:original.append_info.version,outRows,backRows,operation_id})
  assert.equal(res.code,0,JSON.stringify(res))
  return read()
 }
 const second=await append(first,[],[back],'append-special-0001')
 assert.equal(second.should_receive,first.should_receive)
 assert.equal(second.pending_back_weigh_count,1)
 assert.ok(second.back_items[0].added_at)
 const third=await append(second,[{...p.outRows[0],bottle_no:'B3',bottle_id:'bottle-3',scale_session_id:'third'}],[],'append-special-0002')
 assert.equal(third.should_receive,first.should_receive*2)
 assert.equal(third.mobile_hide_price_on_receipt,true)
})
test('deferred active loss grant accepts only the original lease, user and exact job scope',async()=>{
 const auth=require('../uniCloud-alipay/cloudfunctions/crm-filling/deferredBackAuth.js')
 let verified=false
 const h=stationFixture(false,{cloud:async request=>{
  const {action,data,deferred_back_weigh:cap}=request.data
  const check=async (params,grant=cap,user=h.tables.crm_users[0])=>(await auth.authorize(h.db,user,action,params,grant)).ok
  assert.equal(await check(data),true)
  assert.equal(await check({...data,bottle_nos:['B1','B2']}),false)
  assert.equal(await check({...data,date_from:'2020-01-01'}),false)
  assert.equal(await check(data,{...cap,lease:'old'}),false)
  assert.equal(await check(data,cap,{_id:'other'}),false)
  verified=true
  return {result:{code:0,data:{completion:'complete'}}}
 }})
 await h.invoke(weighAction,h.batch)
 assert.equal(verified,true)
})

test('mobile m3 uses a verified filling label, keeps the deferred return separate and has no sales receivable',async()=>{
 const proof={filling_id:'fill-1',operation_id:'fill-op-1',source_version:1,label_token:'b'.repeat(48),bottle_no:'B1',tare_weight:2,gross_weight:12.5,net_weight:10.5}
 const h=harness({cloud:async request=>({result:{code:0,data:request.data.action==='resolveFillingLabelV1'?proof:{done:true,status:'completed',completion:'complete',job_id:'test-job',applied_amount:0}}})})
 h.tables.crm_fillings=[{_id:'fill-1',operation_id:'fill-op-1',source_version:1,bottle_no:'B1',created_at:100,filling_time:'2026-10-14-09'}]
 const input=deferredInput(h)
 Object.assign(h.tables.crm_customers[0],{default_price_unit:'m3',default_unit_price:8,mobile_hide_price_on_receipt:false})
 Object.assign(input.payload.base,{priceUnit:'m3',unitPrice:8,settlementMode:'customer_flow',mobileHidePriceOnReceipt:false})
 const previous=process.env.MOBILE_M3_SALE_ENABLED
 try {
  process.env.MOBILE_M3_SALE_ENABLED='true'
  assert.equal((await h.invoke('createMobileV1',input)).code,400)
  Object.assign(input.payload.outRows[0],{weight_source:'filling_reweigh',filling_label_token:proof.label_token})
  const res=await h.invoke('createMobileV1',input)
  assert.equal(res.code,0,JSON.stringify(res))
  const doc=(await h.invoke('getPdaV1',{id:res.data.sale_id})).data
  assert.equal(doc.should_receive,0)
  assert.equal(doc.payment_status,'paid')
  assert.equal(doc.pending_back_weigh_count,1)
  assert.equal(doc.flow_index_curr,null)
  assert.equal(doc.flow_index_prev,null)
  assert.equal(doc.append_info,null)
  delete process.env.MOBILE_M3_SALE_ENABLED
  assert.equal((await h.invoke('createMobileV1',input)).data.sale_id,doc._id)
 }finally{if(previous==null)delete process.env.MOBILE_M3_SALE_ENABLED;else process.env.MOBILE_M3_SALE_ENABLED=previous}
})
test('station receipt survives a lost transaction acknowledgement and recovers only after the lease expires',async()=>{
 let once=true
 const h=stationFixture(true,{afterCommit:async events=>{
  if(once && events.some(e=>e.name===weighOps)){once=false;throw Error('lost commit reply')}
 }})
 const res=await h.invoke(weighAction,h.batch)
 assert.equal(res.data.weigh_saved,true)
 assert.equal(res.data.followup_state,'processing')
 assert.equal(h.calls.length,0)
 assert.equal((await h.invoke(recoverAction,h.handle,'other')).code,404)
 assert.equal((await h.invoke(recoverAction,h.handle)).data.followup_state,'processing')
 const receipt=h.tables[weighOps].find(r=>r.kind==='weigh')
 receipt.lease_expires_at=Date.now()-1
 const recovered=await h.invoke(recoverAction,h.handle)
 assert.equal(recovered.data.followup_state,'completed')
 assert.equal(h.calls.length,1)
 assert.equal(h.tables.crm_vehicle_cargo_batches.length,1)
})

test('mobile sale business date guard blocks stale/future dates, allows midnight grace, preserves idempotency and admin override', async () => {
  const staleInputOf = (h, op, date = '2026-10-15') => {
    const inp = h.input(op)
    inp.payload.base.date = date
    return inp
  }
  // 1. 普通账号次日 09:25 提交前一天日期 → 拒绝且零写入
  const stale = harness({ now: '2026-10-16T09:25:00+08:00' })
  const staleInput = staleInputOf(stale, 'mobile-date-stale-01', '2026-10-15')
  staleInput.payload.outRows[0].weight_sampled_at = Date.parse('2026-10-16T09:23:00+08:00')
  const staleRes = await stale.invoke('createMobileV1', staleInput)
  assert.equal(staleRes.code, 400)
  assert.equal(staleRes.error_code, 'MOBILE_SALE_STALE_DATE')
  assert.equal(staleRes.data.source_saved, false)
  assert.equal(stale.tables.crm_sale_records.length, 0)
  assert.equal(stale.tables[M.OPERATIONS].length, 0)

  // 2. 普通账号提交未来日期 → 拒绝且零写入
  const future = harness({ now: '2026-10-14T10:00:00+08:00' })
  const futureRes = await future.invoke('createMobileV1', staleInputOf(future, 'mobile-date-future-01', '2026-10-15'))
  assert.equal(futureRes.code, 400)
  assert.equal(futureRes.error_code, 'MOBILE_SALE_INVALID_DATE')
  assert.equal(future.tables.crm_sale_records.length, 0)

  // 3. 跨午夜 00:15 宽限期内：昨天 23:55 称重 → 放行；今天 00:10 称重却写昨天日期 → 拒绝
  const grace = harness({ now: '2026-10-16T00:15:00+08:00' })
  const graceOk = staleInputOf(grace, 'mobile-date-grace-ok', '2026-10-15')
  graceOk.payload.outRows[0].weight_sampled_at = Date.parse('2026-10-15T23:55:00+08:00')
  assert.equal((await grace.invoke('createMobileV1', graceOk)).code, 0)

  const graceBad = staleInputOf(grace, 'mobile-date-grace-bad', '2026-10-15')
  graceBad.payload.outRows[0].weight_sampled_at = Date.parse('2026-10-16T00:10:00+08:00')
  graceBad.payload.outRows[0].scan_location.captured_at = Date.parse('2026-10-16T00:10:00+08:00')
  const graceBadRes = await grace.invoke('createMobileV1', graceBad)
  assert.equal(graceBadRes.code, 400)
  assert.equal(graceBadRes.error_code, 'MOBILE_SALE_STALE_DATE')

  // 4. 管理员历史日期放行 + 已有操作号跨天幂等重试不受影响
  const adminRes = await stale.invoke('createMobileV1', staleInputOf(stale, 'mobile-date-admin-01', '2026-10-15'), 'admin')
  assert.equal(adminRes.code, 0)

  const idem = harness({ now: '2026-10-15T23:50:00+08:00' })
  const idemInput = staleInputOf(idem, 'mobile-date-idem-01', '2026-10-15')
  const created = await idem.invoke('createMobileV1', idemInput)
  assert.equal(created.code, 0)
  const retry = await idem.invoke('createMobileV1', idemInput)
  assert.equal(retry.code, 0)
  assert.equal(retry.data.sale_id, created.data.sale_id)

  // 5. 销售日期早于灌装标签日期 → 拒绝
  const fillDate = harness({
    now: '2026-10-15T10:00:00+08:00',
    cloud: async req => req.name === 'crm-filling' && req.data?.action === 'resolveFillingLabelV1'
      ? { result: { code: 0, data: { filling_id: 'fill-later', operation_id: 'fill-op-later', source_version: 1, label_token: 'b'.repeat(48), bottle_no: 'B1', tare_weight: 2, gross_weight: 12.5, net_weight: 10.5, filling_time: '2026-10-16 08:00' } } }
      : { result: { code: 0, data: { job_id: 'test-job', done: true, status: 'completed', applied_amount: 0, unresolved_count: 0 } } }
  })
  fillDate.tables.crm_fillings = [{ _id: 'fill-later', operation_id: 'fill-op-later', source_version: 1, bottle_no: 'B1', date: '2026-10-16', created_at: 100 }]
  const fillInput = staleInputOf(fillDate, 'mobile-date-fill-01', '2026-10-15')
  fillInput.payload.outRows[0] = { bottle_no: 'B1', bottle_id: 'bottle-1', gross: 12.5, tare: 2, net: 10.5, weight_source: 'filling_reweigh', filling_label_token: 'b'.repeat(48) }
  const fillRes = await fillDate.invoke('createMobileV1', fillInput)
  assert.equal(fillRes.code, 400)
  assert.equal(fillRes.error_code, 'MOBILE_SALE_STALE_DATE')
  assert.equal(fillDate.tables.crm_sale_records.length, 0)
})
