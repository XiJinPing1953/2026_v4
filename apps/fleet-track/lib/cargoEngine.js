'use strict'

const { parseBjTimeToSec, secToBjIso, secToBjDisplay, binarySearchAtOrBefore } = require('./clock')
const { normalizeBottleNo, normalizePlate } = require('./constants')

const OP_LABELS = Object.freeze({
  load: '装车',
  unload: '卸车',
  sale_out: '销售出瓶',
  sale_back: '销售回瓶',
  sale_reversal: '销售撤销冲正',
  claim_release: '库存更正'
})

/**
 * 将来自 CRM cargoBoard 或测试桩的批次标准化为统一结构：
 * {
 *   id, rev, direction, opLabel, atSec, atIso, atMs, operator,
 *   reversalOfDirection, reversedBatchId,
 *   bottles: [{ id, no, kind, saleId }]
 * }
 */
function normalizeBatch(raw) {
  const rev = Number(raw.revision ?? raw.rev)
  const direction = normalizeDirection(raw.direction ?? raw.op)
  const atMs = typeof raw.atMs === 'number' ? raw.atMs : typeof raw.at === 'number' ? raw.at : null
  const atSec =
    typeof raw.atSec === 'number' && Number.isFinite(raw.atSec)
      ? raw.atSec
      : parseBjTimeToSec(raw.at ?? raw.atMs ?? raw.atIso)
  const bottles = Array.isArray(raw.bottles)
    ? raw.bottles.map((b) => ({
        id: String(b.id || b._id || ''),
        no: normalizeBottleNo(b.no ?? b.bottle_no ?? b),
        kind: b.kind === 'full' || b.kind === 'empty' ? b.kind : null,
        saleId: b.saleId ? String(b.saleId) : ''
      }))
    : Array.isArray(raw.nos)
      ? raw.nos.map((no) => ({ id: '', no: normalizeBottleNo(no), kind: null, saleId: '' }))
      : []

  return {
    id: String(raw.id || raw._id || `rev-${rev}`),
    rev,
    direction,
    opLabel:
      direction === 'sale_reversal'
        ? `冲正(${OP_LABELS[raw.reversalOfDirection] || raw.reversalOfDirection || '销售'})`
        : OP_LABELS[direction] || String(raw.direction || raw.op || '未知'),
    ...(raw.projection ? { projection: raw.projection } : {}),
    atMs,
    atSec,
    atIso: atSec != null ? secToBjIso(atSec) : '',
    operator: String(raw.operator || ''),
    saleId: String(raw.saleId || ''),
    pairedSale: Boolean(raw.pairedSale), fieldNote: raw.fieldNote || '',
    customerName: String(raw.customerName || ''),
    saleDate: String(raw.saleDate || ''),
    saleSource: String(raw.saleSource || ''),
    reversalOfDirection: raw.reversalOfDirection || '',
    reversedBatchId: raw.reversedBatchId || '',
    bottles
  }
}

/**
 * 判断批次是否为跨日补录或电脑端补记账务（非现场实时行车作业）：
 * - 关联销售单业务日期 saleDate 早于记账日期 atIso（如今天补录昨天销售单）
 * - operator 显式含早于记账日的日期（如 "2026-12-25补记装车出库（superadmin）"）
 * - operator 含 "补录"、"补记"、"电脑端补录" 等电脑后台补账标记
 */
function classifyBackfillBatch(batch) {
  if (batch.projection?.estimated) return { isBackfill: false, businessDate: batch.projection.date }
  const op = String(batch?.operator || '').trim()
  const atDay = String(batch?.atIso || '').slice(0, 10)
  const saleDate = String(batch?.saleDate || '').slice(0, 10)

  if (saleDate && atDay && /^\d{4}-\d{2}-\d{2}$/.test(saleDate) && saleDate < atDay) {
    return {
      isBackfill: true,
      businessDate: saleDate,
      reason: `补录 ${saleDate} 业务单据`
    }
  }

  const dateInOp = (op.match(/(\d{4}-\d{2}-\d{2})/) || [])[1] || ''
  if (dateInOp && atDay && dateInOp < atDay) {
    return {
      isBackfill: true,
      businessDate: dateInOp,
      reason: op
    }
  }

  if (/补录|补记|电脑端/.test(op)) {
    return {
      isBackfill: true,
      businessDate: dateInOp || saleDate || '',
      reason: op
    }
  }

  return { isBackfill: false, businessDate: saleDate || atDay, reason: '' }
}

function normalizeDirection(value) {
  const s = String(value || '').trim()
  if (s === 'load' || s === '装车') return 'load'
  if (s === 'unload' || s === '卸车') return 'unload'
  if (s === 'sale_out' || s === '销售出瓶' || s === '销售出库') return 'sale_out'
  if (s === 'sale_back' || s === '销售回瓶') return 'sale_back'
  if (s === 'sale_reversal' || s === '销售撤销冲正') return 'sale_reversal'
  if (s === 'claim_release' || s === '库存更正') return 'claim_release'
  return s || 'unknown'
}

/**
 * 判断批次语义：是增加车存（add）还是减少车存（remove），以及默认重空属性。
 */
function batchEffect(batch) {
  if (batch.direction === 'load') {
    return { effect: 'add', defaultKind: 'full', special: false }
  }
  if (batch.direction === 'sale_back') {
    return { effect: 'add', defaultKind: 'empty', special: false }
  }
  if (batch.direction === 'sale_out') {
    return { effect: 'remove', defaultKind: 'full', special: false }
  }
  if (batch.direction === 'unload') {
    return { effect: 'remove', defaultKind: null, special: false }
  }
  if (batch.direction === 'sale_reversal') {
    if (batch.reversalOfDirection === 'sale_out') {
      return { effect: 'add', defaultKind: 'full', special: true, specialReason: '销售出瓶撤销冲正' }
    }
    if (batch.reversalOfDirection === 'sale_back') {
      return { effect: 'remove', defaultKind: 'empty', special: true, specialReason: '销售回瓶撤销冲正' }
    }
    return { effect: 'unknown', defaultKind: null, special: true, specialReason: '未识别的销售冲正方向' }
  }
  if (batch.direction === 'claim_release') {
    return { effect: 'remove', defaultKind: null, special: true, specialReason: '库存更正调整' }
  }
  return { effect: 'unknown', defaultKind: null, special: true, specialReason: `未识别的流水类型(${batch.direction})` }
}

/**
 * 将当前车存 head 标准化为 Map<bottleNo, 'full'|'empty'>
 */
function normalizeHeadStock(head) {
  const map = new Map()
  const warnings = []
  if (Array.isArray(head.bottles)) {
    for (const b of head.bottles) {
      const no = normalizeBottleNo(b.no ?? b.bottle_no ?? b)
      if (!no) continue
      const kind = b.kind === 'empty' ? 'empty' : 'full'
      if (map.has(no)) warnings.push(`当前车存存在重复瓶号 ${no}`)
      map.set(no, kind)
    }
  } else {
    for (const no of head.full || []) {
      const n = normalizeBottleNo(no)
      if (n) map.set(n, 'full')
    }
    for (const no of head.empty || []) {
      const n = normalizeBottleNo(no)
      if (n) {
        if (map.has(n)) warnings.push(`当前车存同时将 ${n} 记为重瓶与空瓶`)
        map.set(n, 'empty')
      }
    }
  }
  return { map, warnings }
}

function mapToSnapshot(plate, stockMap, meta = {}) {
  const full = []
  const empty = []
  const unknown = []
  for (const [no, kind] of stockMap.entries()) {
    if (kind === 'full') full.push(no)
    else if (kind === 'empty') empty.push(no)
    else unknown.push(no)
  }
  const sortNo = (a, b) => a.localeCompare(b, 'zh-CN', { numeric: true })
  full.sort(sortNo)
  empty.sort(sortNo)
  unknown.sort(sortNo)
  return {
    plate: normalizePlate(plate),
    full,
    empty,
    unknown,
    ...meta
  }
}

/**
 * 倒推还原单车在指定北京秒 atSec 时刻的车存快照（含该秒内全部已生效批次）。
 *
 * @param {Object} head - { plate, revision?, bottles? | full/empty?, warning?, missingLoads? }
 * @param {Array} rawEventsDesc - 按 revision 降序排列的批次列表
 * @param {number|string} at - 目标时刻（秒或北京时间字符串）
 * @param {Object} options - { completeHistory?: boolean, nowSec?: number }
 * @returns {{
 *   done: boolean,           // 若为 false 表示仍需向更早拉取流水
 *   reliable: boolean,       // false 表示存在断档、未知重空或特殊调整，不能当作确定零值
 *   plate: string,
 *   atSec: number,
 *   atIso: string,
 *   full: string[],
 *   empty: string[],
 *   unknown: string[],
 *   warnings: string[],
 *   issues: string[],
 *   hasUnknownKind: boolean
 * }}
 */
function reconstructSnapshotAt(head, rawEventsDesc, at, options = {}) {
  const plate = normalizePlate(head.plate)
  const atSec = parseBjTimeToSec(at)
  const completeHistory = Boolean(options.completeHistory)
  const nowSec = options.nowSec != null ? parseBjTimeToSec(options.nowSec) : Math.floor(Date.now() / 1000)

  if (atSec == null) {
    throw new Error('无效的目标时刻')
  }

  const { map: stock, warnings: headWarnings } = normalizeHeadStock(head)
  const warnings = [...headWarnings]
  const issues = []
  if (head.warning || (Array.isArray(head.missingLoads) && head.missingLoads.length > 0)) {
    warnings.push(`存在 ${Array.isArray(head.missingLoads) ? head.missingLoads.length : ''} 笔漏扫/补录提醒，历史车存需复核`.replace(/\s+/g, ' '))
  }

  const events = rawEventsDesc.map(normalizeBatch).sort((a, b) => b.rev - a.rev)

  // 如果 head 有 revision 且事件非空，校验首条批次是否衔接最新 revision
  if (head.revision != null && head.revision > 0) {
    if (!events.length) {
      if (completeHistory) {
        issues.push(`最新版本号为 #${head.revision}，但未读取到任何流水`)
        return mapToSnapshot(plate, stock, {
          done: true,
          reliable: false,
          atSec,
          atIso: secToBjIso(atSec),
          warnings,
          issues,
          hasUnknownKind: false
        })
      }
      return { done: false, plate, atSec, atIso: secToBjIso(atSec) }
    }
    if (events[0].rev !== Number(head.revision)) {
      issues.push(`流水顶部版本号 #${events[0].rev} 与当前车存版本 #${head.revision} 不一致`)
    }
  }

  let prior = null
  const hasUnknown = () => {
    for (const k of stock.values()) if (k === 'unknown') return true
    return false
  }

  for (const ev of events) {
    if (!Number.isSafeInteger(ev.rev) || ev.rev < 1 || ev.atSec == null) {
      issues.push(`批次 #${ev.rev || '?'} 元数据或时间缺失`)
      continue
    }
    if (prior) {
      if (prior.rev !== ev.rev + 1) {
        issues.push(`第 #${prior.rev} 单与 #${ev.rev} 单之间存在流水断缺`)
      }
      if (prior.atSec < ev.atSec) {
        warnings.push(`第 #${prior.rev} 单(${prior.atIso})早于前序 #${ev.rev} 单(${ev.atIso})，已按版本号顺序还原`)
      }
    }
    prior = ev

    if (nowSec != null && ev.atSec > nowSec + 120) {
      warnings.push(`第 #${ev.rev} 单时间(${ev.atIso})晚于当前时钟，请核对系统时间`)
    }

    // 当遍历到 <= atSec 且没有待回溯确定重空的 unknown 瓶时，即可收束完成！
    if (ev.atSec <= atSec && !hasUnknown()) {
      return mapToSnapshot(plate, stock, {
        done: true,
        reliable: issues.length === 0,
        atSec,
        atIso: secToBjIso(atSec),
        warnings,
        issues,
        hasUnknownKind: false
      })
    }

    const eff = batchEffect(ev)
    if (eff.special && ev.atSec > atSec) {
      warnings.push(`第 #${ev.rev} 单(${ev.atIso.slice(11)})为${eff.specialReason}`)
    }
    if (eff.effect === 'unknown') {
      issues.push(`第 #${ev.rev} 单(${ev.direction})无法可靠还原`)
      continue
    }

    const isAdd = eff.effect === 'add'
    for (const b of ev.bottles) {
      if (!b.no) continue
      const itemKind = b.kind || eff.defaultKind || 'unknown'
      if (ev.atSec > atSec) {
        // 撤销发生在目标时刻之后的事件
        if (isAdd) {
          if (!stock.has(b.no)) {
            issues.push(`第 #${ev.rev} 单(${ev.opLabel})瓶号 ${b.no} 与后续车存不配对`)
          } else {
            const cur = stock.get(b.no)
            if (cur !== 'unknown' && itemKind !== 'unknown' && cur !== itemKind) {
              warnings.push(`第 #${ev.rev} 单瓶号 ${b.no} 重空属性(${itemKind})与车存(${cur})存在差异`)
            }
            stock.delete(b.no)
          }
        } else {
          if (stock.has(b.no)) {
            issues.push(`第 #${ev.rev} 单(${ev.opLabel})瓶号 ${b.no} 撤销移除时已在车存中`)
          }
          stock.set(b.no, itemKind)
        }
      } else if (stock.get(b.no) === 'unknown') {
        // 目标时刻之前或同秒：仅用于确认此前被撤销卸车的瓶子的真实重空属性
        if (isAdd && itemKind !== 'unknown') {
          stock.set(b.no, itemKind)
        } else if (!isAdd && itemKind !== 'unknown') {
          stock.set(b.no, itemKind)
        } else if (!isAdd) {
          issues.push(`瓶号 ${b.no} 在 #${ev.rev} 单前缺少对应的装车或回瓶记录，无法确认重空属性`)
        }
      }
    }
  }

  // 扫描完当前已拉取的所有批次
  if (prior && prior.atSec <= atSec && !hasUnknown()) {
    return mapToSnapshot(plate, stock, {
      done: true,
      reliable: issues.length === 0,
      atSec,
      atIso: secToBjIso(atSec),
      warnings,
      issues,
      hasUnknownKind: false
    })
  }

  if (!completeHistory) {
    return { done: false, plate, atSec, atIso: secToBjIso(atSec) }
  }

  if (prior && prior.rev !== 1) {
    issues.push(`最早只读到第 #${prior.rev} 单，缺少更早历史流水`)
  }
  if (hasUnknown()) {
    issues.push('存在卸车记录无法回溯确定重空属性')
  }
  if ((!prior || atSec < prior.atSec) && stock.size > 0) {
    issues.push(`首笔流水(${prior ? prior.atIso : '无'})之前仍有 ${stock.size} 只瓶归属不明，不能视作零库存`)
  }

  return mapToSnapshot(plate, stock, {
    done: true,
    reliable: issues.length === 0 && !hasUnknown(),
    atSec,
    atIso: secToBjIso(atSec),
    warnings,
    issues,
    hasUnknownKind: hasUnknown()
  })
}

/**
 * 构建单车在 [startSec, endSec] 内的按秒聚合车存状态时间轴。
 * 同秒多条流水按 revision 升序依次生效，合并为该秒的一条最终状态；
 * 任一时刻通过二分查找获得确定一致结果（前进、后退、随机跳转完全一致）。
 */
function buildTimelineStates(startSnapshot, rawEventsInRange, startSec, endSec) {
  const stock = new Map([
    ...(startSnapshot.full || []).map((n) => [normalizeBottleNo(n), 'full']),
    ...(startSnapshot.empty || []).map((n) => [normalizeBottleNo(n), 'empty']),
    ...(startSnapshot.unknown || []).map((n) => [normalizeBottleNo(n), 'unknown'])
  ])

  const eventsAsc = rawEventsInRange
    .map(normalizeBatch)
    .filter((e) => e.atSec != null && e.atSec > startSec && e.atSec <= endSec)
    .sort((a, b) => a.rev - b.rev)

  const states = []
  const warnings = [...(startSnapshot.warnings || [])]
  const issues = [...(startSnapshot.issues || [])]

  function saveState(tSec, lastRev, batchIds) {
    const snap = mapToSnapshot(startSnapshot.plate, stock)
    const entry = {
      t: tSec,
      atIso: secToBjIso(tSec),
      lastRev,
      full: snap.full,
      empty: snap.empty,
      unknown: snap.unknown,
      batchIds
    }
    if (states.length && states[states.length - 1].t === tSec) {
      entry.batchIds = [...states[states.length - 1].batchIds, ...batchIds]
      states[states.length - 1] = entry
    } else {
      states.push(entry)
    }
  }

  saveState(startSec, null, [])

  const projected = eventsAsc.some(e => e.projection?.estimated)
  if (projected) eventsAsc.sort((a, b) => a.atSec - b.atSec || a.rev - b.rev)
  let prevRev = null
  for (const ev of eventsAsc) {
    // 还原后的业务顺序与记账版本顺序不同，版本连续性已由原历史回溯校验。
    if (!projected && prevRev != null && ev.rev !== prevRev + 1) {
      issues.push(`时段内流水 #${prevRev} -> #${ev.rev} 不连续`)
    }
    prevRev = ev.rev

    const eff = batchEffect(ev)
    if (eff.special) {
      warnings.push(`${ev.atIso.slice(11)} #${ev.rev} 为${eff.specialReason}`)
    }
    if (eff.effect === 'unknown') {
      issues.push(`#${ev.rev} 未识别流水类型(${ev.direction})`)
      continue
    }

    const isAdd = eff.effect === 'add'
    for (const b of ev.bottles) {
      if (!b.no) continue
      const itemKind = b.kind || eff.defaultKind || 'unknown'
      if (isAdd) {
        if (stock.has(b.no)) {
          issues.push(`#${ev.rev} ${ev.opLabel} 瓶号 ${b.no} 已在车存中`)
        }
        stock.set(b.no, itemKind)
      } else {
        if (!stock.has(b.no)) {
          issues.push(`#${ev.rev} ${ev.opLabel} 瓶号 ${b.no} 不在当前车存中`)
        } else if (ev.direction === 'sale_out' && stock.get(b.no) === 'empty' && b.kind !== 'empty') {
          warnings.push(`#${ev.rev} 销售出瓶 ${b.no} 在车存中被记为空瓶`)
        }
        stock.delete(b.no)
      }
    }

    // 处理极少数时间倒置：保证 states 按 t 非递减
    const effectiveT = Math.max(ev.atSec, states[states.length - 1].t)
    saveState(effectiveT, ev.rev, [ev.id])
  }

  return {
    plate: normalizePlate(startSnapshot.plate),
    reliable: Boolean(startSnapshot.reliable) && issues.length === 0,
    states,
    events: eventsAsc,
    warnings,
    issues
  }
}

function getStateAt(states, tSec) {
  if (!Array.isArray(states) || !states.length) return null
  const idx = binarySearchAtOrBefore(states, tSec, (s) => s.t)
  if (idx < 0) return null
  return states[idx]
}

/**
 * 在多车同步回放时间轴的全部关键变动秒上校验跨车重复瓶号。
 */
function checkCrossVehicleDuplicates(carTimelines, startSec, endSec) {
  const stopSet = new Set([startSec, endSec])
  for (const car of carTimelines) {
    for (const st of car.states || []) stopSet.add(st.t)
  }
  const stops = [...stopSet].sort((a, b) => a - b)
  const seenKeys = new Set()
  const conflicts = []
  for (const t of stops) {
    const owners = new Map()
    for (const car of carTimelines) {
      const st = getStateAt(car.states, t)
      if (!st) continue
      for (const no of [...st.full, ...st.empty, ...st.unknown]) {
        if (owners.has(no)) {
          const pair = [owners.get(no), car.plate].sort()
          const key = `${no}|${pair.join('|')}`
          if (!seenKeys.has(key)) {
            seenKeys.add(key)
            conflicts.push({
              t,
              atDisplay: secToBjDisplay(t),
              bottleNo: no,
              plates: pair
            })
          }
        } else {
          owners.set(no, car.plate)
        }
      }
    }
  }
  return conflicts
}

/**
 * 反向追溯单瓶在五辆车上的所有随车区间（上车秒包含、离车秒排除）。
 * @param {Array<{ plate, bottles?, full?, empty?, history: Array, completeHistory?: boolean }>} vehicleBoards
 * @param {string} bottleNo
 * @param {Object} options - { nowSec?: number }
 */
function matchBottleTrips(vehicleBoards, bottleNo, options = {}) {
  const no = normalizeBottleNo(bottleNo)
  const nowSec = options.nowSec != null ? parseBjTimeToSec(options.nowSec) : Math.floor(Date.now() / 1000)
  const trips = []
  const warnings = []
  const issues = []

  for (const board of vehicleBoards) {
    const plate = normalizePlate(board.plate)
    const { map: currentStock } = normalizeHeadStock(board)
    let aboard = currentStock.has(no)
    const currentKind = currentStock.get(no) || null
    const eventsDesc = (board.history || []).map(normalizeBatch).sort((a, b) => b.rev - a.rev)

    let exitEvent = null
    let exitBottle = null
    let prior = null

    for (const ev of eventsDesc) {
      if (prior && prior.rev !== ev.rev + 1) {
        issues.push(`${plate} 流水 #${prior.rev} 与 #${ev.rev} 之间断缺`)
      }
      prior = ev
      const hit = ev.bottles.find((b) => b.no === no)
      if (!hit) continue

      const eff = batchEffect(ev)
      if (eff.effect === 'unknown') {
        issues.push(`${plate} #${ev.rev} 存在未识别流水类型(${ev.direction})，该段随车区间待核`)
        continue
      }
      if (eff.special) {
        warnings.push(`${plate} #${ev.rev} 涉及${eff.specialReason}`)
      }

      const isAdd = eff.effect === 'add'
      const kind = hit.kind || eff.defaultKind || 'unknown'

      if (isAdd !== aboard) {
        issues.push(`${plate} #${ev.rev}(${ev.opLabel} ${ev.atIso}) 进出不配对`)
      }

      if (isAdd) {
        if (exitEvent?.direction === 'sale_out' && kind === 'empty' && exitBottle?.kind !== 'empty') {
          warnings.push(`${plate} #${ev.rev} 空瓶后续发生销售出瓶 #${exitEvent.rev}，需核对`)
        }
        if (!exitEvent && currentKind && kind !== 'unknown' && currentKind !== kind) {
          warnings.push(`${plate} 当前车存重空(${currentKind})与上车记录 #${ev.rev}(${kind})不一致`)
        }
        const finishSec = exitEvent ? exitEvent.atSec : nowSec
        trips.push({
          plate,
          bottleNo: no,
          kind: kind !== 'unknown' ? kind : exitBottle?.kind || currentKind || 'unknown',
          startSec: ev.atSec,
          startIso: ev.atIso,
          endSec: exitEvent ? exitEvent.atSec : null,
          endIso: exitEvent ? exitEvent.atIso : null,
          effectiveEndSec: finishSec,
          effectiveEndIso: secToBjIso(finishSec),
          entryDirection: ev.direction,
          entryOp: ev.opLabel,
          entryRev: ev.rev,
          entryOperator: ev.operator || '',
          entryBatchId: ev.id,
          entryReversalOfDirection: ev.reversalOfDirection || '',
          entryReversedBatchId: ev.reversedBatchId || '',
          projection: ev.projection || exitEvent?.projection,
          entrySaleId: hit.saleId || ev.saleId || '',
          exitDirection: exitEvent ? exitEvent.direction : null,
          exitOp: exitEvent ? exitEvent.opLabel : '仍在车上',
          exitRev: exitEvent ? exitEvent.rev : null,
          exitOperator: exitEvent ? exitEvent.operator || '' : '',
          exitBatchId: exitEvent ? exitEvent.id : '',
          exitSaleId: exitBottle?.saleId || exitEvent?.saleId || '',
          open: !exitEvent,
          instantaneous: Boolean(exitEvent && ev.atSec === exitEvent.atSec)
        })
        exitEvent = null
        exitBottle = null
        aboard = false
      } else {
        exitEvent = ev
        exitBottle = hit
        aboard = true
      }
    }

    if (aboard) {
      const msg = board.completeHistory
        ? `${plate} 缺少该瓶的上车时间记录，无法确认完整随车区间`
        : `${plate} 在已读取的历史范围内未找到该瓶的上车记录（更早流水尚未读完）`
      warnings.push(msg)
      // 保留半开区间以便前端明确提示，但不伪造上车时刻
      if (exitEvent) {
        trips.push({
          plate,
          bottleNo: no,
          kind: exitBottle?.kind || 'unknown',
          startSec: null,
          startIso: null,
          endSec: exitEvent.atSec,
          endIso: exitEvent.atIso,
          effectiveEndSec: exitEvent.atSec,
          effectiveEndIso: exitEvent.atIso,
          entryDirection: null,
          entryOp: '未知上车时间',
          entryRev: null,
          entrySaleId: '',
          exitDirection: exitEvent.direction,
          exitOp: exitEvent.opLabel,
          exitRev: exitEvent.rev,
          exitSaleId: exitBottle?.saleId || exitEvent?.saleId || '',
          open: false,
          incomplete: true,
          instantaneous: false
        })
      }
    }
  }

  // 按时间降序排序（最新在前）
  trips.sort((a, b) => (b.startSec ?? b.effectiveEndSec ?? 0) - (a.startSec ?? a.effectiveEndSec ?? 0) || (b.effectiveEndSec ?? 0) - (a.effectiveEndSec ?? 0))

  // 校验跨车时间重叠（上车秒包含，离车秒排除 => 若前一段 finish > 后一段 start 则重叠）
  const completeTrips = trips.filter((t) => t.startSec != null && t.effectiveEndSec != null)
  const overlaps = []
  for (let i = 1; i < completeTrips.length; i += 1) {
    const newer = completeTrips[i - 1]
    const older = completeTrips[i]
    if (older.effectiveEndSec > newer.startSec) {
      overlaps.push({
        bottleNo: no,
        olderPlate: older.plate,
        newerPlate: newer.plate,
        olderRange: [older.startIso, older.effectiveEndIso],
        newerRange: [newer.startIso, newer.effectiveEndIso]
      })
      issues.push(`跨车随车区间重叠：${older.plate}(截至 ${older.effectiveEndIso}) 与 ${newer.plate}(始于 ${newer.startIso})`)
    }
  }

  return {
    bottleNo: no,
    trips,
    overlaps,
    warnings,
    issues
  }
}

module.exports = {
  OP_LABELS,
  normalizeBatch,
  normalizeDirection,
  classifyBackfillBatch,
  reconstructSnapshotAt,
  buildTimelineStates,
  getStateAt,
  checkCrossVehicleDuplicates,
  matchBottleTrips
}
