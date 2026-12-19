'use strict'

const { day } = require('./plan')
const { buildReturnPayload, matchReceipt } = require('./protocol')
const pending = 'pending'
const attemptedStates = ['attempting', 'unknown', 'accepted_pending_verify']

function createReturnWorker({ db, transport, resolveReturnTarget, now }) {
 const jobs = db.collection('crm_hebei_return_jobs')
 const states = db.collection('crm_hebei_bridge_state')
 const cmd = db.command

 async function send(job, options) {
  const date = day(job.scanned_at)
  const temp = (await states.doc('temperature_' + date).get()).data?.[0]
  if (temp?.reference_date !== date || temp.unit !== '°C' || !Number.isFinite(temp.temperature_c)) {
   throw new Error('等待扫码当日参考温度')
  }
  const {target, mapping} = await resolveReturnTarget(job.bottle_no, job.bottle_id, options)
  if (target.status !== '在用' || !['LNG','液化天然气'].includes(target.medium) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(target.next_inspection) || target.next_inspection < day(now()) ||
      target.next_inspection !== mapping.next_inspection || !(Number(target.volume) > 0)) {
   throw new Error('河北瓶档状态、介质、检验日期或容积待核')
  }
  if (!Number.isFinite(job.quantity_kg) || job.quantity_kg <= 0 || job.due_at !== job.scanned_at + 900000) {
   throw new Error('回瓶扫码任务的充装量或到期时间异常')
  }
  const personnel = await transport.personnel(options)
  const payload = buildReturnPayload(job, target, personnel, temp.temperature_c)
  const baseline = await transport.records(date, options)
  const expected_bottle = {tag:target.tag,product_no:target.product_no,inner_no:target.inner_no}
  const claim = jobs.where({_id:job._id,state:pending,next_at:cmd.lte(now())})
  if (baseline.some(record => matchReceipt({payload,expected_bottle}, [record]))) {
   await claim.update({state:'requires_review',reason:'河北已有该瓶同时间同量记录',updated_at:now()})
   return
  }
  if (now() > options.deadline - 10000) throw new Error('本轮时间不足，下轮继续提交')
  const at = now()
  const changed = await claim.update({state:'attempting',payload,expected_bottle,
   baseline_ids:baseline.filter(r => String(r.qrcode) === target.tag).map(r => String(r.id)),
   attempted_at:at,next_at:at+60000,updated_at:at,reason:''})
  if (changed.updated !== 1) return

  // After the durable claim, even a lost network response leads only to readback.
  const claimResult = jobs.where({_id:job._id,state:'attempting'})
  let response
  try { response = await transport.submitReturn(payload, options) }
  catch (_) {
   await claimResult.update({state:'unknown',reason:'提交结果未知，等待回查',updated_at:now()})
   return
  }
  const accepted = String(response?.code) === '0'
  await claimResult.update({state:accepted?'accepted_pending_verify':'unknown',
   response_code:response?.code ?? null,reason:accepted?'等待河北回执':'河北未返回明确成功，等待回查',updated_at:now()})
 }

 async function reconcile(job, options) {
  const records = await transport.records(day(job.scanned_at), options)
  const receipt = matchReceipt(job, records)
  const current = jobs.where({_id:job._id,state:job.state})
  if (receipt) await current.update({state:'confirmed',receipt,confirmed_at:now(),updated_at:now(),reason:''})
  else await current.update({next_at:now()+300000,updated_at:now(),reason:'尚未匹配唯一回执，稍后回查'})
 }

 async function runReturnJobs() {
  const options = {deadline:now()+45000}
  const rows = (await jobs.where({state:cmd.in([pending,...attemptedStates]),next_at:cmd.lte(now())})
   .orderBy('next_at','asc').limit(20).get()).data || []
  if (!rows.length) return {processed:0}
  await transport.authenticate(options)
  let processed = 0
  for (const job of rows) {
   if (now() > options.deadline - 12000) break
   try {
    if (job.state !== pending) await reconcile(job, options)
    else if (job.due_at <= now()) await send(job, options)
   } catch (error) {
    await jobs.where({_id:job._id,state:job.state}).update({
     next_at:now()+60000,reason:error.message,updated_at:now()})
   }
   processed++
  }
  return {processed}
 }
 async function returnStatus() {
  return (await jobs.orderBy('created_at','desc').limit(50).field({
   round_id:true,bottle_no:true,quantity_kg:true,scanned_at:true,due_at:true,state:true,reason:true,receipt:true
  }).get()).data || []
 }
 return {runReturnJobs,returnStatus}
}

module.exports = {createReturnWorker}
