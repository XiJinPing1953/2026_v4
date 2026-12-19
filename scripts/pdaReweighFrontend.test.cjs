'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const vue = require('vue')
const copy = value => JSON.parse(JSON.stringify(value))
const tick = () => new Promise(resolve => setImmediate(resolve))
function load(file, names, globals = {}) {
	const source = fs.readFileSync(file, 'utf8').replace(/^import[\s\S]*?\bfrom\s+['"][^'"]+['"]\s*\n/gm, '').replace(/^export /gm, '')
	return vm.runInNewContext(`${source}\n;({${names.join(',')}})`, { Date, Math, Promise, console, ...globals })
}
const asyncStorage = load('src/services/pda/asyncStorage.js', ['readPdaStorage'], { setTimeout, clearTimeout })
const display = load('src/services/pda/weighStatus.js', ['sameWeighDisplay'])
const autoWeight = load('src/services/pda/autoReturnWeight.js', ['createAutoReweighWeight', 'createFloorReweighWeight', 'FLOOR_REWEIGH_POLICY'])
const draft = load('src/services/pda/reweighDraft.js', ['createReweighDraftStore', 'createReweighId', 'cloneReweigh', 'reweighReceipt', 'validReweighEntry', 'readReweighDraft', 'readReweighDraftAsync', 'reweighDraftKey', 'isSameReturnReweighRound'])
const work = load('src/services/pda/reweighWorkStore.js', ['createReweighWorkStore', 'readReweighHistorySnapshot'], { ...draft })
function harness(t, options = {}) {
	let clock = Date.now(), weightFrame
	class TestDate extends Date { static now() { return clock } }
	const storage = options.storage || new Map()
	const requests = [], previews = [], confirmations = [], roundRequests = []
	let round = options.round === null ? null : { _id: 'round-1', created_at: Date.now(), bottle_count: 0, ...options.round }
	const countedBottles = new Set()
	let owner = options.owner || 'u1', listener, scanner, sequence = 0, stopped = 0
	let latest = { is_connected: false, is_online: false, is_stable: false, weight_kg: null, session_id: '', stable_seq: 0 }
	const modalResults = [...(options.modalResults || [])]
	const emit = value => { latest = { ...latest, ...value }; listener?.(latest) }
	let scale = {
		onSnapshot(fn) { listener = fn; fn(latest); return () => { listener = null } },
		beginMeasurement() { const id = `sample-${++sequence}`; emit({ session_id: id, measurement_started_at: Date.now() - 10, stable_seq: 0, is_stable: false, is_online: false }); return id },
		async stop() { stopped++; emit({ is_connected: false, is_online: false, session_id: `stopped-${++sequence}` }) },
		async disconnect() { emit({ is_connected: false, is_online: false, session_id: `stopped-${++sequence}` }) },
		updateProfile() {}, async connect() { emit({ is_connected: true }); return { code: 0 } },
		getSnapshot() { return { ...latest } },
		async writeCalibrationCommand(bytes, id) { options.calibrationWrites?.push({ bytes: [...bytes], id }) },
		async discoverDevices() { return { code: 0, data: [{ deviceId: 'AA:BB:CC:DD:EE:FF', name: 'NVK' }] } }
	}
	function preview(params) {
		const gross = params.gross_weight ?? null
		return { code: 0, data: { mode: options.mode || 'create', date: '2026-10-19-14', bottle: { _id: 'b1', bottle_no: params.bottle_no, tare_weight: 100, max_fill_weight_kg: options.maxKg ?? null },
			basis: { sale_id: 's1', item_index: 0, date: '2026-10-18', gross_weight: 105, source_updated_at: 1 }, context_hash: 'context-1',
			filling: options.mode === 'correct' ? { _id: 'f1', source_version: 'v2', weight_end: 119, actual_net_weight: 14, fill_weight: 14, reweigh: { gross_weight: 119, net_weight: 19 } } : null,
			gross_weight: gross, net_weight: gross == null ? null : gross - 100, fill_weight: gross == null ? null : gross - 105,
			label: gross == null ? null : { company: '新拓能源', bottle_no: params.bottle_no, tare_weight: 100, gross_weight: gross, net_weight: gross - 100 } } }
	}
	let displayTick, bleEvent, connectionEvent
	const realSources = ['floorScaleDisplay','autoReturnWeight','floorScaleProtocol','floorScaleDiagnostic','floorScaleSession'].map(name => fs.readFileSync(`src/services/pda/${name}.js`, 'utf8').replace(/^import .*\n/gm,'').replace(/^export /gm,'')).join('\n')
	const real = options.realFloor ? vm.runInNewContext(realSources + '\n;({createFloorScaleSession,FLOOR_SCALE_SERVICE_ID,FLOOR_SCALE_NOTIFY_ID,FLOOR_SCALE_WRITE_ID})', {
		Date: TestDate, setTimeout, clearTimeout, ArrayBuffer, Uint8Array,
		setInterval: fn => { displayTick = fn; return 1 }, clearInterval: () => { displayTick = null }
	}) : null
	const ble = real ? {
		openBluetoothAdapter: o=>o.success({}), createBLEConnection:o=>o.success({}),closeBLEConnection:o=>o.success({}),notifyBLECharacteristicValueChange:o=>o.success({}),
		getBLEDeviceServices:o=>o.success({services:[{uuid:real.FLOOR_SCALE_SERVICE_ID}]}),
		getBLEDeviceCharacteristics:o=>o.success({characteristics:[{uuid:real.FLOOR_SCALE_NOTIFY_ID,properties:{notify:true}}]}),
		onBLECharacteristicValueChange:fn=>{bleEvent=fn},onBLEConnectionStateChange:fn=>{connectionEvent=fn}
	} : {}
	if (real) storage.set('pda_floor_scale_bound_device_v1',{deviceId:'floor-1'})
	const onDestroy = []
	const stateModule = load('src/composables/pda/usePdaReweigh.js', ['usePdaReweigh', 'reweighChangeText'], {
		...asyncStorage, ...display, ...draft, ...work, ...autoWeight, Date: TestDate, ref: vue.ref, shallowRef: vue.shallowRef, computed: vue.computed, onBeforeUnmount: fn => onDestroy.push(fn),
		forgetSavedReweighOperations: () => {}, getUser: () => ({ _id: owner }), canPageAction: () => options.canCreate !== false,
		getPdaBleScaleCapabilities: () => ({ transport: options.web ? 'web' : 'native', supported: true }),
		createPdaBleScaleSession: profile => { assert.equal(profile.preserveMeasurementOnReadTimeout, true); weightFrame = profile.onWeightFrame; return scale }, createEmptyPdaBleScaleSnapshot: () => ({ ...latest }),
		createFloorScaleNativeRuntime: runtime => runtime, createFloorScaleSession: (runtime, callbacks) => { weightFrame = callbacks.onWeightFrame; if(real) scale = real.createFloorScaleSession(runtime,callbacks); return scale },
		ensurePdaBleRuntimePermission: async () => ({ code: 0 }), quantizeBleScaleWeightKg: value => Math.round(value * 2) / 2,
		normalizeBottleNo: value => String(value || '').trim().toUpperCase(),
		enterBarcodeSession: async ({ onResult }) => { scanner = onResult; return { code: 0 } }, leaveBarcodeSession: async () => {},
		resolvePdaBottleByQrCode: options.resolveQr || (async text => ({ code: 0, data: { _id: 'b1', bottle_no: text } })),
		lookupHebeiReturnBottle: options.hebeiLookup || (async bottle => ({ code: 0, data: {
			bottle_id: bottle._id, bottle_no: bottle.bottle_no, inner_no: bottle.bottle_no, product_no: 'P' + bottle.bottle_no } })),
		previewReweighV1: async params => { previews.push(copy(params)); return options.preview ? options.preview(params, previews.length, preview(params)) : preview(params) },
		createReweighV1: async payload => { requests.push({ mode: 'create', payload: copy(payload) }); return options.send ? options.send(payload, requests.length) : { code: 0, data: { operation_id: payload.operation_id, complete: true, saved_total: 1, _id: 'f1' } } },
		correctReweighV1: async payload => { requests.push({ mode: 'correct', payload: copy(payload) }); return { code: 0, data: { operation_id: payload.operation_id, complete: true, saved_total: 1, _id: payload.filling_id } } },
		getReweighOperationV1: options.query || (async () => ({ code: 404, msg: '操作未找到' })),
		retryReweighOperationV1: options.retry || (async operationId => ({ code: 0, data: { operation_id: operationId, complete: true, saved_total: 1, _id: 'f1' } })),
		listReturnReweighRoundRecordsV1: options.historyQuery || (async () => ({ code: 0, data: { rows: [], has_more: false, next_cursor: '' } })),
		getReturnReweighRoundV1: async () => ({ code: 0, data: { round: copy(round) } }),
		endReturnReweighRoundV1: async payload => { if (options.endRound) return options.endRound(payload); round = null; return { code: 0, data: { ended_round_id: payload.round_id, round: null } } },
		startReturnReweighRoundV1: async payload => {
			roundRequests.push(copy(payload))
			if (options.startRound) return options.startRound(payload, roundRequests.length)
			round = { _id: payload.round_id, created_at: Date.now(), bottle_count: 0 }; countedBottles.clear()
			return { code: 0, data: { round: copy(round) } }
		},
		previewReturnReweighV1: async params => {
			previews.push(copy(params))
			const result = preview(params); delete result.data.basis; delete result.data.label; delete result.data.fill_weight
			result.data.round = copy(round); result.data.previous = options.previous || null
			return options.preview ? options.preview(params, previews.length, result) : result
		},
		registerReturnScanV1: async params => {
			previews.push(copy(params))
			const result = preview(params)
			if (params.bottle_id !== result.data.bottle._id) return { code:409, msg:'扫码瓶档已变化，请重新扫码' }
			result.data.round = copy(round)
			if (result.data.bottle.max_fill_weight_kg != null) result.data.hebei_due_at = params.scanned_at + 900000
			return result
		},
		saveReturnReweighV1: async payload => {
			requests.push({ mode: 'return', payload: copy(payload) })
			if (options.send) return options.send(payload, requests.length)
			countedBottles.add(payload.bottle_no); round.bottle_count = countedBottles.size
			return { code: 0, data: { operation_id: payload.operation_id, complete: true, saved_total: 1, _id: 'r1', round: copy(round) } }
		},
		getReturnReweighV1: options.query || (async () => ({ code: 404, msg: '操作未找到' })),
		uni: {
			...ble,
			...(options.asyncStorage ? { getStorage: options.asyncStorage, getStorageInfo: p => p.success({ keys: [...storage.keys()] }) } : {}),
			getStorageSync: key => { clock += options.storageDelayMs || 0; options.onStorageRead?.(key); return storage.get(key) }, setStorageSync: (key, value) => { clock += options.storageDelayMs || 0; options.onStorageWrite?.(key); if (options.storageFails) throw new Error('quota'); storage.set(key, value) },
			showModal: params => { confirmations.push({ title: params.title, content: params.content }); params.success({ confirm: modalResults.length ? modalResults.shift() : true }) },
			showActionSheet: params => params.success({ tapIndex: 0 })
		}
	})
	const form = stateModule.usePdaReweigh({ mode: options.returnMode ? 'return' : 'filling', printing: options.printing, scaleMode: options.floor ? 'floor' : 'hanging' })
	t.after(() => onDestroy.forEach(fn => fn()))
	async function start() { await form.activate(); if(real) { assert.equal(await form.connect(),true); return }; emit({ is_connected: true, ...(options.floor ? { is_online: true, sampled_at: Date.now(), device_id: 'floor-1', connection_key: 'connection-1', can_calibrate: true } : {}) }) }
	function frames(weight, duration = 3100, evidence = {}) { for (let i = 0; i <= duration; i += 100) { clock += 100; if(options.floor) emit({is_online:true,qualified_frame:true,weight_kg:weight,sampled_at:clock}); weightFrame({ session_id: latest.session_id, sampled_at: clock, display_kg: Math.round(weight * 2) / 2, raw_kg: weight, device_id: options.floor ? 'floor-1' : 'NVK-1', raw: String(weight), ...evidence }) } }
	async function measure(bottle = '101', gross = 120) {
		await start(); await form.selectBottle(bottle)
		emit({ weight_kg: gross, sampled_at: Date.now(), is_connected: true, is_online: true, is_stable: true, stable_seq: 1, device_id: 'NVK-1', frame_raw: 'ST,+01200kg' })
		frames(gross)
		await tick()
	}
	function packet(kg, stamp, status=0) {
		const b=[0xaa,3,1,23,0,16,34,0,0,0,0,0], w=Array(8);let n=BigInt.asUintN(64,BigInt(Math.round(kg*1e6)))
		for(let i=7;i>=0;i--){w[i]=Number(n&255n);n>>=8n};b.push(...w,status,(stamp>>8)&255,stamp&255);b[4]=b.reduce((a,v)=>a^v,0);return b
	}
	function bytes(value, ms=100, receivedAt) { clock+=ms;bleEvent({deviceId:'floor-1',serviceId:real.FLOOR_SCALE_SERVICE_ID,characteristicId:real.FLOOR_SCALE_NOTIFY_ID,value:Uint8Array.from(value).buffer,receivedAt:receivedAt ?? clock}) }
	return { packet, bytes, viewTick:()=>displayTick?.(), advance:ms=>{clock+=ms}, now:()=>clock, disconnectNative:()=>connectionEvent({deviceId:'floor-1',connected:false}), pause: ms => { clock += ms; emit({ is_online: false, is_stable: false, weight_kg: null, error_code: 'read_timeout' }) }, frames, form, storage, requests, previews, confirmations, roundRequests, emit, start, measure, module: stateModule, scan: text => scanner({ rawText: text }), setOwner: value => { owner = value }, stopped: () => stopped }
}

test('return scans look up the current Hebei archive without waiting to weigh; stale replies cannot cross bottles', async t => {
	for (const floor of [false,true]) {
		const reads = []
		const h = harness(t,{returnMode:true,floor,maxKg:56,
			resolveQr: async (raw,options) => { assert.equal(options.fresh,true); return {code:0,data:{_id:'b1',bottle_no:raw}} },
			hebeiLookup:(bottle,options)=>new Promise(resolve=>reads.push({bottle,options,resolve}))})
		await h.start()
		await h.scan('371')
		assert.equal(reads.length,1)
		assert.equal(h.previews[0].bottle_id,'b1')
		assert.equal(h.form.current.value.hebeiDueAt,h.previews[0].scanned_at+900000)
		assert.match(h.form.hebeiArchiveHint.value,/正在核对/)
		h.frames(120,3100)
		h.frames(120,0)
		assert.equal(h.form.current.value.grossWeight,120)
		assert.equal(await h.form.submit(),true)
		assert.equal(await h.form.nextBottle(),true)
		await h.scan('372')
		assert.equal(reads.length,2)
		assert.equal(reads[0].options.isResponseCurrent(),false)
		reads[0].resolve({code:409,msg:'old response'})
		await tick()
		assert.match(h.form.hebeiArchiveHint.value,/正在核对/)
		reads[1].resolve({code:0,data:{bottle_id:'b1',bottle_no:'372',inner_no:'H372',product_no:'P372'}})
		await tick()
		assert.match(h.form.hebeiArchiveHint.value,/H372.*P372.*56 kg/)
	}
})

test('return lookup failure allows a same-bottle retry without altering measurements',async t=>{
	let calls=0
	const h=harness(t,{returnMode:true,hebeiLookup:async bottle=>++calls===1?{code:409,msg:'河北查询超时'}:
		{code:0,data:{bottle_id:bottle._id,bottle_no:bottle.bottle_no,inner_no:'H371',product_no:'P371'}}})
	await h.start(); await h.scan('371'); await tick()
	assert.match(h.form.hebeiArchiveHint.value,/待核.*重扫/)
	h.frames(120,3100);h.frames(120,0)
	const capture=copy(h.form.current.value.capture)
	await h.scan('372')
	assert.equal(calls,1)
	await h.scan('371'); await tick()
	assert.equal(calls,2)
	assert.match(h.form.hebeiArchiveHint.value,/已匹配.*限值表无此瓶号/)
	assert.deepEqual(copy(h.form.current.value.capture),capture)
	await h.scan('371')
	assert.equal(calls,2)
})

test('reassigned scan, manual selection, and post-fill scans never query a return archive',async t=>{
	let calls=0
	const options={hebeiLookup:async()=>{calls++},resolveQr:async()=>({code:0,data:{_id:'different',bottle_no:'371'}})}
	const r=harness(t,{...options,returnMode:true})
	await r.start();await r.scan('371')
	assert.match(r.form.error.value,/瓶档已变化/)
	assert.equal(r.form.current.value.bottleNo,'')
	await r.form.selectBottle('371')
	const f=harness(t,options);await f.start();await f.scan('371')
	assert.equal(calls,0)
})

test('回瓶和罐装复秤都在连续3秒同重量后采集', async t => {
	for (const returnMode of [true, false]) {
		const h = harness(t, { returnMode }); await h.start(); await h.form.selectBottle('101')
		h.frames(120, 2900); assert.equal(h.form.current.value.capture, null)
		h.frames(120, 0); assert.equal(h.form.current.value.grossWeight, 120)
		assert.equal(h.form.current.value.capture.stable, true)
	}
})

test('floor round ends visibly, persists across restart, and stays separate from hanging drafts', async t => {
	const h = harness(t, { floor: true }); await h.start()
	const id = h.form.round.value._id
	h.form.current.value = { ...h.form.current.value, bottleNo: '101', roundId: id,
		frozen: { mode: 'create', payload: { operation_id: h.form.current.value.operationId, bottle_no: '101' } },
		receipt: { saved: true, complete: true } }
	h.form.round.value = { ...h.form.round.value, bottle_count: 1, bottle_nos: ['101'] }
	assert.equal(await h.form.endRound(), true)
	assert.equal(h.form.round.value, null); assert.equal(h.form.history.value.length, 0)
	assert.ok(h.storage.has('crm_pda_floor_reweigh_v1:u1:work-v3')); assert.ok([...h.storage.keys()].some(key => key.includes('floor_reweigh_v1:u1:work-v3:archive:'))); assert.equal(h.storage.has('crm_pda_reweigh_v1:u1'), false)
	await h.form.deactivate()
	const restored = harness(t, { floor: true, storage: h.storage }); await restored.start()
	assert.equal(restored.form.round.value, null); assert.equal(restored.form.history.value.length, 0)
	assert.equal(await restored.form.selectBottle('102'), false)
	assert.equal(await restored.form.startRound(), true)
	assert.ok(restored.form.round.value._id); assert.equal(restored.form.round.value.bottle_count, 0)
})
test('floor cannot end a round with an unfinished bottle', async t => {
	const h = harness(t, { floor: true }); await h.start(); await h.form.selectBottle('101')
	const id = h.form.round.value._id
	assert.equal(await h.form.endRound(), false); assert.equal(h.form.round.value._id, id)
	assert.match(h.form.error.value, /保存或放弃/)
})
test('floor rejects legacy drafts without a bottle-specific floor capture', async t => {
	const h = harness(t, { floor: true }); await h.start(); await h.form.selectBottle('101')
	h.form.current.value.capture = { stable: true, sampled_at: Date.now(), device_id: 'floor-1' }
	h.form.current.value.grossWeight = 120
	assert.equal(await h.form.submit(), false)
	assert.equal(h.requests.length, 0)
	assert.match(h.form.error.value, /有效地秤重量/)
})
test('floor scan, stable weight, create or correct, arm printing and dedicated count', async t => {
	for (const mode of ['create', 'correct']) {
		const armed = [], printing = { arm: entry => armed.push(entry.operationId), close() {} }
		const h = harness(t, { floor: true, mode, printing }); await h.start()
		await h.scan('101'); h.frames(120.19, 1400); assert.equal(h.form.current.value.capture.stable, false)
		h.frames(120.19, 200); assert.equal(h.form.current.value.grossWeight, 120)
		assert.equal(await h.form.submit(), true); assert.equal(h.requests.length, 1)
		const { payload } = h.requests[0]; assert.equal(h.requests[0].mode, mode)
		assert.equal(payload.capture.scale_type, 'floor'); assert.equal(payload.capture.bottle_no, '101')
		assert.equal(payload.capture.gross_kg, payload.gross_weight); assert.deepEqual(armed, [payload.operation_id])
		assert.equal(h.form.round.value.bottle_count, 1)
	}
})
test('floor saved follow-ups do not trap the round or change independent calibration records', async t => {
	const storage = new Map([['crm_pda_floor_calibration_v1', JSON.stringify({version:1, ownerId:'technician', zeroFor:'', pending:null, requiresReview:false, lastVerified:{kind:'mass',deviceId:'floor-1'}})]])
	const h = harness(t, { storage, floor: true,
		send: async p => ({code:0, data:{operation_id:p.operation_id,saved_total:1,complete:false}}) })
	await h.start(); await h.scan('101'); h.frames(120); assert.equal(await h.form.submit(),true)
	assert.equal(await h.form.endRound(),true); assert.equal(h.form.localRoundEnded.value,true)
	const restored = harness(t, {storage,floor:true}); await restored.start()
	assert.equal(restored.form.round.value,null); assert.equal(await restored.form.startRound(),true)
	assert.equal(restored.form.localRoundEnded.value,false)
})
test('floor end preserves round and pending operation on failure or uncertain save', async t => {
	const options = { floor: true }, h = harness(t, options); await h.start()
	const id = h.form.round.value._id
	h.form.current.value = { ...h.form.current.value, bottleNo: '101', roundId: id, frozen: { mode: 'create', payload: { operation_id: h.form.current.value.operationId, bottle_no: '101' } }, receipt: { saved: false, complete: false } }
	assert.equal(await h.form.endRound(), false); assert.equal(h.form.round.value._id, id)
	h.form.current.value = { ...h.form.current.value, receipt: { saved: true, complete: true } }
	options.storageFails = true
	assert.equal(await h.form.endRound(), false); assert.equal(h.form.round.value._id, id); assert.equal(h.form.current.value.bottleNo, '101')
})

test('one bottle gets its own window, half-kilogram gross and two distinct weights revalidated by server', async t => {
	const h = harness(t); await h.measure('101', 120.1)
	assert.equal(h.form.current.value.grossWeight, 120)
	assert.equal(h.form.current.value.preview.net_weight, 20)
	assert.equal(h.form.current.value.preview.fill_weight, 15)
	assert.equal(h.form.current.value.capture.stable, true)
	assert.equal(h.form.pendingSession.value, '')
	assert.equal(await h.form.submit(), true)
	assert.equal(h.requests[0].payload.capture.measurement_id, 'sample-1')
	assert.equal(h.form.current.value.receipt.complete, true)
})

test('same-weight next bottle cannot consume previous stable snapshot; duplicate scan preserves first measurement', async t => {
	const h = harness(t); await h.measure()
	const capture = copy(h.form.current.value.capture)
	await h.scan('101'); await h.form.selectBottle('102')
	assert.deepEqual(copy(h.form.current.value.capture), capture)
	assert.equal(h.form.current.value.bottleNo, '101')
	await h.form.submit(); await h.form.nextBottle(); await h.form.selectBottle('102')
	assert.equal(h.form.current.value.capture, null)
	assert.equal(h.form.pendingSession.value, 'sample-2')
	h.frames(120); await tick()
	assert.equal(h.form.current.value.grossWeight, 120)
	assert.equal(h.form.current.value.capture.measurement_id, 'sample-2')
})

test('hiding native page stops scale and scan; restored completed measurement survives without a pending window', async t => {
	const h = harness(t); await h.measure(); await h.form.deactivate()
	assert.equal(h.stopped(), 1); assert.equal(h.form.pendingSession.value, '')
	const restored = harness(t, { storage: h.storage }); await restored.start()
	assert.equal(restored.form.current.value.grossWeight, 120)
	assert.equal(restored.form.pendingSession.value, '')
	assert.equal(restored.form.current.value.capture.measurement_id, 'sample-1')
})

test('late QR lookup after page hidden cannot select a replacement bottle', async t => {
	let resolve
	const h = harness(t, { resolveQr: () => new Promise(done => { resolve = done }) }); await h.start()
	const pending = h.scan('101'); await h.form.deactivate(); resolve({ code: 0, data: { bottle_no: '101' } }); await pending
	assert.equal(h.form.current.value.bottleNo, '')
})

test('reweigh requires confirmation and starts fresh while cancelled confirmation preserves the measurement', async t => {
	const h = harness(t, { modalResults: [false, true] }); await h.measure()
	assert.equal(await h.form.startMeasurement(), false); assert.equal(h.form.current.value.grossWeight, 120)
	assert.equal(await h.form.startMeasurement(), true); assert.equal(h.form.current.value.capture, null); assert.equal(h.form.pendingSession.value, 'sample-2')
})

test('correction shows old/new/delta and submits original ID/version only after confirmation', async t => {
	const h = harness(t, { mode: 'correct', modalResults: [false, true] }); await h.measure()
	assert.equal(await h.form.submit(), false); assert.equal(h.requests.length, 0)
	assert.match(h.confirmations[0].content, /119\.0 kg → 120\.0 kg（\+1\.0 kg）/)
	assert.match(h.confirmations[0].content, /14\.0 kg → 15\.0 kg/)
	assert.match(h.confirmations[0].content, /标签净重：19\.0 kg → 20\.0 kg/)
	assert.equal(await h.form.submit(), true)
	assert.equal(h.requests[0].mode, 'correct'); assert.equal(h.requests[0].payload.filling_id, 'f1'); assert.equal(h.requests[0].payload.expected_source_version, 'v2')
})

test('basis changes during measurement remain visible for explicit pre-submit confirmation', async t => {
	const h = harness(t, { modalResults: [false, true], preview: (params, count, result) => {
		if (count > 1) { result.data.context_hash = 'context-2'; result.data.basis.gross_weight = 106; result.data.fill_weight = params.gross_weight - 106 }
		return result
	} }); await h.measure()
	assert.equal(h.form.current.value.preview.context_hash, 'context-1')
	assert.equal(h.previews.length, 1)
	assert.equal(await h.form.submit(), false); assert.equal(h.requests.length, 0)
	assert.match(h.confirmations[0].content, /105\.0 kg → 106\.0 kg/)
	assert.equal(await h.form.submit(), true); assert.equal(h.requests[0].payload.context_hash, 'context-2')
})

test('unknown result and query 404 freeze original payload; retry never re-previews or changes operation ID', async t => {
	const h = harness(t, { send: () => { throw new Error('timeout') } }); await h.measure(); await h.form.submit()
	const frozen = copy(h.form.current.value.frozen), previewCount = h.previews.length
	assert.equal(await h.form.nextBottle(), false)
	await h.form.query(); assert.deepEqual(copy(h.form.current.value.frozen), frozen)
	await h.form.query(undefined, true)
	assert.equal(h.requests.length, 2); assert.deepEqual(h.requests[0], h.requests[1]); assert.equal(h.previews.length, previewCount)
	assert.equal(h.form.current.value.receipt.status, 'unknown')
})

test('reload keeps uncertain operation and refuses a new operation before saved evidence exists', async t => {
	const first = harness(t, { send: () => { throw new Error('timeout') } }); await first.measure(); await first.form.submit()
	const recovered = harness(t, { storage: first.storage }); await recovered.start()
	assert.equal(recovered.form.current.value.frozen.payload.operation_id, first.requests[0].payload.operation_id)
	assert.equal(await recovered.form.nextBottle(), false)
	await recovered.form.query(undefined, true)
	assert.deepEqual(recovered.requests[0].payload, first.requests[0].payload)
})

test('restored unknown submission retires only its matching rejected query and never retries the rejected operation', async t => {
	const first = harness(t, { send: () => { throw new Error('timeout') } }); await first.measure(); await first.form.submit()
	const originalId = first.form.current.value.operationId
	let reads = 0, retries = 0
	const recovered = harness(t, { storage: first.storage,
		query: async operationId => ({ code: 0, data: { operation_id: ++reads === 1 ? 'different-operation' : operationId, saved_total: 0, rejected: true, last_error: '事务已回滚' } }),
		retry: async () => { retries++; throw new Error('must not retry a rejected operation') } })
	await recovered.start(); await recovered.form.query(originalId, true)
	assert.equal(recovered.form.current.value.operationId, originalId)
	assert.ok(recovered.form.current.value.frozen)
	assert.equal(await recovered.form.query(originalId, true), false)
	assert.equal(recovered.form.current.value.frozen, null)
	assert.notEqual(recovered.form.current.value.operationId, originalId)
	assert.equal(recovered.form.current.value.grossWeight, 120)
	assert.equal(retries, 0)
	assert.match(recovered.form.error.value, /事务已回滚/)
	assert.equal(await recovered.form.submit(), true)
	assert.notEqual(recovered.requests[0].payload.operation_id, originalId)
})

test('saved pending record permits next bottle and retains recoverable operation in account history', async t => {
	const h = harness(t, { send: payload => ({ code: 0, data: { operation_id: payload.operation_id, saved_total: 1, complete: false, _id: 'f1', status: 'pending' } }),
		query: async operationId => ({ code: 0, data: { operation_id: operationId, complete: false, saved_total: 1, source_records: [{ _id: 'f1', saved: true }] } }) })
	await h.measure(); await h.form.submit()
	const id = h.form.current.value.operationId
	assert.equal(h.form.current.value.receipt.status, 'pending'); assert.equal(await h.form.nextBottle(), true)
	assert.equal(h.form.history.value[0].operationId, id)
	await h.form.query(id, true)
	assert.equal(h.form.history.value[0].receipt.complete, true)
	assert.equal(h.form.current.value.bottleNo, '')
})

test('code zero accepted but zero saved is not saved; definitive rejection retires its ID before a new submission', async t => {
	const h = harness(t, { send: () => ({ code: 0, data: { saved_total: 0, status: 'pending', complete: false } }) }); await h.measure(); await h.form.submit()
	assert.equal(h.form.current.value.receipt.saved, false); assert.equal(await h.form.nextBottle(), false)
	const rejected = harness(t, { send: (payload, attempt) => attempt === 1
		? { code: 409, msg: '事务已回滚，本次提交未保存', data: { rejected: true } }
		: { code: 0, data: { operation_id: payload.operation_id, complete: true, saved_total: 1, _id: 'f1' } } })
	await rejected.measure(); await rejected.form.submit()
	assert.equal(rejected.form.current.value.frozen, null); assert.equal(rejected.form.current.value.grossWeight, 120)
	const nextId = rejected.form.current.value.operationId
	assert.notEqual(nextId, rejected.requests[0].payload.operation_id)
	assert.equal(JSON.parse(rejected.storage.get('crm_pda_reweigh_v1:u1:work-v3')).current.operationId, nextId)
	assert.equal(await rejected.form.submit(), true)
	assert.equal(rejected.requests[1].payload.operation_id, nextId)
	assert.equal(rejected.form.current.value.receipt.complete, true)
})

test('quota failure, account switch and stale local draft block network creation', async t => {
	const quota = harness(t, { storageFails: true }); await quota.measure(); await quota.form.submit(); assert.equal(quota.requests.length, 0)
	const switched = harness(t); await switched.measure(); switched.setOwner('u2'); await switched.form.submit(); assert.equal(switched.requests.length, 0)
	const shared = new Map(), first = harness(t, { storage: shared }), stale = harness(t, { storage: shared }); await first.measure(); await stale.measure(); await stale.form.submit()
	assert.equal(stale.requests.length, 0); assert.match(stale.form.storageError.value, /另一页面/)
})

test('unsent discard needs confirmation; web runtime and missing create permission cannot create', async t => {
	const h = harness(t, { modalResults: [false, true] }); await h.measure()
	assert.equal(await h.form.nextBottle(), false); assert.equal(h.form.current.value.bottleNo, '101')
	assert.equal(await h.form.nextBottle(), true); assert.equal(h.form.current.value.bottleNo, '')
	const web = harness(t, { web: true }); await web.measure(); await web.form.submit(); assert.equal(web.requests.length, 0)
	const denied = harness(t, { canCreate: false }); await denied.measure(); await denied.form.submit(); assert.equal(denied.requests.length, 0)
})

test('saved receipt survives a later query error and completed state is not inferred from code alone', () => {
	const previous = draft.reweighReceipt({ code: 0, data: { operation_id: 'a', _id: 'f1', saved_total: 1, complete: false } }, 'a')
	assert.equal(previous.status, 'pending')
	assert.equal(draft.reweighReceipt({ code: 500, msg: '网络错误' }, 'a', previous).saved, true)
	assert.equal(draft.reweighReceipt({ code: 0, data: { operation_id: 'other', saved_total: 1, complete: true } }, 'a').saved, false)
})

test('return reweigh saves signed net with its server round and server distinct-bottle count', async t => {
	const h = harness(t, { returnMode: true }); await h.measure('282', 99.5)
	assert.equal(h.form.current.value.preview.net_weight, -0.5)
	assert.equal(h.form.current.value.preview.basis, undefined)
	assert.equal(await h.form.submit(), true)
	assert.equal(h.requests[0].payload.round_id, 'round-1')
	assert.equal(h.requests[0].payload.capture_method, 'ble')
	assert.equal(h.form.round.value.bottle_count, 1)
	assert.match(h.form.current.value.receipt.message, /回瓶复秤已保存/)
	await h.form.nextBottle(); await h.measure('282', 100); await h.form.submit()
	assert.equal(h.form.current.value.preview.net_weight, 0)
	assert.equal(h.form.round.value.bottle_count, 1)
	await h.form.nextBottle(); await h.measure('283', 101); await h.form.submit()
	assert.equal(h.form.round.value.bottle_count, 2)
})

test('return repeat weighing requires explicit previous/new weight confirmation before saving', async t => {
	const h = harness(t, { returnMode: true, previous: { round_id: 'round-1', gross_weight: 101, net_weight: 1 }, modalResults: [false, true] })
	await h.measure('282', 100)
	assert.equal(await h.form.submit(), false); assert.equal(h.requests.length, 0)
	assert.match(h.confirmations[0].content, /101\.0 kg → 100\.0 kg/)
	assert.match(h.confirmations[0].content, /相同瓶号本轮只统计一次/)
	assert.equal(await h.form.submit(), true)
})

test('return round must start explicitly, lost start receipt survives restart and retries immutable request', async t => {
	const h = harness(t, { returnMode: true, round: null, startRound: () => { throw new Error('timeout') } })
	await h.measure(); assert.equal(h.form.current.value.bottleNo, '')
	assert.equal(await h.form.startRound(), false)
	const frozenRound = copy(h.form.pendingRound.value)
	assert.equal(h.form.locked.value, true)
	const recovered = harness(t, { returnMode: true, storage: h.storage, round: { _id: frozenRound.round_id, bottle_count: 0 } })
	await recovered.start()
	assert.deepEqual(copy(recovered.form.pendingRound.value), frozenRound)
	assert.equal(await recovered.form.startRound(), true)
	assert.deepEqual(recovered.roundRequests[0], frozenRound)
	assert.equal(recovered.form.pendingRound.value, null)
	assert.equal(recovered.form.round.value._id, frozenRound.round_id)
})

test('return uncertain save freezes round switching, survives reload, and 404 retry reuses exact operation', async t => {
	const h = harness(t, { returnMode: true, send: () => { throw new Error('timeout') } })
	await h.measure(); await h.form.submit()
	assert.equal(await h.form.startRound(), false); assert.equal(h.roundRequests.length, 0)
	const recovered = harness(t, { returnMode: true, storage: h.storage }); await recovered.start()
	assert.equal(await recovered.form.nextBottle(), false)
	await recovered.form.query(); assert.ok(recovered.form.current.value.frozen)
	await recovered.form.query(undefined, true)
	assert.deepEqual(recovered.requests[0], h.requests[0])
	assert.equal(recovered.form.current.value.receipt.complete, true)
})

test('return new round confirms completed count and does not alter existing filling draft storage', async t => {
	const filling = harness(t); await filling.measure('100')
	const fillingSaved = filling.storage.get('crm_pda_reweigh_v1:u1:work-v3')
	const h = harness(t, { returnMode: true, storage: filling.storage, modalResults: [false, true] }); await h.measure('282'); await h.form.submit()
	assert.equal(await h.form.startRound(), false); assert.equal(h.roundRequests.length, 0)
	assert.match(h.confirmations[0].content, /本轮已复秤 1 瓶/)
	assert.equal(await h.form.startRound(), true)
	assert.equal(h.roundRequests[0].expected_round_id, 'round-1')
	assert.equal(h.form.current.value.bottleNo, '')
	assert.equal(h.form.round.value.bottle_count, 0)
	assert.equal(h.form.history.value.length, 0)
	assert.equal((await work.readReweighHistorySnapshot('u1', {getStorage: async key => h.storage.get(key)}, 'return')).history.length, 1)
	assert.equal(filling.storage.get('crm_pda_reweigh_v1:u1:work-v3'), fillingSaved)
})

test('local filling round counts confirmed distinct bottles without a history count cap and survives restart', async t => {
	const h = harness(t)
	for (let i = 0; i < 12; i++) {
		await h.measure(String(100 + i)); assert.equal(h.form.round.value.bottle_count, i)
		await h.form.submit(); assert.equal(h.form.round.value.bottle_count, i + 1)
		await h.form.nextBottle()
	}
	assert.equal(h.form.history.value.length, 12)
	await h.form.deactivate()
	const restored = harness(t, { storage: h.storage }); await restored.measure('100')
	await restored.form.submit()
	assert.equal(restored.form.round.value.bottle_count, 12)
	assert.equal(restored.roundRequests.length, 0)
})

test('local filling round ignores unknown acknowledgement and counts original recovery exactly once', async t => {
	let id
	const h = harness(t, { send: payload => { id = payload.operation_id; throw Error('offline') },
		query: async () => ({ code: 0, data: { operation_id: id, complete: true, saved_total: 1, _id: 'f1' } }) })
	await h.measure(); await h.form.submit()
	assert.equal(h.form.round.value.bottle_count, 0)
	assert.equal(await h.form.startRound(), false)
	await h.form.query(); await h.form.query()
	assert.equal(h.form.round.value.bottle_count, 1)
	const before = copy(h.form.round.value)
	h.setOwner('other')
	assert.equal(await h.form.startRound(), false)
	assert.deepEqual(copy(h.form.round.value), before)
})

test('new local filling round clears only its count after confirmation and retains it on storage failure', async t => {
	const options = { modalResults: [false, true, true] }, h = harness(t, options)
	await h.measure(); await h.form.submit()
	const first = copy(h.form.round.value)
	assert.equal(await h.form.startRound(), false)
	assert.deepEqual(copy(h.form.round.value), first)
	options.storageFails = true
	assert.equal(await h.form.startRound(), false)
	assert.deepEqual(copy(h.form.round.value), first)
	options.storageFails = false
	assert.equal(await h.form.startRound(), true)
	assert.equal(h.form.round.value.bottle_count, 0)
	assert.notEqual(h.form.round.value._id, first._id)
	assert.equal(h.requests.length, 1)
	assert.equal(h.roundRequests.length, 0)
})
test('回瓶自动修正不增网络核算或确认，卸瓶保留并冻结提交重量',async t=>{
 let release
 const h=harness(t,{returnMode:true,send:()=>new Promise(resolve=>{release=resolve})})
 await h.measure('23',124);const previews=h.previews.length
 h.frames(122);assert.equal(h.form.current.value.grossWeight,122);assert.equal(h.form.current.value.preview.net_weight,22)
 h.frames(80);h.frames(0);assert.equal(h.form.current.value.grossWeight,122)
 assert.equal(h.previews.length,previews);assert.equal(h.confirmations.length,0)
 const pending=h.form.submit();await tick();h.frames(123);assert.equal(h.requests[0].payload.gross_weight,122);assert.equal(h.form.current.value.grossWeight,122)
 release({code:0,data:{operation_id:h.requests[0].payload.operation_id,saved_total:1,complete:true}});await pending
 h.frames(123);assert.equal(h.form.current.value.grossWeight,122)
})
test('回瓶已取重断线后不得继续自动覆盖，保留采样数据',async t=>{
 const h=harness(t,{returnMode:true});h.storage.set('pda_weigh_trace_v1_u1',{enabled:false,chunks:0,count:2833,started:1})
 await h.measure('23',122);await h.form.disconnect();h.frames(123)
 assert.equal(h.form.current.value.grossWeight,122);assert.equal(h.storage.get('pda_weigh_trace_v1_u1').count,2833)
})
test('回瓶起吊中途稳定后继续上升，再卸瓶时提交最终悬重',async t=>{const h=harness(t,{returnMode:true});await h.measure('23',125);h.frames(148);h.frames(125);await h.form.submit();assert.equal(h.requests[0].payload.gross_weight,148)})

test('filling uses continuous stable frames, updates both weights without network busy, and preserves unloading result', async t => {
	const h = harness(t); await h.start(); await h.form.selectBottle('97')
	h.frames(4, 4000); h.frames(150, 2800)
	assert.equal(h.form.current.value.capture, null)
	h.frames(148)
	assert.equal(h.form.current.value.grossWeight, 148)
	h.frames(147.5)
	assert.equal(h.form.current.value.preview.net_weight, 47.5)
	assert.equal(h.form.current.value.preview.fill_weight, 42.5)
	assert.equal(h.form.current.value.preview.label, null)
	assert.equal(h.form.busy.value, false)
	assert.equal(h.previews.length, 1)
	assert.equal(h.confirmations.length, 0)
	h.frames(140); h.frames(0)
	assert.equal(h.form.current.value.grossWeight, 147.5)
	assert.equal(await h.form.submit(), true)
	assert.equal(h.requests[0].payload.gross_weight, 147.5)
	assert.equal(h.form.current.value.preview.label.gross_weight, 147.5)
	assert.equal(h.form.current.value.preview.fill_weight, 42.5)
})

test('filling freezes auto corrections throughout server revalidation and confirms changed basis', async t => {
	let release
	const h = harness(t, { preview: (params, count, result) => count === 1 ? result : new Promise(resolve => {
		release = () => {
			result.data.context_hash = 'context-new'
			result.data.basis.gross_weight = 106
			result.data.fill_weight = params.gross_weight - 106
			resolve(result)
		}
	}) })
	await h.measure('97', 148)
	h.frames(147.5)
	const pending = h.form.submit()
	h.frames(149)
	assert.equal(h.form.current.value.grossWeight, 147.5)
	release(); assert.equal(await pending, true)
	assert.equal(h.requests[0].payload.gross_weight, 147.5)
	assert.equal(h.requests[0].payload.context_hash, 'context-new')
	assert.match(h.confirmations[0].content, /105\.0 kg → 106\.0 kg/)
	assert.equal(h.form.current.value.preview.fill_weight, 41.5)
	h.frames(149)
	assert.equal(h.form.current.value.grossWeight, 147.5)
})

for (const returnMode of [false, true]) test(`${returnMode ? 'return' : 'filling'} history retains all completed receipts plus unfinished recovery after restart`, async t => {
 const h = harness(t, { returnMode, send: (payload, count) => ({ code: 0, data: { operation_id: payload.operation_id, saved_total: 1, complete: count !== 1, _id: `r${count}` } }) })
 for (let i = 0; i < 13; i++) {
  await h.measure(String(100 + i)); await h.form.submit()
  assert.equal(await h.form.nextBottle(), true)
 }
 assert.equal(h.requests.length, 13)
 assert.equal(h.form.history.value.length, 13)
 assert.equal(h.form.history.value[0].bottleNo, '100')
 assert.equal(h.form.history.value[0].receipt.complete, false)
 assert.deepEqual(copy(h.form.history.value.slice(1).map(row => row.bottleNo)), Array.from({length:12}, (_,i) => String(101+i)))
 const restored = harness(t, { returnMode, storage: h.storage }); await restored.start()
 assert.equal(restored.form.history.value.length, 13)
 assert.equal(restored.form.current.value.bottleNo, '')
})

for (const returnMode of [false, true]) test(`${returnMode ? 'return' : 'filling'} round history includes just-saved bottle and isolates new round without losing stored history`, async t => {
 const h = harness(t, { returnMode })
 for (let i=0;i<15;i++) { await h.measure(String(i+1)); await h.form.submit(); assert.equal(h.form.roundHistory.value.length,i+1); await h.form.nextBottle() }
 await h.measure('16'); await h.form.submit()
 assert.equal(h.form.roundHistory.value.length,16)
 assert.equal(await h.form.startRound(),true)
 assert.equal(h.form.roundHistory.value.length,0)
 assert.equal(h.form.history.value.length,0)
 assert.equal((await work.readReweighHistorySnapshot('u1', {getStorage: async key => h.storage.get(key)}, returnMode ? 'return' : 'filling')).history.length,16)
 await h.measure('99'); await h.form.submit()
 assert.deepEqual(copy(h.form.roundHistory.value.map(r=>r.bottleNo)),['99'])
 const restored=harness(t,{returnMode,storage:h.storage,round:copy(h.form.round.value)});await restored.start()
 assert.deepEqual(copy(restored.form.roundHistory.value.map(r=>r.bottleNo)),['99'])
})
test('return externally changed round archives previously saved receipt without mixing round list', async t => {
 const h=harness(t,{returnMode:true,send:payload=>({code:0,data:{operation_id:payload.operation_id,saved_total:1,complete:false}})})
 await h.measure('130');await h.form.submit();await h.form.nextBottle()
 const restored=harness(t,{returnMode:true,storage:h.storage,round:{_id:'another-round'}});await restored.start()
 assert.equal(restored.form.roundHistory.value.length,0)
 assert.equal(restored.form.recoveryHistory.value.length,0)
 assert.equal((await work.readReweighHistorySnapshot('u1',{getStorage:async key=>h.storage.get(key)},'return')).history[0].bottleNo,'130')
})

function restoredRoundRow(i) {
 return { id: `return-${i}`, operation_id: `op-${i}`, round_id: 'round-1', bottle_no: String(i),
  weighed_at: '2026-10-21 11:00:00', gross_weight: 120, tare_weight: 100, net_weight: 20,
  capture: { sampled_at: Date.parse('2026-10-21T11:00:00+08:00')+i }, status: 'complete' }
}
test('complete round history survives short re-entry without refetch; explicit refresh and expiry still query', async t => {
 let calls = 0
 const options = { returnMode: true, historyQuery: async () => { calls++; return { code: 0, data: { rows: [restoredRoundRow(0)], has_more: false } } } }
 const h = harness(t, options); await h.start(); await tick(); assert.equal(calls, 1)
 await h.form.deactivate()
 const reentered = harness(t, { ...options, storage: h.storage }); await reentered.start(); await tick()
 assert.equal(calls, 1); assert.equal(reentered.form.roundHistory.value.length, 1)
 await reentered.form.refreshRound(); await tick(); assert.equal(calls, 2)
 reentered.pause(61000); await reentered.form.deactivate(); await reentered.start(); await tick(); assert.equal(calls, 3)
})
test('throttled history preserves records, gives truthful notice and does not repeat on quick re-entry', async t => {
 let calls = 0
 const options = { returnMode: true, storage: legacyRoundStorage(), historyQuery: async () => { calls++; throw new Error('[crm-filling]: 函数调用系统限流') } }
 const h = harness(t, options); await h.start(); await tick()
 assert.equal(h.form.roundHistory.value.length, 10)
 assert.match(h.form.historySyncError.value, /服务暂时繁忙/)
 assert.doesNotMatch(h.form.historySyncError.value, /crm-filling|不影响称重保存/)
 await h.form.deactivate(); await h.start(); await tick(); assert.equal(calls, 1)
 await h.form.refreshRound(); await tick(); assert.equal(calls, 2)
 assert.equal(h.form.busy.value, false)
})
function legacyRoundStorage() {
 const history=Array.from({length:10},(_,j)=>{const i=j+44;return {operationId:`op-${i}`,roundId:'round-1',bottleNo:String(i),grossWeight:120,capture:restoredRoundRow(i).capture,receipt:{saved:true,complete:true}}})
 return new Map([['crm_pda_return_reweigh_v1:u1',JSON.stringify({version:1,ownerId:'u1',current:{operationId:'live-draft',roundId:'round-1',bottleNo:'NEW',capture:null},history,metadata:{round:{_id:'round-1',bottle_count:55}}})]])
}
test('upgrade restores full 55-row cloud round from legacy ten-row cache without touching live draft and survives restart',async t=>{
 const calls=[],storage=legacyRoundStorage()
 const historyQuery=async args=>{calls.push(copy(args));const offset=args.cursor?50:0;return {code:0,data:{rows:Array.from({length:offset?5:50},(_,i)=>restoredRoundRow(i+offset)),has_more:!offset,next_cursor:offset?'':'page2'}}}
 const h=harness(t,{returnMode:true,storage,round:{bottle_count:55},historyQuery});await h.start();await tick()
 assert.equal(h.form.roundHistory.value.length,55);assert.equal(new Set(h.form.roundHistory.value.map(x=>x.operationId)).size,55)
 assert.equal(h.form.current.value.operationId,'live-draft');assert.equal(h.form.current.value.bottleNo,'NEW')
 assert.equal(h.form.round.value.bottle_count,55);assert.deepEqual(calls.map(x=>x.cursor),['','page2'])
 const restored=harness(t,{returnMode:true,storage});await restored.start();await tick();assert.equal(restored.form.roundHistory.value.length,55)
})
test('a failed later restore page preserves the ten cached records, exposes incomplete state and does not lock weighing',async t=>{
 const h=harness(t,{returnMode:true,storage:legacyRoundStorage(),historyQuery:async args=>args.cursor?{code:500,msg:'network'}:{code:0,data:{rows:[restoredRoundRow(0)],has_more:true,next_cursor:'next'}}})
 await h.start();await tick();assert.equal(h.form.roundHistory.value.length,10);assert.match(h.form.historySyncError.value,/network/);assert.equal(h.form.busy.value,false);assert.equal(h.form.locked.value,false)
})
test('late round restore cannot write after hide, account switch or round change; repeated cursors never loop forever',async t=>{
 for(const change of ['hide','owner','round']){
  let release;const h=harness(t,{returnMode:true,storage:legacyRoundStorage(),historyQuery:()=>new Promise(resolve=>{release=resolve})})
  await h.start();if(change==='hide')await h.form.deactivate();if(change==='owner')h.setOwner('u2');if(change==='round')h.form.round.value={_id:'round-2'}
  release({code:0,data:{rows:[restoredRoundRow(0)],has_more:false}});await tick();assert.equal(h.form.history.value.length,10)
 }
 let calls=0;const h=harness(t,{returnMode:true,storage:legacyRoundStorage(),historyQuery:async()=>{calls++;return {code:0,data:{rows:[restoredRoundRow(0)],has_more:true,next_cursor:'same'}}}})
 await h.start();await tick();assert.equal(calls,2);assert.equal(h.form.history.value.length,10);assert.match(h.form.historySyncError.value,/不完整/)
})
test('restore preserves a local pending receipt and rolls back in-memory additions if persistent write fails',async t=>{
 let release;const storage=legacyRoundStorage();const key='crm_pda_return_reweigh_v1:u1';const data=JSON.parse(storage.get(key));data.history[0].receipt.complete=false;storage.set(key,JSON.stringify(data))
 const options={returnMode:true,storage,historyQuery:()=>new Promise(resolve=>{release=resolve})};const h=harness(t,options);await h.start()
 release({code:0,data:{rows:[restoredRoundRow(44),restoredRoundRow(0)],has_more:false}});await tick();assert.equal(h.form.history.value.find(x=>x.operationId==='op-44').receipt.complete,false)
 assert.equal(h.form.history.value.length,11)
 let release2 // separate instance to exercise cache failure after successful activation
 const opts={returnMode:true,storage:legacyRoundStorage(),historyQuery:()=>new Promise(resolve=>{release2=resolve})};const failed=harness(t,opts);await failed.start();opts.storageFails=true;release2({code:0,data:{rows:[restoredRoundRow(0)],has_more:false}});await tick();assert.equal(failed.form.history.value.length,10);assert.match(failed.form.historySyncError.value,/未能缓存/)
})

for (const returnMode of [false, true]) test(`automatic ${returnMode ? 'return' : 'filling'} capture resumes after silence and preserves unloaded weight`, async t => {
 const h = harness(t, { returnMode }); await h.start(); await h.form.selectBottle('101')
 h.frames(4); assert.equal(h.form.current.value.grossWeight, null)
 h.pause(15 * 60 * 1000); h.frames(120, 1000)
 assert.equal(h.form.current.value.grossWeight, null)
 h.frames(120, 2200); assert.equal(h.form.current.value.grossWeight, 120)
 h.pause(4000); h.frames(4); assert.equal(h.form.current.value.grossWeight, 120)
 h.frames(119.5); assert.equal(h.form.current.value.grossWeight, 119.5)
 assert.equal(h.confirmations.length, 0)
})


test('filling hooks freeze authoritative label, arm before save and match receipt; return never prints', async t => {
 const events=[]; const printing={arm: entry=>events.push(['arm',copy(entry)]),confirmed:(entry,matched)=>events.push(['saved',copy(entry),matched]),close:()=>events.push(['close'])}
 const h=harness(t,{printing});await h.measure('0015',120);await h.form.submit()
 assert.equal(events[0][0],'arm');assert.equal(events[0][1].frozen.label.bottle_no,'0015')
 assert.equal(events[1][0],'saved');assert.equal(events[1][2],true);assert.equal(events[1][1].receipt.saved,true)
 await h.form.deactivate();assert.equal(events.at(-1)[0],'close')
 const count=events.length;const r=harness(t,{returnMode:true,printing});await r.measure('101',120);await r.form.submit();await r.form.deactivate();assert.equal(events.length,count)
})


test('return notice distinguishes saved rounds without guessing for old drafts', () => {
 const { reweighPreviousNotice: notice } = load('src/services/pda/reweighDraft.js', ['reweighPreviousNotice'])
 assert.equal(notice(null, true), '')
 assert.equal(notice({ round: { _id: 'today' } }, true), '')
 const preview = { round: { _id: 'today' }, previous: { round_id: 'today' } }
 assert.equal(notice(preview, true), '这瓶本轮已称过，保存后采用本次重量')
 preview.previous.round_id = 'earlier'
	assert.equal(notice(preview, true), '')
 delete preview.previous.round_id
 assert.equal(notice(preview, true), '')
 assert.equal(notice({ previous: { round_id: 'earlier' } }, true), '')
 assert.equal(notice({ mode: 'correct' }, false), '这瓶已有罐装记录，保存后更正原记录')
 assert.equal(notice({ mode: 'create' }, false), '')
})

test('保存回瓶时只对本轮重复称重弹窗，取消不会提交', async t => {
 for (const previous of [null, { round_id: 'old-round', gross_weight: 110, net_weight: 10 }, { gross_weight: 110, net_weight: 10 }]) {
  const h = harness(t, { returnMode: true, previous }); await h.measure('101', 120)
  assert.equal(await h.form.submit(), true)
  assert.equal(h.confirmations.some(item => item.title === '确认再次回瓶复秤'), false)
  assert.equal(h.requests.length, 1)
 }
 const previous = { round_id: 'round-1', gross_weight: 110, net_weight: 10 }
 const cancel = harness(t, { returnMode: true, previous, modalResults: [false] }); await cancel.measure('101', 120)
 assert.equal(await cancel.form.submit(), false)
 assert.equal(cancel.confirmations.filter(item => item.title === '确认再次回瓶复秤').length, 1)
 assert.equal(cancel.requests.length, 0)
 const accept = harness(t, { returnMode: true, previous }); await accept.measure('101', 120)
 assert.equal(await accept.form.submit(), true)
 assert.equal(accept.confirmations.filter(item => item.title === '确认再次回瓶复秤').length, 1)
 assert.equal(accept.requests.length, 1)
})

for (const returnMode of [false, true]) test(`${returnMode ? 'return' : 'filling'} continuous save/next supports both scanner and manual entry; idle raw data does not rerender or rewrite`, async t => {
 const h = harness(t, { returnMode }); await h.start()
 for (let i = 0; i < 60; i++) {
  assert.equal(await (i % 2 ? h.form.selectBottle(String(i)) : h.scan(String(i))), true)
  h.frames(120); assert.equal(h.form.current.value.grossWeight, 120)
  assert.equal(await h.form.submit(), true)
  assert.equal(await h.form.nextBottle(), true)
  assert.equal(h.form.busy.value, false); assert.equal(h.form.locked.value, false)
 }
 assert.equal(h.form.history.value.length, 60)
 const stored = [...h.storage.entries()]
 h.emit({ is_online: true, is_stable: true, weight_kg: 120, error_code: null })
 let renders = 0
 const stop = vue.watch(h.form.snapshot, () => { renders++ }, { flush: 'sync' })
 for (let i = 0; i < 500; i++) h.emit({ sampled_at: Date.now() + i, stable_seq: i, notify_rx_count: i, frame_raw: `frame-${i}` })
 h.frames(120, 10000)
 assert.equal(renders, 0, 'unchanged display must not repaint full page for diagnostics')
 assert.deepEqual([...h.storage.entries()], stored, 'previous bottle session is stopped')
 h.emit({ is_online: false }); assert.equal(renders, 1, 'disconnect/read timeout remains immediately visible')
 stop()
})

for (const returnMode of [false, true]) test(`${returnMode ? 'return' : 'filling'} end stays ended across restart, keeps saved history and requires explicit new round`, async t => {
 const h = harness(t, { returnMode }); await h.measure(); await h.form.submit()
 const id = h.form.round.value._id
 assert.equal(await h.form.endRound(), true)
 assert.equal(h.form.round.value, null); assert.equal(h.form.roundHistory.value.length, 0)
 assert.equal(h.form.lastEndedRound.value, null)
 assert.equal(await h.form.selectBottle('102'), false)
 await h.form.deactivate()
 const restored = harness(t, { returnMode, storage: h.storage, round: null }); await restored.start()
 assert.equal(restored.form.round.value, null); assert.equal(restored.form.roundHistory.value.length, 0)
 assert.equal(await restored.form.startRound(), true)
 assert.notEqual(restored.form.round.value._id, id); assert.equal(restored.form.round.value.bottle_count, 0)
 assert.equal(restored.form.history.value.length, 0)
 assert.equal((await work.readReweighHistorySnapshot('u1', {getStorage: async key => h.storage.get(key)}, returnMode ? 'return' : 'filling')).history.length, 1)
})
for (const returnMode of [false, true]) test(`${returnMode ? 'return' : 'filling'} unfinished bottle or uncertain save prevents end`, async t => {
 const h = harness(t, { returnMode }); await h.measure()
 const id = h.form.round.value._id
 assert.equal(await h.form.endRound(), false); assert.equal(h.form.round.value._id, id)
 h.form.current.value = { ...h.form.current.value, frozen: { payload: { operation_id: h.form.current.value.operationId } }, receipt: { saved: false, complete: false } }
 assert.equal(await h.form.endRound(), false); assert.equal(h.form.round.value._id, id)
})
test('uncertain return end persists original round key, blocks new work and recovers after restart', async t => {
 const ids = [], h = harness(t, { returnMode: true, endRound: async payload => { ids.push(payload.round_id); throw Error('lost ack') } })
 await h.start(); assert.equal(await h.form.endRound(), false)
 assert.equal(h.form.locked.value, true); assert.equal(await h.form.startRound(), false)
 await h.form.deactivate()
 const restored = harness(t, { returnMode: true, storage: h.storage, round: null, endRound: async payload => { ids.push(payload.round_id); return { code: 0, data: { ended_round_id: payload.round_id, round: null } } } })
 await restored.start(); assert.equal(restored.form.locked.value, true)
 assert.equal(await restored.form.endRound(), true); assert.deepEqual(ids, ['round-1', 'round-1'])
 assert.equal(restored.form.pendingEndRound.value, null); assert.equal(restored.form.round.value, null)
})
test('failed local persistence preserves the round and saved bottle when ending', async t => {
 const options = {}, h = harness(t, options); await h.measure(); await h.form.submit()
 const id = h.form.round.value._id, bottle = h.form.current.value.bottleNo
 options.storageFails = true
 assert.equal(await h.form.endRound(), false)
 assert.equal(h.form.round.value._id, id); assert.equal(h.form.current.value.bottleNo, bottle)
})

test('hide/unload/unmount share cleanup, while reactivation still stops the next session',async t=>{
 const h=harness(t);await h.start()
 await Promise.all([h.form.deactivate(),h.form.deactivate(),h.form.deactivate()])
 assert.equal(h.stopped(),1)
 await h.start();await h.form.deactivate();assert.equal(h.stopped(),2)
})


test('leaving during async recovery never writes an empty draft or activates a hidden scanner', async t => {
 const first=harness(t);await first.measure('101',120);await first.form.submit();await first.form.deactivate()
 const original=new Map(first.storage),reads=[]
 const h=harness(t,{storage:first.storage,asyncStorage:options=>reads.push(options)})
 assert.equal(h.form.draftLoading.value,true)
 const starting=h.start();await tick()
 assert.equal(h.form.active.value,false);assert.equal(h.form.locked.value,true)
 await h.form.deactivate()
 while(h.form.draftLoading.value){while(reads.length){const r=reads.shift();r.success({data:h.storage.get(r.key)})}await tick()}
 await starting
 assert.equal(h.form.active.value,false);assert.equal(h.form.current.value.bottleNo,'101')
 assert.equal(h.form.current.value.receipt.saved,true);assert.deepEqual(h.storage,original)
 const again=h.start();await again;assert.equal(h.form.active.value,true)
})

test('async recovery completes before round initialization and preserves pending operation id', async t => {
 const first=harness(t,{send:async()=>{throw Error('offline')}});await first.measure();await first.form.submit();await first.form.deactivate()
 const id=first.form.current.value.operationId
 const h=harness(t,{storage:first.storage,asyncStorage:options=>setImmediate(()=>options.success({data:first.storage.get(options.key)}))})
 await h.start();assert.equal(h.form.draftLoading.value,false);assert.equal(h.form.current.value.operationId,id);assert.ok(h.form.current.value.frozen);assert.equal(h.form.locked.value,true)
})

for (const returnMode of [false, true]) test(`${returnMode ? '回瓶' : '罐装'}：保持原3秒回填，不自动保存；后续完整稳定悬重可修正`, async t => {
 const h = harness(t, { returnMode }); await h.start(); await h.form.selectBottle('97')
 h.frames(125, 2900); assert.equal(h.form.current.value.capture, null)
 h.frames(125, 0); assert.equal(h.form.current.value.grossWeight, 125)
 assert.equal(h.requests.length, 0, '回填不自动生成业务记录')
 h.frames(148, 2900); assert.equal(h.form.current.value.grossWeight, 125)
 h.frames(148, 0); assert.equal(h.form.current.value.grossWeight, 148)
 h.frames(125); assert.equal(h.form.current.value.grossWeight, 148)
 await h.form.submit(); assert.equal(h.requests[0].payload.gross_weight, 148)
})

for (const returnMode of [false, true]) test(`saved pending records permit ending after 24 hours without any status query (${returnMode})`, async t => {
 let queries = 0
 const h = harness(t, { returnMode, send: async p => ({ code: 0, data: { operation_id: p.operation_id, saved_total: 1, complete: false } }),
  query: async () => { queries++; throw new Error('offline') } })
 await h.measure(); await h.form.submit(); await h.form.nextBottle(); await h.form.deactivate()
 h.pause(25 * 3600000); await h.form.activate(); await tick()
 assert.equal(h.form.history.value[0].receipt.complete, false)
 assert.equal(await h.form.endRound(), true)
 assert.equal(h.form.history.value.length, 0); assert.equal(h.requests.length, 1); assert.equal(queries, 0)
 const archived = await work.readReweighHistorySnapshot('u1', { getStorage: async key => h.storage.get(key) }, returnMode ? 'return' : 'filling')
 assert.equal(archived.history.length, 1); assert.equal(archived.history[0].receipt.saved, true); assert.equal(archived.history[0].receipt.complete, false)
})
test('ending directly from saved current bottle archives it; unknown current/history still block without resubmission', async t => {
 const h = harness(t, { send: async p => ({ code: 0, data: { operation_id: p.operation_id, saved_total: 1, complete: false } }) })
 await h.measure(); await h.form.submit(); assert.equal(await h.form.endRound(), true)
 assert.equal(h.form.current.value.frozen, null); assert.equal(h.form.history.value.length, 0)
 const unknown = harness(t, { send: () => { throw Error('timeout') } }); await unknown.measure(); await unknown.form.submit()
 const original = unknown.form.current.value.operationId
 assert.equal(await unknown.form.endRound(), false); assert.equal(await unknown.form.startRound(), false)
 assert.equal(unknown.form.current.value.operationId, original); assert.equal(unknown.requests.length, 1)
 unknown.form.history.value = [copy(unknown.form.current.value)]; unknown.form.current.value = { operationId: 'empty', bottleNo: '' }
 assert.equal(await unknown.form.endRound(), false); assert.match(unknown.form.error.value, /未确认保存/)
})
test('late pending receipt never downgrades confirmed completion and foreign receipts cannot save', () => {
 const old = { saved: true, complete: true, status: 'complete', fillingId: 'f1' }
 assert.equal(draft.reweighReceipt({code:0,data:{operation_id:'op',saved_total:1,complete:false}}, 'op', old).complete, true)
 assert.equal(draft.reweighReceipt({code:500,data:{operation_id:'op',saved_total:1,complete:true}}, 'op').saved, false)
 assert.equal(draft.reweighReceipt({code:0,data:{operation_id:'other',saved_total:1,complete:true}}, 'op').saved, false)
})

test('reentering a saved pending round neither prints nor polls the backlog', async t => {
 let printed = 0, queries = 0
 const h = harness(t, { send: async p => ({ code: 0, data: { operation_id:p.operation_id, saved_total:1, complete:false } }),
  query: async () => { queries++; throw Error('must not poll') }, printing: {arm(){},confirmed(){printed++},close(){}} })
 await h.measure(); await h.form.submit(); await h.form.nextBottle(); await h.form.deactivate()
 await h.form.activate(); await tick()
 assert.equal(h.form.busy.value,false); assert.equal(queries,0); assert.equal(printed,1)
})

test('floor board weight and raw frame stay frozen after timeout and restart', async t => {
 const h = harness(t,{floor:true, send:()=>{throw Error('timeout')}})
 await h.start(); await h.scan('101'); h.frames(120,1600,{raw:'AA0123',raw_kg:120.487,offset_kg:0.487})
 assert.equal(await h.form.submit(),false)
 const original=h.requests[0].payload
 assert.equal(original.gross_weight,120)
 assert.equal(original.capture.raw,'AA0123')
 await h.form.deactivate()
 const restored=harness(t,{floor:true,storage:h.storage})
 await restored.start(); await restored.form.query(original.operation_id,true)
 assert.deepEqual(restored.requests[0].payload,original)
})

test('floor follows slow decrease 185 to 165, zero and negative; only stable positive current weight is saved', async t => {
 const h=harness(t,{floor:true}); await h.start(); await h.scan('101'); h.frames(185)
 assert.equal(h.form.readingReady.value,true)
 for(let i=1;i<=200;i++) {
  const kg=185-i/10; h.frames(kg,0)
  assert.equal(h.form.current.value.grossWeight,Math.round(kg*2)/2)
 }
 assert.equal(h.form.current.value.grossWeight,165)
 assert.equal(h.form.current.value.preview.net_weight,65)
 h.frames(165,1600); assert.equal(h.form.readingReady.value,true)
 h.frames(0,1600); assert.equal(h.form.current.value.grossWeight,0)
 assert.equal(h.form.readingReady.value,false); assert.equal(await h.form.submit(),false)
 h.frames(-20,1600); assert.equal(h.form.current.value.grossWeight,-20)
 assert.equal(h.form.readingReady.value,false); assert.equal(await h.form.submit(),false)
 h.frames(165,1600); assert.equal(await h.form.submit(),true)
 assert.equal(h.requests[0].payload.gross_weight,165)
 h.frames(120); assert.equal(h.form.current.value.grossWeight,165)
 assert.equal(h.form.current.value.frozen.payload.gross_weight,165)
})

test('floor disconnect clears only live reading; reconnect resumes selected bottle without unloading',async t=>{
 const h=harness(t,{floor:true}); await h.start(); await h.scan('101'); h.frames(185)
 h.emit({is_connected:false,is_online:false})
 assert.equal(h.form.current.value.bottleNo,'101'); assert.equal(h.form.current.value.grossWeight,null)
 assert.equal(h.form.current.value.capture,null); assert.equal(h.form.readingReady.value,false)
 assert.equal(await h.form.connect(),true); h.frames(165,1600)
 assert.equal(h.form.current.value.bottleNo,'101'); assert.equal(h.form.current.value.grossWeight,165)
 assert.equal(await h.form.submit(),true); assert.equal(h.requests[0].payload.gross_weight,165)
})

test('floor long steady reading uses newest sample at save and freezes that click during server preview',async t=>{
 let releasePreview
 const h=harness(t,{floor:true, preview:(_p,n,result)=> n===2 ? new Promise(resolve=>{releasePreview=()=>resolve(result)}) : result})
 await h.start(); await h.scan('101'); h.frames(185,1600)
 const oldStamp=h.form.current.value.capture.sampled_at
 h.frames(185,10000); const clickStamp=h.form.snapshot.value.sampled_at
 assert.ok(clickStamp-oldStamp>9000)
 const saving=h.form.submit(); await tick()
 h.frames(165,1600); releasePreview(); assert.equal(await saving,true)
 assert.equal(h.requests[0].payload.gross_weight,185)
 assert.equal(h.requests[0].payload.capture.sampled_at,clickStamp)
})


test('floor return saves live half-kilogram gross to return API; its draft stays separate and no label prints',async t=>{
 let printed=0
 const h=harness(t,{floor:true,returnMode:true,printing:{confirmed(){printed++},arm(){printed++},close(){}}})
 await h.start(); await h.scan('101'); h.frames(185,1600)
 h.frames(165,1600); assert.equal(h.form.current.value.grossWeight,165)
 assert.equal(await h.form.submit(),true)
 const p=h.requests[0].payload
 assert.equal(h.requests[0].mode,'return');assert.equal(p.capture.scale_type,'floor')
 assert.equal(p.capture.gross_kg,165);assert.equal(p.gross_weight,165);assert.equal(p.round_id,'round-1')
 assert.equal(h.form.current.value.preview.net_weight,65);assert.equal(printed,0)
 assert.ok(h.storage.has('crm_pda_floor_return_reweigh_v1:u1:work-v3'))
 assert.equal(h.storage.has('crm_pda_return_reweigh_v1:u1:work-v3'),false)
 assert.equal(h.storage.has('crm_pda_floor_reweigh_v1:u1:work-v3'),false)
 assert.equal(await h.form.nextBottle(),true);await h.scan('102');h.frames(165,1600)
 assert.equal(await h.form.submit(),true);assert.equal(h.requests[1].payload.bottle_no,'102')
 assert.equal(await h.form.endRound(),true);assert.equal(h.form.round.value,null)
})

test('floor return reconnect and lost-save recovery preserve bottle and frozen operation',async t=>{
 const h=harness(t,{floor:true,returnMode:true,send:()=>{throw Error('timeout')}})
 await h.start();await h.scan('101');h.frames(120,1600)
 h.emit({is_connected:false,is_online:false});assert.equal(h.form.current.value.grossWeight,null)
 assert.equal(await h.form.connect(),true);h.frames(121,1600)
 assert.equal(await h.form.submit(),false);const original=h.requests[0].payload
 await h.form.deactivate()
 const restored=harness(t,{floor:true,returnMode:true,storage:h.storage});await restored.start()
 await restored.form.query(original.operation_id,true)
 assert.deepEqual(restored.requests[0].payload,original)
})

test('display and filling/return payload share gross without display tare',async t=>{
 const {floorScaleDisplayWeight}=load('src/services/pda/floorScaleDisplay.js',['floorScaleDisplayWeight','floorScaleDivisionKg'])
 for(const returnMode of [false,true]){
  const h=harness(t,{floor:true,returnMode});await h.start();await h.scan('101');h.frames(185,1600)
  const snapshot=Object.freeze(copy(h.form.snapshot.value))
  assert.equal(floorScaleDisplayWeight(snapshot),'185.0')
  assert.equal(h.form.current.value.grossWeight,185)
  assert.equal(await h.form.submit(),true);assert.equal(h.requests[0].payload.gross_weight,185)
  assert.equal(h.requests[0].payload.capture.gross_kg,185)
 }
})


test('floor filling and return never depend on local calibration records when selecting or saving', async t => {
 const key = 'crm_pda_floor_calibration_v1'
 const record = values => JSON.stringify({version:1,ownerId:'u1',zeroFor:'',pending:null,requiresReview:false,lastVerified:null,...values})
 const cases = [
  ['missing', undefined], ['corrupt', '{broken'],
  ['completed', record({lastVerified:{kind:'check',deviceId:'floor-1'}})],
  ['review_failed', record({requiresReview:true})],
  ['pending_check', record({pending:{kind:'check',deviceId:'floor-1',connectionKey:'old',needsReconnect:false}})],
  ['pending_mass_unknown', record({pending:{kind:'mass',deviceId:'floor-1',connectionKey:'old',needsReconnect:true},requiresReview:true})],
  ['other_device', record({lastVerified:{kind:'mass',deviceId:'floor-other'}})],
  ['other_owner', record({ownerId:'other',requiresReview:true})]
 ]
 for(const returnMode of [false,true]) for(const [name,value] of cases) {
  let calibrationReads=0
  const storage=new Map(value === undefined ? [] : [[key,value]]), writes=[]
  const h=harness(t,{floor:true,returnMode,storage,calibrationWrites:writes,onStorageRead:k=>{if(k===key)calibrationReads++}})
  await h.start(); await h.scan('101')
  assert.equal(h.form.current.value.bottleNo,'101',`${returnMode?'return':'filling'}: ${name}`)
  h.frames(120.26,1600)
  assert.equal(h.form.current.value.grossWeight,120.5)
  assert.equal(await h.form.submit(),true,`${name}: save`)
  assert.equal(h.requests.length,1)
  assert.equal(h.requests[0].payload.gross_weight,120.5)
  assert.equal(h.requests[0].payload.capture.gross_kg,120.5)
  assert.equal(h.requests[0].mode,returnMode?'return':'create')
  assert.equal(calibrationReads,0,`${name}: local calibration must not be read`)
  assert.equal(storage.get(key),value,`${name}: independent calibration record must be preserved`)
  assert.equal(writes.length,0)
 }
})

// Full transport integration: real bytes -> decoder -> session -> raw stability -> Vue form.
async function floorStream(t, returnMode = false, extra = {}) {
 const h = harness(t, { floor:true, realFloor:true, returnMode, ...extra }); await h.start(); await h.form.selectBottle('101')
 let seq=0
 return {...h, send(kg, ms=100, opts={}) { const b=h.packet(kg,opts.repeat?seq:++seq,opts.status||0);if(opts.bad)b[4]^=1;h.bytes(b,ms);return b },
  coalesce(kg){h.bytes([...h.packet(kg,++seq),...h.packet(kg,++seq)])}}
}
test('real BLE duplicate and coalesced frames preserve stable captures in both pages',async t=>{
 for(const mode of [true,false]) {
  const h=await floorStream(t,mode)
  for(let i=0;i<20;i++)h.send(185.1)
  assert.equal(h.form.readingReady.value,true)
  h.send(185.1,40,{repeat:true});h.viewTick()
  assert.equal(h.form.current.value.grossWeight,185);assert.equal(h.form.readingReady.value,true)
  for(let i=0;i<20;i++){h.coalesce(185.1);h.viewTick();assert.equal(h.form.readingReady.value,true)}
  assert.equal(await h.form.submit(),true);assert.equal(h.requests[0].payload.gross_weight,185)
 }
})
test('real BLE duplicates never renew freshness or recover a bad packet',async t=>{
 const h=await floorStream(t);for(let i=0;i<20;i++)h.send(185)
 for(let i=0;i<6;i++)h.send(185,100,{repeat:true})
 h.viewTick();assert.equal(h.form.current.value.capture,null);assert.equal(await h.form.submit(),false)
 h.send(185);assert.equal(h.form.current.value.capture.stable,false)
 for(let i=0;i<16;i++)h.send(185)
 h.send(185,100,{bad:true});h.viewTick();assert.equal(h.form.current.value.capture,null)
 h.send(185,100,{repeat:true});h.viewTick();assert.equal(h.form.readingReady.value,true) // corrupt packet was never accepted; valid retransmission is new
 const last=h.send(185);const bad=[...last];bad[4]^=1;h.bytes(bad,100);h.bytes(last,100);h.viewTick()
 assert.equal(h.form.current.value.capture,null);assert.equal(h.form.readingReady.value,false)
})
test('real BLE isolated bad packet suspends save, long silence or boot restarts stability',async t=>{
 const h=await floorStream(t);for(let i=0;i<20;i++)h.send(185)
 h.send(185,100,{bad:true});assert.equal(await h.form.submit(),false)
 h.send(185);assert.equal(h.form.readingReady.value,true)
 h.advance(501);assert.equal(await h.form.submit(),false) // action checks real clock before UI timer
 h.viewTick();assert.equal(h.form.current.value.grossWeight,null)
 h.send(185);assert.equal(h.form.current.value.capture.stable,false)
 for(let i=0;i<16;i++)h.send(185)
 h.send(0,100,{status:0xe0});assert.equal(h.form.current.value.capture,null)
 h.send(185);assert.equal(h.form.current.value.capture.stable,false)
})
test('real BLE raw boundary noise stabilises, display/save agree and slow changes still follow',async t=>{
 for(const initial of [184.7,184.8]) {
  const h=await floorStream(t);h.send(initial)
  for(let i=0;i<40;i++)h.send(184.75+(i%2?0.02:-0.02))
  assert.equal(h.form.readingReady.value,true)
  const shown=h.form.snapshot.value.display_kg;assert.equal(h.form.current.value.grossWeight,shown)
  assert.equal(await h.form.submit(),true);assert.equal(h.requests[0].payload.gross_weight,shown)
 }
 const h=await floorStream(t);for(let i=0;i<20;i++)h.send(185)
 for(let i=1;i<=100;i++)h.send(185-i*0.01)
 assert.equal(h.form.current.value.capture.stable,false);assert.equal(h.form.current.value.grossWeight,184)
 for(let i=1;i<=100;i++)h.send(184-i*0.005)
 assert.equal(h.form.current.value.capture.stable,true);assert.equal(h.form.current.value.grossWeight,183.5)
 h.send(0);assert.equal(h.form.current.value.grossWeight,0);assert.equal(h.form.readingReady.value,false)
 h.send(-20);assert.equal(h.form.current.value.grossWeight,-20)
})
test('same receive time cannot manufacture elapsed stability; stamps wrap and reconnect safely',async t=>{
 const h=await floorStream(t)
 for(let i=0;i<30;i++)h.bytes(h.packet(185,65520+i),0)
 assert.equal(h.form.current.value.capture.stable,false)
 for(let i=0;i<20;i++)h.send(185)
 assert.equal(h.form.readingReady.value,true)
 h.disconnectNative();assert.equal(h.form.current.value.capture,null)
 assert.equal(await h.form.connect(),true);h.send(185);assert.equal(h.form.current.value.capture.stable,false)
})
test('real return minimum keeps low live display but blocks submission until half tare',async t=>{
 const h=await floorStream(t,true);for(let i=0;i<20;i++)h.send(0.4)
 assert.equal(h.form.current.value.grossWeight,0.5);assert.equal(h.form.readingReady.value,false)
 assert.equal(await h.form.submit(),false);assert.match(h.form.error.value,/50%/);assert.equal(h.requests.length,0)
 for(let i=0;i<20;i++)h.send(50)
 assert.equal(h.form.readingReady.value,true);assert.equal(await h.form.submit(),true)
})
test('real BLE unload while preview is pending preserves the clicked gross snapshot',async t=>{
 let release
 const h=await floorStream(t,false,{preview:(params,count,result)=> count===2?new Promise(resolve=>{release=()=>resolve(result)}):result})
 for(let i=0;i<20;i++)h.send(185)
 const pending=h.form.submit();assert.equal(typeof release,'function')
 h.send(0);h.disconnectNative();release()
 assert.equal(await pending,true);assert.equal(h.requests[0].payload.gross_weight,185);assert.equal(h.requests[0].payload.capture.gross_kg,185)
})
test('mixed valid boot/movement and corrupt packet cannot preserve old stability',async t=>{
 for(const [kg,status] of [[0,0xe0],[160,0]]) {
  const h=await floorStream(t);for(let i=0;i<20;i++)h.send(185)
  const bad=h.packet(185,22);bad[4]^=1
  h.bytes([...h.packet(kg,21,status),...bad]);assert.equal(h.form.current.value.capture,null)
  h.bytes(h.packet(185,23));assert.equal(h.form.current.value.capture.stable,false);assert.equal(h.form.readingReady.value,false)
 }
})

test('captured unloading bytes never perform synchronous draft storage in the receive path', async t => {
 const fixture=JSON.parse(fs.readFileSync('scripts/fixtures/floor-field-unload-20261113.json','utf8'))
 for(const returnMode of [true,false]) {
  let reads=0,writes=0
  const options={floor:true,realFloor:true,returnMode,onStorageRead:()=>reads++,onStorageWrite:()=>writes++}
  const h=harness(t,options);await h.start();await h.form.selectBottle('101')
  reads=0;writes=0;options.storageDelayMs=200 // injected stress, not a measured field latency
  const start=h.now()+1
  for(const row of fixture.frames) {
   const receivedAt=start+row.at_ms
   h.bytes([...Buffer.from(row.hex,'hex')],Math.max(0,receivedAt-h.now()),receivedAt);h.viewTick()
   assert.notEqual(h.form.current.value.capture,null,'continuous valid input must stay readable')
  }
  assert.equal(reads,0);assert.equal(writes,0)
  const root=JSON.parse(h.storage.get(`crm_pda_floor${returnMode?'_return':''}_reweigh_v1:u1:work-v3`))
  assert.equal(root.current.bottleNo,'101');assert.equal(root.current.capture,null)
  assert.equal(root.current.grossWeight,null)
 }
})

test('floor live weights do not revive from drafts while frozen submissions remain durable', async t => {
 const h=await floorStream(t,true);for(let i=0;i<20;i++)h.send(124)
 h.form.setText('remark','保留瓶号和备注')
 const root=JSON.parse(h.storage.get('crm_pda_floor_return_reweigh_v1:u1:work-v3'))
 assert.equal(root.current.capture,null);assert.equal(root.current.grossWeight,null)
 assert.equal(root.current.remark,'保留瓶号和备注');assert.equal(root.current.preview.gross_weight,null)
 const restarted=harness(t,{floor:true,returnMode:true,storage:new Map(h.storage)});await restarted.start()
 assert.equal(restarted.form.current.value.bottleNo,'101');assert.equal(restarted.form.current.value.capture,null)
 assert.equal(restarted.form.readingReady.value,false)
 assert.equal(await h.form.submit(),true)
 const saved=JSON.parse(h.storage.get('crm_pda_floor_return_reweigh_v1:u1:work-v3'))
 assert.equal(saved.current.frozen.payload.gross_weight,124)
})

test('floor filling create and correction reject nonpositive net or fill before preview', async t => {
 for(const mode of ['create','correct']) {
  const h=await floorStream(t,false,{mode})
  for(const [kg,reason] of [[0.5,/净重/],[100,/净重/],[103,/灌装量/],[105,/灌装量/]]) {
   for(let i=0;i<20;i++)h.send(kg)
   assert.equal(h.form.readingReady.value,false)
   const before=h.previews.length
   assert.equal(await h.form.submit(),false);assert.match(h.form.error.value,reason)
   assert.equal(h.previews.length,before);assert.equal(h.requests.length,0)
  }
  for(let i=0;i<20;i++)h.send(105.5)
  assert.equal(h.form.readingReady.value,true);assert.equal(await h.form.submit(),true)
 }
})

test('floor same-page hide and show clears only unsubmitted live readings', async t => {
 for(const returnMode of [true,false]) {
  const h=await floorStream(t,returnMode);for(let i=0;i<20;i++)h.send(124)
  h.form.setText('remark','保留');await h.form.deactivate();await h.form.activate()
  assert.equal(h.form.current.value.bottleNo,'101');assert.equal(h.form.current.value.remark,'保留')
  assert.equal(h.form.current.value.capture,null);assert.equal(h.form.current.value.grossWeight,null)
  assert.equal(h.form.readingReady.value,false)
  assert.match(h.form.message.value,/请连接地秤/)
  assert.equal(await h.form.connect(),true);for(let i=0;i<20;i++)h.send(124)
  assert.equal(await h.form.submit(),true)
  const frozen=copy(h.form.current.value.frozen)
  await h.form.deactivate();await h.form.activate()
  assert.deepEqual(copy(h.form.current.value.frozen),frozen);assert.equal(h.form.current.value.grossWeight,124)
 }
})

test('floor missing readings never retain the ready-to-save message',async t=>{
 for(const disconnect of [true,false]) {
  const h=await floorStream(t);for(let i=0;i<20;i++)h.send(124)
  assert.match(h.form.message.value,/可以保存/)
  if(disconnect) h.disconnectNative();else { h.advance(501);h.viewTick() }
  assert.equal(h.form.current.value.capture,null);assert.equal(h.form.readingReady.value,false)
  assert.doesNotMatch(h.form.message.value,/可以保存/);assert.match(h.form.message.value,/等待地秤有效读数/)
 }
})
