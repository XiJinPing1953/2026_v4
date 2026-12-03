const test = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const vm = require('node:vm')

test('same-day foreground, login and restart show one mandatory reminder; a new day shows again', async () => {
  const storage = new Map(), dialogs = []
  const user = { _id: 'u', role: 'pda_operator', mobile_sale_defaults: { vehicle_id: 'car' } }
  let day = '2026-12-19'
  const code = readFileSync('src/services/pda/inspectionReminder.js', 'utf8').replace(/^import .*$/gm, '').replace(/^export /gm, '')
  function phone() {
    const api = vm.runInNewContext(code + '\n;({checkVehicleInspection,setInspectionForeground})', {
      getUser: () => user, callCloud: async () => ({ code: 0, data: { vehicle_id: 'car', plate_no: '冀A38U7G', due_date: '2026-12-29', days: 10, day } }),
      clearTimeout, setTimeout, uni: { getStorageSync: key => storage.get(key), setStorageSync: (key, value) => storage.set(key,value),
        showModal: options => { dialogs.push(options); options.success({confirm:true}) } }
    })
    api.setInspectionForeground(true)
    return api
  }
  const app = phone()
  await Promise.all([app.checkVehicleInspection(), app.checkVehicleInspection()])
  await phone().checkVehicleInspection()
  assert.equal(dialogs.length,1)
  assert.equal(dialogs[0].showCancel,false)
  assert.match(dialogs[0].content,/冀A38U7G.*2026-12-29/)
  day='2026-12-20'
  app.setInspectionForeground(false); await app.checkVehicleInspection()
  assert.equal(dialogs.length,1)
  app.setInspectionForeground(true); await app.checkVehicleInspection()
  assert.equal(dialogs.length,2)
})
