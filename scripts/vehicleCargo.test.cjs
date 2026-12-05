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
