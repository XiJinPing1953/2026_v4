'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const vue = require('vue')

const ROOT = path.resolve(__dirname, '..')
const { makeDb } = require(path.join(ROOT, 'scripts/lib/accountingTestHarness.cjs'))
const { createFillingLabels } = require(path.join(ROOT, 'uniCloud-alipay/cloudfunctions/crm-filling/fillingLabels.js'))
const M = require(path.join(ROOT, 'uniCloud-alipay/cloudfunctions/crm-sale/mobileSaleCreate.js'))
const { createService: createPdaRecordsService } = require(path.join(ROOT, 'uniCloud-alipay/cloudfunctions/crm-sale/pdaSaleRecords.js'))
const { authorizeMobileSaleEffect } = require(path.join(ROOT, 'uniCloud-alipay/cloudfunctions/common/mobileSaleEffects.js'))
const { hasPagePermission } = require(path.join(ROOT, 'uniCloud-alipay/cloudfunctions/common/pageAcl.js'))

const clone = value => structuredClone(value)
const todayBjt = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)

function loadEsModule(relPath, names, globals = {}) {
	const source = fs.readFileSync(path.join(ROOT, relPath), 'utf8')
		.replace(/^import[\s\S]*?\bfrom\s+['"][^'"]+['"]\s*\n/gm, '')
		.replace(/^export /gm, '')
	return vm.runInNewContext(`${source}\n;({${names.join(',')}})`, {
		Date, Math, console, setTimeout, clearTimeout, ...globals
	})
}

function makeTxDb(tables) {
	const writes = []
	let serial = 0
	function api(state, journal = null) {
		const base = makeDb(state)
		base.command.set = value => ({ $set: value })
		function wrap(name, query) {
			return new Proxy(query, {
				get(q, key) {
					if (['where', 'doc', 'field', 'orderBy', 'skip', 'limit'].includes(key)) return (...args) => wrap(name, q[key](...args))
					if (key === 'add') return async input => {
						const ids = []
						for (const raw of Array.isArray(input) ? input : [input]) {
							const row = clone({ ...raw, _id: raw._id || `new-${++serial}` })
							if ((state[name] || []).some(r => r._id === row._id)) throw Error('duplicate key E11000')
							;(state[name] ||= []).push(row)
							;(journal || writes).push({ kind: 'add', name, id: row._id, row: clone(row) })
							ids.push(row._id)
						}
						return Array.isArray(input) ? { ids } : { id: ids[0] }
					}
					if (key === 'update') return async patch => {
						const rows = (await q.get()).data
						for (const found of rows) {
							const row = state[name].find(r => r._id === found._id)
							const before = clone(row)
							for (const [field, value] of Object.entries(clone(patch))) {
								row[field] = value && typeof value === 'object' && '$set' in value ? value.$set : value
							}
							;(journal || writes).push({ kind: 'update', name, id: row._id, before, row: clone(row) })
						}
						return { updated: rows.length }
					}
					if (key === 'remove') return async () => {
						const rows = (await q.get()).data
						for (const row of rows) {
							state[name] = state[name].filter(r => r._id !== row._id)
							;(journal || writes).push({ kind: 'remove', name, id: row._id, before: clone(row) })
						}
						return { deleted: rows.length }
					}
					return q[key]
				}
			})
		}
		return { ...base, collection: name => wrap(name, base.collection(name)) }
	}
	const db = api(tables)
	db.startTransaction = async () => {
		const local = clone(tables)
		const journal = []
		let ended = false
		return {
			...api(local, journal),
			rollback: async () => { if (ended) throw Error('transaction ended'); ended = true },
			commit: async () => {
				if (ended) throw Error('transaction ended')
				const next = clone(tables)
				for (const change of journal) {
					const rows = next[change.name] ||= []
					const index = rows.findIndex(r => r._id === change.id)
					if (change.kind === 'add') {
						if (index >= 0) throw Error('duplicate key at commit')
						rows.push(clone(change.row))
					} else {
						if (index < 0 || JSON.stringify(rows[index]) !== JSON.stringify(change.before)) throw Error('transaction write conflict')
						if (change.kind === 'remove') rows.splice(index, 1)
						else rows[index] = clone(change.row)
					}
				}
				for (const key of Object.keys(tables)) delete tables[key]
				Object.assign(tables, next)
				writes.push(...journal)
				ended = true
				return { ok: true }
			}
		}
	}
	return { db, writes }
}

test('crm-filling resolveLatestByBottle returns reusable filling proof and rejects non-reweigh or missing records', async () => {
	const tables = {
		crm_fillings: [
			{
				_id: 'fill-old',
				bottle_no: '101',
				date: todayBjt(),
				entry_source: 'pda_reweigh',
				operation_id: 'op-old',
				source_version: 1,
				operator: '甲',
				created_at: 1000,
				reweigh: {
					measured_at: 1792000000000,
					label: { company: '新拓能源', bottle_no: '101', tare_weight: 124, gross_weight: 164, net_weight: 40 }
				}
			},
			{
				_id: 'fill-latest',
				bottle_no: '101',
				date: todayBjt(),
				entry_source: 'pda_reweigh',
				operation_id: 'op-latest',
				source_version: 2,
				operator: '乙',
				created_at: 2000,
				reweigh: {
					measured_at: 1792001000000,
					label: { company: '新拓能源', bottle_no: '101', tare_weight: 124, gross_weight: 165.5, net_weight: 41.5 }
				}
			},
			{
				_id: 'fill-manual',
				bottle_no: '102',
				date: todayBjt(),
				entry_source: 'web_manual',
				operation_id: 'op-manual',
				source_version: 1,
				created_at: 3000
			}
		],
		crm_filling_labels: []
	}
	const { db } = makeTxDb(tables)
	const labels = createFillingLabels({ db })
	const user = { _id: 'driver-1' }

	const firstRes = await labels.resolveLatestByBottle(user, { bottle_no: '101' })
	assert.equal(firstRes.code, 0)
	assert.equal(firstRes.data.bottle_no, '101')
	assert.equal(firstRes.data.tare_weight, 124)
	assert.equal(firstRes.data.gross_weight, 165.5)
	assert.equal(firstRes.data.net_weight, 41.5)
	assert.equal(firstRes.data.filling_id, 'fill-latest')
	assert.match(firstRes.data.label_token, /^[a-f0-9]{48}$/)
	assert.equal(tables.crm_filling_labels.length, 1)

	// Re-resolving reuses the existing label token rather than duplicating.
	const secondRes = await labels.resolveLatestByBottle(user, { bottle_no: '101' })
	assert.equal(secondRes.code, 0)
	assert.equal(secondRes.data.label_token, firstRes.data.label_token)
	assert.equal(tables.crm_filling_labels.length, 1)

	// Issued token validates cleanly via authenticated read.
	const readRes = await labels.read({
		token: firstRes.data.label_token,
		bottle_no: '101',
		tare_weight: 124,
		gross_weight: 165.5,
		net_weight: 41.5
	}, true)
	assert.equal(readRes.code, 0)
	assert.equal(readRes.data.filling_id, 'fill-latest')

	// Non-reweigh latest record returns 404 NO_FILLING_REWEIGH for BLE scale fallback.
	const manualRes = await labels.resolveLatestByBottle(user, { bottle_no: '102' })
	assert.equal(manualRes.code, 404)
	assert.equal(manualRes.error_code, 'NO_FILLING_REWEIGH')

	// Missing bottle returns 404 NO_FILLING_REWEIGH.
	const missingRes = await labels.resolveLatestByBottle(user, { bottle_no: '999' })
	assert.equal(missingRes.code, 404)
	assert.equal(missingRes.error_code, 'NO_FILLING_REWEIGH')
})

test('crm-sale creates, authorizes side effects, appends, and gates legacy reads for bottle-unit mobile sales', async () => {
	const today = todayBjt()
	const todayMonth = today.slice(0, 7)
	const labelToken = 'a'.repeat(48)
	const tables = {
		crm_users: [
			{ _id: 'operator-1', token: 'operator', role: 'pda_operator', mobile_sale_defaults: { vehicle_id: 'veh-1', vehicle_no: '冀A12345' } }
		],
		crm_vehicles: [{ _id: 'veh-1', plate_no: '冀A12345', is_active: true }],
		crm_accounts: ['1122', '6001', '1001'].map(code => ({
			_id: 'account-' + code, code, name: 'Test ' + code, type: code === '6001' ? 'revenue' : 'asset',
			direction: code === '6001' ? 'credit' : 'debit', level: 1, parent_code: null, is_active: true, version: 1
		})),
		crm_periods: [{ _id: 'period-' + todayMonth, period: todayMonth, status: 'open', version: 1, revision: 1 }],
		crm_customers: [{ _id: 'cust-bottle', name: '按瓶测试户', default_price_unit: 'bottle', default_unit_price: 200, is_active: true }],
		crm_bottles: [
			{ _id: 'b-101', bottle_no: '101', tare_weight: 124, is_active: true, status: 'in_station' },
			{ _id: 'b-102', bottle_no: '102', tare_weight: 120, is_active: true, status: 'in_station' },
			{ _id: 'b-201', bottle_no: '201', tare_weight: 122, is_active: true, status: 'at_customer', current_customer_id: 'cust-bottle' },
			{ _id: 'b-103', bottle_no: '103', tare_weight: 125, is_active: true, status: 'in_station' }
		],
		crm_fillings: [
			{
				_id: 'fill-101',
				bottle_no: '101',
				date: today,
				entry_source: 'pda_reweigh',
				operation_id: 'op-101',
				source_version: 1,
				created_at: Date.now() - 3600000,
				reweigh: {
					measured_at: Date.now() - 3600000,
					label: { company: '新拓能源', bottle_no: '101', tare_weight: 124, gross_weight: 165.5, net_weight: 41.5 }
				}
			},
			{
				_id: 'fill-103',
				bottle_no: '103',
				date: today,
				entry_source: 'pda_reweigh',
				operation_id: 'op-103',
				source_version: 1,
				created_at: Date.now() - 1800000,
				reweigh: {
					measured_at: Date.now() - 1800000,
					label: { company: '新拓能源', bottle_no: '103', tare_weight: 125, gross_weight: 165, net_weight: 40 }
				}
			}
		],
		crm_sale_records: [],
		[M.OPERATIONS]: []
	}

	const { db } = makeTxDb(tables)
	const filename = path.join(ROOT, 'uniCloud-alipay/cloudfunctions/crm-sale/index.js')
	const labelToken103 = 'e'.repeat(48)
	const proof101 = {
		filling_id: 'fill-101',
		operation_id: 'op-101',
		source_version: 1,
		label_token: labelToken,
		bottle_no: '101',
		tare_weight: 124,
		gross_weight: 165.5,
		net_weight: 41.5,
		date: today
	}
	const proof103 = {
		filling_id: 'fill-103',
		operation_id: 'op-103',
		source_version: 1,
		label_token: labelToken103,
		bottle_no: '103',
		tare_weight: 125,
		gross_weight: 165,
		net_weight: 40,
		date: today
	}
	const context = {
		exports: {},
		require: createRequire(filename),
		uniCloud: {
			database: () => db,
			callFunction: async request => {
				if (request.name === 'crm-filling' && request.data?.action === 'resolveFillingLabelV1') {
					return { result: { code: 0, data: request.data.data?.bottle_no === '103' ? proof103 : proof101 } }
				}
				return { result: { code: 0, data: { job_id: 'job-1', done: true, status: 'completed', completion: 'complete', applied_amount: 0, unresolved_count: 0 } } }
			}
		},
		console: { log() {}, warn() {}, error() {} },
		Date, Math, Set, Map, Buffer, process, setTimeout, clearTimeout
	}
	vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename })
	const invoke = (action, data) => context.exports.main({ action, data, token: 'operator' }, {})

	// Context automatically flags bottle-unit customer as deferred back weigh.
	const ctxRes = await invoke('watchMobileSaleContextV1', { customerId: 'cust-bottle', version: '' })
	assert.equal(ctxRes.code, 0)
	assert.equal(ctxRes.data.customer.default_price_unit, 'bottle')
	assert.equal(ctxRes.data.customer.default_unit_price, 200)
	assert.equal(ctxRes.data.customer.mobile_back_weight_deferred, true)

	// Rejects bottle sale payload if mobileBackWeightDeferred is omitted/false.
	const badPayload = {
		base: {
			date: today, customerId: 'cust-bottle', settlementCustomerId: 'cust-bottle', customerName: '按瓶测试户',
			delivery1: '司机', delivery2: '', vehicleId: 'veh-1', carNo: '冀A12345', remark: '',
			bizMode: 'bottle', priceUnit: 'bottle', settlementMode: 'sale', unitPrice: 200,
			mobileBackWeightDeferred: false,
			paymentStatus: 'unpaid', paymentMethod: 'on_account', amountReceived: 0, roundingAmount: 0,
			applyOffsetCredit: false, offsetEnabled: false
		},
		outRows: [{ bottle_no: '101', bottle_id: 'b-101', gross: 165.5, tare: 124, net: 41.5, weight_source: 'filling_reweigh', filling_label_token: labelToken }],
		backRows: [],
		depositRows: [{ bottle_no: '101', bottle_id: 'b-101' }],
		agentSaleRows: []
	}
	const rejected = await invoke('createMobileV1', { operation_id: 'bottle-op-reject', payload: badPayload })
	assert.equal(rejected.code, 400)

	// Rejects bottle sale outRow without filling_reweigh proof (no BLE fallback allowed for bottle-unit sales).
	const bleRejected = await invoke('createMobileV1', {
		operation_id: 'bottle-op-reject-ble',
		payload: {
			...badPayload,
			base: { ...badPayload.base, mobileBackWeightDeferred: true },
			outRows: [
				{ bottle_no: '102', bottle_id: 'b-102', gross: 160, tare: 120, net: 40, weight_source: 'ble_scale', weight_sampled_at: Date.now(), scale_session_id: 's1', scale_stable_seq: 1 }
			],
			depositRows: [{ bottle_no: '102', bottle_id: 'b-102' }],
			ignore_bottle_flow_warning: true
		}
	})
	assert.equal(bleRejected.code, 400)
	assert.match(bleRejected.msg, /灌装复秤/)

	// Valid bottle-unit sale: filling_reweigh out (gross taken from filling reweigh for analytics) + deferred back.
	const validPayload = {
		...badPayload,
		base: { ...badPayload.base, mobileBackWeightDeferred: true },
		outRows: [
			{ bottle_no: '101', bottle_id: 'b-101', gross: 165.5, tare: 124, net: 41.5, weight_source: 'filling_reweigh', filling_label_token: labelToken }
		],
		backRows: [
			{ bottle_no: '201', bottle_id: 'b-201', gross: 122, tare: 122, net: 0, weight_source: 'deferred_back_scan' }
		],
		depositRows: [
			{ bottle_no: '101', bottle_id: 'b-101' }
		],
		ignore_bottle_flow_warning: true
	}
	const created = await invoke('createMobileV1', { operation_id: 'bottle-op-0001', payload: validPayload })
	assert.equal(created.code, 0, created.msg || JSON.stringify(created))
	assert.equal(created.data.source_saved, true)
	const savedSale = tables.crm_sale_records.find(r => r._id === created.data.sale_id)
	assert.ok(savedSale)
	assert.equal(savedSale.price_unit, 'bottle')
	assert.equal(savedSale.unit_price, 200)
	assert.equal(savedSale.out_items[0].gross, 165.5)
	assert.equal(savedSale.out_items[0].net, 41.5)
	assert.equal(savedSale.mobile_back_weight_deferred, true)
	assert.equal(savedSale.back_items[0].deferred_back_weigh, true)
	assert.equal(savedSale.back_items[0].station_back_weigh_status, 'pending')

	// Legacy client without bottle_sale_v1 capability is blocked with 426; new client succeeds.
	const legacyGet = await invoke('getPdaV1', { id: savedSale._id, client_capabilities: ['hide_price_receipt_v1', 'deferred_back_v1'] })
	assert.equal(legacyGet.code, 426)
	const modernGet = await invoke('getPdaV1', { id: savedSale._id, client_capabilities: ['hide_price_receipt_v1', 'deferred_back_v1', 'bottle_sale_v1'] })
	assert.equal(modernGet.code, 0)
	assert.equal(modernGet.data.should_receive, 200)
	assert.equal(modernGet.data.effective_should_receive, 200)
	assert.ok(modernGet.data.append_info?.version)

	// Append another out bottle (with filling_reweigh proof): amount becomes 2 * 200 = 400.
	const appendRes = await invoke('appendMobileV1', {
		operation_id: 'append-bottle-0001',
		sale_id: savedSale._id,
		base_version: modernGet.data.append_info.version,
		outRows: [
			{ bottle_no: '103', bottle_id: 'b-103', gross: 165, tare: 125, net: 40, weight_source: 'filling_reweigh', filling_label_token: labelToken103 }
		],
		backRows: []
	})
	assert.equal(appendRes.code, 0, appendRes.msg || JSON.stringify(appendRes))
	const afterAppendGet = await invoke('getPdaV1', { id: savedSale._id, client_capabilities: ['hide_price_receipt_v1', 'deferred_back_v1', 'bottle_sale_v1'] })
	assert.equal(afterAppendGet.code, 0)
	assert.equal(afterAppendGet.data.out_items.length, 2)
	assert.equal(afterAppendGet.data.should_receive, 400)
	assert.equal(afterAppendGet.data.effective_should_receive, 400)
})

test('mobileSaleEffects authorizes downstream prepay/start-loss/anomaly steps for bottle-unit mobile sales', async () => {
	const token = 'b'.repeat(64)
	const hash = require('crypto').createHash('sha256').update(token).digest('hex')
	const opKey = 'c'.repeat(24)
	const tables = {
		[M.OPERATIONS]: [{
			_id: opKey,
			created_by: 'operator-1',
			sale_id: 'sale-bottle-1',
			processing_state: 'processing',
			side_effect_token_hash: hash,
			side_effect_claims: []
		}],
		crm_sale_records: [{
			_id: 'sale-bottle-1',
			created_by: 'operator-1',
			customer_id: 'cust-bottle',
			source: 'mobile-sale-v1',
			biz_mode: 'bottle',
			price_unit: 'bottle',
			settlement_mode: 'sale',
			amount_received: 0,
			apply_offset_credit: false,
			offset_enabled: false,
			mobile_create_operation_key: opKey,
			mobile_create_state: 'processing',
			out_items: [{ bottle_no: '101' }],
			back_items: [],
			deposit_rows: [{ bottle_no: '101' }]
		}]
	}
	const { db } = makeTxDb(tables)
	const user = { _id: 'operator-1', role: 'pda_operator' }
	const auth = await authorizeMobileSaleEffect({
		db,
		user,
		hasPagePermission,
		cloudFunction: 'crm-customer-settlement',
		action: 'autoApplyPrepayToSaleV1',
		data: { sale_id: 'sale-bottle-1', exclude_offset_credit: true },
		capability: { operation_key: opKey, token }
	})
	assert.equal(auth.ok, true)
	assert.equal(auth.saleId, 'sale-bottle-1')
})

test('usePdaNativeSale auto-fills filling reweigh for bottle customers, falls back to BLE scale, and allows manual deferred back entry', async () => {
	const shared = loadEsModule('src/services/pda/shared.js', ['normalizeText', 'normalizeBottleNo', 'toNumber', 'todayDate', 'buildDepositPreviewRows'])
	const feedback = loadEsModule('src/services/pda/driverSaleFeedback.js', ['driverBottleCheck', 'driverReceiptWarnings', 'driverSaleWarning', 'driverReceiptSummary', 'driverSaleFeedback'])
	const display = loadEsModule('src/services/pda/weighStatus.js', ['sameWeighDisplay'])
	const draft = loadEsModule('src/services/pda/mobileSaleDraft.js', ['createMobileSaleDraftStore', 'createMobileSaleId', 'cloneMobileSale', 'mobileSaleReceipt', 'canReleaseMobileSubmission'])
	const pricing = loadEsModule('src/services/pda/customer.js', ['resolvePdaCustomerPricing'], shared)
	const location = loadEsModule('src/services/pda/location.js', [
		'PDA_SCAN_LOCATION_SOURCE', 'PDA_FILLING_LABEL_LOCATION_SOURCE', 'PDA_MANUAL_LOCATION_SOURCE',
		'PDA_LOCATION_ERROR_INTERRUPTED_BACKGROUND', 'PDA_LOCATION_ERROR_INTERRUPTED_CONTEXT_CHANGED',
		'normalizePdaScanLocation', 'createPdaScanLocationPending', 'createPdaScanLocationFailure'
	], shared)
	const core = loadEsModule('src/services/pda/bleScaleCore.js', ['createEmptyPdaBleScaleSnapshot', 'quantizeBleScaleWeightKg', 'PDA_BLE_SCALE_DISPLAY_DECIMALS', 'PDA_BLE_SCALE_DIVISION_STEP_KG'], shared)
	const auto = loadEsModule('src/services/pda/autoReturnWeight.js', ['createAutoReweighWeight'])
	const settlement = loadEsModule('src/services/models/settlement.js', ['normalizePaymentMethod', 'normalizePaymentStatus', 'normalizeSettlementMode'])
	const model = loadEsModule('src/services/models/sale.js', ['normalizeSaleDraft'], settlement)
	const sales = loadEsModule('src/services/pda/sale.js', [
		'createPdaBottleSaleForm', 'createPdaOutItem', 'createPdaBackItem', 'applyBottleToSaleRow',
		'syncPdaBackRow', 'validatePdaBottleSaleForm', 'buildMobileSalePayload'
	], { ...display, ...shared, ...draft, ...pricing, ...location, ...model })
	const labelParsing = loadEsModule('src/services/pda/fillingLabel.js', ['parseFillingLabel'])

	const bottleCustomer = { _id: 'cust-b', name: '按瓶客户', default_price_unit: 'bottle', default_unit_price: 200, is_active: true }
	const bottlesMap = {
		'101': { _id: 'b101', bottle_no: '101', tare_weight: 124, is_active: true },
		'102': { _id: 'b102', bottle_no: '102', tare_weight: 120, is_active: true },
		'103': { _id: 'b103', bottle_no: '103', tare_weight: 120, is_active: true },
		'201': { _id: 'b201', bottle_no: '201', tare_weight: 122, is_active: true }
	}
	const storage = new Map()
	let now = 20000, onSnapshot, frameListener, session = 0, connected = false
	const MockDate = class extends Date { static now() { return now } }
	const mockAuto = loadEsModule('src/services/pda/autoReturnWeight.js', ['createAutoReweighWeight'], { Date: MockDate })
	const emit = () => onSnapshot({ ...core.createEmptyPdaBleScaleSnapshot(), is_connected: connected, session_id: `session${session}` })
	const runtime = {
		...feedback, ...display, ...shared, ...draft, ...pricing, ...location, ...core, ...mockAuto, ...sales, ...labelParsing,
		ref: vue.ref, computed: vue.computed, watch: vue.watch, onBeforeUnmount() {},
		Date: MockDate,
		syncCurrentUser: async () => ({ code: 0 }),
		getUser: () => ({ _id: 'worker', role: 'superadmin', mobile_sale_defaults: { vehicle_id: 'v1', vehicle_no: '冀A12345' } }),
		canPageAction: () => true,
		uni: {
			getStorageSync: key => storage.get(key),
			setStorageSync: (key, value) => storage.set(key, value),
			removeStorageSync: key => storage.delete(key),
			showActionSheet: ({ success }) => success({ tapIndex: 0 }),
			showModal: ({ success }) => success({ confirm: true })
		},
		watchMobileSaleContext: async id => ({
			code: 0,
			data: {
				customerId: id,
				customer: id ? { ...bottleCustomer, mobile_back_weight_deferred: true } : null,
				bound: false,
				vehicleId: 'v1',
				vehicleNo: '冀A12345',
				version: '1'
			}
		}),
		setMobileSaleVehicleTicket: async () => ({ code: 0 }),
		getPdaCustomerById: async () => ({ code: 0, data: bottleCustomer }),
		resolvePdaCustomerByQrCode: async () => ({ code: 0, data: bottleCustomer }),
		listPdaCustomers: async () => ({ code: 0, data: [bottleCustomer] }),
		findPdaBottleByNo: async no => ({ code: 0, data: bottlesMap[String(no)] || null }),
		resolvePdaBottleByQrCode: async no => ({ code: 0, data: bottlesMap[String(no)] || null }),
		resolveFillingLabel: async () => ({ code: 409, msg: '标签无效' }),
		resolveLatestFillingByBottle: async input => {
			const no = typeof input === 'object' ? input.bottle_no : input
			if (String(no) === '101') {
				return {
					code: 0,
					data: { bottle_no: '101', tare_weight: 124, gross_weight: 165.5, net_weight: 41.5, label_token: 'd'.repeat(48) }
				}
			}
			if (String(no) === '103') {
				return { code: 409, error_code: 'BOTTLE_CYCLE_BLOCKED', msg: '103 号瓶尚未完成本轮灌装复秤和装车，请先在站内补做复秤，或联系办公室电脑端录单' }
			}
			return { code: 404, error_code: 'NO_FILLING_REWEIGH', msg: '该瓶暂无有效灌装复秤记录' }
		},
		previewPdaDepositRows: async () => ({ code: 0, data: { depositRows: [{ bottle_no: '101' }, { bottle_no: '102' }], baseCount: 1, raw: '' } }),
		getPdaBottleScanLocation: async opts => ({ status: 'failed', source: opts?.source, capturedAt: opts?.capturedAt }),
		getPdaSale: async () => ({ code: 404 }),
		submitMobileAppend: async () => ({ code: 0 }),
		getMobileAppendResult: async () => ({ code: 404 }),
		createMobileSale: async id => ({ code: 0, data: { operation_id: id, source_saved: true, processing_state: 'completed', sale_id: 's1' } }),
		closeMissingMobileSale: async id => ({ code: 409, error_code: 'MOBILE_SALE_CLOSED_UNSAVED', data: { source_saved: false, operation_id: id } }),
		getMobileSaleCreateResult: async id => ({ code: 0, data: { operation_id: id, source_saved: true, processing_state: 'completed', sale_id: 's1' } }),
		ensurePdaBleRuntimePermission: async () => ({ code: 0 }),
		enterBarcodeSession: async () => ({ code: 0 }),
		leaveBarcodeSession: async () => {},
		createPdaBleScaleSession: ({ onWeightFrame }) => {
			frameListener = onWeightFrame
			return {
				onSnapshot: cb => { onSnapshot = cb; cb(core.createEmptyPdaBleScaleSnapshot()); return () => {} },
				beginMeasurement: () => { session++; emit(); return `session${session}` },
				discoverDevices: async () => ({ code: 0, data: [{ deviceId: 'scale1', name: 'NVK' }] }),
				updateProfile() {},
				connect: async () => { connected = true; emit(); return { code: 0 } },
				stop: async () => { connected = false; emit() }
			}
		},
		usePdaSalePrinter: () => ({ busy: vue.ref(false), arm() {}, confirmed() {}, close() {}, resume() {} })
	}
	const { usePdaSaleForm } = loadEsModule('src/composables/pda/usePdaSaleForm.js', ['usePdaSaleForm'], runtime)
	const { usePdaNativeSale } = loadEsModule('src/composables/pda/usePdaNativeSale.js', ['usePdaNativeSale'], { ...runtime, usePdaSaleForm })

	const vmSale = usePdaNativeSale({ locate: runtime.getPdaBottleScanLocation })
	await vmSale.activate()
	assert.equal(vmSale.selectCustomer(bottleCustomer), true)
	assert.equal(vmSale.sale.form.value.priceUnit, 'bottle')
	assert.equal(vmSale.sale.form.value.mobileBackWeightDeferred, true)

	assert.equal(await vmSale.go(2), true)
	// Without BLE scale connected, manual entry of bottle 101 auto-fills from latest filling reweigh!
	assert.equal(await vmSale.chooseBottle('101', false), true)
	assert.equal(vmSale.outRows.value.length, 1)
	assert.equal(vmSale.outRows.value[0].weightSource, 'filling_reweigh')
	assert.equal(vmSale.outRows.value[0].gross, '165.5')
	assert.equal(vmSale.outRows.value[0].net, '41.5')
	assert.equal(vmSale.outRows.value[0].fillingLabelToken, 'd'.repeat(48))

	// Bottle 102 lacks valid filling reweigh: strictly rejected (no BLE fallback) and leaves no dirty row.
	assert.equal(await vmSale.chooseBottle('102', false), false)
	assert.match(vmSale.error.value, /灌装复秤/)
	assert.equal(vmSale.outRows.value.length, 1)

	// Even if BLE scale happens to be connected, bottles lacking valid filling reweigh or blocked by cycle are still rejected.
	assert.equal(await vmSale.connect(), true)
	assert.equal(await vmSale.chooseBottle('103', false), false)
	assert.match(vmSale.error.value, /补做复秤/)
	assert.equal(await vmSale.chooseBottle('102', false), false)
	assert.equal(vmSale.outRows.value.length, 1)

	// Step 3 (back): bottle sale allows manual entry (and scan) for deferred back bottle without weighing.
	assert.equal(await vmSale.go(3), true)
	assert.equal(await vmSale.chooseBottle('201', false), true)
	assert.equal(vmSale.backRows.value.length, 1)
	assert.equal(vmSale.backRows.value[0].weightSource, 'deferred_back_scan')
	assert.equal(vmSale.backRows.value[0].gross, '122')
	assert.equal(vmSale.backRows.value[0].net, '0')

	// Step 4 (confirm) validates cleanly.
	assert.equal(await vmSale.go(4), true)
	await vmSale.deactivate()
})

test('salePrintPages prints bottle-unit receipt with compact bottle numbers and zero kg/weight text', () => {
	const shared = loadEsModule('src/services/pda/shared.js', ['buildDepositPreviewRows'])
	const printer = loadEsModule('src/services/pda/receiptPrinter.js', ['writeReceiptText', 'RECEIPT_TAIL_DOTS'])
	const { salePrintPages } = loadEsModule('src/services/pda/salePrint.js', ['salePrintPages'], { ...shared, ...printer })

	const bottleSale = {
		_id: 'sale-bottle-print-1',
		biz_mode: 'bottle',
		price_unit: 'bottle',
		settlement_mode: 'sale',
		date: '2026-12-26',
		car_no: '冀A12345',
		delivery_man: '张三',
		customer_name: '按瓶测试客户',
		unit_price: 200,
		should_receive: 400,
		effective_should_receive: 400,
		total_net_weight: 81.5,
		out_items: [
			{ bottle_no: '101', tare: 124, gross: 165.5, net: 41.5 },
			{ bottle_no: '102', tare: 120, gross: 160, net: 40 }
		],
		back_items: [
			{ bottle_no: '201', tare: 122, gross: 122, net: 0 }
		],
		deposit_rows: [{ bottle_no: '101' }, { bottle_no: '102' }]
	}

	const pages = salePrintPages(bottleSale)
	const allRows = pages.flatMap(p => p.rows)
	const fullText = allRows.join('\n')

	assert.ok(fullText.includes('出瓶(2瓶): 101、102'))
	assert.ok(fullText.includes('回瓶(1瓶): 201'))
	assert.ok(fullText.includes('计费: 2瓶  单价: 200元/瓶'))
	assert.ok(fullText.includes('2×200=400.00元'))
	assert.ok(fullText.includes('应收: 400.00 元'))
	assert.ok(fullText.includes('存瓶(2瓶): 101、102'))
	assert.ok(fullText.includes('客户签名:'))

	// Strictly zero kg or weight columns/numbers on bottle-unit printed receipt!
	assert.doesNotMatch(fullText, /kg|皮重|毛重|净重|余气|165\.5|41\.5|124\.0|160\.0|81\.5/i)
	for (const p of pages) {
		assert.doesNotMatch(p.section, /kg/i)
	}

	// Hidden price option hides unit price and amount while still keeping bottle count and zero kg text.
	const hiddenPages = salePrintPages({ ...bottleSale, mobile_hide_price_on_receipt: true })
	const hiddenText = hiddenPages.flatMap(p => p.rows).join('\n')
	assert.ok(hiddenText.includes('计费数量: 2瓶'))
	assert.doesNotMatch(hiddenText, /200|400|单价|应收|kg|皮重|毛重|净重/i)

	// Mismatched amount throws before printing.
	assert.throws(() => salePrintPages({ ...bottleSale, should_receive: 399 }))
})

test('pdaSaleRecords blocks legacy clients lacking bottle_sale_v1 capability', async () => {
	const doc = { _id: 's-bottle', biz_mode: 'bottle', price_unit: 'bottle', car_no: 'A', out_items: [], back_items: [] }
	const db = { collection: () => ({ doc: () => ({ get: async () => ({ data: [doc] }) }) }) }
	const svc = createPdaRecordsService({
		db,
		isAdmin: () => false,
		hiddenIds: async () => [],
		mentionsHidden: () => false,
		amounts: () => ({ amounts: { should_receive: 0, effective_should_receive: 0 } })
	})
	const user = { mobile_sale_defaults: { vehicle_id: 'v', vehicle_no: 'A' } }
	assert.equal((await svc.get(user, { id: 's-bottle', client_capabilities: ['hide_price_receipt_v1'] })).code, 426)
	assert.equal((await svc.get(user, { id: 's-bottle', client_capabilities: ['bottle_sale_v1'] })).code, 0)
})

test('resolveLatestByBottle rejects already-sold, returned-next-round, pending records and deduplicates concurrent label creation', async () => {
	const crypto = require('crypto')
	const retKey = no => `ret_${crypto.createHash('sha256').update(`return-reweigh-state/1:${no}`).digest('hex').slice(0, 40)}`
	const tables = {
		crm_fillings: [
			{
				_id: 'fill-sold', bottle_no: '301', date: todayBjt(), entry_source: 'pda_reweigh',
				operation_id: 'op-301', source_version: 1, consistency_status: 'complete', created_at: 1000,
				reweigh: { measured_at: 1792000000000, label: { company: '新拓能源', bottle_no: '301', tare_weight: 120, gross_weight: 160, net_weight: 40 } }
			},
			{
				_id: 'fill-returned', bottle_no: '302', date: todayBjt(), entry_source: 'pda_reweigh',
				operation_id: 'op-302', source_version: 1, consistency_status: 'complete', created_at: 1000,
				reweigh: { measured_at: 1792000000000, label: { company: '新拓能源', bottle_no: '302', tare_weight: 120, gross_weight: 160, net_weight: 40 } }
			},
			{
				_id: 'fill-pending', bottle_no: '303', date: todayBjt(), entry_source: 'pda_reweigh',
				operation_id: 'op-303', source_version: 1, consistency_status: 'pending', created_at: 1000,
				reweigh: { measured_at: 1792000000000, label: { company: '新拓能源', bottle_no: '303', tare_weight: 120, gross_weight: 160, net_weight: 40 } }
			},
			{
				_id: 'fill-cycle-sold', bottle_no: '304', date: todayBjt(), entry_source: 'pda_reweigh',
				operation_id: 'op-304', source_version: 1, consistency_status: 'complete', created_at: 1000,
				reweigh: { measured_at: 1792000000000, label: { company: '新拓能源', bottle_no: '304', tare_weight: 120, gross_weight: 160, net_weight: 40 } }
			},
			{
				_id: 'fill-concurrent', bottle_no: '305', date: todayBjt(), entry_source: 'pda_reweigh',
				operation_id: 'op-305', source_version: 1, consistency_status: 'complete', created_at: 1000,
				reweigh: { measured_at: 1792000000000, label: { company: '新拓能源', bottle_no: '305', tare_weight: 120, gross_weight: 160, net_weight: 40 } }
			}
		],
		crm_bottle_movements: [{ _id: 'mov-1', bottle_no: '301', type: 'out', created_at: 2000 }],
		crm_return_reweigh_state: [{ _id: retKey('302'), record_id: 'ret-new', consumed_filling_id: '', updated_at: 2000 }],
		crm_bottle_cycle_heads: [
			{ _id: 'head_b304', active_cycle_id: 'cyc-304' },
			{ _id: 'head_b306', active_cycle_id: 'cyc-306' },
			{ _id: 'head_b307', active_cycle_id: 'cyc-307' },
			{ _id: 'head_b308', active_cycle_id: 'cyc-308' }
		],
		crm_bottle_cycles: [
			{ _id: 'cyc-304', state: 'at_customer', sale_out: { source_id: 'sale-old' } },
			{ _id: 'cyc-306', state: 'at_station_weighed_empty' },
			{ _id: 'cyc-307', state: 'on_truck_empty', sale_back: { deferred: false } },
			{ _id: 'cyc-308', state: 'on_truck_empty', sale_back: { deferred: true }, deferred_back_weigh: null }
		],
		crm_filling_labels: []
	}
	const { db } = makeTxDb(tables)
	const labels = createFillingLabels({ db })
	const user = { _id: 'driver-1' }

	// Already sold in crm_bottle_movements -> 404 allows scale fallback if physically eligible.
	assert.equal((await labels.resolveLatestByBottle(user, { bottle_no: '301' })).code, 404)
	// Already returned for next round (no filling reweigh yet) -> 409 BOTTLE_CYCLE_BLOCKED.
	const returnedRes = await labels.resolveLatestByBottle(user, { bottle_no: '302' })
	assert.equal(returnedRes.code, 409)
	assert.equal(returnedRes.error_code, 'BOTTLE_CYCLE_BLOCKED')
	// Filling still pending consistency -> 409.
	assert.equal((await labels.resolveLatestByBottle(user, { bottle_no: '303' })).code, 409)
	// Active cycle at_customer -> 409 BOTTLE_CYCLE_BLOCKED.
	const atCustomerRes = await labels.resolveLatestByBottle(user, { bottle_no: '304', bottle_id: 'b304' })
	assert.equal(atCustomerRes.code, 409)
	assert.equal(atCustomerRes.error_code, 'BOTTLE_CYCLE_BLOCKED')
	// Station empty bottle waiting for filling reweigh -> 409 BOTTLE_CYCLE_BLOCKED (do not mislead driver to connect scale).
	const stationEmptyRes = await labels.resolveLatestByBottle(user, { bottle_no: '306', bottle_id: 'b306' })
	assert.equal(stationEmptyRes.code, 409)
	assert.equal(stationEmptyRes.error_code, 'BOTTLE_CYCLE_BLOCKED')
	assert.match(stationEmptyRes.msg, /补做复秤/)
	// On-truck weighed empty bottle -> 404 NO_FILLING_REWEIGH (cannot reuse old filling for bottle-unit sale).
	const resaleRes = await labels.resolveLatestByBottle(user, { bottle_no: '307', bottle_id: 'b307' })
	assert.equal(resaleRes.code, 404)
	assert.equal(resaleRes.error_code, 'NO_FILLING_REWEIGH')
	assert.match(resaleRes.msg, /上一轮复秤已使用/)
	// On-truck unweighed deferred back bottle -> 409 BOTTLE_CYCLE_BLOCKED.
	const deferredResaleRes = await labels.resolveLatestByBottle(user, { bottle_no: '308', bottle_id: 'b308' })
	assert.equal(deferredResaleRes.code, 409)
	assert.equal(deferredResaleRes.error_code, 'BOTTLE_CYCLE_BLOCKED')

	// Concurrent calls for the same unissued bottle produce one deterministic label without error.
	const [r1, r2] = await Promise.all([
		labels.resolveLatestByBottle(user, { bottle_no: '305' }),
		labels.resolveLatestByBottle(user, { bottle_no: '305' })
	])
	assert.equal(r1.code, 0)
	assert.equal(r2.code, 0)
	assert.equal(r1.data.label_token, r2.data.label_token)
	assert.equal(tables.crm_filling_labels.length, 1)
})

test('usePdaNativeSale never deadlocks busy flag across background/foreground switch while filling lookup is in flight', async () => {
	const shared = loadEsModule('src/services/pda/shared.js', ['normalizeText', 'normalizeBottleNo', 'toNumber', 'todayDate', 'buildDepositPreviewRows'])
	const feedback = loadEsModule('src/services/pda/driverSaleFeedback.js', ['driverBottleCheck', 'driverReceiptWarnings', 'driverSaleWarning', 'driverReceiptSummary', 'driverSaleFeedback'])
	const display = loadEsModule('src/services/pda/weighStatus.js', ['sameWeighDisplay'])
	const draft = loadEsModule('src/services/pda/mobileSaleDraft.js', ['createMobileSaleDraftStore', 'createMobileSaleId', 'cloneMobileSale', 'mobileSaleReceipt', 'canReleaseMobileSubmission'])
	const pricing = loadEsModule('src/services/pda/customer.js', ['resolvePdaCustomerPricing'], shared)
	const location = loadEsModule('src/services/pda/location.js', [
		'PDA_SCAN_LOCATION_SOURCE', 'PDA_FILLING_LABEL_LOCATION_SOURCE', 'PDA_MANUAL_LOCATION_SOURCE',
		'PDA_LOCATION_ERROR_INTERRUPTED_BACKGROUND', 'PDA_LOCATION_ERROR_INTERRUPTED_CONTEXT_CHANGED',
		'normalizePdaScanLocation', 'createPdaScanLocationPending', 'createPdaScanLocationFailure'
	], shared)
	const core = loadEsModule('src/services/pda/bleScaleCore.js', ['createEmptyPdaBleScaleSnapshot', 'quantizeBleScaleWeightKg', 'PDA_BLE_SCALE_DISPLAY_DECIMALS', 'PDA_BLE_SCALE_DIVISION_STEP_KG'], shared)
	const auto = loadEsModule('src/services/pda/autoReturnWeight.js', ['createAutoReweighWeight'])
	const settlement = loadEsModule('src/services/models/settlement.js', ['normalizePaymentMethod', 'normalizePaymentStatus', 'normalizeSettlementMode'])
	const model = loadEsModule('src/services/models/sale.js', ['normalizeSaleDraft'], settlement)
	const sales = loadEsModule('src/services/pda/sale.js', [
		'createPdaBottleSaleForm', 'createPdaOutItem', 'createPdaBackItem', 'applyBottleToSaleRow',
		'syncPdaBackRow', 'validatePdaBottleSaleForm', 'buildMobileSalePayload'
	], { ...display, ...shared, ...draft, ...pricing, ...location, ...model })
	const labelParsing = loadEsModule('src/services/pda/fillingLabel.js', ['parseFillingLabel'])

	const bottleCustomer = { _id: 'cust-b', name: '按瓶客户', default_price_unit: 'bottle', default_unit_price: 200, is_active: true }
	const storage = new Map()
	let resolveSlowLookup, resolveSecondLookup
	const slowLookupPromise = new Promise(r => { resolveSlowLookup = r })
	const secondLookupPromise = new Promise(r => { resolveSecondLookup = r })
	let lookupCount = 0

	const runtime = {
		...feedback, ...display, ...shared, ...draft, ...pricing, ...location, ...core, ...auto, ...sales, ...labelParsing,
		ref: vue.ref, computed: vue.computed, watch: vue.watch, onBeforeUnmount() {},
		syncCurrentUser: async () => ({ code: 0 }),
		getUser: () => ({ _id: 'worker', role: 'superadmin', mobile_sale_defaults: { vehicle_id: 'v1', vehicle_no: '冀A12345' } }),
		canPageAction: () => true,
		uni: {
			getStorageSync: key => storage.get(key),
			setStorageSync: (key, value) => storage.set(key, value),
			removeStorageSync: key => storage.delete(key),
			showActionSheet: ({ success }) => success({ tapIndex: 0 }),
			showModal: ({ success }) => success({ confirm: true })
		},
		watchMobileSaleContext: async id => ({
			code: 0,
			data: {
				customerId: id,
				customer: id ? { ...bottleCustomer, mobile_back_weight_deferred: true } : null,
				bound: false, vehicleId: 'v1', vehicleNo: '冀A12345', version: '1'
			}
		}),
		setMobileSaleVehicleTicket: async () => ({ code: 0 }),
		getPdaCustomerById: async () => ({ code: 0, data: bottleCustomer }),
		resolvePdaCustomerByQrCode: async () => ({ code: 0, data: bottleCustomer }),
		listPdaCustomers: async () => ({ code: 0, data: [bottleCustomer] }),
		findPdaBottleByNo: async no => ({ code: 0, data: { _id: `b${no}`, bottle_no: String(no), tare_weight: 124, is_active: true } }),
		resolvePdaBottleByQrCode: async no => ({ code: 0, data: { _id: `b${no}`, bottle_no: String(no), tare_weight: 124, is_active: true } }),
		resolveFillingLabel: async () => ({ code: 409, msg: '标签无效' }),
		resolveLatestFillingByBottle: async () => {
			lookupCount++
			return lookupCount === 1 ? slowLookupPromise : secondLookupPromise
		},
		previewPdaDepositRows: async () => ({ code: 0, data: { depositRows: [], baseCount: 0, raw: '' } }),
		getPdaBottleScanLocation: async opts => ({ status: 'failed', source: opts?.source, capturedAt: opts?.capturedAt }),
		getPdaSale: async () => ({ code: 404 }),
		submitMobileAppend: async () => ({ code: 0 }),
		getMobileAppendResult: async () => ({ code: 404 }),
		createMobileSale: async id => ({ code: 0, data: { operation_id: id, source_saved: true, processing_state: 'completed', sale_id: 's1' } }),
		closeMissingMobileSale: async id => ({ code: 409, error_code: 'MOBILE_SALE_CLOSED_UNSAVED', data: { source_saved: false, operation_id: id } }),
		getMobileSaleCreateResult: async id => ({ code: 0, data: { operation_id: id, source_saved: true, processing_state: 'completed', sale_id: 's1' } }),
		ensurePdaBleRuntimePermission: async () => ({ code: 0 }),
		enterBarcodeSession: async () => ({ code: 0 }),
		leaveBarcodeSession: async () => {},
		createPdaBleScaleSession: () => ({
			onSnapshot: cb => { cb(core.createEmptyPdaBleScaleSnapshot()); return () => {} },
			beginMeasurement: () => 's1',
			discoverDevices: async () => ({ code: 0, data: [] }),
			updateProfile() {},
			connect: async () => ({ code: 0 }),
			stop: async () => {}
		}),
		usePdaSalePrinter: () => ({ busy: vue.ref(false), arm() {}, confirmed() {}, close() {}, resume() {} })
	}
	const { usePdaSaleForm } = loadEsModule('src/composables/pda/usePdaSaleForm.js', ['usePdaSaleForm'], runtime)
	const { usePdaNativeSale } = loadEsModule('src/composables/pda/usePdaNativeSale.js', ['usePdaNativeSale'], { ...runtime, usePdaSaleForm })

	const vmSale = usePdaNativeSale({ locate: runtime.getPdaBottleScanLocation })
	await vmSale.activate()
	vmSale.selectCustomer(bottleCustomer)
	await vmSale.go(2)

	// Start slow bottle lookup #1 -> busy becomes true.
	const firstAttempt = vmSale.chooseBottle('101', false)
	await new Promise(r => setTimeout(r, 10))
	assert.equal(vmSale.busy.value, true)

	// Backgrounding immediately releases busy so returning to foreground is never deadlocked!
	await vmSale.deactivate()
	assert.equal(vmSale.busy.value, false)
	await vmSale.activate()
	assert.equal(vmSale.busy.value, false)

	// Start new lookup #2 -> busy becomes true for #2.
	const secondAttempt = vmSale.chooseBottle('102', false)
	await new Promise(r => setTimeout(r, 10))
	assert.equal(vmSale.busy.value, true)

	// Stale lookup #1 finishes late: must NOT add bottle 101 and must NOT unlock #2's busy lock!
	resolveSlowLookup({ code: 0, data: { bottle_no: '101', tare_weight: 124, gross_weight: 165.5, net_weight: 41.5, label_token: 'e'.repeat(48) } })
	assert.equal(await firstAttempt, false)
	assert.equal(vmSale.busy.value, true)
	assert.equal(vmSale.outRows.value.length, 0)

	// Lookup #2 completes cleanly and releases busy.
	resolveSecondLookup({ code: 0, data: { bottle_no: '102', tare_weight: 124, gross_weight: 166.5, net_weight: 42.5, label_token: 'f'.repeat(48) } })
	assert.equal(await secondAttempt, true)
	assert.equal(vmSale.busy.value, false)
	assert.equal(vmSale.outRows.value.length, 1)
	assert.equal(vmSale.outRows.value[0].bottleNo, '102')
	await vmSale.deactivate()
})

test('crm-vehicle cargoLoadPrecheck blocks unfilled or un-reweighed bottles on scan and allows verified AT_STATION_FULL bottles', async () => {
	const crypto = require('crypto')
	const { loadHandler } = require(path.join(ROOT, 'scripts/lib/accountingTestHarness.cjs'))
	const { createFakeDb } = require(path.join(ROOT, 'scripts/fakeCloudDb.cjs'))
	const retKey = no => `ret_${crypto.createHash('sha256').update(`return-reweigh-state/1:${no}`).digest('hex').slice(0, 40)}`
	const { db, table } = createFakeDb()
	const user = { _id: 'driver-1', username: '司机', token: 'drv-tok', role: 'pda_operator', mobile_sale_defaults: { vehicle_id: 'veh-1', vehicle_no: '冀A12345' } }
	table('crm_users').push(user)
	table('crm_vehicles').push({ _id: 'veh-1', plate_no: '冀A12345', is_active: true })
	table('crm_bottle_cycle_config').push({ _id: 'active', enabled: true, mode: 'enforced', cutoff_day: '2026-12-22' })
	table('crm_bottles').push(
		{ _id: 'b-255', bottle_no: '255', tare_weight: 124, is_active: true },
		{ _id: 'b-347', bottle_no: '347', tare_weight: 122, is_active: true },
		{ _id: 'b-348', bottle_no: '348', tare_weight: 120, is_active: true },
		{ _id: 'b-101', bottle_no: '101', tare_weight: 124, is_active: true }
	)
	table('crm_bottle_cycle_heads').push(
		{ _id: 'head_b-255', bottle_id: 'b-255', bottle_no: '255', state: 'at_station_weighed_empty', bootstrap_complete: true, active_cycle_id: 'cyc-255' },
		{ _id: 'head_b-347', bottle_id: 'b-347', bottle_no: '347', state: 'at_station_unloaded', bootstrap_complete: true, active_cycle_id: 'cyc-347' },
		{ _id: 'head_b-101', bottle_id: 'b-101', bottle_no: '101', state: 'at_station_full', filling_id: 'fill-101', bootstrap_complete: true, active_cycle_id: 'cyc-101' }
	)
	table('crm_return_reweigh_state').push(
		{ _id: retKey('348'), record_id: 'ret-348', consumed_filling_id: '' }
	)
	table('crm_fillings').push({
		_id: 'fill-101', bottle_no: '101', date: todayBjt(), entry_source: 'pda_reweigh',
		consistency_status: 'complete', created_at: Date.now() - 1000,
		reweigh: { label: { company: '新拓能源', bottle_no: '101', tare_weight: 124, gross_weight: 165.5, net_weight: 41.5 } }
	})

	const main = loadHandler('crm-vehicle', db)
	const precheck255 = await main({ token: 'drv-tok', action: 'cargoLoadPrecheck', data: { vehicleId: 'veh-1', bottleId: 'b-255', bottleNo: '255' } })
	assert.equal(precheck255.code, 422)
	assert.match(precheck255.msg, /禁止装车/)

	const precheck347 = await main({ token: 'drv-tok', action: 'cargoLoadPrecheck', data: { vehicleId: 'veh-1', bottleId: 'b-347', bottleNo: '347' } })
	assert.equal(precheck347.code, 422)
	assert.match(precheck347.msg, /禁止装车/)

	const precheck348 = await main({ token: 'drv-tok', action: 'cargoLoadPrecheck', data: { vehicleId: 'veh-1', bottleId: 'b-348', bottleNo: '348' } })
	assert.equal(precheck348.code, 422)
	assert.match(precheck348.msg, /尚未做灌装复秤/)

	const precheck101 = await main({ token: 'drv-tok', action: 'cargoLoadPrecheck', data: { vehicleId: 'veh-1', bottleId: 'b-101', bottleNo: '101' } })
	assert.equal(precheck101.code, 0)
	assert.equal(precheck101.data.fillingId, 'fill-101')
})

test('bottleCycleReport summarizes missing-fill and web-manual bypass outs without flagging direct resale', () => {
	const { summarizeCycles } = require(path.join(ROOT, 'uniCloud-alipay/cloudfunctions/common/bottleCycleReport.js'))
	const cycles = [
		{
			_id: 'cyc-255', bottle_no: '255', status: 'open', state: 'at_customer', origin: 'web_manual_bootstrap',
			fillings: [],
			bypasses: [{ type: 'web_manual_sale_out', at: 2000 }],
			transition_anomalies: [],
			sale_out: { sale_date: '2026-12-26', plate: '冀A12345', customer_name: '按瓶客户B', gross_weight: 165, at: 2000 }
		},
		{
			_id: 'cyc-resale', bottle_no: '307', status: 'open', state: 'at_customer', origin: 'direct_resale_on_truck',
			fillings: [],
			bypasses: [],
			transition_anomalies: [],
			sale_out: { sale_date: '2026-12-26', plate: '冀A12345', customer_name: '客户C', gross_weight: 140, at: 3000 }
		}
	]
	const summary = summarizeCycles(cycles)
	assert.equal(summary.totals.bypass_out_count, 1)
	assert.equal(summary.totals.missing_fill_out_count, 1)
	assert.equal(summary.rankings.bypass_out_items.length, 1)
	assert.equal(summary.rankings.bypass_out_items[0].bottle_no, '255')
	assert.match(summary.rankings.bypass_out_items[0].reason_text, /缺本轮灌装复秤/)
	assert.match(summary.rankings.bypass_out_items[0].reason_text, /电脑旁路出瓶/)
})

test('temporary_bypass_bottle_nos allows 255/347 through cargo load, filling lookup, and bottle sale while still blocking others and tightening immediately when cleared', async () => {
	const { loadHandler } = require(path.join(ROOT, 'scripts/lib/accountingTestHarness.cjs'))
	const { createFakeDb } = require(path.join(ROOT, 'scripts/fakeCloudDb.cjs'))
	const today = todayBjt()
	const todayMonth = today.slice(0, 7)

	// 1. Cargo precheck + filling lookup with temporary bypass on 255 & 347
	const { db: cargoDb, table: cargoTable } = createFakeDb()
	const drv = { _id: 'driver-1', username: '司机', token: 'drv-tok', role: 'pda_operator', mobile_sale_defaults: { vehicle_id: 'veh-1', vehicle_no: '冀A12345' } }
	cargoTable('crm_users').push(drv)
	cargoTable('crm_vehicles').push({ _id: 'veh-1', plate_no: '冀A12345', is_active: true })
	cargoTable('crm_bottle_cycle_config').push({
		_id: 'active', enabled: true, mode: 'enforced', cutoff_day: '2026-12-22',
		temporary_bypass_bottle_nos: ['255', '347']
	})
	cargoTable('crm_bottles').push(
		{ _id: 'b-255', bottle_no: '255', tare_weight: 124, is_active: true },
		{ _id: 'b-347', bottle_no: '347', tare_weight: 122, is_active: true },
		{ _id: 'b-999', bottle_no: '999', tare_weight: 120, is_active: true }
	)
	cargoTable('crm_bottle_cycle_heads').push(
		{ _id: 'head_b-255', bottle_id: 'b-255', bottle_no: '255', state: 'at_station_weighed_empty', bootstrap_complete: true, active_cycle_id: 'cyc-255' },
		{ _id: 'head_b-347', bottle_id: 'b-347', bottle_no: '347', state: 'at_station_unloaded', bootstrap_complete: true, active_cycle_id: 'cyc-347' },
		{ _id: 'head_b-999', bottle_id: 'b-999', bottle_no: '999', state: 'at_station_weighed_empty', bootstrap_complete: true, active_cycle_id: 'cyc-999' }
	)
	cargoTable('crm_bottle_cycles').push(
		{ _id: 'cyc-255', bottle_id: 'b-255', bottle_no: '255', status: 'open', state: 'at_station_weighed_empty', revision: 1, event_keys: [] },
		{ _id: 'cyc-347', bottle_id: 'b-347', bottle_no: '347', status: 'open', state: 'at_station_unloaded', revision: 1, event_keys: [] },
		{ _id: 'cyc-999', bottle_id: 'b-999', bottle_no: '999', status: 'open', state: 'at_station_weighed_empty', revision: 1, event_keys: [] }
	)

	const vehicleMain = loadHandler('crm-vehicle', cargoDb)
	assert.equal((await vehicleMain({ token: 'drv-tok', action: 'cargoLoadPrecheck', data: { vehicleId: 'veh-1', bottleId: 'b-255', bottleNo: '255' } })).code, 0)
	assert.equal((await vehicleMain({ token: 'drv-tok', action: 'cargoLoadPrecheck', data: { vehicleId: 'veh-1', bottleId: 'b-347', bottleNo: '347' } })).code, 0)
	// Non-whitelisted bottle 999 is still strictly blocked!
	assert.equal((await vehicleMain({ token: 'drv-tok', action: 'cargoLoadPrecheck', data: { vehicleId: 'veh-1', bottleId: 'b-999', bottleNo: '999' } })).code, 422)

	// Filling lookup returns temporary_bypass=true for 255/347, while still blocking 999.
	const labels = createFillingLabels({ db: cargoDb })
	const lookup255 = await labels.resolveLatestByBottle(drv, { bottle_no: '255', bottle_id: 'b-255' })
	assert.equal(lookup255.code, 0)
	assert.equal(lookup255.data.temporary_bypass, true)
	const lookup999 = await labels.resolveLatestByBottle(drv, { bottle_no: '999', bottle_id: 'b-999' })
	assert.equal(lookup999.code, 409)
	assert.equal(lookup999.error_code, 'BOTTLE_CYCLE_BLOCKED')

	// 2. End-to-end crm-sale createMobileV1 for 255 under enforced cycle + temporary bypass
	const saleTables = {
		crm_users: [drv],
		crm_vehicles: [{ _id: 'veh-1', plate_no: '冀A12345', is_active: true }],
		crm_accounts: ['1122', '6001', '1001'].map(code => ({
			_id: 'account-' + code, code, name: 'Test ' + code, type: code === '6001' ? 'revenue' : 'asset',
			direction: code === '6001' ? 'credit' : 'debit', level: 1, parent_code: null, is_active: true, version: 1
		})),
		crm_periods: [{ _id: 'period-' + todayMonth, period: todayMonth, status: 'open', version: 1, revision: 1 }],
		crm_customers: [{ _id: 'cust-b', name: '按瓶客户B', default_price_unit: 'bottle', default_unit_price: 200, is_active: true }],
		crm_bottles: [
			{ _id: 'b-255', bottle_no: '255', tare_weight: 124, is_active: true, status: 'in_station' },
			{ _id: 'b-999', bottle_no: '999', tare_weight: 120, is_active: true, status: 'in_station' }
		],
		crm_bottle_cycle_config: [{
			_id: 'active', enabled: true, mode: 'enforced', cutoff_day: '2026-12-22',
			temporary_bypass_bottle_nos: ['255', '347']
		}],
		crm_bottle_cycle_heads: [
			{ _id: 'head_b-255', bottle_id: 'b-255', bottle_no: '255', state: 'at_station_weighed_empty', bootstrap_complete: true, active_cycle_id: 'cyc-255', revision: 1 },
			{ _id: 'head_b-999', bottle_id: 'b-999', bottle_no: '999', state: 'at_station_weighed_empty', bootstrap_complete: true, active_cycle_id: 'cyc-999', revision: 1 }
		],
		crm_bottle_cycles: [
			{ _id: 'cyc-255', bottle_id: 'b-255', bottle_no: '255', status: 'open', state: 'at_station_weighed_empty', tare_weight: 124, fillings: [], loads: [], full_unloads: [], bypasses: [], transition_anomalies: [], revision: 1, event_keys: [] },
			{ _id: 'cyc-999', bottle_id: 'b-999', bottle_no: '999', status: 'open', state: 'at_station_weighed_empty', tare_weight: 120, fillings: [], loads: [], full_unloads: [], bypasses: [], transition_anomalies: [], revision: 1, event_keys: [] }
		],
		crm_sale_records: [],
		[M.OPERATIONS]: []
	}
	const { db: saleDb } = makeTxDb(saleTables)
	const saleFile = path.join(ROOT, 'uniCloud-alipay/cloudfunctions/crm-sale/index.js')
	const saleCtx = {
		exports: {},
		require: createRequire(saleFile),
		uniCloud: {
			database: () => saleDb,
			callFunction: async () => ({ result: { code: 0, data: { job_id: 'job-1', done: true, status: 'completed', completion: 'complete', applied_amount: 0, unresolved_count: 0 } } })
		},
		console: { log() {}, warn() {}, error() {} },
		Date, Math, Set, Map, Buffer, process, setTimeout, clearTimeout
	}
	vm.runInNewContext(fs.readFileSync(saleFile, 'utf8'), saleCtx, { filename: saleFile })
	const invokeSale = (action, data) => saleCtx.exports.main({ action, data, token: 'drv-tok' }, {})

	const makeBypassPayload = (bottleId, bottleNo, tare) => ({
		base: {
			date: today, customerId: 'cust-b', settlementCustomerId: 'cust-b', customerName: '按瓶客户B',
			delivery1: '司机', delivery2: '', vehicleId: 'veh-1', carNo: '冀A12345', remark: '',
			bizMode: 'bottle', priceUnit: 'bottle', settlementMode: 'sale', unitPrice: 200,
			mobileBackWeightDeferred: true, paymentStatus: 'unpaid', paymentMethod: 'on_account',
			amountReceived: 0, roundingAmount: 0, applyOffsetCredit: false, offsetEnabled: false
		},
		outRows: [{ bottle_no: bottleNo, bottle_id: bottleId, gross: tare + 0.5, tare, net: 0.5, weight_source: 'temporary_bottle_bypass' }],
		backRows: [],
		depositRows: [{ bottle_no: bottleNo, bottle_id: bottleId }],
		agentSaleRows: [],
		ignore_bottle_flow_warning: true
	})

	// Bottle 999 not in temporary whitelist -> rejected!
	const res999 = await invokeSale('createMobileV1', { operation_id: 'bypass-op-999', payload: makeBypassPayload('b-999', '999', 120) })
	assert.equal(res999.code, 409)

	// Bottle 255 in temporary whitelist -> succeeds and records temporary_bypass_sale_out for post-hoc reconciliation!
	const res255 = await invokeSale('createMobileV1', { operation_id: 'bypass-op-255', payload: makeBypassPayload('b-255', '255', 124) })
	assert.equal(res255.code, 0, res255.msg || JSON.stringify(res255))
	const newCycle255 = saleTables.crm_bottle_cycles.find(c => c.bottle_no === '255' && c.origin === 'temporary_bypass_sale_out')
	assert.ok(newCycle255)
	assert.equal(newCycle255.state, 'at_customer')
	assert.ok(newCycle255.bypasses.some(b => b.type === 'temporary_bypass_sale_out'))
	const { summarizeCycles } = require(path.join(ROOT, 'uniCloud-alipay/cloudfunctions/common/bottleCycleReport.js'))
	const report255 = summarizeCycles([newCycle255])
	assert.equal(report255.totals.bypass_out_count, 1)
	assert.equal(report255.totals.missing_fill_out_count, 1)
	assert.match(report255.rankings.bypass_out_items[0].reason_text, /缺本轮灌装复秤/)
	assert.match(report255.rankings.bypass_out_items[0].reason_text, /临时放行出瓶\(待补复秤\)/)

	// Clearing temporary_bypass_bottle_nos immediately tightens without code redeploy!
	cargoTable('crm_bottle_cycle_config')[0].temporary_bypass_bottle_nos = []
	assert.equal((await vehicleMain({ token: 'drv-tok', action: 'cargoLoadPrecheck', data: { vehicleId: 'veh-1', bottleId: 'b-347', bottleNo: '347' } })).code, 422)
	assert.equal((await labels.resolveLatestByBottle(drv, { bottle_no: '347', bottle_id: 'b-347' })).code, 409)
})
