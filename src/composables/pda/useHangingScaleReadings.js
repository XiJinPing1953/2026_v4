import { computed, ref, shallowRef } from 'vue'
import { createPdaBleScaleSession, ensurePdaBleRuntimePermission } from '@/services/pda/bleScale'

export function useHangingScaleReadings() {
	const opened = ref(false)
	const busy = ref(false)
	const devices = ref([])
	const selected = ref(null)
	const message = ref('')
	const snapshot = shallowRef(null)
	const rawKg = computed(() => snapshot.value?.is_connected && snapshot.value.is_online
		? snapshot.value.raw_weight_kg : null)
	let session = null
	let unsubscribe = null
	let scanning = null
	let releasing = Promise.resolve()
	let generation = 0

	function release() {
		generation++
		unsubscribe?.()
		unsubscribe = null
		const previousSession = session
		session = null
		// The shared adapter finishes discovery before the next page starts its scan.
		if (previousSession || scanning) releasing = Promise.allSettled([releasing, scanning, previousSession?.stop()]).then(() => {})
		scanning = null
		busy.value = false
		snapshot.value = null
		selected.value = null
		devices.value = []
		message.value = ''
		return releasing
	}

	function close() {
		opened.value = false
		return release()
	}

	async function search() {
		if (!opened.value || busy.value) return
		const ready = release()
		const current = generation
		busy.value = true
		message.value = '正在搜索附近的吊秤…'
		try {
			await ready
			if (current !== generation) return
			const permission = await ensurePdaBleRuntimePermission()
			if (current !== generation) return
			if (permission.code !== 0) throw new Error(permission.msg)
			session = createPdaBleScaleSession()
			scanning = session.discoverDevices()
			const result = await scanning
			if (current !== generation) return
			if (result.code !== 0) throw new Error(result.msg)
			devices.value = result.data
			message.value = '请选择要读取的吊秤'
		} catch (error) {
			if (current === generation) message.value = error.message || '搜索吊秤失败'
		} finally {
			if (current === generation) { scanning = null; busy.value = false }
		}
	}

	async function connect(device) {
		if (busy.value || !opened.value || !session || !devices.value.some(item => item.deviceId === device.deviceId)) return
		const current = generation
		busy.value = true
		selected.value = device
		devices.value = []
		message.value = '正在连接吊秤…'
		unsubscribe = session.onSnapshot(value => {
			if (current === generation) snapshot.value = value
		})
		try {
			const result = await session.connect({ preferredDeviceId: device.deviceId })
			if (current !== generation) return
			if (result.code !== 0) throw new Error(result.msg)
			message.value = ''
		} catch (error) {
			if (current === generation) message.value = error.message || '连接吊秤失败'
		} finally {
			if (current === generation) busy.value = false
		}
	}

	return { opened, busy, devices, selected, message, snapshot, rawKg, close, search, connect }
}
