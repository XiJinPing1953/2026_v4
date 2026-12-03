'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const { createFakeDb } = require('./fakeCloudDb.cjs')
const { loadHandler } = require('./lib/accountingTestHarness.cjs')
const { receiptPrinterHarness } = require('./lib/receiptPrinterHarness.cjs')

function load(file, names, context = {}) {
  const source = fs.readFileSync(file, 'utf8').replace(/^import .*$/gm, '').replace(/^export /gm, '')
  return vm.runInNewContext(source + '\n;({' + names.join(',') + '})', context)
}
const { writeReceiptText } = load('src/services/pda/receiptPrinter.js', ['writeReceiptText'])
const layout = load('src/services/pda/vehicleCargoPrint.js', ['cargoPrintPages', 'writeCargoPage'], { writeReceiptText })

function fixture() {
  const { db, table } = createFakeDb(), storage = new Map(), requests = []
  const native = receiptPrinterHarness()
  const user = { _id: 'driver', username: '司机', token: 'test', role: 'pda_operator',
    mobile_sale_defaults: { vehicle_id: 'v1', vehicle_no: '示例一号' } }
  table('crm_users').push(user)
  table('crm_vehicles').push({ _id: 'v1', plate_no: '示例一号', is_active: true })
  table('crm_bottles').push({ _id: 'b1', bottle_no: '101' }, { _id: 'b2', bottle_no: '102' })
  const main = loadHandler('crm-vehicle', db)
  const controls = { loseReply: false, storageFails: false, scan: null }
  const uni = {
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => { if (controls.storageFails) throw Error('存储失败'); storage.set(key, value) },
    requireNativePlugin: () => ({})
  }
  const env = { getUser: () => user, getToken: () => user.token, ref: value => ({ value }),
    computed: cb => ({ get value() { return cb() } }), onBeforeUnmount() {}, onAuthIdentityChange: () => () => {},
    setInterval: () => 0, clearInterval() {}, uni, plus: { android: native.android },
    vehicleCargo: async (action, raw, valid) => {
      const data = JSON.parse(JSON.stringify(raw))
      requests.push({ action, data })
      const result = await main({ token: 'test', action, data })
      if (action === 'cargoSubmit' && controls.loseReply) { controls.loseReply = false; throw Error('丢失回执') }
      return valid() ? result : { code: 499 }
    },
    enterBarcodeSession: async ({ onResult }) => { controls.scan = onResult; return { code: 0 } },
    leaveBarcodeSession: async () => {}, resolvePdaBottleByQrCode: controlsResolve,
    findPdaBottleByNo: async value => {
      if (controls.delay) await controls.delay
      const bottle = table('crm_bottles').find(b => b.bottle_no === value)
      return bottle ? { code: 0, data: bottle } : { code: 404, msg: '未匹配完整瓶号' }
    },
    ensurePdaBleRuntimePermission: async () => ({ code: 0 }),
    selectPairedPrinter: async () => ({ address: native.address, name: '测试打印机' }), rememberPrinter() {},
    createLabelPrinterSession: (_, notify) => ({
      connected: true, connect: () => notify({ connected: true }), close() {},
      sendDocument: async writer => writer()
    }), ...layout }
  async function controlsResolve(raw) {
    if (controls.delay) await controls.delay
    const row = table('crm_bottles')[raw === 'other' ? 1 : 0]
    return { code: 0, data: row }
  }
  Object.assign(env, load('src/composables/useVehicleCargoBoard.js', ['useVehicleCargoBoard'], env))
  Object.assign(env, load('src/composables/pda/usePdaSalePrinter.js', ['usePdaReceiptPrinter'], env))
  const { useVehicleCargo } = load('src/composables/pda/useVehicleCargo.js', ['useVehicleCargo'], env)
  const scan = rawText => controls.scan({ rawText })
  return { useVehicleCargo, scan, native, storage, requests, controls, user, table }
}

test('queued QR aliases, distinct bottles and double submit use one batch; auto print and manual reprint use server snapshots', async () => {
  const h = fixture(), page = h.useVehicleCargo('load')
  await page.activate()
  await Promise.all(['registration', 'filling-label'].map(h.scan))
  assert.equal(page.draft.value.bottles.length, 1)
  await page.submit()
  await page.printer.connect()
  await Promise.all(['other', 'other'].map(h.scan))
  assert.deepEqual(Array.from(page.draft.value.bottles, row => row.no), ['102'])
  await Promise.all([page.submit(), page.submit()])
  assert.equal(h.requests.filter(r => r.action === 'cargoSubmit').length, 2)
  assert.equal(h.native.sends.length, 2)
  const receipt = page.board.value.history[0]
  assert.deepEqual(h.requests.find(r => r.action === 'cargoReceipt').data, { id: receipt.id, vehicleId: 'v1', includeInventory: true })
  const lines = h.native.operations.filter(([method]) => method === 'addText').map(([, text]) => text)
  const second = lines.indexOf('新拓能源 车上清单')
  assert.equal(lines[0], '新拓能源 装车单')
  assert.ok(lines.slice(0, second).includes('本次装车 1 瓶'))
  assert.deepEqual(lines.slice(0, second).filter(n => /^\d+$/.test(n)), ['102'])
  assert.ok(lines.slice(second).includes('装车后车上共 2 瓶'))
  assert.deepEqual(lines.slice(second).filter(n => /^\d+$/.test(n)), ['101', '102'])
  await page.deactivate()
  const unload = h.useVehicleCargo('unload')
  await unload.activate()
  await h.scan('other')
  await unload.submit()
  assert.equal(unload.board.value.bottles.length, 1)
  assert.equal(h.native.sends.length, 2)
  await unload.deactivate()
  await page.activate()
  await page.printer.connect()
  await page.printer.print(receipt.id)
  assert.deepEqual(h.native.sends.slice(2), h.native.sends.slice(0, 2))
  // A damaged second slip must not send the first slip on its own.
  h.table('crm_vehicle_cargo_batches').find(row => row._id === receipt.id).onboardBottles = []
  await page.printer.print(receipt.id)
  assert.equal(h.native.sends.length, 4)
  assert.match(page.printer.status.value, /无法打印两联/)
})

test('lost save response survives page restart, recovers the original batch and only reprints on request', async () => {
  const h = fixture(), first = h.useVehicleCargo('load')
  await first.activate()
  await h.scan('qr')
  h.controls.loseReply = true
  await first.submit()
  assert.ok(first.draft.value.pending.operationId)
  await first.deactivate()
  const reopened = h.useVehicleCargo('load')
  await reopened.activate()
  assert.equal(reopened.draft.value.pending, null)
  assert.equal(reopened.draft.value.bottles.length, 0)
  assert.equal(reopened.board.value.history.length, 1)
  assert.deepEqual(h.requests.find(r => r.action === 'cargoSubmit').data, h.requests.find(r => r.action === 'cargoResult').data)
  assert.equal(h.native.sends.length, 0)
  await reopened.printer.connect()
  await reopened.printer.print(reopened.board.value.history[0].id)
  assert.equal(h.native.sends.length, 2)
})

test('failed local freeze, late scan after leaving and account changes cannot submit or print', async () => {
  const h = fixture(), page = h.useVehicleCargo('load')
  await page.activate()
  await h.scan('qr')
  h.controls.storageFails = true
  await page.submit()
  assert.equal(h.requests.filter(r => r.action === 'cargoSubmit').length, 0)
  h.controls.storageFails = false
  let release
  h.controls.delay = new Promise(resolve => { release = resolve })
  const late = h.scan('other')
  await Promise.resolve()
  await page.deactivate(); release(); await late
  assert.equal(page.draft.value.bottles.length, 1)
  await page.activate()
  h.user.mobile_sale_defaults.vehicle_id = 'other-car'
  await page.submit()
  await page.printer.print('other')
  assert.equal(h.requests.filter(r => r.action === 'cargoSubmit').length, 0)
  assert.equal(h.native.sends.length, 0)
})

test('long load slips carry original vehicle, sequence and every bottle through physical receipt commands', () => {
  const receipt = { id: 'original', direction: 'load', revision: 7, at: Date.UTC(2026, 10, 29, 18, 20),
    plate: '示例一号', operator: '司机', bottles: Array.from({ length: 85 }, (_, i) => ({ id: String(i), no: 'C' + i })) }
  const pages = layout.cargoPrintPages(receipt)
  assert.equal(pages.length, 3)
  const h = receiptPrinterHarness()
  for (const page of pages) {
    layout.writeCargoPage(h.android, page, h.address)
    assert.ok(page.commands[1].text.includes('示例一号  第7单'))
    assert.ok(page.commands.every(row => row.y < 1600))
  }
  const rows = h.operations.filter(([method]) => method === 'addText').map(([, text]) => text)
  assert.ok(rows.includes('装车时间 2026-11-30 02:20:00'))
  assert.deepEqual(rows.filter(no => /^C\d+$/.test(no)), receipt.bottles.map(b => b.no))
  assert.throws(() => layout.cargoPrintPages({ ...receipt, direction: 'unload' }), /无法打印/)
  const stock = [{ id: 'old', no: '900', kind: 'full' }, ...receipt.bottles]
  const inventoryPages = layout.cargoPrintPages({ ...receipt, onboardBottles: stock }, '车上清单')
  assert.deepEqual(Array.from(inventoryPages, p => [p.page, p.total, p.commands[0].text]), [
    [1, 3, '新拓能源 车上清单'], [2, 3, '新拓能源 车上清单'], [3, 3, '新拓能源 车上清单']
  ])
  const inventoryLines = Array.from(inventoryPages).flatMap(p => Array.from(p.commands, row => row.text))
  assert.ok(inventoryLines.includes('900（重瓶）'))
  assert.deepEqual(inventoryLines.filter(no => /^C\d+$/.test(no)), receipt.bottles.map(b => b.no))
})

test('manual number and QR share an archive on load and unload; unresolved numbers are never silently submitted', async () => {
  const h = fixture(), page = h.useVehicleCargo('load')
  await page.activate()
  page.manualNo.value = '101'
  await Promise.all([page.addManual(), h.scan('qr')])
  assert.equal(page.draft.value.bottles.length,1)
  assert.equal(page.manualNo.value,'')
  page.manualNo.value = '10'
  await page.addManual()
  await page.submit()
  assert.equal(page.manualNo.value,'10')
  assert.equal(h.requests.filter(r => r.action==='cargoSubmit').length,0)
  page.manualNo.value = ''
  await page.submit()
  await page.deactivate()
  const unload = h.useVehicleCargo('unload')
  await unload.activate()
  unload.manualNo.value = '101'
  await unload.addManual()
  await unload.submit()
  assert.equal(unload.board.value.bottles.length,0)
  assert.equal(unload.board.value.history[0].bottles[0].no,'101')
})

test('an unsubmitted pilot draft must be rescanned if the pilot selection changed', async () => {
  const h=fixture(),page=h.useVehicleCargo('load')
  await page.activate()
  page.board.value.pilotRevision=3
  await h.scan('registration')
  page.board.value.pilotRevision=5
  await page.submit()
  assert.match(page.message.value,/试点车辆已切换/)
  assert.equal(h.requests.filter(r=>r.action==='cargoSubmit').length,0)
  page.remove('b1')
  await h.scan('registration')
  assert.equal(page.draft.value.pilotRevision,5)
})
