# 2026-12-21 土山蛋糕 373 号瓶归属恢复与手机销售跨日日期 P0 防护

## 背景与根因

- 2026-12-21 手机销售「土山蛋糕」（`694045c0adf6dbd796e261c5`）回收 373 号瓶时被拦截无法保存打印。
- 根因：2026-12-13 09:25:45 `38u7g` 开具土山蛋糕出瓶单 `fca2b4a6526be8ce1046bffd` 时，因隔夜旧表单/草稿（操作号设备时间 12-12 08:04:06），业务日期 `date` 仍停留在 `2026-12-12`，与 12-12 20:28 灌装单 `fill_55e131c5a783c1e640d9bc0f98862b0a8fcd51fb` 产生同日倒挂，创建时跳过 373 瓶档更新（`bottle_status_skipped_pending_total: 1`），导致 373 档案停留在 `in_station` 且土山蛋糕存瓶标为 `pending: ["373"]`。
- 全量普查 12 月 1 日至 12 月 21 日 319 张 `mobile-sale-v1` 销售单，仅此 1 张存在业务日期早于创建日。

## 一、线上数据处置（已执行并回读）

- 写前原值备份：本地受控 scratch 目录 `bottle-373-before-20261221.json`。
- 通过正式 `crm-bottle/updateV1` 将 373 号瓶（`693fbee16dd837518fa12143`）恢复为 `at_customer` / `694045c0adf6dbd796e261c5`（土山蛋糕），完整保留原销售单 `fca2b4a6526be8ce1046bffd`、车辆流水与收款分配。
- 写后回读核验：
  - 仅归属字段、更新时间及排序辅助字段变化，皮重与三检日期原样保留；
  - 事务生成人工确认日志 `stock-observed-48f8b3b3ca76d5459ba923e794c3334a`（`customer_bottle_stock_observed`）；
  - `crm-sale/getCustomerDepositV1` 回读土山蛋糕存瓶恢复为 `101 / 373`，`pending: []`，`complete: true`。

## 二、P0 程序防护与正式云函数发布

- 后端（`uniCloud-alipay/cloudfunctions/crm-sale/mobileSaleCreate.js`、`index.js`）：
  - 在已有操作号幂等检查之后，对非管理员新建手机销售单增加北京时间业务日校验：拦截未来日期（`MOBILE_SALE_INVALID_DATE`）与过期旧日期（`MOBILE_SALE_STALE_DATE`），保留 `00:00–00:30` 对昨日实际称重/扫码的跨午夜宽限；
  - 灌装复秤标签出瓶增加物理因果校验：销售日期不得早于灌装日期。
- 前端（`src/composables/pda/usePdaSaleForm.js`、`src/composables/pda/usePdaNativeSale.js`、`src/components/domain/pda/PdaNativeSaleView.vue`）：
  - 空白未编辑默认单在切回前台/选客/输入/下一步时自动刷新隔夜旧日期，不覆盖手工改日、原单补录或已冻结提交；
  - 确认页显式展示销售日期，非当天日期醒目提示并提供一键「改为今天」；首次提交非当天日期强制二次确认。
- 验证与发布证据：
  - 回归测试：`scripts/mobileSaleCreate.test.cjs`、`scripts/mobileSaleDraft.test.cjs`、`scripts/pdaNativeSale.test.cjs` 共 **152/152 通过**。
  - `crm-sale` 云函数已发布至支付宝正式空间 `env-00jxuffegf2n`（审计包 `outputs/trust-audit/2026-12-21-mobile-sale-date-guard/`）：`before === preupload` 36/36 SHA-256 一致；仅替换 `index.js`（`83d4a01f8774` → `91337921c83a`）与 `mobileSaleCreate.js`（`2c68372da588` → `f9954c8a84f8`）；上传后 `readback === candidate` **36/36 SHA-256 全量一致**；线上只读真接口 `listV2` 与 `getCustomerDepositV1` 回放 `code: 0`。
  - 未改数据库结构/索引；未修改历史销售单与账务。

## 三、PDA WGT 热更新 1.0.107（208）发布与双域回读

- 版本与范围：`versionName: "1.0.107"`、`versionCode: 208`，适配现有底包 `minNativeVersion: "1.0.90"` ～ `maxNativeVersion: "1.0.106"`。
- 包校验：`verifyPdaWgtCloud.py` 校验 appid（`__UNI__756A841`）、版本（`1.0.107`）与正式云空间 `env-00jxuffegf2n` 初始化通过；与线上 1.0.106 WGT 文件数完全一致（51/51，无增删）。
- 审计与回读（`outputs/trust-audit/pda-wgt-1.0.107-20261221/release-readback.json`）：
  - `crm-pda-1.0.107-861831cb1717.wgt`（`646,965` 字节，SHA-256 `861831cb1717d628d281ca32642ca5b00189f7ed4ea8fe2033f291643a7ab053`）：双域（`env-00jxuffegf2n-static.normal.cloudstatic.cn`、`xintuonengyuan.com`）HTTP 200 与 SHA-256 一致；
  - `pda-updates/latest.json`（`546` 字节，SHA-256 `7118a64f5dc07f95292ed5894247557fb35c507431387da68f88d87c631b957e`）：双域 HTTP 200 与 SHA-256 一致；
  - 完整 APK 仍保持 `1.0.106 / 207` 未变更；真机点击「检查更新」升级及现场验收待进行。
