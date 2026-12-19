'use strict'

const fieldIds = [
	'gatewayUrl',
	'gatewayId',
	'host',
	'port',
	'rack',
	'slot',
	'levelAddress',
	'pressureAddress',
	'weightAddress',
	'levelReferenceKpa',
	'levelReferencePercent',
	'intervalMs',
	'timeoutMs',
	'tankId',
	'levelAlarmEnabled',
	'levelRangeUpperKpa',
	'levelRangeLowerKpa',
	'levelCorrectionKpa',
	'levelLowLowKpa',
	'levelLowKpa',
	'levelHighKpa',
	'levelHighHighKpa',
	'pressureAlarmEnabled',
	'pressureRangeUpperMpa',
	'pressureRangeLowerMpa',
	'pressureCorrectionMpa',
	'pressureLowLowMpa',
	'pressureLowMpa',
	'pressureHighMpa',
	'pressureHighHighMpa',
	'alarmDelayMs',
	'communicationAlarmEnabled'
]

const els = {
	form: document.getElementById('configForm'),
	statusText: document.getElementById('statusText'),
	probeBtn: document.getElementById('probeBtn'),
	openDisplayBtn: document.getElementById('openDisplayBtn'),
	testSoundBtn: document.getElementById('testSoundBtn'),
	startBtn: document.getElementById('startBtn'),
	stopBtn: document.getElementById('stopBtn'),
	loginBtn: document.getElementById('loginBtn'),
	clearPasswordBtn: document.getElementById('clearPasswordBtn'),
	password: document.getElementById('password'),
	savePassword: document.getElementById('savePassword'),
	credentialBackend: document.getElementById('credentialBackend'),
	passwordSaved: document.getElementById('passwordSaved'),
	levelKpa: document.getElementById('levelKpa'),
	pressureMpa: document.getElementById('pressureMpa'),
	weightT: document.getElementById('weightT'),
	rawLevelKpa: document.getElementById('rawLevelKpa'),
	rawWeightT: document.getElementById('rawWeightT'),
	levelPercent: document.getElementById('levelPercent'),
	levelAlarmCurrent: document.getElementById('levelAlarmCurrent'),
	pressureAlarmCurrent: document.getElementById('pressureAlarmCurrent'),
	tankFill: document.getElementById('tankFill'),
	sampledAt: document.getElementById('sampledAt'),
	logList: document.getElementById('logList')
}

const fields = Object.fromEntries(fieldIds.map((id) => [id, document.getElementById(id)]))
const bnFields = Object.fromEntries(Object.entries({
	enabled: 'bnEnabled', port: 'bnPort', station: 'bnStation', baudRate: 'bnBaud', intervalMs: 'bnInterval',
	timeoutMs: 'bnTimeout', enable_remote_control: 'bnRemote', debug: 'bnDebug'
}).map(([key, id]) => [key, document.getElementById(id)]))
const layoutSelect = document.getElementById('displayLayout')
const muteButton = document.getElementById('bnMute')
const resetButton = document.getElementById('bnReset')
const pointNameGrid = document.getElementById('bnPointNames')
const defaultPointKeys = Array.from({ length: 9 }, (_, i) => '1:' + (i + 1))
let pointKeys = defaultPointKeys
const pointInputs = new Map()
const pointEdits = new Map()
let controlBusy = false
const logs = []
let latestState = {}
let latestConfig = {}

function nowText() {
	return new Date().toLocaleString('zh-CN', { hour12: false })
}

function appendLog(message) {
	logs.unshift(`[${nowText()}] ${message}`)
	if (logs.length > 120) logs.pop()
	els.logList.textContent = logs.join('\n')
}

function setBusy(isBusy) {
	if (isBusy) {
		els.probeBtn.disabled = true
		els.startBtn.disabled = true
		els.loginBtn.disabled = true
		return
	}
	renderState(latestState)
}

function renderPointInputs(device = {}) {
	const channels = device.snapshot?.channels
	// Keep the last known channel list during a transient communication error.
	if (channels) pointKeys = channels.map(ch => ch.loop + ':' + ch.channel)
	else if (!['error', 'connecting'].includes(device.status)) pointKeys = defaultPointKeys
	if (pointKeys.length === pointInputs.size && pointKeys.every(key => pointInputs.has(key))) return
	pointInputs.clear()
	const labels = pointKeys.map(key => {
		const [loop, channel] = key.split(':')
		const label = document.createElement('label')
		label.className = 'field'
		const caption = document.createElement('span')
		caption.textContent = '回路 ' + loop + ' · CH' + channel.padStart(2, '0')
		const input = document.createElement('input')
		input.type = 'text'
		input.dataset.pointKey = key
		input.value = pointEdits.get(key) ?? latestConfig.bnZk?.pointNames?.[key] ?? ''
		input.addEventListener('input', () => pointEdits.set(key, input.value))
		pointInputs.set(key, input)
		label.append(caption, input)
		return label
	})
	pointNameGrid.replaceChildren(...labels)
}

function readConfigForm() {
	return {
		bnZk: {
			...latestConfig.bnZk,
			...Object.fromEntries(Object.entries(bnFields).map(([key, el]) => [key, el.type === 'checkbox' ? el.checked : el.value]))
		},
		gatewayUrl: fields.gatewayUrl.value,
		gatewayId: fields.gatewayId.value,
		host: fields.host.value,
		port: Number(fields.port.value),
		rack: Number(fields.rack.value),
		slot: Number(fields.slot.value),
		levelAddress: fields.levelAddress.value,
		pressureAddress: fields.pressureAddress.value,
		weightAddress: fields.weightAddress.value,
		levelReferenceKpa: Number(fields.levelReferenceKpa.value),
		levelReferencePercent: Number(fields.levelReferencePercent.value),
		intervalMs: Number(fields.intervalMs.value),
		timeoutMs: Number(fields.timeoutMs.value),
		tankId: fields.tankId.value,
		levelAlarmEnabled: fields.levelAlarmEnabled.checked,
		levelRangeUpperKpa: fields.levelRangeUpperKpa.value,
		levelRangeLowerKpa: fields.levelRangeLowerKpa.value,
		levelCorrectionKpa: fields.levelCorrectionKpa.value,
		communicationAlarmEnabled: fields.communicationAlarmEnabled.checked,
		levelHighKpa: fields.levelHighKpa.value,
		levelHighHighKpa: fields.levelHighHighKpa.value,
		levelLowKpa: fields.levelLowKpa.value,
		levelLowLowKpa: fields.levelLowLowKpa.value,
		pressureAlarmEnabled: fields.pressureAlarmEnabled.checked,
		pressureRangeUpperMpa: fields.pressureRangeUpperMpa.value,
		pressureRangeLowerMpa: fields.pressureRangeLowerMpa.value,
		pressureCorrectionMpa: fields.pressureCorrectionMpa.value,
		pressureHighHighMpa: fields.pressureHighHighMpa.value,
		pressureHighMpa: fields.pressureHighMpa.value,
		pressureLowMpa: fields.pressureLowMpa.value,
		pressureLowLowMpa: fields.pressureLowLowMpa.value,
		alarmDelayMs: Number(fields.alarmDelayMs.value)
	}
}

function fillConfigForm(config = {}) {
	for (const [key, input] of pointInputs) {
		input.value = pointEdits.get(key) ?? config.bnZk?.pointNames?.[key] ?? ''
	}
	for (const [key, el] of Object.entries(bnFields)) {
		const value = config.bnZk?.[key]
		if (el.type === 'checkbox') el.checked = value === true
		else el.value = value ?? ''
	}
	fieldIds.forEach((id) => {
		if (!fields[id]) return
		if (fields[id].type === 'checkbox') {
			fields[id].checked = Boolean(config[id])
			return
		}
		fields[id].value = config[id] == null ? '' : String(config[id])
	})
}

function formatNumber(value, digits = 2) {
	if (value == null || value === '') return '--'
	const num = Number(value)
	return Number.isFinite(num) ? num.toFixed(digits) : '--'
}

function formatTime(value) {
	const num = Number(value)
	if (!Number.isFinite(num) || num <= 0) return '--'
	return new Date(num).toLocaleString('zh-CN', { hour12: false })
}

function renderTelemetry(telemetry) {
	if (!telemetry) {
		els.levelAlarmCurrent.textContent = '-- kPa'
		els.pressureAlarmCurrent.textContent = '-- MPa'
		els.levelKpa.textContent = '-- kPa'
		els.pressureMpa.textContent = '-- MPa'
		els.weightT.textContent = '-- t'
		els.rawLevelKpa.textContent = 'PLC原液位 -- kPa'
		els.rawWeightT.textContent = 'PLC原重量 -- t'
		els.levelPercent.textContent = '--%'
		els.tankFill.style.height = '0%'
		els.sampledAt.textContent = '--'
		return
	}
	const rawPercent = telemetry.level_percent == null || telemetry.level_percent === '' ? NaN : Number(telemetry.level_percent)
	const percent = Number.isFinite(rawPercent) ? Math.min(Math.max(rawPercent, 0), 100) : null
	const levelCorrection = Number(latestConfig.levelCorrectionKpa || 0)
	const pressureCorrection = Number(latestConfig.pressureCorrectionMpa || 0)
	const currentLevelKpa = formatNumber(telemetry.level_kpa) === '--' ? null : Number(telemetry.level_kpa) + (Number.isFinite(levelCorrection) ? levelCorrection : 0)
	const currentPressureMpa = formatNumber(telemetry.pressure_mpa) === '--' ? null : Number(telemetry.pressure_mpa) + (Number.isFinite(pressureCorrection) ? pressureCorrection : 0)
	els.levelAlarmCurrent.textContent = `${formatNumber(currentLevelKpa)} kPa`
	els.pressureAlarmCurrent.textContent = `${formatNumber(currentPressureMpa)} MPa`
	const estimateAvailable = telemetry.display_filter_status !== 'invalid'
	els.levelKpa.textContent = `${formatNumber(estimateAvailable ? telemetry.corrected_level_kpa : null)} kPa`
	els.pressureMpa.textContent = `${formatNumber(telemetry.pressure_mpa)} MPa`
	els.weightT.textContent = `${formatNumber(estimateAvailable ? telemetry.estimated_weight_t : null, 3)} t`
	els.rawLevelKpa.textContent = `PLC原液位 ${formatNumber(telemetry.level_kpa)} kPa`
	els.rawWeightT.textContent = `PLC原重量 ${formatNumber(telemetry.lng_weight_t)} t`
	els.levelPercent.textContent = `${formatNumber(percent)}%`
	els.tankFill.style.height = `${percent == null ? 0 : percent}%`
	els.sampledAt.textContent = formatTime(telemetry.display_sampled_at)
}

function renderState(state = {}) {
	latestState = state || {}
	layoutSelect.value = state.displayLayout || 'split'
	muteButton.disabled = resetButton.disabled = controlBusy || !state.bnZk?.canControl
	renderBnZk(state.bnZk)
	renderPointInputs(state.bnZk)
	const statusMap = {
		idle: '未启动',
		ready: '已登录',
		probing: '正在探测',
		starting: '正在启动',
		online: '运行中',
		error: '异常',
		stopped: '已停止'
	}
	const label = statusMap[state.status] || state.status || '未启动'
	els.statusText.textContent = state.message ? `${label}：${state.message}` : label
	if (state.alarms && state.alarms.length) {
		els.statusText.textContent += `｜报警：${state.alarms.map((item) => item.label).join('、')}`
	}
	els.startBtn.disabled = Boolean(state.running)
	els.stopBtn.disabled = !state.running
	els.credentialBackend.textContent = state.credentialBackend || '-'
	els.passwordSaved.textContent = state.passwordSaved ? '已保存' : '未保存'
	renderTelemetry(state.lastTelemetry)
	refreshFreshness()
}

function refreshFreshness() {
	const telemetry = latestState.lastTelemetry
	if (!telemetry) return
	const sampledAt = Number(telemetry.display_sampled_at)
	if (latestState.status === 'online' || latestState.status === 'ready') {
		if (!Number.isFinite(sampledAt) || sampledAt <= 0) els.statusText.textContent = '液位数据不可用'
		else if (Date.now() - sampledAt > 60000) els.statusText.textContent = '数据延迟'
		else if (telemetry.display_filter_status === 'pending' && !els.statusText.textContent.includes('确认中')) els.statusText.textContent += '｜液位变化确认中'
	}
}

async function runAction(label, fn) {
	setBusy(true)
	try {
		const result = await fn()
		appendLog(`${label}成功`)
		return result
	} catch (err) {
		appendLog(`${label}失败：${err && err.message ? err.message : String(err)}`)
		throw err
	} finally {
		setBusy(false)
	}
}

setInterval(refreshFreshness, 1000)

els.form.addEventListener('submit', async (event) => {
	event.preventDefault()
	await runAction('保存设置', async () => {
		const form = readConfigForm()
		const edits = new Map(pointEdits)
		const names = { ...form.bnZk.pointNames }
		for (const [key, value] of edits) {
			if (value.trim()) names[key] = value.trim()
			else delete names[key]
		}
		form.bnZk.pointNames = names
		const config = await window.tankGateway.saveConfig(form)
		latestConfig = config
		for (const [key, value] of edits) {
			if (pointEdits.get(key) === value) pointEdits.delete(key)
		}
		fillConfigForm(config)
	})
})

els.loginBtn.addEventListener('click', async () => {
	const config = readConfigForm()
	latestConfig = config
	await runAction('登录', () =>
		window.tankGateway.login({
			config,
			password: els.password.value,
			savePassword: els.savePassword.checked
		})
	)
	els.password.value = ''
})

els.clearPasswordBtn.addEventListener('click', async () => {
	await runAction('清除凭据', () => window.tankGateway.clearCredential())
})

els.openDisplayBtn.addEventListener('click', async () => {
		await runAction('打开监控屏', async () => {
			const result = await window.tankGateway.openDisplay()
			appendLog(result.external ? '已打开外接屏全屏监控' : '未检测到第二屏，已打开监控预览')
			return result
		})
})

els.testSoundBtn.addEventListener('click', () => {
	window.tankGateway.playTestSound()
	appendLog('已请求播放测试声音')
})

els.probeBtn.addEventListener('click', async () => {
	const config = readConfigForm()
	latestConfig = config
	const telemetry = await runAction('单次探测', () => window.tankGateway.probe(config))
	renderTelemetry(telemetry)
	appendLog(
		`地址核对：液位 ${config.levelAddress}；压力 ${config.pressureAddress}；重量 ${config.weightAddress}`
	)
	appendLog(
		`读数核对：液位 ${formatNumber(telemetry.level_kpa)} kPa；压力 ${formatNumber(telemetry.pressure_mpa)} MPa；重量 ${formatNumber(telemetry.lng_weight_t)} t`
	)
})

els.startBtn.addEventListener('click', async () => {
	const config = readConfigForm()
	latestConfig = config
	await runAction('启动', () => window.tankGateway.start(config))
})

els.stopBtn.addEventListener('click', async () => {
	await runAction('停止', () => window.tankGateway.stop())
})

layoutSelect.addEventListener('change', async () => {
	try { await window.tankGateway.setDisplayLayout(layoutSelect.value) }
	catch (err) { layoutSelect.value = latestState.displayLayout; appendLog(err.message) }
})
async function deviceControl(command) {
	if (controlBusy) return
	controlBusy = true
	muteButton.disabled = resetButton.disabled = true
	try { await command() } catch (err) { appendLog(err.message) }
	finally { controlBusy = false; renderState(latestState) }
}
muteButton.addEventListener('click', () => deviceControl(window.tankGateway.muteController))
resetButton.addEventListener('click', () => deviceControl(window.tankGateway.resetController))
window.tankGateway.onBnLog(line => {
	logs.unshift(line)
	if (logs.length > 120) logs.pop()
	els.logList.textContent = logs.join('\n')
})
window.tankGateway.onState((state) => {
	const previous = latestState
	renderState(state)
	if (state.message && (previous.message !== state.message || previous.lastUploadAt !== state.lastUploadAt || previous.lastErrorAt !== state.lastErrorAt)) appendLog(state.message)
})

window.tankGateway.getInitialState().then(({ config, state }) => {
	latestConfig = config || {}
	fillConfigForm(config)
	renderState(state)
	appendLog('界面已就绪')
})
