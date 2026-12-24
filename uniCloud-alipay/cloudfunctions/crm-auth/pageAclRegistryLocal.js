'use strict'

const ACTIONS = ['view', 'create', 'update', 'delete']

const GROUP_DEFAULTS = {
	superadmin: {
		fleetDispatch: { view: true, update: true },
		dashboard: { view: true, create: false, update: false, delete: false },
		sales: { view: true, create: true, update: true, delete: true },
		salesSensitive: { view: true, create: false, update: true, delete: false },
		customers: { view: true, create: true, update: true, delete: true },
		bottles: { view: true, create: true, update: true, delete: true },
		vehicles: { view: true, create: true, update: true, delete: true },
		rfid: { view: true, create: false, update: false, delete: false },
		deliveries: { view: true, create: true, update: true, delete: true },
		filling: { view: true, create: true, update: true, delete: true },
		gas: { view: true, create: true, update: true, delete: true },
		accounting: { view: true, create: true, update: true, delete: true },
		collection: { view: true, create: true, update: true, delete: true },
		logs: { view: true, create: false, update: false, delete: false },
		userAdmin: { view: true, create: true, update: true, delete: true },
		pda: { view: true, create: true, update: true, delete: false },
		pdaAdmin: { view: true, create: false, update: true, delete: false },
		homeSafetyInspection: { view: true, create: true, update: true, delete: false },
		homeSafetyInspectionExport: { view: true, create: false, update: false, delete: false },
		safetyInspectionHub: { view: true, create: false, update: false, delete: false },
		stationSafetyInspection: { view: true, create: true, update: true, delete: false },
		stationSafetyHazard: { view: true, create: false, update: true, delete: false },
		stationSafetyInspectionExport: { view: true, create: false, update: false, delete: false },
		safetyManagement: { view: true, create: true, update: true, delete: false },
		safetyManagementSettings: { view: true, create: false, update: true, delete: false }
	},
	admin: {
		dashboard: { view: true, create: false, update: false, delete: false },
		sales: { view: true, create: true, update: true, delete: true },
		customers: { view: true, create: true, update: true, delete: true },
		bottles: { view: true, create: true, update: true, delete: true },
		vehicles: { view: true, create: true, update: true, delete: true },
		rfid: { view: true, create: false, update: false, delete: false },
		deliveries: { view: true, create: true, update: true, delete: true },
		filling: { view: true, create: true, update: true, delete: true },
		gas: { view: true, create: true, update: true, delete: true },
		accounting: { view: true, create: true, update: true, delete: true },
		collection: { view: true, create: true, update: true, delete: true },
		logs: { view: true, create: false, update: false, delete: false },
		userAdmin: { view: false, create: false, update: false, delete: false },
		pda: { view: true, create: true, update: true, delete: false },
		pdaAdmin: { view: true, create: false, update: true, delete: false },
		homeSafetyInspection: { view: false, create: false, update: false, delete: false },
		homeSafetyInspectionExport: { view: false, create: false, update: false, delete: false }
	},
	finance: {
		dashboard: { view: true, create: false, update: false, delete: false },
		sales: { view: true, create: true, update: true, delete: true },
		customers: { view: true, create: true, update: true, delete: true },
		bottles: { view: true, create: true, update: true, delete: true },
		vehicles: { view: true, create: true, update: true, delete: true },
		rfid: { view: true, create: false, update: false, delete: false },
		deliveries: { view: true, create: true, update: true, delete: true },
		filling: { view: true, create: true, update: true, delete: true },
		gas: { view: true, create: true, update: true, delete: true },
		accounting: { view: true, create: true, update: true, delete: true },
		collection: { view: true, create: true, update: true, delete: true },
		logs: { view: true, create: false, update: false, delete: false },
		userAdmin: { view: false, create: false, update: false, delete: false },
		pda: { view: false, create: false, update: false, delete: false },
		pdaAdmin: { view: false, create: false, update: false, delete: false },
		homeSafetyInspection: { view: false, create: false, update: false, delete: false },
		homeSafetyInspectionExport: { view: false, create: false, update: false, delete: false }
	},
	user: {
		dashboard: { view: true, create: false, update: false, delete: false },
		sales: { view: true, create: true, update: true, delete: true },
		customers: { view: true, create: true, update: true, delete: true },
		bottles: { view: true, create: true, update: true, delete: true },
		vehicles: { view: true, create: true, update: true, delete: true },
		rfid: { view: true, create: false, update: false, delete: false },
		deliveries: { view: true, create: true, update: true, delete: true },
		filling: { view: true, create: true, update: true, delete: true },
		gas: { view: true, create: true, update: true, delete: true },
		accounting: { view: false, create: false, update: false, delete: false },
		collection: { view: false, create: false, update: false, delete: false },
		logs: { view: false, create: false, update: false, delete: false },
		userAdmin: { view: false, create: false, update: false, delete: false },
		pda: { view: false, create: false, update: false, delete: false },
		pdaAdmin: { view: false, create: false, update: false, delete: false },
		homeSafetyInspection: { view: false, create: false, update: false, delete: false },
		homeSafetyInspectionExport: { view: false, create: false, update: false, delete: false }
	},
	pda_operator: {
		dashboard: { view: false, create: false, update: false, delete: false },
		sales: { view: false, create: false, update: false, delete: false },
		customers: { view: false, create: false, update: false, delete: false },
		bottles: { view: false, create: false, update: false, delete: false },
		vehicles: { view: false, create: false, update: false, delete: false },
		rfid: { view: false, create: false, update: false, delete: false },
		deliveries: { view: false, create: false, update: false, delete: false },
		filling: { view: false, create: false, update: false, delete: false },
		gas: { view: false, create: false, update: false, delete: false },
		accounting: { view: false, create: false, update: false, delete: false },
		collection: { view: false, create: false, update: false, delete: false },
		logs: { view: false, create: false, update: false, delete: false },
		userAdmin: { view: false, create: false, update: false, delete: false },
		pda: { view: true, create: true, update: true, delete: false },
		pdaAdmin: { view: false, create: false, update: false, delete: false },
		homeSafetyInspection: { view: false, create: false, update: false, delete: false },
		homeSafetyInspectionExport: { view: false, create: false, update: false, delete: false }
	},
	safety_inspector: {
		dashboard: { view: false, create: false, update: false, delete: false },
		sales: { view: false, create: false, update: false, delete: false },
		salesSensitive: { view: false, create: false, update: false, delete: false },
		customers: { view: false, create: false, update: false, delete: false },
		bottles: { view: false, create: false, update: false, delete: false },
		vehicles: { view: false, create: false, update: false, delete: false },
		rfid: { view: false, create: false, update: false, delete: false },
		deliveries: { view: false, create: false, update: false, delete: false },
		filling: { view: false, create: false, update: false, delete: false },
		gas: { view: false, create: false, update: false, delete: false },
		accounting: { view: false, create: false, update: false, delete: false },
		collection: { view: false, create: false, update: false, delete: false },
		logs: { view: false, create: false, update: false, delete: false },
		userAdmin: { view: false, create: false, update: false, delete: false },
		pda: { view: false, create: false, update: false, delete: false },
		pdaAdmin: { view: false, create: false, update: false, delete: false },
		homeSafetyInspection: { view: true, create: true, update: false, delete: false },
		homeSafetyInspectionExport: { view: false, create: false, update: false, delete: false },
		safetyInspectionHub: { view: true, create: false, update: false, delete: false },
		stationSafetyInspection: { view: true, create: true, update: false, delete: false },
		stationSafetyHazard: { view: true, create: false, update: true, delete: false },
		stationSafetyInspectionExport: { view: false, create: false, update: false, delete: false },
		safetyManagement: { view: true, create: true, update: true, delete: false },
		safetyManagementSettings: { view: true, create: false, update: false, delete: false }
	}
}

const PAGE_REGISTRY = [
	{ pagePath: '/pages/index/index', label: '工作台', group: 'dashboard', supports: { view: true } },
	{ pagePath: '/pages/sale/list', label: '销售记录', group: 'sales', supports: { view: true, create: true, update: true, delete: true } },
	{ pagePath: '/pages/sale/edit', label: '销售录入', group: 'sales', supports: { view: true, create: true, update: true } },
	{ pagePath: '/pages/sale/settlement', label: '销售结算', group: 'sales', supports: { view: true, update: true } },
	{ pagePath: '/pages/sale/apply-offset-credit', label: '销售结算-使用冲抵款', group: 'salesSensitive', supports: { view: true, update: true } },
	{ pagePath: '/pages/sale/back-bottle-repair', label: '销售详情-单据修复工具', group: 'salesSensitive', supports: { view: true, update: true } },
	{ pagePath: '/pages/sale/detail', label: '销售详情', group: 'sales', supports: { view: true, update: true, delete: true } },
	{ pagePath: '/pages/customer/list', label: '客户列表', group: 'customers', supports: { view: true, create: true, update: true, delete: true } },
	{ pagePath: '/pages/customer/edit', label: '客户录入', group: 'customers', supports: { view: true, create: true, update: true } },
	{ pagePath: '/pages/customer/statement', label: '客户对账', group: 'customers', supports: { view: true, create: true, update: true } },
	{ pagePath: '/pages/cashier/receipt-intake', label: '出纳收款登记', group: 'customers', supports: { view: true, create: true, update: true, delete: true } },
	{ pagePath: '/pages/bottle/anomaly', label: '流转异常', group: 'bottles', supports: { view: true, update: true } },
	{ pagePath: '/pages/bottle/list', label: '瓶档列表', group: 'bottles', supports: { view: true, create: true, update: true, delete: true } },
	{ pagePath: '/pages/bottle/inspection', label: '钢瓶检验登记', group: 'bottles', supports: { view: true, update: true } },
	{ pagePath: '/pages/bottle/edit', label: '瓶档录入', group: 'bottles', supports: { view: true, create: true, update: true } },
	{ pagePath: '/pages/bottle/movement', label: '流转记录', group: 'bottles', supports: { view: true } },
	{ pagePath: '/pages/bottle/timeline', label: '单瓶时间线', group: 'bottles', supports: { view: true } },
	{ pagePath: '/pages/bottle/loss', label: '损耗统计', group: 'bottles', supports: { view: true } },
	{ pagePath: '/pages/vehicle/dispatch', label: '车辆调度', group: 'fleetDispatch', supports: { view: true, update: true } },
	{ pagePath: '/pages/vehicle/list', label: '车辆列表', group: 'vehicles', supports: { view: true, create: true, update: true, delete: true } },
	{ pagePath: '/pages/vehicle/edit', label: '车辆录入', group: 'vehicles', supports: { view: true, create: true, update: true } },
	{ pagePath: '/pages/rfid/sessions', label: 'RFID 门口盘点', group: 'rfid', supports: { view: true } },
	{ pagePath: '/pages/delivery/list', label: '配送员列表', group: 'deliveries', supports: { view: true, create: true, update: true, delete: true } },
	{ pagePath: '/pages/delivery/edit', label: '配送员录入', group: 'deliveries', supports: { view: true, create: true, update: true } },
	{ pagePath: '/pages/filling/list', label: '灌装记录', group: 'filling', supports: { view: true, create: true, update: true, delete: true } },
	{ pagePath: '/pages/gas-closure/index', label: '天然气闭环', group: 'filling', supports: { view: true, create: false, update: false, delete: false } },
	{ pagePath: '/pages/filling/edit', label: '灌装录入', group: 'filling', supports: { view: true, update: true } },
	{ pagePath: '/pages/boiler/ledger', label: '锅炉用气台账', group: 'gas', supports: { view: true, create: true, update: true, delete: false } },
	{ pagePath: '/pages/gas-in/list', label: '天然气库存', group: 'gas', supports: { view: true, create: true, update: true, delete: true } },
	{ pagePath: '/pages/gas-in/edit', label: '天然气入库录入', group: 'gas', supports: { view: true, create: true, update: true } },
	{ pagePath: '/pages/accounting/account-list', label: '科目表', group: 'accounting', supports: { view: true, create: true, update: true, delete: true } },
	{ pagePath: '/pages/accounting/account-edit', label: '科目录入', group: 'accounting', supports: { view: true, create: true, update: true } },
	{ pagePath: '/pages/accounting/voucher-list', label: '凭证列表', group: 'accounting', supports: { view: true, create: true, update: true, delete: true } },
	{ pagePath: '/pages/accounting/voucher-edit', label: '凭证录入', group: 'accounting', supports: { view: true, create: true, update: true } },
	{ pagePath: '/pages/accounting/ledger-general', label: '总账', group: 'accounting', supports: { view: true } },
	{ pagePath: '/pages/accounting/ledger-sub', label: '明细账', group: 'accounting', supports: { view: true } },
	{ pagePath: '/pages/accounting/trial-balance', label: '试算平衡', group: 'accounting', supports: { view: true } },
	{ pagePath: '/pages/accounting/reconciliation-center', label: '对账中心', group: 'accounting', supports: { view: true, update: true } },
	{ pagePath: '/pages/accounting/report-summary', label: '报表汇总', group: 'accounting', supports: { view: true } },
	{ pagePath: '/pages/accounting/period-list', label: '账期管理', group: 'accounting', supports: { view: true, create: true, update: true, delete: true } },
	{ pagePath: '/pages/accounting/receivable-detail', label: '往来明细', group: 'accounting', supports: { view: true } },
	{ pagePath: '/pages/collection/task-list', label: '追款任务', group: 'collection', supports: { view: true, update: true } },
	{ pagePath: '/pages/collection/task-detail', label: '追款详情', group: 'collection', supports: { view: true, update: true } },
	{ pagePath: '/pages/log/list', label: '操作日志', group: 'logs', supports: { view: true } },
	{ pagePath: '/pages/user/list', label: '用户管理', group: 'userAdmin', supports: { view: true, create: true, update: true, delete: true } },
	{ pagePath: '/pages/safety-management/home', label: '企业安全管理', group: 'safetyManagement', supports: { view: true } },
	{ pagePath: '/pages/safety-management/daily', label: '每日安全生产检查', group: 'safetyManagement', supports: { view: true, create: true, update: true } },
	{ pagePath: '/pages/safety-management/weekly', label: '每周安全生产排查', group: 'safetyManagement', supports: { view: true, create: true, update: true } },
	{ pagePath: '/pages/safety-management/monthly', label: '每月安全生产调度', group: 'safetyManagement', supports: { view: true, create: true, update: true } },
	{ pagePath: '/pages/safety-management/settings', label: '安全管理岗位配置', group: 'safetyManagementSettings', supports: { view: true, update: true } },
	{ pagePath: '/pages/safety-management/print', label: '安全管理台账打印', group: 'safetyManagement', supports: { view: true } },
	{ pagePath: '/pages/safety-inspection/home', label: '安全巡检工作台', group: 'safetyInspectionHub', supports: { view: true } },
	{ pagePath: '/pages/home-safety-inspection/home', label: '入户随瓶安全巡检', group: 'homeSafetyInspection', supports: { view: true } },
	{ pagePath: '/pages/home-safety-inspection/form', label: '填写入户巡检单', group: 'homeSafetyInspection', supports: { view: true, create: true, update: true } },
	{ pagePath: '/pages/home-safety-inspection/history', label: '客户巡检历史', group: 'homeSafetyInspection', supports: { view: true } },
	{ pagePath: '/pages/home-safety-inspection/detail', label: '巡检单详情', group: 'homeSafetyInspection', supports: { view: true, update: true } },
	{ pagePath: '/pages/home-safety-inspection/export', label: '巡检记录导出', group: 'homeSafetyInspectionExport', supports: { view: true } },
	{ pagePath: '/pages/station-safety-inspection/home', label: '厂站安全巡检', group: 'stationSafetyInspection', supports: { view: true } },
	{ pagePath: '/pages/station-safety-inspection/form', label: '填写厂站巡检单', group: 'stationSafetyInspection', supports: { view: true, create: true, update: true } },
	{ pagePath: '/pages/station-safety-inspection/history', label: '厂站巡检历史', group: 'stationSafetyInspection', supports: { view: true } },
	{ pagePath: '/pages/station-safety-inspection/detail', label: '厂站巡检详情', group: 'stationSafetyInspection', supports: { view: true, update: true } },
	{ pagePath: '/pages/station-safety-inspection/hazards', label: '厂站隐患整改', group: 'stationSafetyHazard', supports: { view: true, update: true } },
	{ pagePath: '/pages/station-safety-inspection/export', label: '厂站巡检导出', group: 'stationSafetyInspectionExport', supports: { view: true } },
	{ pagePath: '/pages/pda/home', label: 'PDA 工作台', group: 'pda', supports: { view: true } },
	{ pagePath: '/pages/pda/bottle-query', label: 'PDA 钢瓶查询', group: 'pda', supports: { view: true } },
	{ pagePath: '/pages/pda/movement-query', label: 'PDA 流转查询', group: 'pda', supports: { view: true } },
	{ pagePath: '/pages/pda/customer-query', label: 'PDA 客户查询', group: 'pda', supports: { view: true } },
	{ pagePath: '/pages/pda/filling-board', label: 'PDA 灌装看板', group: 'pda', supports: { view: true, create: true, update: true } },
	{ pagePath: '/pages/pda/filling-station', label: 'PDA 灌装工位', group: 'pda', supports: { view: true, create: true, update: true } },
	{ pagePath: '/pages/pda/filling-create', label: 'PDA 扫瓶创建任务', group: 'pda', supports: { view: true, create: true } },
	{ pagePath: '/pages/pda/filling-complete', label: 'PDA 灌装完成确认', group: 'pda', supports: { view: true, update: true } },
	{ pagePath: '/pages/pda/reweigh', label: 'PDA 复秤', group: 'pda', supports: { view: true, create: true, update: true } },
	{ pagePath: '/pages/pda/return-reweigh', label: 'PDA 回瓶复秤', group: 'pda', supports: { view: true, create: true } },
	{ pagePath: '/pages/pda/sale-create', label: 'PDA 销售录入', group: 'pda', supports: { view: true, create: true } }
]

const PAGE_REGISTRY_MAP = PAGE_REGISTRY.reduce((map, item) => {
	map[item.pagePath] = item
	return map
}, {})

function normalizeRoleTemplate(value) {
	const role = String(value || '').trim().toLowerCase()
	return GROUP_DEFAULTS[role] ? role : 'user'
}

function normalizeSupports(supports = {}) {
	const resolved = {}
	ACTIONS.forEach((action) => {
		resolved[action] = Boolean(supports[action])
	})
	return resolved
}

function buildRoleTemplatePermissions(roleTemplate) {
	const role = normalizeRoleTemplate(roleTemplate)
	const roleDefaults = GROUP_DEFAULTS[role] || GROUP_DEFAULTS.user
	return PAGE_REGISTRY.reduce((acc, item) => {
		const base = roleDefaults[item.group] || {}
		const supports = normalizeSupports(item.supports)
		acc[item.pagePath] = ACTIONS.reduce((entry, action) => {
			entry[action] = action === 'view' ? Boolean(base.view && supports.view) : Boolean(base[action] && supports[action])
			return entry
		}, {})
		return acc
	}, {})
}

module.exports = {
	ACTIONS,
	PAGE_REGISTRY,
	PAGE_REGISTRY_MAP,
	normalizeRoleTemplate,
	buildRoleTemplatePermissions
}
