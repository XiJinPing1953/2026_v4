'use strict'

// 统一北京时间（UTC+8）整型秒工具，不依赖运行环境本地时区
const BJ_OFFSET_SEC = 8 * 3600
const BJ_OFFSET_MS = BJ_OFFSET_SEC * 1000
const BJ_ISO_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/

function parseBjTimeToSec(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // 大于 1e11 视为毫秒，否则视为 Unix 秒
    return value > 1e11 ? Math.floor(value / 1000) : Math.floor(value)
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (/^\d{10}$/.test(trimmed)) return Number(trimmed)
  if (/^\d{13}$/.test(trimmed)) return Math.floor(Number(trimmed) / 1000)
  // 如果已有明确时区后缀（Z 或 +08:00 等）直接解析
  if (/[Zz]$|[+-]\d{2}:\d{2}$/.test(trimmed)) {
    const ms = Date.parse(trimmed)
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null
  }
  const normalized = trimmed.replace(' ', 'T')
  const withSec = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(normalized) ? `${normalized}:00` : normalized
  if (!BJ_ISO_RE.test(withSec)) return null
  const ms = Date.parse(`${withSec.slice(0, 19)}+08:00`)
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null
}

function secToBjIso(sec) {
  if (!Number.isFinite(sec)) return ''
  return new Date((Math.floor(sec) + BJ_OFFSET_SEC) * 1000).toISOString().slice(0, 19)
}

function secToBjDisplay(sec) {
  return secToBjIso(sec).replace('T', ' ')
}

function nowBjSec() {
  return Math.floor(Date.now() / 1000)
}

function bjDayStartSec(sec) {
  const day = secToBjIso(sec).slice(0, 10)
  return parseBjTimeToSec(`${day}T00:00:00`)
}

// 在按字段升序排列的数组中二分查找最后一个 <= target 的索引；无则返回 -1
function binarySearchAtOrBefore(items, target, getter = (item) => item.t) {
  let low = 0
  let high = items.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (getter(items[mid]) <= target) low = mid + 1
    else high = mid
  }
  return low - 1
}

module.exports = {
  BJ_OFFSET_SEC,
  BJ_OFFSET_MS,
  parseBjTimeToSec,
  secToBjIso,
  secToBjDisplay,
  nowBjSec,
  bjDayStartSec,
  binarySearchAtOrBefore
}
