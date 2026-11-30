import { callCloud } from './callCloud'

export function vehicleCargo(action, data, isResponseCurrent) {
  return callCloud('crm-vehicle', { action, data, isResponseCurrent, timeout: 60000 })
}
