# 新拓能源 · 独立五车与气瓶轨迹原型（JT/T 808 主线）

本目录为完全独立的只读定位查询服务与地图原型，**不修改、不合并、不部署至正式 CRM**，且零依赖 Chrome 扩展或华兰网页抓取。

## 启动方式

```bash
# 默认模式：经本机已授权 SSH 只读读取 ECS /var/lib/xt809/points.db，
# 并经本地已授权 scripts/lib/crmCloudClient.cjs 只读读取正式 CRM 车存与流水。
# 仅监听回环地址 127.0.0.1:18765，不新增任何公网端口。
node apps/fleet-track/server.js
```

启动后在浏览器打开 `http://127.0.0.1:18765/`。

### 可选环境变量

| 变量 | 说明 | 默认值 |
|---|---|---|
| `FLEET_TRACK_PORT` | 本地回环监听端口 | `18765` |
| `FLEET_TRACK_TOKEN` | 可选只读接口鉴权令牌（传入 `X-Fleet-Token`） | 空（仅回环使用） |
| `FLEET_TRACK_DB_MODE` | `ssh-ro`（ECS SSH 只读）或 `sqlite`（本地只读库） | `ssh-ro` |
| `FLEET_TRACK_DB_PATH` | SQLite 文件路径 | `/var/lib/xt809/points.db` |
| `FLEET_TRACK_SSH_HOST` | 已授权 SSH 主机 | `root@47.94.226.70` |

## 运行测试与实测验收

```bash
# 1. 离线单元测试 + 模拟 SQLite 与回环 HTTP 测试（零外网依赖）
node --test apps/fleet-track/tests/fleetTrack.test.js

# 2. 真实 ECS 808 定位库 + 正式 CRM 只读回归验收（零写入）
node apps/fleet-track/scripts/verifyReal.cjs
```

## 安全与边界

- 严格只读：所有 HTTP API 仅允许 `GET`，SQLite 以 `mode=ro` 打开，CRM 仅调用只读查询接口。
- 仅允许五车白名单（完整车牌与前导零 808 标识精确匹配），单次查询跨度上限 48 小时。
- 808 数据新鲜度与 809 联调状态独立展示，不将 809 密码待修正显示为定位系统离线。
- 视频入口仅跳转 `http://4g.sjzhlkj.cn:9999/` 纯链接，不携带任何账号、密码或会话凭据。
