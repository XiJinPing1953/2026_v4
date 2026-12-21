'use strict'
const test = require('node:test'), assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), { createRequire } = require('node:module')
// Reuse the transaction/fault fixture used by the mobile protocol, without executing its tests.
const fixturePath = path.join(__dirname, 'mobileSaleCreate.test.cjs')
const fixture = { require: createRequire(fixturePath), exports: {}, __dirname, process, structuredClone, console, Buffer, setTimeout, clearTimeout }
let fixtureCode = fs.readFileSync(fixturePath, 'utf8').split("test('server capability")[0]
fixtureCode = fixtureCode.replace("input:(operation='mobile-test-0001')", "drain:()=>context.exports.main({},{SOURCE:'timing'}), input:(operation='mobile-test-0001')")
vm.runInNewContext(fixtureCode + '\nexports.harness=harness;', fixture, { filename: fixturePath })
const make = hooks => fixture.exports.harness(hooks)
const input = (h, id = 'web-save-test-0001') => ({ operation_id: id, save_action: 'createV2', payload: { ...h.input().payload, ignore_bottle_flow_warning: true } })
const submit = (h, data = input(h)) => h.invoke('saveWebV1', data, 'admin')
const ops = h => h.tables.crm_web_sale_operations || []
const retryReady = h => { for (const row of ops(h)) { row.next_retry_at = 0; row.lease_until = 0 } }

test('real web handler atomically saves source/receipt, completes effects and repeats without any second write', async () => {
  const h = make(), r = await submit(h)
  assert.equal(r.code, 0, JSON.stringify(r)); assert.equal(r.data.source_saved, true)
  assert.equal(r.data.processing_state, 'complete', JSON.stringify(ops(h)))
  assert.equal(h.tables.crm_sale_records.length, 1); assert.equal(ops(h).length, 1)
  assert.equal(h.tables.crm_vouchers.length, 1); assert.equal(h.tables.crm_voucher_entries.length, 2)
  const snapshot = JSON.stringify(h.tables), writes = h.writes.length
  assert.equal((await submit(h)).data.sale_id, r.data.sale_id)
  assert.equal(JSON.stringify(h.tables), snapshot); assert.equal(h.writes.length, writes)
})
test('concurrent same-operation requests have one source, one durable receipt and one pipeline', async () => {
  const h = make(), results = await Promise.all([submit(h), submit(h)])
  assert.equal(h.tables.crm_sale_records.length, 1); assert.equal(ops(h).length, 1)
  assert.ok(results.every(r => r.code === 0 || r.data?.source_saved === null))
  assert.equal(h.calls.filter(r => r.data.action === 'enqueueEventV1').length, 1)
})
test('lost source commit acknowledgement is recovered by original operation, never source resubmission', async () => {
  let lost = false
  const h = make({ afterCommit: journal => { if (!lost && journal.some(x => x.name === 'crm_web_sale_operations')) { lost = true; throw Error('lost commit reply') } } })
  const r = await submit(h)
  assert.equal(r.code, 0); assert.equal(h.tables.crm_sale_records.length, 1)
  const calls = h.calls.length
  await submit(h); assert.equal(h.calls.length, calls)
  await h.drain(); assert.equal(ops(h)[0].status, 'complete'); assert.equal(h.tables.crm_sale_records.length, 1)
})
test('failure before commit rolls back both rows, same id safely retries', async () => {
  let fail = true
  const h = make({ txWrite: name => { if (name === 'crm_web_sale_operations' && fail) throw Error('write failed') } })
  const r = await submit(h); assert.equal(r.data.source_saved, null)
  assert.equal(h.tables.crm_sale_records.length, 0); assert.equal(ops(h).length, 0)
  fail = false; assert.equal((await submit(h)).code, 0); assert.equal(h.tables.crm_sale_records.length, 1)
})
test('voucher outage after source commit reports saved, resumes only unfinished steps, and retains historical rows', async () => {
  let fail = true
  const h = make({ read: name => { if (name === 'crm_vouchers' && fail) throw Error('not found collection') } })
  h.tables.crm_sale_records.push({ _id: 'historical', date: '2026-07-01', customer_id: 'unrelated', amount_received: 7 })
  const original = JSON.stringify(h.tables.crm_sale_records[0]), r = await submit(h)
  assert.equal(r.code, 0); assert.equal(r.data.source_saved, true); assert.match(r.data.warning, /凭证同步/)
  const movements = JSON.stringify(h.tables.crm_bottle_movements), calls = h.calls.length
  await submit(h); assert.equal(h.calls.length, calls)
  fail = false; retryReady(h); await h.drain()
  assert.equal(ops(h)[0].status, 'complete'); assert.equal(JSON.stringify(h.tables.crm_bottle_movements), movements)
  assert.equal(JSON.stringify(h.tables.crm_sale_records.find(x => x._id === 'historical')), original)
  assert.equal(h.tables.crm_vouchers.length, 1)
})
test('lost derived checkpoint repeats atomic replacement with stable IDs and balanced entries', async () => {
  let failed = false
  const h = make({ write: (name, patch) => { if (!failed && name === 'crm_web_sale_operations' && patch.completed_steps?.includes('voucher')) { failed = true; throw Error('checkpoint lost') } } })
  await submit(h)
  assert.equal(h.tables.crm_vouchers.length, 1)
  const ids = h.tables.crm_voucher_entries.map(x => x._id).sort()
  retryReady(h); await h.drain()
  assert.equal(ops(h)[0].status, 'complete'); assert.equal(h.tables.crm_vouchers.length, 1)
  assert.equal(JSON.stringify(h.tables.crm_voucher_entries.map(x => x._id).sort()), JSON.stringify(ids))
})
test('different payload under same ID, other actor and insufficient permissions cannot overwrite receipt', async () => {
  const h = make(), data = input(h); await submit(h, data)
  const before = JSON.stringify(h.tables)
  data.payload.base.unitPrice = 9
  assert.equal((await submit(h, data)).code, 409)
  assert.equal((await h.invoke('getWebSaveResultV1', { operation_id: data.operation_id }, 'operator')).code, 403)
  assert.equal((await h.invoke('saveWebV1', data, 'operator')).code, 403)
  // Denial audit records may be added; source and durable receipt remain unchanged.
  assert.equal(h.tables.crm_sale_records[0].unit_price, 5); assert.equal(ops(h).length, 1)
})
test('stale worker cannot apply effects after source version changes; missing/deleted source never recreates', async () => {
  let fail = true
  const h = make({ read: name => { if (name === 'crm_vouchers' && fail) throw Error('database timeout') } })
  await submit(h); fail = false
  h.tables.crm_sale_records[0].web_save_operation_key = 'newer-operation'
  const vouchers = JSON.stringify(h.tables.crm_vouchers || []); retryReady(h); await h.drain()
  assert.equal(ops(h)[0].status, 'pending'); assert.equal(JSON.stringify(h.tables.crm_vouchers || []), vouchers)
  h.tables.crm_sale_records = []; await submit(h)
  assert.equal(h.tables.crm_sale_records.length, 0)
})
test('new edit waits for pending original effects and source update gets its own atomic receipt', async () => {
  const h = make(); const r = await submit(h)
  const edit = input(h, 'web-save-update-0002'); edit.save_action = 'updateV2'; edit.payload = { recordId: r.data.sale_id, payload: edit.payload, ignore_bottle_flow_warning: true }
  edit.payload.payload.base.remark = 'explicit edit'
  ops(h)[0].status = 'pending'
  assert.equal((await submit(h, edit)).code, 409)
  ops(h)[0].status = 'complete'
  assert.equal((await submit(h, edit)).code, 0)
  assert.equal(h.tables.crm_sale_records.length, 1); assert.equal(ops(h).length, 2)
  const before = JSON.stringify(h.tables); await submit(h, edit); assert.equal(JSON.stringify(h.tables), before)
})
test('a frozen office edit without vehicle ID can save a phone sale with linked cargo', async () => {
  const h = make(), truck = 'vehicle-test'
  const phone = h.input('mobile-with-cargo-001')
  phone.payload.base.vehicleId = truck
  phone.payload.outRows[0].weight_source = 'ble_scale'
  const created = await h.invoke('createMobileV1', phone)
  assert.equal(created.code, 0, JSON.stringify(created))
  const id = created.data.sale_id
  const cargo = { vehicleId: truck, plate: 'TEST', revision: 1, changedAt: 1 }
  h.tables.crm_vehicle_cargo_pilot = [{ _id: 'fleet-' + truck, ...cargo }, { _id: 'sale-' + id, ...cargo }]

  const payload = structuredClone(phone.payload)
  Object.assign(payload.base, { vehicleId: '', remark: '办公室补备注' })
  const edit = { operation_id: 'web-edit-linked-cargo-001', save_action: 'updateV2',
    payload: { recordId: id, payload, ignore_bottle_flow_warning: true } }
  assert.equal((await h.invoke('getWebSaveResultV1', { operation_id: edit.operation_id }, 'admin')).code, 404)
  const result = await submit(h, edit)
  assert.equal(result.code, 0, JSON.stringify(result))
  assert.equal(result.data.sale_id, id)
  assert.equal(h.tables.crm_sale_records[0].vehicle_id, truck)
  assert.equal(h.tables.crm_sale_records[0].remark, payload.base.remark)
  assert.equal((await submit(h, edit)).data.operation_id, edit.operation_id)
  assert.equal(h.tables.crm_sale_records.length, 1)
  assert.equal(ops(h).length, 1)
  assert.equal(h.tables.crm_vehicle_cargo_batches?.length || 0, 0)
})

test('changing the plate on an office edit of a linked phone sale returns a stable rejection', async () => {
  const h = make(), truck = 'vehicle-test'
  const phone = h.input('mobile-with-cargo-002')
  phone.payload.base.vehicleId = truck
  phone.payload.outRows[0].weight_source = 'ble_scale'
  const created = await h.invoke('createMobileV1', phone)
  assert.equal(created.code, 0, JSON.stringify(created))
  const id = created.data.sale_id
  const cargo = { vehicleId: truck, plate: 'TEST', revision: 1, changedAt: 1 }
  h.tables.crm_vehicle_cargo_pilot = [{ _id: 'fleet-' + truck, ...cargo }, { _id: 'sale-' + id, ...cargo }]

  const payload = structuredClone(phone.payload)
  Object.assign(payload.base, { vehicleId: '', carNo: 'OTHER' })
  const edit = { operation_id: 'web-edit-linked-cargo-002', save_action: 'updateV2',
    payload: { recordId: id, payload, ignore_bottle_flow_warning: true } }
  const sourceBefore = structuredClone(h.tables.crm_sale_records[0])
  const result = await submit(h, edit)
  assert.equal(result.code, 409, JSON.stringify(result))
  assert.equal(result.data.source_saved, false)
  assert.match(result.msg, /不能变更车辆/)
  assert.deepEqual(h.tables.crm_sale_records[0], sourceBefore)
  assert.deepEqual(await h.invoke('getWebSaveResultV1', { operation_id: edit.operation_id }, 'admin'), result)
  assert.deepEqual(await submit(h, edit), result)
  await h.drain()
  assert.equal(ops(h).length, 1)
  assert.equal(ops(h)[0].status, 'rejected')
})

test('a fleet cargo rejection on web createV2 returns a stable 409 rejection instead of 503 unknown', async () => {
  const h = make(), truck = 'vehicle-test'
  h.tables.crm_vehicles = [{ _id: truck, plate_no: '冀A24036', is_active: true }]
  h.tables.crm_vehicle_cargo_pilot = [{ _id: 'fleet-' + truck, vehicleId: truck, plate: '冀A24036', revision: 1, changedAt: 1 }]
  h.tables.crm_bottles.push({ _id: 'bottle-back-foreign', bottle_no: '999', tare_weight: 120, is_active: true, current_customer_id: 'other-customer', current_customer_name: '其他客户' })

  const create = {
    operation_id: 'web-create-fleet-rejected-001',
    save_action: 'createV2',
    payload: {
      ignore_bottle_flow_warning: true,
      base: {
        date: '2026-12-13',
        customerId: 'customer-1',
        customerName: '测试客户',
        bizMode: 'bottle',
        priceUnit: 'kg',
        unitPrice: 5,
        carNo: '冀A24036',
        vehicleId: truck
      },
      outRows: [],
      backRows: [{ bottle_no: '999', gross: 130, tare: 120, net: 10 }]
    }
  }
  const result = await submit(h, create)
  assert.equal(result.code, 409, JSON.stringify(result))
  assert.equal(result.data.source_saved, false)
  assert.match(result.msg, /不在本单送达客户名下/)
  assert.equal(h.tables.crm_sale_records.length, 0)
  assert.deepEqual(await h.invoke('getWebSaveResultV1', { operation_id: create.operation_id }, 'admin'), result)
  assert.deepEqual(await submit(h, create), result)
  await h.drain()
  assert.equal(ops(h).length, 1)
  assert.equal(ops(h)[0].status, 'rejected')
})

test('fleet backfill preview and atomic commit handle historically filled returns and reject non-customer returns', async () => {
  const h = make(), truck = 'vehicle-backfill'
  h.tables.crm_vehicles = [{ _id: truck, plate_no: '冀A24036', is_active: true }]
  h.tables.crm_vehicle_cargo_pilot = [{ _id: 'fleet-' + truck, vehicleId: truck, plate: '冀A24036', revision: 1, changedAt: 1, active: true }]
  h.tables.crm_bottles.push(
    { _id: 'b-300', bottle_no: '300', tare_weight: 360, is_active: true, status: 'in_station', current_customer_id: '', current_customer_name: '' },
    { _id: 'b-301', bottle_no: '301', tare_weight: 360, is_active: true, status: 'in_station', current_customer_id: '', current_customer_name: '' },
    { _id: 'b-293', bottle_no: '293', tare_weight: 360, is_active: true, status: 'in_station', current_customer_id: '', current_customer_name: '' },
    { _id: 'b-999', bottle_no: '999', tare_weight: 120, is_active: true, status: 'at_customer', current_customer_id: 'other-customer', current_customer_name: '其他客户' }
  )
  h.tables.crm_vehicle_cargo_heads = [{ _id: truck, revision: 1, bottles: [{ id: 'b-300', no: '300', kind: 'full' }], pilotHistory: true }]
  h.tables.crm_vehicle_cargo_bottles = [{ _id: 'b-300', no: '300', vehicleId: truck, kind: 'full' }]
  h.tables.crm_bottle_movements = [
    { _id: 'mv-1', bottle_no: '293', type: 'out', date: '2026-12-06', customer_id: 'customer-1', customer_name: '测试客户', created_at: 1000 },
    { _id: 'mv-2', bottle_no: '293', type: 'fill', date: '2026-12-14', customer_id: '', customer_name: '', created_at: 2000 }
  ]
  h.tables.crm_bottle_anomalies = [
    { _id: 'anom-293', bottle_no: '293', date: '2026-12-14', anomaly_type: 'missing_back', status: 'open', note: '未回瓶直接灌装' }
  ]

  // 1. 非本客户历史瓶 999：预览阻塞 + 直接提交返回 409 且零写入
  const badPayload = {
    base: { date: '2026-12-13', customerId: 'customer-1', customerName: '测试客户', bizMode: 'bottle', priceUnit: 'kg', unitPrice: 8.5, carNo: '冀A 24036' },
    outRows: [{ bottle_no: '300', gross: 525, tare: 360, net: 165 }],
    backRows: [{ bottle_no: '999', gross: 125, tare: 120, net: 5 }]
  }
  const badPreview = await h.invoke('previewFleetBackfillV1', badPayload, 'admin')
  assert.equal(badPreview.code, 0, JSON.stringify(badPreview))
  assert.equal(badPreview.data.canCommit, false)
  assert.match(badPreview.data.blockReasons[0], /999.*不在本单送达客户名下/)

  const badCommit = await submit(h, {
    operation_id: 'web-backfill-bad-001',
    save_action: 'createV2',
    payload: { ...badPayload, fleet_backfill: { enabled: true, backfill_load: true, auto_unload_back: true } }
  })
  assert.equal(badCommit.code, 409, JSON.stringify(badCommit))
  assert.equal(badCommit.data.source_saved, false)
  assert.equal(h.tables.crm_sale_records.length, 0)
  assert.equal(h.tables.crm_vehicle_cargo_batches?.length || 0, 0)

  // 2. 合法历史补录（300 在车上 + 301 缺装车 + 293 历史上归本客户且已灌装）
  const goodPayload = {
    base: { date: '2026-12-13', customerId: 'customer-1', customerName: '测试客户', bizMode: 'bottle', priceUnit: 'kg', unitPrice: 8.5, carNo: '冀A 24036', paymentMethod: 'on_account', paymentStatus: 'unpaid', amountReceived: 0 },
    outRows: [
      { bottle_no: '300', gross: 525, tare: 360, net: 165 },
      { bottle_no: '301', gross: 500, tare: 360, net: 140 }
    ],
    backRows: [{ bottle_no: '293', gross: 360, tare: 360, net: 0 }]
  }
  const goodPreview = await h.invoke('previewFleetBackfillV1', goodPayload, 'admin')
  assert.equal(goodPreview.code, 0, JSON.stringify(goodPreview))
  assert.equal(goodPreview.data.canCommit, true)
  assert.deepEqual(goodPreview.data.needLoadNos, ['301'])
  assert.equal(goodPreview.data.expectedClosedAnomalies.length, 1)
  assert.equal(goodPreview.data.projectedOnboard.length, 0)

  const committed = await submit(h, {
    operation_id: 'web-backfill-good-001',
    save_action: 'createV2',
    payload: { ...goodPayload, fleet_backfill: { enabled: true, backfill_load: true, auto_unload_back: true } }
  })
  assert.equal(committed.code, 0, JSON.stringify(committed))
  assert.equal(committed.data.source_saved, true)
  assert.equal(h.tables.crm_sale_records.length, 1)
  assert.equal(h.tables.crm_sale_records[0].car_no, '冀A24036')
  assert.equal(h.tables.crm_sale_records[0].vehicle_id, truck)
  assert.deepEqual(h.tables.crm_vehicle_cargo_batches.map(b => b.direction), ['load', 'sale_out', 'sale_back', 'unload'])
  assert.equal(h.tables.crm_vehicle_cargo_heads[0].revision, 5)
  assert.equal(h.tables.crm_vehicle_cargo_heads[0].bottles.length, 0)
  assert.equal(h.tables.crm_vehicle_cargo_bottles.length, 0)
  // 幂等重放不产生第二张单或额外流水
  const replay = await submit(h, {
    operation_id: 'web-backfill-good-001',
    save_action: 'createV2',
    payload: { ...goodPayload, fleet_backfill: { enabled: true, backfill_load: true, auto_unload_back: true } }
  })
  assert.equal(replay.code, 0)
  assert.equal(h.tables.crm_sale_records.length, 1)
  assert.equal(h.tables.crm_vehicle_cargo_batches.length, 4)
})

test('a stored rejection prevents a delayed copy from committing the same edit', async () => {
  let onCommit, resumeCommit
  const enteredCommit = new Promise(resolve => { onCommit = resolve })
  const allowCommit = new Promise(resolve => { resumeCommit = resolve })
  const operationId = 'web-edit-concurrent-rejection'
  const h = make({ beforeCommit: async journal => {
    if (!journal.some(write => write.name === 'crm_web_sale_operations' && write.row.operation_id === operationId)) return
    onCommit()
    await allowCommit
  } })
  const truck = 'vehicle-test', phone = h.input('mobile-cargo-race-001')
  phone.payload.base.vehicleId = truck
  const created = await h.invoke('createMobileV1', phone)
  assert.equal(created.code, 0, JSON.stringify(created))
  const id = created.data.sale_id
  const payload = structuredClone(phone.payload)
  Object.assign(payload.base, { vehicleId: '', carNo: 'OTHER' })
  const edit = { operation_id: operationId, save_action: 'updateV2',
    payload: { recordId: id, payload, ignore_bottle_flow_warning: true } }
  const original = structuredClone(h.tables.crm_sale_records[0])

  const delayed = submit(h, edit)
  await enteredCommit
  let rejection
  try {
    h.tables.crm_vehicle_cargo_pilot = [{ _id: 'sale-' + id, vehicleId: truck, plate: 'TEST', revision: 1, changedAt: 1 }]
    rejection = await submit(h, edit)
    assert.equal(rejection.data.source_saved, false)
    assert.match(rejection.msg, /不能变更车辆/)
  } finally {
    resumeCommit()
  }
  assert.deepEqual(await delayed, rejection)
  assert.deepEqual(h.tables.crm_sale_records[0], original)
  assert.equal(ops(h).length, 1)
})

test('settlement repeat has one source revision and one receipt, without replaying collection or credit calls', async () => {
  const h = make(), created = await submit(h)
  const data = { operation_id: 'web-settlement-0001', save_action: 'updateSettlementV1', payload: {
    recordId: created.data.sale_id, settlement: { paymentStatus: 'partial', paymentMethod: 'cash', amountReceived: 10, roundingAmount: 0, applyOffsetCredit: false, offsetEnabled: false }
  } }
  const result = await submit(h, data)
  assert.equal(result.code, 0, JSON.stringify(result)); assert.equal(result.data.processing_state, 'complete')
  assert.equal(h.tables.crm_sale_records[0].amount_received, 10)
  const snapshot = JSON.stringify(h.tables), calls = h.calls.length
  await submit(h, data)
  assert.equal(JSON.stringify(h.tables), snapshot); assert.equal(h.calls.length, calls)
  assert.equal(h.tables.crm_vouchers.length, 1)
  const logs = h.tables.crm_operation_logs.filter(x => x.action === 'sale_update_settlement_v1')
  assert.equal(logs.length, 1)
})
test('slow successful regulatory enqueue is awaited, not classified as a 1200ms failure', async () => {
  const h = make({ cloud: async request => {
    if (request.data.action === 'enqueueEventV1') await new Promise(resolve => setTimeout(resolve, 1300))
    return { result: { code: 0, data: { job_id: 'test', done: true, status: 'completed', applied_amount: 0, unresolved_count: 0 } } }
  } })
  const result = await submit(h)
  assert.equal(result.code, 0); assert.equal(result.data.processing_state, 'complete'); assert.equal(result.data.warning, '')
  assert.equal(h.calls.filter(x => x.data.action === 'enqueueEventV1').length, 1)
})
test('empty recovery queue does not scan or change historical source or accounting tables', async () => {
  const reads = [], h = make({ read: name => reads.push(name) })
  h.tables.crm_sale_records.push({ _id: 'historical', amount_received: 17 })
  h.tables.crm_vouchers = [{ _id: 'historical-voucher', status: 'posted' }]
  const snapshot = JSON.stringify(h.tables)
  await h.drain()
  assert.equal(JSON.stringify(h.tables), snapshot); assert.equal(h.writes.length, 0)
  assert.deepEqual([...new Set(reads)], ['crm_web_sale_operations', 'crm_sale_delete_tasks'])
})

test('updateV2 preserves authoritative row scan_location for legacy clients, respects managed omissions and clears on car change', async () => {
  const origLoc = { status: 'ok', coordinate_type: 'wgs84', latitude: 31.230416, longitude: 121.473701, accuracy: 12, captured_at: 1792000000000, source: 'pda_bottle_scan' }
  const h = make()
  const baseInput = h.input('mobile-loc-0001')
  baseInput.payload.outRows[0].scan_location = origLoc
  const created = await h.invoke('createMobileV1', baseInput)
  assert.equal(created.code, 0, JSON.stringify(created))
  const saleId = created.data.sale_id
  assert.deepEqual(h.tables.crm_sale_records[0].out_items[0].scan_location, origLoc)

  const editPayload = () => {
    const p = structuredClone(baseInput.payload)
    delete p.outRows[0].scan_location
    p.base.remark = '办公室补备注'
    return p
  }

  // 1. Legacy client (no scan_location_managed) omits scan_location: updateV2 preserves original location on sale and movement
  const legacyRes = await submit(h, {
    operation_id: 'web-upd-legacy-0001',
    save_action: 'updateV2',
    payload: { recordId: saleId, ignore_bottle_flow_warning: true, payload: editPayload() }
  })
  assert.equal(legacyRes.code, 0, JSON.stringify(legacyRes))
  assert.deepEqual(h.tables.crm_sale_records[0].out_items[0].scan_location, origLoc)
  assert.deepEqual(h.tables.crm_bottle_movements[0].scan_location, origLoc)

  // 2. Managed client signals intent to keep row location: server uses authoritative original coordinates, not client-tampered values
  const managedKeepPayload = editPayload()
  managedKeepPayload.outRows[0].scan_location = { ...origLoc, latitude: 1.111111, longitude: 2.222222 }
  const managedKeepRes = await submit(h, {
    operation_id: 'web-upd-keep-0002',
    save_action: 'updateV2',
    payload: { recordId: saleId, ignore_bottle_flow_warning: true, scan_location_managed: true, payload: managedKeepPayload }
  })
  assert.equal(managedKeepRes.code, 0, JSON.stringify(managedKeepRes))
  assert.deepEqual(h.tables.crm_sale_records[0].out_items[0].scan_location, origLoc)
  assert.deepEqual(h.tables.crm_bottle_movements[0].scan_location, origLoc)

  // 3. Managed client omits scan_location (delete+re-add same bottleNo): updateV2 must NOT resurrect old GPS
  const managedDropRes = await submit(h, {
    operation_id: 'web-upd-drop-0003',
    save_action: 'updateV2',
    payload: { recordId: saleId, ignore_bottle_flow_warning: true, scan_location_managed: true, payload: editPayload() }
  })
  assert.equal(managedDropRes.code, 0, JSON.stringify(managedDropRes))
  assert.equal(h.tables.crm_sale_records[0].out_items[0].scan_location, undefined)
  assert.equal(h.tables.crm_bottle_movements[0].scan_location, undefined)

  // 4. Changing carNo drops location even if client carries stale scan_location
  const h2 = make()
  const baseInput2 = h2.input('mobile-loc-0002')
  baseInput2.payload.outRows[0].scan_location = origLoc
  const created2 = await h2.invoke('createMobileV1', baseInput2)
  assert.equal(created2.code, 0)
  const carChangedPayload = structuredClone(baseInput2.payload)
  carChangedPayload.base.carNo = '苏B99999'
  const carRes = await submit(h2, {
    operation_id: 'web-upd-car-0004',
    save_action: 'updateV2',
    payload: { recordId: created2.data.sale_id, ignore_bottle_flow_warning: true, scan_location_managed: true, payload: carChangedPayload }
  })
  assert.equal(carRes.code, 0, JSON.stringify(carRes))
  assert.equal(h2.tables.crm_sale_records[0].out_items[0].scan_location, undefined)
  assert.equal(h2.tables.crm_bottle_movements[0].scan_location, undefined)
})

test('pilot web sale commits the source, truck and receipt once; missing archives are not created on rejection', async () => {
  const h = make(), vehicleId = 'trial-vehicle', plate = 'TEST'
  h.tables.crm_vehicles = [{ _id:vehicleId, plate_no:plate }]
  h.tables.crm_vehicle_cargo_pilot = [{ _id:'active', vehicleId, plate, revision:1, changedAt:Date.now() }]
  const aboard = { id:'bottle-1', no:'B1', kind:'full', fillingId:'fill-1' }
  h.tables.crm_vehicle_cargo_heads = [{ _id:vehicleId, revision:1, bottles:[aboard] }]
  h.tables.crm_vehicle_cargo_bottles = [{ _id:aboard.id, vehicleId, no:aboard.no, kind:'full', pilotRevision:1 }]
  const first = input(h, 'web-pilot-source-0001')
  first.payload.base.vehicleId = vehicleId
  first.payload.base.date = new Date(Date.now()+8*3600000).toISOString().slice(0,10)
  const invalid = structuredClone(first)
  invalid.operation_id = 'web-pilot-invalid-0001'
  invalid.payload.backRows=[{bottle_no:'NO-ARCHIVE',gross:2,tare:2,net:0}]
  const rejected=await submit(h,invalid)
  assert.notEqual(rejected.code,0)
  assert.equal(h.tables.crm_sale_records.length,0)
  assert.equal(h.tables.crm_vehicle_cargo_heads[0].revision,1)
  assert.equal(h.tables.crm_bottles.some(b => b.bottle_no==='NO-ARCHIVE'),false)
  const saved = await submit(h,first)
  assert.equal(saved.code,0,JSON.stringify(saved))
  assert.equal((await submit(h,first)).data.sale_id,saved.data.sale_id)
  assert.equal(h.tables.crm_vehicle_cargo_batches.length,1)
  assert.equal(h.tables.crm_vehicle_cargo_batches[0].direction,'sale_out')
  assert.equal(h.tables.crm_vehicle_cargo_heads[0].bottles.length,0)
  assert.equal(h.tables.crm_vehicle_cargo_bottles.length,0)
})

test('concurrent formal returns for the same customer bottle result in one sale, one empty claim and one movement', async () => {
  const h = make(), vehicleId = 'trial-car', plate = 'TEST'
  h.tables.crm_vehicles = [{ _id:vehicleId, plate_no:plate }]
  h.tables.crm_vehicle_cargo_pilot = [{ _id:'active', vehicleId, plate, revision:1, changedAt:Date.now() }]
  const bottle=h.tables.crm_bottles.find(row=>row._id==='bottle-1')
  Object.assign(bottle,{current_customer_id:'customer-1',status:'at_customer'})
  const attempts=['web-cargo-race-0001','web-cargo-race-0002'].map(id=>{
    const req=input(h,id)
    req.payload.base.vehicleId=vehicleId
    req.payload.base.date=new Date(Date.now()+8*3600000).toISOString().slice(0,10)
    req.payload.backRows=[{...req.payload.outRows[0],gross:2,tare:2,net:0}]
    req.payload.outRows=[]
    req.payload.depositRows=[]
    return req
  })
  const results=await Promise.all(attempts.map(req=>submit(h,req)))
  assert.equal(results.filter(r=>r.code===0).length,1,JSON.stringify(results))
  assert.equal(h.tables.crm_sale_records.length,1)
  assert.equal(h.tables.crm_vehicle_cargo_bottles.length,1)
  assert.equal(h.tables.crm_vehicle_cargo_batches.length,1)
  assert.equal(h.tables.crm_vehicle_cargo_heads[0].revision,1)
  assert.equal(h.tables.crm_vehicle_cargo_heads[0].bottles[0].kind,'empty')
})

test('a different vehicle already returned this bottle on a formal source while customer projection still lags', async () => {
  const h=make(), active='pilot', other='ordinary'
  h.tables.crm_vehicles=[{_id:active,plate_no:'TEST'},{_id:other,plate_no:'OTHER'}]
  h.tables.crm_vehicle_cargo_pilot=[{_id:'active',vehicleId:active,plate:'TEST',revision:1,changedAt:Date.now()-1000}]
  Object.assign(h.tables.crm_bottles[0],{current_customer_id:'customer-1',status:'at_customer'})
  const returned=(id,car,plate)=>{
    const r=input(h,id)
    Object.assign(r.payload.base,{vehicleId:car,carNo:plate,date:new Date(Date.now()+8*3600000).toISOString().slice(0,10)})
    r.payload.backRows=[{...r.payload.outRows[0],gross:2,tare:2,net:0}]
    r.payload.outRows=[];r.payload.depositRows=[]
    return r
  }
  const ordinary=await submit(h,returned('cross-return-old-001',other,'OTHER'))
  assert.equal(ordinary.code,0,JSON.stringify(ordinary))
  // Deliberately delay operational projections after the genuine source committed.
  h.tables.crm_bottle_movements=[]
  Object.assign(h.tables.crm_bottles[0],{current_customer_id:'customer-1',status:'at_customer'})
  const duplicate=await submit(h,returned('cross-return-new-001',active,'TEST'))
  assert.notEqual(duplicate.code,0)
  assert.equal(h.tables.crm_sale_records.length,1)
  assert.equal(h.tables.crm_vehicle_cargo_bottles?.length || 0,0)
})

test('saving or editing an ordinary sale cannot transfer a bottle that only appears in its printed stock list', async () => {
  const h = make()
  const held = { _id: 'other-348', bottle_no: '348', status: 'at_customer', current_customer_id: 'other',
    current_customer_name: 'Other delivery site', updated_at: 123, is_active: true }
  h.tables.crm_bottles.push({ ...held })
  h.tables.crm_sale_records.push({ _id: 'old-sale', date: '2026-08-17', customer_id: 'customer-1',
    delivery_customer_id: 'customer-1', out_items: [{ bottle_no: '348' }], back_items: [] })
  h.tables.crm_bottle_movements = [{ _id: 'latest-out', type: 'out', bottle_no: '348', date: '2026-10-10',
    event_at: 1791586800000, customer_id: 'other', customer_name: 'Other delivery site' }]
  const sale = input(h)
  sale.payload.depositRows = [{ bottle_no: '348' }, { bottle_no: 'UNREGISTERED-SNAPSHOT' }]
  const created = await submit(h, sale)
  assert.equal(created.data.processing_state, 'complete', JSON.stringify(ops(h)))
  const edit = input(h, 'web-stock-edit-0002')
  edit.save_action = 'updateV2'
  edit.payload = { recordId: created.data.sale_id, payload: { ...sale.payload, depositRows: [] } }
  assert.equal((await submit(h, edit)).data.processing_state, 'complete', JSON.stringify(ops(h)))
  assert.deepEqual(h.tables.crm_bottles.find(row => row._id === held._id), held)
  assert.ok(!h.tables.crm_bottles.some(row => row.bottle_no === 'UNREGISTERED-SNAPSHOT'))
})

test('backdated physical sale and a standalone deposit respect later physical movements, including numeric bottle numbers', async () => {
  const h = make()
  const row = h.tables.crm_bottles[0]
  row.bottle_no = '348'
  const futureMs = Date.now() + 30 * 86400000
  const futureDate = new Date(futureMs + 8 * 3600000).toISOString().slice(0, 10)
  const event = { _id: 'later', type: 'out', date: futureDate, event_at: futureMs,
    bottle_no: 348, customer_id: 'other', customer_name: 'Other delivery site' }
  h.tables.crm_bottle_movements = [event]
  const data = input(h)
  data.payload.outRows[0].bottle_no = '348'
  data.payload.depositRows = [{ bottle_no: '348' }]
  assert.equal((await submit(h, data)).data.processing_state, 'complete', JSON.stringify(ops(h)))
  assert.equal(h.tables.crm_bottles[0].current_customer_id, 'other')
  const opening = input(h, 'web-stock-opening-0003')
  opening.payload.outRows = []
  opening.payload.depositRows = [{ bottle_no: '348' }, { bottle_no: 'OPENING' }]
  assert.equal((await submit(h, opening)).data.processing_state, 'complete', JSON.stringify(ops(h)))
  assert.equal(h.tables.crm_bottles[0].current_customer_id, 'other')
  assert.equal(h.tables.crm_bottles.find(row => row.bottle_no === 'OPENING').current_customer_id, 'customer-1')
})

test('guardSaleSource hard-blocks same-day duplicate out bottle to the same customer unless returned in between', async () => {
  const { guardSaleSource } = require('../uniCloud-alipay/cloudfunctions/crm-sale/saleSourceWrite')
  const h = make()
  h.tables.crm_bottles.push({ _id: 'b-155', bottle_no: '155', status: 'at_customer', current_customer_id: 'customer-1', tare_weight: 117 })
  h.tables.crm_sale_records.push({
    _id: 'sale-first-0822',
    date: '2026-12-18',
    biz_mode: 'bottle',
    customer_id: 'customer-1',
    delivery_customer_id: 'customer-1',
    created_at: 1000,
    out_items: [{ bottle_id: 'b-155', bottle_no: '155', net: 70.5 }],
    back_items: []
  })
  // 1. 同日同客户同瓶 155 未回瓶再次出瓶 -> 422 硬拦截
  await assert.rejects(
    () => guardSaleSource(h.db, h.db.command, null, {
      _id: 'sale-dup-0832',
      date: '2026-12-18',
      biz_mode: 'bottle',
      customer_id: 'customer-1',
      delivery_customer_id: 'customer-1',
      out_items: [{ bottle_id: 'b-155', bottle_no: '155', net: 71 }],
      back_items: []
    }),
    err => err.code === 422 && err.cargoCode === 422 && err.message.includes('155') && err.message.includes('不能重复出瓶')
  )
  // 2. 编辑已有单据本身（out_items 未新增 155）-> 允许
  await guardSaleSource(h.db, h.db.command, h.tables.crm_sale_records[0], {
    ...h.tables.crm_sale_records[0],
    remark: '仅改备注'
  })
  // 3. 若当天已回瓶 155 -> 允许再次出瓶
  h.tables.crm_sale_records.push({
    _id: 'sale-return-1000',
    date: '2026-12-18',
    biz_mode: 'bottle',
    customer_id: 'customer-1',
    delivery_customer_id: 'customer-1',
    created_at: 2000,
    out_items: [],
    back_items: [{ bottle_id: 'b-155', bottle_no: '155', net: 1 }]
  })
  await guardSaleSource(h.db, h.db.command, null, {
    _id: 'sale-reout-1100',
    date: '2026-12-18',
    biz_mode: 'bottle',
    customer_id: 'customer-1',
    delivery_customer_id: 'customer-1',
    out_items: [{ bottle_id: 'b-155', bottle_no: '155', net: 71 }],
    back_items: []
  })
})
