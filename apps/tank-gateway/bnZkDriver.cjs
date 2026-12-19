'use strict'

const { performance } = require('node:perf_hooks')
const { normalizeConfig, readRequest, muteRequest, resetRequest, assertAllowedRequest, responseLength, decodeResponse, collectSnapshot } = require('./bnZkProtocol.cjs')

const PRIVATE_MODE = '检测到主机处于私有主动上报模式，请检查面板 1124 菜单是否已设为 `1|9600`'
const realClock = { now: () => performance.now(), wall: Date.now, setTimeout, clearTimeout }

function hex(bytes) {
	return bytes.toString('hex').toUpperCase().match(/../g)?.join(' ') || ''
}

function createSerialPort(config) {
	const { SerialPort } = require('serialport')
	return new SerialPort({ path: config.port, baudRate: config.baudRate, dataBits: 8,
		stopBits: 1, parity: 'none', lock: true, autoOpen: false })
}

function pause(clock, ms, signal) {
	signal.throwIfAborted()
	return new Promise((resolve, reject) => {
		const timer = clock.setTimeout(() => { signal.removeEventListener('abort', cancel); resolve() }, ms)
		function cancel() { clock.clearTimeout(timer); reject(signal.reason) }
		signal.addEventListener('abort', cancel, { once: true })
	})
}

function createBnZkDriver({ createPort = createSerialPort, clock = realClock, onState = () => {}, log = console.log } = {}) {
	let lifetime = null
	let lifecycle = Promise.resolve()
	let config = normalizeConfig()
	let connection = null
	let connectionId = 0
	let lastTx = -Infinity
	let sampledAt = null

	function publish(status, message = '', snapshot = null) {
		onState({ status, message, sampledAt, snapshot, connectionId,
			canControl: status === 'online' && config.enable_remote_control === true })
	}

	function record(settings, level, message) {
		log({ time: new Date(clock.wall()).toISOString(), level, port: settings.port, station: settings.station, message })
	}

	async function session(settings, parent) {
		let port
		try { port = createPort(settings) } catch (err) {
			if (!parent.aborted) publish('error', err.message)
			throw err
		}
		const ac = new AbortController()
		const signal = ac.signal
		const fail = error => ac.abort(error instanceof Error ? error : new Error('BN-ZK 串口已断开'))
		const cancel = () => fail(parent.reason)
		const closed = () => fail(new Error('BN-ZK 串口已断开'))
		let receive = null
		let queue = Promise.resolve()
		let tail = ''
		let online = false

		function data(chunk) {
			if (signal.aborted) return
			const ascii = tail + chunk.toString('latin1')
			tail = ascii.slice(-3)
			if (ascii.includes('@RST') || ascii.includes('@INQ')) {
				if (settings.debug) record(settings, 'DEBUG', 'RX ' + hex(chunk))
				fail(new Error(PRIVATE_MODE))
			} else if (receive) receive(chunk)
			else if (settings.debug) record(settings, 'DEBUG', 'RX ' + hex(chunk))
		}

		function exchange(frame, action) {
			assertAllowedRequest(frame, settings.station, action, config.enable_remote_control)
			return new Promise((resolve, reject) => {
				let buffer = Buffer.alloc(0)
				let endTimer
				const timeout = clock.setTimeout(() => finish(new Error('BN-ZK 响应超时或帧不完整')), settings.timeoutMs)
				function finish(error, result) {
					clock.clearTimeout(timeout)
					clock.clearTimeout(endTimer)
					receive = null
					tail = ''
					if (settings.debug && buffer.length) record(settings, 'DEBUG', 'RX ' + hex(buffer))
					signal.removeEventListener('abort', aborted)
					if (error) reject(error)
					else resolve(result)
				}
				function aborted() { finish(signal.reason) }
				signal.addEventListener('abort', aborted, { once: true })
				receive = chunk => {
					if (buffer.length + chunk.length > 256) return finish(new Error('BN-ZK 响应超长'))
					buffer = Buffer.concat([buffer, chunk])
					const expected = responseLength(frame, buffer)
					if (buffer.length > expected) return finish(new Error('BN-ZK 响应长度超界'))
					const wrongHeader = buffer.length >= 5 && (buffer[0] !== frame[0] || (buffer[1] !== frame[1] && buffer[1] !== (frame[1] | 0x80)))
					const completeRead = buffer.length >= 5 && buffer[1] === 3 && buffer.length === buffer[2] + 5
					if (buffer.length === expected || completeRead || wrongHeader) {
						clock.clearTimeout(endTimer)
						endTimer = clock.setTimeout(() => {
							try { finish(null, decodeResponse(frame, buffer)) } catch (err) { finish(err) }
						}, Math.ceil(35000 / settings.baudRate))
					}
				}
				if (settings.debug) record(settings, 'DEBUG', 'TX ' + hex(frame))
				lastTx = clock.now()
				try { port.write(frame, err => { if (err) fail(err) }) } catch (err) { fail(err) }
			})
		}

		function transact(frame, action = null) {
			const task = queue.then(async () => {
				signal.throwIfAborted()
				while (clock.now() - lastTx < 250) await pause(clock, Math.ceil(250 - (clock.now() - lastTx)), signal)
				signal.throwIfAborted()
				if (action && (!online || config.enable_remote_control !== true)) throw new Error('BN-ZK 远控已关闭或设备离线')
				let result
				try {
					result = await exchange(frame, action)
				} catch (err) {
					fail(err)
					if (!action) throw err
					const message = action + '结果未确认：' + err.message
					record(settings, 'WARN', message)
					throw new Error(message)
				}
				if (action) record(settings, 'INFO', action + '成功（已验证控制器回显）')
				return result
			})
			queue = task.catch(() => {})
			return task
		}

		const read = (address, count) => transact(readRequest(settings.station, address, count))
		async function control(action, frame) {
			if (config.enable_remote_control !== true || !online || signal.aborted) throw new Error('BN-ZK 远控已关闭或设备离线')
			return transact(frame, action)
		}

		port.on('data', data)
		port.on('error', fail)
		port.on('close', closed)
		parent.addEventListener('abort', cancel, { once: true })
		try {
			parent.throwIfAborted()
			await new Promise((resolve, reject) => port.open(err => err ? reject(err) : resolve()))
			signal.throwIfAborted()
			connectionId++
			connection = {
				mute: () => control('消音', muteRequest(settings.station)),
				reset: () => control('复位', resetRequest(settings.station))
			}
			while (!signal.aborted) {
				const started = clock.now()
				const snapshot = await collectSnapshot(settings, read, msg => record(settings, 'WARN', msg))
				signal.throwIfAborted()
				online = true
				sampledAt = clock.wall()
				publish('online', '', snapshot)
				await pause(clock, Math.max(0, started + settings.intervalMs - clock.now()), signal)
			}
			signal.throwIfAborted()
		} catch (err) {
			if (!parent.aborted) publish('error', err.message)
			throw err
		} finally {
			connection = null
			online = false
			fail(new Error('BN-ZK 会话已结束'))
			parent.removeEventListener('abort', cancel)
			await queue
			if (port.isOpen) await new Promise(resolve => port.close(resolve))
			port.removeListener('data', data)
			port.removeListener('error', fail)
			port.removeListener('close', closed)
		}
	}

	async function run(settings, signal) {
		let retryMs = 500
		while (!signal.aborted) {
			const previousSample = sampledAt
			try {
				await session(settings, signal)
			} catch (err) {
				if (signal.aborted) break
				record(settings, 'WARN', err.message)
				if (previousSample !== sampledAt) retryMs = 500
				try { await pause(clock, retryMs, signal) } catch { break }
				retryMs = Math.min(10000, retryMs * 2)
			}
		}
	}

	function stop() {
		if (lifetime) lifetime.abort(new Error('BN-ZK 已停止或配置已变更'))
		lifetime = null
		connection = null
		publish('stopped')
		return lifecycle
	}

	function start(input) {
		const next = normalizeConfig(input)
		if (lifetime && JSON.stringify(next) === JSON.stringify(config)) return
		if (config.port !== next.port || config.station !== next.station) sampledAt = null
		if (lifetime) stop()
		config = next
		if (!next.enabled) { publish('disabled'); return }
		lifetime = new AbortController()
		const signal = lifetime.signal
		publish('connecting')
		// Await closure of the previous native handle, including a still-pending open.
		lifecycle = lifecycle.then(() => run(next, signal))
	}

	function requireControl() {
		if (config.enable_remote_control !== true) throw new Error('BN-ZK 远控已关闭')
		if (!connection) throw new Error('BN-ZK 设备离线')
		return connection
	}

	return Object.freeze({ start, stop, mute: async () => requireControl().mute(), reset: async () => requireControl().reset() })
}

module.exports = { createBnZkDriver }
