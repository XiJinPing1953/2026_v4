'use strict'
const { createTxDeadlineMs, assertTxWithinBudget } = require('./bottleCycleReplayLocal')

const { hash } = require('./webSaleSave')
const { recentSaleForBottle } = require('./vehicleCargoPilotLocal')
const { applyDeferredBackWeighCycleInTx } = require('./saleBottleCycle')
const { newToken, tokenHash } = require('./mobileSaleEffectsLocal')
const { runStartLossStep } = require('./webStartLossScope')
const { businessTime } = require('./fillingTimeLocal')
const OPS = 'crm_deferred_back_weigh_ops', SALES = 'crm_sale_records'
const HEADS = 'crm_vehicle_cargo_heads', CLAIMS = 'crm_vehicle_cargo_bottles'
const CONTROL = 'crm_vehicle_cargo_pilot', BATCHES = 'crm_vehicle_cargo_batches'
const no = value => String(value ?? '').toUpperCase().replace(/\s+/g, '')
const first = r => Array.isArray(r.data) ? r.data[0] : r.data
const get = async (db, table, id) => first(await db.collection(table).doc(id).get())
const reject = (message, code = 409, error_code = 'BACK_WEIGH_CONFLICT') => { throw Object.assign(Error(message), { code, error_code }) }
const validText = value => typeof value === 'string' && value.trim() && value.length <= 200
async function update(tx, table, id, patch) {
  if ((await tx.collection(table).doc(id).update(patch)).updated !== 1) reject('记录已变化，请刷新核对')
}
async function touch(tx, table, doc) {
  await update(tx, table, doc._id, { updated_at: Math.max(Date.now(), Number(doc.updated_at || 0) + 1) })
}
async function transaction(db, fn) {
  const deadline = createTxDeadlineMs()
  const tx = await db.startTransaction()
  try {
    const result = await fn(tx)
    assertTxWithinBudget(deadline, '延期补称')
    await tx.commit()
    return result
  } catch (error) {
    await tx.rollback().catch(() => {})
    throw error
  }
}

function restoreRows(sale, request, rows, mode) {
  if (request.expected_pda_append_revision !== (sale.pda_append_revision || 0) ||
      request.expected_deferred_back_revision !== (sale.deferred_back_revision || 0) ||
      request.expected_updated_at !== sale.updated_at) return { code:409, msg:'销售单已变化，请刷新后再保存' }
  const invalid = { code:400, msg:'延期回瓶不能在网页增删、换瓶或修改重量，请核对原单' }
  const original = new Map(sale.back_items.map(r => [r.bottle_id, r]))
  if (mode !== 'bottle' || rows.length !== original.size || original.size !== sale.back_items.length) return invalid
  for (const row of rows) {
    const old = original.get(row.bottle_id)
    if (!old?.deferred_back_weigh || no(row.bottle_no) !== no(old.bottle_no) ||
        row.gross !== old.tare || row.tare !== old.tare || row.net !== 0) return invalid
    original.delete(row.bottle_id)
    Object.assign(row, old)
  }
}
function movementFields(row) {
  if (row.station_back_weigh_status !== 'completed') return {}
  return Object.fromEntries(['station_back_gross','station_back_net','station_back_sampled_at','station_back_weighed_at'].map(k => [k,row[k]]))
}
function validateReading(item, row, bottle, now) {
  const tare = Number(bottle?.tare_weight)
  if (!(tare > 0) || tare !== row.tare || row.gross !== tare || row.net !== 0 ||
      no(bottle.bottle_no) !== no(row.bottle_no) || bottle.is_active === false) reject('钢瓶资料或皮重变化，请核对原单')
  const {gross, weight_sampled_at: sampled, scale_stable_seq: seq} = item
  if (item.weight_source !== 'ble_scale' || !validText(item.scale_device_id) || !validText(item.scale_session_id) ||
      !Number.isSafeInteger(seq) || seq < 1 || !Number.isSafeInteger(sampled) ||
      !Number.isFinite(gross) || !Number.isInteger(gross * 2) || gross < tare * 0.5) reject('请重新取稳重，毛重须按 0.5 kg 分度且不低于皮重的 50%',400)
  const boundary = row.added_at || row.sale_created_at
  if (!(boundary > 0 && sampled >= boundary && sampled <= now + 60000)) reject('采样不在本轮回瓶时间内')
  const net = (Math.round(gross * 10) - Math.round(tare * 10)) / 10
  if (item.tare !== tare || item.net !== net) reject('提交的皮重或净重不符',400)
  return net
}

// Date precision cannot prove that an apparent late upload was actually weighed before filling.
async function laterFilling(tx, cmd, number, boundary, sampled) {
  const values = /^\d+$/.test(number) ? [number, Number(number)] : [number]
  const day = new Date(boundary + 28800000).toISOString().slice(0,10)
  const result = await tx.collection('crm_fillings').where(cmd.and([{ bottle_no:cmd.in(values) },
    cmd.or([{ date:cmd.gte(day) }, { created_at:cmd.gte(boundary) }])])).limit(50).get()
  if (!Array.isArray(result.data) || result.data.length >= 50) reject('灌装记录未读全，请人工核对')
  let later = false
  for (const fill of result.data) {
    if (fill.record_type && fill.record_type !== 'normal_fill') continue
    const time = businessTime(fill.filling_time || fill.date)
    if (time && fill.date && new Date(time.start + 28800000).toISOString().slice(0,10) !== fill.date) reject(number + ' 号瓶灌装日期不一致，请核对')
    if (time && time.end < boundary) continue
    if (!time || time.precision === 'day' || time.start <= sampled || !(fill.created_at > sampled) ||
        (fill.ended_at && fill.ended_at <= sampled)) reject(number + ' 号瓶灌装与称重先后不明，请人工核对')
    later = true
  }
  return later
}
async function unload({tx,cmd,sale,row,aboard,removed,now,item}) {
  const id = row.bottle_id, number = no(row.bottle_no), boundary = row.added_at || sale.created_at
  if (await recentSaleForBottle(tx,cmd,number,boundary,sale._id)) reject(number + ' 号瓶已进入下一轮销售')
  const filled = await laterFilling(tx,cmd,number,boundary,item.weight_sampled_at)
  const onboard = aboard.get(id), claim = await get(tx,CLAIMS,id)
  if (!!onboard !== !!claim || (claim && (claim.vehicleId !== sale.vehicle_id || onboard.saleId !== sale._id ||
      onboard.kind !== 'empty' || claim.kind !== 'empty' || no(onboard.no) !== number || no(claim.no) !== number))) reject(number + ' 号瓶车次或占位冲突，请核对')
  if (sale.cargo_tracked_on_create === false && !claim) return 'vehicle_not_tracked'
  if (sale.cargo_tracked_on_create !== true) reject('车辆跟踪资料变化，请核对')
  const key = 'unload-' + id, mark = await get(tx,CONTROL,key)
  if (!claim) {
    if (mark?.at >= boundary && mark.receivedFrom === sale._id && (!mark.vehicleId || mark.vehicleId === sale.vehicle_id)) return 'already_unloaded_for_sale'
    const batches = await tx.collection(BATCHES).where({vehicleId:sale.vehicle_id, direction:'unload', at:cmd.gte(boundary)}).orderBy('at','desc').limit(50).get()
    if (batches.data.some(b => b.bottles?.some(r => r.id === id && r.saleId === sale._id))) return 'already_unloaded_for_sale'
    reject(number + ' 号瓶缺少本次卸车证据')
  }
  if (filled || mark?.at >= boundary) reject(number + ' 号瓶在车记录与灌装或卸车记录冲突')
  if ((await tx.collection(CLAIMS).doc(id).remove()).deleted !== 1) reject('车上清单已变化')
  aboard.delete(id)
  const proof = { at:now, receivedFrom:sale._id, vehicleId:sale.vehicle_id }
  if (mark) await update(tx,CONTROL,key,proof)
  else await tx.collection(CONTROL).add({_id:key,...proof})
  removed.push(onboard)
  return ''
}
function lease(actor) {
  const token = newToken()
  return { token, patch:{ lease_id:newToken().slice(0,32), lease_owner:actor._id, lease_expires_at:Date.now()+90000, side_effect_token_hash:tokenHash(token) } }
}
async function commit(ctx, key, digest) {
  const {db,user,data,isAdmin,hasPagePermission} = ctx
  return transaction(db, async tx => {
    const actor = await get(tx,'crm_users',user._id)
    if (!actor || actor.token !== ctx.token || actor.is_active === false || !hasPagePermission(actor,'/pages/pda/sale-create','create')) reject('无权提交回站称重',403)
    const sale = await get(tx,SALES,data.sale_id)
    if (!sale || await ctx.hidden(sale)) reject('找不到原销售单',404)
    const prior = await get(tx,OPS,key)
    if (prior) return {op:prior}
    const bound = actor.mobile_sale_defaults
    const now = Date.now()
    if (!sale.vehicle_id || !sale.car_no || (!isAdmin(actor) && (bound?.vehicle_id !== sale.vehicle_id || bound.vehicle_no !== sale.car_no ||
        (actor.mobile_sale_pending_vehicle?.apply_by > 0 && actor.mobile_sale_pending_vehicle.apply_by <= now)))) reject('账号绑定车辆已变化',403)
    if (sale.mobile_create_state !== 'completed' || sale.mobile_back_weight_deferred !== true) reject('原单尚未完成或无需回站称重')
    if (sale.web_save_operation_key && (await get(tx,'crm_web_sale_operations',sale.web_save_operation_key))?.status !== 'complete') reject('原单更新处理中，请稍后再试')
    const car = await get(tx,'crm_vehicles',sale.vehicle_id)
    if (!car || car.is_active === false || car.plate_no !== sale.car_no) reject('车辆信息已变化')
    await touch(tx,'crm_users',actor)
    await touch(tx,'crm_vehicles',car)
    const head = await get(tx,HEADS,car._id), aboard = new Map((head?.bottles || []).map(b => [b.id,b]))
    if (head && (!Number.isSafeInteger(head.revision) || aboard.size !== head.bottles?.length)) reject('车上清单异常，请核对')
    const removed = [], samples = new Set(), numbers = [], weighedRows = []
    for (const item of data.items) {
      const matches = sale.back_items.filter(r => r.bottle_id === item.bottle_id && no(r.bottle_no) === no(item.bottle_no))
      const row = matches[0]
      if (matches.length !== 1 || !row.deferred_back_weigh || row.station_back_weigh_status !== 'pending') reject('回瓶不在本单待称清单中，请刷新')
      const bottle = await get(tx,'crm_bottles',row.bottle_id)
      const net = validateReading(item,{...row,sale_created_at:sale.created_at},bottle,now)
      await touch(tx,'crm_bottles',bottle)
      const sample = 'sample-' + hash([item.scale_device_id.trim().toUpperCase(),item.scale_session_id.trim(),item.scale_stable_seq]).slice(0,40)
      if (samples.has(sample) || await get(tx,OPS,sample)) reject('该稳重读数已用过，请重新上秤')
      samples.add(sample)
      await tx.collection(OPS).add({_id:sample,kind:'sample',operation_key:key,created_at:now})
      const note = await unload({tx,cmd:db.command,sale,row,aboard,removed,now,item})
      numbers.push(no(row.bottle_no))
      Object.assign(row, {station_back_weigh_status:'completed',station_back_gross:item.gross,station_back_net:net,
        station_back_sampled_at:item.weight_sampled_at,station_back_weighed_at:now,station_back_weighed_by:actor._id,
        station_back_weighed_by_name:actor.nickname || actor.username || actor._id,station_back_weight_source:'ble_scale',
        station_back_scale_device_id:item.scale_device_id,station_back_scale_session_id:item.scale_session_id,
        station_back_scale_stable_seq:item.scale_stable_seq,station_back_operation_id:data.operation_id,
        station_back_auto_unloaded:!note,station_back_unload_note:note})
      weighedRows.push(row)
    }
    if (removed.length) {
      const revision = head.revision + 1
      await update(tx,HEADS,car._id,{revision,bottles:[...aboard.values()]})
      await tx.collection(BATCHES).add({_id:hash(['deferred',key,revision]).slice(0,32),revision,at:now,vehicleId:car._id,
        plate:car.plate_no,actorId:actor._id,operator:actor.nickname || actor.username || actor._id,source:'deferred_back_weigh',
        phoneStation:true,sourceSaleId:sale._id,direction:'unload',fingerprint:hash(removed),bottles:removed})
    }
    await update(tx,SALES,sale._id,{back_items:sale.back_items,deferred_back_revision:(sale.deferred_back_revision||0)+1,updated_at:Math.max(now,(sale.updated_at||0)+1)})
    const grant = lease(actor)
    const op = {_id:key,kind:'weigh',created_by:actor._id,sale_id:sale._id,sale_date:sale.date,vehicle_id:car._id,
      operation_id:data.operation_id,payload_digest:digest,bottle_nos:numbers.sort(),unloaded_count:removed.length,
      status:'committed',movement_sync_state:'pending',start_loss_sync_state:'pending',start_loss_job_id:'dbw-loss-'+key,
      ...grant.patch,created_at:now,updated_at:now,attempts:0}
    await tx.collection(OPS).add(op)
    await applyDeferredBackWeighCycleInTx(tx, db.command, sale, weighedRows, op, actor, now)
    return {op, grant}
  })
}

function result(op) {
  const states = [op.movement_sync_state, op.start_loss_sync_state]
  const followup = states.includes('manual_review') ? 'manual_review' : states.every(x=>x === 'completed') ? 'completed' : 'processing'
  return {code:0,data:{operation_id:op.operation_id,weigh_saved:true,followup_state:followup,
    count:op.bottle_nos.length,unloaded_count:op.unloaded_count}}
}
async function syncMovements(db, op) {
  await transaction(db, async tx => {
    const receipt = await get(tx,OPS,op._id)
    if (receipt?.lease_id !== op.lease_id || receipt.lease_expires_at <= Date.now()) throw Error('任务已被接管')
    const sale = await get(tx,SALES,op.sale_id)
    for (const number of op.bottle_nos) {
      const row = sale.back_items.find(r => no(r.bottle_no) === number && r.station_back_operation_id === op.operation_id)
      if (!row) throw Error('原单回瓶已变化')
      const found = await tx.collection('crm_bottle_movements').where({source_type:'sale',source_id:sale._id,type:'back',bottle_no:number}).limit(2).get()
      if (found.data.length !== 1) throw Error('回瓶流转尚未唯一匹配')
      await update(tx,'crm_bottle_movements',found.data[0]._id,movementFields(row))
    }
    await update(tx,OPS,op._id,{movement_sync_state:'completed',updated_at:Date.now()})
  })
}
async function follow(ctx, op, grant) {
  const {db, user} = ctx
  if (result(op).data.followup_state !== 'processing') return result(op)
  if (!grant) {
    const claim = await transaction(db, async tx => {
      const current = await get(tx,OPS,op._id)
      if (result(current).data.followup_state !== 'processing' || current.lease_expires_at > Date.now()) return {op:current}
      const next = lease(user)
      await update(tx,OPS,op._id,next.patch)
      return {op:{...current,...next.patch},grant:next}
    })
    if (!claim.grant) return result(claim.op)
    op = claim.op
    grant = claim.grant
  }
  let step = 'movement_sync_state'
  const patch = {lease_id:'',lease_expires_at:0,side_effect_token_hash:'',last_error:''}
  try {
    if (op.movement_sync_state !== 'completed') await syncMovements(db,op)
    patch.movement_sync_state = 'completed'
    step = 'start_loss_sync_state'
    const loss = await runStartLossStep({jobKey:op.start_loss_job_id,bottleNos:op.bottle_nos,dateFrom:op.sale_date,
      deadline:Date.now()+6000,call:async data => (await ctx.call({name:'crm-filling',data:{action:'syncStartLossJobV1',
        token:ctx.token,request_id:ctx.requestId,data,deferred_back_weigh:{key:op._id,lease:op.lease_id,token:grant.token}}})).result})
    patch[step] = loss.completion === 'complete' ? 'completed' : 'manual_review'
  } catch (error) {
    patch.attempts = (op.attempts || 0) + (error.deferral ? 0 : 1)
    patch[step] = error.blocked || patch.attempts >= 5 ? 'manual_review' : 'pending'
    patch.last_error = String(error.message || '关联处理失败').slice(0,180)
  }
  await db.collection(OPS).where({_id:op._id,lease_id:op.lease_id,lease_expires_at:db.command.gt(Date.now())})
    .update({...patch,updated_at:Date.now()})
  return result(await get(db,OPS,op._id))
}
async function run(ctx) {
  const {data,db,user,recover} = ctx
  if (!validText(data.sale_id) || !validText(data.operation_id) || !/^[a-zA-Z0-9_-]{8,100}$/.test(data.operation_id || '') ||
      (!recover && (!Array.isArray(data.items) || !data.items.length || data.items.length>200 || data.items.some(i=>!i?.bottle_id)))) return {code:400,msg:'请核对原单、操作号及称重明细'}
  const owner = recover && ctx.isAdmin(user) && data.created_by ? data.created_by : user._id
  const key = hash([owner,data.sale_id,data.operation_id]).slice(0,24)
  const digest = hash([data.sale_id,data.items])
  try {
    let op = await get(db,OPS,key), grant
    if (op && !recover) {
      const sale = await get(db,SALES,data.sale_id)
      if (!sale || await ctx.hidden(sale)) reject('找不到原销售单',404)
    }
    if (!op && recover) return {code:404,msg:'未查到该操作，请使用原操作号重试',data:{weigh_saved:null}}
    if (!op) {
      try { ({op,grant}=await commit(ctx,key,digest)) }
      catch (error) {
        op = await get(db,OPS,key)
        if (!op) throw error
      }
    }
    if (op.created_by !== owner || op.sale_id !== data.sale_id || op.operation_id !== data.operation_id) reject('操作不匹配',403)
    if (!recover && op.payload_digest !== digest) reject('操作号已用于不同内容',409,'MOBILE_SALE_OPERATION_CONFLICT')
    try { return await follow(ctx,op,grant) } catch (_) { return result(op) }
  } catch (error) {
    if ([400,403,404,409,422].includes(error.code)) return {code:error.code,error_code:error.error_code,msg:error.message}
    return {code:503,msg:'称重结果尚未确认，请查询原操作',data:{weigh_saved:null}}
  }
}
module.exports = {run,restoreRows,movementFields}

