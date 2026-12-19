import { onBeforeUnmount, ref } from 'vue'
import { enterBarcodeSession, leaveBarcodeSession } from '@/services/pda/capture'
import { isPdaAppMode } from '@/services/pda/entry'

export function usePdaStationSafetyScan({ onScan }) {
	const scannerReady = ref(false)
	const page = 'pda-station-safety-inspection'
	let active = false
	let lifecycle = 0
	let stopping = Promise.resolve()

	function handleResult(payload) {
		if (!active) return
		const rawText = String(payload?.rawText || '').trim()
		if (!rawText) return
		if (typeof onScan === 'function') onScan(rawText, payload)
	}

	function activate() {
		const current = ++lifecycle
		stopping = stopping.then(async () => {
			if (current !== lifecycle) return
			active = true
			if (!isPdaAppMode()) return
			try {
				const result = await enterBarcodeSession({
					page,
					onResult: handleResult,
					activeTarget: {
						page,
						target: 'stationSafety.pointQr',
						label: '厂站安全巡检扫码',
						scope: 'stationSafety',
						field: 'pointQr'
					}
				})
				if (active && current === lifecycle) scannerReady.value = result?.code === 0
			} catch (error) {
				if (active && current === lifecycle) {
					uni.showToast({ title: error?.message || 'PDA 扫描头初始化失败', icon: 'none' })
				}
			}
		})
		return stopping
	}

	function deactivate() {
		active = false
		lifecycle += 1
		scannerReady.value = false
		stopping = stopping.then(() => leaveBarcodeSession({ page, reason: 'page-hidden' })).catch(() => {})
		return stopping
	}

	onBeforeUnmount(deactivate)
	return { scannerReady, activate, deactivate }
}
