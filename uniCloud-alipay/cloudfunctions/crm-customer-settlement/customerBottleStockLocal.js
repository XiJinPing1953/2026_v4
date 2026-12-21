'use strict'

const noOf = value => String(value ?? '').trim().replace(/\s+/g, '').toUpperCase()
const siteOf = sale => String(sale.delivery_customer_id || sale.customer_id || '')
const validNo = no => Boolean(no && !/^(?:0+$|TRUCK-|PDA-TEST)/.test(no))
const dayOf = stamp => new Date(stamp + 8 * 3600000).toISOString().slice(0, 10)
const businessDate = () => dayOf(Date.now())
const saleFields = { date: true, created_at: true, delivery_customer_id: true, customer_id: true,
  delivery_customer_name: true, customer_name: true, out_items: true, back_items: true, agent_sale_items: true, deposit_rows: true }
const fillFields = { date: true, ended_at: true, created_at: true, filling_time: true, bottle_no: true, bottle_id: true }
const OBSERVATION = 'customer_bottle_stock_observed'
const tables = ['crm_sale_records', 'crm_fillings']
const fields = [saleFields, fillFields, {detail:true}]

function range(date, ...times) {
  for (const value of times) {
    const at = Number(value)
    if (Number.isFinite(at) && at > 0 && at < 8640000000000000 - 28800000 && dayOf(at) === date) return [at, at]
  }
  const start = Date.parse(date + 'T00:00:00+08:00')
  return [start, start + 86400000 - 1]
}

function buildHistory(sales, fills, observations = []) {
  const byNo = new Map(), saleById = new Map()
  function add(no, e) {
    no = noOf(no)
    if (!validNo(no) || !/^\d{4}-\d{2}-\d{2}$/.test(e.day)) return
    if (!byNo.has(no)) byNo.set(no, [])
    byNo.get(no).push(e)
  }
  for (const sale of sales) {
    saleById.set(sale._id, sale)
    const owner = siteOf(sale)
    const name = sale.delivery_customer_name || sale.customer_name || ''
    const physical = ['out_items','back_items','agent_sale_items'].some(k => sale[k]?.length)
    for (const [key, kind] of physical ? [['out_items','out'],['back_items','back'],['agent_sale_items','out']] : [['deposit_rows','opening']]) {
      for (const item of sale[key] || []) {
        add(item.bottle_no, { kind, day: sale.date, id: sale._id, owner: kind === 'back' ? '' : owner, name,
          link: item.filling_record_id || '', identity: item.bottle_id || '',
          time: range(sale.date, item.weight_sampled_at, item.scan_location?.captured_at, sale.created_at) })
      }
    }
  }
  for (const f of fills) {
    let time = range(f.date, f.ended_at)
    if (time[0] !== time[1] && String(f.filling_time || '').startsWith(f.date + '-')) {
      const h = Number(String(f.filling_time).slice(11))
      if (Number.isInteger(h) && h >= 0 && h <= 23) {
        time = [time[0] + h * 3600000, time[0] + (h + 1) * 3600000 - 1]
      }
    }
    add(f.bottle_no, { kind: 'fill', id: f._id, day: f.date, owner: '', name: '', identity: f.bottle_id || '', time })
  }
  for (const log of observations) {
    const row = log.detail || log
    add(row.bottle_no, { kind: 'observation', id: log._id, day: row.date, owner: row.customer_id || '',
      name: row.customer_name || '', identity: row.bottle_id || '', time: range(row.date, row.observed_at) })
  }
  for (const events of byNo.values()) events.sort((a,b) => a.day.localeCompare(b.day) || a.time[0] - b.time[0])
  return { byNo, saleById }
}

function before(a,b) {
  if (a.day !== b.day) return a.day < b.day
  if (a.kind === 'fill' && b.link === a.id) return true
  if (b.kind === 'fill' && a.link === b.id) return false
  return a.time[1] < b.time[0]
}

// Keep all plausible last events when original records only specify a business day.
function lastEvents(events, point) {
  let definite = [], possible = [], lastDay = '', hasPhysical = false
  for (const e of events) {
    if (e.day > point.date) break
    if (point.exclude && point.exclude === e.id) continue
    const sameSale = point.id && e.id === point.id
    const cut = point.time
    if (e.day === point.date && !sameSale && cut && e.time[0] > cut[1]) continue
    const uncertain = e.day === point.date && !sameSale && cut && e.time[1] >= cut[0]
    if (e.kind === 'opening' && hasPhysical) continue
    if (e.kind !== 'opening' && !uncertain) hasPhysical = true
    if (uncertain) { possible.push(e); continue }
    if (lastDay !== e.day) {
      if (e.kind !== 'opening' || definite.every(x => x.owner === e.owner)) definite = []
      lastDay = e.day
    }
    definite.push(e)
  }
  if (!definite.length && !possible.length) return []
  const candidates = definite.concat(possible).filter(e => !definite.some(other => e !== other &&
    (e.kind === 'opening' && other.kind !== 'opening' || before(e,other) && (e.kind !== 'opening' || other.kind !== 'opening' || e.owner === other.owner))))
  if (!definite.length && possible.length) candidates.push({owner:'',kind:'unconfirmed'})
  return candidates
}

function snapshot(history, point) {
  const bottles = [], pending = []
  for (const [no, events] of history.byNo) {
    const last = lastEvents(events, point)
    if (!last.some(e => e.owner === point.site)) continue
    if (last.every(e => e.owner === point.site)) bottles.push(no)
    else pending.push(no)
  }
  return { bottles: bottles.sort(), pending: pending.sort() }
}

function pointForSale(sale, exclude = false) {
  return { date: sale.date, site: siteOf(sale), time: range(sale.date, sale.created_at), id: sale._id,
    exclude: exclude ? sale._id : '' }
}

// Validate the cut across both source collections, also when reusing a warm instance.
async function scan(db, table, field, command, prefix = '') {
  let cursor = prefix
  const rows = []
  for (;;) {
    const where = prefix ? command.and([{_id:command.gt(cursor)},{_id:command.lt('stock-observed.')}]) : cursor ? {_id:command.gt(cursor)} : {}
    const page = (await db.collection(table).where(where).field({...field,_id:true}).orderBy('_id','asc').limit(500).get()).data
    if (!Array.isArray(page)) throw Error('存瓶来源读取不完整 ' + table)
    if (!page.length) return rows
    for (const row of page) {
      if (!row._id || row._id <= cursor || (prefix && row.action !== OBSERVATION)) throw Error('存瓶来源标识异常')
      rows.push(row); cursor = row._id
    }
  }
}

async function versionOf(db, command) {
  const observations = await scan(db,'crm_operation_logs',{action:true,detail:true},command,'stock-observed-')
  const signatures = await Promise.all(tables.map(async name => {
    const col = db.collection(name)
    const [n, updated, created] = await Promise.all([col.where({}).count(),
      ...['updated_at','created_at'].map(k => col.where({}).orderBy(k,'desc').field({[k]:true}).limit(1).get())])
    if (!Number.isSafeInteger(n?.total) || n.total < 0 || !Array.isArray(updated?.data) || !Array.isArray(created?.data)) {
      throw Object.assign(new Error('存瓶原单版本待核'), {
        code: 'FINANCIAL_READ_INCOMPLETE', details: { complete: false, reason: 'stock_version_unavailable', source: name }
      })
    }
    return [n.total, updated.data[0]?.updated_at, created.data[0]?.created_at]
  }))
  return {observations,signatures,version:JSON.stringify([signatures,observations])}
}

async function revision(db, command = db.command) { return (await versionOf(db,command)).version }
let cached = null
async function historyFor(db) {
  let cut = await versionOf(db,db.command)
  if (cached?.db === db && cached.version === cut.version) return cached.history
  for (let attempt=0;attempt<2;attempt++) {
    const rows = await Promise.all(tables.map((name,i) => scan(db,name,fields[i],db.command)))
    const next = await versionOf(db,db.command)
    if (cut.version === next.version && rows.every((list,i) => list.length === cut.signatures[i][0])) {
      const history = buildHistory(...rows,cut.observations)
      cached = {db,version:cut.version,history}
      return history
    }
    cut=next
  }
  throw Error('存瓶原单在查询期间有变动，请刷新')
}

async function snapshotsFor(db, readComplete, sales) {
  if (!sales.length) return new Map()
  const history = await historyFor(db, readComplete)
  return new Map(sales.map(row => {
    const source = history.saleById.get(row._id)
    if (!source || siteOf(source) !== siteOf(row) || source.date !== row.date) throw Error('销售单已变化，请刷新存瓶')
    return [row._id, snapshot(history, pointForSale(source))]
  }))
}

function balanceFields(result) {
  return { deposit_balance_count: result.bottles.length, deposit_balance_bottles_preview: result.bottles.slice(0,20),
    deposit_balance_bottles_truncated: result.bottles.length > 20, deposit_pending_bottles: result.pending }
}

function currentBySite(rows) {
  const groups = new Map(), result = new Map()
  for (const row of rows) {
    const no = noOf(row.bottle_no)
    if (!validNo(no) || ['lost','scrapped'].includes(row.status)) continue
    if (!groups.has(no)) groups.set(no,[])
    groups.get(no).push(row)
  }
  for (const [no, docs] of groups) {
    for (const site of new Set(docs.map(d => d.current_customer_id).filter(Boolean))) {
      if (!result.has(site)) result.set(site,{ bottles: [], pending: [] })
      const list = result.get(site)
      if (docs.length === 1 && docs[0].status === 'at_customer') list.bottles.push(no)
      else list.pending.push(no)
    }
  }
  for (const resultRow of result.values()) { resultRow.bottles.sort(); resultRow.pending.sort() }
  return result
}

async function currentArchives(db, readComplete) {
  const read = () => readComplete(db.collection('crm_bottles'), {}, {command:db.command, source:'stock_current',
    field:{bottle_no:true,status:true,is_active:true,current_customer_id:true},pageSize:500})
  try { return await read() } catch (error) {
    if (!['records_changed_during_read','membership_changed'].includes(error.details?.reason)) throw error
    await new Promise(resolve => setTimeout(resolve, 8))
    return read()
  }
}

async function current(db, readComplete) {
  const [rows, history] = await Promise.all([currentArchives(db, readComplete),historyFor(db)])
  const result = currentBySite(rows)
  const today = businessDate()
  const eligible = new Set(rows.filter(row => !['lost','scrapped'].includes(row.status)).map(row => noOf(row.bottle_no)))
  for (const [no, events] of history.byNo) {
    if (!eligible.has(no)) continue
    const last = lastEvents(events, {date:today})
    if (!last.length) continue
    const owners = new Set(last.map(e => e.owner))
    const affected = new Set([...owners].filter(Boolean))
    for (const [site,list] of result) if (list.bottles.includes(no) || list.pending.includes(no)) affected.add(site)
    for (const site of affected) {
      const list = result.get(site) || {bottles:[], pending:[]}
      if (owners.size === 1 && owners.has(site) && list.bottles.includes(no)) continue
      list.bottles = list.bottles.filter(n => n !== no)
      if (!list.pending.includes(no)) list.pending.push(no)
      result.set(site,list)
    }
  }
  for (const list of result.values()) {
    const unsupported = list.bottles.filter(no => !history.byNo.has(no))
    list.bottles = list.bottles.filter(no => history.byNo.has(no))
    list.pending = [...new Set([...list.pending,...unsupported])].sort()
  }
  return result
}

// Reads original documents only for competing movements on the last business day.
// A later explicit customer observation also protects the archive during a backdated edit.
async function clarifyStates(db, states, moves, numbers) {
  const docs = new Map()
  async function original(table, id) {
    const key = table + '/' + id
    if (!docs.has(key)) docs.set(key, db.collection(table).doc(id).get().then(r => Array.isArray(r.data) ? r.data[0] : r.data))
    return docs.get(key)
  }
  if (!numbers.length) return states
  const observed = await scan(db,'crm_operation_logs',{action:true,detail:true},db.command,'stock-observed-')
  const byBottle = new Map()
  for (const record of observed) {
    const no = noOf(record.detail.bottle_no)
    if (!byBottle.has(no) || byBottle.get(no).detail.observed_at < record.detail.observed_at) byBottle.set(no, record)
  }
  for (const no of new Set(numbers.map(noOf))) {
    const events = moves.filter(e => noOf(e.bottle_no) === no && ['out','fill','back'].includes(e.type))
    const date = events.map(e => e.date).sort().pop() || ''
    const latest = events.filter(e => e.date === date)
    const manual = byBottle.get(no)
    const obs = manual && manual.detail.date >= date ? [manual] : []
    if (!obs.length && new Set(latest.map(e => e.type + '/' + (e.customer_id || ''))).size < 2) continue
    const sales = new Map(), fills = new Map()
    let incomplete = false
    for (const e of latest) {
      const records = e.type === 'fill' ? fills : sales
      if (records.has(e.source_id)) continue
      if (!e.source_id) { incomplete = true; break }
      const doc = await original(e.type === 'fill' ? 'crm_fillings' : 'crm_sale_records', e.source_id)
      if (!doc || doc.date !== date) { incomplete = true; break }
      records.set(e.source_id,doc)
    }
    const raw = buildHistory([...sales.values()], [...fills.values()],obs).byNo.get(no) || []
    const final = lastEvents(raw,{date:businessDate()})
    const owners = new Set(final.map(e => e.owner))
    const state = states.get(no) || {}
    if (incomplete || owners.size !== 1 || !final.length) {
      states.set(no,{...state,has_pending_same_day_back_out:true})
      continue
    }
    const e = final[0], type = e.owner ? 'out' : (e.kind === 'back' ? 'back' : 'fill')
    states.set(no,{...state,has_pending_same_day_back_out:false,last_effective_type:type,
      last_effective_event:{type,date:e.day,source_id:e.id,customer_id:e.owner,customer_name:e.name}})
  }
  return states
}

module.exports = { noOf, siteOf, range, businessDate, buildHistory, lastEvents, snapshot, pointForSale, saleFields,
  fillFields, revision, historyFor, snapshotsFor, balanceFields, current, currentBySite, clarifyStates, OBSERVATION }
