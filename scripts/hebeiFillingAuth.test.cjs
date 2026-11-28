const test=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),vm=require('vm'),{createRequire}=require('module'),path=require('path')
const {makeDatabase}=require('./lib/fillingHarness.cjs')
function setup(httpRequest){const db=makeDatabase();let calls=0;const file=path.resolve('uniCloud-alipay/cloudfunctions/crm-hebei-filling/index.js'),exports={};vm.runInNewContext(fs.readFileSync(file,'utf8'),{exports,require:createRequire(file),Date,console,uniCloud:{database:()=>db,httpclient:{request:async(...args)=>{calls++;if(httpRequest)return httpRequest(...args);throw Error('unexpected request')}}}});return {db,main:exports.main,calls:()=>calls}}
test('untrusted event cannot pretend to be a platform timer',async()=>{const h=setup();assert.equal((await h.main({SOURCE:'timing',source:'timing',action:'runV1'},{})).code,401);assert.equal(h.calls(),0)})

test('return scales share one daily temperature; return-only access does not grant filling history access', async () => {
 const h=setup()
 const page='/pages/pda/return-reweigh'
 for (const role of ['hanging','floor','viewer']) {
  h.db.data('crm_users').set(role,{_id:role,token:role,role:'user',page_permissions:{[page]:{view:true,create:role!=='viewer'}}})
 }
 const call=(token,action,data={})=>h.main({token,action,data})
 const get=token=>call(token,'getDailyTemperatureV1')
 const first=await get('floor')
 assert.equal(first.code,0)
 const date=first.data.date
 assert.equal(first.data.temperature,null)
 const set=(who,v)=>call(who,'setDailyTemperatureV1',{date,temperature_c:v})
 assert.equal((await set('viewer',5)).code,403)
 const results=await Promise.all([set('hanging',0),set('floor',0)])
 assert.deepEqual(results.map(r=>r.code),[0,0])
 assert.equal((await set('floor',9)).code,409)
 for(const who of ['hanging','floor','viewer'])assert.equal((await get(who)).data.temperature.temperature_c,0)
 assert.equal(h.db.data('crm_hebei_bridge_state').size,1)
 assert.equal((await call('floor','getFillingStatusV1',{filling_id:'old'})).code,403)
})

test('return scan binds the CRM archive and verified index to a live read-only Hebei response', async () => {
 const calls = [], tag = '02546000371'
 const mapping = {crm_id:'b371',bottle_no:'371',tag,product_no:'P371',regulator_inner_no:'H371'}
 const remote = {qrcode:tag,originid:'P371',innerid:'H371',sydwid:6739,appid:37,gasstate:'在用'}
 const h = setup(async (url, options) => {
  const method = options.data.match(/<soap:Body><t:(\w+)>/)[1]
  calls.push(method)
  if (method === 'getGasGroupOrGasForCz') assert.match(options.data, /02546000371/)
  const result = method === 'login' ? {code:0,data:{id:6739,sydwBelt:'130130'}} : {code:0,data:1,data2:remote}
  return {status:200,data:'<return>'+JSON.stringify(result)+'</return>'}
 })
 const user = {_id:'u',token:'t',role:'user',page_permissions:{'/pages/pda/return-reweigh':{view:true,create:false}}}
 h.db.data('crm_users').set('u',user)
 const index = {records:[mapping]}
 h.db.data('crm_hebei_bridge_state').set('runtime',{_id:'runtime',username:'test',password:'test-only',index})
 const bottle = {_id:'b371',bottle_no:371,is_active:true,product_no:'P371',qr_code:tag}
 h.db.data('crm_bottles').set('b371',bottle)
 const read = (data={bottle_no:'371',bottle_id:'b371'}) => h.main({token:'t',action:'lookupReturnBottleV1',data})
 assert.equal((await read()).code,403)
 user.page_permissions['/pages/pda/return-reweigh'].create = true
 assert.equal((await read({bottle_no:'371'})).code,400)
 assert.equal((await read({bottle_no:'371',bottle_id:'different'})).code,409)
 index.records.push(mapping)
 assert.equal((await read()).code,409)
 index.records.pop()
 h.db.data('crm_bottles').set('other',{...bottle,_id:'other',bottle_no:'371'})
 assert.equal((await read()).code,409)
 h.db.data('crm_bottles').delete('other')
 bottle.qr_code = '02546000000'
 assert.equal((await read()).code,409)
 bottle.qr_code = tag
 assert.equal(calls.length,0)
 const result = await read()
 assert.equal(result.code,0,result.msg)
 assert.deepEqual(result.data,{bottle_id:'b371',bottle_no:'371',inner_no:'H371',product_no:'P371',status:'在用'})
 assert.deepEqual(calls,['login','getGasGroupOrGasForCz'])
 for (const key of ['sydwid','qrcode','originid','innerid','appid']) {
  const original=remote[key]
  remote[key]=''
  assert.equal((await read()).code,409,key)
  remote[key]=original
 }
 assert.equal(h.db.data('crm_hebei_fill_jobs').size,0)
 assert.deepEqual([...new Set(calls)],['login','getGasGroupOrGasForCz'])
})
test('ordinary account cannot initialize credentials or enable background submissions',async()=>{const h=setup();h.db.data('crm_users').set('u',{_id:'u',token:'t',role:'staff'});for(const action of ['configureRuntimeV1','setModeV1','runV1'])assert.equal((await h.main({token:'t',action,data:{mode:'enabled'}},{})).code,403);assert.equal(h.calls(),0);assert.equal(h.db.data('crm_hebei_bridge_state').size,0)})
test('metadata endpoints never return stored runtime credentials',async()=>{const h=setup();h.db.data('crm_users').set('u',{_id:'u',token:'t',role:'superadmin'});h.db.data('crm_hebei_bridge_state').set('runtime',{_id:'runtime',username:'private-user',password:'test-secret-not-real',index:{records:[]}});for(const action of ['capabilitiesV1','statusV1','getDailyTemperatureV1']){const r=await h.main({token:'t',action},{});assert.equal(r.code,0);assert.doesNotMatch(JSON.stringify(r),/private-user|test-secret-not-real/)}assert.equal(h.calls(),0)})

test('a leftover timer, legacy enable request and manual run cannot submit or enqueue a new filling', async () => {
 const h=setup(), auth={token:'admin'}
 h.db.data('crm_users').set('a',{_id:'a',token:'admin',role:'superadmin'})
 h.db.data('crm_hebei_bridge_state').set('config',{_id:'config',mode:'enabled',activation_at:1})
 h.db.data('crm_fillings').set('new',{_id:'new',entry_source:'pda_reweigh',created_at:Date.now()})
 h.db.data('crm_hebei_fill_jobs').set('prior',{_id:'prior',filling_id:'previous',state:'waiting',reason:'等待填写当日温度'})
 const before=structuredClone([...h.db.data('crm_hebei_fill_jobs')])
 assert.equal(require('../uniCloud-alipay/cloudfunctions/crm-hebei-filling/package.json')['cloudfunction-config'].triggers[0].name,'hebei_return_scan_due')
 assert.equal((await h.main({}, {SOURCE:'timing'})).data.processed,0)
 assert.equal((await h.main({...auth,action:'setModeV1',data:{mode:'enabled',confirm:'仅自动提交启用后新保存的正式复秤记录'}})).code,409)
 assert.equal((await h.main({...auth,action:'runV1'})).data.processed,0)
 const read=id=>h.main({...auth,action:'getFillingStatusV1',data:{filling_id:id}})
 assert.equal((await read('new')).data.state,'outside_scope')
 const old=(await read('previous')).data
 assert.equal(old.state,'waiting')
 assert.equal(old.automatic_submission,false)
 assert.equal((await h.main({...auth,action:'capabilitiesV1'})).data.config.mode,'disabled')
 assert.deepEqual([...h.db.data('crm_hebei_fill_jobs')],before)
 assert.equal(h.calls(),0)
})
