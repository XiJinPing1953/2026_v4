import { writeReceiptText } from './receiptPrinter'

export function cargoTime(at) {
  return new Date(at + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ')
}

export function orderedCargoBottles(bottles) {
  return bottles.slice().reverse()
}

export function cargoPrintPages(receipt) {
  if (!receipt?.id || receipt.direction !== 'load' || !receipt.plate || !receipt.revision ||
      !Number.isFinite(receipt.at) || !Array.isArray(receipt.bottles) || !receipt.bottles.length)
    throw Error('装车回执不完整，无法打印')
  const bottles = receipt.onboardBottles
  if (!Array.isArray(bottles)) throw Error('缺少原批次车上清单，无法打印装车单')
  const onboard = new Map(bottles.map(b => [b?.id, b?.no]))
  const loaded = new Set(receipt.bottles.map(b => b?.id))
  if (onboard.size !== bottles.length || loaded.size !== receipt.bottles.length ||
      !receipt.bottles.every(b => b?.id && b.no && onboard.get(b.id) === b.no))
    throw Error('车上清单与装车单不符，无法打印装车单')
  const later = new Set(receipt.unloadedAfterLoadIds || [])
  const listed = bottles.filter(b => !later.has(b.id))
  if (bottles.length - listed.length !== later.size || bottles.some(b => later.has(b.id) && (b.kind !== 'empty' || loaded.has(b.id))))
    throw Error('卸车更正与原单不符，无法打印')
  const lines = []
  function line(value) {
    let text = '', width = 0
    for (const ch of String(value).replace(/[\x00-\x1f\x7f]/g, ' ')) {
      const dots = ch.charCodeAt(0) > 127 ? 24 : 12
      if (width + dots > 544) { lines.push(text); text = ''; width = 0 }
      text += ch
      width += dots
    }
    lines.push(text)
  }
  line('装车时间 ' + cargoTime(receipt.at))
  line('操作员 ' + receipt.operator)
  line('本次装车 ' + loaded.size + ' 瓶')
  line('装车后车上共 ' + bottles.length + ' 瓶')
  if (later.size) line('后续卸车 ' + later.size + ' 瓶，卸后余 ' + listed.length + ' 瓶')
  for (const bottle of orderedCargoBottles(listed)) {
    if (!bottle?.id || !bottle.no) throw Error('车上清单缺少瓶号，无法打印装车单')
    const label = loaded.has(bottle.id) ? '本次装车' : bottle.kind === 'empty' ? '原有空瓶' : '原有重瓶'
    line(bottle.no + '（' + label + '）')
  }
  const total = Math.ceil(lines.length / 40)
  return Array.from({ length: total }, (_, i) => {
    const rows = ['新拓能源 装车单', receipt.plate + '  第' + receipt.revision + '单  ' + (i + 1) + '/' + total,
      ...lines.slice(i * 40, (i + 1) * 40)]
    return { page: i + 1, total, commands: rows.map((text, n) => ({ x: 16, y: n * 30, text })) }
  })
}

export const writeCargoPage = (android, page, address) => writeReceiptText(android, page.commands, address)
