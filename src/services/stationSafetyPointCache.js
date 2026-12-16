import { resolveInspectionFileUrls } from '@/services/stationSafetyInspectionMedia'
import { isPdaAppMode } from '@/services/pda/entry'

const POINTS_CACHE_KEY = 'station-safety-points-cache-v1'
const TEMPLATE_CACHE_KEY = 'station-safety-template-cache-v1'
const GUIDE_FILE_MAP_KEY = 'station-safety-guide-local-files-v1'

function normalizeText(value) {
	return value == null ? '' : String(value).trim()
}

export function parsePointQrCode(rawText) {
	const text = normalizeText(rawText)
	if (!text) return null
	const direct = text.match(/XT-SAFE[:\-_](\d{1,3})[:\-_]([A-Z0-9]{4,16})/i)
	if (direct) {
		return { pointNo: Number(direct[1]), qrToken: direct[2].toUpperCase(), raw: text }
	}
	const urlMatch = text.match(/[?&](?:pt|point_token)=([A-Z0-9:%_-]+)/i)
	if (urlMatch) {
		const inner = decodeURIComponent(urlMatch[1])
		const innerDirect = inner.match(/^(\d{1,3})[:\-_]([A-Z0-9]{4,16})$/i)
		if (innerDirect) {
			return { pointNo: Number(innerDirect[1]), qrToken: innerDirect[2].toUpperCase(), raw: text }
		}
		return { pointNo: 0, qrToken: inner.toUpperCase(), raw: text }
	}
	return null
}

export function matchPointByQrText(points = [], rawText = '') {
	const parsed = parsePointQrCode(rawText)
	if (!parsed) return { ok: false, reason: 'invalid_format', msg: '未识别到有效的厂站巡检点位二维码' }
	const list = Array.isArray(points) ? points : []
	const tokenMatch = list.find((entry) => normalizeText(entry?.qr_token).toUpperCase() === parsed.qrToken)
	if (!tokenMatch) {
		return { ok: false, reason: 'token_mismatch', msg: '点位防伪码无效或已重置，请核对最新标牌' }
	}
	if (parsed.pointNo > 0 && Number(tokenMatch.point_no) !== parsed.pointNo) {
		return { ok: false, reason: 'point_no_mismatch', msg: '点位序号与防伪码不匹配，请核对最新标牌' }
	}
	return { ok: true, point: tokenMatch, parsed }
}

export function findNextPendingPoint(points = [], isItemDone = () => false) {
	const list = Array.isArray(points) ? points : []
	return list.find((point) => !isItemDone(point.item_code)) || null
}

export function readCachedTemplate() {
	try {
		const cached = uni.getStorageSync(TEMPLATE_CACHE_KEY)
		if (cached && cached.template_code && Array.isArray(cached.areas) && cached.areas.length) return cached
	} catch (_) {
		// Ignore unreadable storage
	}
	return null
}

export function writeCachedTemplate(templateData = null) {
	try {
		if (!templateData || !templateData.template_code || !Array.isArray(templateData.areas) || !templateData.areas.length) return
		uni.setStorageSync(TEMPLATE_CACHE_KEY, {
			...templateData,
			cached_at: Date.now()
		})
	} catch (_) {
		// Ignore quota errors
	}
}

export function readCachedPoints() {
	try {
		const cached = uni.getStorageSync(POINTS_CACHE_KEY)
		if (cached && Array.isArray(cached.points) && cached.points.length) return cached
	} catch (_) {
		// Ignore unreadable storage
	}
	return null
}

export function writeCachedPoints(payload = {}) {
	try {
		if (!Array.isArray(payload.points) || !payload.points.length) return
		uni.setStorageSync(POINTS_CACHE_KEY, {
			station: payload.station || {},
			template_code: payload.template_code || '',
			template_version: Number(payload.template_version || 0),
			config_version: Number(payload.config_version || 0),
			points: payload.points,
			cached_at: Date.now()
		})
	} catch (_) {
		// Ignore quota errors
	}
}

export function readGuideLocalFileMap() {
	try {
		const map = uni.getStorageSync(GUIDE_FILE_MAP_KEY)
		return map && typeof map === 'object' ? map : {}
	} catch (_) {
		return {}
	}
}

function writeGuideLocalFileMap(map) {
	try {
		uni.setStorageSync(GUIDE_FILE_MAP_KEY, map || {})
	} catch (_) {
		// Ignore quota errors
	}
}

function verifySavedFileExists(filePath) {
	const path = normalizeText(filePath)
	if (!path) return Promise.resolve(false)
	if (!isPdaAppMode() || typeof uni === 'undefined' || typeof uni.getSavedFileInfo !== 'function') {
		return Promise.resolve(true)
	}
	return new Promise((resolve) => {
		uni.getSavedFileInfo({
			filePath: path,
			success: (res) => resolve(Number(res?.size || 0) > 0),
			fail: () => resolve(false)
		})
	})
}

function removeSavedFileQuietly(filePath) {
	const path = normalizeText(filePath)
	if (!path || !isPdaAppMode() || typeof uni === 'undefined' || typeof uni.removeSavedFile !== 'function') {
		return Promise.resolve()
	}
	return new Promise((resolve) => {
		uni.removeSavedFile({ filePath: path, complete: () => resolve() })
	})
}

function downloadAndSaveLocal(url) {
	return new Promise((resolve) => {
		uni.downloadFile({
			url,
			success: (dl) => {
				if (dl?.statusCode !== 200 || !dl.tempFilePath) return resolve('')
				uni.saveFile({
					tempFilePath: dl.tempFilePath,
					success: (saved) => resolve(normalizeText(saved?.savedFilePath) || dl.tempFilePath),
					fail: () => resolve(dl.tempFilePath)
				})
			},
			fail: () => resolve('')
		})
	})
}

function toRenderableLocalPath(filePath) {
	const raw = normalizeText(filePath)
	if (!raw) return ''
	if (/^(https?:|file:|data:|blob:)/i.test(raw)) return raw
	if (typeof plus !== 'undefined' && plus.io && typeof plus.io.convertLocalFileSystemURL === 'function') {
		try {
			const nativePath = normalizeText(plus.io.convertLocalFileSystemURL(raw))
			if (nativePath) return nativePath.startsWith('file://') ? nativePath : `file://${nativePath}`
		} catch (_) {}
	}
	return raw
}

export async function prefetchPointGuidePhotos(points = [], options = {}) {
	const onResolved = typeof options?.onResolved === 'function' ? options.onResolved : null
	const ids = []
	for (const point of Array.isArray(points) ? points : []) {
		for (const fileId of point.guide_photo_file_ids || []) {
			const clean = normalizeText(fileId)
			if (clean.startsWith('cloud://') && !ids.includes(clean)) ids.push(clean)
		}
	}
	const activeSet = new Set(ids)
	const localMap = readGuideLocalFileMap()
	let mapChanged = false

	// Garbage-collect obsolete guide photos that were replaced or removed
	for (const cachedFileId of Object.keys(localMap)) {
		if (!activeSet.has(cachedFileId)) {
			await removeSavedFileQuietly(localMap[cachedFileId])
			delete localMap[cachedFileId]
			mapChanged = true
		}
	}

	if (!ids.length) {
		if (mapChanged) writeGuideLocalFileMap(localMap)
		return {}
	}

	// Step 1: immediately emit verified local cached files so offline/warm start is instant
	const output = {}
	if (isPdaAppMode()) {
		for (const fileId of ids) {
			const cachedPath = normalizeText(localMap[fileId])
			if (cachedPath && await verifySavedFileExists(cachedPath)) {
				output[fileId] = toRenderableLocalPath(cachedPath)
			} else if (cachedPath) {
				delete localMap[fileId]
				mapChanged = true
			}
		}
		if (Object.keys(output).length && onResolved) onResolved({ ...output })
	}

	// Step 2: resolve temporary HTTPS URLs and emit IMMEDIATELY so UI renders within ~300ms
	const resolved = await resolveInspectionFileUrls(ids)
	for (const fileId of ids) {
		const remoteUrl = normalizeText(resolved[fileId])
		if (!output[fileId] && remoteUrl && !remoteUrl.startsWith('cloud://')) {
			output[fileId] = remoteUrl
		}
	}
	if (Object.keys(output).length && onResolved) onResolved({ ...output })

	if (!isPdaAppMode()) {
		if (mapChanged) writeGuideLocalFileMap(localMap)
		return output
	}

	// Step 3: cache remaining remote images locally in the background without blocking initial display
	for (const fileId of ids) {
		if (localMap[fileId]) continue
		const remoteUrl = normalizeText(resolved[fileId])
		if (!remoteUrl || remoteUrl.startsWith('cloud://')) continue
		const savedPath = await downloadAndSaveLocal(remoteUrl)
		if (savedPath) {
			localMap[fileId] = savedPath
			output[fileId] = toRenderableLocalPath(savedPath)
			mapChanged = true
		}
	}
	if (mapChanged) writeGuideLocalFileMap(localMap)
	return output
}
