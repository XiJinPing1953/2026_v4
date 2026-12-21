# 钢瓶物理闭环 M0–M4 合入主线与隔离支付宝云验收（未发布生产）

## 结论与状态边界

- **源码状态**：已完成 M0–M4 物理闭环、切流守卫、七轮独立审计修复（含真实生产快照发现的 PDA 蓝牙渠道 `R7-09` 修复）并快进合入 `main`（基线合入提交 `d14f671`，含隔离云抓出的索引修复后续提交）。**未推送远端**。
- **隔离云状态**：已在隔离支付宝云空间 `changdongqiti / env-00jy6b2th3xi` 完成全部 4 组实云探针验收（`all_passed: true`，40 张 `bc1221_*` 隔离表全部清理回读为 `0`，临时验收函数 `crm-bottle-closure-acpt-1221` 已覆盖为 410 禁用入口并验证返回 `410`）。
- **生产状态**：**尚未触碰生产空间 `env-00jxuffegf2n`（`https://xintuonengyuan.com/`）**，未写任何生产业务数据，等待用户批准 15 分钟生产切流窗口后执行发布。

## 隔离支付宝云实测抓出的真实平台问题

1. **`crm_vehicle_cargo_batches.index.json` 对象数组子字段索引类型报错（已修复并入主线）**
   - 隔离云初始化索引时，`bottles.id`、`bottles.no` 写成 `"Type": "array"` 触发支付宝云 `BIZ_EXCEPTION`（`code: 1003`）。
   - 核查全仓 `.index.json` 仅此两处误标；改为 `"Type": "varchar"`（与 `crm_sale_records.index.json` 中 `out_items.bottle_no` 一致）后，在 `env-00jy6b2th3xi` 实云初始化成功。
2. **多文档事务禁止动态建表（已纳入生产发布强约束）**
   - 实云事务触碰尚未上传 Schema 的集合会直接报 `Cannot create namespace ... in multi-document transaction`。
   - 正式切生产时，必须严格先上传全部新/更新 Schema 与 5 组索引，确认初始化完成后再发布云函数与 H5。

## 隔离云实测结果（`env-00jy6b2th3xi`，4/4 通过）

| 探针 | 实测内容 | 耗时 | 结果 |
|---|---|---|---|
| `1_alipay_tx_full_cycle_and_ble_voucher` | 真实支付宝云多文档事务：7 步完整闭合（含 `createMobileV1` 不带 `scale_device_id` 的生产蓝牙格式 `R7-09`）、跨车 422 硬拦截（`R7-02`）、`updateV2` 同事务 `crm_vouchers` 双改 + `voucher_entries.add(array)`、`crm-voucher.updateV1` 事务数组插分录、`postV1`/`unpostV1` 过账保护、`cycleDashboardV1`（`closed_cycles: 1`, `open_cycles: 2`, `out_ble_count: 1 / 0.5 kg`, `ret_ble_count: 1 / 0.5 kg`） | 1,933 ms | PASS |
| `2_alipay_delete_tasks_concurrency_and_period_guard` | `removeV2` 结算失败保留 `status: 'deleting'` 凭证且 `crm-period.closeV1` 拦截 `409`（`R7-03`）；`idx_sale_delete_due_cursor` 复合索引 + 25 条未来退避任务防饥饿；`Promise.all([timing, timing])` 真实双定时并发竞争仅执行 `1` 次；恢复后凭证清空且 `closeV1` 返回 `0` | 386 ms | PASS |
| `3_alipay_filling_gas_inventory_tx` | `crm-filling.batchUpdateDateV1` 真实事务：缺库位/重复库位单瓶原子回滚，合法单瓶与气量库存流水原子提交（`success: 1, failed: 1`） | 173 ms | PASS |
| `4_alipay_bootstrap_scale_and_r704` | `cycleBootstrapRunV1` 规模与跨窗口未归一化重号（`a999`/`A999`）实测：95 瓶扫描（含 30 停用 + 60 活跃 + 2 重号），演练 `71 ms`、实写 `1,295 ms`、`0` 个重号误建头表；外推生产 617 只活跃瓶约 **13.3 秒** | 1,378 ms | PASS |

- 清理回读：`cleanup_collections_checked: 40`，`cleanup_remaining_total: 0`。
- 本地回归（`main`）：`scripts/bottleCycle*.test.cjs` 56/56 通过；扩面 105 文件 1,184/1,186 通过（0 失败，2 跳过）；`checkProjectContext.cjs` 与孤立 H5 构建通过。

## 生产切流 15 分钟窗口执行顺序（待用户授权）

1. **停业务写入 15 分钟**（确认现场暂停 PDA 复秤、装卸、开单及网页改删单）。
2. **先上传数据库资源到 `env-00jxuffegf2n`**：全部新/更新 Schema（`crm_bottle_cycle_config`、`crm_bottle_cycle_heads`、`crm_bottle_cycles`、`crm_sale_delete_tasks`、`crm_vehicle_cargo_batches`、`crm_sale_records`、`crm_fillings` 等）与 5 组 `.index.json`（含已修复的 `crm_vehicle_cargo_batches.index.json`）。
3. **部署云函数**：`crm-sale`、`crm-filling`、`crm-vehicle`、`crm-bottle`、`crm-bottle-movement`、`crm-bottle-anomaly`、`crm-voucher`、`crm-period`、`crm-dashboard`。
4. **发布 H5 前端**并校验双域名资源回读。
5. **存量冷启动与切流**：先执行 `cycleBootstrapRunV1(dry_run: true)` 确认 `0` 冲突 → 执行 `cycleBootstrapRunV1(dry_run: false)`（预计 ~15 秒完成 617 只活跃瓶） → 调用 `cyclePolicyUpdateV1` 切为 `enabled: true, mode: 'enforced', cutoff_day: '<当天>', bypass_legacy_anomaly_after_cutoff: true, use_cycle_head_for_reweigh_guard: true`。
6. **只读抽检与放开现场**：只读验证看板、装车页与凭证接口，恢复现场作业；如遇紧急异常可将 `crm_bottle_cycle_config.active.enabled` 置 `false`（跨车 422 硬拦截与删单/过账守卫保持生效）。
