import { ref } from 'vue'
import { vehicleCargo } from '@/services/api/vehicleCargo'

export function useVehicleCargoBoard(vehicleId, current) {
  const board = ref(null), reading = ref(false), readError = ref('')
  let version = 0
  function invalidate() {
    version++
    reading.value = false
  }
  async function read(older = false) {
    if (!current() || (older && (!board.value?.more || reading.value))) return
    const ticket = ++version
    const valid = () => ticket === version && current()
    reading.value = true
    try {
      const before = older ? board.value.history[board.value.history.length - 1]?.revision : undefined
      const result = await vehicleCargo('cargoBoard', { vehicleId, before, cargoProtocol: 2 }, valid)
      if (!valid()) return
      if (result.code !== 0) throw Error(result.msg)
      const next = result.data
      if (older) next.history = [...board.value.history, ...next.history]
      // Keep all history pages anchored to the same vehicle revision.
      if (older && next.revision !== board.value.revision) return await read()
      if (!older && board.value?.revision === next.revision && board.value.history.length > next.history.length) {
        next.history = board.value.history
        next.more = board.value.more
      }
      board.value = next
      readError.value = ''
    } catch (error) {
      if (valid()) readError.value = error.message || '读取失败'
    } finally {
      if (valid()) reading.value = false
    }
  }
  return { board, reading, readError, read, invalidate }
}
