'use strict'

const { contextBridge, ipcRenderer } = require('electron')

const management = window.location.pathname.endsWith('/index.html')
const managementApi = {
	saveConfig: (config) => ipcRenderer.invoke('config:save', config),
	clearCredential: () => ipcRenderer.invoke('credential:clear'),
	login: (payload) => ipcRenderer.invoke('gateway:login', payload),
	probe: (config) => ipcRenderer.invoke('gateway:probe', config),
	start: (config) => ipcRenderer.invoke('gateway:start', config),
	stop: () => ipcRenderer.invoke('gateway:stop'),
	muteController: () => ipcRenderer.invoke('bn-zk:mute'),
	resetController: () => ipcRenderer.invoke('bn-zk:reset'),
	setDisplayLayout: layout => ipcRenderer.invoke('display:layout', layout),
	onBnLog: handler => {
		const listener = (_event, line) => handler(line)
		ipcRenderer.on('bn-zk:log', listener)
		return () => ipcRenderer.removeListener('bn-zk:log', listener)
	},
	openDisplay: () => ipcRenderer.invoke('display:open')
}

contextBridge.exposeInMainWorld('tankGateway', {
	...(management ? managementApi : {}),
	getInitialState: () => ipcRenderer.invoke('app:getInitialState'),
	closeDisplay: () => ipcRenderer.invoke('display:close'),
	acknowledgeAlarms: () => ipcRenderer.invoke('alarm:acknowledge'),
	playTestSound: () => ipcRenderer.send('display:test-sound'),
	onTestSound: (handler) => {
		const listener = () => handler()
		ipcRenderer.on('display:test-sound', listener)
		return () => ipcRenderer.removeListener('display:test-sound', listener)
	},
	onState: (handler) => {
		const listener = (_event, state) => handler(state)
		ipcRenderer.on('gateway:state', listener)
		return () => ipcRenderer.removeListener('gateway:state', listener)
	}
})
