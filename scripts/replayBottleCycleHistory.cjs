#!/usr/bin/env node
'use strict'

/**
 * 钢瓶物理闭环历史数据只读回放与切流可行性评估工具
 *
 * 用法：
 *   node scripts/replayBottleCycleHistory.cjs --input <snapshot.json 或 导出目录> [--cutoff YYYY-MM-DD] [--out <report.json>]
 *
 * 输入支持：
 *   1) 单个 JSON 文件，包含 { bottles, returnReweighs, fillings, cargoBatches, sales, anomalies?, vehicleHeads?, vehicleClaims?, vehicles?, returnHeads? }
 *   2) 目录，内含同名 .json / .jsonl 文件（crm_bottles.json、crm_return_reweighs.json、crm_fillings.json、crm_vehicle_cargo_batches.json、crm_sale_records.json、crm_bottle_anomalies.json 等）
 *
 * 严格只读：不连接生产写入，不修改源数据；同时运行 shadow 回放、enforced 强校验模拟、存量接管冲突检查与旧异常对照。
 */

const fs = require('fs')
const path = require('path')
const replay = require('../uniCloud-alipay/cloudfunctions/common/bottleCycleReplay')
const report = require('../uniCloud-alipay/cloudfunctions/common/bottleCycleReport')
const { normalizeBottleNo } = require('../uniCloud-alipay/cloudfunctions/common/bottleCycleCore')

function readJsonOrJsonl(filePath) {
	if (!fs.existsSync(filePath)) return []
	const raw = fs.readFileSync(filePath, 'utf8').trim()
	if (!raw) return []
	// P1-D: Parse .jsonl strictly line-by-line so multi-line JSON objects don't fail JSON.parse!
	if (path.extname(filePath).toLowerCase() === '.jsonl') {
		return raw.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
	}
	if (raw.startsWith('[') || raw.startsWith('{')) {
		const parsed = JSON.parse(raw)
		if (Array.isArray(parsed)) return parsed
		if (Array.isArray(parsed.data)) return parsed.data
		return [parsed]
	}
	return raw.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
}

function loadSnapshot(inputPath) {
	const stat = fs.statSync(inputPath)
	if (stat.isFile()) {
		const data = JSON.parse(fs.readFileSync(inputPath, 'utf8'))
		return {
			bottles: data.bottles || data.crm_bottles || [],
			returnReweighs: data.returnReweighs || data.crm_return_reweighs || [],
			returnHeads: data.returnHeads || data.crm_return_reweigh_state || [],
			fillings: data.fillings || data.crm_fillings || [],
			cargoBatches: data.cargoBatches || data.crm_vehicle_cargo_batches || [],
			sales: data.sales || data.crm_sale_records || [],
			anomalies: data.anomalies || data.crm_bottle_anomalies || [],
			vehicleHeads: data.vehicleHeads || data.crm_vehicle_cargo_heads || [],
			vehicleClaims: data.vehicleClaims || data.crm_vehicle_cargo_claims || [],
			vehicles: data.vehicles || data.crm_vehicles || []
		}
	}
	const pick = (...names) => {
		for (const name of names) {
			for (const ext of ['.json', '.jsonl']) {
				const fp = path.join(inputPath, name + ext)
				if (fs.existsSync(fp)) return readJsonOrJsonl(fp)
			}
		}
		return []
	}
	return {
		bottles: pick('crm_bottles', 'bottles'),
		returnReweighs: pick('crm_return_reweighs', 'returnReweighs'),
		returnHeads: pick('crm_return_reweigh_state', 'returnHeads'),
		fillings: pick('crm_fillings', 'fillings'),
		cargoBatches: pick('crm_vehicle_cargo_batches', 'cargoBatches'),
		sales: pick('crm_sale_records', 'sales'),
		anomalies: pick('crm_bottle_anomalies', 'anomalies'),
		vehicleHeads: pick('crm_vehicle_cargo_heads', 'vehicleHeads'),
		vehicleClaims: pick('crm_vehicle_cargo_claims', 'vehicleClaims'),
		vehicles: pick('crm_vehicles', 'vehicles')
	}
}

function runHistoricalReplay(snapshot, { cutoffDay = '' } = {}) {
	const sinceAt = cutoffDay ? Date.parse(`${cutoffDay}T00:00:00+08:00`) : 0
	const vehiclesById = new Map((snapshot.vehicles || []).map(v => [String(v._id), v]))

	// Index records per bottle_no for O(N) replay
	const rrByNo = new Map()
	const fillByNo = new Map()
	const batchByNo = new Map()
	const saleByNo = new Map()
	const legacyAnomByNo = new Map()

	const pushMap = (map, key, row) => {
		if (!key) return
		if (!map.has(key)) map.set(key, [])
		map.get(key).push(row)
	}

	for (const r of snapshot.returnReweighs || []) pushMap(rrByNo, normalizeBottleNo(r.bottle_no), r)
	for (const f of snapshot.fillings || []) pushMap(fillByNo, normalizeBottleNo(f.bottle_no), f)
	for (const b of snapshot.cargoBatches || []) {
		for (const row of b?.bottles || []) pushMap(batchByNo, normalizeBottleNo(row?.no), b)
	}
	for (const s of snapshot.sales || []) {
		const seen = new Set()
		for (const row of [...(s?.out_items || []), ...(s?.back_items || [])]) {
			const no = normalizeBottleNo(row?.bottle_no)
			if (no && !seen.has(no)) { seen.add(no); pushMap(saleByNo, no, s) }
		}
	}
	for (const a of snapshot.anomalies || []) {
		if (a?.status === 'resolved' || a?.status === 'ignored') continue
		pushMap(legacyAnomByNo, normalizeBottleNo(a.bottle_no), a)
	}

	const allShadowCycles = []
	const enforcedFailures = []
	const errorCodeCounts = {}
	let totalEvents = 0
	let activeBottleCount = 0
	let enforcedPassBottles = 0
	let shadowCleanBottles = 0
	let bothFlaggedCount = 0
	let newOnlyFlaggedCount = 0
	let legacyOnlyFlaggedCount = 0

	for (const bottle of snapshot.bottles || []) {
		const no = normalizeBottleNo(bottle?.bottle_no)
		if (!no || !bottle?._id) continue
		const events = replay.extractBottleTimelineEvents({
			bottle,
			returnReweighs: rrByNo.get(no) || [],
			fillings: fillByNo.get(no) || [],
			cargoBatches: batchByNo.get(no) || [],
			sales: saleByNo.get(no) || [],
			sinceAt
		})
		if (!events.length) continue
		activeBottleCount += 1
		totalEvents += events.length

		const shadowRes = replay.replayBottleTimeline({ events, policy: { mode: 'shadow' } })
		const enforcedRes = replay.replayBottleTimeline({ events, policy: { mode: 'enforced' } })
		allShadowCycles.push(...shadowRes.cycles)

		const hasLegacy = (legacyAnomByNo.get(no) || []).length > 0
		const hasNewIssue = !enforcedRes.ok || shadowRes.warnings.length > 0
		if (hasLegacy && hasNewIssue) bothFlaggedCount += 1
		else if (hasNewIssue) newOnlyFlaggedCount += 1
		else if (hasLegacy) legacyOnlyFlaggedCount += 1

		if (shadowRes.warnings.length === 0) shadowCleanBottles += 1
		if (enforcedRes.ok) {
			enforcedPassBottles += 1
		} else {
			for (const err of enforcedRes.errors) {
				errorCodeCounts[err.error_code] = (errorCodeCounts[err.error_code] || 0) + 1
			}
			enforcedFailures.push({
				bottle_id: bottle._id,
				bottle_no: no,
				event_count: events.length,
				first_error: enforcedRes.errors[0],
				error_count: enforcedRes.errors.length,
				legacy_open_anomalies: (legacyAnomByNo.get(no) || []).map(a => a.anomaly_type || a.type || a._id)
			})
		}
	}

	const bootstrapPlan = replay.planStockBootstrap({
		bottles: snapshot.bottles || [],
		vehicleHeads: snapshot.vehicleHeads || [],
		vehicleClaims: snapshot.vehicleClaims || [],
		vehiclesById,
		returnHeads: snapshot.returnHeads || [],
		returnReweighs: snapshot.returnReweighs || [],
		fillings: snapshot.fillings || [],
		sales: snapshot.sales || [],
		cargoBatches: snapshot.cargoBatches || []
	})

	const lossSummary = report.summarizeCycles(allShadowCycles, { rankLimit: 20 })
	const passRate = activeBottleCount > 0 ? Math.round((enforcedPassBottles / activeBottleCount) * 1000) / 10 : null

	return {
		cutoff_day: cutoffDay || 'ALL',
		overview: {
			active_bottle_count: activeBottleCount,
			total_events: totalEvents,
			shadow_clean_bottles: shadowCleanBottles,
			enforced_pass_bottles: enforcedPassBottles,
			enforced_fail_bottles: enforcedFailures.length,
			enforced_pass_rate_pct: passRate,
			enforced_pass_rate_label: passRate == null ? '无数据' : `${passRate}%`
		},
		legacy_comparison: {
			both_flagged: bothFlaggedCount,
			new_only_flagged: newOnlyFlaggedCount,
			legacy_only_flagged: legacyOnlyFlaggedCount
		},
		error_code_counts: errorCodeCounts,
		top_enforced_failures: enforcedFailures.slice(0, 50),
		bootstrap: bootstrapPlan.summary,
		bootstrap_conflicts: bootstrapPlan.conflicts.slice(0, 50),
		loss_summary: lossSummary
	}
}

if (require.main === module) {
	const args = process.argv.slice(2)
	const getArg = name => {
		const idx = args.indexOf(name)
		return idx >= 0 ? args[idx + 1] : ''
	}
	const inputPath = getArg('--input')
	const cutoffDay = getArg('--cutoff')
	const outPath = getArg('--out')
	if (!inputPath) {
		console.error('用法: node scripts/replayBottleCycleHistory.cjs --input <snapshot.json|dir> [--cutoff YYYY-MM-DD] [--out report.json]')
		process.exit(2)
	}
	const snapshot = loadSnapshot(inputPath)
	const result = runHistoricalReplay(snapshot, { cutoffDay })
	if (outPath) {
		fs.writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8')
		console.log(`[replay] 报告已写入: ${outPath}`)
	}
	console.log(JSON.stringify({
		cutoff_day: result.cutoff_day,
		overview: result.overview,
		legacy_comparison: result.legacy_comparison,
		error_code_counts: result.error_code_counts,
		bootstrap: result.bootstrap,
		segments: result.loss_summary.segments
	}, null, 2))
}

module.exports = { loadSnapshot, runHistoricalReplay }
