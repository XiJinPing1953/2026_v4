import { callCloud } from '@/services/api'
import { getUser } from '@/services/auth'

let foreground = false
let generation = 0
let pending = null
const visible = new Set()
let retryTimer = null

function scope() {
  const user = getUser()
  const vehicle = user?.mobile_sale_defaults?.vehicle_id
  if (!user?._id || user.role !== 'pda_operator' || !vehicle) return ''
  return JSON.stringify([user._id, vehicle])
}

export function setInspectionForeground(value) {
  foreground = value
  if (!value) {
    generation++
    clearTimeout(retryTimer)
    retryTimer = null
  }
}

function retry() {
  if (!foreground || retryTimer) return
  retryTimer = setTimeout(() => {
    retryTimer = null
    void checkVehicleInspection()
  }, 30000)
}

async function check(key, current) {
  const vehicleId = getUser().mobile_sale_defaults.vehicle_id
  const storageKey = 'vehicle-inspection:' + key
  const state = uni.getStorageSync(storageKey) || {}
  if (!state.clientId) {
    state.clientId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + '-' + Math.random().toString(36).slice(2)
    uni.setStorageSync(storageKey, state)
  }
  const result = await callCloud('crm-vehicle', { action: 'inspectionReminderV1',
    data: { vehicle_id: vehicleId, client_id: state.clientId }, isResponseCurrent: current })
  if (!current()) return
  if (result?.code !== 0) { if (![400, 401, 403].includes(result?.code)) retry(); return }
  const notice = result.data
  if (!notice || notice.vehicle_id !== vehicleId || state.day === notice.day) return
  const displayKey = key + notice.day
  if (visible.has(displayKey)) return
  visible.add(displayKey)
  try {
    const when = notice.days < 0 ? '已逾期 ' + -notice.days + ' 天' : notice.days === 0 ? '今天到期' : '还有 ' + notice.days + ' 天到期'
    const confirmed = await new Promise(resolve => uni.showModal({
      title: '车辆检车提醒', content: notice.plate_no + ' 检车日期为 ' + notice.due_date + '，' + when + '。请及时检车并更新车辆档案。',
      showCancel: false, confirmText: '我知道了', success: res => resolve(res.confirm === true), fail: () => resolve(false)
    }))
    if (confirmed) uni.setStorageSync(storageKey, { clientId: state.clientId, day: notice.day })
    else if (foreground && scope() === key) retry()
  } finally { visible.delete(displayKey) }
}

export function checkVehicleInspection() {
  const key = scope()
  if (!foreground || !key) return
  const epoch = generation
  if (pending?.key === key && pending.epoch === epoch) return pending.promise
  const current = () => foreground && epoch === generation && scope() === key
  const job = { key, epoch }
  pending = job
  job.promise = check(key, current).catch(() => { if (current()) retry() }).finally(() => {
    if (pending === job) pending = null
  })
  return job.promise
}
