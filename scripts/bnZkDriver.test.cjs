'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { createBnZkDriver } = require('../apps/tank-gateway/bnZkDriver.cjs')

const system = Buffer.from('0103140000000000000000000000000166007b000100091161', 'hex')
const probes = Buffer.from('0103240001000000010000000100000001000000010000000100000001000000010000000100004cbf', 'hex')
const mute = '010600020001e9ca'
const reset = '01060001000119ca'
const settle = () => new Promise(resolve => setImmediate(resolve))

function harness(t, settings = {}, respond = (frame, deliver) => {
	if (frame[1] === 6) return deliver(frame)
	const reply = frame.readUInt16BE(2) === 0 ? system : probes
	deliver(reply.subarray(0, 4))
	deliver(reply.subarray(4), 2)
}) {
	let time = 0
	let serial = 0
	const timers = new Map()
	const clock = {
		now: () => time, wall: () => 1000000 + time,
		setTimeout(fn, ms) { const id = ++serial; timers.set(id, { at: time + ms, fn }); return id },
		clearTimeout(id) { timers.delete(id) }
	}
	const config = { enabled: true, port: 'FAKE', ...settings }
	const packets = [], logs = [], states = [], ports = []
	const driver = createBnZkDriver({ clock, onState: s => states.push(s), log: e => logs.push(e),
		createPort(settings) {
			assert.match(settings.port, /^FAKE/)
			const port = new EventEmitter()
			port.isOpen = false
			port.open = cb => { port.isOpen = true; cb() }
			port.close = cb => { port.isOpen = false; port.emit('close'); cb() }
			port.write = (frame, cb) => {
				assert.equal(port.isOpen, true)
				packets.push({ hex: frame.toString('hex'), time, port: settings.port })
				cb()
				respond(frame, (data, delay = 1) => clock.setTimeout(() => {
					if (port.isOpen) port.emit('data', Buffer.from(data))
				}, delay), port, clock)
			}
			ports.push(port)
			return port
		}
	})
	async function advance(until) {
		for (let i = 0; i < 300; i++) {
			await settle()
			if (until()) return
			const first = [...timers].sort((a, b) => a[1].at - b[1].at)[0]
			assert.ok(first, 'expected scheduled fake work')
			timers.delete(first[0])
			time = first[1].at
			first[1].fn()
		}
		assert.fail('fake-clock deadline')
	}
	driver.start(config)
	t.after(() => driver.stop())
	return { driver, config, states, packets, ports, logs, advance,
		online: () => advance(() => states.at(-1).status === 'online') }
}

test('default read-only rejects both calls immediately and across polling with zero control frames', async t => {
	const h = harness(t)
	await assert.rejects(h.driver.mute(), /远控已关闭/)
	await h.online()
	await assert.rejects(h.driver.reset(), /远控已关闭/)
	assert.deepEqual(h.packets.map(p => p.hex), ['01030000000ac5cd', '0103000a0012e5c5'])
	assert.deepEqual(Object.keys(h.driver).sort(), ['mute', 'reset', 'start', 'stop'])
	assert.equal(h.states.at(-1).snapshot.channels.length, 9)
})

test('poll and concurrent commands share a single flight, 250ms spacing and exact two allowed PDUs', async t => {
	const h = harness(t, { enable_remote_control: true, debug: true, intervalMs: 250 })
	await h.online()
	const commands = Promise.all([h.driver.mute(), h.driver.reset()])
	await h.advance(() => h.logs.filter(e => e.level === 'INFO').length === 2)
	await commands
	await h.advance(() => h.states.filter(s => s.status === 'online').length === 2)
	assert.deepEqual(h.packets.filter(p => p.hex.slice(2, 4) !== '03').map(p => p.hex), [mute, reset])
	assert.ok(h.packets.slice(1).every((p, i) => p.time - h.packets[i].time >= 250))
	assert.ok(h.logs.some(e => e.level === 'DEBUG' && e.message === 'TX 01 06 00 02 00 01 E9 CA'))
	assert.ok(h.logs.some(e => e.level === 'DEBUG' && e.message === 'RX ' + probes.toString('hex').toUpperCase().match(/../g).join(' ')))
	assert.ok(h.logs.every(e => e.port === 'FAKE' && e.station === 1 && Number.isFinite(Date.parse(e.time))))
})

test('closing permission while waiting for the throttle prevents transmission; stop drops all pending work', async t => {
	const h = harness(t, { enable_remote_control: true })
	await h.online()
	const denied = assert.rejects(h.driver.mute(), /已停止或配置已变更/)
	await settle()
	h.driver.start({ ...h.config, enable_remote_control: false })
	await denied
	await h.online()
	await h.driver.stop()
	assert.ok(h.ports.every(p => !p.isOpen && p.listenerCount('data') === 0))
	assert.ok(h.packets.every(p => p.hex.slice(2, 4) === '03'))
	assert.equal(h.logs.some(e => e.level === 'INFO'), false)
})

for (const [label, reply, pattern] of [
	['lost echo', null, /超时/], ['exception', '018602c3a1', /0x86.*0x02/],
	['different valid echo', reset, /回显/], ['corrupt echo', '010600020001e9cb', /CRC/]
]) {
	test(label + ' invalidates session; reconnect only reads and never replays the command', async t => {
		const h = harness(t, { enable_remote_control: true }, (frame, deliver) => {
			if (frame[1] === 3) deliver(frame.readUInt16BE(2) ? probes : system)
			else if (reply) deliver(Buffer.from(reply, 'hex'))
		})
		await h.online()
		const previous = h.states.at(-1).sampledAt
		const denied = assert.rejects(h.driver.mute(), pattern)
		await h.advance(() => h.states.at(-1).status === 'error')
		await denied
		assert.equal(h.states.at(-1).sampledAt, previous)
		assert.equal(h.states.at(-1).snapshot, null)
		await h.online()
		assert.equal(h.ports.length, 2)
		assert.deepEqual(h.packets.filter(p => p.hex.slice(2, 4) === '06').map(p => p.hex), [mute])
		assert.equal(h.logs.some(e => e.level === 'INFO'), false)
	})
}

test('private protocol markers split across chunks trigger the panel hint and release the port', async t => {
	for (const marker of ['@INQ', '@RST']) {
		const h = harness(t, {}, (_frame, deliver) => { deliver(marker.slice(0, 2)); deliver(marker.slice(2) + 'xx#', 2) })
		await h.advance(() => h.states.at(-1).status === 'error')
		assert.equal(h.states.at(-1).message, '检测到主机处于私有主动上报模式，请检查面板 1124 菜单是否已设为 `1|9600`')
		assert.ok(h.logs.some(e => e.level === 'WARN' && e.message.includes('1124')))
		await h.driver.stop()
	}
})

test('disconnect during idle, reopen and switching physical port cannot publish an old snapshot', async t => {
	const h = harness(t, { enable_remote_control: true })
	await h.online()
	h.ports[0].emit('error', new Error('adapter unplugged'))
	await h.advance(() => h.states.at(-1).status === 'error')
	await assert.rejects(h.driver.reset(), /离线/)
	await h.online()
	const pending = assert.rejects(h.driver.reset())
	h.driver.start({ ...h.config, port: 'FAKE2' })
	await pending
	await h.online()
	assert.equal(h.states.at(-1).connectionId, 3)
	assert.equal(h.packets.at(-1).port, 'FAKE2')
	assert.ok(h.packets.every(p => p.hex.slice(2, 4) === '03'))
})

test('an already eligible command waits for the entire delayed read response and RTU frame boundary', async t => {
	let readCount = 0
	const h = harness(t, { enable_remote_control: true, intervalMs: 500 }, (frame, deliver) => {
		if (frame[1] === 6) return deliver(frame)
		readCount++
		deliver(frame.readUInt16BE(2) ? probes : system, readCount === 3 ? 420 : 1)
	})
	await h.online()
	await h.advance(() => readCount === 3)
	const readTime = h.packets.at(-1).time
	const command = h.driver.reset()
	await h.advance(() => h.logs.some(e => e.level === 'INFO'))
	await command
	const control = h.packets.find(p => p.hex === reset)
	assert.ok(control.time >= readTime + 420 + 4)
})

test('a trailing fragment within the RTU frame invalidates the entire acquisition', async t => {
	const h = harness(t, {}, (_frame, deliver) => {
		deliver(system)
		deliver(Buffer.from([0]), 2)
	})
	await h.advance(() => h.states.at(-1).status === 'error')
	assert.match(h.states.at(-1).message, /长度/)
	assert.ok(h.states.every(s => s.snapshot == null))
})

test('partial poll failure discards all current channels but retains last complete sample time', async t => {
	let reads = 0
	const h = harness(t, {}, (frame, deliver) => {
		reads++
		if (reads === 4) return deliver(Buffer.from('018302c0f1', 'hex'))
		deliver(frame.readUInt16BE(2) ? probes : system)
	})
	await h.online()
	const lastGood = h.states.at(-1)
	await h.advance(() => h.states.at(-1).status === 'error')
	assert.equal(h.states.at(-1).sampledAt, lastGood.sampledAt)
	assert.equal(h.states.at(-1).snapshot, null)
	assert.equal(h.states.filter(s => s.status === 'online').length, 1)
	await h.online()
	assert.ok(h.states.at(-1).sampledAt > lastGood.sampledAt)
})

test('a disabled legacy configuration never constructs a serial adapter', async () => {
	let attempts = 0
	const driver = createBnZkDriver({ createPort() { attempts++; throw new Error('unexpected serial port') } })
	driver.start({})
	await settle()
	await assert.rejects(driver.reset(), /远控已关闭/)
	assert.equal(attempts, 0)
	await driver.stop()
})

test('stopping during asynchronous port open closes the late handle before any TX', async () => {
	const port = new EventEmitter()
	let opened
	let writes = 0
	port.open = cb => { opened = () => { port.isOpen = true; cb() } }
	port.close = cb => { port.isOpen = false; cb() }
	port.write = () => { writes++ }
	const h = createBnZkDriver({ createPort: () => port })
	h.start({ enabled: true, port: 'FAKE', enable_remote_control: true })
	await settle()
	const stopped = h.stop()
	opened()
	await stopped
	assert.equal(writes, 0)
	assert.equal(port.isOpen, false)
	assert.equal(port.listenerCount('data'), 0)
})
