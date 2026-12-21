export function cargoReversalLabel(batch) {
  if (batch.direction !== 'sale_reversal') return ''
  return { sale_out: '出瓶冲正', sale_back: '回瓶冲正' }[batch.reversalOfDirection] || '销售冲正'
}
