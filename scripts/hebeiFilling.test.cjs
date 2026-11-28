'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { makeDatabase } = require('./lib/fillingHarness.cjs')
const { createService, JOBS, STATES, sourceHash } = require('../uniCloud-alipay/cloudfunctions/crm-hebei-filling/worker')
const { createTransport, parseSoap, envelope } = require('../uniCloud-alipay/cloudfunctions/crm-hebei-filling/protocol')
const time = Date.parse('2026-11-01T10:00:00+08:00')

function setup() {
 const db = makeDatabase(), clock = { time }, records = [], reads = []
 const source = { _id: 'fill-1', entry_source: 'pda_reweigh', bottle_no: '2', fill_weight: 80, source_version: 1, created_at: time }
 const identity = { tag: '02546001003', product_no: 'product-2', inner_no: 'q-002' }
 const charge = { cztime: time, personid: '1', checkpersonid: '2', personname: '甲', checkpersonname: '乙' }
 const remote = { ...charge, id: 100, sydwid: 6739, qrcode: identity.tag, originid: identity.product_no, innerid: identity.inner_no, cylinderId: 321, czl: '80' }
 db.data('crm_fillings').set(source._id, source)
 db.data(STATES).set('config', { _id: 'config', mode: 'enabled', activation_at: time - 1000 })
 const transport = { authenticate: async () => reads.push('login'), records: async date => { reads.push(date); return records } }
 const svc = createService({ db, transport, index: { records: [] }, now: () => clock.time })
 function seed(state) {
  const job = { _id: 'job-' + state, filling_id: source._id, bottle_no: '2', state, next_at: 0, created_at: time,
   source_hash: sourceHash(source), baseline_ids: ['99'], plan: { content: { expected_bottle: identity } },
   payload: { gasId: '321', czStr: JSON.stringify(charge), jcStr: JSON.stringify({ chzl: '80' }) } }
  db.data(JOBS).set(job._id, job)
  return job
 }
 return { db, clock, svc, source, records, remote, reads, seed,
  temp: () => svc.setTemperature({ date: '2026-11-01', temperature_c: 0 }, { _id: 'user1' }) }
}

test('new post-fill source is never queued; unsent and completed jobs retain their original content', async () => {
 const h = setup()
 for (const state of ['pending', 'preparing', 'waiting', 'blocked', 'requires_review', 'confirmed']) h.seed(state)
 h.db.data(JOBS).get('job-confirmed').receipt = { id: 23, record: { czl: '50' } }
 const before = structuredClone([...h.db.data(JOBS)])
 await h.temp()
 h.source.fill_weight++
 await h.svc.verifyOutstanding()
 await h.svc.verifyOutstanding()
 assert.deepEqual(h.reads, [])
 assert.deepEqual([...h.db.data(JOBS)], before)
 assert.equal(h.db.data(STATES).has('discovery'), false)
 assert.equal((await h.svc.getConfig()).mode, 'disabled')
 assert.equal((await h.svc.status({ filling_id: h.source._id })).jobs.find(j => j.state === 'confirmed').receipt_id, 23)
 assert.equal(typeof createTransport({config:{}}).submit, 'undefined')
})

for (const state of ['attempting', 'unknown', 'accepted_pending_verify']) {
 test('previously attempted ' + state + ' can recover its unique receipt without resending', async () => {
  const h = setup(), job = h.seed(state)
  const payload = structuredClone(job.payload)
  h.records.push({...h.remote, id: 99}, h.remote)
  await Promise.all([h.svc.verifyOutstanding(), h.svc.verifyOutstanding()])
  await h.svc.verifyOutstanding()
  assert.equal(job.state, 'confirmed')
  assert.deepEqual(job.receipt, { id: 100, record: h.remote })
  assert.deepEqual(job.payload, payload)
  assert.deepEqual(h.reads, ['login','2026-11-01'])
 })
}

test('ambiguous, missing and incomplete readbacks preserve the attempted job without a receipt', async () => {
 const h = setup(), job = h.seed('unknown')
 for (const matches of [[{...h.remote, id: 99}], [h.remote,{...h.remote, id: 101}], [{...h.remote, czl: '72'}]]) {
  h.records.splice(0, h.records.length, ...matches)
  await h.svc.verifyOutstanding()
  assert.equal(job.state, 'unknown')
  assert.equal(job.receipt, undefined)
  h.clock.time += 300001
 }
})

test('a historical receipt cannot confirm a changed CRM source', async () => {
 const h = setup(), job = h.seed('attempting')
 h.records.push(h.remote)
 h.source.source_version++
 await h.svc.verifyOutstanding()
 assert.equal(job.state, 'requires_review')
 assert.equal(job.previous_state, 'attempting')
 assert.equal(job.receipt, undefined)
})

test('daily manual value first-writer wins including zero; next day is blank',async()=>{
 const h=setup();await h.temp();await assert.rejects(h.svc.setTemperature({date:'2026-11-01',temperature_c:15},{_id:'user2'}),/当天温度已/)
 assert.equal((await h.svc.temperature()).temperature_c,0);h.clock.time+=86400000;assert.equal(await h.svc.temperature(),null);await assert.rejects(h.svc.setTemperature({date:'2026-11-01',temperature_c:15},{_id:'user1'}),/日期已变化/)
})

test('SOAP encoding and decoding retain Chinese, quotes and literal ampersands',()=>{
 assert.match(envelope('login',{uname:'a&b',pwd:'<test>'},time),/a&amp;b/)
 assert.deepEqual(parseSoap('<e><return>{&quot;code&quot;:0,&quot;data&quot;:&quot;A&amp;B&quot;}</return></e>'),{code:0,data:'A&B'})
 assert.throws(()=>parseSoap('<!DOCTYPE x><return>{}</return>'),/格式异常/)
})

test('external pagination shares one deadline and never returns a partial receipt set',async()=>{
 const {createTransport}=require('../uniCloud-alipay/cloudfunctions/crm-hebei-filling/protocol')
 let clock=time,calls=0;const timeouts=[]
 const transport=createTransport({config:{},now:()=>clock,request:async(url,options)=>{
  calls++;timeouts.push(options.timeout);clock+=2000
  return {status:200,data:'<return>'+JSON.stringify({code:0,data:{current:calls,pages:100,total:100,records:[{id:calls}]}})+'</return>'}
 }})
 await assert.rejects(transport.records('2026-11-01',{deadline:time+5000}),e=>e.code==='HEBEI_BUDGET')
 assert.equal(calls,2);assert.deepEqual(timeouts,[4000,2000])
})
