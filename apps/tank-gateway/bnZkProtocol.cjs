'use strict'

const crc16 = require('modbus-serial/utils/crc16')

const LOOP_BASES = [0x000a, 0x01fe, 0x03f2]
const UNITS = ['%LEL', 'PPM', '%VOL', '其他']
const STATUS = ['探测器离线', '正常', '低报', '高报', '故障', '屏蔽', '禁用']

function integer(value, fallback, min, max, label) {
	const n = value == null ? fallback : Number(value)
	if (!Number.isInteger(n) || n < min || n > max) throw new Error('BN-ZK ' + label + '超出范围')
	return n
}

function normalizeConfig(input = {}) {
	const enabled = input.enabled === true
	const port = String(input.port ?? '').trim()
	if (enabled && !port) throw new Error('请填写 BN-ZK 串口')
	const baudRate = integer(input.baudRate, 9600, 1200, 9600, '波特率')
	if (![1200, 2400, 4800, 9600].includes(baudRate)) throw new Error('BN-ZK 不支持此波特率')
	const pointNames = Object.fromEntries(Object.entries(input.pointNames || {}).filter(([key, name]) =>
		/^[1-3]:[1-9]\d*$/.test(key) && typeof name === 'string' && name.trim()))
	return {
		enabled, port, baudRate, station: integer(input.station, 1, 1, 255, '站号'),
		intervalMs: integer(input.intervalMs, 1500, 250, 86400000, '采集周期'),
		timeoutMs: integer(input.timeoutMs, 750, 500, 1000, '事务超时'),
		enable_remote_control: input.enable_remote_control === true, debug: input.debug === true, pointNames
	}
}

function stationByte(station) {
	if (!Number.isInteger(station) || station < 1 || station > 255) throw new Error('BN-ZK 站号超出范围')
	return station
}

function seal(body) {
	const frame = Buffer.alloc(body.length + 2)
	body.copy(frame)
	frame.writeUInt16LE(crc16(body), body.length)
	return frame
}

function readRequest(station, address, count) {
	if (!Number.isInteger(address) || address < 0 || !Number.isInteger(count) || count < 1 || count > 60 || address + count > 0x10000) {
		throw new Error('BN-ZK 读取地址或数量超界')
	}
	const body = Buffer.from([stationByte(station), 0x03, 0, 0, 0, 0])
	body.writeUInt16BE(address, 2)
	body.writeUInt16BE(count, 4)
	return seal(body)
}

// The two write PDUs are literals. No caller supplies an address, value or function.
function muteRequest(station) { return seal(Buffer.from([stationByte(station), 0x06, 0, 2, 0, 1])) }
function resetRequest(station) { return seal(Buffer.from([stationByte(station), 0x06, 0, 1, 0, 1])) }

// Last gate before native I/O. Pair the intent with the actual bytes on the wire.
function assertAllowedRequest(frame, station, action, remoteEnabled) {
	if (!action && frame[1] === 0x03 && frame[0] === station && frame.length === 8) return
	if (remoteEnabled !== true) throw new Error('BN-ZK 远控已关闭')
	if (action === '消音' && frame.equals(muteRequest(station))) return
	if (action === '复位' && frame.equals(resetRequest(station))) return
	throw new Error('BN-ZK 报文不在设备操作白名单')
}

function responseLength(request, response) {
	if (response.length >= 2 && response[1] === (request[1] | 0x80)) return 5
	return request[1] === 0x03 ? 5 + 2 * request.readUInt16BE(4) : 8
}

function decodeResponse(request, frame) {
	if (frame.length < 5) throw new Error('BN-ZK 响应长度不足')
	if (frame.readUInt16LE(frame.length - 2) !== crc16(frame.subarray(0, -2))) throw new Error('BN-ZK CRC 错误')
	if (frame[0] !== request[0]) throw new Error('BN-ZK 从站地址不符')
	if (frame[1] === (request[1] | 0x80)) {
		if (frame.length !== 5) throw new Error('BN-ZK 异常帧长度错误')
		const code = frame[2]
		const reason = { 1: '功能码错误', 2: '寄存器地址错误' }[code] || '设备异常'
		throw new Error('BN-ZK 0x' + frame[1].toString(16) + ' / 0x' + code.toString(16).padStart(2, '0') + ' ' + reason)
	}
	if (frame[1] !== request[1]) throw new Error('BN-ZK 响应功能码不符')
	if (frame.length !== responseLength(request, frame)) throw new Error('BN-ZK 响应长度不符')
	if (request[1] === 0x06) {
		if (!frame.equals(request)) throw new Error('BN-ZK 写回显不一致')
		return
	}
	if (request[1] !== 0x03 || frame[2] !== frame.length - 5) throw new Error('BN-ZK 数据字节数不符')
	return Array.from({ length: frame[2] / 2 }, (_, i) => frame.readUInt16BE(3 + 2 * i))
}

function decodeSystem(raw) {
	const [output, reset, sound, summary, power, charging, main, backup, loops, firstCount] = raw
	if (loops < 1 || loops > LOOP_BASES.length) throw new Error('BN-ZK 回路数量异常 ' + loops)
	return {
		raw, mode: output >>> 8, outputs: Array.from({ length: 8 }, (_, i) => Boolean(output & (1 << i))),
		reset, sound, alarm: summary >>> 8, fault: summary & 255, mainPower: power >>> 8,
		backupPower: power & 255, charging, mainVoltage: main / 10, backupVoltage: backup / 10, loops, firstCount
	}
}

function decodeChannel(loop, channel, statusReg, concReg, pointNames, warn) {
	const unitCode = statusReg >>> 12
	const precision = (statusReg >>> 8) & 15
	const alarmCode = statusReg & 255
	const key = loop + ':' + channel
	if (precision > 3) warn('BN-ZK 点位 ' + key + ' 精度异常 ' + precision)
	return {
		loop, channel, name: pointNames[key] || '', statusReg, concReg, unitCode, precision, alarmCode,
		unit: UNITS[unitCode] ?? ('未知单位(' + unitCode + ')'), status: STATUS[alarmCode] ?? ('未知状态(' + alarmCode + ')'),
		concentration: precision <= 3 ? concReg / (10 ** precision) : null
	}
}

async function collectSnapshot(config, read, warn) {
	const system = decodeSystem(await read(0, 10))
	const channels = []
	// 8N1: ten bits per byte. Reserve turnaround and scheduling time at slow baud rates.
	const byteBudget = (config.timeoutMs - 100) * config.baudRate / 10000
	const perPacket = Math.max(1, Math.min(30, Math.floor((byteBudget - 13) / 4)))
	for (let i = 0; i < system.loops; i++) {
		const base = LOOP_BASES[i]
		const count = i === 0 ? system.firstCount : (await read(base - 1, 1))[0]
		// The next loop's count word is reserved. The last documented loop ends
		// at the RTU address limit; the manual gives no further loop boundary.
		const endExclusive = i + 1 < LOOP_BASES.length ? LOOP_BASES[i + 1] - 1 : 0x10000
		if (base + count * 2 > endExclusive) throw new Error('BN-ZK 回路 ' + (i + 1) + ' 探头数越界 ' + count)
		for (let offset = 0; offset < count; offset += perPacket) {
			const size = Math.min(count - offset, perPacket)
			const raw = await read(base + offset * 2, size * 2)
			for (let k = 0; k < size; k++) {
				channels.push(decodeChannel(i + 1, offset + k + 1, raw[k * 2], raw[k * 2 + 1], config.pointNames, warn))
			}
		}
	}
	return { system, channels, alarmCount: channels.filter(p => [2, 3].includes(p.alarmCode)).length,
		faultCount: channels.filter(p => p.alarmCode === 4).length }
}

module.exports = { normalizeConfig, readRequest, muteRequest, resetRequest, assertAllowedRequest, responseLength, decodeResponse, collectSnapshot }
