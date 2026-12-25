import { computed, onBeforeUnmount, ref } from 'vue'
import { getToken, getUser, onAuthIdentityChange } from '@/services/auth'
import { vehicleCargo } from '@/services/api/vehicleCargo'
import { useVehicleCargoBoard } from '@/composables/useVehicleCargoBoard'
import { enterBarcodeSession, leaveBarcodeSession } from '@/services/pda/capture'
import { findPdaBottleByNo, resolvePdaBottleByQrCode } from '@/services/pda/bottle'
import { cargoPrintPages, writeCargoPage } from '@/services/pda/vehicleCargoPrint'
import { usePdaReceiptPrinter } from './usePdaSalePrinter'

export function useVehicleCargo(direction) {
  const user = getUser(), owner = user?._id, token = getToken()
  const vehicleId = user?.mobile_sale_defaults?.vehicle_id, plate = user?.mobile_sale_defaults?.vehicle_no
  const title = direction === 'load' ? '装车扫码' : '卸车扫码'
  const key = 'crm_vehicle_cargo_v1:' + JSON.stringify([owner, vehicleId, direction])
  const scannerPage = 'vehicle-cargo-' + direction
  const draft = ref({ bottles: [], pending: null }), message = ref(''), scannerMessage = ref('')
  const manualNo = ref('')
  const busy = ref(false), resolving = ref(0), storageOk = ref(false)
  let rawDraft = '', active = false, epoch = 0, queue = Promise.resolve()
  const current = () => active && !!vehicleId && owner === getUser()?._id && token === getToken() &&
    vehicleId === getUser()?.mobile_sale_defaults?.vehicle_id
  const { board, reading, readError, read, invalidate } = useVehicleCargoBoard(vehicleId, current)
  const printer = usePdaReceiptPrinter(current, {
    storagePrefix: 'pda_cargo_print_v1', copies: ['装车单'],
    read: async (id, valid) => {
      const result = await vehicleCargo('cargoReceipt', { id, vehicleId, includeInventory: true }, valid)
      if (result.code === 0 && (result.data?.id !== id || result.data.vehicleId !== vehicleId)) throw Error('装车单与原回执不符')
      return result
    },
    pages: cargoPrintPages, write: writeCargoPage, sent: n => '装车单已发送，共 ' + n + ' 页，请查看出纸'
  })
  const locked = computed(() => !storageOk.value || busy.value || !!draft.value.pending || printer.busy.value)
  function persist(next) {
    const raw = JSON.stringify(next)
    if ((uni.getStorageSync(key) || '') !== rawDraft) throw Error('本机草稿已变化，请重新打开')
    uni.setStorageSync(key, raw)
    if (uni.getStorageSync(key) !== raw) throw Error('本机草稿保存失败，请检查存储后重试')
    rawDraft = raw
    draft.value = next
  }
  function restore() {
    rawDraft = uni.getStorageSync(key) || ''
    const value = rawDraft ? JSON.parse(rawDraft) : { bottles: [], pending: null }
    if (!Array.isArray(value.bottles) || (value.pending && (value.pending.vehicleId !== vehicleId ||
        value.pending.direction !== direction || !value.pending.operationId))) throw Error('本机装卸草稿无法读取')
    draft.value = value
    storageOk.value = true
  }
  function remove(id) {
    if (!current() || locked.value) return
    try { persist({ ...draft.value, bottles: draft.value.bottles.filter(row => row.id !== id), pending: null }) }
    catch (error) { message.value = error.message }
  }
  function enqueueBottle(value, manual = false) {
    if (!current()) return
    if (locked.value || !board.value) {
      message.value = draft.value.pending ? '本批正在核对，请稍后再录' : '请等本车清单就绪后再录'
      return
    }
    const scopeRevision = board.value.pilotRevision || 0
    const ticket = epoch
    const valid = () => current() && ticket === epoch
    resolving.value++
    queue = queue.then(async () => {
      if (!valid()) return
      const found = manual ? await findPdaBottleByNo(value, { fresh: true }) : await resolvePdaBottleByQrCode(value)
      if (!valid()) return
      if (scopeRevision !== (board.value?.pilotRevision || 0) || (draft.value.bottles.length && (draft.value.pilotRevision || 0) !== scopeRevision)) throw Error('试点车辆已切换，请先移除原草稿瓶号后重新录入')
      const bottle = found?.data
      if (found.code !== 0 || !bottle?._id || !bottle.bottle_no) throw Error(found.msg || '未识别钢瓶')
      if (direction === 'load' && bottle.is_active === false) throw Error('该钢瓶已停用')
      const row = { id: bottle._id, no: bottle.bottle_no }
      if (draft.value.bottles.some(b => b.id === row.id)) {
        message.value = row.no + ' 已在本批，只计一次'
      } else {
        const onVehicle = board.value.bottles.some(b => b.id === row.id)
        if (onVehicle === (direction === 'load')) throw Error(row.no + (onVehicle ? ' 已在本车' : ' 不在本车'))
        if (direction === 'load') {
          const check = await vehicleCargo('cargoLoadPrecheck', { vehicleId, bottleId: row.id, bottleNo: row.no }, valid)
          if (!valid()) return
          if (check?.code !== 0) throw Error(check?.msg || `${row.no} 未完成本轮灌装复秤，禁止装车`)
        }
        persist({ bottles: [...draft.value.bottles, row], pilotRevision: scopeRevision, pending: null })
        message.value = '已加入 ' + row.no
      }
      if (manual && manualNo.value === value) manualNo.value = ''
    }).catch(error => { if (valid()) message.value = error.message || '识别失败，请重新录入' })
      .finally(() => { if (valid()) resolving.value-- })
    return queue
  }
  function addManual() {
    if (manualNo.value.trim()) return enqueueBottle(manualNo.value, true)
  }
  async function transmit(lookup = false) {
    if (!current() || busy.value || resolving.value || printer.busy.value || !storageOk.value) return
    busy.value = true
    const ticket = epoch
    const valid = () => current() && ticket === epoch
    try {
      let pending = draft.value.pending
      if (!pending) {
        if (lookup || manualNo.value.trim() || !board.value || readError.value || reading.value || !draft.value.bottles.length) return
        if ((draft.value.pilotRevision || 0) !== (board.value.pilotRevision || 0)) throw Error('试点车辆已切换，请移除原草稿瓶号后重新录入')
        pending = { direction, vehicleId, bottleOrder: 'scan', bottles: draft.value.bottles, revision: board.value.revision,
          ...(board.value.pilotRevision ? { pilotRevision: board.value.pilotRevision } : {}),
          operationId: 'cargo_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2) }
        persist({ ...draft.value, bottles: pending.bottles, pending })
      }
      const result = await vehicleCargo(lookup ? 'cargoResult' : 'cargoSubmit', pending, valid)
      if (!valid()) return
      if (result.rejected === true) {
        persist({ bottles: pending.bottles, pilotRevision: pending.pilotRevision || 0, pending: null })
        message.value = result.msg
        await read()
      } else if (result.code === 0) {
        const batch = result.data
        if (!batch?.id || batch.vehicleId !== vehicleId || batch.direction !== direction ||
            batch.bottles.length !== pending.bottles.length ||
            !pending.bottles.every(b => batch.bottles.some(saved => saved.id === b.id && saved.no === b.no))) {
          throw Error('回执与原单不符，请核对')
        }
        persist({ bottles: [], pending: null })
        message.value = '第 ' + batch.revision + ' 单已保存，' + (direction === 'load' ? '装车' : '卸车') + ' ' + batch.bottles.length + ' 瓶'
        if (direction === 'load' && !lookup) {
          printer.arm(pending.operationId)
          await printer.print(batch.id, { automatic: true, operationId: pending.operationId })
        }
      } else {
        message.value = result.msg || '提交结果待核，可按原单重试'
        return
      }
      if (valid()) await read()
    } catch (error) {
      if (valid()) message.value = error.message || '网络异常，请按原单重试'
    } finally { if (valid()) busy.value = false }
  }
  async function activate() {
    active = true
    const ticket = ++epoch
    if (!current()) { message.value = '请使用本车的车辆账号重新进入'; return }
    try { restore() } catch (error) { storageOk.value = false; message.value = error.message; return }
    const valid = () => current() && ticket === epoch
    const ready = read()
    if (draft.value.pending) await transmit(true)
    await ready
    if (!valid()) return
    try {
      const result = await enterBarcodeSession({ page: scannerPage, activeTarget: { page: scannerPage, target: 'cargo.bottle', label: title },
        onResult: ({ rawText }) => enqueueBottle(rawText) })
      if (valid()) scannerMessage.value = result.code === 0 ? '可使用扫描键连续扫码' : result.msg || '扫描头启动失败'
    } catch (error) { if (valid()) scannerMessage.value = error.message || '扫描头启动失败' }
  }
  function deactivate() {
    active = false
    epoch++
    busy.value = false
    resolving.value = 0
    queue = Promise.resolve()
    invalidate()
    printer.close()
    return leaveBarcodeSession({ page: scannerPage })
  }
  const unwatch = onAuthIdentityChange(() => {
    if (active && !current()) {
      void deactivate()
      board.value = null
      manualNo.value = ''
      draft.value = { bottles: [], pending: null }
      storageOk.value = false
      message.value = '账号或车辆绑定已变化，请返回工作台重新进入'
    }
  })
  onBeforeUnmount(unwatch)
  onBeforeUnmount(deactivate)
  return { plate, title, draft, board, reading, readError, read, message, scannerMessage, busy, resolving, locked,
    printer, activate, deactivate, remove, manualNo, addManual, submit: () => transmit(false) }
}
