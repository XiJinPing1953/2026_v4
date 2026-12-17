'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const {makeDb}=require('./lib/accountingTestHarness.cjs')
const {service,FLEET,NAMES}=require('../uniCloud-alipay/cloudfunctions/crm-user/fleetDispatch')
const acl=require('../uniCloud-alipay/cloudfunctions/crm-user/pageAclLocal')
function fixture(hooks={}) {
  const admin={_id:'admin',username:'boss',role:'superadmin',token:'boss'}
  const editor={_id:'editor',role:'user',token:'editor',page_permissions:{'/pages/vehicle/dispatch':{view:true,update:true}}}
  const tables={crm_users:[admin,editor],crm_vehicles:FLEET.map(([plate_no],i)=>({_id:'v'+i,plate_no,is_active:true})),crm_delivery_men:NAMES.map((name,i)=>({_id:'p'+i,name,is_active:true})),crm_operation_logs:[]}
  const db=makeDb(tables,{transaction:true,mutate:true,txDocumentObject:true,...hooks})
  const run=service(db,acl,({username,nickname,passwordHash,roleTemplate})=>({username,nickname,password_hash:passwordHash,role:roleTemplate,role_template:roleTemplate}),async()=>'fake-testing-hash')
  const board=async()=>{const r=await run(admin,'fleetBoardV1');assert.equal(r.code,0);return r.data}
  const packet=(b,id)=>({batchId:'test-batch-'+id,revision:b.revision,versions:Object.fromEntries(b.rows.map(r=>[r.plate,r.version])),assignments:Object.fromEntries(b.rows.map(r=>[r.plate,r.suggested])),password:'test-only'})
  return {admin,editor,tables,db,run,board,packet}
}
test('known vehicles match their existing dedicated account; create missing accounts without changing the crew',async()=>{
  const h=fixture(),b=await h.board(),p=h.packet(b,'100')
  assert.equal(b.rows.length,5);assert.equal(b.staff.length,9)
  assert.equal((await h.run(h.editor,'fleetProvisionV1',p)).code,403)
  assert.equal((await h.run(h.admin,'fleetProvisionV1',p)).code,0)
  assert.equal((await h.run(h.admin,'fleetProvisionV1',p)).code,0)
  assert.equal(h.tables.crm_users.length,7)
  assert.equal(JSON.stringify(h.tables).includes(p.password),false)
  const ready=await h.board()
  assert.ok(ready.rows.every(r=>r.status==='ready' && !r.assigned[0]))
  const user=h.tables.crm_users.find(u=>u.username==='38u7g')
  Object.assign(user,{username:'dedicated-truck-name',nickname:'车三'})
  Object.assign(user.mobile_sale_defaults,{delivery1_id:'p3',delivery1:NAMES[3],delivery2_id:'p2',delivery2:NAMES[2]})
  assert.equal((await h.board()).rows[3].username,'dedicated-truck-name')
  const plan=h.packet(await h.board(),'101')
  const old=structuredClone(user)
  assert.equal((await h.run(h.admin,'fleetProvisionV1',plan)).code,0)
  assert.deepEqual(h.tables.crm_users.find(u=>u._id===old._id),old)
  assert.equal((await h.run(user,'fleetBoardV1')).code,403)
})
test('swap drivers and move a partner in one revision, reject stale edits, duplicate crew, missing drivers and altered retry',async()=>{
  const h=fixture()
  await h.run(h.admin,'fleetProvisionV1',h.packet(await h.board(),'120'))
  const b=await h.board(), p=h.packet(b,'121')
  const [a,c]=FLEET.map(([plate])=>plate)
  p.assignments[a]=['p1','p8'];p.assignments[c]=['p0','']
  const good=await h.run(h.editor,'fleetSaveV1',p);assert.equal(good.code,0)
  assert.equal((await h.run(h.editor,'fleetResultV1',p)).data.revision,good.data.revision)
  assert.equal((await h.run(h.editor,'fleetSaveV1',p)).code,0)
  const stale=await h.run(h.editor,'fleetSaveV1',{...p,batchId:'another-batch-uuid'})
  assert.equal(stale.code,409);assert.ok(stale.data.changed.includes(a))
  const changed=h.packet(await h.board(),'122');changed.assignments[a][1]='';changed.assignments[c][1]='p8'
  assert.equal((await h.run(h.editor,'fleetSaveV1',changed)).code,0)
  changed.assignments[c][1]='p7';assert.equal((await h.run(h.editor,'fleetSaveV1',changed)).code,409)
  const fresh=h.packet(await h.board(),'123')
  // 没选司机但留着搭档 -> 422 拦截；同人重复 -> 422 拦截
  fresh.assignments[a]=['','p6'];fresh.assignments[c][1]='p2'
  const bad=await h.run(h.editor,'fleetSaveV1',fresh);assert.equal(bad.code,422)
  assert.ok(bad.data.errors[a] && bad.data.errors[c] && bad.data.errors[FLEET[2][0]])
  assert.equal((await h.board()).revision,3)
  // 允许机动车辆司机与搭档同时置空（临时选择），保存后重读保持置空、不再自动回填默认司机
  const standby=h.packet(await h.board(),'124')
  standby.assignments[a]=['','']
  assert.equal((await h.run(h.editor,'fleetSaveV1',standby)).code,0)
  const afterStandby=await h.board()
  const rowA=afterStandby.rows.find(r=>r.plate===a)
  assert.deepEqual(rowA.assigned,['',''])
  assert.deepEqual(rowA.suggested,['',''])
  assert.deepEqual(rowA.cargo,{total:0,full:0,empty:0,revision:0})
})
test('conflicting account, duplicate name and inactive archive are visible; interrupted transaction leaves all vehicles untouched',async()=>{
  const h=fixture({txWrite:(op,table,data)=>{if(table==='crm_users' && data?.username==='19e6t')throw Error('interruption')}})
  const b=await h.board();assert.equal((await h.run(h.admin,'fleetProvisionV1',h.packet(b,'130'))).code,503)
  assert.equal(h.tables.crm_users.length,2);assert.equal((await h.board()).revision,0)
  h.tables.crm_users.push({_id:'unrelated',username:'11mz2',role:'admin',mobile_sale_defaults:{vehicle_no:'其他'}})
  h.tables.crm_delivery_men.push({_id:'duplicate',name:NAMES[1],is_active:true});h.tables.crm_vehicles[2].is_active=false
  const conflict=await h.board();assert.ok(conflict.warnings.length);assert.equal(conflict.rows[0].status,'conflict');assert.equal(conflict.rows[2].status,'conflict')
  assert.equal((await h.run(h.admin,'fleetProvisionV1',h.packet(conflict,'131'))).code,422)
})

test('overlapping dispatch transactions report the winning rows and keep a single crew batch', async () => {
  const h = fixture()
  await h.run(h.admin, 'fleetProvisionV1', h.packet(await h.board(), '140'))
  const initial = await h.board()
  const first = h.packet(initial, '141')
  const second = h.packet(initial, '142')
  const plate = FLEET[0][0]
  first.assignments[plate] = ['p5', 'p8']
  second.assignments[plate] = ['p7', 'p6']

  // Hold both snapshots at commit, modelling the provider's conflict on the shared version document.
  const startTransaction = h.db.startTransaction
  let arrivals = 0, release
  const bothReady = new Promise(resolve => { release = resolve })
  const revision = () => h.tables.crm_operation_logs.find(row => row.action === 'vehicle_dispatch_version').detail.revision
  h.db.startTransaction = async () => {
    const snapshot = revision()
    const tx = await startTransaction()
    return { ...tx, commit: async () => {
      if (++arrivals === 2) release()
      await bothReady
      if (revision() !== snapshot) throw Error('transaction write conflict')
      return tx.commit()
    } }
  }
  const results = await Promise.all([
    h.run(h.admin, 'fleetSaveV1', first),
    h.run(h.editor, 'fleetSaveV1', second)
  ])
  assert.deepEqual(results.map(result => result.code).sort(), [0, 409])
  const conflict = results.find(result => result.code === 409)
  assert.ok(conflict.data.changed.includes(plate))
  const final = await h.board()
  const winner = results[0].code === 0 ? first : second
  assert.equal(final.revision, initial.revision + 1)
  assert.equal(final.history.filter(entry => entry.mode === 'crew').length, 1)
  for (const row of final.rows) assert.deepEqual(row.assigned, winner.assignments[row.plate])
})

test('fleetBoardV1 flags recent 3-day bottle sales missing sale_out and ignores matched or older sales', async () => {
  const h = fixture()
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
  const oldDate = new Date(Date.now() + 8 * 3600000 - 5 * 86400000).toISOString().slice(0, 10)
  h.tables.crm_sale_records = [
    // 今日漏装单（无 sale_out）-> 应命中
    { _id: 's-miss', date: today, biz_mode: 'bottle', car_no: FLEET[1][0], vehicle_id: 'v1', customer_name: '浩诺', out_items: [{ bottle_no: '307' }, { bottle_no: '303' }] },
    // 今日正常已装车出库单 -> 不命中
    { _id: 's-ok', date: today, biz_mode: 'bottle', car_no: FLEET[0][0], vehicle_id: 'v0', customer_name: '正常户', out_items: [{ bottle_no: '101' }] },
    // 5 天前旧漏装单 -> 超出 3 天窗口，不命中
    { _id: 's-old', date: oldDate, biz_mode: 'bottle', car_no: FLEET[2][0], vehicle_id: 'v2', customer_name: '旧客户', out_items: [{ bottle_no: '201' }] }
  ]
  h.tables.crm_vehicle_cargo_batches = [
    { _id: 'b-ok', vehicleId: 'v0', saleId: 's-ok', direction: 'sale_out', bottles: [{ id: 'x', no: '101', kind: 'full' }] }
  ]
  const b = await h.board()
  const row0 = b.rows.find(r => r.plate === FLEET[0][0])
  const row1 = b.rows.find(r => r.plate === FLEET[1][0])
  const row2 = b.rows.find(r => r.plate === FLEET[2][0])
  assert.equal(row0.missingLoads.length, 0)
  assert.equal(row1.missingLoads.length, 1)
  assert.deepEqual(row1.missingLoads[0].missingNos, ['307', '303'])
  assert.equal(row2.missingLoads.length, 0)
})

test('newly added active delivery staff appear in fleetBoardV1 and can be assigned in fleetSaveV1', async () => {
  const h = fixture()
  h.tables.crm_delivery_men.push(
    { _id: 'p-new-active', name: '李增江', is_active: true },
    { _id: 'p-new-inactive', name: '离职人员', is_active: false }
  )
  await h.run(h.admin, 'fleetProvisionV1', h.packet(await h.board(), '150'))
  const b = await h.board()
  assert.ok(b.staff.some(s => s._id === 'p-new-active' && s.name === '李增江'))
  assert.equal(b.staff.some(s => s._id === 'p-new-inactive'), false)
  const p = h.packet(b, '151')
  const plate = FLEET[0][0]
  p.assignments[plate] = ['p-new-active', 'p8']
  const saved = await h.run(h.editor, 'fleetSaveV1', p)
  assert.equal(saved.code, 0, JSON.stringify(saved))
  const after = await h.board()
  const row = after.rows.find(r => r.plate === plate)
  assert.deepEqual(row.assigned, ['p-new-active', 'p8'])
  assert.deepEqual(row.assignedNames, ['李增江', NAMES[8]])
})
