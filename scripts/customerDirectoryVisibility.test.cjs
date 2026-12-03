'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const crypto = require('node:crypto')
const { makeDb } = require('./lib/accountingTestHarness.cjs')
const cloud = path.resolve(__dirname, '../uniCloud-alipay/cloudfunctions')
const hash = text => crypto.createHash('sha256').update(text).digest('hex')
// Optionally exercise the unchanged production manifest with a local, read-only
// audit file. The default fixtures contain no business identities.
const localRoster = process.env.CRM_TEST_DIRECTORY_IDS
const ids = localRoster ? JSON.parse(fs.readFileSync(localRoster, 'utf8')).map(row => row.id) :
  Array.from({length: 24}, (_, n) => hash('fixture-' + n).slice(0, 24))
const outside = 'ffffffffffffffffffffffff'
const settings = 'crm_customer_directory_settings'
const roles = ['superadmin', 'admin', 'user', 'finance', 'pda_operator', 'safety_inspector']
const perms = Object.fromEntries(['/pages/customer/list','/pages/home-safety-inspection/index','/pages/home-safety-inspection/export','/pages/sale/list',
  '/pages/accounting/reconciliation-center','/pages/bottle/movement','/pages/accounting/voucher-list'].map(p => [p,{view:true}]))

function fixture(extra = {}) {
  const tables = {
    crm_users: roles.map(role => ({ _id:role, token:role, role, page_permissions:perms })),
    crm_customers: [...ids, outside].map((_id,i) => ({_id, name:'测试网点' + String(i).padStart(3,'0'), is_active:true})),
    crm_sale_records: [{_id:'s1',customer_id:ids[0]}, {_id:'s2',customer_id:outside},{_id:'s3',customer_id:ids[0],delivery_customer_id:outside}],
    ...extra
  }
  const db = makeDb(tables, {mutate:true})
  const cache = new Map()
  function load(file) {
    if (cache.has(file)) return cache.get(file)
    const realRequire = createRequire(file)
    let source = fs.readFileSync(file, 'utf8')
    if (!localRoster && file.endsWith('customerDirectoryScopeLocal.js')) {
      source = source.replace(/const ROSTER_DIGEST = '[a-f0-9]{64}'/, "const ROSTER_DIGEST = '" + hash([...ids].sort().join('\n')) + "'")
    }
    const result = { exports:{} }
    const requireLocal = key => {
      if (key === './directoryRosterHashes.json' && !localRoster) return ids.map(hash)
      if (['./customerDirectoryScopeLocal','./customerVisibilityLocal','./directorySettings','./service'].includes(key)) return load(realRequire.resolve(key))
      return realRequire(key)
    }
    vm.runInNewContext(source, { module:result, exports:result.exports, require:requireLocal, uniCloud:{ database:() => db },
      console, Date, Buffer, Set, Map, process, __filename:file, __dirname:path.dirname(file), setTimeout, clearTimeout }, {filename:file})
    cache.set(file, result.exports)
    return result.exports
  }
  const invoke = (service,role,action,data={}) => load(path.join(cloud,service,'index.js')).main({ action, token:role, data }, {})
  const flip = (enabled, expected_version) => invoke('crm-customer','superadmin','setDirectorySettingV1',{enabled,expected_version})
  const read = async (role, callback) => {
    const d = load(path.join(cloud,'crm-customer','customerDirectoryScopeLocal.js'))
    return d.withDirectoryRequest(async event => {
      await d.initialize(db, {role}, event, 'crm-sale')
      return callback(d.customerScopedDb(db))
    })({ action:'listV2',data:{} },{})
  }
  return { tables, db, invoke, flip, read }
}

test('only superadmin can toggle, every other role keeps its page ACL, switching off restores the original roster', async () => {
  const f = fixture()
  const list = async role => f.invoke('crm-customer',role,'listV1',{include_summary:false,pageSize:50})
  const initial = structuredClone(f.tables.crm_customers)
  assert.equal((await list('user')).total,25)
  assert.equal((await f.invoke('crm-customer','superadmin','getDirectorySettingV1')).data.enabled,false)
  for (const role of roles.filter(role => role !== 'superadmin')) {
    assert.equal((await f.invoke('crm-customer',role,'setDirectorySettingV1',{enabled:true,expected_version:0})).code,403)
  }
  assert.equal((await f.flip(true,0)).data.version,1)
  for (const [role,expected] of [['admin',24],['user',24],['pda_operator',25],['finance',25],['superadmin',25]]) {
    const res = await list(role)
    assert.equal(res.code,0,role + ' ' + res.msg)
    assert.equal(res.total,expected,role)
    const detail = await f.invoke('crm-customer',role,'getV1',{id:outside})
    assert.equal(detail.code,expected === 24 ? 404 : 0,role)
  }
  assert.equal((await f.invoke('crm-customer','user','listV1',{keyword:'测试网点024'})).total,0)
  assert.equal((await f.flip(false,0)).code,409)
  assert.equal((await f.flip(false,1)).data.version,2)
  assert.equal((await list('user')).total,25)
  assert.deepEqual(f.tables.crm_customers,initial)
})

test('filtering precedes pagination, counts, projections and exports and stays isolated between simultaneous viewers',async () => {
  const f = fixture({crm_bottle_movements:[{_id:'m1',customer_id:ids[0]},{_id:'m2',customer_id:outside}],
    crm_home_safety_inspections:[{_id:'i1',customer_id:ids[0]},{_id:'i2',customer_id:outside}],
    crm_customer_receipts:[{_id:'r1',customer_id:ids[0]},{_id:'r2',customer_id:outside}]})
  await f.flip(true,0)
  const byRole = await Promise.all(['admin','finance'].map(role => f.read(role,async db => {
    const sales = db.collection('crm_sale_records')
    const count = await sales.where({}).count()
    const second = await sales.orderBy('_id','asc').skip(1).limit(1).field({_id:true}).get()
    return {count:count.total,second:second.data.length,
      movement:(await db.collection('crm_bottle_movements').doc('m2').get()).data.length,
      inspections:(await db.collection('crm_home_safety_inspections').count()).total,
      receipts:(await db.collection('crm_customer_receipts').count()).total}
  })))
  assert.deepEqual(byRole,[{count:1,second:0,movement:0,inspections:1,receipts:1},{count:3,second:1,movement:1,inspections:2,receipts:2}])
})

test('mixed historical export jobs disappear before download and return on switch-off without changing any files', async () => {
  const mixed = {_id:'j2',created_by:'admin',customer_ids:[ids[0],outside],status:'ready',updated_at:5,created_at:5,expires_at:Date.now()+86400000}
  const f = fixture({crm_home_safety_export_jobs:[mixed,{...mixed,_id:'j1',created_at:1,customer_ids:[ids[0]]}]})
  await f.flip(true,0)
  const mine = await f.invoke('crm-home-safety-export','admin','listMineV1',{limit:1})
  assert.equal(mine.code,0,mine.msg)
  assert.equal(mine.data[0]._id,'j1')
  assert.equal((await f.invoke('crm-home-safety-export','admin','getDownloadV1',{job_id:'j2'})).code,404)
  assert.equal(mixed.status,'ready')
  await f.flip(false,1)
  assert.equal((await f.invoke('crm-home-safety-export','admin','listMineV1',{limit:1})).data[0]._id,'j2')
})

test('incomplete roster cannot activate and corrupt settings never return customer data',async () => {
  const f = fixture()
  f.tables.crm_customers.shift()
  await assert.rejects(f.flip(true,0),/名单/)
  assert.equal(f.tables[settings],undefined)
  f.tables[settings]=[{_id:'customer_directory',version:1,enabled:true,allowed_ids:[]}]
  await assert.rejects(f.invoke('crm-customer','user','listV1'),/名单/)
})
