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
const settings = 'crm_directory_settings'
const roles = ['superadmin', 'admin', 'user', 'finance', 'pda_operator', 'safety_inspector']
const perms = Object.fromEntries(['/pages/customer/list','/pages/home-safety-inspection/index','/pages/home-safety-inspection/export','/pages/sale/list','/pages/sale/detail','/pages/home-safety-inspection/detail',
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
    vm.runInNewContext(source, { module:result, exports:result.exports, require:requireLocal, uniCloud:{ database:() => db, getTempFileURL:async () => ({fileList:[{tempFileURL:'https://example.invalid/fixture.zip'}]}) },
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
  assert.equal((await f.flip(false,1)).data.enabled,false)
})

test('sales and inspections resolve ownership on their real detail endpoints', async () => {
  const f = fixture({ crm_home_safety_inspections:[
    {_id:'i1',customer_id:ids[0]}, {_id:'i2',customer_id:outside}] })
  await f.flip(true,0)
  for (const [service,action,inside,hidden] of [
    ['crm-sale','getV2','s1','s2'], ['crm-home-safety-inspection','getV1','i1','i2']
  ]) {
    const get = (role,id) => f.invoke(service,role,action,{id})
    assert.equal((await get('admin',hidden)).code,404)
    assert.equal((await get('admin',inside)).code,0)
    assert.equal((await get('finance',hidden)).code,0)
    assert.equal((await get('pda_operator',hidden)).code,0)
  }
  assert.equal((await f.invoke('crm-sale','user','getV2',{id:'s3'})).code,404)
})

test('both sides of a voucher follow its sale and every posting leg', async () => {
  const f = fixture({crm_vouchers:[{_id:'v1',source:'sale:s1'},{_id:'v2',source:'sale:s2'},{_id:'v3',source:'manual'}],
    crm_voucher_entries:[{_id:'leg1',voucher_id:'v3',aux:{customer_id:ids[0]}},{_id:'leg2',voucher_id:'v3',aux:{customer_id:outside}}]})
  await f.flip(true,0)
  const page = await f.invoke('crm-voucher','admin','listV1',{})
  assert.equal(page.code,0)
  assert.equal(page.total,1)
  assert.equal(page.data[0]._id,'v1')
  assert.equal((await f.invoke('crm-voucher','finance','listV1',{})).total,3)
})

test('reconciliation shows only mapped accounts and its actual XLSX contains only their rows', async () => {
  const company = '测试账套', key = hash(JSON.stringify(company)).slice(0,24), batchId = 'a'.repeat(24), sourceId = 'b'.repeat(24)
  const accounts = ['001','002'].map((code,i) => ({code, name:'测试科目'+i, opening_milli:1000,debit_milli:2000,credit_milli:500,closing_milli:2500}))
  const f = fixture({
    crm_reconciliation_batches:[{_id:batchId,company,accounting:{rows:accounts},customer_inventory:[...ids,outside]}],
    crm_reconciliation_mappings:[{_id:key,company,items:[{crm_customer_id:ids[0],accountant_codes:['001']},{crm_customer_id:outside,accountant_codes:['002']}]}],
    crm_reconciliation_sources:[{_id:sourceId,batch_id:batchId,company,kind:'summary',parsed:{rows:accounts},base64:'original',name:'原始报表.xls'}]
  })
  await f.flip(true,0)
  const batch = await f.invoke('crm-reconciliation','admin','getBatchV1',{batch_id:batchId})
  assert.equal(batch.code,0,batch.msg)
  assert.deepEqual(Array.from(batch.data.accounts,row=>row.code),['001'])
  assert.equal(batch.data.customers.length,24)
  const data = {source_id:sourceId}
  const scoped = await f.invoke('crm-reconciliation','admin','downloadSourceV1',data)
  assert.equal(scoped.code,0,scoped.msg)
  const XLSX = require('../uniCloud-alipay/cloudfunctions/crm-reconciliation/vendor/xlsx')
  const wb = XLSX.read(scoped.data.base64,{type:'base64'})
  assert.deepEqual(wb.SheetNames,['可见客户'])
  const exported = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]],{header:1})
  assert.deepEqual(exported.slice(1),[['001','测试科目0',1,2,0.5,2.5]])
  assert.equal((await f.invoke('crm-reconciliation','finance','downloadSourceV1',data)).data.base64,'original')
})

test('a visibility change in the middle of an unrestricted read invalidates its result', async () => {
  const f = fixture()
  let release, started
  const entered = new Promise(resolve => {started=resolve})
  const pause = new Promise(resolve => {release=resolve})
  const result = f.read('admin', async db => {
    const rows = await db.collection('crm_customers').get()
    started()
    await pause
    return {code:0,data:rows.data}
  })
  await entered
  await f.flip(true,0)
  release()
  assert.equal((await result).code,409)
})

test('the homepage control reads, toggles, reloads after conflicts and indicates saved state', async () => {
  const { JSDOM } = require('jsdom')
  const dom = new JSDOM('<main id="test-home"></main>')
  const domGlobals = ['window','document','SVGElement','Element']
  const previous = domGlobals.map(key => global[key])
  domGlobals.forEach(key => {global[key] = key === 'window' ? dom.window : dom.window[key]})
  let app
  try {
    const { parse, compileScript } = require('@vue/compiler-sfc')
    const { transformSync } = require('esbuild')
    const Vue = require('vue')
    const view = path.resolve(__dirname,'../src/components/domain/dashboard/CustomerDirectorySwitch.vue')
    const source = fs.readFileSync(view,'utf8')
    const script = compileScript(parse(source).descriptor,{id:'directory-control',inlineTemplate:true,
      templateOptions:{compilerOptions:{isCustomElement:tag=>tag==='view'||tag==='text'}}})
    const js = transformSync(script.content,{format:'cjs'}).code
    let server = {enabled:false, version:0}, rejectNext = false
    const requests = []
    const services = {
      getDirectorySetting: async () => ({code:0,data:{...server}}),
      setDirectorySetting: async (enabled,version) => {
        requests.push([enabled,version])
        if (rejectNext) return {code:409,msg:'刷新后重试'}
        server = {enabled,version:version+1}
        return {code:0,data:{...server}}
      }
    }
    const mod = {exports:{}}
    vm.runInNewContext(js,{module:mod,exports:mod.exports,require:key=>key==='vue' ? Vue : services,uni:{showToast(){}},console})
    app = Vue.createApp(mod.exports.default,{activation:1})
    app.mount(document.querySelector('main'))
    const button = () => document.querySelector('button[role="switch"]')
    const flush = () => new Promise(resolve => setImmediate(resolve))
    await flush()
    assert.equal(button().getAttribute('aria-checked'),'false')
    button().click()
    await flush()
    assert.equal(button().getAttribute('aria-checked'),'true')
    rejectNext = true
    button().click()
    await flush()
    assert.equal(button().getAttribute('aria-checked'),'true')
    rejectNext = false
    button().click()
    await flush()
    assert.equal(button().getAttribute('aria-checked'),'false')
    assert.deepEqual(requests,[[true,0],[false,1],[false,1]])
    const home = fs.readFileSync(path.join(path.dirname(view),'DashboardHome.vue'),'utf8')
    assert.match(home,/<CustomerDirectorySwitch v-if="isDirectoryAdmin"/)
    assert.match(home,/isDirectoryAdmin = computed\(\(\) => normalizedRole\.value === 'superadmin' \|\| currentUser\.value\?\.role === 'superadmin'\)/)
  } finally {
    if (app) app.unmount()
    dom.window.close()
    domGlobals.forEach((key,i) => {if (previous[i] === undefined) delete global[key]; else global[key] = previous[i]})
  }
})

test('a ready safety archive verifies each source owner and rejects a reassigned inspection without expiring the file', async () => {
  const job = {_id:'archive-test',created_by:'admin',customer_ids:[ids[0]],status:'ready',zip_file_id:'cloud://fixture',total_count:1,created_at:10,expires_at:Date.now()+86400000}
  const inspection = {_id:'inspection-test',customer_id:ids[0],revision_no:1,updated_at:1}
  const f = fixture({crm_home_safety_export_jobs:[job],crm_home_safety_inspections:[inspection],
    crm_home_safety_export_items:[{_id:'item',job_id:job._id,inspection_id:inspection._id,customer_id:ids[0],status:'generated'}]})
  await f.flip(true,0)
  const download = () => f.invoke('crm-home-safety-export','admin','getDownloadV1',{job_id:job._id})
  assert.equal((await download()).code,0)
  Object.assign(inspection,{customer_id:outside,revision_no:2,updated_at:20})
  assert.equal((await download()).code,409)
  assert.equal(job.status,'ready')
})

test('hiddenRows filters in JS instead of relying on _id nin inside or (Alipay uniCloud regression)', async () => {
  const f = fixture()
  await f.flip(true, 0)
  // Simulate Alipay uniCloud where `_id: nin(stringIds)` inside `or` matches every row
  const originalNin = f.db.command.nin.bind(f.db.command)
  f.db.command.nin = (...args) => {
    const cond = originalNin(...args)
    return { ...cond, __broken_nin: true }
  }
  const origCollection = f.db.collection.bind(f.db)
  f.db.collection = name => {
    const col = origCollection(name)
    if (name !== 'crm_customers') return col
    const origWhere = col.where.bind(col)
    col.where = q => {
      if (JSON.stringify(q).includes('__broken_nin')) return origWhere({})
      return origWhere(q)
    }
    return col
  }
  const list = await f.invoke('crm-customer', 'admin', 'listV1', { include_summary: false, pageSize: 50 })
  assert.equal(list.code, 0, list.msg)
  assert.equal(list.total, 24)
  assert.equal(list.data.length, 24)
  const detail = await f.invoke('crm-customer', 'admin', 'getV1', { _id: ids[0] })
  assert.equal(detail.code, 0, detail.msg)
  assert.equal(detail.data._id, ids[0])
  const hiddenDetail = await f.invoke('crm-customer', 'admin', 'getV1', { _id: outside })
  assert.equal(hiddenDetail.code, 404)
})
