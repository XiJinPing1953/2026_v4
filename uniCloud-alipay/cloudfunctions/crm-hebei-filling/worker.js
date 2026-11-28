'use strict'
const crypto=require('crypto')
const {day}=require('./plan')
const {matchReceipt}=require('./protocol')
const {createReturnWorker}=require('./returnWorker')
const STATES='crm_hebei_bridge_state',JOBS='crm_hebei_fill_jobs'
const first=r=>(Array.isArray(r?.data)?r.data[0]:r?.data)||null
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v
const hash=v=>crypto.createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex')
const sourceHash=r=>hash(r?{_id:r._id,operation_id:r.operation_id,source_version:r.source_version,updated_at:r.updated_at,bottle_no:r.bottle_no,date:r.date,created_at:r.created_at,status:r.status,entry_source:r.entry_source,fill_weight:r.fill_weight,reweigh:r.reweigh}:null)
const unverifiedStates=['attempting','unknown','accepted_pending_verify']
function createBridgeSettings({db,now=()=>Date.now()}) {
 const states=db.collection(STATES)
 async function getConfig(){
  const config=first(await states.doc('config').get())
  return {...config,mode:config?.mode==='preview'?'preview':'disabled'}
 }
 async function temperature(date=day(now())){return first(await states.doc('temperature_'+date).get())}
 async function setTemperature(data,user) {
  const time=now(),date=day(time)
  if(data.date!==date)throw new Error('日期已变化，请刷新后填写当天温度')
  const v=data.temperature_c
  if(v===null||v===undefined||typeof v==='boolean'||String(v).trim()===''||!Number.isFinite(Number(v))||Number(v)<-60||Number(v)>60)throw new Error('请填写-60至60℃的有效温度')
  const value={_id:'temperature_'+date,site_id:'XTNY-001',reference_date:date,temperature_c:Number(v),unit:'°C',source:'人工查看天气后录入',observed_at:time,fetched_at:time,entered_by:user._id,entered_by_name:user.nickname||user.username||''}
  try{await states.add(value)}catch(e){const existing=await temperature(date);if(!existing)throw e;if(existing.temperature_c!==value.temperature_c)throw new Error('当天温度已由其他人员填写，请刷新查看；已提交记录不自动改写');return existing}
  return value
 }
 return {getConfig,temperature,setTemperature}
}
function createService({db,transport,index,now=()=>Date.now()}) {
 const states=db.collection(STATES),jobs=db.collection(JOBS),fillings=db.collection('crm_fillings'),cmd=db.command
 const {getConfig,temperature,setTemperature}=createBridgeSettings({db,now})
 async function setMode(mode,user) {
  if(!['disabled','preview'].includes(mode))throw new Error('模式无效')
  const c=await getConfig()
  const next={_id:'config',mode,activation_at:c.activation_at||null,updated_at:now(),updated_by:user._id}
  await states.doc('config').set(next)
  return next
 }
 async function health(){
  if(!index.records.length)throw new Error('缺少核实映射')
  await transport.authenticate();const personnel=await transport.personnel(),m=index.records[0]
  const target=await transport.lookup(m.tag)
  if(target.enterprise_id!=='6739'||target.tag!==m.tag||target.product_no!==m.product_no||target.inner_no!==m.regulator_inner_no)throw new Error('河北只读身份检查未通过')
  return {enterprise_id:'6739',mapping_count:index.records.length,personnel,lookup:{tag:target.tag,product_no:target.product_no,enterprise_id:target.enterprise_id},temperature:await temperature(),config:await getConfig()}
 }
 async function resolveReturnTarget(bottleNo, bottleId, options) {
  const mappings = index.records.filter(row => row.bottle_no === bottleNo)
  if (mappings.length !== 1) throw new Error('瓶号缺少唯一的河北核实映射')
  const mapping = mappings[0]
  if (mapping.crm_id !== bottleId || !/^\d{11}$/.test(mapping.tag) || !mapping.product_no || !mapping.regulator_inner_no) {
   throw new Error('扫码瓶档与河北核实映射不一致')
  }
  const numbers = [bottleNo]
  if (String(Number(bottleNo)) === bottleNo && Number.isSafeInteger(Number(bottleNo))) numbers.push(Number(bottleNo))
  const {data} = await db.collection('crm_bottles').where({bottle_no:cmd.in(numbers)})
   .field({_id:true,bottle_no:true,qr_code:true,product_no:true,is_active:true}).limit(2).get()
  const bottle = data?.[0]
  if (data?.length !== 1 || bottle._id !== bottleId || bottle.is_active !== true ||
      String(bottle.bottle_no) !== bottleNo || bottle.qr_code !== mapping.tag || bottle.product_no !== mapping.product_no) {
   throw new Error('CRM 当前瓶档与已核实的标签或产品编号不一致')
  }
  if (options.login) await transport.authenticate(options)
  const target = await transport.lookup(mapping.tag, options)
  if (target.enterprise_id !== '6739' || !target.appid || target.tag !== mapping.tag ||
      target.product_no !== mapping.product_no || target.inner_no !== mapping.regulator_inner_no) {
   throw new Error('河北返回的企业、标签或气瓶编号与 CRM 映射不一致')
  }
  return {target,mapping}
 }
 async function lookupReturnBottle(bottleNo,bottleId) {
  const options={deadline:now()+12000}
  const {target}=await resolveReturnTarget(bottleNo,bottleId,{...options,login:true})
  return {bottle_id:bottleId,bottle_no:bottleNo,inner_no:target.inner_no,product_no:target.product_no,status:target.status}
 }
 async function acquire() {
  const lease=crypto.randomBytes(16).toString('hex'),time=now(),tx=await db.startTransaction()
  try{const old=first(await tx.collection(STATES).doc('worker').get());if(old?.until>time){await tx.rollback();return null}
   await tx.collection(STATES).doc('worker').set({_id:'worker',lease,until:time+90000});await tx.commit();return lease
  }catch(e){await tx.rollback().catch(()=>{});throw e}
 }
 async function own(lease){const l=first(await states.doc('worker').get());if(l?.lease!==lease||l.until<=now())throw new Error('后台处理锁已失效');return true}
 // Reconcile manual requests against already-attempted jobs. No create or submit path.
 async function verifyOutstanding() {
  const deadline=now()+45000
  const lease=await acquire()
  if(!lease)return {busy:true}
  const summary={processed:0,confirmed:0,waiting:0,blocked:0}
  try{
   const candidates=(await jobs.where({state:cmd.in(unverifiedStates),next_at:cmd.lte(now())})
    .orderBy('next_at','asc').orderBy('created_at','asc').limit(10).get()).data
   if(!candidates.length)return summary
   await transport.authenticate({deadline})
   for(const job of candidates){
    if(now()>deadline-12000)break
    await own(lease)
    let receipt=null
    try{
     const date=day(JSON.parse(job.payload.czStr).cztime)
     receipt=matchReceipt(job,await transport.records(date,{deadline}))
    }catch(_){
     // An incomplete response cannot establish whether the upload was received.
    }
    const source=first(await fillings.doc(job.filling_id).get())
    const current=jobs.where({_id:job._id,state:job.state,source_hash:job.source_hash})
    let patch, outcome
    if(sourceHash(source)!==job.source_hash){
     patch={state:'requires_review',previous_state:job.state,reason:'CRM原记录已变化，需核对河北结果'}
     outcome='blocked'
    }else if(receipt){
     patch={state:'confirmed',receipt,confirmed_at:now(),reason:''}
     outcome='confirmed'
    }else{
     patch={next_at:now()+300000,reason:'回执待核，勿重复填报'}
     outcome='waiting'
    }
    if((await current.update({...patch,updated_at:now()})).updated===1){
     summary.processed++
     summary[outcome]++
    }
   }
   return summary
  }finally{await states.where({_id:'worker',lease}).update({until:0,last_run_at:now(),last_summary:summary})}
 }
 async function status(data={}){
  const c=await getConfig(),temp=await temperature()
  const filter=data.filling_id?{filling_id:String(data.filling_id)}:{}
  const rows=(await jobs.where(filter).orderBy('created_at','desc').limit(50).get()).data||[]
  return {date:day(now()),config:c,temperature:temp,jobs:rows.map(j=>({filling_id:j.filling_id,bottle_no:j.bottle_no,state:j.state,reason:j.reason||'',receipt_id:j.receipt?.id||null,updated_at:j.updated_at})),worker:first(await states.doc('worker').get())}
 }
 const returnWorker=createReturnWorker({db,transport,resolveReturnTarget,now})
 return {getConfig,setMode,temperature,setTemperature,health,lookupReturnBottle,verifyOutstanding,status,...returnWorker}
}
module.exports={createService,createBridgeSettings,sourceHash,STATES,JOBS}
