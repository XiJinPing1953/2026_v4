'use strict'
const { connect } = require('./lib/crmCloudClient.cjs')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function runCoverage({ spaceId, batchSize, reverify }, login = connect, wait = delay, log = console.log) {
  let client = await login({ spaceId })
  let retries = 0, renewed = false, phase
  for (;;) {
    const result = await client.call('crm-sale', 'advanceSaleBottleIndexV1', { batchSize, reverify }, { allowFail: true })
    if (result?.code === 401 && !renewed) {
      renewed = true
      client = await login({ spaceId })
      continue
    }
    // Some production instances can still serve the preceding version during rollout.
    if (result?.code === 400 && result.msg === '未知 action' && retries < 12) {
      ++retries
      await wait(Math.min(retries, 5) * 2000)
      continue
    }
    if (result?.code !== 0) throw Error(result?.msg || '未取得历史索引进度')
    const state = result.data
    if (!['build', 'verify', 'ready'].includes(state?.phase)) throw Error('未取得有效的服务端进度')
    if (phase !== state.phase || state.scanned % 100 === 0) log(state.phase, state.scanned)
    if (state.phase === 'ready') return state
    phase = state.phase
    retries = 0
    reverify = false
  }
}

async function main() {
  const args = process.argv.slice(2)
  const spaceId = args.find(arg => arg.startsWith('--space='))?.slice('--space='.length)
  if (!spaceId || !args.includes('--execute')) throw Error('用法：node scripts/buildSaleBottleIndex.cjs --space=<space-id> --execute [--batch=1..10] [--reverify]')
  const batchSize = Number(args.find(arg => arg.startsWith('--batch='))?.slice('--batch='.length) ?? 5)
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 10) throw Error('每批源单数须为 1 至 10')
  await runCoverage({ spaceId, batchSize, reverify: args.includes('--reverify') })
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1 })
module.exports = { runCoverage }
