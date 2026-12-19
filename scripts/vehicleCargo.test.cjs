'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { createFakeDb } = require('./fakeCloudDb.cjs')
const { loadHandler } = require('./lib/accountingTestHarness.cjs')
const heads = 'crm_vehicle_cargo_heads', claims = 'crm_vehicle_cargo_bottles', batches = 'crm_vehicle_cargo_batches'
const bottle = n => ({ id: 'b' + n, no: String(n) })

function fixture() {
  const h = createFakeDb()
  for (const id of ['A', 'B']) {
    h.table('crm_users').push({ _id: id, token: id, role: 'pda_operator', username: '司机' + id,
      mobile_sale_defaults: { vehicle_id: id, vehicle_no: '车' + id } })
    h.table('crm_vehicles').push({ _id: id, plate_no: '车' + id, is_active: true })
  }
  h.table('crm_users').push({ _id: 'office', token: 'office', role: 'superadmin' })
  for (let i = 1; i <= 55; i++) h.table('crm_bottles').push({ _id: 'b' + i, bottle_no: i, is_active: true })
  const main = loadHandler('crm-vehicle', h.db)
  const run = (token, action, data) => main({ token, action, data }, {})
  let seq = 0
  const packet = (vehicleId, direction, revision, ...ids) => ({ vehicleId, direction, revision,
    operationId: 'cargo-fixture-' + (++seq), bottles: ids.map(bottle) })
  const save = (p, who = p.vehicleId) => run(who, 'cargoSubmit', p)
  const board = async (vehicleId, before) => {
    const res = await run('office', 'cargoBoard', { vehicleId, before })
    assert.equal(res.code, 0, res.msg)
    return res.data
  }
  return { ...h, run, save, packet, board }
}

test('same archive scans count once, original receipt survives unload, cross-car reuse and replay', async () => {
  const h = fixture()
  const p = h.packet('A', 'load', 0, 1, 2, 1)
  const loaded = await h.save(p)
  assert.equal(loaded.code, 0)
  assert.deepEqual(loaded.data.bottles, [bottle(1), bottle(2)])
  const u = await h.save(h.packet('A', 'unload', 1, 1, 1))
  assert.equal(u.code, 0)
  assert.deepEqual((await h.board('A')).bottles, [bottle(2)])
  assert.equal((await h.save(h.packet('B', 'load', 0, 1))).code, 0)
  assert.deepEqual((await h.save(p)).data, loaded.data)
  const past = await h.run('A', 'cargoReceipt', { vehicleId: 'A', id: loaded.data.id })
  assert.deepEqual(past.data, loaded.data)
  assert.deepEqual((await h.board('A')).history.map(r => r.direction), ['unload', 'load'])
  assert.equal(h.table(claims).length, 2)
})

test('batch and inventory retain entry order; reordered retries still match legacy fingerprints', async () => {
  const h = fixture()
  const input = { ...h.packet('A', 'load', 0, 25, 8, 13, 25), bottleOrder: 'scan' }
  const result = await h.save(input)
  assert.equal(result.code, 0)
  const order = [bottle(25), bottle(8), bottle(13)]
  assert.deepEqual(result.data.bottles, order)
  assert.deepEqual((await h.board('A')).bottles, order)
  const retry = { ...input, bottles: [bottle(8), bottle(13), bottle(25)] }
  assert.deepEqual((await h.run('A', 'cargoResult', retry)).data, result.data)
  const oldClient = h.packet('A', 'unload', 1, 8, 13)
  assert.deepEqual((await h.save(oldClient)).data.bottles, [bottle(13), bottle(8)])
  const canonical = { vehicleId: 'A', direction: 'load', revision: 0, bottles: [bottle(13), bottle(25), bottle(8)] }
  assert.equal(h.table(batches)[0].fingerprint, require('node:crypto').createHash('sha256').update(JSON.stringify(canonical)).digest('hex'))
})

test('historical load receipts reconstruct both station and sale movements across pages', async () => {
  const h = fixture(), records = h.table(batches)
  function add(revision, direction, bottleRow) {
    const id = revision.toString(16).padStart(32, '0')
    records.push({ _id: id, vehicleId: 'A', revision, direction, bottles: [bottleRow] })
    return id
  }
  add(1, 'load', bottle(1))
  for (let i = 2; i <= 101; i++) add(i, i % 2 === 0 ? 'load' : 'unload', bottle(2))
  add(102, 'sale_out', bottle(1))
  const returned = { ...bottle(3), kind: 'empty' }
  add(103, 'sale_back', returned)
  const id = add(104, 'load', bottle(4))
  add(105, 'unload', returned)
  const receipt = () => h.run('A', 'cargoReceipt', { vehicleId: 'A', id, includeInventory: true })
  assert.deepEqual((await receipt()).data.onboardBottles, [returned, bottle(4)])
  records.splice(50, 1)
  assert.equal((await receipt()).code, 409)
})

test('overlapping cars and repeated identical submits yield a single owner and movement', async () => {
  const h = fixture()
  const a = h.packet('A', 'load', 0, 1, 2), b = h.packet('B', 'load', 0, 1, 3)
  const [ra, rb, ra2] = await Promise.all([h.save(a), h.save(b), h.save(a)])
  assert.equal(ra.code, ra2.code)
  assert.deepEqual([ra.code, rb.code].sort(), [0, 422])
  const winner = ra.code === 0 ? a : b
  assert.deepEqual((await h.board(winner.vehicleId)).bottles, winner.bottles)
  assert.equal(h.table(batches).filter(row => row.revision).length, 1)
  assert.equal(h.table(claims).length, 2)
  assert.ok(h.table(claims).every(row => row.vehicleId === winner.vehicleId))
})

test('an existing vehicle head serializes overlapping disjoint batches, even when both saw the same revision', async () => {
  const h = fixture()
  await h.save(h.packet('A', 'load', 0, 1))
  const start = h.db.startTransaction
  let arrivals = 0, release
  const barrier = new Promise(resolve => { release = resolve })
  h.db.startTransaction = async () => {
    const revision = h.table(heads)[0].revision
    const tx = await start()
    return { ...tx, commit: async () => {
      if (++arrivals === 2) release()
      await barrier
      // Model the provider's write conflict on the same existing head document.
      if (revision !== h.table(heads)[0].revision) throw Error('WriteConflict')
      await tx.commit()
    } }
  }
  const results = await Promise.all([2, 3].map(n => h.save(h.packet('A', 'load', 1, n))))
  assert.deepEqual(results.map(r => r.code).sort(), [0, 422])
  const board = await h.board('A')
  assert.equal(board.bottles.length, 2)
  assert.equal(board.history.length, 2)
  assert.equal(h.table(claims).length, 2)
})

test('wrong-car unload, consecutive load/unload and mixed invalid batches make no partial movements', async () => {
  const h = fixture()
  await h.save(h.packet('B', 'load', 0, 2))
  const refused = h.packet('A', 'load', 0, 1, 2)
  assert.equal((await h.save(refused)).rejected, true)
  assert.equal((await h.save(h.packet('A', 'unload', 0, 2))).code, 422)
  assert.equal((await h.save(h.packet('B', 'load', 1, 2))).code, 422)
  await h.save(h.packet('B', 'unload', 1, 2))
  assert.equal((await h.save(h.packet('B', 'unload', 2, 2))).code, 422)
  assert.equal((await h.save(refused)).rejected, true)
  assert.equal((await h.board('A')).revision, 0)
  assert.equal(h.table(claims).length, 0)
})

test('rollback midway and a lost commit response recover on the original operation; changed payload is refused', async () => {
  const h = fixture(), p = h.packet('A', 'load', 0, 1, 2)
  h.failures.push({ op: 'add', table: claims, when: b => b._id === 'b2' })
  assert.equal((await h.save(p)).code, 503)
  for (const name of [claims, heads, batches]) assert.equal(h.table(name).length, 0)
  assert.equal((await h.run('A', 'cargoResult', p)).code, 404)
  const start = h.db.startTransaction
  h.db.startTransaction = async () => {
    const tx = await start()
    return { ...tx, commit: async () => { await tx.commit(); throw Error('lost reply') } }
  }
  const result = await h.save(p)
  assert.equal(result.code, 0)
  assert.deepEqual((await h.run('A', 'cargoResult', p)).data, result.data)
  assert.equal((await h.save({ ...p, bottles: [bottle(2)] })).code, 409)
  assert.equal((await h.board('A')).history.length, 1)
})

test('auth, vehicle and bottle archives are checked at submission; other vehicles cannot read or print the batch', async () => {
  const h = fixture(), p = h.packet('A', 'load', 0, 1)
  assert.equal((await h.save(p, 'office')).code, 403)
  assert.equal((await h.save(p, 'B')).code, 403)
  assert.equal((await h.run('B', 'cargoBoard', { vehicleId: 'A' })).code, 403)
  const receipt = (await h.save(p)).data
  assert.equal((await h.run('B', 'cargoReceipt', { vehicleId: 'B', id: receipt.id })).code, 404)
  assert.equal((await h.run('B', 'cargoResult', p)).code, 403)
  assert.equal((await h.run('missing', 'cargoBoard', { vehicleId: 'A' })).code, 401)
  h.table('crm_users')[1].mobile_sale_defaults.vehicle_id = 'A'
  assert.equal((await h.save(h.packet('B', 'load', 0, 2))).code, 403)
  h.table('crm_bottles')[1].is_active = false
  assert.equal((await h.save(h.packet('A', 'load', 1, 2))).code, 422)
  h.table('crm_bottles').push({ _id: 'duplicate', bottle_no: '3' })
  assert.equal((await h.save(h.packet('A', 'load', 1, 3))).code, 422)
  assert.equal((await h.save({ ...h.packet('A', 'load', 1, 4), bottles: [{ id: 'b4', no: '5' }] })).code, 422)
  h.table('crm_vehicles')[0].is_active = false
  assert.equal((await h.save(h.packet('A', 'load', 1, 5))).code, 422)
  assert.equal((await h.board('A')).history.length, 1)
})

test('all bottles and immutable history pages remain available past a page and an archive query chunk', async () => {
  const h = fixture(), many = Array.from({ length: 52 }, (_, i) => i + 1)
  assert.equal((await h.save(h.packet('A', 'load', 0, ...many))).code, 0)
  for (let i = 1; i <= 11; i++) assert.equal((await h.save(h.packet('A', 'unload', i, i))).code, 0)
  const first = await h.board('A'), older = await h.board('A', first.history.at(-1).revision)
  assert.equal(first.bottles.length, 41)
  assert.equal(first.history.length, 10)
  assert.equal(first.more, true)
  assert.deepEqual(older.history.map(r => r.revision), [2, 1])
  assert.equal(older.history[1].bottles.length, 52)
  assert.equal(older.more, false)
  h.table(batches).splice(h.table(batches).findIndex(r => r.revision === 12), 1)
  assert.equal((await h.run('office', 'cargoBoard', { vehicleId: 'A' })).code, 503)
})

test('filling a returned bottle still listed on the pilot truck does not unload it', async () => {
  const h = fixture()
  h.table('crm_vehicle_cargo_pilot').push({ _id:'active', vehicleId:'A', revision:1 })
  h.table(claims).push({ _id:'b10', no:'10', vehicleId:'A', kind:'empty', pilotRevision:1 })
  const pilot = require('../uniCloud-alipay/cloudfunctions/crm-filling/vehicleCargoPilotLocal')
  await pilot.guardFilling(h.db, h.db.command, { bottle_no:'10' })
  assert.equal(h.table(claims)[0].vehicleId, 'A')
  assert.equal(h.table(batches).length, 0)
})

test('fleet load receipt uses phone originals and as-of append deltas even with a mixed stored snapshot', async () => {
  const h = fixture(), vehicleId = 'A', driver = 'A'
  h.table('crm_vehicle_cargo_pilot').push({ _id:'fleet-A', vehicleId, changedAt:1 })
  const base = { vehicleId, plate:'车A', actorId:driver }
  const load = { ...base, _id:'1'.repeat(32), revision:2, at:20, direction:'load', bottles:[bottle(2)],
    onboardBottles:[bottle(1),bottle(2)] }
  const laterLoad = { ...base, _id:'2'.repeat(32), revision:3, at:40, direction:'load', bottles:[bottle(4)] }
  h.table(batches).push({ ...base, _id:'office-batch', revision:1, direction:'sale_back', at:5, saleId:'office-sale', bottles:[bottle(1)] },
    load, laterLoad, { ...base, _id:'late-batch', revision:4, direction:'sale_out', at:41, saleId:'pending-at-load', bottles:[bottle(4)] })
  const item = n => ({ bottle_id:'b'+n, bottle_no:String(n), weight_source:'ble_scale' })
  const phone = { _id:'phone', vehicle_id:vehicleId, source:'mobile-sale-v1', created_by:driver,
    mobile_create_operation_key:'op', created_at:10, back_items:[item(3)] }
  const appended = { ...phone, back_items:[item(3),item(5)], pda_append_revision:1 }
  h.table('crm_sale_records').push({ _id:'office-sale',vehicle_id:vehicleId,source:'manual-v4' },
    { ...appended, back_items:[...appended.back_items,item(6)], web_save_operation_key:'edit' },
    { ...phone,_id:'pending-at-load',mobile_create_operation_key:'pending',created_at:39,back_items:[],out_items:[item(4)] },
    { ...phone,_id:'browser',mobile_create_operation_key:'web',back_items:[{ ...item(7),weight_source:'web_ble' }] })
  for (const [id,sale,at] of [['op','phone',10],['pending','pending-at-load',39],['web','browser',10]]) {
    h.table('crm_mobile_sale_operations').push({ _id:id, sale_id:sale, created_by:driver, created_at:at })
  }
  h.table('crm_web_sale_operations').push({ _id:'append',sale_id:'phone',save_action:'appendMobileV1',created_at:30,before:phone,after:appended },
    { _id:'edit',sale_id:'phone',save_action:'updateV2',created_at:35,before:appended,after:h.table('crm_sale_records')[1] })
  const read = id => h.run('A','cargoReceipt',{ vehicleId,id,includeInventory:true })
  for (const [batch, expected] of [[load,['3','2']], [laterLoad,['3','2','5','4']]]) {
    const result = await read(batch._id)
    assert.equal(result.code,0,result.msg)
    assert.deepEqual(result.data.onboardBottles.map(r => r.no),expected)
    assert.equal(result.data.onboardBottles[0].kind,'empty')
  }
  h.table('crm_mobile_sale_operations').shift()
  assert.equal((await read(load._id)).code,409)
})


test('approved sold-bottle release affects only later phone balances and does not replay legacy claim cleanup', async () => {
  const h = fixture(), vehicleId = 'A'
  h.table('crm_vehicle_cargo_pilot').push({ _id:'fleet-A', vehicleId, changedAt:1 })
  const rows = h.table(batches)
  function add(revision, direction, bottles, extra = {}) {
    const id = revision.toString().padStart(32,'0')
    rows.push({ _id:id, revision, at:revision * 10, vehicleId, direction, bottles, phoneStation:true, ...extra })
    return id
  }
  const original = add(1,'load',[bottle(1),bottle(2),bottle(3)])
  add(2,'claim_release',[bottle(2)])
  add(3,'claim_release',[{ ...bottle(1),kind:'full' }],{ receiptCorrection:'release_sold_full' })
  const later = add(4,'load',[bottle(4)])
  for (const [id, expected] of [[original,['1','2','3']], [later,['2','3','4']]]) {
    const result = await h.run('A','cargoReceipt',{ vehicleId,id,includeInventory:true })
    assert.equal(result.code,0,result.msg)
    assert.deepEqual(result.data.onboardBottles.map(b => b.no),expected)
  }
})

test('confirmed station backfill unloads the old empty and reloads the same number as full without rewriting earlier receipts', async () => {
  const h = fixture(), vehicleId = 'A', rows = h.table(batches)
  h.table('crm_vehicle_cargo_pilot').push({ _id:'fleet-A', vehicleId, changedAt:1 })
  function add(revision, direction, bottles, source) {
    const id = String(revision).padStart(32,'0')
    rows.push({ _id:id, vehicleId, revision, at:revision*10, direction, bottles, ...source })
    return id
  }
  const source = { actorId:'approved-station-backfill', receiptCorrection:'confirmed_station_backfill' }
  const empty = { ...bottle(2),kind:'empty' }, full = { ...bottle(2),kind:'full' }
  const first = add(1,'load',[bottle(1),empty],{ phoneStation:true })
  add(2,'unload',[empty],source)
  const last = add(3,'load',[full,bottle(3)],source)
  const read = id => h.run('A','cargoReceipt',{ vehicleId,id,includeInventory:true })
  assert.deepEqual((await read(first)).data.onboardBottles,[bottle(1),empty])
  assert.deepEqual((await read(last)).data.onboardBottles,[bottle(1),full,bottle(3)])
  delete rows[2].receiptCorrection
  assert.equal((await read(last)).code,409)
})

test('receipt-only office posting applies once at its original revision to the approved full bottles', async () => {
  const h = fixture(), vehicleId = 'A', full = n => ({ ...bottle(n),kind:'full' })
  const rows=h.table(batches),saleId='office-sale'
  function add(revision,direction,bottles,extra={}) {
    const id=String(revision).padStart(32,'0')
    rows.push({ _id:id,vehicleId,revision,at:10*revision,direction,bottles,phoneStation:true,...extra })
    return id
  }
  const first=add(1,'load',[full(1),full(2),full(3)])
  const batchId=add(2,'sale_out',[full(1),full(2)],{saleId})
  add(3,'sale_back',[{...bottle(8),kind:'empty'}],{saleId})
  const after=add(4,'load',[full(4)]),reload=add(5,'load',[full(1)])
  const cfg={_id:'fleet-A',vehicleId,changedAt:1,confirmedReceiptOuts:[{revision:2,batchId,saleId,bottleIds:['b1']}]}
  h.table('crm_vehicle_cargo_pilot').push(cfg)
  h.table('crm_sale_records').push({_id:saleId,vehicle_id:vehicleId,source:'manual-v4'})
  const read=id=>h.run('A','cargoReceipt',{vehicleId,id,includeInventory:true})
  for(const [id,want] of [[first,['1','2','3']],[after,['2','3','4']],[reload,['2','3','4','1']]]){
    const r=await read(id)
    assert.equal(r.code,0,r.msg)
    assert.deepEqual(r.data.onboardBottles.map(b=>b.no),want)
  }
  cfg.confirmedReceiptOuts[0].batchId='wrong'
  assert.equal((await read(after)).code,409)
})

test('confirmed office trip replays the four truck stages without replaying other office returns', async () => {
  const h = fixture(), vehicleId = 'A', saleId = 'office-trip', rows = h.table(batches)
  const full = [1,2,3].map(n => ({...bottle(n),kind:'full'}))
  const empty = [4,5,6,7].map(n => ({...bottle(n),kind:'empty'}))
  const add = (revision,direction,bottles) => {
    const _id = String(revision).padStart(32,'0')
    rows.push({_id,vehicleId,revision,at:10*revision,direction,bottles,saleId,actorId:'approved-station-backfill',receiptCorrection:'confirmed_station_backfill'})
    return {revision,batchId:_id,saleId,bottleIds:bottles.map(b=>b.id)}
  }
  add(1,'load',full)
  const out = add(2,'sale_out',full), back = add(3,'sale_back',empty)
  add(4,'unload',empty)
  h.table('crm_sale_records').push({_id:saleId,source:'manual-v4'})
  const fleet={changedAt:1,confirmedReceiptOuts:[out],confirmedReceiptBacks:[back]}
  const {phoneInventory} = require('../uniCloud-alipay/cloudfunctions/crm-vehicle/cargo.js')
  for(const [i,want] of [[1,full],[2,[]],[3,empty],[4,[]]]){
    assert.deepEqual(await phoneInventory(h.db,vehicleId,i,10*i,fleet),want)
  }
  assert.deepEqual(await phoneInventory(h.db,vehicleId,3,30,{...fleet,confirmedReceiptBacks:[]}),[])
  await assert.rejects(phoneInventory(h.db,vehicleId,4,40,{...fleet,confirmedReceiptBacks:[out]}))
})

test('corrected receipt uses the ordinary onboard list and preserves independent receipts', async () => {
  const h = fixture(), vehicleId = 'A', saleId = 'original'
  const row = (rev,direction,bottles,extra={}) => {
    const id = String(rev).padStart(32,'0')
    h.table(batches).push({_id:id, vehicleId, direction, at:10*rev, revision:rev, phoneStation:true, bottles,...extra})
    return id
  }
  const empty = [1,2].map(n=>({...bottle(n),kind:'empty'}))
  const posting = row(1,'sale_back',empty,{saleId})
  const first = row(2,'load',[bottle(3)])
  const adjusted=row(3,'load',[bottle(4)],{receiptUnloadAdjustment:{beforeLoadIds:['b1'],afterLoadIds:['b2']}})
  row(4,'unload',empty)
  const last=row(5,'load',[bottle(1)])
  h.table('crm_vehicle_cargo_pilot').push({_id:'fleet-A',vehicleId,changedAt:1,confirmedReceiptBacks:[{revision:1,batchId:posting,saleId,bottleIds:['b1','b2']}]})
  h.table('crm_sale_records').push({_id:saleId,source:'manual-v4'})
  const receipt=async id=>(await h.run('A','cargoReceipt',{id,vehicleId,includeInventory:true})).data
  assert.deepEqual((await receipt(first)).onboardBottles.map(b=>b.id),['b1','b2','b3'])
  assert.deepEqual((await receipt(adjusted)).onboardBottles.map(b=>b.id),['b3','b4'])
  assert.equal((await receipt(adjusted)).unloadedAfterLoadIds,undefined)
  assert.deepEqual((await receipt(last)).onboardBottles.map(b=>b.id),['b3','b4','b1'])
})

test('reprinting a pre-transfer slip replays both directions on the original vehicle until the transfer time', async () => {
  const { phoneInventory } = require('../uniCloud-alipay/cloudfunctions/crm-vehicle/cargo.js')
  const h = createFakeDb(), vehicleId = 'A'
  const full = { ...bottle(1), kind:'full' }, empty = { ...bottle(2), kind:'empty' }
  const rows = h.table(batches)
  rows.push({ _id:'load', vehicleId, revision:1, at:10, direction:'load', phoneStation:true, bottles:[full] })
  const originalPostings = [
    { _id:'out', vehicleId, revision:2, at:20, direction:'sale_out', saleId:'s', bottles:[full] },
    { _id:'back', vehicleId, revision:3, at:21, direction:'sale_back', saleId:'s', bottles:[empty] }
  ]
  rows.push(...originalPostings.map(r => ({ ...r, direction:'claim_release', saleId:'',
    receiptCorrection:'sale_vehicle_reassigned', correctionId:'transfer', reassignedVehicleId:'B' })))
  h.table('crm_operation_logs').push({ _id:'transfer', action:'confirmed_sale_vehicle_reassignment_and_stocktake',
    created_at:50, detail:{ key:'transfer', originalPostings, originalSaleVehicles:[{ _id:'s', vehicle_id:vehicleId }],
      newPostings:[['out','new-out',1],['back','new-back',2]] } })
  const render = (revision, at) => phoneInventory(h.db,vehicleId,revision,at,{ changedAt:1 })
  assert.deepEqual(await render(1,10),[full])
  assert.deepEqual(await render(2,20),[])
  assert.deepEqual(await render(3,49),[empty])
  assert.deepEqual(await render(3,50),[full])
  originalPostings[0].vehicleId = 'B'
  await assert.rejects(render(3,49), e => e.cargoCode === 409)
})


test('web sale appears in subsequent vehicle receipts and drops off after phone unload', async () => {
  const h = fixture(), vehicleId = 'A', saleId = 'web-trip'
  const entries = [
    ['load', 1, {}],
    ['sale_out', 1, { saleId, saleChannel:'web' }],
    ['sale_back', 2, { saleId, saleChannel:'web' }],
    ['load', 3, {}],
    ['unload', 2, {}]
  ]
  entries.forEach(([direction, n, extra], i) => h.table(batches).push({
    _id:String(i+1), vehicleId, revision:i+1, at:i+1, phoneStation:true, direction,
    bottles:[{ ...bottle(n), kind:direction==='sale_back'||direction==='unload'?'empty':'full' }], ...extra
  }))
  h.table('crm_sale_records').push({ _id:saleId, source:'manual-v4', car_no:'车A' })
  const { phoneInventory } = require('../uniCloud-alipay/cloudfunctions/crm-vehicle/cargo')
  for (const [revision, want] of [[1,['1']], [4,['2','3']], [5,['3']]]) {
    const rows = await phoneInventory(h.db,vehicleId,revision,revision,{changedAt:1})
    assert.deepEqual(rows.map(row=>row.no),want)
  }
})

test('cargoReceipt automatically excludes empty bottles unloaded immediately after load and stops at sales', async () => {
  const h = fixture(), vehicleId = 'A', saleId = 's-auto-unload'
  const add = (rev, direction, list, extra = {}) => {
    const id = String(rev).padStart(32, '0')
    h.table(batches).push({ _id: id, vehicleId, direction, at: 10 * rev, revision: rev, phoneStation: true, bottles: list, ...extra })
    return id
  }
  const e1 = { ...bottle(1), kind: 'empty' }, e2 = { ...bottle(2), kind: 'empty' }
  const f3 = { ...bottle(3), kind: 'full' }, f4 = { ...bottle(4), kind: 'full' }
  add(1, 'sale_back', [e1, e2], { saleId, saleChannel: 'web' })
  const loadRev2 = add(2, 'load', [f3])
  add(3, 'unload', [e1])
  add(4, 'sale_out', [f3], { saleId, saleChannel: 'web' })
  add(5, 'unload', [e2])
  const loadRev6 = add(6, 'load', [f4])
  h.table('crm_vehicle_cargo_pilot').push({ _id: 'fleet-A', vehicleId, changedAt: 1 })
  h.table('crm_sale_records').push({ _id: saleId, source: 'manual-v4', car_no: '车A' })

  // rev 2 后紧跟 rev 3 卸下 e1 -> 仅剔除 e1；rev 5 卸下 e2 发生在 rev 4 销售出库之后 -> 不剔除 e2
  const r2 = (await h.run('A', 'cargoReceipt', { id: loadRev2, vehicleId, includeInventory: true })).data
  assert.deepEqual(r2.onboardBottles.map(b => b.id), ['b1', 'b2', 'b3'])
  assert.deepEqual(r2.unloadedAfterLoadIds, ['b1'])
  // rev 6 车上无空瓶 -> unloadedAfterLoadIds 保持 undefined
  const r6 = (await h.run('A', 'cargoReceipt', { id: loadRev6, vehicleId, includeInventory: true })).data
  assert.deepEqual(r6.onboardBottles.map(b => b.id), ['b4'])
  assert.equal(r6.unloadedAfterLoadIds, undefined)
})

test('station delay after a manual unload and a later unrelated append do not block the next full load',async()=>{
 const h=fixture(),pilot=require('../uniCloud-alipay/cloudfunctions/crm-vehicle/vehicleCargoPilotLocal')
 const prefix=require('node:crypto').createHash('sha256').update('10').digest('hex').slice(0,32)
 h.table('crm_sale_bottle_refs').push({_id:prefix+'a',bottle_no:'10',sale_id:'origin'})
 h.table('crm_sale_records').push({_id:'origin',created_at:9,updated_at:90,pda_append_revision:1,
  out_items:[{bottle_no:'12',added_at:70}],back_items:[{bottle_id:'b10',bottle_no:'10',added_at:10,station_back_weighed_at:90}]})
 h.table('crm_vehicle_cargo_pilot').push({_id:'unload-b10',receivedFrom:'origin',at:20,vehicleId:'A'})
 h.table('crm_bottle_movements').push({_id:'m',type:'fill',source_type:'filling',source_id:'f',bottle_no:'10',event_at:30,created_at:30})
 h.table('crm_fillings').push({_id:'f',record_type:'normal_fill',bottle_no:'10',created_at:30,fill_weight:60})
 const result=await pilot.stationRow(h.db,h.db.command,'load',bottle(10),{_id:'b10'},null,{changedAt:1})
 assert.equal(result.kind,'full')
 assert.equal(result.fillingId,'f')
})
test('station unload replay recognizes deferred returns and removes only the original empty',async()=>{
 const h=fixture(),vehicleId='A',base={vehicleId,plate:'车A',actorId:'A'}
 h.table('crm_vehicle_cargo_pilot').push({_id:'fleet-A',vehicleId,changedAt:1})
 h.table('crm_sale_records').push({_id:'phone',vehicle_id:vehicleId,source:'mobile-sale-v1',created_by:'A',mobile_create_operation_key:'op',
  created_at:10,back_items:[{bottle_id:'b3',bottle_no:'3',weight_source:'deferred_back_scan',deferred_back_weigh:true}]})
 h.table('crm_mobile_sale_operations').push({_id:'op',sale_id:'phone',created_by:'A',created_at:10})
 const id='3'.repeat(32)
 h.table(batches).push({...base,_id:'1'.repeat(32),revision:1,at:20,direction:'load',bottles:[bottle(2)]},
  {...base,_id:'2'.repeat(32),revision:2,at:30,direction:'unload',source:'deferred_back_weigh',phoneStation:true,bottles:[{...bottle(3),kind:'empty',saleId:'phone'}]},
  {...base,_id:id,revision:3,at:40,direction:'load',bottles:[bottle(4)]})
 const res=await h.run('A','cargoReceipt',{vehicleId,id,includeInventory:true})
 assert.equal(res.code,0,res.msg)
 assert.deepEqual(res.data.onboardBottles.map(b=>b.no),['2','4'])
})

test('station filling touches the same archive as deferred weighing only when pending deferred back exists or pilot is active',async()=>{
 const h=fixture(),pilot=require('../uniCloud-alipay/cloudfunctions/crm-filling/vehicleCargoPilotLocal')
 const bottleDoc=()=>h.table('crm_bottles').find(b=>b._id==='b10')
 const initial=bottleDoc().updated_at||0
 await pilot.guardFilling(h.db,h.db.command,{bottle_no:'10'})
 assert.equal(bottleDoc().updated_at||0,initial)
 h.table('crm_bottle_movements').push({_id:'m-def-1',bottle_no:'10',type:'back',deferred_back_weigh:true,created_at:10})
 await pilot.guardFilling(h.db,h.db.command,{bottle_no:'10'})
 const touched=bottleDoc().updated_at||0
 assert.ok(touched>initial)
 h.table('crm_bottle_movements')[0].station_back_weighed_at=20
 await pilot.guardFilling(h.db,h.db.command,{bottle_no:'10'})
 assert.equal(bottleDoc().updated_at||0,touched)
})

test('销售回瓶按业务日识别跨日补录，同日仍拦截重复回瓶', async () => {
  const pilot = require('../uniCloud-alipay/cloudfunctions/crm-sale/vehicleCargoPilotLocal')
  const prefix = require('node:crypto').createHash('sha256').update('12').digest('hex').slice(0, 32)
  for (const sameDay of [false, true]) {
    const h = fixture()
    h.table('crm_vehicle_cargo_pilot').push({ _id:'fleet-A', vehicleId:'A', plate:'车A', changedAt:1, revision:1 })
    h.table('crm_bottles').find(b => b._id === 'b12').current_customer_id = 'next'
    const item = { bottle_no:'12', bottle_id:'b12' }
    const sales = [
      { _id:'out', customer_id:'next', date:'2026-12-14', created_at:10, out_items:[item] },
      { _id:'back', customer_id:sameDay ? 'next' : 'prev', date:sameDay ? '2026-12-14' : '2026-12-13', created_at:20, back_items:[item] }
    ]
    for (const sale of sales) {
      h.table('crm_sale_records').push(sale)
      h.table('crm_sale_bottle_refs').push({ _id:prefix + (sale._id === 'out' ? 'a' : 'b'), bottle_no:'12', sale_id:sale._id })
    }
    const attempt = pilot.applySale(h.db, h.db.command, null, { biz_mode:'bottle', vehicle_id:'A',
      customer_id:'next', date:'2026-12-18', back_items:[item], created_by:'A' }, 'return')
    if (sameDay) await assert.rejects(attempt, /最新正式销售单/)
    else await attempt
    assert.equal(h.table(claims).length, sameDay ? 0 : 1)
    assert.equal((await pilot.recentSaleForBottle(h.db,h.db.command,'12',1)).at,20)
  }
})

test('same-truck empty bottle sold directly to next customer releases truck claim, replays cleanly on receipt, and allows later return', async () => {
  const pilot = require('../uniCloud-alipay/cloudfunctions/crm-sale/vehicleCargoPilotLocal')
  const { phoneInventory } = require('../uniCloud-alipay/cloudfunctions/crm-vehicle/cargo')
  const h = fixture()
  h.table('crm_vehicle_cargo_pilot').push(
    { _id: 'fleet-A', vehicleId: 'A', plate: '车A', changedAt: 1, revision: 1 },
    { _id: 'fleet-B', vehicleId: 'B', plate: '车B', changedAt: 1, revision: 1 }
  )
  const b5 = h.table('crm_bottles').find(b => b._id === 'b5')
  b5.current_customer_id = 'cust-A'
  const item = { bottle_no: '5', bottle_id: 'b5' }

  // 1. 车 A 从客户 A 回瓶 5 -> 5 挂在车 A 车上清单（空瓶）
  await pilot.applySale(h.db, h.db.command, null, {
    biz_mode: 'bottle', vehicle_id: 'A', customer_id: 'cust-A', date: '2026-12-19',
    back_items: [item], created_by: 'A'
  }, 'sale-a-back', null, true)
  h.table('crm_sale_records').push({ _id: 'sale-a-back', source: 'mobile-sale-v1', vehicle_id: 'A' })
  assert.equal(h.table(claims).length, 1)
  assert.equal(h.table(claims)[0].kind, 'empty')
  assert.equal(h.table('crm_vehicle_cargo_heads')[0].bottles.length, 1)

  // 2. 不回站卸车，车 A 直接把 5 送给客户 B -> 自动释放车 A 空瓶占用，不写 unload-<id>
  await pilot.applySale(h.db, h.db.command, null, {
    biz_mode: 'bottle', vehicle_id: 'A', customer_id: 'cust-B', date: '2026-12-19',
    out_items: [item], created_by: 'A'
  }, 'sale-b-out', null, true)
  h.table('crm_sale_records').push({ _id: 'sale-b-out', source: 'mobile-sale-v1', vehicle_id: 'A' })
  assert.equal(h.table(claims).length, 0)
  assert.equal(h.table('crm_vehicle_cargo_heads')[0].bottles.length, 0)
  assert.equal(h.table('crm_vehicle_cargo_pilot').some(d => d._id === 'unload-b5'), false)

  // 3. 装车单重放 phoneInventory 在 rev 2 后车上为 0 瓶（不留幽灵空瓶）
  const invAfterTransfer = await phoneInventory(h.db, 'A', 2, Date.now(), { changedAt: 1 })
  assert.deepEqual(invAfterTransfer, [])

  // 4. 后续由另一辆车 B 从客户 B 正常回瓶 5 -> 顺畅落入车 B 车上清单
  b5.current_customer_id = 'cust-B'
  await pilot.applySale(h.db, h.db.command, null, {
    biz_mode: 'bottle', vehicle_id: 'B', customer_id: 'cust-B', date: '2026-12-20',
    back_items: [item], created_by: 'B'
  }, 'sale-b-back', null, true)
  assert.equal(h.table(claims).length, 1)
  assert.equal(h.table(claims)[0].vehicleId, 'B')
  assert.equal(h.table(claims)[0].kind, 'empty')
})

test('正式车手工卸空保留来源单，重试不重复记账，重瓶不生成卸空标记', async () => {
  const h = fixture()
  h.table(heads).push({ _id: 'A', revision: 3, bottles: [
    { ...bottle(10), kind: 'empty', saleId: 'original' }, { ...bottle(11), kind: 'full' }
  ] })
  for (const id of [10, 11]) h.table(claims).push({ _id: 'b' + id, vehicleId: 'A' })
  const packet = h.packet('A', 'unload', 3, 10, 11)
  const result = await h.save(packet)
  assert.equal(result.code, 0, result.msg)
  assert.deepEqual((await h.save(packet)).data, result.data)
  assert.equal(h.table(claims).length, 0)
  assert.equal(h.table(batches).length, 1)
  const [batch] = h.table(batches)
  assert.equal(batch.bottles[0].saleId, 'original')
  assert.deepEqual(h.table('crm_vehicle_cargo_pilot'), [
    { _id: 'unload-b10', at: batch.at, receivedFrom: 'original', vehicleId: 'A' }
  ])
})
