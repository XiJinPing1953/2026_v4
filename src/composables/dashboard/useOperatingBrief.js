import { computed, onBeforeUnmount, ref } from 'vue'
import { getOperatingBriefV1, getOperatingCurrentV1, getOperatingTankLossV1, getDashboardDailyReportV1, getOperatingSourcesV1 } from '@/services/api/dashboard'
import { mapOperatingBrief, mapOperatingCurrent, mapOperatingTankLoss, mapDashboardDailyReport, mapOperatingSources } from '@/services/mappers/operatingBrief'
import { listSalesV2 } from '@/services/sale'

export function operatingBriefDateRange(preset, now = Date.now()) {
	const today = new Date(now + 8 * 3600000).toISOString().slice(0, 10)
	const day = new Date(`${today}T00:00:00Z`)
	const shift = offset => new Date(day.getTime() + offset * 86400000).toISOString().slice(0, 10)
	if (preset === 'today') return { start: today, end: today }
	if (preset === 'yesterday') return { start: shift(-1), end: shift(-1) }
	if (preset === 'last3') return { start: shift(-2), end: today }
	if (preset === 'last5') return { start: shift(-4), end: today }
	if (preset === 'lastMonth') {
		const last = new Date(`${today.slice(0, 7)}-01T00:00:00Z`)
		last.setUTCDate(0)
		const end = last.toISOString().slice(0, 10)
		return { start: `${end.slice(0, 7)}-01`, end }
	}
	return { start: `${today.slice(0, 7)}-01`, end: today }
}

// The request owns its period/range. Hidden-page, old-period and unmounted
// responses cannot replace the latest displayed evidence or trigger a download.
export function useOperatingBrief(options = {}) {
	const fetchBrief = options.fetchBrief || getOperatingBriefV1
	const fetchReport = options.fetchReport || getDashboardDailyReportV1
	const fetchCurrent = options.fetchCurrent || getOperatingCurrentV1
	const fetchTankLoss = options.fetchTankLoss || getOperatingTankLossV1
	const canReadBrief = options.canReadBrief || (() => true)
	const canReadTankLoss = options.canReadTankLoss || (() => true)
	const canReadDailyReport = options.canReadDailyReport || (() => true)
	const canReadCurrent = options.canReadCurrent || (() => true)
	const fetchSales = options.fetchSales || listSalesV2
	const fetchSources = options.fetchSources || getOperatingSourcesV1
	const fetchCycle = options.fetchCycle || null
	const canReadCycle = options.canReadCycle || (() => false)
	const period = ref('yesterday')
	const cycle = ref(null)
	const cycleLoading = ref(false)
	let cycleRevision = 0
	const result = ref(null)
	const loading = ref(false)
	const error = ref('')
	const stale = ref(false)
	const current = ref(null)
	const currentLoading = ref(false)
	const currentError = ref('')
	const currentStale = ref(false)
	const measuredInterval = ref(false)
	const tankLoss = ref(null)
	const tankLossLoading = ref(false)
	const tankLossError = ref('')
	const tankLossStale = ref(false)
	const reportOpen = ref(false)
	const reportPreset = ref('last5')
	const reportRange = ref(operatingBriefDateRange('last5'))
	const report = ref(null)
	const reportLoading = ref(false)
	const reportError = ref('')
	const reportStale = ref(false)
	const exporting = ref(false)
	const exportError = ref('')
	const sources = ref(null)
	const sourceQuery = ref(null)
	const sourcesLoading = ref(false)
	const sourcesError = ref('')
	let sourceRevision = 0
	let visible = false
	let disposed = false
	let timer = null
	let revision = 0
	let currentRevision = 0
	let tankLossRevision = 0
	let reportRevision = 0
	let exportRevision = 0

	const reportCanExport = computed(() => Boolean(report.value?.complete && report.value?.exportable !== false && report.value?.classificationComplete && report.value?.exportEvidence?.complete && !reportLoading.value && !reportError.value && !reportStale.value && !exporting.value))
	function clearTimer() {
		if (timer != null) clearInterval(timer)
		timer = null
	}
	async function refresh({ background = false } = {}) {
		if (!visible || disposed || (background && loading.value) || !canReadBrief()) return
		const current = ++revision
		const selected = period.value
		loading.value = true
		error.value = ''
		try {
			const response = await fetchBrief(selected)
			if (current !== revision || !visible || disposed || !canReadBrief()) return
			if (response?.code !== 0) throw new Error(response?.msg || '经营简报读取失败')
			const mapped = mapOperatingBrief(response.data, selected)
			if (sourceQuery.value && sourceQuery.value.evidence_token !== mapped.analysis?.evidence?.token) {
				sourceRevision += 1
				sources.value = null; sourcesLoading.value = false
				sourcesError.value = '简报来源已变化，请重新打开原单依据。'
			}
			result.value = mapped
			stale.value = false
		} catch (err) {
			if (current !== revision || !visible || disposed || !canReadBrief()) return
			error.value = err?.message || '经营简报读取失败'
			stale.value = Boolean(result.value)
		} finally {
			if (current === revision) loading.value = false
		}
	}
	function selectPeriod(value) {
		if (!['yesterday', 'today', 'month'].includes(value) || value === period.value) return
		period.value = value
		measuredInterval.value = false
		closeSources()
		result.value = null
		error.value = ''
		stale.value = false
		tankLoss.value = null
		tankLossError.value = ''
		tankLossStale.value = false
		cycle.value = null
		refreshTankLoss()
		refreshCycle()
		return refresh()
	}
	function setMeasuredInterval(value) {
		measuredInterval.value = value
		tankLoss.value = null
		tankLossStale.value = false
		return refreshTankLoss()
	}
	async function refreshTankLoss({ background = false } = {}) {
		if (!visible || disposed || (background && tankLossLoading.value) || !canReadTankLoss()) return
		const request = ++tankLossRevision
		const selected = period.value
		tankLossLoading.value = true
		tankLossError.value = ''
		try {
			const response = await fetchTankLoss(selected, measuredInterval.value)
			if (request !== tankLossRevision || !visible || disposed || !canReadTankLoss()) return
			if (response?.code !== 0) throw new Error(response?.msg || '估算损耗读取失败')
			tankLoss.value = mapOperatingTankLoss(response.data, selected, measuredInterval.value)
			if (measuredInterval.value && response.data.measured_interval === false) measuredInterval.value = false
			tankLossStale.value = false
		} catch (err) {
			if (request !== tankLossRevision || !visible || disposed || !canReadTankLoss()) return
			tankLossError.value = err?.message || '估算损耗读取失败'
			tankLossStale.value = Boolean(tankLoss.value)
		} finally {
			if (request === tankLossRevision) tankLossLoading.value = false
		}
	}
	async function refreshCurrent() {
		if (!visible || disposed || currentLoading.value || !canReadCurrent()) return
		const request = ++currentRevision
		currentLoading.value = true
		currentError.value = ''
		try {
			const response = await fetchCurrent()
			if (request !== currentRevision || !visible || disposed || !canReadCurrent()) return
			if (response?.code !== 0) throw new Error(response?.msg || '客户资金读取失败')
			current.value = mapOperatingCurrent(response.data)
			currentStale.value = false
		} catch (err) {
			if (request !== currentRevision || !visible || disposed || !canReadCurrent()) return
			currentError.value = err?.message || '客户资金读取失败'
			currentStale.value = Boolean(current.value)
		} finally {
			if (request === currentRevision) currentLoading.value = false
		}
	}
	async function refreshCycle({ background = false } = {}) {
		if (!visible || disposed || (background && cycleLoading.value) || !fetchCycle || !canReadCycle()) return
		const request = ++cycleRevision
		const range = operatingBriefDateRange(period.value)
		cycleLoading.value = true
		try {
			const response = await fetchCycle({ dateStart: range.start, dateEnd: range.end })
			if (request !== cycleRevision || !visible || disposed || !canReadCycle()) return
			if (response?.code === 0 && response.data) cycle.value = response.data
		} catch (_) {
			// Non-blocking: cycle summary never blocks core brief display.
		} finally {
			if (request === cycleRevision) cycleLoading.value = false
		}
	}
	function refreshAll() {
		refresh()
		refreshTankLoss()
		refreshCurrent()
		refreshCycle()
		if (reportOpen.value) refreshReport()
	}
	function closeSources() {
		sourceRevision += 1
		sources.value = null; sourceQuery.value = null; sourcesError.value = ''; sourcesLoading.value = false
	}
	async function readSources(query, append) {
		if (!visible || disposed || sourcesLoading.value) return
		const request = ++sourceRevision
		sourcesLoading.value = true; sourcesError.value = ''
		try {
			const response = await fetchSources(query)
			if (request !== sourceRevision || !visible || disposed) return
			if (response?.code !== 0) throw new Error(response?.msg || '来源读取失败')
			const mapped = mapOperatingSources(response.data, query)
			if (append) {
				const previous = sources.value
				if (!previous || previous.total !== mapped.total) throw new Error('来源数量已变化，请刷新简报')
				const keys = new Set(previous.items.map(row => `${row.source_type}:${row.source_id}`))
				if (mapped.items.some(row => keys.has(`${row.source_type}:${row.source_id}`))) throw new Error('来源分页重复，请刷新简报')
				mapped.items = [...previous.items, ...mapped.items]
			}
			if (mapped.items.length > mapped.total || mapped.next_cursor === null && mapped.items.length !== mapped.total) throw new Error('来源分页未完整返回，请刷新简报')
			sources.value = mapped
		} catch (err) {
			if (request === sourceRevision && visible && !disposed) { sources.value = null; sourcesError.value = err?.message || '来源读取失败' }
		} finally { if (request === sourceRevision) sourcesLoading.value = false }
	}
	function openSources(selection) {
		closeSources()
		const token = result.value?.analysis?.evidence?.token
		if (!token || stale.value) return
		const analysis = result.value.analysis
		const scope = selection.scope || 'period'
		const range = scope === 'period' ? result.value.range : scope === 'trend'
			? selection.date ? { start: selection.date, end: selection.date } : analysis.trend.range
			: analysis.comparison[`${scope}_range`]
		if (!range) return
		sourceQuery.value = { ...selection, scope, period: period.value, evidence_token: token, expected_range: { start: range.start, end: range.end } }
		return readSources(sourceQuery.value, false)
	}
	function moreSources() {
		if (!sources.value?.next_cursor || !sourceQuery.value) return
		return readSources({ ...sourceQuery.value, cursor: sources.value.next_cursor }, true)
	}
	async function refreshReport() {
		if (!visible || disposed || !reportOpen.value || !canReadDailyReport()) return
		const range = operatingBriefDateRange(reportPreset.value)
		if (range.start !== reportRange.value.start || range.end !== reportRange.value.end) report.value = null
		reportRange.value = range
		const current = ++reportRevision
		reportLoading.value = true
		reportError.value = ''
		try {
			const response = await fetchReport({ ...range })
			if (current !== reportRevision || !visible || disposed || !canReadDailyReport()) return
			if (response?.code !== 0) throw new Error(response?.msg || '日报读取失败')
			report.value = mapDashboardDailyReport(response.data, range)
			reportStale.value = false
		} catch (err) {
			if (current !== reportRevision || !visible || disposed || !canReadDailyReport()) return
			reportError.value = err?.message || '日报读取失败'
			reportStale.value = Boolean(report.value)
		} finally {
			if (current === reportRevision) reportLoading.value = false
		}
	}
	function toggleReport() {
		reportOpen.value = !reportOpen.value
		if (reportOpen.value) return refreshReport()
	}
	function selectReportPreset(value) {
		if (!['today', 'yesterday', 'last3', 'last5', 'lastMonth', 'month'].includes(value) || value === reportPreset.value) return
		reportPreset.value = value
		report.value = null
		reportError.value = ''
		exportError.value = ''
		reportStale.value = false
		exportRevision += 1
		exporting.value = false
		return refreshReport()
	}
	async function prepareExport() {
		if (!visible || disposed || !reportCanExport.value) return null
		const current = ++exportRevision
		const range = { ...reportRange.value }
		const isCurrent = () => current === exportRevision && visible && !disposed
		exporting.value = true
		exportError.value = ''
		try {
			// Re-read the exact range: cached previews never certify an export.
			const response = await fetchReport(range)
			if (!isCurrent()) return null
			if (response?.code !== 0) throw new Error(response?.msg || '日报导出读取失败')
			const completeReport = mapDashboardDailyReport(response.data, range)
			if (!completeReport.classificationComplete) throw new Error('日报仍使用旧分类，请更新服务后导出')
			if (!completeReport.exportEvidence?.complete) throw new Error(completeReport.exportEvidence?.issues?.[0]?.message || '日报导出账务依据未完成，请核实后重试')
			const eligibleIds = new Set(completeReport.saleIds)
			const saleWeights = new Map(completeReport.saleWeights.map(row => [row.source_id, row.weight_kg]))
			const salesRows = []
			const ids = new Set()
			let expectedTotal = null
			let page = 1
			while (true) {
				if (page > 500) throw new Error('导出数据过多，请缩小日期范围')
				const sales = await fetchSales({ dateStart: range.start, dateEnd: range.end, page, pageSize: 50, include_summary: false })
				if (!isCurrent()) return null
				if (sales?.code !== 0) throw new Error(sales?.msg || '销售明细读取失败')
				const paging = sales.paging
				if (!Array.isArray(sales.data) || !paging || typeof paging.hasMore !== 'boolean' || !Number.isInteger(paging.total) || paging.total < 0 || paging.page !== page) throw new Error('销售明细完整性无法确认，请刷新后重试')
				if (expectedTotal != null && expectedTotal !== paging.total) throw new Error('销售记录已变化，请重新导出')
				expectedTotal = paging.total
				for (const row of sales.data) {
					const id = row?._id || row?.id
					if (!id || ids.has(id)) throw new Error('销售明细分页不完整，请重新导出')
					const date = row?.date
					if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date < range.start || date > range.end) throw new Error('销售明细超出日期范围，请重新导出')
					if (eligibleIds.has(id) && (row.accounting?.status === 'unresolved' || row.accounting?.complete === false)) throw new Error('销售明细含待核账务，核实后才能导出')
					ids.add(id)
					if (eligibleIds.has(id)) salesRows.push({ ...row, operating_weight_kg: saleWeights.get(id) })
				}
				if (!paging.hasMore) break
				if (!sales.data.length) throw new Error('销售明细分页未完成，请重新导出')
				page += 1
			}
			if (ids.size !== expectedTotal || salesRows.length !== eligibleIds.size) throw new Error('销售明细读取未完成，请重新导出')
			const after = await fetchReport(range)
			if (!isCurrent()) return null
			if (after?.code !== 0) throw new Error(after?.msg || '导出来源无法再次确认')
			const verified = mapDashboardDailyReport(after.data, range)
			if (verified.sourceToken !== completeReport.sourceToken) throw new Error('导出期间原单已变化，请重新导出')
			return { summaryRows: completeReport.rows, salesRows, range, isCurrent }
		} catch (err) {
			if (isCurrent()) exportError.value = err?.message || '导出失败'
			return null
		} finally {
			if (current === exportRevision) exporting.value = false
		}
	}
	function setVisible(value) {
		const next = Boolean(value) && !disposed
		if (next === visible) return
		visible = next
		clearTimer()
		if (!visible) {
			closeSources()
			revision += 1
			currentRevision += 1
			tankLossRevision += 1
			reportRevision += 1
			exportRevision += 1
			loading.value = false
			currentLoading.value = false
			tankLossLoading.value = false
			reportLoading.value = false
			exporting.value = false
			stale.value = Boolean(result.value)
			currentStale.value = Boolean(current.value)
			tankLossStale.value = Boolean(tankLoss.value)
			reportStale.value = Boolean(report.value)
			return
		}
		refresh()
		refreshTankLoss()
		refreshCurrent()
		refreshCycle()
		if (reportOpen.value) refreshReport()
		timer = setInterval(() => {
			refresh({ background: true })
			refreshTankLoss({ background: true })
			refreshCycle({ background: true })
			if (reportOpen.value && !reportLoading.value && !exporting.value) refreshReport()
		}, 60000)
	}
	function dispose() {
		disposed = true
		setVisible(false)
	}
	onBeforeUnmount(dispose)
	return {
		sources, sourceQuery, sourcesLoading, sourcesError, openSources, closeSources, moreSources,
		period, result, loading, error, stale, refresh, selectPeriod, setVisible, dispose,
		current, currentLoading, currentError, currentStale, refreshCurrent, refreshAll,
		tankLoss, tankLossLoading, tankLossError, tankLossStale, refreshTankLoss, measuredInterval, setMeasuredInterval,
		cycle, cycleLoading, refreshCycle,
		reportOpen, reportPreset, reportRange, report, reportLoading, reportError, reportStale,
		reportCanExport, exporting, exportError, toggleReport, selectReportPreset, refreshReport, prepareExport
	}
}
