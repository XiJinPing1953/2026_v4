import { callCloud } from './callCloud'

export function getOperatingBriefV1(period) {
	return callCloud('crm-dashboard', {
		action: 'summaryV1',
		data: { section: 'brief', period },
		timeout: 60000
	})
}

export function getDashboardDailyReportV1({ start, end }) {
	return callCloud('crm-dashboard', {
		action: 'summaryV1',
		data: { section: 'daily_report', date_start: start, date_end: end },
		timeout: 60000
	})
}

export function getOperatingCurrentV1() {
	return callCloud('crm-dashboard', {
		action: 'summaryV1',
		data: { section: 'current' },
		timeout: 60000
	})
}

export async function getOperatingTankLossV1(period, measuredInterval = false) {
	const options = {
		action: 'summaryV1',
		data: { section: 'tank_loss', period, outflow_basis: 'boiler_v1', measured_interval: measuredInterval },
		timeout: 60000
	}
	// During rollout a warm instance can still return the old four-channel
	// response. It cannot establish boiler-inclusive totals for either window.
	for (let attempt = 0; attempt < 2; attempt++) {
		const result = await callCloud('crm-dashboard', options)
		if (result?.code !== 0 || result.data?.outflow_basis === options.data.outflow_basis) return result
	}
	throw new Error('锅炉出罐统计版本正在更新，请重新核算')
}

export function getOperatingSourcesV1(data) {
	return callCloud('crm-dashboard', {
		action: 'summaryV1', data: { ...data, section: 'brief_sources' }, timeout: 60000
	})
}
