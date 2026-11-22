// 本地开发预览专用锅炉服务适配器：直接驱动真实 boilerService.js 与 fakeCloudDb.cjs，零浏览器重复实现。
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createFakeDb } = require('../../scripts/fakeCloudDb.cjs')
const { service } = require('../../uniCloud-alipay/cloudfunctions/crm-gas-in/boilerService.js')

export const PREVIEW_BOILER_TODAY = '2026-11-23' // 固定周一；周六 2026-11-21、周日 2026-11-22
const PREVIEW_BOILER_NOW = Date.parse('2026-11-23T09:15:00+08:00')
const SUPPORTED_ACTIONS = new Set([
	'boilerSummary',
	'boilerMonth',
	'boilerPreview',
	'boilerCreate',
	'boilerCorrect',
	'boilerExchange',
	'boilerReceipt'
])

const SCENARIO_KEYS = [
	'weekend-diff',
	'weekend-same',
	'adjacent',
	'first-reading',
	'monday-missing',
	'large-meter',
	'exchange-pending'
]

export function normalizeBoilerScenario(raw) {
	const value = String(raw || '').trim()
	return SCENARIO_KEYS.includes(value) ? value : 'weekend-diff'
}

export function createBoilerPreviewSession(scenarioInput = 'weekend-diff') {
	const scenario = normalizeBoilerScenario(scenarioInput)
	const fake = createFakeDb()
	const execute = service(fake.db, () => PREVIEW_BOILER_NOW)
	const clerk = { _id: 'preview-clerk', username: 'preview-clerk' }

	let opIndex = 0
	const nextOp = () => `preview_seed_${scenario}_${++opIndex}`
	const seedReading = (day, value) => execute('boilerCreate', { day, value, operationId: nextOp() }, clerk)
	const seedExchange = (day, time, side, value, closing, reason) =>
		execute('boilerExchange', { day, time, side, value, closing, reason, operationId: nextOp() }, clerk)

	const readyPromise = (async () => {
		if (scenario === 'weekend-diff') {
			await seedReading('2026-11-21', '1250.4')
			await seedReading('2026-11-23', '1286.9')
		} else if (scenario === 'weekend-same') {
			await seedReading('2026-11-21', '1250.4')
			await seedReading('2026-11-23', '1250.4')
		} else if (scenario === 'adjacent') {
			await seedReading('2026-11-22', '1262.1')
			await seedReading('2026-11-23', '1286.9')
		} else if (scenario === 'first-reading') {
			await seedReading('2026-11-23', '1250.4')
		} else if (scenario === 'monday-missing') {
			await seedReading('2026-11-21', '1250.4')
		} else if (scenario === 'large-meter') {
			await seedReading('2026-11-21', '346103446.5')
		} else if (scenario === 'exchange-pending') {
			await seedReading('2026-11-22', '1250.6')
			await seedExchange('2026-11-22', '14:00', 'after', '0', '', '换新表（待补旧表止数）')
			await seedReading('2026-11-23', '11.5')
		}
	})()

	async function call(action, data = {}) {
		if (!SUPPORTED_ACTIONS.has(action)) {
			return { code: 501, msg: `本地锅炉预览不支持 ${action}` }
		}
		await readyPromise
		try {
			const payload = await execute(action, data, clerk)
			return { code: 0, msg: '本地锅炉模拟完成', data: JSON.parse(JSON.stringify(payload)) }
		} catch (err) {
			return { code: err?.boilerCode || 400, msg: err?.message || '本地锅炉模拟失败' }
		}
	}

	return { scenario, call, fake }
}

export function boilerPreviewMiddleware() {
	const sessions = new Map()
	return async function (req, res, next) {
		if (req.url?.split('?')[0] !== '/__mobile-preview/boiler') return next()
		res.setHeader('Cache-Control', 'no-store')
		res.setHeader('Content-Type', 'application/json; charset=utf-8')
		const respond = (statusCode, payload) => {
			res.statusCode = statusCode
			res.end(JSON.stringify(payload))
		}
		if (req.method !== 'POST') return respond(405, { code: 405, msg: '本地预览仅接受 POST' })
		const origin = String(req.headers.origin || '')
		if (origin && origin !== `http://${req.headers.host}`) {
			return respond(403, { code: 403, msg: '只接受当前本地预览页面' })
		}
		try {
			let body = ''
			for await (const chunk of req) {
				body += chunk
				if (body.length > 500_000) throw new Error('请求体过大')
			}
			const input = JSON.parse(body || '{}')
			const sessionId = String(input.session || '')
			if (!/^[a-zA-Z0-9_-]{8,100}$/.test(sessionId)) {
				return respond(400, { code: 400, msg: '缺少隔离预览会话标识' })
			}
			const scenario = normalizeBoilerScenario(input.scenario)
			const sessionKey = `${sessionId}:${scenario}`
			const now = Date.now()
			for (const [id, item] of sessions) {
				if (now - item.touched > 2 * 3600000) sessions.delete(id)
			}
			if (!sessions.has(sessionKey)) {
				if (sessions.size >= 60) return respond(429, { code: 429, msg: '本地示例会话过多，请重启预览' })
				sessions.set(sessionKey, { ...createBoilerPreviewSession(scenario), touched: now })
			}
			const session = sessions.get(sessionKey)
			session.touched = now
			const result = await session.call(input.action, input.data || {})
			respond(200, result)
		} catch (err) {
			respond(400, { code: 400, msg: err?.message || '本地预览请求解析失败' })
		}
	}
}
