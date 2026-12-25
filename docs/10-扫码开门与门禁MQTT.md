# 10 · 扫码开门与门禁 MQTT（自助洗车计费版）

> 覆盖：二维码 / 扫码进入 → 登录 → 确认开门 → 云函数 → 扣费 → HTTP 桥接 → MQTT → 门禁；
> 工位状态机、计费规则（起步价 5 元含 5 分钟 + 超时 0.5 元/分钟）、再次开门、结束洗车结算、一人一工位、door_logs 记录、协议建议与安全建议。

---

## 一、业务规则（已落地，2026-12-26 更新）

| 规则 | 实现 |
|---|---|
| 3 个二维码对应 3 个门 | `bay_1 → 门 1`、`bay_2 → 门 2`、`bay_3 → 门 3`（`bays.gateId`，老数据按 `bay_N` 末尾数字兜底） |
| 扫码进入 → 登录 | 页面 `pages/gate/gate`：未登录引导登录；**不再要求绑定车牌**（`hasPlate` 仅作信息返回） |
| **开门即收起步价 ¥5（含 5 分钟）** | 空闲工位扫码/点击 → 确认「请将车位摆正，门开后 30 秒自动下落。确认开门并开始计费？」→ 服务端原子占位 → 扣起步价 ¥5 → 建 `in_progress` 订单（`gateBilling:true`）→ 下发 MQTT；失败自动回滚（退款、删单、释放工位） |
| **未充值 / 余额不足不能开门** | 开门前校验 `储值余额 + 赠送余额 ≥ 起步价 5 元`；不足直接拦截（`gate.scan.reason='balance'`，`needRecharge` 提示还需充值多少），不占位、不下发 |
| **扣款顺序** | 先扣**储值余额**（实付本金 `balance`），不足再扣**赠送余额**（`giftBalance`）；订单记 `balanceUsed / giftUsed` |
| **计费公式** | `当前费用 = 起步价 5 元 + 超时费`；`超时费 = ceil(max(0, 已用秒数 - 300) / 60) × 0.5 元`（超出部分不足 1 分钟按 1 分钟；5 分钟内超时费为 0） |
| **计时常量** | `GATE_BILLING = { serviceId:'svc_self', startFee:5, freeSeconds:300, ratePerMin:0.5 }`（云函数 `cloudfunctions/api/index.js` 与本地 `utils/store.js` 两处必须一致） |
| 正计时 | 洗车页显示 `已用 mm:ss`（正计时）+ `当前费用 ¥X`，由订单/工位 `startedAt` 计算，退出重进不丢 |
| **一人一工位** | `gate.scan` / `gate.open` 先查 `bays where status:'busy' && occupiedBy:userId`：已在其它工位使用中 → 扫码 `reason='other_bay'`（带 `otherBayName`），开门 409 提示「你正在「X」使用中，请先结束后再开其它工位」 |
| 工位使用中仅本人可开，他人不予开门 | `gate.open`：`busy` 且非本人（`occupiedBy` 或订单归属人）→ 403；`gate.finish` 非本人 → 403 |
| **本人使用中再次开门 = 只开门** | `mode='reopen'`：只更新 `lastOpenAt/lastOpenBy` 并下发开门；**计费不停止、不重置计时、不重复扣费**；前端洗车页底栏「再次开门」按钮即走此流程 |
| **结束洗车 = 结算并释放工位** | 洗车页「结束洗车」→ 确认「确定开门？门开后 30 秒自动下落。」→ `gate.finish`：先下发开门（`source:'finish'`），**门开了才结算** → 扣超时费（可扣成欠费）→ 订单 `done`（`price = 起步价 + 超时费`，记 `timeFee / usedSeconds / balanceUsed / giftUsed / debt`）→ 释放工位 → `door_logs mode:'finish'`；桥接失败返回 502，不扣费，可重试 |
| 超时扣成欠费 | `gate.finish` 扣超时费允许扣到负（`debt` 记差额）；之后 `gate.scan` 按 `起步价 + 欠费 - 余额` 给出 `needRecharge`，充值补足前不能再次开门 |
| 自助洗车没有洗车照片 | `pages/wash/wash`：`isSelf`（`order.gateBilling` 或 `serviceId==='svc_self'` 或名称含「自助」）时隐藏「洗车照片」添加区 |
| 全部操作留记录 | `door_logs`（`type:'gate'`：userId/bayId/gateId/mode(`start/reopen/finish`)/source/reqId/timeFee/ok/topic/time）+ 审计 `audit_logs`（`gate.open` / `gate.finish`） |

> 说明：原「订单下单 → 开门口令」流程（`order.create`）保持按次计费、不叠加时长费；起步价 + 超时计费只作用于扫码/点击工位（`orders.gateBilling=true`）。
> 「现场排队叫号」入口已在用户端首页隐藏（`goQueue` 保留，后台排号接口不变）。

### 工位 / 订单字段

| 集合 | 字段 | 含义 |
|---|---|---|
| `bays` | `gateId` | 门号 `'1'/'2'/'3'`（缺省按 `_id` 末尾数字兜底） |
| `bays` | `occupiedBy` / `orderId` | 当前占用人 / 进行中订单号（门禁开门必建单） |
| `bays` | `startedAt` | 计费起点（第一次开门时间；再次开门不重置） |
| `bays` | `lastOpenAt` / `lastOpenBy` | 最近一次开门时间/人 |
| `bays` | `lastDurationMs` | 最近一次结束时的使用时长（毫秒） |
| `orders` | `gateBilling` / `startFee` / `freeSeconds` / `ratePerMin` | 门禁计费订单标记、起步价（5）、含时秒数（300）、分钟单价（0.5）；`basePrice` 同起步价（兼容旧字段） |
| `orders` | `billingStartAt` / `startedAt` / `finishedAt` | 计费起点、开始时间、结束时间 |
| `orders` | `usedSeconds` / `timeFee` / `totalPrice` / `price` | 结束时写入：用时（秒）、超时费、合计（`price` 同步为合计）；开门时先记 `price = 起步价` |
| `orders` | `balanceUsed` / `giftUsed` / `debt` | 本金/赠金扣款累计（`balanceUsed` 含欠费）、未收欠费 |

---

## 二、接口（云函数 `api`）

| action | 权限 | 入参 | 返回 |
|---|---|---|---|
| `gate.scan` | 登录（只读，不写审计） | `{ bayId }` | `{ bayId, bayName, gateId, status, hasPlate, canOpen, mode: 'start'\|'reopen'\|'', reason: ''\|'balance'\|'other_bay'\|'busy'\|'disabled', needRecharge, otherBayName, serviceName, startFee:5, freeSeconds:300, ratePerMin:0.5, basePrice:5, startedAt, usedSeconds, timeFee, currentFee }`；`currentFee` 只在 `mode='reopen'` 时给出当前合计 |
| `gate.open` | 登录 | `{ bayId, source: 'scan'\|'click' }` | `{ bayId, bayName, gateId, mode: 'start'\|'reopen', reqId, opened: true, orderId, startFee, freeSeconds, ratePerMin, basePrice, timeFee, totalPrice, startedAt, usedSeconds, currentFee }`；失败 400 已停用/项目下架，402 余额不足（`储值余额不足，还需充值 ¥X`），403 他人使用中，409 一人一工位 / 并发被抢，502 下发失败（start 会退款+删单+释放工位） |
| `gate.finish` | 登录 | `{ bayId }` | `{ bayId, bayName, gateId, mode: 'finish', reqId, opened: true, orderId, startFee, freeSeconds, ratePerMin, usedSeconds, timeFee, totalPrice }`；失败 400 当前没有进行中的洗车，403 非本人，502 下发失败（不结算，可重试） |
| `gate.ping` | 无需登录（诊断） | `{}` | `{ configured, url, bridgeOk, mqttConnected, gates }`（不回显令牌） |

环境变量（云函数 `api`）：`GATE_BRIDGE_URL`（默认 `http://43.142.248.231:50000`）、`GATE_TOKEN`（必须与服务器 `.env` 一致，**未配置时 `gate.open` / `gate.finish` 直接报错，不会发指令**）。

---

## 三、门禁桥接（服务器 43.142.248.231）

- 部署目录 `/opt/jingjie-gate`，源码在仓库 `deploy/gate/`（`docker compose up -d --build`）
- 容器：`jj-mosquitto`（1883，账号密码认证，`max_connections 20` / `max_keepalive 120`）、`jj-gate-bridge`（50000，HTTP → MQTT + 日志）
- 接口：`POST /api/door/open`（Header `X-Gate-Token`）、`GET /api/logs?limit=50`（token）、`GET /health`
- MQTT 缺省约定：`jingjie/gate/<gate>/cmd` payload `{"cmd":"open","gate":"1","bay":"bay_1","reqId":"GO...","ts":...,"source":"scan|click|finish","user":"u_xxx"}`；回执 `jingjie/gate/<gate>/ack` `{"reqId":"...","ok":true}`（可选）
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

- `door_logs`：`type:'gate'` 为扫码/点击开门记录，`mode` 为 `start`（首次开门）/ `reopen`（再次开门）/ `finish`（结束洗车）；`ok:false` 带 `error`（桥接失败原因）；`timeFee` 为本次结算的超时费
- 审计中心 → `gate.open`「扫码/点击开门」、`gate.finish`「结束洗车」
- 现场排查：`curl http://43.142.248.231:50000/health` 看 `mqttConnected`；`GET /api/logs` 看最近开门；`tcb fn invoke api` 调 `gate.ping`

---

## 六、设备协议建议（设备端 topic / payload 未定，以下为建议方案）

> 桥接与设备之间的通道是 **MQTT 1883**（云函数 → 桥接是 HTTP 50000）；设备接入 `43.142.248.231:1883`，账号 `gate` / 密码单独发。

| 项 | 建议值 | 说明 |
|---|---|---|
| 下发开门 | `jingjie/gate/1/cmd` | 保留现有缺省（每门独立 topic，设备只订阅自己门号），消息 `{"cmd":"open","gate":"1","reqId":"<唯一>","ts":1766...,"source":"scan\|click\|finish"}` |
| 设备回执 | `jingjie/gate/1/ack` | `{"reqId":"<原样带回>","ok":true,"err":""}`，用于确认门已开（`ACK_TIMEOUT_SEC` 可改为 2~3 秒同步等回执） |
| 设备状态 / 遗嘱 | `jingjie/gate/1/status` | 在线 `{"online":true}`；LWT 离线 `{"online":false}`；保留消息 retain=true 便于桥接启动即知在线 |
| QoS / retain | cmd: QoS 1、retain false；status: QoS 1、retain true | cmd 不 retain，避免设备重连后误开历史门 |
| 鉴权 | 每台设备独立账号（如 `door1`/`door2`/`door3`），ACL 只允许订阅自己的 `cmd`、发布自己的 `ack/status` | 现在是一个 `gate` 共用账号；设备定型后可拆 |
| 幂等 | 设备按 `reqId` 去重（5 分钟内重复不重复动作） | 网络重发时避免连开两次 |
| 开/关门时序 | 设备收到 `cmd:open` 后开门，30 秒后自动下落关门 | 与前端提示「门开后 30 秒自动下落」一致；门禁板固件需内置 30 秒自动关门（或由桥接补一条 `cmd:close` 定时指令，二选一） |

如果设备端支持的是其它形式（如 `cmd/open`、Modbus 网关、HTTP 回调），只需改 `deploy/gate/bridge/server.py` 的 `publish_open` 与解析，不影响小程序端。

---

## 七、安全说明（1883 公网开放的加固）

- 1883 目前 `0.0.0.0/0`：因为设备出口 IP 还没定。**设备出口 IP 固定后，建议把防火墙 1883 的来源改成设备出口 IP / 门店宽带 IP**。
- 已做：账号密码（随机 24 位）、`allow_anonymous false`、关闭持久化、`max_connections 20` / `max_keepalive 120`（防连接耗尽）；容器非 root 运行；SSH 22/15122 仅放用户 IP。
- 建议后续：① 设备支持时改 8883 + TLS（或双向证书）；② 云函数出口不固定，50000 保持 token 鉴权，必要时套腾讯云 API 网关；③ 定期 `docker compose pull && up -d` 更新镜像；④ 服务器改用 SSH 密钥登录并关闭密码登录（当前 `PasswordAuthentication yes`，仅已限源 IP）。
