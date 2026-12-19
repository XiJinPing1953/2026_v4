<template>
	<StationSafetyInspectionFormView
		ref="viewRef"
		:inspection-id="inspectionId"
		:workflow-id="workflowId"
		:initial-point-token="initialPointToken"
	/>
</template>
<script setup>
import { nextTick, ref } from 'vue'
import { onHide, onLoad, onShow, onUnload } from '@dcloudio/uni-app'
import StationSafetyInspectionFormView from '@/components/domain/stationSafetyInspection/StationSafetyInspectionFormView.vue'

const viewRef = ref(null)
const inspectionId = ref('')
const workflowId = ref('')
const initialPointToken = ref('')
let visible = false
let lifecycle = 0

onLoad((query) => {
	inspectionId.value = String(query?.id || '').trim()
	workflowId.value = String(query?.workflow_id || '').trim()
	initialPointToken.value = String(query?.pt || query?.point_token || '').trim()
})

onShow(async () => {
	visible = true
	const current = ++lifecycle
	await nextTick()
	if (visible && current === lifecycle) await viewRef.value?.activate?.()
})

function deactivate() {
	visible = false
	lifecycle += 1
	void viewRef.value?.deactivate?.()
}

onHide(deactivate)
onUnload(deactivate)
</script>
