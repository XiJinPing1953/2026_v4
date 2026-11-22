// 将底层网络、超时及序列化技术报错转为操作员可理解的中文提示，保留已有明确业务说明。
export function friendlyDashboardError(input, fallback = '数据读取失败，请点击重试') {
	const raw = typeof input === 'string' ? input : input?.message || input?.msg || ''
	const text = String(raw || '').trim()
	if (!text) return fallback
	const lower = text.toLowerCase()
	if (lower.includes('timeout') || lower.includes('timed out') || text.includes('超时')) {
		return '请求超时，请检查网络后点击重试'
	}
	if (
		lower.includes('request:fail') ||
		lower.includes('network') ||
		lower.includes('failed to fetch') ||
		lower.includes('econn') ||
		lower.includes('enotfound') ||
		lower.includes('eai_again') ||
		lower.includes('socket') ||
		lower.includes('offline')
	) {
		return '网络连接异常，请检查网络后点击重试'
	}
	if (/\b50[0234]\b/.test(text) || lower.includes('service unavailable') || lower.includes('internal server error')) {
		return '服务暂时繁忙，请稍后重试'
	}
	if (lower.includes('unexpected token') || lower.includes('json') || lower.includes('syntaxerror')) {
		return '服务响应格式异常，请稍后重试'
	}
	if (text === '查询已取消') return '页面已切换，请重新刷新'
	if (/^[\x20-\x7e]+$/.test(text)) return fallback
	return text
}
