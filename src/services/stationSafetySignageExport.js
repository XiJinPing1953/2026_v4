import { generateQrSvg } from '@/services/qrcodeMatrix'

function escapeHtml(value) {
	return String(value ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;')
}

function pad2(value) {
	return String(Math.max(Number(value) || 0, 0)).padStart(2, '0')
}

export function buildSignagePrintHtml(points = [], options = {}) {
	const stationName = escapeHtml(options.stationName || '无极县新拓能源开发有限公司')
	const title = escapeHtml(options.title || '厂站安全巡检点位标牌（12cm × 8cm）')
	const cards = (Array.isArray(points) ? points : []).map((point) => {
		const no = pad2(point.point_no)
		const zoneCode = escapeHtml(point.zone_code || '')
		const areaLabel = escapeHtml(point.area_label || '')
		const itemLabel = escapeHtml(point.item_label || '')
		const locationHint = escapeHtml(point.location_hint || '')
		const qrPayload = String(point.qr_payload || '')
		const accent = escapeHtml(point.zone_color || '#c2410c')
		const tips = (Array.isArray(point.checklist_tips) ? point.checklist_tips : []).slice(0, 3)
		const qrSvg = generateQrSvg(qrPayload, { ecLevel: 'H', quietZone: 3 })
		const tipsHtml = tips.map((tip, idx) => `<li>${idx + 1}. ${escapeHtml(tip)}</li>`).join('')
		return `
		<section class="plate" style="--accent:${accent}">
			<header class="plate__head">
				<div class="plate__badge">
					<span class="plate__no">${no}</span>
					<span class="plate__zone">${zoneCode}</span>
				</div>
				<div class="plate__area-wrap">
					<div class="plate__area">${areaLabel} · 安全巡检点</div>
					<div class="plate__loc">贴牌位：${locationHint || '现场指定位置'}</div>
				</div>
			</header>
			<div class="plate__body">
				<div class="plate__qr-box">
					<div class="plate__qr">${qrSvg}</div>
					<div class="plate__code">${escapeHtml(qrPayload)}</div>
				</div>
				<div class="plate__info">
					<h2 class="plate__title">${itemLabel}</h2>
					<ul class="plate__tips">${tipsHtml}</ul>
				</div>
			</div>
			<footer class="plate__foot">
				<span>${stationName}</span>
				<span>PDA 扫码看示意图 · 现场现拍留痕</span>
			</footer>
		</section>`
	}).join('\n')

	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<title>${title}</title>
<style>
@page { size: A4 landscape; margin: 8mm; }
* { box-sizing: border-box; }
body { margin: 0; padding: 12px; font-family: "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif; color: #0f172a; background: #f1f5f9; }
.toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; max-width: 280mm; margin: 0 auto 12px; padding: 10px 14px; border-radius: 10px; background: #fff; box-shadow: 0 2px 8px rgba(15,23,42,.08); }
.toolbar__title { font-size: 14px; font-weight: 700; }
.toolbar__hint { font-size: 12px; color: #64748b; }
.toolbar__btn { padding: 8px 16px; border: 0; border-radius: 8px; background: #c2410c; color: #fff; font-size: 13px; font-weight: 700; cursor: pointer; }
.sheet { display: grid; grid-template-columns: repeat(2, 120mm); gap: 8mm; justify-content: center; margin: 0 auto; }
.plate { width: 120mm; height: 80mm; background: #fff; border: 1.5pt solid var(--accent); border-radius: 3mm; overflow: hidden; display: flex; flex-direction: column; break-inside: avoid; page-break-inside: avoid; box-shadow: 0 2px 6px rgba(15,23,42,.08); }
.plate__head { display: flex; align-items: center; gap: 3mm; padding: 2.5mm 3.5mm; background: var(--accent); color: #fff; }
.plate__badge { display: flex; align-items: baseline; gap: 1.5mm; padding: 1mm 2.5mm; border-radius: 2mm; background: rgba(255,255,255,.18); }
.plate__no { font-size: 18pt; font-weight: 900; line-height: 1; letter-spacing: .5px; }
.plate__zone { font-size: 9pt; font-weight: 700; opacity: .95; }
.plate__area-wrap { flex: 1; min-width: 0; }
.plate__area { font-size: 10.5pt; font-weight: 800; line-height: 1.2; }
.plate__loc { font-size: 7.5pt; opacity: .92; margin-top: .8mm; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.plate__body { flex: 1; display: flex; gap: 3.5mm; padding: 3mm 3.5mm 2mm; min-height: 0; }
.plate__qr-box { width: 35mm; flex: none; display: flex; flex-direction: column; align-items: center; justify-content: center; }
.plate__qr { width: 33mm; height: 33mm; border: .5pt solid #e2e8f0; border-radius: 1.5mm; padding: 1mm; background: #fff; }
.plate__qr svg { width: 100%; height: 100%; display: block; }
.plate__code { margin-top: 1mm; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 7pt; font-weight: 700; color: #334155; letter-spacing: .3px; }
.plate__info { flex: 1; min-width: 0; display: flex; flex-direction: column; justify-content: flex-start; }
.plate__title { margin: 0 0 2mm; font-size: 9.5pt; font-weight: 800; line-height: 1.3; color: #0f172a; }
.plate__tips { margin: 0; padding: 0; list-style: none; font-size: 7.5pt; line-height: 1.45; color: #334155; }
.plate__tips li { margin-bottom: 1mm; }
.plate__foot { display: flex; justify-content: space-between; align-items: center; padding: 1.5mm 3.5mm; border-top: .5pt solid #e2e8f0; background: #f8fafc; font-size: 7pt; color: #475569; font-weight: 600; }
@media print {
	body { padding: 0; background: #fff; }
	.toolbar { display: none !important; }
	.plate { box-shadow: none; }
}
</style>
</head>
<body>
	<div class="toolbar">
		<div>
			<div class="toolbar__title">${title}（共 ${points.length} 块）</div>
			<div class="toolbar__hint">推荐打印机/另存为 PDF 选择「横向 A4 · 勾选背景图形 · 无缩放 100%」，每块精确 12cm × 8cm，可直接发广告店制作铝牌或 PVC 牌。</div>
		</div>
		<button class="toolbar__btn" onclick="window.print()">打印 / 另存为 PDF</button>
	</div>
	<main class="sheet">
		${cards}
	</main>
</body>
</html>`
}

function csvCell(value) {
	const text = String(value ?? '').replace(/\r?\n/g, ' / ')
	if (/[",]/.test(text)) return `"${text.replace(/"/g, '""')}"`
	return text
}

export function buildPointsCsv(points = []) {
	const header = ['总序号', '分区号', '所属区域', '检查项编码', '检查事项', '建议贴牌位置', '二维码内容', '检查要点', '拍照指引', '已配示意图数']
	const rows = (Array.isArray(points) ? points : []).map((point) => [
		pad2(point.point_no),
		point.zone_code || '',
		point.area_label || '',
		point.item_code || '',
		point.item_label || '',
		point.location_hint || '',
		point.qr_payload || '',
		(point.checklist_tips || []).join('；'),
		point.photo_guide || '',
		String((point.guide_photo_file_ids || []).length)
	])
	return '\uFEFF' + [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n')
}

export function buildLabel80x40PrintHtml(points = [], options = {}) {
	const title = escapeHtml(options.title || '厂站安全巡检点位标签（80mm × 40mm 单排铜版）')
	const cards = (Array.isArray(points) ? points : []).map((point) => {
		const no = pad2(point.point_no)
		const zoneCode = escapeHtml(point.zone_code || '')
		const rawArea = String(point.area_label || '')
		const areaLabel = escapeHtml(rawArea.includes('柱塞泵') ? '泵区' : rawArea)
		const itemLabel = escapeHtml(point.short_title || point.item_label || '')
		const locationHint = escapeHtml(point.location_hint || '')
		const qrPayload = String(point.qr_payload || '')
		const qrSvg = generateQrSvg(qrPayload, { ecLevel: 'H', quietZone: 2 })
		return `
		<section class="lbl">
			<div class="lbl__left">
				<div class="lbl__qr">${qrSvg}</div>
				<div class="lbl__code">${escapeHtml(qrPayload)}</div>
			</div>
			<div class="lbl__right">
				<div class="lbl__head">
					<span class="lbl__no">${no}</span>
					<div class="lbl__meta">
						<div class="lbl__zone">${zoneCode} · ${areaLabel}</div>
						<div class="lbl__sub">新拓能源 · PDA扫码巡检</div>
					</div>
				</div>
				<div class="lbl__title">${itemLabel}</div>
				<div class="lbl__loc">贴牌：${locationHint || '现场指定位置'}</div>
			</div>
		</section>`
	}).join('\n')

	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<title>${title}</title>
<style>
@page { size: 80mm 40mm; margin: 0; }
* { box-sizing: border-box; margin: 0; padding: 0; }
body { font-family: "PingFang SC", "Microsoft YaHei", sans-serif; color: #000; background: #e2e8f0; }
.toolbar { max-width: 86mm; margin: 10px auto; padding: 8px 10px; border-radius: 8px; background: #0f172a; color: #fff; font-size: 12px; display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.toolbar__btn { padding: 6px 12px; border: 0; border-radius: 6px; background: #059669; color: #fff; font-weight: 700; cursor: pointer; }
.lbl { width: 80mm; height: 40mm; margin: 6px auto; background: #fff; display: flex; align-items: stretch; padding: 2mm 2.5mm; gap: 2.5mm; page-break-after: always; break-after: page; overflow: hidden; }
.lbl__left { width: 33mm; flex: none; display: flex; flex-direction: column; align-items: center; justify-content: center; border-right: .4pt solid #cbd5e1; padding-right: 2mm; }
.lbl__qr { width: 30mm; height: 30mm; }
.lbl__qr svg { width: 100%; height: 100%; display: block; }
.lbl__code { margin-top: .8mm; font-family: Menlo, monospace; font-size: 5.5pt; font-weight: 700; }
.lbl__right { flex: 1; min-width: 0; display: flex; flex-direction: column; justify-content: space-between; padding: .5mm 0; }
.lbl__head { display: flex; align-items: center; gap: 1.8mm; }
.lbl__no { display: inline-flex; align-items: center; justify-content: center; width: 12.5mm; height: 8.8mm; border-radius: 1.8mm; background: #000; color: #fff; font-size: 16pt; font-weight: 800; line-height: 1; flex: none; }
.lbl__meta { min-width: 0; }
.lbl__zone { font-size: 8.2pt; font-weight: 800; line-height: 1.2; }
.lbl__sub { font-size: 5.8pt; color: #334155; margin-top: .4mm; }
.lbl__title { font-size: 9.2pt; font-weight: 800; line-height: 1.25; overflow: hidden; }
.lbl__loc { border-top: .4pt solid #94a3b8; padding-top: 1mm; font-size: 6.2pt; color: #1e293b; line-height: 1.25; }
@media print {
	body { background: #fff; }
	.toolbar { display: none !important; }
	.lbl { margin: 0; }
}
</style>
</head>
<body>
	<div class="toolbar">
		<span>80×40mm 单排（${points.length}页）</span>
		<button class="toolbar__btn" onclick="window.print()">打印标签</button>
	</div>
	${cards}
</body>
</html>`
}

export function openSignagePrintWindow(points = [], options = {}) {
	if (typeof window === 'undefined' || typeof document === 'undefined') {
		return { ok: false, msg: '请在电脑/手机浏览器中导出打印标牌 PDF' }
	}
	const isLabel80x40 = options.layout === 'label_80x40'
	const html = isLabel80x40 ? buildLabel80x40PrintHtml(points, options) : buildSignagePrintHtml(points, options)
	const win = window.open('', '_blank')
	if (win) {
		win.document.open()
		win.document.write(html)
		win.document.close()
		return { ok: true, mode: 'window' }
	}
	// Fallback: download HTML file directly if popup blocked
	const blob = new Blob([html], { type: 'text/html;charset=utf-8' })
	const url = URL.createObjectURL(blob)
	const a = document.createElement('a')
	a.href = url
	a.download = `新拓能源-厂站巡检标牌-${points.length}块.html`
	document.body.appendChild(a)
	a.click()
	document.body.removeChild(a)
	setTimeout(() => URL.revokeObjectURL(url), 5000)
	return { ok: true, mode: 'download' }
}

export function downloadPointsCsv(points = [], filename = '新拓能源-36点位贴牌清单.csv') {
	if (typeof window === 'undefined' || typeof document === 'undefined') {
		return { ok: false, msg: '请在浏览器中导出 CSV 清单' }
	}
	const csv = buildPointsCsv(points)
	const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
	const url = URL.createObjectURL(blob)
	const a = document.createElement('a')
	a.href = url
	a.download = filename
	document.body.appendChild(a)
	a.click()
	document.body.removeChild(a)
	setTimeout(() => URL.revokeObjectURL(url), 5000)
	return { ok: true }
}
