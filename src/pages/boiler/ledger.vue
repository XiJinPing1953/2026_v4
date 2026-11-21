<template>
	<AppPage title="锅炉用气台账" subtitle="站内用气" icon="chart">
		<BoilerLedger :visible="visible" />
	</AppPage>
</template>
<script setup>
import { ref } from 'vue'
import { onShow, onHide } from '@dcloudio/uni-app'
import AppPage from '@/components/base/AppPage.vue'
import BoilerLedger from '@/components/domain/boiler/BoilerLedger.vue'
const visible = ref(false)
onShow(() => {
	visible.value = true
})
onHide(() => {
	visible.value = false
})
</script>
