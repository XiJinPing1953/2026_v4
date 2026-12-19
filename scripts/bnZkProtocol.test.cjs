'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { normalizeConfig, readRequest, muteRequest, resetRequest, decodeResponse, collectSnapshot } = require('../apps/tank-gateway/bnZkProtocol.cjs')
const hex = s => Buffer.from(s.replaceAll(' ', ''), 'hex')

// Literal field captures. Never derive expected bytes using the production encoder.
const systemTx = hex('01 03 00 00 00 0A C5 CD')
const systemRx = hex('01 03 14 00 00 00 00 00 00 00 00 00 00 00 00 01 66 00 7B 00 01 00 09 11 61')
const probesTx = hex('01 03 00 0A 00 12 E5 C5')
const probesRx = hex('01 03 24 00 01 00 00 00 01 00 00 00 01 00 00 00 01 00 00 00 01 00 00 00 01 00 00 00 01 00 00 00 01 00 00 00 01 00 00 4C BF')

test('two field reads produce 35.8 V, 12.3 V and CH01–09 normal at 0 %LEL', async () => {
	const requests = []
	const snapshot = await collectSnapshot(normalizeConfig(), async (address, count) => {
		const frame = readRequest(1, address, count)
		requests.push(frame)
		return decodeResponse(frame, requests.length === 1 ? systemRx : probesRx)
	}, assert.fail)
	assert.deepEqual(requests, [systemTx, probesTx])
	const { system, channels } = snapshot
	assert.deepEqual(system.raw, [0, 0, 0, 0, 0, 0, 358, 123, 1, 9])
	assert.deepEqual([system.mainVoltage, system.backupVoltage, system.loops, system.firstCount], [35.8, 12.3, 1, 9])
	assert.equal(channels.length, 9)
	for (const [i, ch] of channels.entries()) {
		assert.deepEqual([ch.channel, ch.status, ch.concentration, ch.unit, ch.precision], [i + 1, '正常', 0, '%LEL', 0])
	}
	assert.deepEqual([snapshot.alarmCount, snapshot.faultCount], [0, 0])
})

test('both allowed writes exactly match field request and echo, including little-endian CRC', () => {
	for (const [build, bytes] of [[muteRequest, '01 06 00 02 00 01 E9 CA'], [resetRequest, '01 06 00 01 00 01 19 CA']]) {
		assert.deepEqual(build(1), hex(bytes))
		assert.equal(decodeResponse(build(1), hex(bytes)), undefined)
	}
	assert.throws(() => decodeResponse(muteRequest(1), resetRequest(1)), /回显/)
})

test('strict frame validation rejects CRC, station, function, byte count, length and manual typo', () => {
	const crc = require('modbus-serial/utils/crc16')
	function signed(bytes) {
		const frame = Buffer.concat([hex(bytes), Buffer.alloc(2)])
		frame.writeUInt16LE(crc(frame.subarray(0, -2)), frame.length - 2)
		return frame
	}
	const req = readRequest(1, 10, 1)
	for (const [response, reason] of [
		[hex('01 83 02 AB F3'), /CRC/], [signed('02 03 02 00 01'), /从站/],
		[signed('01 04 02 00 01'), /功能码/], [signed('01 03 04 00 01'), /字节数/],
		[signed('01 03 04 00 00 00 01'), /长度/], [signed('01 83 02 00'), /长度/],
		[hex('01 03'), /长度/], [hex('01 83 02 C0 F1'), /0x83.*0x02.*地址/],
		[hex('01 83 01 80 F0'), /0x83.*0x01.*功能码/]
	]) assert.throws(() => decodeResponse(req, response), reason)
	assert.throws(() => decodeResponse(muteRequest(1), hex('01 86 01 83 A0')), /0x86.*0x01/)
	assert.throws(() => decodeResponse(resetRequest(1), hex('01 86 02 C3 A1')), /0x86.*0x02/)
	assert.throws(() => decodeResponse(req, hex('01 86 02 C3 A1')), /功能码/)
})

test('decodes all alarm states, all units and precisions, preserves unknown raw readings and control bits', async () => {
	const status = [0, 0x1101, 0x2202, 0x3303, 0x0004, 0x0005, 0x0006, 0xf408]
	const warnings = []
	const result = await collectSnapshot(normalizeConfig({ pointNames: { '1:3': '泵区' } }), async address => {
		if (!address) return [0x0181, 1, 2, 0x0102, 0x0203, 2, 258, 104, 1, status.length]
		return status.flatMap(word => [word, 1234])
	}, msg => warnings.push(msg))
	assert.deepEqual(result.system.outputs, [true, false, false, false, false, false, false, true])
	const { mode, reset, sound, alarm, fault, mainPower, backupPower, charging } = result.system
	assert.deepEqual([mode, reset, sound, alarm, fault, mainPower, backupPower, charging], [1, 1, 2, 1, 2, 2, 3, 2])
	assert.deepEqual(result.channels.map(c => c.status), ['探测器离线', '正常', '低报', '高报', '故障', '屏蔽', '禁用', '未知状态(8)'])
	assert.deepEqual(result.channels.slice(0, 4).map(c => [c.concentration, c.unit]), [[1234, '%LEL'], [123.4, 'PPM'], [12.34, '%VOL'], [1.234, '其他']])
	assert.deepEqual([result.channels[2].name, result.alarmCount, result.faultCount], ['泵区', 2, 1])
	assert.deepEqual([result.channels[7].concentration, result.channels[7].concReg, result.channels[7].statusReg], [null, 1234, 0xf408])
	assert.match(warnings.join(' '), /1:8.*精度异常/)
})

test('three loops use distinct count registers, stop at 30 probes per request and allow empty loops', async () => {
	const requests = []
	await collectSnapshot(normalizeConfig(), async (addr, count) => {
		requests.push([addr, count])
		if (!addr) return [0, 0, 0, 0, 0, 0, 0, 0, 3, 31]
		if (addr === 0x1fd) return [0]
		if (addr === 0x3f1) return [30]
		return Array(count).fill(0)
	}, assert.fail)
	assert.deepEqual(requests, [[0, 10], [10, 60], [70, 2], [0x1fd, 1], [0x3f1, 1], [0x3f2, 60]])
})

test('1200 baud fits a 500ms timeout and invalid topology cannot spill into another register block', async () => {
	const reads = []
	const raw = [0, 0, 0, 0, 0, 0, 0, 0, 1, 31]
	await collectSnapshot(normalizeConfig({ baudRate: 1200, timeoutMs: 500 }), async (addr, count) => {
		reads.push(count)
		return addr === 0 ? raw : Array(count).fill(0)
	}, assert.fail)
	assert.ok(reads.length > 3)
	assert.ok(reads.every(n => (13 + n * 2) * 10 / 1200 < 0.5))
	for (const [loops, count] of [[0, 0], [4, 1], [1, 250]]) {
		await assert.rejects(collectSnapshot(normalizeConfig(), async a => {
			assert.equal(a, 0)
			return [...raw.slice(0, 8), loops, count]
		}, assert.fail), /回路/)
	}
	for (const [addr, count] of [[0, 0], [0, 61], [65535, 2]]) assert.throws(() => readRequest(1, addr, count), /超界/)
})

test('legacy defaults, explicit boolean permission, station range and configurable serial timings', () => {
	const defaults = normalizeConfig()
	assert.deepEqual([defaults.enabled, defaults.enable_remote_control, defaults.station, defaults.baudRate, defaults.intervalMs, defaults.timeoutMs], [false, false, 1, 9600, 1500, 750])
	for (const v of [0, 1, 'true', 'false', null]) assert.equal(normalizeConfig({ enable_remote_control: v }).enable_remote_control, false)
	for (const baudRate of [1200, 2400, 4800, 9600]) assert.equal(normalizeConfig({ baudRate, station: 255 }).station, 255)
	for (const cfg of [{ enabled: true }, { station: 0 }, { station: 256 }, { baudRate: 19200 }, { timeoutMs: 499 }, { timeoutMs: 1001 }]) {
		assert.throws(() => normalizeConfig(cfg))
	}
})

test('all 255 stations expose only two fixed control PDUs and reject broadcast and narrowing', () => {
	for (let station = 1; station <= 255; station++) {
		const mute = muteRequest(station)
		const reset = resetRequest(station)
		assert.deepEqual([...mute.subarray(0, 6)], [station, 6, 0, 2, 0, 1])
		assert.deepEqual([...reset.subarray(0, 6)], [station, 6, 0, 1, 0, 1])
		assert.equal(decodeResponse(mute, mute), undefined)
		assert.equal(decodeResponse(reset, reset), undefined)
	}
	for (const value of [0, 256, -1, 1.5, undefined]) {
		assert.throws(() => muteRequest(value), /站号/)
		assert.throws(() => resetRequest(value), /站号/)
	}
})

test('final TX guard checks bytes against intent, including every possible register address without doing I/O', () => {
	const { assertAllowedRequest } = require('../apps/tank-gateway/bnZkProtocol.cjs')
	const crc16 = require('modbus-serial/utils/crc16')
	assert.doesNotThrow(() => assertAllowedRequest(systemTx, 1, null, false))
	for (const [action, fn] of [['消音', muteRequest], ['复位', resetRequest]]) {
		const expected = fn(1)
		for (const permission of [false, 1, 'true']) {
			assert.throws(() => assertAllowedRequest(expected, 1, action, permission), /远控已关闭/)
		}
		assert.throws(() => assertAllowedRequest(expected, 1, null, true), /白名单/)
		assert.throws(() => assertAllowedRequest(fn(2), 1, action, true), /白名单/)
		const check = Buffer.from(expected)
		for (let address = 0; address <= 65535; address++) {
			if (address === expected.readUInt16BE(2)) continue
			check.writeUInt16BE(address, 2)
			check.writeUInt16LE(crc16(check.subarray(0, 6)), 6)
			assert.throws(() => assertAllowedRequest(check, 1, action, true), /白名单/)
		}
		for (const field of [1, 5, 7]) {
			for (const value of [0, 5, 15, 16, 255]) {
				const altered = Buffer.from(expected)
				altered[field] = value
				assert.throws(() => assertAllowedRequest(altered, 1, action, true), /白名单/)
			}
		}
	}
})
