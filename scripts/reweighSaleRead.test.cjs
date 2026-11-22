'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { makeDatabase } = require('./lib/fillingHarness.cjs')
const { createReweighService } = require('../uniCloud-alipay/cloudfunctions/crm-filling/reweighService')
const { bottleKey, canRecordReturn, resolveMeasuredReweighContext, returnBasis } = require('../uniCloud-alipay/cloudfunctions/crm-filling/returnReweighRules')
const at = Date.parse('2026-10-23T11:05:41+08:00')
function inputs() {
 const record = { _id: 'return263', bottle_no: '263', date: '2026-10-23 11:05:41', created_at: at, gross_weight: 119.5, outgoing_facts: [], manual_facts: [], baseline_filling_ids: [] }
 const filling = { _id: 'fill263', bottle_no: '263', date: '2026-10-23', entry_source: 'pda_reweigh', consistency_status: 'complete', reweigh: { basis: returnBasis(record) } }
 return { bottle: { _id: 'b263', bottle_no: '263', tare_weight: 117, is_active: true }, returnRecord: record, returnHead: { consumed_filling_id: 'fill263', record_id: record._id }, sales: [], manual: [], fillings: [filling] }
}
function sale(id, date, created, direction = 'out_items') { return { _id: id, date, created_at: created, updated_at: created, biz_mode: 'bottle', [direction]: [{ bottle_no: '263', gross: 185, tare: 117, net: 68 }] } }

test('sales read spans pages and matches all directions without nested array query', async () => {
 const db = makeDatabase(); const i = inputs(); db.data('crm_bottles').set(i.bottle._id, i.bottle)
 for (let n=0;n<405;n++) db.data('crm_sale_records').set(`s${String(n).padStart(3,'0')}`, sale(`s${String(n).padStart(3,'0')}`, '2026-10-20', at-1000))
 for (const row of db.data('crm_sale_records').values()) row.out_items[0].bottle_no='999'
 db.data('crm_sale_records').get('s004').out_items[0].bottle_no=263
 db.data('crm_sale_records').set('s200', sale('s200','2026-10-26',at+1000,'back_items'))
 db.data('crm_sale_records').set('s404', sale('s404','2026-10-26',at+1000,'agent_sale_items'))
 const r=await createReweighService({db}).readInputs('263');assert.deepEqual(r.sales.map(x=>x._id),['s004','s200','s404'])
 const tx=await db.startTransaction();try { assert.deepEqual((await createReweighService({db}).readInputs('263',tx)).sales,r.sales) } finally {await tx.rollback()}
})
test('263 legacy empty snapshot recognizes new departure but never reuses old filling basis', () => {
 const i=inputs();i.sales=[sale('old','2026-10-20',at-1000),sale('out24','2026-10-24',at+86400000),sale('back26','2026-10-26',at+3*86400000,'back_items')]
 assert.equal(canRecordReturn(i).ok,true);assert.match(resolveMeasuredReweighContext(i).msg,/出瓶记录已变化/)
})
test('newly visible unchanged historical facts do not reopen a consumed cycle or block its correction', () => {
 const i=inputs();i.sales=[sale('old','2026-10-23',at-1000)]
 assert.equal(canRecordReturn(i).ok,false);assert.equal(resolveMeasuredReweighContext(i).ok,true)
 i.sales[0].updated_at=at+1000;i.sales[0].out_items[0].net=67
 assert.equal(canRecordReturn(i).ok,false);assert.match(resolveMeasuredReweighContext(i).msg,/出瓶记录已变化/)
})
test('recovered sales still preserve duplicate filling and true loss guards', () => {
 const i=inputs();i.sales=[sale('old','2026-10-20',at-1000)]
 i.fillings.push({_id:'second',date:'2026-10-23'});assert.match(resolveMeasuredReweighContext(i).msg,/多次灌装/)
 i.fillings.pop();i.manual.push({_id:'loss',date:'2026-10-23',type:'adjust',loss_weight:1});assert.match(resolveMeasuredReweighContext(i).msg,/损耗变更/)
 i.manual=[];i.fillings[0].confirmed_fill_loss={loss_weight:1};assert.match(resolveMeasuredReweighContext(i).msg,/人工损耗确认/)
})

// Complete snapshots can prove an item was absent even if its sale already existed.
test('complete snapshots allow a newly appended departure but not edits of a captured bottle', () => {
 const i=inputs();i.returnRecord.sales_snapshot_version=2
 i.sales=[sale('earlier-sale','2026-10-23',at-1000)];i.sales[0].updated_at=at+1000
 assert.equal(canRecordReturn(i).ok,true)
 i.returnRecord.outgoing_facts=require('../uniCloud-alipay/cloudfunctions/crm-filling/returnReweighRules').outgoingFacts(i)
 i.sales[0].out_items[0].net=67;assert.equal(canRecordReturn(i).ok,false)
 assert.match(resolveMeasuredReweighContext(i).msg,/出瓶记录已变化/)
})
test('legacy missing timestamps cannot prove unchanged history or a new departure', () => {
 const i=inputs();i.sales=[sale('old','2026-10-23',at-1000)];delete i.sales[0].updated_at
 assert.equal(canRecordReturn(i).ok,false);assert.match(resolveMeasuredReweighContext(i).msg,/出瓶记录已变化/)
 delete i.sales[0].created_at;assert.equal(canRecordReturn(i).ok,false)
})

test('unrelated sales beyond 20000 rows do not impose a per-bottle history limit', async () => {
 const db=makeDatabase();const i=inputs();db.data('crm_bottles').set(i.bottle._id,i.bottle)
 for(let n=0;n<20001;n++) db.data('crm_sale_records').set(`s${String(n).padStart(6,'0')}`,{_id:`s${String(n).padStart(6,'0')}`,out_items:[{bottle_no:'999'}]})
 db.data('crm_sale_records').set('z-last',sale('z-last','2026-10-24',at+86400000))
 const r=await createReweighService({db}).readInputs('263');assert.deepEqual(r.sales.map(x=>x._id),['z-last'])
})

test('legacy omitted sale payment update is harmless only with an unchanged bottle source guard', () => {
 const i=inputs();i.returnHead.consumed_filling_id='';i.fillings=[]
 i.bottle.updated_at=at-15;i.sales=[sale('old','2026-10-21',at-86400000)]
 i.sales[0].updated_at=at+1000
 assert.equal(resolveMeasuredReweighContext(i).ok,true)
 for(const stamp of [undefined,0,at+1]) {
  i.bottle.updated_at=stamp
  assert.match(resolveMeasuredReweighContext(i).msg,/出瓶记录已变化/)
 }
 i.bottle.updated_at=at-15
 i.sales[0].created_at=at+1
 assert.match(resolveMeasuredReweighContext(i).msg,/出瓶记录已变化/)
 i.sales[0].created_at=at-1000;i.sales[0].date='2026-10-24'
 assert.match(resolveMeasuredReweighContext(i).msg,/出瓶记录已变化/)
})

test('source guard cannot hide changes to captured facts or bypass complete return snapshots', () => {
 const i=inputs();i.bottle.updated_at=at-15;i.sales=[sale('old','2026-10-21',at-1000)]
 i.returnRecord.outgoing_facts=require('../uniCloud-alipay/cloudfunctions/crm-filling/returnReweighRules').outgoingFacts(i)
 i.sales[0].out_items[0].gross+=1
 assert.match(resolveMeasuredReweighContext(i).msg,/出瓶记录已变化/)
 i.returnRecord.sales_snapshot_version=2;i.returnRecord.outgoing_facts=[]
 assert.match(resolveMeasuredReweighContext(i).msg,/出瓶记录已变化/)
})

const { advanceSaleBottleIndex } = require('../uniCloud-alipay/cloudfunctions/crm-sale/buildSaleBottleIndex')
const { writeSaleSource } = require('../uniCloud-alipay/cloudfunctions/crm-sale/saleSourceWrite')
const { indexedSales, TABLE, CHECKPOINT, refKey } = require('../uniCloud-alipay/cloudfunctions/common/saleBottleIndex')

async function finishIndex(db) {
 let state
 do { state = await advanceSaleBottleIndex(db, 10) } while (state.phase !== 'ready')
}

// Count the rows actually requested from the sales table, including unsuccessful lookups.
function observeSalesReads(db) {
 let rows = 0, calls = 0
 function wrap(q) {
  return new Proxy(q, { get(target, key) {
   if (key === 'get') return async () => {
    const result = await target.get()
    calls++
    rows += Array.isArray(result.data) ? result.data.length : Number(Boolean(result.data))
    return result
   }
   if (['doc','where','orderBy','limit','field'].includes(key)) return (...args) => wrap(target[key](...args))
   return target[key]
  } })
 }
 return { database: { collection: name => name === 'crm_sale_records' ? wrap(db.collection(name)) : db.collection(name) },
  counts: () => ({ rows, calls }) }
}

test('verified bottle lookup hydrates only its sales across pages, including numeric and historical mixed-case keys', async () => {
 const db = makeDatabase()
 for (let n=0; n<405; n++) {
  const id = 's' + String(n).padStart(3,'0')
  const item = { bottle_no: n % 2 ? ' X 01 ' : 'x01' }
  const doc = { _id:id, out_items:[{bottle_no:'other'}] }
  if (n % 3 === 0) doc[['back_items','out_items','agent_sale_items'][(n / 3) % 3]] = [item, item]
  if (n === 1) doc.back_items = [{bottle_no:263}]
  db.data('crm_sale_records').set(id, doc)
 }
 await advanceSaleBottleIndex(db)
 assert.equal(await indexedSales(db,db.command,'X01',Infinity),null)
 await finishIndex(db)
 const spy = observeSalesReads(db)
 const matched = await indexedSales(spy.database,db.command,'X01',Infinity)
 const expected = [...db.data('crm_sale_records').keys()].filter((_,n)=>n%3===0)
 assert.deepEqual(matched.map(r=>r._id),expected)
 assert.deepEqual(spy.counts(),{rows:135,calls:2})
 assert.deepEqual(await indexedSales(spy.database,db.command,'never-seen',Infinity),[])
 assert.deepEqual(spy.counts(),{rows:135,calls:2})
 assert.deepEqual((await indexedSales(db,db.command,'263',Infinity)).map(s=>s._id),['s001'])
 const tx=await db.startTransaction()
 try {assert.deepEqual(await indexedSales(tx,db.command,'X01',Infinity),matched)} finally {await tx.rollback()}
})

test('resumable coverage includes a newly inserted earlier ID, changed directions and deletes atomically', async () => {
 const db=makeDatabase(), source='crm_sale_records'
 const old={_id:'m',out_items:[{bottle_no:'A'}]}
 db.data(source).set('m',old)
 await advanceSaleBottleIndex(db,1)
 const early={_id:'a',agent_sale_items:[{bottle_no:'B'}]}
 await writeSaleSource(db,null,early,tx=>tx.collection(source).add(early))
 const moved={...old,out_items:[],back_items:[{bottle_no:'C'}]}
 await writeSaleSource(db,old,moved,tx=>tx.collection(source).doc('m').update(moved))
 await finishIndex(db)
 const ids=async no=>(await indexedSales(db,db.command,no,Infinity)).map(s=>s._id)
 assert.deepEqual(await ids('A'),[]); assert.deepEqual(await ids('B'),['a']); assert.deepEqual(await ids('C'),['m'])
 const changed={...moved,out_items:[{bottle_no:'Z'}]}
 db.setFault((name,op)=>{if(name===TABLE&&op==='add') throw Error('索引失败')})
 await assert.rejects(writeSaleSource(db,moved,changed,tx=>tx.collection(source).doc('m').update(changed)),/索引失败/)
 assert.deepEqual(db.data(source).get('m'),moved)
 assert.deepEqual(await ids('Z'),[]); assert.deepEqual(await ids('C'),['m'])
 db.setFault(null)
 await writeSaleSource(db,early,null,tx=>tx.collection(source).doc('a').remove())
 assert.deepEqual(await ids('B'),[])
})

test('verification repairs missing links and re-reads before publishing coverage', async () => {
 const db = makeDatabase()
 db.data('crm_sale_records').set('late', { _id:'late', back_items:[{bottle_no:'263'}] })
 await finishIndex(db)
 await advanceSaleBottleIndex(db, 5, true)
 const key = refKey('263', 'late')
 db.data(TABLE).delete(key)
 db.setFault((table, op) => { if (table === TABLE && op === 'add') throw Error('写入中断') })
 await assert.rejects(advanceSaleBottleIndex(db), /写入中断/)
 assert.equal(db.data(TABLE).get(CHECKPOINT).cursor, '')
 db.setFault(null)
 const state = await advanceSaleBottleIndex(db)
 assert.equal(state.phase, 'verify')
 assert.equal(state.cursor, '')
 assert.equal(await indexedSales(db, db.command, '263', Infinity), null)
 db.data(TABLE).get(key).sale_id = 'wrong'
 await assert.rejects(advanceSaleBottleIndex(db), /覆盖校验未完成/)
 assert.equal(db.data(TABLE).get(CHECKPOINT).phase, 'verify')
 db.data(TABLE).get(key).sale_id = 'late'
 await finishIndex(db)
 assert.deepEqual((await indexedSales(db, db.command, '263', Infinity)).map(row => row._id), ['late'])
})

test('maintenance resumes through a rolling deployment and an expired session without restarting verification', async () => {
 const { runCoverage } = require('./buildSaleBottleIndex.cjs')
 const replies = [{code:400,msg:'未知 action'}, {code:0,data:{phase:'verify',scanned:0}},
  {code:401}, {code:0,data:{phase:'ready',scanned:12}}]
 let logins = 0
 const restarts = [], sleeps = []
 const login = async () => {
  logins++
  return {call: async (_name, _action, input) => { restarts.push(input.reverify); return replies.shift() }}
 }
 const result = await runCoverage({spaceId:'test',batchSize:5,reverify:true},login,ms => sleeps.push(ms),() => {})
 assert.equal(result.scanned, 12)
 assert.equal(logins,2)
 assert.deepEqual(restarts,[true,true,false,false])
 assert.deepEqual(sleeps,[2000])
})
