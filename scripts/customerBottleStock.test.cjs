'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const stock = require('../uniCloud-alipay/cloudfunctions/crm-sale/customerBottleStockLocal')
const date = '2026-12-03'
const at = hour => Date.parse(date + 'T' + hour + ':00:00+08:00')
const line = bottle_no => ({bottle_no})
const sale = (_id, site, day, fields = {}) => ({_id,date:day,customer_id:'billing',delivery_customer_id:site,...fields})
test('cross-site return clears the former delivery site, old snapshots and later sales cannot affect earlier dates',()=>{
  const rows = [sale('one','A','2026-08-17',{out_items:[line(348)]}),sale('two','B','2026-08-24',{back_items:[line('348')]}),
    sale('three','C','2026-11-15',{out_items:[line('348')]}),sale('stale','A','2026-11-29',{deposit_rows:[line('348')],out_items:[line('106')]}),
    sale('four','C',date,{back_items:[line(348)],out_items:[line('388')]})]
  const h = stock.buildHistory(rows,[])
  for(const [day,site,expected] of [['2026-08-17','A',['348']],['2026-08-24','A',[]],['2026-11-15','C',['348']],['2026-11-29','A',['106']],[date,'C',['388']]]) assert.deepEqual(stock.snapshot(h,{date:day,site}).bottles,expected)
  assert.deepEqual(stock.snapshot(stock.buildHistory(rows.slice(0,3),[]),{site:'C',date}).bottles,['348'])
})
test('same-day filling, actual outgoing and linked agent departure retain the actual delivery site at sale cutoff',()=>{
  const rows=[sale('out','A',date,{created_at:at('12'),out_items:[line('83')]}),sale('return','B',date,{created_at:at('18'),back_items:[line('83')]}),
    sale('agent','Z',date,{agent_sale_items:[{bottle_no:'Z001',filling_record_id:'f2'}]})]
  const h=stock.buildHistory(rows,[{_id:'f',bottle_no:'83',date,ended_at:at('10')},{_id:'f2',bottle_no:'Z001',date}])
  assert.deepEqual(stock.snapshot(h,stock.pointForSale(rows[0])),{bottles:['83'],pending:[]})
  assert.deepEqual(stock.snapshot(h,{date,site:'A'}).bottles,[])
  assert.deepEqual(stock.snapshot(h,{date,site:'Z'}).bottles,['Z001'])
})
test('uncertain same-date order is visible, a dated manual count only settles dates at or after that count',()=>{
  const h=stock.buildHistory([sale('old','X','2026-10-01',{out_items:[line('335')],back_items:[line('335')]})],[],
    [{_id:'count',bottle_no:'335',customer_id:'X',date:'2026-11-01'}])
  assert.deepEqual(stock.snapshot(h,{site:'X',date:'2026-10-01'}),{bottles:[],pending:['335']})
  assert.deepEqual(stock.snapshot(h,{site:'X',date}),{bottles:['335'],pending:[]})
})
test('explicit opening does not reassign another site’s physically delivered bottle; disabled inspection preserves custody',()=>{
  const h=stock.buildHistory([sale('o','A','2026-10-01',{out_items:[line('3')]}),sale('later','B',date,{deposit_rows:[line('3'),line('4')]})],[])
  assert.deepEqual(stock.snapshot(h,{date,site:'B'}).bottles,['4'])
  assert.deepEqual(stock.currentBySite([{bottle_no:'Y2',current_customer_id:'A',status:'at_customer',is_active:false}]).get('A').bottles,['Y2'])
})
