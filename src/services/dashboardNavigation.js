const NAV_GROUPS = [
	{
		key: 'core',
		title: '核心业务',
		items: [
			{ label: '工作台', url: '/pages/index/index', aclPath: '/pages/index/index', icon: 'home' },
			{ label: '销售记录', url: '/pages/sale/list', aclPath: '/pages/sale/list', icon: 'document' },
			{ label: '客户对账', url: '/pages/customer/list?scene=statement', aclPath: '/pages/customer/list', icon: 'wallet' },
			{ label: '出纳收款登记', url: '/pages/cashier/receipt-intake', aclPath: '/pages/cashier/receipt-intake', icon: 'wallet' },
			{ label: '追款任务', url: '/pages/collection/task-list', aclPath: '/pages/collection/task-list', icon: 'credit-card' }
		]
	},
	{
		key: 'operations',
		title: '生产与资产',
		items: [
			{ label: '车辆调度', url: '/pages/vehicle/dispatch', aclPath: '/pages/vehicle/dispatch', icon: 'truck' },
			{ label: '钢瓶档案', url: '/pages/bottle/list', aclPath: '/pages/bottle/list', icon: 'bottle' },
			{ label: '检验登记', url: '/pages/bottle/inspection', aclPath: '/pages/bottle/inspection', icon: 'calendar' },
			{ label: '流转异常', url: '/pages/bottle/anomaly', aclPath: '/pages/bottle/anomaly', icon: 'alert' },
			{ label: '流转记录', url: '/pages/bottle/movement', aclPath: '/pages/bottle/movement', icon: 'list' },
			{ label: '灌装记录', url: '/pages/filling/list', aclPath: '/pages/filling/list', icon: 'list' },
			{ label: '锅炉用气台账', url: '/pages/boiler/ledger', aclPath: '/pages/boiler/ledger', icon: 'chart' },
			{ label: '天然气库存', url: '/pages/gas-in/list', aclPath: '/pages/gas-in/list', icon: 'truck' },
			{ label: '天然气闭环', url: '/pages/gas-closure/index', aclPath: '/pages/gas-closure/index', icon: 'check-circle' },
			{ label: '损耗统计', url: '/pages/bottle/loss', aclPath: '/pages/bottle/loss', icon: 'chart' },
			{ label: '车辆档案', url: '/pages/vehicle/list', aclPath: '/pages/vehicle/list', icon: 'truck' },
			{ label: '配送员档案', url: '/pages/delivery/list', aclPath: '/pages/delivery/list', icon: 'user' },
			{ label: 'RFID 盘点', url: '/pages/rfid/sessions', aclPath: '/pages/rfid/sessions', icon: 'search' }
		]
	},
	{
		key: 'finance',
		title: '财务核算',
		items: [
			{ label: '报表中心', url: '/pages/accounting/report-summary', aclPath: '/pages/accounting/report-summary', icon: 'chart' },
			{ label: '对账中心', url: '/pages/accounting/reconciliation-center', aclPath: '/pages/accounting/reconciliation-center', icon: 'search' },
			{ label: '凭证管理', url: '/pages/accounting/voucher-list', aclPath: '/pages/accounting/voucher-list', icon: 'document' },
			{ label: '会计科目', url: '/pages/accounting/account-list', aclPath: '/pages/accounting/account-list', icon: 'list' },
			{ label: '总账查询', url: '/pages/accounting/ledger-general', aclPath: '/pages/accounting/ledger-general', icon: 'search' },
			{ label: '明细账', url: '/pages/accounting/ledger-sub', aclPath: '/pages/accounting/ledger-sub', icon: 'document' },
			{ label: '试算平衡', url: '/pages/accounting/trial-balance', aclPath: '/pages/accounting/trial-balance', icon: 'wallet' },
			{ label: '往来明细', url: '/pages/accounting/receivable-detail', aclPath: '/pages/accounting/receivable-detail', icon: 'list' },
			{ label: '账期管理', url: '/pages/accounting/period-list', aclPath: '/pages/accounting/period-list', icon: 'calendar' }
		]
	},
	{
		key: 'safety_admin',
		title: '安全与系统',
		items: [
			{ label: '企业安全管理', url: '/pages/safety-management/home', aclPath: '/pages/safety-management/home', icon: 'shield' },
			{ label: '入户安全巡检', url: '/pages/home-safety-inspection/home', aclPath: '/pages/home-safety-inspection/home', icon: 'document' },
			{ label: '厂站安全巡检', url: '/pages/station-safety-inspection/home', aclPath: '/pages/station-safety-inspection/home', icon: 'shield' },
			{ label: '操作日志', url: '/pages/log/list', aclPath: '/pages/log/list', icon: 'list' },
			{ label: '用户管理', url: '/pages/user/list', aclPath: '/pages/user/list', icon: 'user' }
		]
	}
]

const QUICK_ACTION_DEFS = {
	sale_create: {
		key: 'sale_create',
		label: '新增销售',
		url: '/pages/sale/edit',
		icon: 'plus',
		tone: 'bg-sales',
		canUse: ({ canAction }) => canAction('/pages/sale/edit', 'create')
	},
	filling_list: {
		key: 'filling_list',
		label: '灌装记录',
		url: '/pages/filling/list',
		icon: 'bottle',
		tone: 'bg-asset',
		canUse: ({ canView, canAction }) => canView('/pages/filling/list') || canAction('/pages/filling/list', 'create')
	},
	boiler_reading: {
		key: 'boiler_reading',
		label: '锅炉抄表',
		icon: 'chart',
		tone: 'bg-asset',
		canUse: ({ canView, canAction }) => canView('/pages/boiler/ledger') && canAction('/pages/boiler/ledger', 'create')
	},
	collection: {
		key: 'collection',
		label: '追款任务',
		url: '/pages/collection/task-list',
		icon: 'credit-card',
		tone: 'bg-finance',
		canUse: ({ canView }) => canView('/pages/collection/task-list')
	},
	receipt_intake: {
		key: 'receipt_intake',
		label: '出纳收款登记',
		url: '/pages/cashier/receipt-intake',
		icon: 'wallet',
		tone: 'bg-finance',
		canUse: ({ canView }) => canView('/pages/cashier/receipt-intake')
	},
	customer_statement: {
		key: 'customer_statement',
		label: '客户对账',
		url: '/pages/customer/list?scene=statement',
		icon: 'wallet',
		tone: 'bg-customer',
		canUse: ({ canView }) => canView('/pages/customer/list')
	},
	vehicle_dispatch: {
		key: 'vehicle_dispatch',
		label: '车辆调度',
		url: '/pages/vehicle/dispatch',
		icon: 'truck',
		tone: 'bg-asset',
		canUse: ({ canView }) => canView('/pages/vehicle/dispatch')
	},
	report_summary: {
		key: 'report_summary',
		label: '财务报表',
		url: '/pages/accounting/report-summary',
		icon: 'chart',
		tone: 'bg-finance',
		canUse: ({ canView }) => canView('/pages/accounting/report-summary')
	},
	reconciliation_center: {
		key: 'reconciliation_center',
		label: '对账中心',
		url: '/pages/accounting/reconciliation-center',
		icon: 'search',
		tone: 'bg-finance',
		canUse: ({ canView }) => canView('/pages/accounting/reconciliation-center')
	},
	mobile_sale: {
		key: 'mobile_sale',
		label: '手机称重销售',
		url: '/pages/pda/sale-create',
		icon: 'plus',
		tone: 'bg-sales',
		canUse: ({ canView, canAction }) => canView('/pages/pda/sale-create') && canAction('/pages/pda/sale-create', 'create')
	}
}

const ROLE_PRIORITY_KEYS = {
	finance: ['receipt_intake', 'customer_statement', 'collection', 'report_summary', 'reconciliation_center', 'sale_create', 'filling_list', 'mobile_sale'],
	superadmin: ['sale_create', 'filling_list', 'vehicle_dispatch', 'collection', 'receipt_intake', 'customer_statement', 'mobile_sale'],
	admin: ['sale_create', 'filling_list', 'collection', 'receipt_intake', 'customer_statement', 'mobile_sale'],
	user: ['sale_create', 'filling_list', 'customer_statement', 'receipt_intake', 'collection', 'mobile_sale']
}

export function buildDashboardNavGroups({ canView = () => false } = {}) {
	return NAV_GROUPS
		.map((group) => ({
			key: group.key,
			title: group.title,
			items: group.items.filter((item) => canView(item.aclPath || item.url))
		}))
		.filter((group) => group.items.length > 0)
}

export function buildRoleQuickActions({ role = 'user', canView = () => false, canAction = () => false } = {}) {
	const normalizedRole = String(role || 'user').trim().toLowerCase()
	const order = ROLE_PRIORITY_KEYS[normalizedRole] || ROLE_PRIORITY_KEYS.user
	const seen = new Set()
	const result = []
	for (const key of [...order, 'boiler_reading']) {
		const def = QUICK_ACTION_DEFS[key]
		if (!def || seen.has(key)) continue
		if (!def.canUse({ canView, canAction })) continue
		seen.add(key)
		result.push({
			key: def.key,
			label: def.label,
			url: def.url,
			icon: def.icon,
			tone: def.tone
		})
	}
	return result
}
