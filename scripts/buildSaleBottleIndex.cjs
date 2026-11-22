'use strict'
const { connect } = require('./lib/crmCloudClient.cjs')

async function main() {
  const args = process.argv.slice(2)
  const spaceId = args.find(arg => arg.startsWith('--space='))?.slice('--space='.length)
  if (!spaceId || !args.includes('--execute')) throw Error('用法：node scripts/buildSaleBottleIndex.cjs --space=<space-id> --execute [--batch=1..10] [--reverify]')
  const batchSize = Number(args.find(arg => arg.startsWith('--batch='))?.slice('--batch='.length) ?? 5)
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 10) throw Error('每批源单数须为 1 至 10')
  let reverify = args.includes('--reverify')
  const client = await connect({ spaceId })
  let phase
  do {
    const result = await client.call('crm-sale', 'advanceSaleBottleIndexV1', { batchSize, reverify })
    reverify = false
    const state = result.data
    if (!['build', 'verify', 'ready'].includes(state?.phase)) throw Error('未取得有效的服务端进度')
    if (phase !== state.phase || state.scanned % 100 === 0) console.log(state.phase, state.scanned)
    phase = state.phase
  } while (phase !== 'ready')
}
main().catch(error => { console.error(error.message); process.exitCode = 1 })
