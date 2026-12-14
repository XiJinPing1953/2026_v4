'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { makeDb } = require('./lib/accountingTestHarness.cjs')
const acl = require('../uniCloud-alipay/cloudfunctions/crm-vehicle/pageAclLocal')
const { createCargoService } = require('../uniCloud-alipay/cloudfunctions/crm-vehicle/cargo')
const { createWebCargoBackfillService } = require('../uniCloud-alipay/cloudfunctions/crm-vehicle/cargoWebBackfill')

function fixture() {
  const admin = { _id: 'u-admin', username: 'boss', role: 'superadmin', is_active: true }
  const b001 = { _id: 'u-b001', username: 'B001', nickname: 'B001', role: 'user', is_active: true, page_permissions: { '/pages/sale/edit': { view: true, create: true } } }
  const reader = { _id: 'u-read', username: 'reader', role: 'user', is_active: true, page_permissions: { '/pages/vehicle/dispatch': { view: true, update: false }, '/pages/sale/edit': { view: false, create: false } } }
  const driver = { _id: 'u-drv', username: '24036', role: 'pda_operator', is_active: true, mobile_sale_defaults: { vehicle_id: 'v1', vehicle_no: '冀A24036' } }

  const tables = {
    crm_vehicles: [{ _id: 'v1', plate_no: '冀A24036', is_active: true, updated_at: 100 }],
    crm_vehicle_cargo_pilot: [{ _id: 'fleet-v1', vehicleId: 'v1', plate: '冀A24036', revision: 1, changedAt: 1 }],
    crm_vehicle_cargo_heads: [{ _id: 'v1', revision: 0, bottles: [], pilotHistory: true }],
    crm_vehicle_cargo_bottles: [],
    crm_vehicle_cargo_batches: [],
    crm_bottles: [
      { _id: 'b-300', bottle_no: '300', is_active: true, status: 'in_station', current_customer_id: '' },
      { _id: 'b-301', bottle_no: '301', is_active: true, status: 'in_station', current_customer_id: '' },
      { _id: 'b-at-cust', bottle_no: '400', is_active: true, status: 'at_customer', current_customer_id: 'c1', current_customer_name: '某客户' },
      { _id: 'b-empty', bottle_no: '40', is_active: true, status: 'in_station', current_customer_id: '' }
    ],
    crm_fillings: [
      { _id: 'f-300', bottle_no: '300', date: '2026-12-14', record_type: 'normal_fill', created_at: 5000 }
    ],
    crm_operation_logs: []
  }

  const db = makeDb(tables, { transaction: true, mutate: true, txDocumentObject: true })
  const cargo = createCargoService(db, acl)
  const webBackfill = createWebCargoBackfillService(db, acl)
  return { admin, b001, reader, driver, tables, cargo, webBackfill }
}

test('web cargo backfill enforces permissions, validates filling/customer rules, supports phone reprint and unloads empty bottles atomically', async () => {
  const h = fixture()

  // 1. 权限校验：只读用户与 PDA 司机不可用电脑端补录，B001 与管理员可用
  assert.equal((await h.webBackfill(h.reader, 'cargoWebBackfillPreview', { vehicleId: 'v1', direction: 'load', bottlesText: '300' })).code, 403)
  assert.equal((await h.webBackfill(h.driver, 'cargoWebBackfillPreview', { vehicleId: 'v1', direction: 'load', bottlesText: '300' })).code, 403)

  // 2. 装车核查拦截未灌装瓶 301 与在户瓶 400
  const badPrev = await h.webBackfill(h.b001, 'cargoWebBackfillPreview', { vehicleId: 'v1', direction: 'load', bottlesText: '300、301、400' })
  assert.equal(badPrev.code, 0)
  assert.equal(badPrev.data.canCommit, false)
  assert.equal(badPrev.data.blockReasons.length, 2)

  // 3. 合法装车 300：预览通过 -> 原子提交 -> 幂等重放 -> 手机补打 cargoReceipt(includeInventory: true) 兼容通过
  const okPrev = await h.webBackfill(h.b001, 'cargoWebBackfillPreview', { vehicleId: 'v1', direction: 'load', bottlesText: '300' })
  assert.equal(okPrev.code, 0)
  assert.equal(okPrev.data.canCommit, true)
  assert.equal(okPrev.data.projectedOnboard.full, 1)

  const loadCommit = await h.webBackfill(h.b001, 'cargoWebBackfillSubmit', {
    vehicleId: 'v1', direction: 'load', revision: 0, batchId: 'web-load-batch-001', bottleNos: ['300']
  })
  assert.equal(loadCommit.code, 0, JSON.stringify(loadCommit))
  assert.equal(loadCommit.data.revision, 1)

  // 幂等重放
  const replay = await h.webBackfill(h.b001, 'cargoWebBackfillSubmit', {
    vehicleId: 'v1', direction: 'load', revision: 0, batchId: 'web-load-batch-001', bottleNos: ['300']
  })
  assert.equal(replay.code, 0)
  assert.equal(replay.data.replayed, true)
  assert.equal(h.tables.crm_vehicle_cargo_batches.length, 1)

  // 手机补打装车单回执必须能正确重放电脑端补录批次
  const receipt = await h.cargo(h.b001, 'cargoReceipt', { vehicleId: 'v1', id: loadCommit.data.id, includeInventory: true })
  assert.equal(receipt.code, 0, JSON.stringify(receipt))
  assert.deepEqual(receipt.data.onboardBottles.map(b => b.no), ['300'])

  // 4. 卸车仅允许卸空瓶：尝试卸重瓶 300 必须拦截
  const badUnload = await h.webBackfill(h.admin, 'cargoWebBackfillPreview', { vehicleId: 'v1', direction: 'unload', bottleNos: ['300'] })
  assert.equal(badUnload.code, 0)
  assert.equal(badUnload.data.canCommit, false)
  assert.match(badUnload.data.blockReasons[0], /重瓶/)

  // 5. 模拟车上存在 1 只空瓶 40，一键卸车清零空瓶
  h.tables.crm_vehicle_cargo_heads[0].bottles.push({ id: 'b-empty', no: '40', kind: 'empty' })
  h.tables.crm_vehicle_cargo_bottles.push({ _id: 'b-empty', no: '40', vehicleId: 'v1', kind: 'empty' })
  const unloadCommit = await h.webBackfill(h.admin, 'cargoWebBackfillSubmit', {
    vehicleId: 'v1', direction: 'unload', revision: 1, batchId: 'web-unload-batch-001', bottleNos: ['40']
  })
  assert.equal(unloadCommit.code, 0, JSON.stringify(unloadCommit))
  assert.equal(unloadCommit.data.revision, 2)
  assert.deepEqual(h.tables.crm_vehicle_cargo_heads[0].bottles.map(b => b.no), ['300'])
  assert.equal(h.tables.crm_vehicle_cargo_bottles.length, 1)
})
