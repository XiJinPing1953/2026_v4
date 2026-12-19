'use strict'

const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const { pathToFileURL } = require('node:url')
const dir = path.join(__dirname, '../../apps/tank-gateway')

function makeHarness({ files = new Map(), send = () => {} } = {}) {
	const handlers = new Map()
	const calls = []
	let answer = async () => ({ response: 1 })
	let publish
	const frame = { url: pathToFileURL(path.join(dir, 'renderer/index.html')).href }
	const contents = { mainFrame: frame, send: (topic, payload) => send('index', topic, payload) }
	const display = { send: (topic, payload) => send('display', topic, payload) }
	const same = { sender: contents, senderFrame: frame }
	const other = { sender: { mainFrame: frame }, senderFrame: frame }
	const mainRequire = createRequire(path.join(dir, 'main.cjs'))
	const context = vm.createContext({ __dirname: dir, process, console, contents, display, setTimeout, clearTimeout,
		require(name) {
			if (name === 'electron') return {
				app: { commandLine: { appendSwitch() {} }, whenReady: () => ({ then() {} }), on() {}, getPath: () => '/' },
				ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {} },
				dialog: { showMessageBox: (...args) => answer(...args) },
				safeStorage: { isEncryptionAvailable: () => false }
			}
			if (name === './bnZkDriver.cjs') return {
				createBnZkDriver({ onState }) {
					publish = onState
					return { mute: () => calls.push('mute'), reset: () => calls.push('reset'), stop: () => calls.push('stop'), start: config => calls.push({ start: config }) }
				}
			}
			if (name === 'fs') return {
				mkdirSync() {},
				writeFileSync(file, data) { files.set(file, data) },
				readFileSync(file) {
					if (!files.has(file)) throw new Error('file unavailable in mock')
					return files.get(file)
				}
			}
			if (name === 'keytar') throw new Error('offline')
			return mainRequire(name)
		}
	})
	vm.runInContext(fs.readFileSync(path.join(dir, 'main.cjs'), 'utf8') +
		"\nmainWindow = { isDestroyed: () => false, webContents: contents }; displayWindow = { isDestroyed: () => false, webContents: display }; loadConfig();", context)
	const online = (id, enabled = true) => publish({ status: 'online', canControl: enabled, connectionId: id })
	return { call: (name, evt, ...args) => handlers.get(name)(evt, ...args), handlers, same, other, calls, online, publish,
		setRunning() { vm.runInContext('isRunning = true', context) },
		setTankState(patch) { context.tankPatch = patch; vm.runInContext('emitState(tankPatch)', context) },
		setAnswer(fn) { answer = fn } }
}

module.exports = { makeHarness, dir }
