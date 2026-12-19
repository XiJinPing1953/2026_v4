'use strict'

// Real renderer documents and main-process config/state handlers, with in-memory files and devices.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs/promises')
const { pathToFileURL } = require('node:url')
const { chromium } = require('playwright')
const { collectSnapshot } = require('../apps/tank-gateway/bnZkProtocol.cjs')
const { makeHarness, dir } = require('./fixtures/bnZkMain.cjs')

async function checkProbes(page, fullTitle) {
	const cards = await page.locator('.bn-probe').evaluateAll(els => els.map(card => {
		const [heading, value, badge] = card.children
		const rect = card.getBoundingClientRect()
		const title = heading.getBoundingClientRect()
		const reading = value.getBoundingClientRect()
		const status = badge.getBoundingClientRect()
		return {
			x: rect.x, y: rect.y,
			stacked: title.bottom <= reading.top + 1 && reading.bottom <= status.top + 2 && status.bottom <= rect.bottom,
			fits: card.scrollWidth <= card.clientWidth && card.scrollHeight <= card.clientHeight,
			visible: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
			title: heading.title, text: heading.textContent,
			ellipsis: heading.scrollWidth > heading.clientWidth && getComputedStyle(heading).textOverflow === 'ellipsis'
		}
	}))
	assert.equal(cards.length, 9)
	assert.equal(new Set(cards.map(c => c.x)).size, 3)
	assert.equal(new Set(cards.map(c => c.y)).size, 3)
	assert.ok(cards.every(c => c.stacked && c.fits), JSON.stringify(cards))
	assert.equal(cards[0].title, fullTitle)
	assert.equal(cards[0].text, fullTitle)
	assert.ok(cards[0].ellipsis)
	return cards
}

test('point names, two windows and responsive monitor layouts offline', async t => {
	const evidence = process.env.BN_ZK_SCREENSHOTS
	if (evidence) await fs.mkdir(evidence, { recursive: true })
	const browser = await chromium.launch({ channel: 'chrome' })
	t.after(() => browser.close())
	const ctx = await browser.newContext({ offline: true })
	const pages = new Map()
	const pending = []
	const errors = []
	const h = makeHarness({ send(name, topic, state) {
		if (topic === 'gateway:state' && pages.has(name)) pending.push(pages.get(name).evaluate(s => window.pushState(s), state))
	} })
	async function delivered() { await Promise.all(pending.splice(0)) }
	const { bnZk } = await h.call('config:save', h.same, { bnZk: {
		enabled: true, port: 'FAKE', enable_remote_control: true, pointNames: { '1:1': '泵区', '3:4': '备用回路' }
	} })
	h.setRunning()
	const telemetry = { level_percent: 100, corrected_level_kpa: 35.6,
		estimated_weight_t: 14.42, pressure_mpa: 0.72, display_sampled_at: Date.now() }
	h.setTankState({ status: 'online', lastTelemetry: telemetry })
	const snapshot = await collectSnapshot(bnZk, async addr => {
		if (!addr) return [0x0101, 1, 2, 0x0100, 0, 2, 358, 123, 1, 9]
		return [0x1103, 125, 2, 3, 4, 0, 5, 0, 6, 0, 0, 0, 1, 0, 1, 0, 1, 0]
	}, assert.fail)
	const device = { status: 'online', canControl: true, sampledAt: Date.now(), snapshot }
	await ctx.exposeBinding('initial', () => h.call('app:getInitialState', h.same))
	await ctx.exposeBinding('setLayout', async (_src, layout) => {
		h.call('display:layout', h.same, layout)
		await delivered()
	})
	await ctx.exposeBinding('save', async (_src, form) => {
		const result = await h.call('config:save', h.same, form)
		await delivered()
		return result
	})
	await ctx.addInitScript(() => {
		window.tankGateway = {
			onState(fn) { window.pushState = fn }, getInitialState: window.initial,
			onTestSound() {}, onBnLog() {}, setDisplayLayout: window.setLayout, saveConfig: window.save
		}
	})
	for (const name of ['index', 'display']) {
		const page = await ctx.newPage()
		page.on('pageerror', err => errors.push(err.message))
		await page.goto(pathToFileURL(path.join(dir, 'renderer', name + '.html')).href)
		pages.set(name, page)
	}
	const main = pages.get('index')
	const monitor = pages.get('display')
	const detail = main.locator('.bn-details')
	const point = key => main.locator('[data-point-key="' + key + '"]')
	const save = () => main.locator('#saveConfigBtn').click()
	await main.locator('.bn-settings > summary').click()
	await main.locator('.bn-name-settings > summary').click()
	assert.equal(await main.locator('#bnPointNames input').count(), 9)
	assert.equal(await point('1:1').inputValue(), '泵区')
	await point('1:2').fill(' 储罐区北 ')
	await save()
	await main.waitForFunction(() => document.querySelector('[data-point-key="1:2"]').value === '储罐区北')
	const beforeSampling = await h.call('app:getInitialState', h.same)
	assert.deepEqual({ ...beforeSampling.config.bnZk.pointNames }, { '1:1': '泵区', '1:2': '储罐区北', '3:4': '备用回路' })
	// Start with no sample. A real multi-loop sample changes the editor without losing its draft.
	await point('1:1').fill(' 卸车口 ')
	const twoLoops = { ...snapshot, system: { ...snapshot.system, loops: 2 },
		channels: [snapshot.channels[0], { ...snapshot.channels[0], loop: 2 }] }
	h.publish({ ...device, snapshot: twoLoops })
	await delivered()
	assert.deepEqual(await main.locator('#bnPointNames input').evaluateAll(els => els.map(e => e.dataset.pointKey)), ['1:1', '2:1'])
	assert.equal(await point('1:1').inputValue(), ' 卸车口 ')
	await point('2:1').fill(' 二回路西 ')
	h.publish(device)
	await delivered()
	await save()
	await main.waitForFunction(() => document.querySelector('[data-point-key="1:1"]').value === '卸车口')
	await detail.locator('summary').click()
	for (const page of [main, monitor]) assert.equal(await page.locator('.bn-probe div').first().textContent(), 'CH01 卸车口')

	// The same topology is polled while typing. Keep the actual input node and its selection.
	const longName = '储罐区东' + '（卸车口与调压区之间）'.repeat(6)
	await point('1:1').fill('  ' + longName + ' ')
	await point('1:1').evaluate(el => el.setSelectionRange(3, 3))
	h.publish(device)
	await delivered()
	assert.ok(await point('1:1').evaluate(el => el === document.activeElement && el.selectionStart === 3))
	await save()
	await main.waitForFunction(name => document.querySelector('[data-point-key="1:1"]').value === name, longName)
	const { config } = await h.call('app:getInitialState', h.same)
	assert.deepEqual({ ...config.bnZk.pointNames }, { '1:1': longName, '1:2': '储罐区北', '2:1': '二回路西', '3:4': '备用回路' })
	await checkProbes(main, 'CH01 ' + longName)
	assert.equal(await monitor.locator('#bnMute,#bnReset').count(), 0)
	if (evidence) {
		await main.locator('.bn-management').screenshot({ path: path.join(evidence, 'management.png') })
		await main.locator('.bn-name-settings').screenshot({ path: path.join(evidence, 'point-names.png') })
	}

	for (const [width, height] of [[1920, 1080], [1280, 720], [1024, 768], [900, 720], [1366, 768]]) {
		await t.test(width + '×' + height, async size => {
			h.setTankState({ lastTelemetry: telemetry })
			await delivered()
			await monitor.setViewportSize({ width, height })
			for (const layout of ['tank', 'gas', 'split']) {
				await main.locator('#displayLayout').selectOption(layout)
				await monitor.waitForSelector('#monitorShell[data-layout="' + layout + '"]')
				assert.equal(await monitor.locator('#bnSummary').isVisible(), true)
				assert.equal(await monitor.locator('#alarmBanner').isVisible(), true)
				assert.equal(await monitor.locator('.monitor-grid').isVisible(), layout !== 'gas')
				assert.equal(await monitor.locator('.bn-details').isVisible(), layout !== 'tank')
				assert.equal(await detail.evaluate(el => el.open), true)
				const pageSize = await monitor.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight])
				assert.deepEqual(pageSize, [width, height], layout + ' page size including overflow')
				if (layout !== 'gas') {
					const tank = await monitor.locator('#levelPercent').evaluate(el => {
						const shell = el.parentElement
						const rect = shell.getBoundingClientRect()
						const text = el.getBoundingClientRect()
						const left = rect.left + shell.clientLeft
						return { width: rect.width, height: rect.height, font: parseFloat(getComputedStyle(el).fontSize),
							text: el.textContent, fits: text.left >= left &&
							text.right <= left + shell.clientWidth && text.top >= rect.top && text.bottom <= rect.bottom }
					})
					assert.equal(tank.text, '100.00%')
					assert.ok(tank.fits && tank.width < tank.height, 'percentage fits an upright tank')
					const readings = monitor.locator('.reading-card')
					assert.equal(await readings.count(), 4)
					assert.deepEqual(await readings.locator('span small').allTextContents(), ['kPa', 'MPa', 't'])
					const metrics = await readings.evaluateAll(cards => cards.map(c => ({
						x: c.offsetLeft, y: c.offsetTop, width: c.offsetWidth, height: c.offsetHeight,
						font: parseFloat(getComputedStyle(c.querySelector('strong')).fontSize),
						fits: c.scrollWidth <= c.clientWidth && c.scrollHeight <= c.clientHeight
					})))
					assert.ok(metrics.every(c => c.fits && c.height >= height * .2), JSON.stringify(metrics))
					assert.equal(new Set(metrics.map(c => c.x)).size, 2)
					assert.equal(new Set(metrics.map(c => c.y)).size, 2)
					assert.ok(metrics.slice(0, 3).every(c => c.font >= 40 && c.font > tank.font))
					size.diagnostic(layout + ' cards ' + metrics[0].width + '×' + metrics[0].height + ', ' + Math.round(metrics[0].font) + 'px')
				}
				if (layout === 'tank') continue
				const cards = await checkProbes(monitor, 'CH01 ' + longName)
				assert.ok(cards.every(c => c.visible))
				if (layout === 'split') {
					const area = await monitor.locator('.readings-panel').boundingBox()
					const gas = await monitor.locator('.gas-panel').boundingBox()
					const mode = await monitor.getByText('控制模式', { exact: true }).boundingBox()
					assert.ok(Math.abs(area.y - mode.y) <= .5, 'readings top ' + area.y + ', control mode ' + mode.y)
					assert.ok(Math.abs(area.y + area.height - gas.y - gas.height) <= .5, 'visible lower edges must align')
					if (evidence) await monitor.screenshot({ path: path.join(evidence, 'monitor-' + width + 'x' + height + '.png') })
					for (const value of [100, 99.99, 50, 9.99, 0, null]) {
						h.setTankState({ lastTelemetry: { ...telemetry, level_percent: value } })
						await delivered()
						const fill = await monitor.locator('#tankFill').evaluate(async el => {
							await Promise.all(el.getAnimations().map(animation => animation.finished))
							const frame = el.parentElement
							const rect = el.getBoundingClientRect()
							return { bottom: rect.bottom - frame.getBoundingClientRect().top - frame.clientTop - frame.clientHeight,
								height: rect.height / frame.clientHeight, width: rect.width / frame.clientWidth }
						})
						assert.ok(Math.abs(fill.bottom) < 1 && Math.abs(fill.width - 1) < .01)
						assert.ok(Math.abs(fill.height - (value ?? 0) / 100) < .005)
						const text = await monitor.locator('#levelPercent').evaluate(el => ({
							value: el.textContent, coverage: el.getBoundingClientRect().width / el.parentElement.clientWidth
						}))
						assert.equal(text.value, value === null ? '--%' : value.toFixed(2) + '%')
						assert.ok(text.coverage <= 1, JSON.stringify(text))
						if (evidence && value === 50 && width === 1024) {
							await monitor.screenshot({ path: path.join(evidence, 'monitor-1024x768-half.png') })
						}
					}
					h.setTankState({ lastTelemetry: telemetry })
					await delivered()
				}
			}
		})
	}
	assert.match(await monitor.locator('#bnSummary').textContent(), /探头报警 2.*探头故障 1.*控制器报警 1/)
	assert.match(await monitor.locator('.bn-probe').first().textContent(), /12\.5 PPM高报/)
	assert.equal(await monitor.locator('.bn-outputs span').count(), 8)
	await point('1:1').fill('   ')
	await save()
	for (const page of [main, monitor]) {
		await page.waitForFunction(() => document.querySelector('.bn-probe div')?.title === 'CH01')
		await page.reload()
		await page.waitForFunction(() => document.querySelector('.bn-probe div')?.title === 'CH01')
	}
	await detail.locator('summary').click()
	await detail.locator('summary').click()
	assert.equal(await monitor.locator('.bn-details').isVisible(), true)
	h.publish({ ...device, status: 'error', message: '通信中断', snapshot: null, canControl: false })
	await delivered()
	assert.match(await monitor.locator('#bnSummary').textContent(), /通信异常.*探头报警 —.*探头故障 —/)
	assert.equal(await monitor.locator('.bn-probe').count(), 0)
	assert.equal(await main.locator('#bnMute').isDisabled(), true)
	assert.deepEqual(h.calls, [])
	assert.deepEqual(errors, [])
})
