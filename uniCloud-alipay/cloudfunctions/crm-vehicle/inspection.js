'use strict'
const { createHash } = require('crypto')
const DAY = 86400000

function isInspectionDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const stamp = Date.parse(value + 'T00:00:00Z')
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value
}

async function getInspectionReminder(db, user, data, now = Date.now()) {
  const vehicleId = user.mobile_sale_defaults?.vehicle_id
  if (user.role !== 'pda_operator' || (user.role_template && user.role_template !== 'pda_operator') || !vehicleId) return { code: 0, data: null }
  if (user.mobile_sale_pending_vehicle?.apply_by > 0 && user.mobile_sale_pending_vehicle.apply_by <= now) return { code: 409, msg: '请刷新车辆绑定' }
  if (vehicleId !== data.vehicle_id) return { code: 409, msg: '本车绑定已变化' }
  if (!/^[a-z0-9-]{12,80}$/.test(data.client_id || '')) return { code: 400, msg: '缺少提醒设备标识' }
  const day = new Date(now + 8 * 3600000).toISOString().slice(0, 10)
  const read = await db.collection('crm_vehicles').doc(vehicleId)
    .field({ plate_no: true, is_active: true, inspection_due_date: true }).get()
  const vehicle = read.data?.[0]
  const date = vehicle?.inspection_due_date
  if (!vehicle?.is_active || !isInspectionDate(date)) return { code: 0, data: null }
  const days = (Date.parse(date) - Date.parse(day)) / DAY
  if (days > 10) return { code: 0, data: null }

  // A deterministic daily receipt also deduplicates simultaneous opens on two phones.
  const id = createHash('sha256').update(JSON.stringify(['vehicle-inspection', user._id, vehicleId, day])).digest('hex').slice(0, 32)
  const logs = db.collection('crm_operation_logs')
  const existing = async () => (await logs.doc(id).field({ detail: true }).get()).data?.[0]
  let claimed = await existing()
  if (!claimed) {
    try {
      await logs.add({ _id: id, action: 'vehicle_inspection_daily', user_id: user._id, role: user.role,
        detail: { vehicle_id: vehicleId, date, day, client_id: data.client_id }, created_at: now })
    } catch (error) {
      claimed = await existing()
      if (!claimed) throw error
    }
  }
  if (claimed && claimed.detail.client_id !== data.client_id) return { code: 0, data: null }
  return { code: 0, data: { vehicle_id: vehicleId, plate_no: vehicle.plate_no, due_date: date, day, days } }
}
module.exports = { isInspectionDate, getInspectionReminder }
