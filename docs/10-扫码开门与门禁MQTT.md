# 10 · 扫码开门与门禁 MQTT（方案 A 计费版）

> 覆盖：二维码 / 扫码进入 → 登录 → 校验车牌 → 确认开门 → 云函数 → 扣费 → HTTP 桥接 → MQTT → 门禁；
> 工位状态机、计费规则（项目基础价 + 时长费）、60 秒重开规则、door_logs 记录、协议建议与安全建议。

---

## 一、业务规则（已落地，2026-12-24 更新）

| 规则 | 实现 |
|---|---|
| 3 个二维码对应 3 个门 | `bay_1 → 门 1`、`bay_2 → 门 2`、`bay_3 → 门 3`（`bays.gateId`，老数据按 `bay_N` 末尾数字兜底） |
| 扫码进入 → 登录 → 先看是否绑定车牌 | 页面 `pages/gate/gate`：未登录引导登录；`hasPlate=false` 时提示「请先绑定车牌」并跳「我的」 |
| **方案 A：开门自动下单扣款** | 空闲工位扫码/点击 → 确认「是否开门并开始计费」→ 扣「自助精洗」基础价 ¥12（服务端取 `services.price` 为准）→ 建进行中订单 → 占位 → 下发 MQTT |
| **未充值 / 余额不足不能开门** | 开门前校验 `储值余额 + 赠送余额 ≥ 基础价`；不足直接拦截（`gate.scan.reason='balance'`，`needRecharge` 提示还需充值多少），不占位、不下发 |
| **扣款顺序** | 先扣**储值余额**（实付本金 `balance`），不足再扣**赠送余额**（`giftBalance`）；订单记 `balanceUsed / giftUsed` |
| **计费公式** | `总费用 = 项目基础价（12 元） + 时长费`；`时长费 = ceil(已用分钟) × 0.3 元`（不足 1 分钟按 1 分钟，0 秒也按 1 分钟） |
| 计时起点 | 第一次开门（`start`）时 `bays.startedAt = 订单.billingStartAt = 开门时间` |
| **60 秒内同一人同一门：免确认直接开门，重新开始计费（仅一次）** | `gate.scan`：`mode='reopen'` + `noConfirm=true` + `resetBilling=true` → 前端不弹确认直接 `gate.open`；服务端把 `startedAt/billingStartAt` 重置为本次开门时间，`reopenUsed=true`，计费不停止（不结算、不扣费） |
| **免确认已用后，仍在 60 秒内再次开门** | `mode='reopen'`、`noConfirm=false`、`resetBilling=false` → 仍需确认；只开门，计费不停止、不重置计时 |
| **超过 60 秒再次开门 = 停止计费并开门** | `mode='finish'` → 确认后按 `billingStartAt → now` 结算时长费 → 追加扣款 → 订单 `done` → 释放工位 → 开门 |
| 工位使用中仅本人可开，他人不予开门 | `gate.open`：`busy` 且非本人（`occupiedBy` 或订单归属人）→ 403 |
| 再次扫码 / 点击当前工位 → 弹出确认 | 扫码/点击本人使用中的工位：确认弹窗 → 按上面规则执行；点击一律弹确认（不享受免确认） |
| 停止计费时余额不足 | 扣到负（记欠费）：订单 `debt` 记差额；之后 `gate.scan` 按 `基础价 + 欠费 - 余额` 给出 `needRecharge`，充值补足前不能再次开门 |
| 全部操作留记录 | `door_logs`（`type:'gate'`：userId/bayId/gateId/mode/source/reqId/resetBilling/timeFee/ok/topic/time）+ 审计 `audit_logs`（`gate.open`） |

> 说明：原「订单下单 → 开门口令」流程（`order.create`）保持原价、不叠加时长费；按项目 + 时长计费目前只作用于扫码/点击工位（`orders.gateBilling=true`）。

### 工位 / 订单字段

| 集合 | 字段 | 含义 |
|---|---|---|
| `bays` | `gateId` | 门号 `'1'/'2'/'3'`（缺省按 `_id` 末尾数字兜底） |
| `bays` | `occupiedBy` / `orderId` | 当前占用人 / 进行中订单号（门禁开门必建单） |
| `bays` | `startedAt` | 计费起点（第一次开门；60 秒内首次重开时重置） |
| `bays` | `lastOpenAt` / `lastOpenBy` | 最近一次开门时间/人（60 秒窗口） |
| `bays` | `reopenUsed` | 本次占用是否已用过「60 秒内免确认重开（重新开始计费）」机会 |
| `bays` | `lastDurationMs` | 最近一次结束时的使用时长（毫秒） |
| `orders` | `gateBilling` / `basePrice` / `ratePerMin` | 门禁计费订单标记、基础价（12）、分钟单价（0.3） |
| `orders` | `billingStartAt` | 计费起点（重开时重置） |
| `orders` | `usedSeconds` / `timeFee` / `totalPrice` / `price` | 停止计费后的用时（秒）、时长费、合计（`price` 同步为合计） |
| `orders` | `balanceUsed` / `giftUsed` / `debt` | 本金/赠金扣款累计（`balanceUsed` 含欠费）、未收欠费 |

---

## 二、接口（云函数 `api`）

| action | 权限 | 入参 | 返回 |
|---|---|---|---|
| `gate.scan` | 登录（只读，不写审计） | `{ bayId }` | `{ bayId, bayName, gateId, status, hasPlate, canOpen, mode: start\|reopen\|finish, reason: no_plate\|balance\|busy\|disabled, needRecharge, noConfirm, resetBilling, withinMinute, reopenUsed, serviceName, basePrice, ratePerMin, startedAt, usedSeconds, timeFee, totalFee }` |
| `gate.open` | 登录 | `{ bayId, source: 'scan'\|'click' }` | `{ bayId, bayName, gateId, mode, reqId, opened: true, resetBilling, orderId, basePrice, ratePerMin, timeFee, totalPrice, startedAt, usedSeconds }`；失败 400 未绑车牌/已停用，402 余额不足（未充值、欠费未补），403 他人使用中，409 并发被抢，502 下发失败（start 会退款+删单+释放工位） |
| `gate.ping` | 无需登录（诊断） | `{}` | `{ configured, url, bridgeOk, mqttConnected, gates }`（不回显令牌） |

环境变量（云函数 `api`）：`GATE_BRIDGE_URL`（默认 `http://43.142.248.231:50000`）、`GATE_TOKEN`（必须与服务器 `.env` 一致，**未配置时 `gate.open` 直接报错，不会发指令**）。

---

## 三、门禁桥接（服务器 43.142.248.231）

- 部署目录 `/opt/jingjie-gate`，源码在仓库 `deploy/gate/`（`docker compose up -d --build`）
- 容器：`jj-mosquitto`（1883，账号密码认证，`max_connections 20` / `max_keepalive 120`）、`jj-gate-bridge`（50000，HTTP → MQTT + 日志）
- 接口：`POST /api/door/open`（Header `X-Gate-Token`）、`GET /api/logs?limit=50`（token）、`GET /health`
- MQTT 缺省约定：`jingjie/gate/<gate>/cmd` payload `{"cmd":"open","gate":"1","bay":"bay_1","reqId":"GO...","ts":...,"source":"scan","user":"u_xxx"}`；回执 `jingjie/gate/<gate>/ack` `{"reqId":"...","ok":true}`（可选）
- 日志：`/opt/jingjie-gate/data/door_logs.jsonl`（一行一条 JSON，5MB 轮转）

---

## 四、二维码

- 图片：`deploy/gate/qrcodes/door-1.png` / `door-2.png` / `door-3.png`
- 内容：`bay=bay_1` / `bay=bay_2` / `bay=bay_3`
- **当前可用方式**：小程序首页「扫码开门」→ 扫二维码 → 进入 `pages/gate/gate?bay=bay_1`
- 页面同时兼容：`scene=bay_1`（小程序码）、`q=<encodeURIComponent 链接>`（普通链接二维码）、`bay=bay_1`
- **要支持微信「扫一扫」直接进小程序**（二选一，需小程序发布后配置）：
  1. 小程序后台「开发管理 → 开发设置 → 扫普通链接二维码打开小程序」配置链接规则，二维码内容换成对应链接（页面已能解析 `q`）
  2. 云函数调 `wxacode.getUnlimited`（`scene=bay_1`，`page=pages/gate/gate`）生成小程序码

---

## 五、数据与排查

- `door_logs`：`type:'gate'` 为扫码/点击开门记录；`ok:false` 带 `error`（桥接失败原因）
- 审计中心 → `gate.open` 中文名「扫码/点击开门」
- 现场排查：`curl http://43.142.248.231:50000/health` 看 `mqttConnected`；`GET /api/logs` 看最近开门；`tcb fn invoke api` 调 `gate.ping`

---

## 六、设备协议建议（设备端 topic / payload 未定，以下为建议方案）

> 桥接与设备之间的通道是 **MQTT 1883**（云函数 → 桥接是 HTTP 50000）；设备接入 `43.142.248.231:1883`，账号 `gate` / 密码单独发。

| 项 | 建议值 | 说明 |
|---|---|---|
| 下发开门 | `jingjie/gate/1/cmd` | 保留现有缺省（每门独立 topic，设备只订阅自己门号），消息 `{"cmd":"open","gate":"1","reqId":"<唯一>","ts":1766...,"source":"scan\|click"}` |
| 设备回执 | `jingjie/gate/1/ack` | `{"reqId":"<原样带回>","ok":true,"err":""}`，用于确认门已开（`ACK_TIMEOUT_SEC` 可改为 2~3 秒同步等回执） |
| 设备状态 / 遗嘱 | `jingjie/gate/1/status` | 在线 `{"online":true}`；LWT 离线 `{"online":false}`；保留消息 retain=true 便于桥接启动即知在线 |
| QoS / retain | cmd: QoS 1、retain false；status: QoS 1、retain true | cmd 不 retain，避免设备重连后误开历史门 |
| 鉴权 | 每台设备独立账号（如 `door1`/`door2`/`door3`），ACL 只允许订阅自己的 `cmd`、发布自己的 `ack/status` | 现在是一个 `gate` 共用账号；设备定型后可拆 |
| 幂等 | 设备按 `reqId` 去重（5 分钟内重复不重复动作） | 网络重发时避免连开两次 |

如果设备端支持的是其它形式（如 `cmd/open`、Modbus 网关、HTTP 回调），只需改 `deploy/gate/bridge/server.py` 的 `publish_open` 与解析，不影响小程序端。

---

## 七、安全说明（1883 公网开放的加固）

- 1883 目前 `0.0.0.0/0`：因为设备出口 IP 还没定。**设备出口 IP 固定后，建议把防火墙 1883 的来源改成设备出口 IP / 门店宽带 IP**。
- 已做：账号密码（随机 24 位）、`allow_anonymous false`、关闭持久化、`max_connections 20` / `max_keepalive 120`（防连接耗尽）；容器非 root 运行；SSH 22/15122 仅放用户 IP。
- 建议后续：① 设备支持时改 8883 + TLS（或双向证书）；② 云函数出口不固定，50000 保持 token 鉴权，必要时套腾讯云 API 网关；③ 定期 `docker compose pull && up -d` 更新镜像；④ 服务器改用 SSH 密钥登录并关闭密码登录（当前 `PasswordAuthentication yes`，仅已限源 IP）。
