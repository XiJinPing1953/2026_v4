import { chooseInspectionImages } from '@/services/stationSafetyInspectionMedia'
import { isPdaAppMode } from '@/services/pda/entry'

function normalizeText(value) {
	return value == null ? '' : String(value).trim()
}

export function formatWatermarkTimestamp(now = Date.now()) {
	const d = new Date(Number(now) + 8 * 3600000)
	const pad = (n) => String(n).padStart(2, '0')
	return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
}

export function buildPhotoWatermarkText({ stationName = '新拓能源', pointLabel = '', inspectorName = '', timestamp = Date.now() } = {}) {
	const parts = [normalizeText(stationName) || '新拓能源']
	if (normalizeText(pointLabel)) parts.push(normalizeText(pointLabel))
	parts.push(formatWatermarkTimestamp(timestamp))
	if (normalizeText(inspectorName)) parts.push(normalizeText(inspectorName))
	return parts.join(' · ')
}

export function computeScaledDimensions(rawW, rawH, maxEdge = 1280) {
	const w = Number(rawW) || 0
	const h = Number(rawH) || 0
	if (w <= 0 || h <= 0) return { width: 0, height: 0 }
	const scale = Math.min(1, maxEdge / Math.max(w, h))
	return {
		width: Math.max(1, Math.round(w * scale)),
		height: Math.max(1, Math.round(h * scale))
	}
}

// Unified watermark drawing commands compatible with both HTML5 Canvas2D and uni.createCanvasContext (APP-PLUS)
export function drawWatermarkCommands(ctx, { imageSource, width, height, watermarkText = '' }) {
	ctx.drawImage(imageSource, 0, 0, width, height)
	const text = normalizeText(watermarkText)
	if (!text) return
	const fontSize = Math.max(14, Math.round(width * 0.022))
	const padX = Math.round(fontSize * 0.6)
	const padY = Math.round(fontSize * 0.45)
	if (typeof ctx.setFontSize === 'function') {
		ctx.setFontSize(fontSize)
	} else {
		ctx.font = `700 ${fontSize}px "PingFang SC", "Microsoft YaHei", sans-serif`
	}
	const measuredWidth = typeof ctx.measureText === 'function'
		? Number(ctx.measureText(text)?.width || 0)
		: 0
	const estWidth = measuredWidth > 0 ? measuredWidth : text.length * fontSize * 0.72
	const boxW = Math.min(Math.max(60, width - 16), Math.ceil(estWidth + padX * 2))
	const boxH = fontSize + padY * 2
	const x = Math.max(8, width - boxW - 12)
	const y = Math.max(8, height - boxH - 12)

	if (typeof ctx.setFillStyle === 'function') {
		ctx.setFillStyle('rgba(15, 23, 42, 0.72)')
	} else {
		ctx.fillStyle = 'rgba(15, 23, 42, 0.72)'
	}
	ctx.fillRect(x, y, boxW, boxH)

	if (typeof ctx.setFillStyle === 'function') {
		ctx.setFillStyle('#ffffff')
	} else {
		ctx.fillStyle = '#ffffff'
	}
	if (typeof ctx.setTextBaseline === 'function') {
		ctx.setTextBaseline('middle')
		ctx.fillText(text, x + padX, y + boxH / 2)
	} else {
		ctx.textBaseline = 'middle'
		ctx.fillText(text, x + padX, y + boxH / 2, boxW - padX * 2)
	}
}

export function persistLocalFileIfNative(tempPath) {
	const path = normalizeText(tempPath)
	if (!path || !isPdaAppMode() || typeof uni === 'undefined' || typeof uni.saveFile !== 'function') {
		return Promise.resolve(path)
	}
	return new Promise((resolve) => {
		uni.saveFile({
			tempFilePath: path,
			success: (res) => resolve(normalizeText(res?.savedFilePath) || path),
			fail: () => resolve(path)
		})
	})
}

function getNativeImageInfo(src) {
	if (typeof uni === 'undefined' || typeof uni.getImageInfo !== 'function') {
		return Promise.resolve(null)
	}
	return new Promise((resolve) => {
		uni.getImageInfo({
			src,
			success: (info) => resolve(info || null),
			fail: () => resolve(null)
		})
	})
}

export async function renderNativeCanvasWatermark({
	filePath,
	watermarkText,
	canvasId,
	componentInstance,
	prepareCanvasSize,
	maxEdge = 1280,
	quality = 0.78
} = {}) {
	if (!filePath || !canvasId || typeof uni === 'undefined' || typeof uni.createCanvasContext !== 'function' || typeof uni.canvasToTempFilePath !== 'function') {
		return filePath
	}
	const info = await getNativeImageInfo(filePath)
	const { width, height } = computeScaledDimensions(info?.width || 960, info?.height || 1280, maxEdge)
	if (!width || !height) return filePath
	if (typeof prepareCanvasSize === 'function') {
		await prepareCanvasSize(width, height)
	}
	const drawPath = normalizeText(info?.path) || filePath
	return new Promise((resolve) => {
		let settled = false
		const finish = (out) => {
			if (settled) return
			settled = true
			resolve(out || filePath)
		}
		const timer = setTimeout(() => finish(filePath), 6000)
		try {
			const ctx = uni.createCanvasContext(canvasId, componentInstance)
			drawWatermarkCommands(ctx, { imageSource: drawPath, width, height, watermarkText })
			ctx.draw(false, () => {
				setTimeout(() => {
					uni.canvasToTempFilePath({
						canvasId,
						x: 0,
						y: 0,
						width,
						height,
						destWidth: width,
						destHeight: height,
						fileType: 'jpg',
						quality,
						success: (res) => {
							clearTimeout(timer)
							finish(normalizeText(res?.tempFilePath) || filePath)
						},
						fail: () => {
							clearTimeout(timer)
							finish(filePath)
						}
					}, componentInstance)
				}, 60)
			})
		} catch (_) {
			clearTimeout(timer)
			finish(filePath)
		}
	})
}

function compressAndWatermarkInBrowser(filePath, watermarkText, maxEdge = 1280, quality = 0.78) {
	if (typeof document === 'undefined' || typeof Image === 'undefined') {
		return Promise.resolve(filePath)
	}
	return new Promise((resolve) => {
		const img = new Image()
		img.crossOrigin = 'anonymous'
		img.onload = () => {
			try {
				const { width, height } = computeScaledDimensions(img.naturalWidth || img.width, img.naturalHeight || img.height, maxEdge)
				if (!width || !height) return resolve(filePath)
				const canvas = document.createElement('canvas')
				canvas.width = width
				canvas.height = height
				const ctx = canvas.getContext('2d')
				if (!ctx) return resolve(filePath)
				drawWatermarkCommands(ctx, { imageSource: img, width, height, watermarkText })
				// Return persistent DataURL instead of ephemeral blob: URL so page reloads preserve draft media
				resolve(canvas.toDataURL('image/jpeg', quality))
			} catch (_) {
				resolve(filePath)
			}
		}
		img.onerror = () => resolve(filePath)
		img.src = filePath
	})
}

function compressNativeImage(filePath, quality = 78) {
	if (!isPdaAppMode() || typeof uni === 'undefined' || typeof uni.compressImage !== 'function') {
		return Promise.resolve(filePath)
	}
	return new Promise((resolve) => {
		uni.compressImage({
			src: filePath,
			quality,
			success: (res) => resolve(normalizeText(res?.tempFilePath) || filePath),
			fail: () => resolve(filePath)
		})
	})
}

export async function captureAndPrepareInspectionPhoto({
	count = 1,
	source = 'camera',
	cameraOnly = false,
	pointLabel = '',
	inspectorName = '',
	nativeWatermarkOptions = null
} = {}) {
	const actualSource = cameraOnly ? 'camera' : source
	const paths = await chooseInspectionImages({ count, source: actualSource })
	const timestamp = Date.now()
	const watermarkText = buildPhotoWatermarkText({ pointLabel, inspectorName, timestamp })
	const prepared = []
	for (const rawPath of paths) {
		let nextPath = rawPath
		if (isPdaAppMode()) {
			nextPath = await compressNativeImage(nextPath, 78)
			if (nativeWatermarkOptions?.canvasId) {
				nextPath = await renderNativeCanvasWatermark({
					filePath: nextPath,
					watermarkText,
					canvasId: nativeWatermarkOptions.canvasId,
					componentInstance: nativeWatermarkOptions.componentInstance,
					prepareCanvasSize: nativeWatermarkOptions.prepareCanvasSize
				})
			}
			nextPath = await persistLocalFileIfNative(nextPath)
		} else {
			nextPath = await compressAndWatermarkInBrowser(nextPath, watermarkText)
		}
		prepared.push({
			localPath: nextPath,
			previewUrl: nextPath,
			watermarkText,
			capturedAt: timestamp,
			source: actualSource
		})
	}
	return prepared
}
