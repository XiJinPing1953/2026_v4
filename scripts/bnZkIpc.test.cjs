'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { makeHarness, dir } = require('./fixtures/bnZkMain.cjs')

test('IPC operations are named capabilities; only the local management main frame may control or reconfigure', () => {
	const h = makeHarness()
	for (const name of ['bn-zk:mute', 'bn-zk:reset', 'config:save', 'gateway:start', 'gateway:probe', 'gateway:login', 'display:layout']) {
		assert.throws(() => h.call(name, h.other), /仅限本机管理/)
		assert.throws(() => h.call(name, { ...h.same, senderFrame: { ...h.same.senderFrame } }), /仅限本机管理/)
	}
	h.same.senderFrame.url = 'file:///other.html'
	assert.throws(() => h.call('bn-zk:mute', h.same), /仅限本机管理/)
	assert.deepEqual([...h.handlers.keys()].filter(k => k.startsWith('bn-zk:')).sort(), ['bn-zk:mute', 'bn-zk:reset'])
	assert.deepEqual(h.calls, [])
})

test('native confirmation defaults to cancel, rejects overlapping prompts and detects reconnection or revocation', async () => {
	const h = makeHarness()
	h.online(1, false)
	await assert.rejects(h.call('bn-zk:mute', h.same), /远控/)
	h.online(1)
	h.setAnswer(async (_window, opts) => { assert.equal(opts.defaultId, opts.cancelId); return { response: 0 } })
	assert.equal(await h.call('bn-zk:reset', h.same), false)
	let confirm
	h.setAnswer(() => new Promise(res => { confirm = () => res({ response: 1 }) }))
	const first = h.call('bn-zk:mute', h.same)
	await assert.rejects(h.call('bn-zk:reset', h.same), /待确认/)
	h.online(2)
	confirm()
	await assert.rejects(first, /连接已变更/)
	const next = h.call('bn-zk:reset', h.same)
	h.online(2, false)
	confirm()
	await assert.rejects(next, /连接已变更/)
	assert.deepEqual(h.calls, [])
	h.online(2)
	h.setAnswer(async () => ({ response: 1 }))
	assert.equal(await h.call('bn-zk:mute', h.same), true)
	assert.equal(await h.call('bn-zk:reset', h.same), true)
	assert.deepEqual(h.calls, ['mute', 'reset'])
})

test('layout persists across window initial-state requests and never dispatches a device command', async () => {
	const h = makeHarness()
	h.online(1)
	for (const mode of ['split', 'tank', 'gas']) {
		assert.equal(h.call('display:layout', h.same, mode), mode)
		for (const win of [h.same, h.other]) {
			assert.equal((await h.call('app:getInitialState', win)).state.displayLayout, mode)
		}
	}
	assert.throws(() => h.call('display:layout', h.same, 'reset'), /无效/)
	assert.deepEqual(h.calls, [])
})

test('saving point names persists trimmed names and relabels both windows immediately and on later polls', async () => {
	const events = []
	const files = new Map()
	const h = makeHarness({ files, send: (page, topic, state) => events.push({ page, topic, state }) })
	const save = bnZk => h.call('config:save', h.same, { bnZk })
	const { bnZk } = await save({ enabled: true, port: 'FAKE', enable_remote_control: true, pointNames: { '1:1': '旧名', '1:2': '北侧', '3:12': '保留' } })
	h.setRunning()
	const sample = { status: 'online', canControl: true, connectionId: 4, sampledAt: 1234,
		snapshot: { channels: [{ loop: 1, channel: 1, concentration: 0 }, { loop: 1, channel: 2, concentration: 12 }] } }
	h.publish(sample)
	events.length = 0
	const saved = await save({ ...bnZk, pointNames: { ...bnZk.pointNames, '1:1': ' 储罐区东 ', '1:2': '  ' } })
	const expected = { '1:1': '储罐区东', '3:12': '保留' }
	assert.deepEqual(JSON.parse([...files.values()][0]).bnZk.pointNames, expected)
	assert.deepEqual(events.map(e => [e.page, e.topic]), [['index', 'gateway:state'], ['display', 'gateway:state']])
	h.publish(sample)
	for (const { state: { bnZk: device } } of events) {
		assert.equal(device.connectionId, 4)
		assert.equal(device.sampledAt, 1234)
		assert.equal(device.canControl, true)
		assert.deepEqual(Array.from(device.snapshot.channels, ch => [ch.name, ch.concentration]), [['储罐区东', 0], ['', 12]])
	}
	assert.deepEqual(h.calls, [])
	const reopened = makeHarness({ files })
	const initial = await reopened.call('app:getInitialState', reopened.same)
	assert.deepEqual({ ...initial.config.bnZk.pointNames }, expected)
	await save({ ...saved.bnZk, station: 2 })
	assert.equal(h.calls.length, 1)
	assert.equal(h.calls[0].start.station, 2)
	assert.equal('pointNames' in h.calls[0].start, false)
})

test('preload exports neither a raw send nor any hardware controls on the external display', () => {
	for (const page of ['index', 'display']) {
		let api
		const invokes = []
		vm.runInNewContext(fs.readFileSync(path.join(dir, 'preload.cjs'), 'utf8'), {
			window: { location: { pathname: '/renderer/' + page + '.html' } },
			require: () => ({
				contextBridge: { exposeInMainWorld(_key, value) { api = value } },
				ipcRenderer: { invoke: (...args) => invokes.push(args) }
			})
		})
		assert.equal(api.invoke, undefined)
		assert.equal(api.write, undefined)
		if (page === 'display') {
			assert.deepEqual(Object.keys(api).sort(), ['acknowledgeAlarms','closeDisplay','getInitialState','onState','onTestSound','playTestSound'])
			continue
		}
		api.muteController(0, 3)
		api.resetController(0, 3)
		assert.deepEqual(invokes, [['bn-zk:mute'], ['bn-zk:reset']])
	}
})
