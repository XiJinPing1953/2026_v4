# 2026-12-15 指定客户范围开关支付宝云 `hiddenRows` 修复与发布

## 现象与根因
- 开启「仅显示指定客户」开关（`enabled: true, version: 1, list_count: 24`）后，普通管理员账号 `B001` 打开「客户对账」和「客户档案」提示 `记录不存在或不在可见范围内` 且列表为空；只读探测实测 `crm-customer.listV1` 统计接口返回 24 户，但列表全部 24 页与白名单 `getV1` 均返回 `404`，`crm-sale.listV2` 返回 0 条。
- 根因在 `common/customerDirectoryScope.js` 的 `hiddenRows()` 使用 `c.or([{ is_hidden: true }, { _id: c.nin(ctx.ids) }])` 查询范围外客户。在真实支付宝云上，`_id` 位于 `or + nin` 中未能排除白名单 `_id`，导致 24 户白名单也被读入 `hiddenRows`；`hiddenTextMatcher` 仅过滤 `!ctx.names.has(token)` 未过滤白名单 `_id`，从而把所有含白名单 `_id` 的响应误判为越权并报 `404`，同时依赖 `hiddenRows` 的销售查询将白名单一并排除。

## 修复与验证
- 源码修改：`common/customerDirectoryScope.js` 及全部 19 个云函数的 `customerDirectoryScopeLocal.js`，将 `hiddenRows()` 改为无条件分页读取 `crm_customers` 并在 JS 中按 `row.is_hidden === true || !ctx.allowed.has(row._id)` 精确过滤；`hiddenTextMatcher` 同步增加 `!ctx.allowed.has(token)` 防御。
- 回归测试：`scripts/customerDirectoryVisibility.test.cjs` 新增支付宝云 `_id + nin` 回归用例，11/11 项通过。
- 生产发布（`env-00jxuffegf2n`）：基于各自线上当前包仅增量替换 `customerDirectoryScopeLocal.js`，19 个云函数共 253 个文件全部完成 `before` 备份、`preupload` 校验、上传与逐文件 SHA-256 `readback` 核验。证据保存在 `outputs/trust-audit/2026-12-15-directory-scope-fix/`（`receipt-cloud.json`、`live-verify-b001.json`）。无需发布 H5。
- 线上只读验收（`B001`）：
  - `crm-customer.listV1`（客户对账 & 客户档案）：均返回 `code: 0, total: 24, rows: 24`，24 户全部匹配白名单；
  - `crm-customer.getV1`：白名单客户 `昊天干真空` 返回 `code: 0`，非白名单客户返回 `code: 404`；
  - `crm-sale.listV2`：返回 `code: 0, total: 2743`，抽样记录全部属于白名单客户；
  - Chrome 刷新 `B001`「客户对账」页面已实查显示 24 户且无报错提示。
