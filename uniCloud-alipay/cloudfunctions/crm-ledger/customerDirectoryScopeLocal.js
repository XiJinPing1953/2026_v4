'use strict'

const { createHash } = require('crypto')
const { AsyncLocalStorage } = require('async_hooks')
const request = new AsyncLocalStorage()
const COLLECTION = 'crm_directory_settings'
const KEY = 'customer_directory'
const ROSTER_SIZE = 24
const ROSTER_DIGEST = '57e741bac760851b57c2e60d03955771bb09f0e763ddee8044b407bef0127133'

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

function validateRoster(ids) {
  if (!Array.isArray(ids) || ids.length !== ROSTER_SIZE || ids.some(id => typeof id !== 'string' || !id) ||
      sha256([...ids].sort().join('\n')) !== ROSTER_DIGEST) throw new Error('客户可见名单校验失败')
  return ids
}

async function readSetting(db, { verifyRoster = true } = {}) {
  const res = await db.collection(COLLECTION).doc(KEY).get()
  if (!Array.isArray(res?.data)) throw new Error('客户可见范围读取失败')
  if (res.data.length === 0) return { enabled: false, version: 0, allowed_ids: [] }
  const row = res.data[0]
  if (typeof row.enabled !== 'boolean' || !Number.isSafeInteger(row.version) || row.version < 1) {
    throw new Error('客户可见范围配置无效')
  }
  if (row.enabled && verifyRoster) validateRoster(row.allowed_ids)
  return row
}

// Standalone cloud functions have independent Node processes. The current viewer and
// their immutable roster are scoped to one invocation, including nested async work.
const customerOwned = new Set([
  'crm_customer_receipts', 'crm_customer_allocations', 'crm_customer_opening_debts',
  'crm_customer_deposit_accounts', 'crm_customer_deposit_entries', 'crm_customer_flow_settlements',
  'crm_customer_receipt_adjustments', 'crm_customer_loss_daily', 'crm_cashier_intakes',
  'crm_collection_followups', 'crm_collection_tasks', 'crm_reconciliation_results',
  'crm_home_safety_inspections', 'crm_home_safety_export_items'
])

function allowsFullDirectory(user) {
  const role = String(user.role_template || user.role || '').trim().toLowerCase()
  return role === 'finance' || role === 'pda_operator' || role === 'superadmin' || String(user.role || '').trim().toLowerCase() === 'superadmin'
}

async function initialize(db, user, event, service) {
  const ctx = request.getStore()
  if (!ctx) return
  ctx.exportRevision = service === 'crm-customer' && event.action === 'listV1' ||
    service === 'crm-customer-settlement' && event.action === 'exportCustomerDebtSnapshotV1'
  if (allowsFullDirectory(user)) return
  const setting = await readSetting(db)
  ctx.db = db
  ctx.settingVersion = setting.version
  ctx.read = isReading(event.action) || service === 'crm-home-safety-export'
  if (!setting.enabled) return
  const rawCustomers = db.collection('crm_customers')
  const list = await rawCustomers.where({ _id: db.command.in(setting.allowed_ids) }).field({ _id: true, name: true, short_name: true, is_hidden: true }).limit(ROSTER_SIZE).get()
  if (!Array.isArray(list?.data)) throw new Error('客户可见名单读取失败')
  ctx.rawCustomers = rawCustomers
  const visible = list.data.filter(row => row.is_hidden !== true)
  ctx.ids = visible.map(row => row._id)
  ctx.allowed = new Set(ctx.ids)
  ctx.names = new Set(visible.flatMap(row => [row.name, row.short_name]).filter(Boolean))
  ctx.command = db.command
  ctx.version = setting.version
  ctx.action = event.action
  ctx.service = service
  // Historical rows can have a name only. An alias shared with an excluded
  // customer cannot establish ownership without an ID.
  const excludedNames = new Set((await hiddenRows()).flatMap(row => [row.name, row.short_name]))
  ctx.legacyNames = [...ctx.names].filter(name => !excludedNames.has(name))
  if (hasForeignOwner(event.data, ctx)) throw new DirectoryDenied()
  if (!ctx.read) await checkMutationOwner(db, ctx, event.data || {})
  if (ctx.read && ['crm-bottle-movement', 'crm-log', 'crm-bottle', 'crm-bottle-anomaly'].includes(service)) {
    ctx.saleIds = (await readRows(db, 'crm_sale_records', condition('crm_sale_records', ctx), { _id: true })).map(row => row._id)
  }
  if (service === 'crm-voucher' || service === 'crm-ledger' || (service === 'crm-report' && event.action === 'summaryV1')) {
    ctx.voucherIds = await visibleVoucherIds(db, ctx)
    if (service === 'crm-voucher' && event.action !== 'createV1' && event.action !== 'listV1') {
      const requested = event.data?._id || event.data?.id
      if (requested && !ctx.voucherIds.includes(requested)) throw new DirectoryDenied()
    }
  }
}

class DirectoryDenied extends Error {
  constructor() {
    super('记录不存在或不在可见范围内')
    this.code = 404
  }
}
// Updates may use a record ID without carrying its owner in the form. Look up
// the existing target without narrowing the authoritative history used to post it.
async function checkMutationOwner(db, ctx, data) {
  const principal = {
    'crm-sale': 'crm_sale_records', 'crm-home-safety-inspection': 'crm_home_safety_inspections',
    'crm-collection': 'crm_collection_tasks', 'crm-bottle': 'crm_bottles',
    'crm-bottle-movement': 'crm_bottle_movements', 'crm-bottle-anomaly': 'crm_bottle_anomalies',
    'crm-customer': 'crm_customers'
  }
  const targets = [[principal[ctx.service], data.id || data._id],
    ['crm_sale_records', data.sale_id || data.saleId],
    ['crm_collection_tasks', data.task_id || data.taskId],
    ['crm_customer_receipts', data.receipt_id || data.receiptId],
    ['crm_home_safety_inspections', data.inspection_id || data.inspectionId]]
  for (const [table, id] of targets) {
    if (!table || !id) continue
    const row = (await db.collection(table).doc(id).get()).data?.[0]
    if (row && (table === 'crm_customers' && !ctx.allowed.has(id) || hasForeignOwner(row, ctx) ||
        (await hiddenTextMatcher(ctx))(row))) throw new DirectoryDenied()
  }
}

function scope() { return request.getStore()?.allowed ? request.getStore() : null }
function emptyOr(cmd, field, values) {
  return cmd.or([{ [field]: cmd.exists(false) }, { [field]: cmd.in(['', null, ...values]) }])
}

function withinIds(c, field, ids) {
  if (!ids.length) return { _id: c.exists(false) }
  const parts = []
  for (let start = 0; start < ids.length; start += 80) parts.push({ [field]: c.in(ids.slice(start, start + 80)) })
  return parts.length === 1 ? parts[0] : c.or(parts)
}

function condition(name, ctx) {
  const c = ctx.command
  const owners = field => withinIds(c, field, ctx.ids)
  if (name === 'crm_customers') return owners('_id')
  if (customerOwned.has(name)) return owners('customer_id')
  if (name === 'crm_home_safety_revisions') return owners('customer_id_snapshot')
  if (name === 'crm_sale_records') {
    const billed = c.or([owners('customer_id'), c.and([emptyOr(c, 'customer_id', []),
      withinIds(c, 'customer_name', ctx.legacyNames)])])
    return c.and([billed, emptyOr(c, 'delivery_customer_id', ctx.ids),
      c.or([owners('delivery_customer_id'), emptyOr(c, 'delivery_customer_name', ctx.legacyNames)])])
  }
  if (name === 'crm_bottles' || name === 'crm_bottle_movements') {
    const prefix = name === 'crm_bottles' ? 'current_customer' : 'customer'
    const id = prefix + '_id', label = prefix + '_name'
    const byCustomer = c.or([owners(id), c.and([emptyOr(c,id,[]), emptyOr(c,label,ctx.legacyNames)])])
    if (name === 'crm_bottle_movements' && ctx.saleIds) {
      return c.and([byCustomer, c.or([{source_type: c.neq('sale')}, withinIds(c, 'source_id', ctx.saleIds)])])
    }
    return byCustomer
  }
  if (name === 'crm_vouchers' || name === 'crm_voucher_entries') {
    if (!ctx.voucherIds) return null
    const key = name === 'crm_vouchers' ? '_id' : 'voucher_id'
    return withinIds(c, key, ctx.voucherIds)
  }
  if (name === 'crm_bottle_anomalies' || name === 'crm_bottle_anomaly_records') {
    return c.and(['customer','last_back.customer','last_out.customer','next_back.customer','next_out.customer',
      'prev.customer','next.customer','sale.customer','last_truck_sale.customer','next_truck_sale.customer','truck_sale.customer'].map(key => emptyOr(c,'context.' + key,ctx.legacyNames)))
  }
  return null
}

// Apply predicates before projection, ordering, counts, pagination and grouped reads.
// Compound write handlers retain the full source history for accounting and cylinder
// state calculations. Their customer permissions are checked separately at entry.
function isReading(action) {
  if (action === 'resolveV1') return false
  return /^(typesV1|tankBeforeFilling|get|list|search|resolve|read|query|export|preview|summary|quickStatus|inspect|analyze|report|calc|check|count|fetch|load|timeline|cycleLoss|customerLoss|lossStats|lossAnomaly|fillingClosure|truckQuantityClosure|context|download|generalLedger|subLedger|trialBalance|receivableDetail|settlementIncome|watchMobile|cargoResult|cargoBoard|cargoReceipt|inspectionReminder)/i.test(action)
}

function customerScopedDb(raw) {
  return new Proxy(raw, {
    get(db, key) {
      if (key !== 'collection') return typeof db[key] === 'function' ? db[key].bind(db) : db[key]
      return name => {
        const collection = db.collection(name)
        return new Proxy(collection, {
          get(target, method) {
            const ctx = scope()
            const filter = ctx?.read && condition(name, ctx)
            if (!filter || typeof target[method] !== 'function') return typeof target[method] === 'function' ? target[method].bind(target) : target[method]
            const c = ctx.command
            if (method === 'where') return where => {
              const plainEmpty = !where || (where.constructor?.name === 'Object' && !Reflect.ownKeys(where).length)
              return target.where(plainEmpty ? filter : c.and([where, filter]))
            }
            if (method === 'doc') return id => {
              const doc = target.doc(id)
              const select = () => target.where(c.and([{_id:id},filter])).limit(1)
              return new Proxy(doc,{get(original, prop) {
                if (prop === 'get' || prop === 'field') return (...args) => select()[prop](...args)
                return typeof original[prop] === 'function' ? original[prop].bind(original) : original[prop]
              }})
            }
            if (method === 'aggregate') return () => target.aggregate().match(filter)
            if (['get','count','field','orderBy','limit','skip'].includes(method)) return (...args) => target.where(filter)[method](...args)
            return target[method].bind(target)
          }
        })
      }
    }
  })
}

const customerIdKey = /^(?:(?:crm|suggested|input|current|delivery|settlement|source|target|from|to)_)?customer_ids?(?:_snapshot)?$/
function hasForeignOwner(value, ctx) {
  if (!value || typeof value !== 'object') return false
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.replace(/[A-Z]/g, letter => '_' + letter.toLowerCase())
    if (customerIdKey.test(normalized) && (Array.isArray(child) ? child : [child]).some(id => id && !ctx.allowed.has(id))) return true
    if (hasForeignOwner(child,ctx)) return true
  }
  return false
}

async function hiddenRows() {
  const ctx = scope()
  if (!ctx) return null
  if (!ctx.hidden) {
    ctx.hidden = (async () => {
      // Alipay uniCloud does not reliably exclude string `_id` values via `or([{ ... }, { _id: nin(ids) }])`.
      // Read the full customer directory with `{}` and filter hidden/out-of-scope rows in JS.
      const where = {}
      const total = (await ctx.rawCustomers.where(where).count()).total
      if (!Number.isSafeInteger(total) || total < 0) throw new Error('无法核对客户范围')
      const rows = []
      while (rows.length < total) {
        const res = await ctx.rawCustomers.where(where).field({ _id:true,name:true,short_name:true,phone:true,is_hidden:true }).orderBy('_id','asc').skip(rows.length).limit(50).get()
        if (!res.data?.length) throw new Error('客户范围读取不完整')
        rows.push(...res.data)
      }
      if (rows.length !== total || new Set(rows.map(r=>r._id)).size !== total ||
          (await ctx.rawCustomers.where(where).count()).total !== total) throw new Error('客户范围发生变化，请重试')
      return rows.filter(row => row.is_hidden === true || !ctx.allowed.has(row._id))
    })()
  }
  return ctx.hidden
}

// Legacy records and free-text export cells can retain names without a customer ID.
// Test the outgoing payload as a last check after the database-level filtering.
async function hiddenTextMatcher(ctx) {
  if (ctx.matcher) return ctx.matcher
  const rows = await hiddenRows()
  const hidden = new Set(rows.flatMap(row => [row._id, row.name, row.short_name]).filter(token => token && !ctx.allowed.has(token) && !ctx.names.has(token)))
  const tokens = [...new Set([...hidden, ...ctx.names])].sort((a, b) => b.length - a.length)
  const pattern = tokens.length ? new RegExp(tokens.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : null
  ctx.matcher = value => {
    if (!hidden.size || !pattern) return false
    const text = JSON.stringify(value)
    if (typeof text !== 'string') return false
    for (const match of text.matchAll(pattern)) if (hidden.has(match[0])) return true
    return false
  }
  return ctx.matcher
}

// Only the three voucher-based accounting views need the complete ownership of
// both posting legs. Filtering one leg alone would distort totals and balances.
async function readRows(db, table, where, fields) {
  const source = db.collection(table)
  const count = (await source.where(where).count()).total
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('客户关联记录计数失败')
  const rows = []
  while (rows.length < count) {
    const page = await source.where(where).field(fields).orderBy('_id', 'asc').skip(rows.length).limit(100).get()
    if (!page.data?.length) throw new Error('客户关联记录读取不完整')
    rows.push(...page.data)
  }
  if (rows.length !== count || new Set(rows.map(row => row._id)).size !== count ||
      (await source.where(where).count()).total !== count) throw new Error('客户关联记录变化，请重试')
  return rows
}

async function visibleVoucherIds(db, ctx) {
  const [matchesHidden, sales, headers, entries] = await Promise.all([
    hiddenTextMatcher(ctx),
    readRows(db, 'crm_sale_records', condition('crm_sale_records', ctx), { _id: true }),
    readRows(db, 'crm_vouchers', {}, { _id: true, source: true, summary: true }),
    readRows(db, 'crm_voucher_entries', {}, { _id: true, voucher_id: true, summary: true, aux: true })
  ])
  const visibleSales = new Set(sales.map(row => row._id))
  const excluded = new Set(entries.filter(row => hasForeignOwner(row.aux, ctx) || matchesHidden(row) ||
    (row.aux?.source_type === 'sale' && !visibleSales.has(row.aux.source_id))).map(row => row.voucher_id))
  return headers.filter(row => !excluded.has(row._id) && !matchesHidden(row) &&
    (!String(row.source).startsWith('sale:') || visibleSales.has(row.source.slice(5)))).map(row => row._id)
}

function withDirectoryRequest(handler) {
  return (event, context) => request.run({},async () => {
    try {
      const result = await handler(event,context)
      const ctx = scope()
      if (ctx && (hasForeignOwner(result, ctx) || (await hiddenTextMatcher(ctx))(result))) throw new DirectoryDenied()
      const state = request.getStore()
      if (state.db && state.read && (await readSetting(state.db)).version !== state.settingVersion) {
        return { code: 409, msg: '客户可见范围已切换，请重新读取' }
      }
      if (state.exportRevision && result?.code === 0) result.directory_revision = state.settingVersion ?? 'unrestricted'
      return result
    } catch (error) {
      if (error instanceof DirectoryDenied) return { code:404, msg:'记录不存在或不在可见范围内' }
      throw error
    }
  })
}

module.exports = { COLLECTION, KEY, ROSTER_SIZE, sha256, validateRoster, readSetting, initialize, scope,
  customerScopedDb, withDirectoryRequest, hiddenRows, hasForeignOwner, hiddenTextMatcher }
