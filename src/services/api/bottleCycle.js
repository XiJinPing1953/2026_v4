import { callCloud } from './callCloud'

export function getBottleCycleDashboardV1(params = {}) {
	return callCloud('crm-bottle-movement', {
		action: 'cycleDashboardV1',
		data: {
			dateStart: params.dateStart || '',
			dateEnd: params.dateEnd || '',
			bottleNo: params.bottleNo || params.bottle_no || '',
			plate: params.plate || '',
			status: params.status || '',
			quality: params.quality || '',
			page: params.page || 1,
			pageSize: params.pageSize || 30
		}
	})
}

export function getBottleCycleDetailV1(params = {}) {
	return callCloud('crm-bottle-movement', {
		action: 'cycleDetailV1',
		data: {
			cycleId: params.cycleId || params.cycle_id || '',
			bottleNo: params.bottleNo || params.bottle_no || ''
		}
	})
}

export function resetBottleCycleAdminV1(data = {}) {
	return callCloud('crm-bottle', {
		action: 'cycleAdminResetV1',
		data
	})
}

export function getBottleCyclePolicyV1() {
	return callCloud('crm-bottle', {
		action: 'cyclePolicyGetV1',
		data: {}
	})
}

export function updateBottleCyclePolicyV1(data = {}) {
	return callCloud('crm-bottle', {
		action: 'cyclePolicyUpdateV1',
		data
	})
}
