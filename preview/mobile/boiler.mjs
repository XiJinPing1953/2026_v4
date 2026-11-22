// 浏览器本地预览薄客户端：全部锅炉计量、汇总与校验由 Vite 中间件直调真实 boilerService.js 执行。
const tabSessionId =
	typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
		? crypto.randomUUID()
		: `preview_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`

export function resolveBoilerScenario() {
	if (typeof window === 'undefined') return 'weekend-diff'
	return new URLSearchParams(window.location.search).get('boiler') || 'weekend-diff'
}

export async function handleBoilerCall(action, data = {}) {
	const scenario = resolveBoilerScenario()
	const response = await fetch('/__mobile-preview/boiler', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			session: tabSessionId,
			scenario,
			action,
			data
		})
	})
	return response.json()
}
