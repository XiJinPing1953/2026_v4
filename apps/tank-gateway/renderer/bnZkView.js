'use strict'

// Both windows receive the same complete snapshot. Render field text as text nodes.
function renderBnZk(device = {}) {
	const get = id => document.getElementById(id)
	const snap = device.status === 'online' ? device.snapshot : null
	const sys = snap?.system
	const labels = { online: '在线', connecting: '连接中', error: '通信异常', stopped: '已停止', disabled: '未启用' }
	const controller = sys && [sys.alarm && ('控制器报警 ' + sys.alarm), sys.fault && ('控制器故障 ' + sys.fault)].filter(Boolean)
	const summary = get('bnSummary')
	summary.textContent = [labels[device.status] || '等待采集', '探头报警 ' + (snap?.alarmCount ?? '—'),
		'探头故障 ' + (snap?.faultCount ?? '—'), ...(controller || [])].join(' · ')
	summary.dataset.alert = String(Boolean(controller?.length || snap?.alarmCount || snap?.faultCount || device.status === 'error'))
	get('bnTime').textContent = device.sampledAt ? new Date(device.sampledAt).toLocaleString('zh-CN', { hour12: false }) : '—'
	get('bnError').textContent = device.message || ''
	const facts = get('bnFacts')
	const controls = get('bnControls')
	const probes = get('bnProbes')
	if (!sys) {
		facts.replaceChildren()
		controls.replaceChildren()
		probes.replaceChildren()
		return
	}
	const describe = (labels, n) => labels[n] ?? ('未知(' + n + ')')
	const power = ['正常', '故障', '欠压', '未启用']
	const rows = [
		['声音', describe(['无声音', '消音中', '发声中'], sys.sound)],
		['复位', describe(['正常', '复位中'], sys.reset)],
		['总报警 / 总故障状态', sys.alarm + ' / ' + sys.fault],
		['主电', describe(power.slice(0, 3), sys.mainPower) + ' ' + sys.mainVoltage.toFixed(1) + ' V'],
		['备电', describe(power, sys.backupPower) + ' ' + sys.backupVoltage.toFixed(1) + ' V'],
		['充电', describe(['未充电', '充电故障', '充电中'], sys.charging)]
	]
	const item = (tag, text) => {
		const el = document.createElement(tag)
		el.textContent = text
		return el
	}
	const fact = (label, value) => {
		const el = document.createElement('div')
		el.append(item('dt', label), item('dd', value))
		return el
	}
	const linkage = document.createElement('div')
	linkage.className = 'bn-outputs'
	const outputs = document.createElement('dd')
	for (const [i, active] of sys.outputs.entries()) {
		const value = (i + 1) + (active ? ' 有' : ' 无')
		const indicator = item('span', value)
		indicator.dataset.active = String(active)
		outputs.append(indicator)
	}
	linkage.append(item('dt', '联动输出'), outputs)
	facts.replaceChildren(...rows.map(([label, value]) => fact(label, value)))
	controls.replaceChildren(fact('控制模式', describe(['本地自动', '远程控制'], sys.mode)), linkage)
	probes.replaceChildren(...snap.channels.map(ch => {
		const el = document.createElement('article')
		el.className = 'bn-probe'
		el.dataset.code = ch.alarmCode
		const id = 'CH' + String(ch.channel).padStart(2, '0')
		const title = (sys.loops > 1 ? 'L' + ch.loop + ' · ' : '') + id
		const heading = item('div', title + (ch.name ? ' ' + ch.name : ''))
		heading.title = heading.textContent
		const reading = ch.concentration == null ? '不可用' : ch.concentration.toFixed(ch.precision) + ' ' + ch.unit
		el.append(heading, item('strong', reading), item('span', ch.status))
		return el
	}))
}
