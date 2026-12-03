<template>
	<view class="directory-setting">
		<button v-if="error" class="directory-retry" @click="load">读取开关失败，重试</button>
		<button v-else class="directory-control" role="switch" :aria-checked="setting?.enabled === true"
			:disabled="busy || !setting" aria-label="仅显示指定客户" @click="toggle">
			<text>仅显示指定客户</text>
			<text class="directory-state">{{ busy ? '处理中' : setting?.enabled ? '已开启' : '已关闭' }}</text>
			<view aria-hidden="true" class="directory-track" :class="{ enabled: setting?.enabled }"><view /></view>
		</button>
	</view>
</template>

<script setup>
import { ref, watch, onBeforeUnmount } from 'vue'
import { getDirectorySetting, setDirectorySetting } from '@/services/customer'

const props = defineProps({ activation: Number })
const setting = ref(null)
const busy = ref(true)
const error = ref(false)
let generation = 0
let saving = false
async function load() {
	if (saving) return
	const id = ++generation
	busy.value = true
	error.value = false
	try {
		const res = await getDirectorySetting()
		if (id !== generation) return
		if (res.code !== 0 || typeof res.data?.enabled !== 'boolean') throw new Error()
		setting.value = res.data
	} catch {
		if (id === generation) { setting.value = null; error.value = true }
	} finally {
		if (id === generation) busy.value = false
	}
}
async function toggle() {
	if (busy.value || !setting.value) return
	const id = ++generation
	saving = true
	busy.value = true
	try {
		const res = await setDirectorySetting(!setting.value.enabled, setting.value.version)
		if (id !== generation) return
		if (res.code !== 0 || typeof res.data?.enabled !== 'boolean') throw new Error(res.msg || '未能确认开关状态')
		setting.value = res.data
	} catch (err) {
		if (id !== generation) return
		uni.showToast({ title: err.message || '请重新读取开关状态', icon: 'none' })
		saving = false
		await load()
	} finally {
		saving = false
		if (id === generation) busy.value = false
	}
}
watch(() => props.activation, load, { immediate: true })
onBeforeUnmount(() => { generation++ })
</script>

<style scoped>
.directory-control, .directory-retry { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; margin: 0; font: inherit; font-size: 13px; line-height: 1.8; color: #263944; background: #fff; border: 1px solid #c1cbd0; border-radius: 6px; }
.directory-control::after, .directory-retry::after { border: none; }
.directory-control:focus-visible, .directory-retry:focus-visible { outline: 2px solid #24627d; }
.directory-state { font-size: 12px; }
.directory-track { display: flex; align-items: center; width: 26px; height: 16px; padding: 2px; box-sizing: border-box; border-radius: 12px; background: #65717b; }
.directory-track > view { width: 12px; height: 12px; border-radius: 50%; background: white; }
.directory-track.enabled { justify-content: flex-end; background: #24627d; }
</style>
