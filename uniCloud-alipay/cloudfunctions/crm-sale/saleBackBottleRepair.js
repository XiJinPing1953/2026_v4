'use strict'

const crypto = require('crypto')

const AUDIT_ACTION = 'sale_back_bottle_repair_v1'
const REPAIR_PAGE_PATH = '/pages/sale/back-bottle-repair'

function text(value) {
	return value == null ? '' : String(value).trim()
}

function normNo(value) {
	return text(value).toUpperCase().replace(/\s+/g, '')
}

function toNum(value, fallback = 0) {
	if (value === '' || value == null || typeof value === 'boolean') return fallback
	const n = Number(value)
	return Number.isFinite(n) ? n : fallback
}

function round3(value) {
	return Math.round(toNum(value, 0) * 1000) / 1000
}

function first(res) {
	return (Array.isArray(res?.data) ? res.data[0] : res?.data) || null
}

function rowsOf(res) {
	return Array.isArray(res?.data) ? res.data : []
}

function stable(value) {
	if (Array.isArray(value)) return value.map(stable)
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.keys(value).sort().map((k) => [k, stable(value[k])]))
	}
	return value
}

function sha256(value) {
	return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex')
}

function hash32(value) {
	return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 32)
}

function saleRefId(bottleNo, saleId) {
	return `${hash32(bottleNo)}_${saleId}`
}

function auditLogId(operationId) {
	return `sale_repair_${hash32(`${AUDIT_ACTION}:${operationId}`)}`
}

function bottleNoCond(command, bottleNo) {
	const clean = normNo(bottleNo)
	if (/^\d+$/.test(clean) && command && typeof command.in === 'function') {
		return command.in([clean, Number(clean)])
	}
	return clean
}

function validOperationId(value) {
	return typeof value === 'string' && /^[a-zA-Z0-9_-]{12,100}$/.test(value)
}

function canUseRepairTool(user, acl, action) {
	if (!user || user.is_active === false) return false
	if (user.role === 'pda_operator' || user.role_template === 'pda_operator') return false
	if (acl && typeof acl.isSafetyInspector === 'function' && acl.isSafetyInspector(user)) return false
	if (acl && typeof acl.isSuperAdmin === 'function' && acl.isSuperAdmin(user)) return true
	if (acl && typeof acl.hasPagePermission === 'function') {
		return Boolean(acl.hasPagePermission(user, REPAIR_PAGE_PATH, action))
	}
	return false
}

async function resolveUniqueBottle(database, command, bottleNo) {
	const clean = normNo(bottleNo)
	if (!clean) return { ok: false, msg: '瓶号不能为空', bottle: null }
	const list = rowsOf(await database.collection('crm_bottles').where({ bottle_no: bottleNoCond(command, clean) }).limit(2).get())
	if (list.length === 0) return { ok: false, msg: `钢瓶 ${clean} 档案不存在`, bottle: null }
	if (list.length > 1) return { ok: false, msg: `钢瓶 ${clean} 存在重复档案，请先合并后再修复`, bottle: null }
	const bottle = list[0]
	if (bottle.is_active === false) return { ok: false, msg: `钢瓶 ${clean} 当前已停用，请先启用后再修复`, bottle: null }
	return { ok: true, msg: '', bottle }
}

async function safeGetDoc(database, collectionName, id) {
	if (!id) return null
	try {
		return first(await database.collection(collectionName).doc(id).get())
	} catch (_) {
		return null
	}
}

function isMissingCollectionError(err) {
	const msg = String(err?.message || err || '').toLowerCase()
	return msg.includes('not found') || msg.includes('not exist') || msg.includes('doesn\'t exist') || msg.includes('不存在')
}

async function strictWhereGet(database, collectionName, where, { orderBy = null, limit = 50 } = {}) {
	let query = database.collection(collectionName).where(where)
	if (orderBy) query = query.orderBy(orderBy.field, orderBy.order || 'desc')
	if (limit) query = query.limit(limit)
	return rowsOf(await query.get())
}

async function safeWhereGet(database, collectionName, where, options = {}) {
	try {
		return await strictWhereGet(database, collectionName, where, options)
	} catch (err) {
		if (isMissingCollectionError(err)) return []
		throw err
	}
}

async function inspectRepairContext(database, command, {
	recordId,
	oldBottleNo,
	newBottleNo,
	webSaleGuard = null,
	mobileSaleGuard = null,
	isHiddenSale = null
}) {
	const saleId = text(recordId)
	const oldNo = normNo(oldBottleNo)
	const newNo = normNo(newBottleNo)
	const issues = []

	if (!saleId) issues.push('缺少销售单 ID')
	if (!oldNo) issues.push('请输入原回瓶号')
	if (!newNo) issues.push('请输入更正后的新回瓶号')
	if (oldNo && newNo && oldNo === newNo) issues.push('原回瓶号与新回瓶号不能相同')

	const rawSale = saleId ? await safeGetDoc(database, 'crm_sale_records', saleId) : null
	const hidden = rawSale && isHiddenSale ? Boolean(await isHiddenSale(rawSale)) : false
	const sale = hidden ? null : rawSale
	if (saleId && !sale) issues.push('未找到对应销售单')
	if (sale && sale.biz_mode !== 'bottle') issues.push('仅支持瓶装模式销售单的回瓶替换修复')

	if (sale && webSaleGuard) {
		try {
			await webSaleGuard(sale)
		} catch (err) {
			issues.push(err?.message || '本单关联处理尚未完成，暂不能修复')
		}
	}
	if (sale && mobileSaleGuard) {
		const mGuard = await mobileSaleGuard(sale)
		if (mGuard) issues.push(mGuard.msg || '原手机销售请求仍在执行，暂不能修复')
	}

	const outItems = Array.isArray(sale?.out_items) ? sale.out_items : []
	const backItems = Array.isArray(sale?.back_items) ? sale.back_items : []
	const oldBackRows = oldNo ? backItems.filter((row) => normNo(row?.bottle_no) === oldNo) : []
	const newBackRows = newNo ? backItems.filter((row) => normNo(row?.bottle_no) === newNo) : []
	const newOutRows = newNo ? outItems.filter((row) => normNo(row?.bottle_no) === newNo) : []

	if (sale) {
		if (oldBackRows.length === 0) issues.push(`本单回瓶明细中未找到 ${oldNo}`)
		if (oldBackRows.length > 1) issues.push(`本单回瓶明细中 ${oldNo} 重复出现 ${oldBackRows.length} 次，暂不支持直接替换`)
		if (newBackRows.length > 0) issues.push(`本单回瓶明细中已存在 ${newNo}，不能重复替换`)
		if (newOutRows.length > 0) issues.push(`本单出瓶明细中已存在 ${newNo}，同单不能既出又回`)
	}

	const [oldResolved, newResolved] = await Promise.all([
		oldNo ? resolveUniqueBottle(database, command, oldNo) : Promise.resolve({ ok: false, msg: '', bottle: null }),
		newNo ? resolveUniqueBottle(database, command, newNo) : Promise.resolve({ ok: false, msg: '', bottle: null })
	])
	if (oldNo && !oldResolved.ok && oldResolved.msg) issues.push(oldResolved.msg)
	if (newNo && !newResolved.ok && newResolved.msg) issues.push(newResolved.msg)

	const oldBottle = oldResolved.bottle
	const newBottle = newResolved.bottle
	const oldId = text(oldBottle?._id)
	const newId = text(newBottle?._id)
	const vehicleId = text(sale?.vehicle_id)
	const saleDate = text(sale?.date).slice(0, 10)
	const saleCreatedAt = toNum(sale?.created_at, 0)
	const oldCond = oldNo ? bottleNoCond(command, oldNo) : ''
	const newCond = newNo ? bottleNoCond(command, newNo) : ''

	const [
		movesOldOnSale,
		movesNewOnSale,
		refsOldOnSale,
		refsNewOnSale,
		laterFillsOld,
		laterFillsNew,
		allMovesOld,
		allMovesNew,
		saleCargoBatches,
		vehHead,
		claimOld,
		claimNew,
		cycleHeadOld,
		cycleHeadNew,
		cyclesOld
	] = sale && oldBottle && newBottle ? await Promise.all([
		strictWhereGet(database, 'crm_bottle_movements', { source_id: saleId, bottle_no: oldCond }, { limit: 20 }),
		strictWhereGet(database, 'crm_bottle_movements', { source_id: saleId, bottle_no: newCond }, { limit: 20 }),
		strictWhereGet(database, 'crm_sale_bottle_refs', { sale_id: saleId, bottle_no: oldCond }, { limit: 20 }),
		strictWhereGet(database, 'crm_sale_bottle_refs', { sale_id: saleId, bottle_no: newCond }, { limit: 20 }),
		saleDate ? strictWhereGet(database, 'crm_fillings', { bottle_no: oldCond, date: command.gt(saleDate) }, { limit: 5 }) : Promise.resolve([]),
		saleDate ? strictWhereGet(database, 'crm_fillings', { bottle_no: newCond, date: command.gt(saleDate) }, { limit: 5 }) : Promise.resolve([]),
		strictWhereGet(database, 'crm_bottle_movements', { bottle_no: oldCond }, { orderBy: { field: 'date', order: 'desc' }, limit: 20 }),
		strictWhereGet(database, 'crm_bottle_movements', { bottle_no: newCond }, { orderBy: { field: 'date', order: 'desc' }, limit: 20 }),
		safeWhereGet(database, 'crm_vehicle_cargo_batches', { saleId }, { limit: 20 }),
		vehicleId ? safeGetDoc(database, 'crm_vehicle_cargo_heads', vehicleId) : Promise.resolve(null),
		safeGetDoc(database, 'crm_vehicle_cargo_bottles', oldId),
		safeGetDoc(database, 'crm_vehicle_cargo_bottles', newId),
		safeWhereGet(database, 'crm_bottle_cycle_heads', { bottle_id: oldId }, { limit: 5 }),
		safeWhereGet(database, 'crm_bottle_cycle_heads', { bottle_id: newId }, { limit: 5 }),
		safeWhereGet(database, 'crm_bottle_cycles', { bottle_id: oldId }, { limit: 20 })
	]) : [[], [], [], [], [], [], [], [], [], null, null, null, [], [], []]

	if (laterFillsOld.length > 0) {
		issues.push(`${oldNo} 在本单日期(${saleDate})之后已有新的充装记录(${laterFillsOld[0].date})，不能直接替换`)
	}
	if (laterFillsNew.length > 0) {
		issues.push(`${newNo} 在本单日期(${saleDate})之后已有新的充装记录(${laterFillsNew[0].date})，不能直接替换`)
	}

	const laterMovesOld = allMovesOld.filter((m) => text(m.source_id) !== saleId && (text(m.date) > saleDate || (text(m.date) === saleDate && toNum(m.created_at, 0) > saleCreatedAt)))
	const laterMovesNew = allMovesNew.filter((m) => text(m.source_id) !== saleId && (text(m.date) > saleDate || (text(m.date) === saleDate && toNum(m.created_at, 0) > saleCreatedAt)))
	if (laterMovesOld.length > 0) {
		issues.push(`${oldNo} 在本单之后已有新的流转记录(${laterMovesOld[0].date} ${laterMovesOld[0].type})，不能直接替换`)
	}
	if (laterMovesNew.length > 0) {
		issues.push(`${newNo} 在本单之后已有新的流转记录(${laterMovesNew[0].date} ${laterMovesNew[0].type})，不能直接替换`)
	}

	if (claimNew && text(claimNew.vehicleId) && text(claimNew.vehicleId) !== vehicleId) {
		issues.push(`${newNo} 当前仍在其他车辆占用中，不能直接替换`)
	}
	if (claimOld && text(claimOld.vehicleId) && text(claimOld.vehicleId) !== vehicleId) {
		issues.push(`${oldNo} 当前已被其他车辆占用，不能直接替换`)
	}

	// 定位本单关联车辆批次：先按 saleId 精确查本单 sale_back 批次，再按 revision > saleBackMinRev 精确查后续 unload 空瓶批次（不受最近 50 笔窗口限制）
	const saleBackBatches = saleCargoBatches.filter((b) =>
		(b.bottles || []).some((x) => normNo(x?.no) === oldNo || text(x?.id) === oldId)
	)
	const saleBackMinRev = saleBackBatches.length ? Math.min(...saleBackBatches.map((b) => toNum(b.revision, 0))) : 0
	const candidateUnloads = (saleBackBatches.length && vehicleId)
		? await safeWhereGet(
			database,
			'crm_vehicle_cargo_batches',
			{ vehicleId, direction: 'unload', revision: command.gt(saleBackMinRev) },
			{ orderBy: { field: 'revision', order: 'asc' }, limit: 50 }
		)
		: []
	const followUnloadBatches = candidateUnloads.filter((b) =>
		(b.bottles || []).some((x) => normNo(x?.no) === oldNo || text(x?.id) === oldId)
	)
	const touchingCargoBatches = [...saleBackBatches, ...followUnloadBatches]
	const touchingBatchIds = new Set(touchingCargoBatches.map((b) => text(b._id)))

	const vehHeadHasOld = Boolean((vehHead?.bottles || []).some((x) => normNo(x?.no) === oldNo || text(x?.id) === oldId))

	// 检查原瓶与新瓶闭环状态：避免新瓶已有活跃闭环头表导致档案与闭环双状态分裂
	const oldActiveCycle = cyclesOld.find((c) => c.sale_back?.source_id === saleId) || null
	const oldHeadDoc = cycleHeadOld[0] || null
	const newHeadDoc = cycleHeadNew[0] || null
	if (oldActiveCycle && !oldActiveCycle.sale_out) {
		issues.push(`${oldNo} 的闭环活跃轮次缺少前置出瓶记录，请人工核对闭环后再修复`)
	}
	if (newHeadDoc && newHeadDoc.state && newHeadDoc.state !== 'at_station_unloaded') {
		issues.push(`${newNo} 已有闭环头表且当前状态为「${newHeadDoc.state}」，直接替换会导致瓶档与闭环状态分裂，请先核实闭环状态`)
	}

	// 推导原瓶应还原的归属（默认还原到本单送达客户；若原瓶上一次 out 明确记录了客户则优先取该客户）
	const deliveryCustomerId = text(sale?.delivery_customer_id || sale?.customer_id)
	const deliveryCustomerName = text(sale?.delivery_customer_name || sale?.customer_name)
	const prevOutMoveOld = allMovesOld.find((m) => text(m.source_id) !== saleId && m.type === 'out')
	const restoreCustomerId = text(oldActiveCycle?.sale_out?.delivery_customer_id || prevOutMoveOld?.customer_id || deliveryCustomerId)
	const restoreCustomerName = text(oldActiveCycle?.sale_out?.customer_name || prevOutMoveOld?.customer_name || deliveryCustomerName)

	const oldBackRow = oldBackRows[0] || null
	const oldNet = toNum(oldBackRow?.net, 0)
	const newTare = toNum(newBottle?.tare_weight, toNum(oldBackRow?.tare, 0))
	const newGross = round3(newTare + oldNet)

	const digestSource = {
		sale_id: saleId,
		sale_updated_at: toNum(sale?.updated_at, 0),
		old_bottle: oldBottle ? { _id: oldId, no: oldNo, status: oldBottle.status, customer: oldBottle.current_customer_name || '', updated_at: toNum(oldBottle.updated_at, 0) } : null,
		new_bottle: newBottle ? { _id: newId, no: newNo, status: newBottle.status, customer: newBottle.current_customer_name || '', updated_at: toNum(newBottle.updated_at, 0) } : null,
		moves_old: movesOldOnSale.map((m) => m._id).sort(),
		refs_old: refsOldOnSale.map((r) => r._id).sort(),
		cargo_batches: touchingCargoBatches.map((b) => ({ _id: b._id, revision: b.revision })).sort((a, b) => a.revision - b.revision),
		veh_head_rev: toNum(vehHead?.revision, 0),
		claim_old: claimOld ? { _id: claimOld._id, vehicleId: claimOld.vehicleId } : null,
		old_cycle: oldActiveCycle ? { _id: oldActiveCycle._id, revision: toNum(oldActiveCycle.revision, 0) } : null,
		old_head: oldHeadDoc ? { _id: oldHeadDoc._id, revision: toNum(oldHeadDoc.revision, 0) } : null
	}
	const previewDigest = sha256(digestSource)

	return {
		saleId,
		oldNo,
		newNo,
		sale,
		oldBottle,
		newBottle,
		oldBackRow,
		newRowValues: { bottle_no: newNo, gross: newGross, tare: newTare, net: oldNet },
		movesOldOnSale,
		movesNewOnSale,
		refsOldOnSale,
		refsNewOnSale,
		touchingCargoBatches,
		touchingBatchIds,
		vehHead,
		vehHeadHasOld,
		claimOld,
		claimNew,
		oldActiveCycle,
		oldHeadDoc,
		restoreTarget: {
			status: restoreCustomerId ? 'at_customer' : 'unknown',
			customer_id: restoreCustomerId,
			customer_name: restoreCustomerName
		},
		issues,
		canApply: issues.length === 0,
		previewDigest,
		summary: {
			sale_id: saleId,
			sale_date: saleDate,
			customer_name: deliveryCustomerName,
			car_no: text(sale?.car_no),
			old_bottle_no: oldNo,
			new_bottle_no: newNo,
			old_row: oldBackRow ? { bottle_no: oldBackRow.bottle_no, gross: oldBackRow.gross, tare: oldBackRow.tare, net: oldBackRow.net } : null,
			new_row: { bottle_no: newNo, gross: newGross, tare: newTare, net: oldNet },
			affected_counts: {
				sale_back_rows: oldBackRows.length,
				bottle_movements: movesOldOnSale.length,
				sale_bottle_refs: refsOldOnSale.length,
				vehicle_cargo_batches: touchingCargoBatches.length,
				vehicle_cargo_head: vehHeadHasOld ? 1 : 0,
				vehicle_cargo_claim: claimOld && text(claimOld.vehicleId) === vehicleId ? 1 : 0,
				bottle_archives: oldBottle && newBottle ? 2 : 0,
				bottle_cycle_docs: (oldActiveCycle ? 1 : 0) + (oldActiveCycle && oldHeadDoc ? 1 : 0)
			},
			bottle_transitions: {
				old_bottle: {
					bottle_no: oldNo,
					from: `${oldBottle?.status || '-'}${oldBottle?.current_customer_name ? ` / ${oldBottle.current_customer_name}` : ''}`,
					to: `${restoreCustomerId ? 'at_customer' : 'unknown'}${restoreCustomerName ? ` / ${restoreCustomerName}` : ''}`
				},
				new_bottle: {
					bottle_no: newNo,
					from: `${newBottle?.status || '-'}${newBottle?.current_customer_name ? ` / ${newBottle.current_customer_name}` : ''}`,
					to: 'in_station'
				}
			},
			financial_impact: '无（仅替换回瓶号，保持回瓶净重不变，应收金额、凭证与储罐库存均不变）'
		}
	}
}

async function verifyRepairReadback(database, command, {
	saleId,
	oldNo,
	oldId,
	newNo,
	newId,
	vehicleId,
	touchingBatchIds,
	restoreTarget,
	expectedShouldReceive,
	expectedBackCount,
	expectedMoveCount = 1,
	expectedRefCount = 1,
	expectCycleRestored = false
}) {
	const oldCond = bottleNoCond(command, oldNo)
	const newCond = bottleNoCond(command, newNo)
	const [
		sale,
		oldBottle,
		newBottle,
		movesOld,
		movesNew,
		refsOld,
		refsNew,
		vehHead,
		claimOld,
		oldHeadList
	] = await Promise.all([
		safeGetDoc(database, 'crm_sale_records', saleId),
		safeGetDoc(database, 'crm_bottles', oldId),
		safeGetDoc(database, 'crm_bottles', newId),
		strictWhereGet(database, 'crm_bottle_movements', { source_id: saleId, bottle_no: oldCond }, { limit: 10 }),
		strictWhereGet(database, 'crm_bottle_movements', { source_id: saleId, bottle_no: newCond }, { limit: 10 }),
		strictWhereGet(database, 'crm_sale_bottle_refs', { sale_id: saleId, bottle_no: oldCond }, { limit: 10 }),
		strictWhereGet(database, 'crm_sale_bottle_refs', { sale_id: saleId, bottle_no: newCond }, { limit: 10 }),
		vehicleId ? safeGetDoc(database, 'crm_vehicle_cargo_heads', vehicleId) : Promise.resolve(null),
		safeGetDoc(database, 'crm_vehicle_cargo_bottles', oldId),
		safeWhereGet(database, 'crm_bottle_cycle_heads', { bottle_id: oldId }, { limit: 5 })
	])

	const backNos = (sale?.back_items || []).map((r) => normNo(r?.bottle_no))
	const saleOk = Boolean(
		sale
		&& backNos.includes(newNo)
		&& !backNos.includes(oldNo)
		&& (expectedBackCount == null || backNos.length === expectedBackCount)
		&& (expectedShouldReceive == null || toNum(sale.should_receive, 0) === toNum(expectedShouldReceive, 0))
	)

	const movementsOk = movesOld.length === 0 && movesNew.length >= expectedMoveCount
	const refsOk = refsOld.length === 0 && refsNew.length >= expectedRefCount

	const checkedBatches = []
	for (const batchId of touchingBatchIds) {
		const doc = await safeGetDoc(database, 'crm_vehicle_cargo_batches', batchId)
		if (doc) checkedBatches.push(doc)
	}
	const cargoBatchesClean = checkedBatches.length === touchingBatchIds.size && checkedBatches.every((b) =>
		!(b.bottles || []).some((x) => normNo(x?.no) === oldNo || text(x?.id) === oldId)
		&& (b.bottles || []).some((x) => normNo(x?.no) === newNo || text(x?.id) === newId)
	)
	const headHasOld = Boolean((vehHead?.bottles || []).some((x) => normNo(x?.no) === oldNo || text(x?.id) === oldId))
	const claimHasOld = Boolean(claimOld && text(claimOld.vehicleId) === vehicleId)
	const cargoOk = cargoBatchesClean && !headHasOld && !claimHasOld

	const newBottleOk = Boolean(newBottle && newBottle.status === 'in_station' && !text(newBottle.current_customer_name))
	const oldBottleOk = Boolean(
		oldBottle
		&& oldBottle.status === restoreTarget.status
		&& text(oldBottle.current_customer_name) === text(restoreTarget.customer_name)
	)

	const oldHead = oldHeadList[0] || null
	const cycleOk = !expectCycleRestored || Boolean(
		oldHead
		&& oldHead.state === 'at_customer'
		&& text(oldHead.customer_name) === text(restoreTarget.customer_name)
	)

	const checks = [
		{ key: 'sale_record', label: '销售单回瓶明细', ok: saleOk, detail: saleOk ? `回瓶 ${backNos.length} 瓶，已含 ${newNo}、已移除 ${oldNo}` : '销售单明细回读不一致' },
		{ key: 'bottle_movements', label: '钢瓶流转记录', ok: movementsOk, detail: `${oldNo}: ${movesOld.length} 条，${newNo}: ${movesNew.length} 条` },
		{ key: 'sale_bottle_refs', label: '销售单瓶号索引', ok: refsOk, detail: `${oldNo}: ${refsOld.length} 条，${newNo}: ${refsNew.length} 条` },
		{ key: 'vehicle_cargo', label: '车辆装卸批次与占用', ok: cargoOk, detail: `已核验 ${checkedBatches.length} 笔批次，车头/占用均无 ${oldNo} 残留` },
		{ key: 'new_bottle_archive', label: `${newNo} 档案状态`, ok: newBottleOk, detail: `${newBottle?.status || '-'}${newBottle?.current_customer_name ? ` / ${newBottle.current_customer_name}` : '（在站）'}` },
		{ key: 'old_bottle_archive', label: `${oldNo} 档案状态`, ok: oldBottleOk, detail: `${oldBottle?.status || '-'}${oldBottle?.current_customer_name ? ` / ${oldBottle.current_customer_name}` : ''}` }
	]
	if (expectCycleRestored) {
		checks.push({
			key: 'bottle_cycle',
			label: `${oldNo} 闭环头表`,
			ok: cycleOk,
			detail: `${oldHead?.state || '-'}${oldHead?.customer_name ? ` / ${oldHead.customer_name}` : ''}`
		})
	}

	return {
		all_verified: checks.every((c) => c.ok),
		checked_at: Date.now(),
		checks
	}
}

function createSaleBackBottleRepair({ db, command, acl, webSaleGuard = null, mobileSaleGuard = null, isHiddenSale = null }) {
	async function previewBackBottleRepairV1(user, data = {}) {
		if (!canUseRepairTool(user, acl, 'view')) {
			return { code: 403, msg: '无权使用销售单回瓶修复工具' }
		}
		const recordId = text(data.recordId || data._id || data.id)
		const oldBottleNo = normNo(data.old_bottle_no || data.oldBottleNo)
		const newBottleNo = normNo(data.new_bottle_no || data.newBottleNo)
		const ctx = await inspectRepairContext(db, command, {
			recordId,
			oldBottleNo,
			newBottleNo,
			webSaleGuard,
			mobileSaleGuard,
			isHiddenSale
		})
		const suggestedOpId = `sale_back_repair_${saleIdTail(recordId)}_${oldBottleNo || 'OLD'}_${newBottleNo || 'NEW'}_${Date.now().toString(36)}`.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)
		return {
			code: 0,
			msg: ctx.canApply ? '核查通过，可执行原子修正' : '核查发现阻断项，请先确认',
			data: {
				can_apply: ctx.canApply,
				issues: ctx.issues,
				preview_digest: ctx.previewDigest,
				suggested_operation_id: suggestedOpId,
				summary: ctx.summary
			}
		}
	}

	async function buildIdempotentResult(existing, { recordId, oldBottleNo, newBottleNo, operationId, paramsDigest }) {
		if (text(existing.detail?.params_digest) !== paramsDigest) {
			return { code: 409, error_code: 'REPAIR_OPERATION_CONFLICT', msg: '该操作号已绑定其他修复参数，请重新预览生成新操作号' }
		}
		const detail = existing.detail || {}
		const readback = await verifyRepairReadback(db, command, {
			saleId: recordId,
			oldNo: oldBottleNo,
			oldId: text(detail.old_bottle_id),
			newNo: newBottleNo,
			newId: text(detail.new_bottle_id),
			vehicleId: text(detail.vehicle_id),
			touchingBatchIds: new Set(Array.isArray(detail.cargo_batch_ids) ? detail.cargo_batch_ids : []),
			restoreTarget: detail.restore_target || { status: 'at_customer', customer_id: '', customer_name: '' },
			expectedShouldReceive: detail.expected_should_receive,
			expectedBackCount: detail.expected_back_count,
			expectedMoveCount: toNum(detail.expected_move_count, 1),
			expectedRefCount: toNum(detail.expected_ref_count, 1),
			expectCycleRestored: Boolean(detail.cycle_restored)
		})
		return {
			code: 0,
			msg: '修正已完成（幂等回执）',
			data: {
				idempotent: true,
				operation_id: operationId,
				changed: detail.changed || [],
				readback
			}
		}
	}

	async function applyBackBottleRepairV1(user, data = {}, requestId = '') {
		if (!canUseRepairTool(user, acl, 'update')) {
			return { code: 403, msg: '无权执行销售单回瓶修复' }
		}
		const recordId = text(data.recordId || data._id || data.id)
		const oldBottleNo = normNo(data.old_bottle_no || data.oldBottleNo)
		const newBottleNo = normNo(data.new_bottle_no || data.newBottleNo)
		const expectedDigest = text(data.preview_digest || data.previewDigest)
		const operationId = text(data.operation_id || data.operationId)
		const reason = text(data.reason).slice(0, 200)

		if (!validOperationId(operationId)) {
			return { code: 400, msg: '缺少有效操作号(operation_id)，请重新预览后提交' }
		}
		if (!expectedDigest) {
			return { code: 400, msg: '缺少核查摘要(preview_digest)，请先点击核查预览' }
		}

		const paramsDigest = sha256({ sale_id: recordId, old_bottle_no: oldBottleNo, new_bottle_no: newBottleNo })
		const logId = auditLogId(operationId)

		// 1. O(1) 确定性主键幂等点查
		const existingLog = await safeGetDoc(db, 'crm_operation_logs', logId)
		if (existingLog) {
			return buildIdempotentResult(existingLog, { recordId, oldBottleNo, newBottleNo, operationId, paramsDigest })
		}

		// 2. 事务前重检与 preview_digest 一致性核验
		const ctx = await inspectRepairContext(db, command, {
			recordId,
			oldBottleNo,
			newBottleNo,
			webSaleGuard,
			mobileSaleGuard,
			isHiddenSale
		})
		if (!ctx.canApply) {
			return { code: 422, msg: ctx.issues[0] || '核查未通过，已中止写入', data: { issues: ctx.issues } }
		}
		if (ctx.previewDigest !== expectedDigest) {
			return { code: 409, error_code: 'REPAIR_PREVIEW_STALE', msg: '单据或关联瓶档已发生变化，请重新点击核查预览后再提交' }
		}

		const oldId = text(ctx.oldBottle._id)
		const newId = text(ctx.newBottle._id)
		const vehicleId = text(ctx.sale.vehicle_id)
		const now = Date.now()
		const changed = []
		let cycleRestored = false

		// 3. 单一数据库事务原子提交（带多表 CAS 校验 + 确定性主键幂等锁）
		const tx = await db.startTransaction()
		try {
			const txExistingLog = first(await tx.collection('crm_operation_logs').doc(logId).get())
			if (txExistingLog) {
				throw Object.assign(new Error('原操作号已存在'), { repairCode: 409, existingLog: true })
			}

			const saleDoc = first(await tx.collection('crm_sale_records').doc(recordId).get())
			if (!saleDoc || toNum(saleDoc.updated_at, 0) !== toNum(ctx.sale.updated_at, 0)) {
				throw Object.assign(new Error('销售单已并发变化，请重新核查预览'), { repairCode: 409 })
			}

			// 严格串行读（支付宝云 uniCloud 事务同一 session 禁止 Promise.all 并发读写）
			const txOldBottle = first(await tx.collection('crm_bottles').doc(oldId).get())
			const txNewBottle = first(await tx.collection('crm_bottles').doc(newId).get())
			if (!txOldBottle || toNum(txOldBottle.updated_at, 0) !== toNum(ctx.oldBottle.updated_at, 0)) {
				throw Object.assign(new Error(`原回瓶 ${oldBottleNo} 档案已并发变化，请重新核查预览`), { repairCode: 409 })
			}
			if (!txNewBottle || toNum(txNewBottle.updated_at, 0) !== toNum(ctx.newBottle.updated_at, 0)) {
				throw Object.assign(new Error(`新回瓶 ${newBottleNo} 档案已并发变化，请重新核查预览`), { repairCode: 409 })
			}

			if (ctx.vehHead && vehicleId) {
				const txVehHead = first(await tx.collection('crm_vehicle_cargo_heads').doc(vehicleId).get())
				if (!txVehHead || toNum(txVehHead.revision, 0) !== toNum(ctx.vehHead.revision, 0)) {
					throw Object.assign(new Error('关联车辆在途清单已并发变化，请重新核查预览'), { repairCode: 409 })
				}
			}
			if (ctx.oldActiveCycle) {
				const txOldCycle = first(await tx.collection('crm_bottle_cycles').doc(ctx.oldActiveCycle._id).get())
				if (!txOldCycle || toNum(txOldCycle.revision, 0) !== toNum(ctx.oldActiveCycle.revision, 0)) {
					throw Object.assign(new Error(`${oldBottleNo} 闭环轮次已并发变化，请重新核查预览`), { repairCode: 409 })
				}
			}
			if (ctx.oldActiveCycle && ctx.oldHeadDoc) {
				const txOldHead = first(await tx.collection('crm_bottle_cycle_heads').doc(ctx.oldHeadDoc._id).get())
				if (!txOldHead || toNum(txOldHead.revision, 0) !== toNum(ctx.oldHeadDoc.revision, 0)) {
					throw Object.assign(new Error(`${oldBottleNo} 闭环头表已并发变化，请重新核查预览`), { repairCode: 409 })
				}
			}

			// 3.1 替换销售单 back_items 中的原回瓶
			const nextBackItems = (saleDoc.back_items || []).map((row) => {
				if (normNo(row?.bottle_no) === oldBottleNo) {
					return {
						...row,
						bottle_no: newBottleNo,
						bottle_id: row.bottle_id ? newId : row.bottle_id,
						gross: ctx.newRowValues.gross,
						tare: ctx.newRowValues.tare,
						net: ctx.newRowValues.net
					}
				}
				return row
			})
			await tx.collection('crm_sale_records').doc(recordId).update({
				back_items: nextBackItems,
				updated_at: now
			})
			changed.push(`crm_sale_records:${recordId}`)

			// 3.2 更新 crm_bottle_movements
			for (const m of ctx.movesOldOnSale) {
				await tx.collection('crm_bottle_movements').doc(m._id).update({
					bottle_no: newBottleNo,
					...(m.bottle_id ? { bottle_id: newId } : {}),
					updated_at: now
				})
				changed.push(`crm_bottle_movements:${m._id}`)
			}

			// 3.3 替换 crm_sale_bottle_refs
			for (const r of ctx.refsOldOnSale) {
				await tx.collection('crm_sale_bottle_refs').doc(r._id).remove()
				const nextRefId = saleRefId(newBottleNo, recordId)
				await tx.collection('crm_sale_bottle_refs').add({
					...r,
					_id: nextRefId,
					bottle_no: newBottleNo
				})
				changed.push(`crm_sale_bottle_refs:${r._id}->${nextRefId}`)
			}

			// 3.4 更新关联车辆装卸批次
			for (const bInfo of ctx.touchingCargoBatches) {
				const bDoc = first(await tx.collection('crm_vehicle_cargo_batches').doc(bInfo._id).get())
				if (!bDoc) continue
				let touched = false
				const nextBottles = (bDoc.bottles || []).map((item) => {
					if (normNo(item?.no) === oldBottleNo || text(item?.id) === oldId) {
						touched = true
						return { ...item, id: newId, no: newBottleNo }
					}
					return item
				})
				if (touched) {
					await tx.collection('crm_vehicle_cargo_batches').doc(bDoc._id).update({ bottles: nextBottles })
					changed.push(`crm_vehicle_cargo_batches:${bDoc._id}`)
				}
			}

			// 3.5 若车头快照/占用表仍含原瓶，同步替换
			if (ctx.vehHeadHasOld && vehicleId) {
				const hDoc = first(await tx.collection('crm_vehicle_cargo_heads').doc(vehicleId).get())
				if (hDoc) {
					const nextBottles = (hDoc.bottles || []).map((item) =>
						(normNo(item?.no) === oldBottleNo || text(item?.id) === oldId) ? { ...item, id: newId, no: newBottleNo } : item
					)
					await tx.collection('crm_vehicle_cargo_heads').doc(vehicleId).update({ bottles: nextBottles })
					changed.push(`crm_vehicle_cargo_heads:${vehicleId}`)
				}
			}
			if (ctx.claimOld && text(ctx.claimOld.vehicleId) === vehicleId) {
				await tx.collection('crm_vehicle_cargo_bottles').doc(oldId).remove()
				await tx.collection('crm_vehicle_cargo_bottles').add({
					...ctx.claimOld,
					_id: newId,
					no: newBottleNo
				})
				changed.push(`crm_vehicle_cargo_bottles:${oldId}->${newId}`)
			}

			// 3.6 校准两瓶档案状态
			await tx.collection('crm_bottles').doc(newId).update({
				status: 'in_station',
				current_customer_id: '',
				current_customer_name: '',
				updated_at: now
			})
			await tx.collection('crm_bottles').doc(oldId).update({
				status: ctx.restoreTarget.status,
				current_customer_id: ctx.restoreTarget.customer_id,
				current_customer_name: ctx.restoreTarget.customer_name,
				updated_at: now
			})
			changed.push(`crm_bottles:${newBottleNo}->in_station`, `crm_bottles:${oldBottleNo}->${ctx.restoreTarget.status}`)

			// 3.7 同步还原原瓶闭环轮次与头表（若本单写过闭环记录）
			if (ctx.oldActiveCycle) {
				const oldCycle = ctx.oldActiveCycle
				const cleanEventKeys = (oldCycle.event_keys || []).filter((k) => {
					const s = String(k || '')
					if (s.includes(recordId)) return false
					for (const bid of ctx.touchingBatchIds) {
						if (bid && s.includes(bid)) return false
					}
					return true
				})
				const cleanBypasses = (oldCycle.bypasses || []).filter((b) => b?.type !== 'web_manual_sale_back')
				await tx.collection('crm_bottle_cycles').doc(oldCycle._id).update({
					state: 'at_customer',
					sale_back: null,
					unload: null,
					current_customer_id: ctx.restoreTarget.customer_id,
					current_customer_name: ctx.restoreTarget.customer_name,
					current_vehicle_id: '',
					current_plate: '',
					event_keys: cleanEventKeys,
					bypasses: cleanBypasses,
					revision: toNum(oldCycle.revision, 0) + 1,
					updated_at: now
				})
				changed.push(`crm_bottle_cycles:${oldCycle._id}->at_customer`)

				if (ctx.oldHeadDoc) {
					const prevOutSourceId = text(oldCycle.sale_out?.source_id)
					const prevOutAt = toNum(oldCycle.sale_out?.at, now)
					await tx.collection('crm_bottle_cycle_heads').doc(ctx.oldHeadDoc._id).update({
						state: 'at_customer',
						customer_id: ctx.restoreTarget.customer_id,
						customer_name: ctx.restoreTarget.customer_name,
						vehicle_id: '',
						plate: '',
						last_event_type: 'sale_out',
						...(prevOutSourceId ? { last_event_key: `sale_out:sale:${prevOutSourceId}:${oldId}` } : {}),
						last_event_at: prevOutAt,
						state_entered_at: prevOutAt,
						revision: toNum(ctx.oldHeadDoc.revision, 0) + 1,
						updated_at: now
					})
					changed.push(`crm_bottle_cycle_heads:${ctx.oldHeadDoc._id}->at_customer`)
					cycleRestored = true
				}
			}

			// 3.8 写入带确定性主键的不可变审计日志（数据库唯一主键兜底并发幂等）
			await tx.collection('crm_operation_logs').add({
				_id: logId,
				user_id: user._id || null,
				username: user.username || '',
				role: user.role || '',
				action: AUDIT_ACTION,
				detail: {
					operation_id: operationId,
					params_digest: paramsDigest,
					preview_digest: expectedDigest,
					sale_id: recordId,
					old_bottle_no: oldBottleNo,
					old_bottle_id: oldId,
					new_bottle_no: newBottleNo,
					new_bottle_id: newId,
					vehicle_id: vehicleId,
					cargo_batch_ids: [...ctx.touchingBatchIds],
					restore_target: ctx.restoreTarget,
					expected_should_receive: toNum(ctx.sale.should_receive, 0),
					expected_back_count: (ctx.sale.back_items || []).length,
					expected_move_count: ctx.movesOldOnSale.length,
					expected_ref_count: ctx.refsOldOnSale.length,
					cycle_restored: cycleRestored,
					reason,
					changed
				},
				request_id: requestId,
				created_at: now
			})

			await tx.commit()
		} catch (err) {
			await tx.rollback().catch(() => {})
			const raceLog = await safeGetDoc(db, 'crm_operation_logs', logId)
			if (raceLog) {
				return buildIdempotentResult(raceLog, { recordId, oldBottleNo, newBottleNo, operationId, paramsDigest })
			}
			return {
				code: err?.repairCode || 500,
				msg: err && err.message ? err.message : '原子修正失败，事务已安全回滚'
			}
		}

		// 4. 写后全量跨表回读校验
		const readback = await verifyRepairReadback(db, command, {
			saleId: recordId,
			oldNo: oldBottleNo,
			oldId,
			newNo: newBottleNo,
			newId,
			vehicleId,
			touchingBatchIds: ctx.touchingBatchIds,
			restoreTarget: ctx.restoreTarget,
			expectedShouldReceive: toNum(ctx.sale.should_receive, 0),
			expectedBackCount: (ctx.sale.back_items || []).length,
			expectedMoveCount: ctx.movesOldOnSale.length,
			expectedRefCount: ctx.refsOldOnSale.length,
			expectCycleRestored: cycleRestored
		})

		return {
			code: 0,
			msg: readback.all_verified ? '修正成功，全量跨表回读一致' : '修正已提交，部分回读项待核对',
			data: {
				idempotent: false,
				operation_id: operationId,
				changed,
				readback
			}
		}
	}

	return {
		previewBackBottleRepairV1,
		applyBackBottleRepairV1
	}
}

function saleIdTail(id) {
	return text(id).slice(-8) || 'sale'
}

module.exports = {
	AUDIT_ACTION,
	REPAIR_PAGE_PATH,
	auditLogId,
	canUseRepairTool,
	createSaleBackBottleRepair
}
