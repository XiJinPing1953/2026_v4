import { callCloud } from './callCloud'
import { getUser } from '../auth'

export const boilerPath = '/pages/boiler/ledger'
export const stationNow = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 16)
export const volume = (units) =>
	units == null ? '—' : (units / 10000).toLocaleString('zh-CN', { maximumFractionDigits: 4 })
export async function boilerCall(action, data = {}) {
	const res = await callCloud('crm-gas-in', { action, data })
	if (res.code !== 0) throw Object.assign(new Error(res.msg || '读取锅炉台账失败'), { code: res.code })
	return res.data
}
export function pendingKey() {
	const user = getUser()
	return 'boiler-operation:' + (user?._id || user?.username || '')
}
export function pendingOperation() {
	return uni.getStorageSync(pendingKey()) || null
}
