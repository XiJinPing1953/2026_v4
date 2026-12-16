'use strict'

const crypto = require('crypto')
const { STATION, TEMPLATE, normalizeString, normalizePhotoIds } = require('./inspectionPolicy')

const AREA_META = Object.freeze({
	tank_area: { prefix: 'A', color: '#dc2626', bg: '#fef2f2', label: '储罐区' },
	pump_area: { prefix: 'B', color: '#ea580c', bg: '#fff7ed', label: '柱塞泵/潜液泵区' },
	filling_area: { prefix: 'C', color: '#2563eb', bg: '#eff6ff', label: '充装区' },
	public_area: { prefix: 'D', color: '#059669', bg: '#ecfdf5', label: '全厂公共项' }
})

const DEFAULT_POINT_PRESETS = Object.freeze({
	// A 区：储罐区（01-10）
	tank_static_eliminator: {
		location_hint: '储罐区入口除静电柱立杆上方',
		checklist_tips: ['检查静电释放球外观无破损、无锈蚀', '确认立柱固定牢固', '核查底部接地线连接可靠无松脱'],
		photo_guide: '拍清静电球外观、立柱固定及底部接地线连接处'
	},
	tank_valves: {
		location_hint: '储罐区主阀门组旁护栏/支架',
		checklist_tips: ['核对主阀门启闭位置正确', '检查阀杆、手轮完好无卡阻', '观察阀体及法兰接口无结霜、无泄漏'],
		photo_guide: '拍清主阀门手轮位置、阀杆及法兰接口无结霜/泄漏'
	},
	tank_safety_valve: {
		location_hint: '安全阀下方易扫码立柱/管道支架',
		checklist_tips: ['确认安全阀铅封完好未拆动', '核查校验牌标识清晰且在有效期内', '确认放散管口无异物堵塞、防雨帽完好'],
		photo_guide: '拍清安全阀铅封、校验牌（日期清晰）及放散管口'
	},
	tank_bolts: {
		location_hint: '储罐鞍座/支座旁立柱',
		checklist_tips: ['检查储罐地脚螺栓及紧固螺栓齐全无松动缺失', '观察鞍座、基础无沉降开裂', '检查管道支吊架受力正常无明显变形'],
		photo_guide: '拍清地脚螺栓、支座基础及主要管道支吊架'
	},
	tank_alarm: {
		location_hint: '储罐区主报警探头下方墙面/立杆',
		checklist_tips: [
			'确认电源绿灯常亮，低报/高报/故障指示灯熄灭',
			'核查液晶屏读数为 0 且显示清晰，无持续报警',
			'检查接地线压接牢固，防爆外壳、声光报警灯及底部进气口无杂物（草屑/蛛网）遮挡'
		],
		photo_guide: '正面近拍可燃气体报警器，拍清电源绿灯、读数 0、接地线螺栓、声光灯及底部探头进气口'
	},
	tank_signage: {
		location_hint: '储罐区安全警示牌总览处',
		checklist_tips: ['检查储罐铭牌、危化品告知牌及严禁烟火标志齐全清晰', '确认无褪色破损或遮挡', '新增或变化部位已同步增设对应标志'],
		photo_guide: '拍清储罐铭牌、禁止烟火/危化品告知牌完整画面'
	},
	tank_instruments: {
		location_hint: '储罐仪表箱/表盘旁支架',
		checklist_tips: ['检查压力表表盘清晰、指针灵活、最高工作压力红线清晰', '确认液位计读数清晰正常无卡滞', '仪表连接管路及根部阀无泄漏'],
		photo_guide: '拍清压力表表盘（含红线）及液位计读数清晰可见'
	},
	tank_grounding: {
		location_hint: '储罐主接地扁铁/法兰跨接集中处',
		checklist_tips: ['检查储罐主接地引下线连接牢固无锈断', '检查管道法兰静电跨接线齐全完好', '确认接地标识清晰可见'],
		photo_guide: '拍清接地引下线、接地端子及管道法兰静电跨接线'
	},
	tank_housekeeping: {
		location_hint: '储罐区主通道入口护栏',
		checklist_tips: ['确认区域地面无杂物堆积、巡检及消防通道畅通', '检查普通照明灯具完好、通风良好', '现场物料按定置规范摆放'],
		photo_guide: '拍清储罐区全景通道、地面无杂物及照明灯具完好'
	},
	tank_insulation_leak: {
		location_hint: '储罐主体侧护栏/保温管廊旁',
		checklist_tips: ['检查储罐外壁及管道保温层完好无破损、无异常结霜结露', '运行时听诊无异常振动、异响或摩擦', '未运行时仍核查静态保温与外观完好'],
		photo_guide: '拍清储罐外壁及管道保温层无破损、无异常结霜结露'
	},
	// B 区：柱塞泵 / 潜液泵区（11-19）
	pump_static_eliminator: {
		location_hint: '泵区入口除静电柱立杆',
		checklist_tips: ['检查除静电装置外观完好无损坏', '确认底部接地线紧固无断裂锈蚀'],
		photo_guide: '拍清静电释放器外观及底部接地线牢固无断裂'
	},
	pump_bolts: {
		location_hint: '泵体底座旁护栏/支架',
		checklist_tips: ['检查泵体地脚螺栓、护罩螺栓齐全牢固无松动', '检查泵基础、支座及附属管道支吊架无明显异常'],
		photo_guide: '拍清泵体地脚螺栓、联轴器护罩螺栓及管道支架'
	},
	pump_explosion_conduit: {
		location_hint: '泵电机接线盒旁穿线管支架',
		checklist_tips: ['检查防爆挠性管及穿线管完整无破裂', '确认两端接头拧紧无脱落松动'],
		photo_guide: '拍清防爆挠性管、穿线管接口紧固无破损脱落'
	},
	pump_grounding: {
		location_hint: '泵区接地汇流排/跨接点旁',
		checklist_tips: ['检查泵体设备接地线连接牢固无断股', '检查泵进出口法兰静电跨接齐全完好'],
		photo_guide: '拍清泵体接地线及进出口法兰静电跨接完好'
	},
	pump_valves: {
		location_hint: '泵进出口阀门组旁支架',
		checklist_tips: ['核查泵进出口阀门开关状态符合当前工况', '检查阀体、填料及法兰无泄漏结霜'],
		photo_guide: '拍清泵前后阀门启闭状态及阀体连接处无泄漏'
	},
	pump_safety_valve: {
		location_hint: '泵区管道安全阀旁立柱',
		checklist_tips: ['检查安全阀铅封完好无破损', '核查校验标识清晰且在有效期内'],
		photo_guide: '拍清安全阀铅封、校验标签及外观无锈蚀堵塞'
	},
	pump_signage: {
		location_hint: '泵区安全警示牌/设备牌旁',
		checklist_tips: ['检查泵区操作规程牌、设备位号牌及安全标志齐全清晰', '新增或变化部位已同步设置对应标志'],
		photo_guide: '拍清泵区操作规程牌、设备位号牌及安全警示标志'
	},
	pump_pipeline_pressure: {
		location_hint: '泵出口压力表旁支架',
		checklist_tips: ['运行时核对出口管道压力在规定范围内且无异常剧烈波动', '未运行时选“未运行”并写明原因，仍需拍清表盘'],
		photo_guide: '拍清出口压力表读数及红线位置（未运行拍停机表盘）'
	},
	pump_appearance_leak: {
		location_hint: '泵区主体正面观察位护栏',
		checklist_tips: ['检查泵体及管道保温、外观完好无跑冒滴漏', '运行时无异常振动、异响、摩擦（未运行仍查静态）'],
		photo_guide: '拍清泵体与管路保温外观、无跑冒滴漏及无异常结霜'
	},
	// C 区：充装区（20-29）
	filling_static_eliminator: {
		location_hint: '充装台入口除静电柱',
		checklist_tips: ['检查除静电装置球体完好', '确认接地引下线连接牢固规范'],
		photo_guide: '拍清静电释放球外观及底部接地线连接完好'
	},
	filling_explosion_emergency_light: {
		location_hint: '充装区立柱（抬头可见灯具位置）',
		checklist_tips: ['确认防爆应急灯灯罩完好无破损', '核查电源/充电指示灯状态正常'],
		photo_guide: '拍清防爆应急灯电源/充电指示灯正常、灯罩完好'
	},
	filling_hanging_scale: {
		location_hint: '充装区吊秤下方立柱/操作位',
		checklist_tips: ['检查吊秤钩体、吊环无裂纹及明显变形', '测试防脱钩舌片闭合严密、弹力正常'],
		photo_guide: '拍清吊秤钩体无变形、防脱钩舌片闭合弹力正常'
	},
	filling_tools: {
		location_hint: '充装区防爆工具架/工具存放处旁',
		checklist_tips: ['核查现场工具齐全且均为铜质等防爆工具', '确认无违规非防爆工具柜或铁质工具混放'],
		photo_guide: '拍清铜质防爆扳手等工具摆放齐全，无违规铁质工具'
	},
	filling_explosion_protection: {
		location_hint: '充装区防爆控制箱/开关旁',
		checklist_tips: ['检查防爆穿线管完整无破裂、无裸露导线', '检查防爆电气箱盖紧固螺栓齐全无松动'],
		photo_guide: '拍清防爆穿线管完整无裂纹、防爆箱盖紧固螺栓齐全'
	},
	filling_scale_shell: {
		location_hint: '充装电子秤/仪表立柱旁',
		checklist_tips: ['逐颗检查充装秤防爆外壳四周螺丝齐全无缺失', '确认螺丝紧固、外壳密封无裂缝'],
		photo_guide: '拍清电子秤防爆仪表外壳四周螺丝齐全无缺失'
	},
	filling_alarm: {
		location_hint: '充装区主报警探头下方立柱',
		checklist_tips: [
			'确认电源绿灯常亮，低报/高报/故障指示灯熄灭',
			'核查液晶屏读数为 0 且显示清晰，无持续报警',
			'检查接地线压接牢固，防爆外壳、声光报警灯及底部进气口无杂物（草屑/蛛网）遮挡'
		],
		photo_guide: '正面近拍可燃气体报警器，拍清电源绿灯、读数 0、接地线螺栓、声光灯及底部探头进气口'
	},
	filling_signage: {
		location_hint: '充装台显眼墙面/安全牌旁',
		checklist_tips: ['检查充装操作规程、严禁烟火及设备标牌齐全清晰', '新增或变化部位已同步设置对应标志'],
		photo_guide: '拍清充装操作规程、严禁烟火、定置标牌清晰完整'
	},
	filling_housekeeping: {
		location_hint: '充装台主通道入口立柱',
		checklist_tips: ['确认充装区无杂物、充装及消防通道畅通无占用', '检查普通照明、通风正常，物料定置堆放'],
		photo_guide: '拍清充装台全景通道畅通、无杂物、照明通风正常'
	},
	filling_extinguisher: {
		location_hint: '充装区灭火器箱上方墙面/立柱',
		checklist_tips: ['检查压力表指针处于绿区有效范围', '确认保险销铅封完好、软管喷嘴无龟裂', '核查巡检标签填写规范未过期'],
		photo_guide: '拍清灭火器压力表指针在绿区、铅封完好及巡检卡'
	},
	// D 区：全厂公共项（30-36）
	public_emergency_supplies: {
		location_hint: '应急物资柜正门/侧面墙面',
		checklist_tips: ['对照物资清单核查应急物资齐全在位', '确认正压式空气呼吸器压力正常、手持可燃气体探测器在位有效', '检查物资外观、配套及有效期状态正常'],
		photo_guide: '打开柜门拍清应急物资清单、空呼气瓶压力及手持仪在位'
	},
	public_control_room_electrical: {
		location_hint: '控制室主配电箱旁墙面',
		checklist_tips: ['检查配电箱门关闭良好、安全警示标识清晰', '确认箱前绝缘胶垫铺设平整无破损', '核查电缆出线口防火封堵严密完好'],
		photo_guide: '拍清配电箱门关闭标识、脚下绝缘胶垫及底部防火封堵'
	},
	public_cylinder_zoning: {
		location_hint: '实瓶/空瓶存放区分界立柱',
		checklist_tips: ['确认气瓶按空瓶/满瓶分区规范存放、标签清晰', '检查气瓶防倾倒措施到位', '核查泵区及公共区域照明、通风与物料堆放正常'],
		photo_guide: '拍清空满瓶分区挂牌、气瓶防倾倒链及周边通道照明'
	},
	public_entry_management: {
		location_hint: '门卫室/厂区入口登记台墙面',
		checklist_tips: ['核查车辆、人员入厂登记完整规范', '确认区域边界管控与防静电工作服等劳保正确佩戴', '现场无违章指挥、违章操作、违反劳动纪律行为'],
		photo_guide: '拍清当日车辆/人员入厂登记本及入口区域管控实景'
	},
	public_cylinder_transport: {
		location_hint: '气瓶专用推车停放区/装卸口立柱',
		checklist_tips: ['确认严格禁止叉车运瓶', '检查专用推车车架焊缝、托铲板、橡胶轮轴及防倾倒挂钩/绑带完好', '运输及天车吊装作业人员劳保佩戴与操作规范'],
		photo_guide: '拍清气瓶专用推车车架、托铲板、双轮及防倾倒固定位完好（严禁叉车运瓶）'
	},
	public_fire_records: {
		location_hint: '主室外/室内消防栓箱门旁',
		checklist_tips: ['核查灭火器、消防栓年检、巡检标签及台账频次达标', '检查消防栓箱内水带、水枪、阀门齐全完好、取用方便无遮挡（不要求每日放水）'],
		photo_guide: '打开消防栓箱拍清水带、水枪、阀门齐全无遮挡及巡检卡'
	},
	public_lightning_static_report: {
		location_hint: '控制室/安全档案资料柜正门',
		checklist_tips: ['核查防雷防静电检测报告在有效期内、检测频次符合要求', '确认现场接地检测标识清晰完好'],
		photo_guide: '拍清有效期内防雷防静电检测报告封面/有效期页'
	}
})

function pad2(value) {
	return String(Math.max(Number(value) || 0, 0)).padStart(2, '0')
}

function deterministicDefaultToken(stationId, itemCode) {
	const hash = crypto
		.createHash('sha256')
		.update(`xt-station-point-v1:${stationId}:${itemCode}`)
		.digest('hex')
		.toUpperCase()
	// Use unambiguous Crockford-like alphanumeric subset derived from hex
	const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
	let out = ''
	for (let i = 0; i < 6; i += 1) {
		const byte = parseInt(hash.slice(i * 2, i * 2 + 2), 16)
		out += alphabet[byte % alphabet.length]
	}
	return out
}

function generateRandomToken() {
	const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
	const bytes = crypto.randomBytes(6)
	let out = ''
	for (let i = 0; i < 6; i += 1) out += alphabet[bytes[i] % alphabet.length]
	return out
}

function buildQrPayload(pointNo, qrToken) {
	return `XT-SAFE:${pad2(pointNo)}:${normalizeString(qrToken).toUpperCase()}`
}

function parsePointQrPayload(rawText) {
	const text = normalizeString(rawText)
	if (!text) return null
	const directMatch = text.match(/XT-SAFE[:\-_](\d{1,3})[:\-_]([A-Z0-9]{4,16})/i)
	if (directMatch) {
		return {
			point_no: Number(directMatch[1]),
			qr_token: directMatch[2].toUpperCase(),
			raw: text
		}
	}
	const urlMatch = text.match(/[?&](?:pt|point_token)=([A-Z0-9:%_-]+)/i)
	if (urlMatch) {
		const inner = decodeURIComponent(urlMatch[1])
		const innerDirect = inner.match(/^(\d{1,3})[:\-_]([A-Z0-9]{4,16})$/i)
		if (innerDirect) {
			return {
				point_no: Number(innerDirect[1]),
				qr_token: innerDirect[2].toUpperCase(),
				raw: text
			}
		}
		return {
			point_no: 0,
			qr_token: inner.toUpperCase(),
			raw: text
		}
	}
	return null
}

function normalizeTips(value, fallback = []) {
	const source = Array.isArray(value)
		? value
		: typeof value === 'string'
			? value.split(/\r?\n/)
			: fallback
	const result = []
	for (const entry of source) {
		const text = normalizeString(entry)
		if (!text) continue
		result.push(text.slice(0, 200))
		if (result.length >= 8) break
	}
	return result
}

function buildDefaultPoints(template = TEMPLATE, stationId = STATION.id) {
	const list = []
	let seq = 0
	for (const areaEntry of template.areas || []) {
		const meta = AREA_META[areaEntry.code] || { prefix: 'X', color: '#334155', bg: '#f8fafc', label: areaEntry.label }
		let areaSeq = 0
		for (const itemEntry of areaEntry.items || []) {
			seq += 1
			areaSeq += 1
			const preset = DEFAULT_POINT_PRESETS[itemEntry.code] || {}
			const qrToken = deterministicDefaultToken(stationId, itemEntry.code)
			list.push({
				station_id: stationId,
				item_code: itemEntry.code,
				item_label: itemEntry.label,
				area_code: areaEntry.code,
				area_label: areaEntry.label,
				zone_prefix: meta.prefix,
				zone_code: `${meta.prefix}${pad2(areaSeq)}`,
				zone_color: meta.color,
				zone_bg: meta.bg,
				point_no: seq,
				sort_order: seq,
				qr_token: qrToken,
				qr_payload: buildQrPayload(seq, qrToken),
				location_hint: preset.location_hint || '',
				checklist_tips: (preset.checklist_tips || []).slice(),
				photo_guide: preset.photo_guide || '',
				guide_photo_file_ids: [],
				updated_at: 0,
				is_customized: false
			})
		}
	}
	return list
}

function mergeStoredPoints(storedDocs = [], template = TEMPLATE, stationId = STATION.id) {
	const defaults = buildDefaultPoints(template, stationId)
	const storedByCode = new Map()
	for (const doc of Array.isArray(storedDocs) ? storedDocs : []) {
		const code = normalizeString(doc?.item_code)
		if (code) storedByCode.set(code, doc)
	}
	const merged = defaults.map((base) => {
		const saved = storedByCode.get(base.item_code)
		if (!saved) return base
		const pointNo = Number.isInteger(Number(saved.point_no)) && Number(saved.point_no) >= 1 && Number(saved.point_no) <= 99
			? Number(saved.point_no)
			: base.point_no
		const sortOrder = Number.isInteger(Number(saved.sort_order)) && Number(saved.sort_order) >= 1 && Number(saved.sort_order) <= 999
			? Number(saved.sort_order)
			: pointNo
		const qrToken = normalizeString(saved.qr_token).toUpperCase() || base.qr_token
		const tips = Array.isArray(saved.checklist_tips) && saved.checklist_tips.length
			? normalizeTips(saved.checklist_tips, base.checklist_tips)
			: base.checklist_tips
		return {
			...base,
			_id: saved._id || '',
			point_no: pointNo,
			sort_order: sortOrder,
			zone_code: normalizeString(saved.zone_code) || base.zone_code,
			qr_token: qrToken,
			qr_payload: buildQrPayload(pointNo, qrToken),
			location_hint: saved.location_hint != null ? normalizeString(saved.location_hint) : base.location_hint,
			checklist_tips: tips,
			photo_guide: saved.photo_guide != null ? normalizeString(saved.photo_guide) : base.photo_guide,
			guide_photo_file_ids: normalizePhotoIds(saved.guide_photo_file_ids, 3),
			updated_at: Number(saved.updated_at || 0),
			updated_by_name: normalizeString(saved.updated_by_name),
			is_customized: true
		}
	})
	merged.sort((a, b) => (a.sort_order - b.sort_order) || (a.point_no - b.point_no) || (Number(b.is_customized) - Number(a.is_customized)))
	return merged
}

function normalizePointUpdatePayload(raw = {}, template = TEMPLATE, stationId = STATION.id, options = {}) {
	const itemCode = normalizeString(raw.item_code ?? raw.itemCode)
	const defaults = buildDefaultPoints(template, stationId)
	const base = defaults.find((entry) => entry.item_code === itemCode)
	if (!base) return { ok: false, msg: '无效的巡检项编码' }

	const pointNo = Number(raw.point_no ?? raw.pointNo ?? base.point_no)
	if (!Number.isInteger(pointNo) || pointNo < 1 || pointNo > 99) {
		return { ok: false, msg: '点位序号须为 1–99 的整数' }
	}
	const sortOrder = Number(raw.sort_order ?? raw.sortOrder ?? pointNo)
	if (!Number.isInteger(sortOrder) || sortOrder < 1 || sortOrder > 999) {
		return { ok: false, msg: '排序序号须为 1–999 的整数' }
	}
	const zoneCode = normalizeString(raw.zone_code ?? raw.zoneCode ?? base.zone_code).toUpperCase().slice(0, 16) || base.zone_code
	const locationHint = normalizeString(raw.location_hint ?? raw.locationHint)
	if (locationHint.length > 200) return { ok: false, msg: '贴牌位置说明最多 200 字' }
	const photoGuide = normalizeString(raw.photo_guide ?? raw.photoGuide)
	if (photoGuide.length > 300) return { ok: false, msg: '拍照指引最多 300 字' }
	const checklistTips = normalizeTips(raw.checklist_tips ?? raw.checklistTips, base.checklist_tips)
	if (!checklistTips.length) return { ok: false, msg: '请至少保留 1 条检查要点' }

	const rawGuideIds = raw.guide_photo_file_ids ?? raw.guidePhotoFileIds ?? []
	if (!Array.isArray(rawGuideIds) || rawGuideIds.length > 3) {
		return { ok: false, msg: '检查示意图最多上传 3 张' }
	}
	const guidePhotoFileIds = normalizePhotoIds(rawGuideIds, 3)
	if (guidePhotoFileIds.length !== rawGuideIds.length) {
		return { ok: false, msg: '检查示意图文件标识无效或重复' }
	}

	const regenerateToken = Boolean(raw.regenerate_token ?? raw.regenerateToken)
	const requestedToken = normalizeString(raw.qr_token ?? raw.qrToken).toUpperCase()
	const existingToken = normalizeString(options.existingToken ?? options.existing_token).toUpperCase()
	let qrToken = existingToken && /^[A-Z0-9]{4,16}$/.test(existingToken) ? existingToken : base.qr_token
	if (regenerateToken) {
		qrToken = generateRandomToken()
	} else if (requestedToken) {
		if (!/^[A-Z0-9]{4,16}$/.test(requestedToken)) return { ok: false, msg: '防伪码格式须为 4–16 位大写字母或数字' }
		qrToken = requestedToken
	}

	return {
		ok: true,
		data: {
			station_id: stationId,
			item_code: base.item_code,
			area_code: base.area_code,
			point_no: pointNo,
			sort_order: sortOrder,
			zone_code: zoneCode,
			qr_token: qrToken,
			location_hint: locationHint,
			checklist_tips: checklistTips,
			photo_guide: photoGuide,
			guide_photo_file_ids: guidePhotoFileIds
		}
	}
}

module.exports = {
	AREA_META,
	DEFAULT_POINT_PRESETS,
	pad2,
	buildQrPayload,
	parsePointQrPayload,
	deterministicDefaultToken,
	generateRandomToken,
	buildDefaultPoints,
	mergeStoredPoints,
	normalizePointUpdatePayload
}
