# 2026-12-22 冷启动误判 28 瓶复位与闭环销售单索引查询修复

## 现象与核查结论

- **现象**：2026-12-22 下午现场在 PDA「回瓶复秤」称重时，约 18 只昨日回瓶钢瓶（含 `124` 号瓶）被拦截报错 `当前状态为「在站重瓶(待装车)」，不能直接做回瓶复秤`。
- **线上只读核查**：全量核对当日凌晨冷启动产生的 45 只 `at_station_full` 活跃瓶后确认：
  - **28 只**被冷启动误判为 `at_station_full`（实际灌装后均有销售出瓶与回瓶记录，瓶档已为 `in_station`）：
    - 18 只 2026-12-21 回瓶普通瓶：`3, 62, 89, 93, 124, 132, 143, 144, 164, 176, 182, 184, 249, 261, 362, 376, 378, 384`
    - 10 只 2026-12-14 / 12-19 回瓶浩诺大瓶：`288, 289, 291, 292, 293, 299, 311, 312, 315, 316`
  - **17 只**最新流转确实为 `fill`（状态正确，未动）。

## 代码根因

- `crm-bottle/cycleAdminOps.js`（存量冷启动）与 `common/bottleCycleReplay.js`（单瓶重放 `rebuildBottleCycleInTx`）查询 `crm_sale_records` 时使用了嵌套数组点号条件 `'out_items.bottle_no': cmd.in(...)` / `'back_items.bottle_no': cmd.in(...)`。
- 支付宝云数据库对该类嵌套数组点号查询会静默漏查，导致冷启动未读到销售出/回瓶单，误以为旧灌装未被消费（`latestFillIsUnconsumed = true`），并命中 `retHead.consumed_filling_id === latestFill._id` 被误判为 `at_station_full`。

## 执行与验证证据

证据目录：`outputs/trust-audit/2026-12-22-bootstrap-full-reset/`

1. **28 瓶受审计盘点复位（已生效并回读）**
   - 复位前原值快照：`before-28-bottles.json`；执行记录：`reset-results.json`；写后逐瓶回读：`after-28-bottles.json`。
   - 经用户确认后，调用 `crm-bottle.cycleAdminResetV1`（带精确 `expected_revision: 1` 与固定幂等 `operation_id: reset_20261222_bootfix_<no>`）将 28 瓶复位为 `at_station_unloaded`（「在站已卸车(待回瓶复秤)」），不动任何原销售/灌装/流转单。
   - 回读核验：**28 / 28** 瓶现态均为 `at_station_unloaded`（`revision: 1 → 2`）；闭环看板 `at_station_full` 从 `45` 降至 `17`，`at_station_unloaded` 从 `172` 增至 `200`。

2. **代码根治与自动化回归（58/58 通过）**
   - 在 `common/bottleCycleReplay.js` 新增 `readSalesByBottleNosInTx`，当 `crm_sale_bottle_refs.coverage_v1.phase === 'ready'` 时通过主键范围索引扫描并批量水合 `crm_sale_records` 完整原单，仅在无索引表（本地旧 mock）时回退原查询；同步至 `crm-bottle`、`crm-filling`、`crm-sale`、`crm-vehicle` 四个云函数的 `bottleCycleReplayLocal.js`，并更新 `crm-bottle/cycleAdminOps.js`。
   - 新增专项回归 `scripts/bottleCycleSaleRefs.test.cjs`（模拟支付宝云嵌套数组点号查询静默返回空集），与 `bottleCycle.test.cjs`、`bottleCycleM1~M4.test.cjs` 合计 **58/58 通过**。

3. **生产云函数发布与回读（103/103 文件 SHA-256 一致）**
   - 基于生产 `before/` 备份仅替换本次变更文件，上传至正式空间 `env-00jxuffegf2n` 并全量下载 `readback/` 逐文件 SHA-256 核对（`fn-upload-readback.json`）：
     - `crm-bottle`: 17/17 一致
     - `crm-filling`: 34/34 一致
     - `crm-sale`: 40/40 一致
     - `crm-vehicle`: 12/12 一致
   - 线上只读真接口回放（`post-release-smoke.json`）：
     - `crm-bottle.cycleBootstrapRunV1({ dry_run: true, max_bottles: 100 })`: `code: 0`, `conflict_count: 0`
     - `crm-bottle-movement.cycleDashboardV1`: `at_station_full: 17`, `at_station_unloaded: 200`, `stuck_count: 0`
     - `crm-filling.capabilitiesV1` / `crm-sale.listV2` / `crm-vehicle.listV1`: 均为 `code: 0`。

## 验收边界

- **源码已实现 / 测试已通过 / 生产已发布与只读回放已通过**；**现场 PDA 实盘对这批瓶子重新扫码做回瓶复秤**待现场实际操作确认。
