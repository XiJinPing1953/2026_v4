import { callCloud } from './callCloud'

export function dispatchRequest(action, data = {}) {
  return callCloud('crm-user', { action, data, timeout: 60000 })
}

export async function vehicleCargoRequest(action, data = {}) {
  const retryDelays = [250, 600]
  for (let attempt = 0; ; attempt += 1) {
    const result = await callCloud('crm-vehicle', { action, data, timeout: 60000 })
    if (result?.code !== 400 || !/^未知\s*action$/i.test(String(result.msg || ''))) return result
    if (attempt >= retryDelays.length) {
      return { ...result, msg: '云端服务刚更新仍在同步，请稍后重试' }
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]))
  }
}
