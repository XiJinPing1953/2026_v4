const test=require('node:test'), assert=require('node:assert/strict')
const {isInspectionDate,getInspectionReminder}=require('../uniCloud-alipay/cloudfunctions/crm-vehicle/inspection')
const driver={_id:'one',role:'pda_operator',mobile_sale_defaults:{vehicle_id:'car'}}
function data(date='2026-12-29'){
 const log=new Map(), vehicle={plate_no:'冀A38U7G',is_active:true,inspection_due_date:date}
 const db={collection:name=>({doc:id=>({field(){return this},async get(){return {data:name==='crm_vehicles'?[vehicle]:log.has(id)?[log.get(id)]:[]}}}),async add(record){if(log.has(record._id))throw Error('duplicate');log.set(record._id,record)}})}
 const read=(at,device='first-phone-123',user=driver)=>getInspectionReminder(db,user,{vehicle_id:'car',client_id:device},Date.parse(at+'+08:00'))
 return {read,log,vehicle}
}
test('strict date, inclusive tenth day, overdue, renewal and daily account claim',async()=>{
 assert.ok(isInspectionDate('2028-02-29'));for(const x of ['2026-02-29','2026-02-31','2026-9-1',null])assert.equal(isInspectionDate(x),false)
 const x=data()
 assert.equal((await x.read('2026-12-18T23:59:59')).data,null)
 const a=await Promise.all(['first-phone-123','other-phone-123'].map(i=>x.read('2026-12-19T00:00:00',i)))
 assert.equal(a.filter(v=>v.data).length,1);assert.equal(a.find(v=>v.data).data.days,10)
 assert.equal((await x.read('2026-12-20T00:00:00')).data.days,9)
 assert.equal((await x.read('2026-12-29T23:59:59')).data.days,0);assert.equal((await x.read('2026-12-30T00:00:00')).data.days,-1)
 x.vehicle.inspection_due_date='2027-12-29';assert.equal((await x.read('2026-12-30T12:00:00')).data,null)
 assert.equal((await x.read('2027-12-19T00:00:00')).data.days,10)
})
test('ignores unbound, inactive and stale assignment',async()=>{
 const x=data();assert.equal((await x.read('2026-12-19T00:00:00','first-phone-123',{...driver,role:'admin'})).data,null)
 assert.equal((await x.read('2026-12-19T00:00:00','first-phone-123',{...driver,mobile_sale_defaults:{vehicle_id:'other'}})).code,409)
 x.vehicle.is_active=false;assert.equal((await x.read('2026-12-19T00:00:00')).data,null);assert.equal(x.log.size,0)
})
