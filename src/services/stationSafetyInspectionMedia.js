import {
	chooseInspectionImages,
	invalidateInspectionFileUrl,
	resolveInspectionFileUrls
} from '@/services/homeSafetyInspectionMedia'

function normalizeText(value) {
	return value == null ? '' : String(value).trim()
}

function resolveExt(path) {
	const raw = normalizeText(path)
	if (raw.startsWith('data:image/png')) return '.png'
	if (raw.startsWith('data:image/')) return '.jpg'
	const clean = raw.split(/[?#]/)[0]
	const match = clean.match(/(\.[a-zA-Z0-9]{2,5})$/)
	return match ? match[1].toLowerCase() : '.jpg'
}

function dataUrlToObjectUrl(dataUrl) {
	if (!dataUrl.startsWith('data:') || typeof atob !== 'function' || typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
		return { uploadPath: dataUrl, revoke: () => {} }
	}
	const parts = dataUrl.split(',')
	if (parts.length < 2) return { uploadPath: dataUrl, revoke: () => {} }
	const mimeMatch = parts[0].match(/data:([^;]+);base64/i)
	const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg'
	const binary = atob(parts[1])
	const bytes = new Uint8Array(binary.length)
	for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
	const objectUrl = URL.createObjectURL(new Blob([bytes], { type: mime }))
	return { uploadPath: objectUrl, revoke: () => { try { URL.revokeObjectURL(objectUrl) } catch (_) {} } }
}

function resolveUploadFileId(result = null) {
	const direct = normalizeText(result?.fileID || result?.fileId)
	if (direct.startsWith('cloud://')) return direct
	const queue = [result]
	const seen = new Set()
	while (queue.length) {
		const current = queue.shift()
		if (current == null || seen.has(current)) continue
		if (typeof current === 'object') {
			seen.add(current)
			Object.values(current).forEach((value) => queue.push(value))
			continue
		}
		const match = normalizeText(current).match(/cloud:\/\/[^\s"'`\\]+/)
		if (match) return match[0]
	}
	return ''
}

export async function uploadStationSafetyImage({ filePath, submissionId, scope = 'photo', index = 0 } = {}) {
	const localPath = normalizeText(filePath)
	if (!localPath) throw new Error('上传文件路径为空')
	const safeSubmissionId = normalizeText(submissionId).replace(/[^a-zA-Z0-9_-]/g, '') || 'draft'
	const safeScope = normalizeText(scope).replace(/[^a-zA-Z0-9_-]/g, '') || 'photo'
	const cloudPath =
		`station-safety-inspection/${safeSubmissionId}/` +
		`${safeScope}-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}${resolveExt(localPath)}`
	const prepared = localPath.startsWith('data:image/') ? dataUrlToObjectUrl(localPath) : { uploadPath: localPath, revoke: () => {} }
	try {
		const res = await uniCloud.uploadFile({ fileType: 'image', cloudPath, filePath: prepared.uploadPath })
		const fileId = resolveUploadFileId(res)
		if (!fileId) throw new Error('上传成功但未取得云文件标识')
		return fileId
	} finally {
		prepared.revoke()
	}
}

export { chooseInspectionImages, invalidateInspectionFileUrl, resolveInspectionFileUrls }
