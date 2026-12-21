# 2026-12-22 钢瓶物理闭环 M0–M4 生产正式发布与切流交接

## 发布结论与状态

- **发布时间**：北京时间 `2026-12-22 00:34` 至 `00:55`（夜间低峰切流窗口）。
- **目标生产空间**：支付宝正式空间 `env-00jxuffegf2n`（`https://xintuonengyuan.com/`）。
- **发布源码基线**：`main` 提交 `5d9c367004b6d1cc242691fbc`（包含 M0–M4 物理闭环、七轮独立审计修复、PDA 蓝牙渠道 `R7-09` 修复及隔离云抓出的索引修复）。
- **策略状态**：已正式切换为 **`enforced` 全量切流**（`enabled: true`, `mode: 'enforced'`, `cutoff_day: '2026-12-22'`, `bypass_legacy_anomaly_after_cutoff: true`, `use_cycle_head_for_reweigh_guard: true`, `revision: 1`），2026-12-22 起新周期业务已拆除旧流转业务约束，仅保留物理闭环与硬防线。

## 逐项发布与回读证据

证据包保存在本机 `outputs/trust-audit/2026-12-22-bottle-closure-release/`（含 `before/` 10 函数发布前备份、`readback/` 10 函数发布后回读、`db-upload.json`、`fn-upload-readback.json`、`h5-dual-domain-readback.json`、`prod-bootstrap-dryrun.json`、`prod-bootstrap-exec.json`、`prod-cutover-and-smoke.json`）。

1. **发布前备份与基线核对**
   - 完整备份现网 10 个受影响云函数至 `before/`，逐文件对比 `32b31de` 基线：无未合入线上热修，定时触发器配置完全保留。
2. **数据库 Schema（9/9）与索引（4/5）**
   - 9 份 Schema 全部上传成功：`crm_bottle_cycle_config`、`crm_bottle_cycle_heads`、`crm_bottle_cycles`、`crm_sale_delete_tasks`、`crm_fillings`、`crm_sale_records`、`crm_vehicle_cargo_batches`、`crm_vouchers`、`crm_web_sale_operations`。
   - 4 组关键索引初始化成功：`crm_bottle_cycle_heads.index.json`、`crm_bottle_cycles.index.json`、`crm_sale_delete_tasks.index.json`、`crm_vehicle_cargo_batches.index.json`（含 `varchar` 修复）。
   - 例外说明：`crm_sale_records.index.json` 在现网已存在存量索引，全量初始化返回支付宝云 `BIZ_EXCEPTION`（`code: 1003`）。为避免影响现网既有销售索引未做强制覆盖；所增 2 项（`idx_bottle_cycle_out_items_no`、`idx_bottle_cycle_back_items_no`）仅为非唯一查询加速索引，不影响正确性，后续可在支付宝云控制台增量补建。
3. **云函数（10/10，186/186 文件 SHA-256 回读一致）**
   - `crm-bottle-anomaly`（11/11）、`crm-bottle-movement`（20/20）、`crm-bottle`（17/17，发现旧热容器后重推收敛 10/10）、`crm-customer-settlement`（31/31）、`crm-customer`（12/12）、`crm-filling`（34/34）、`crm-period`（4/4）、`crm-sale`（40/40）、`crm-vehicle`（12/12）、`crm-voucher`（5/5）。
4. **H5 前端托管与双域名回读**
   - 构建号：**`1797871402773-c1fbcf5f`**（`sourceCommit: 5d9c367004b6...`, `sourceDirty: false`），上传 `247 / 247` 文件（失败 `0`）。
   - 双域名校验：`https://env-00jxuffegf2n-static.normal.cloudstatic.cn` 与 `https://xintuonengyuan.com` 均 **247 / 247 通过**（228 项精确 SHA-256 一致 + 19 项支付宝 CDN CSS 2 字节交付变体，0 失败）。
5. **存量冷启动与 `enforced` 切流**
   - 演练（`dry_run: true`，`plan_id: prod_boot_20261222_01`）：扫描 `1,089` 只钢瓶（11 页，17.5 秒），**`conflict_count: 0`**。
   - 正式建头表（`dry_run: false`）：扫描 `1,089` 只钢瓶，成功创建 **`615` 只在用活跃瓶头表**（474 只停用瓶自动跳过），**`conflict_count: 0`**，耗时 `57.3 秒`。
   - 策略切换与回读：`crm-bottle.cyclePolicyUpdateV1` → `cyclePolicyGetV1` 核实 `enabled: true, mode: enforced, cutoff_day: 2026-12-22, bypass_legacy_anomaly_after_cutoff: true, use_cycle_head_for_reweigh_guard: true`。
6. **生产只读抽检（未写入任何生产测试业务单）**
   - `crm-bottle-movement.cycleDashboardV1`：**10/10** 容器收敛，`complete: true`，`cycle_count: 615`, `open_count: 615`, `anomaly_count: 0`, `missed_unload_pending_count: 0`。
   - `crm-bottle-movement.cycleDetailV1(101)`：`code: 0`, `head_state: at_customer`。
   - `crm-sale.listV2`（`code: 0`, `total: 8,152`）、`crm-filling.listV1`（`code: 0`, `total: 18,626`）、`crm-vehicle.listV1`（`code: 0`, `count: 10`）、`crm-vehicle.cargoPilotScope`（`code: 0`）、`crm-voucher.listV1`（`code: 0`, `total: 997`）。

## 现场验收边界与应急回退

- **现场验收待观察项**：今日（2026-12-22）白天首轮真实 PDA 灌装复秤、装车、蓝牙出/回瓶、卸车、回瓶复秤闭合循环，以及网页「损耗分析 → 物理闭环」看板首日实测数据。
- **应急一键降级**：如遇紧急现场问题，超管可调用 `crm-bottle.cyclePolicyUpdateV1` 将 `enabled` 置为 `false` 或 `mode` 切回 `shadow`（跨车 422 硬拦截与删单/过账守卫保持生效）；如需函数级回滚，按 `outputs/trust-audit/2026-12-22-bottle-closure-release/before/` 恢复对应云函数并重新回读校验。
