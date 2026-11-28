import { getToken } from '@/services/auth'
import { parseFillingLabel } from './fillingLabel'
import { getBottleV1, resolveBottleNoV1, resolveBottlePdaQrCodeV1, searchBottlesV1 } from '@/services/bottle'
import { normalizeBottleNo, normalizeQrCode, normalizeText } from './shared'

const BOTTLE_CACHE_TTL_MS = 30 * 1000
const bottleQrCache = new Map()
const bottleNoCache = new Map()

function readCache(cache, key) {
	if (!key || !cache.has(key)) return null
	const cached = cache.get(key)
	if (!cached || Number(cached.expireAt || 0) <= Date.now()) {
		cache.delete(key)
		return null
	}
	return cached.data || null
}

function writeCache(cache, key, data, ttlMs) {
	if (!key || !data) return data
	for (const [savedKey, item] of cache) if (item.expireAt <= Date.now()) cache.delete(savedKey)
	cache.delete(key)
	cache.set(key, {
		data,
		expireAt: Date.now() + Math.max(Number(ttlMs) || 0, 1000)
	})
	if (cache.size > 100) cache.delete(cache.keys().next().value)
	return data
}

function buildPaging(res, page, pageSize) {
	return res?.paging || {
		page,
		pageSize,
		total: Array.isArray(res?.data) ? res.data.length : 0,
		hasMore: false
	}
}

function normalizePdaBottleSummary(bottle = null) {
	if (!bottle || typeof bottle !== 'object') return null
	const suggestedFillWeightKg = Number(bottle.suggested_fill_weight_kg ?? bottle.suggestedFillWeightKg)
	return {
		_id: normalizeText(bottle._id || bottle.bottle_id),
		bottle_no: normalizeBottleNo(bottle.bottle_no || bottle.bottleNo),
		tare_weight: bottle.tare_weight == null ? null : Number(bottle.tare_weight),
		suggested_fill_weight_kg: Number.isFinite(suggestedFillWeightKg) ? suggestedFillWeightKg : null,
		status: normalizeText(bottle.status),
		current_customer_id: normalizeText(bottle.current_customer_id),
		current_customer_name: normalizeText(bottle.current_customer_name),
		is_active: bottle.is_active !== false
	}
}

// 完整瓶号优先；扫码使用已解析的档案 ID，避免再进入模糊候选。
export async function queryPdaBottleArchive(params = {}) {
	const keyword = normalizeBottleNo(params.keyword)
	let id = normalizeText(params.id)
	if (!id && keyword && Number(params.page || 1) === 1) {
		const exact = await resolveBottleNoV1({ bottle_no: keyword })
		if (exact?.code === 0) id = exact.data?.bottle?._id || ''
		else if (exact?.code !== 404) return exact
	}
	if (id) {
		const result = await getBottleV1({ id })
		if (result?.code !== 0) return result
		const bottle = result.data
		const data = bottle && (!params.status || bottle.status === params.status) ? [bottle] : []
		return { code: 0, data, paging: { page: 1, pageSize: 20, total: data.length, hasMore: false } }
	}
	return listPdaBottles(params)
}

export async function listPdaBottles(params = {}) {
	const page = Number(params.page || 1)
	const pageSize = Number(params.pageSize || 20)
	const res = await searchBottlesV1({
		keyword: normalizeText(params.keyword),
		status: normalizeText(params.status),
		page,
		pageSize
	})
	return {
		code: res?.code ?? -1,
		msg: res?.msg || '',
		data: Array.isArray(res?.data) ? res.data : [],
		paging: buildPaging(res, page, pageSize)
	}
}

export async function getPdaBottleById(id) {
	const res = await getBottleV1({ id })
	return {
		code: res?.code ?? -1,
		msg: res?.msg || '',
		data: res?.data || null
	}
}

export async function findPdaBottleByNo(bottleNo, options = {}) {
	const normalized = normalizeBottleNo(bottleNo)
	if (!normalized) return { code: 400, msg: '瓶号必填', data: null }
	const token = getToken()
	const cacheKey = JSON.stringify([token, normalized])
	const cached = options.fresh ? null : readCache(bottleNoCache, cacheKey)
	if (cached) return { code: 0, msg: '', data: cached }
	const res = await resolveBottleNoV1({ bottle_no: normalized })
	if (token !== getToken()) return { code: 499, msg: '登录账号已变化，请重新查询', data: null }
	if (res?.code !== 0) return { code: res?.code ?? -1, msg: res?.msg || '钢瓶查询失败', data: null }
	const summary = normalizePdaBottleSummary(res?.data?.bottle || null)
	if (summary?.bottle_no) writeCache(bottleNoCache, JSON.stringify([token, summary.bottle_no]), summary, BOTTLE_CACHE_TTL_MS)
	return { code: 0, msg: '', data: summary }
}

export async function resolvePdaBottleByQrCode(qrCode, options = {}) {
 const label = parseFillingLabel(qrCode)
 if (label) return findPdaBottleByNo(label.bottle_no, { fresh: true })
	const normalized = normalizeQrCode(qrCode)
	if (!normalized) return { code: 400, msg: '钢瓶PDA二维码必填', data: null }
	const token = getToken()
	const cacheKey = JSON.stringify([token, normalized])
	const cached = options.fresh ? null : readCache(bottleQrCache, cacheKey)
	if (cached) return { code: 0, msg: '', data: cached }
	const res = await resolveBottlePdaQrCodeV1({ pda_qr_code: normalized })
	if (token !== getToken()) return { code: 499, msg: '登录账号已变化，请重新查询', data: null }
	if (res?.code !== 0) return { code: res?.code ?? -1, msg: res?.msg || '钢瓶PDA扫码失败', data: null }
	const summary = normalizePdaBottleSummary(res?.data?.bottle || null)
	if (summary?.bottle_no) writeCache(bottleNoCache, JSON.stringify([token, summary.bottle_no]), summary, BOTTLE_CACHE_TTL_MS)
	return {
		code: 0,
		msg: '',
		data: writeCache(bottleQrCache, cacheKey, summary, BOTTLE_CACHE_TTL_MS)
	}
}

export function buildPdaMovementQueryUrl(bottleNo = '') {
	const normalized = normalizeBottleNo(bottleNo)
	return normalized ? `/pages/pda/movement-query?bottle_no=${encodeURIComponent(normalized)}` : '/pages/pda/movement-query'
}
