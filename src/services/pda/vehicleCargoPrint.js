import { writeReceiptText } from './receiptPrinter'

export function cargoTime(at) {
  return new Date(at + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ')
}

export function cargoPrintPages(receipt) {
  if (!receipt?.id || receipt.direction !== 'load' || !receipt.plate || !receipt.revision ||
      !Number.isFinite(receipt.at) || !receipt.bottles?.length) throw Error('装车回执不完整，无法打印')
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
  line('本次装车 ' + receipt.bottles.length + ' 瓶')
  for (const bottle of receipt.bottles) {
    if (!bottle.id || !bottle.no) throw Error('装车回执缺少瓶号')
    line(bottle.no)
  }
  const total = Math.ceil(lines.length / 40)
  return Array.from({ length: total }, (_, i) => {
    const rows = ['新拓能源 装车单', receipt.plate + '  第' + receipt.revision + '单  ' + (i + 1) + '/' + total,
      ...lines.slice(i * 40, (i + 1) * 40)]
    return { page: i + 1, total, commands: rows.map((text, n) => ({ x: 16, y: n * 30, text })) }
  })
}

export const writeCargoPage = (android, page, address) => writeReceiptText(android, page.commands, address)
