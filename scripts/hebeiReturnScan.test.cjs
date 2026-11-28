'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { makeApp } = require('./lib/fillingHarness.cjs')
const { createService } = require('../uniCloud-alipay/cloudfunctions/crm-hebei-filling/worker')
const { createTransport, parseSoap } = require('../uniCloud-alipay/cloudfunctions/crm-hebei-filling/protocol')

async function setup({ loseResponse = false } = {}) {
 const app = makeApp()
 const at = Date.parse('2026-11-27T23:50:00+08:00')
 app.advance(at-app.now())
 const round_id = 'return_round_20261127'
 assert.equal((await app.invoke('startReturnReweighRoundV1',{round_id})).code,0)
 const tag = '02546000371'
 Object.assign(app.db.data('crm_bottles').get('b1'),{bottle_no:371,tare_weight:132,qr_code:tag,product_no:'P371'})
 const target = {qrcode:tag,originid:'P371',innerid:'H371',sydwid:6739,appid:321,gasstate:'在用',
  media:'LNG',nextcheckdate:'2027-05-01',realvolume:175}
 const index = {records:[{crm_id:'b1',bottle_no:'371',tag,product_no:'P371',regulator_inner_no:'H371',next_inspection:'2027-05-01'}]}
 const roles = ['before','filling1','filling2','after']
 const people = roles.map((role,i)=>({personname:role,personid:String(i+1),id:i+1,sydwid:6739,
  verifyflag:'审核通过',overDue:false,expiredate:'2027-05-01'}))
 const assignment = {...Object.fromEntries(roles.map(r=>[r,r])),mode:'fixed',basis:'fixture',
  confirmed_by:'fixture',confirmed_at:at-1000,effective_from:'2026-11-01'}
 const submitted = [], reads = [], records = []
 const transport = createTransport({config:{username:'test',password:'fixture',assignment},now:app.now,
  request:async (url,options)=>{
   const method = options.data.match(/<soap:Body><t:(\w+)>/)[1]
   const data = parseSoap(options.data.replace(/<t:in1>/,'<return>').replace(/<\/t:in1>/,'</return>'))
   let reply
   switch (method) {
    case 'login': reply={code:0,data:{id:6739,sydwBelt:'130130'}}; break
    case 'getCzPersonList': reply={code:0,data:people}; break
    case 'getGasGroupOrGasForCz': assert.equal(data.qrCode,tag); reply={code:0,data:1,data2:target}; break
    case 'getGasCzRecordPage':
     reads.push(data.startDay)
     reply={code:0,data:{current:1,total:records.length,pages:1,records}}; break
    case 'saveGyCzrecord': {
     assert.ok(url.endsWith('/fillgasinspect'))
     submitted.push(data)
     records.push({...JSON.parse(data.czStr),id:77,qrcode:tag,originid:'P371',innerid:'H371',cylinderId:321,
      czl:JSON.parse(data.jcStr).chzl})
     if (loseResponse) throw new Error('response lost after remote commit')
     reply={code:0}; break
    }
    default: throw new Error('unexpected method '+method)
   }
   return {status:200,data:'<return><![CDATA['+JSON.stringify(reply)+']]></return>'}
  }})
 const svc = createService({db:app.db,transport,index,now:app.now})
 const scan = overrides=>app.invoke('registerReturnScanV1',{round_id,bottle_no:'371',bottle_id:'b1',scanned_at:app.now(),...overrides})
 const jobs = app.db.data('crm_hebei_return_jobs')
 return {app, round_id, at, scan, jobs, svc, submitted, reads, target,
  temp:()=>svc.setTemperature({date:'2026-11-27',temperature_c:0},app.user)}
}

for (const loseResponse of [false,true]) test('return scan sends the table kg once across midnight and verifies receipt, lost response='+loseResponse,async()=>{
 const h = await setup({loseResponse})
 await h.temp()
 const [a,b] = await Promise.all([h.scan({quantity_kg:999}),h.scan({due_at:0})])
 assert.equal(a.code,0,a.msg); assert.equal(b.code,0,b.msg)
 const due = h.at+900000
 assert.equal(b.data.hebei_due_at,due)
 assert.equal(h.jobs.size,1)
 const [job]=h.jobs.values()
 h.app.advance(899999)
 assert.equal((await h.scan()).data.hebei_due_at,due)
 assert.equal((await h.svc.runReturnJobs()).processed,0)
 assert.equal(h.submitted.length,0)
 h.app.advance(1)
 await Promise.all([h.svc.runReturnJobs(),h.svc.runReturnJobs()])
 assert.equal(h.app.db.data('crm_return_reweighs').size,0)
 assert.equal(h.app.db.data('crm_fillings').size,0)
 assert.equal(h.submitted.length,1)
 const fields=JSON.parse(h.submitted[0].jcStr)
 assert.equal(fields.chzl,'56'); assert.equal(fields.chtime,due)
 assert.equal(h.submitted[0].gasId,'321')
 assert.equal(job.state,loseResponse?'unknown':'accepted_pending_verify')
 h.app.advance(60000)
 await h.svc.runReturnJobs()
 assert.equal(job.state,'confirmed')
 assert.equal(job.receipt.id,77)
 assert.ok(h.reads.every(date=>date==='2026-11-27'))
 assert.equal(h.submitted.length,1)
})

test('a return CRM measurement retains actual weights and the first registered scan deadline',async()=>{
 const h=await setup()
 await h.scan()
 h.app.advance(30000)
 const data={round_id:h.round_id,bottle_no:'371',gross_weight:140}
 const preview=await h.app.invoke('previewReturnReweighV1',data)
 const res=await h.app.invoke('saveReturnReweighV1',{...data,operation_id:'return_operation_001',context_hash:preview.data.context_hash,
  capture_method:'ble',capture:{stable:true,sampled_at:h.app.now(),stable_seq:1,measurement_id:'measurement-1'}})
 assert.equal(res.code,0,res.msg)
 assert.equal(res.data.gross_weight,140); assert.equal(res.data.net_weight,8)
 assert.equal(res.data.planned_post_fill_check_at,h.at+900000)
 assert.equal([...h.jobs.values()][0].quantity_kg,56)
})

test('manual preview, unmatched scan and out-of-table scan never enqueue; unmatched Hebei archive never sends',async()=>{
 const h=await setup()
 assert.equal((await h.app.invoke('previewReturnReweighV1',{round_id:h.round_id,bottle_no:'371'})).code,0)
 assert.equal((await h.scan({bottle_id:'other'})).code,409)
 const other=h.app.db.data('crm_bottles').get('b2')
 Object.assign(other,{bottle_no:'449',tare_weight:100})
 assert.equal((await h.scan({bottle_no:'449',bottle_id:'b2'})).code,0)
 assert.equal(h.jobs.size,0)
 await h.temp(); await h.scan()
 h.target.innerid='H372'
 h.app.advance(900000); await h.svc.runReturnJobs()
 assert.equal(h.submitted.length,0)
 assert.match([...h.jobs.values()][0].reason,/不一致/)
})

test('return-scan registration requires create permission and the operator’s own open round',async()=>{
 const h=await setup()
 const staff={_id:'other',token:'staff-test',role:'staff',page_permissions:{'/pages/pda/return-reweigh':{view:true,create:false}}}
 h.app.db.data('crm_users').set(staff._id,staff)
 const data={round_id:h.round_id,bottle_no:'371',bottle_id:'b1',scanned_at:h.at}
 assert.equal((await h.app.invoke('registerReturnScanV1',data,staff.token)).code,403)
 staff.page_permissions['/pages/pda/return-reweigh'].create=true
 assert.equal((await h.app.invoke('registerReturnScanV1',data,staff.token)).code,409)
 assert.equal(h.jobs.size,0)
})
