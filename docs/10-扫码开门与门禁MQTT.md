# 10 · 扫码开门与门禁 MQTT（自助洗车计费版）

> 覆盖：二维码 / 扫码进入 → 登录 → 确认开门 → 云函数 → 扣费 → HTTP 桥接 → MQTT → 门禁；
> 工位状态机、计费规则（起步价 5 元含 5 分钟 + 超时 0.5 元/分钟）、**统一订单（追加服务 extras + 结束统一结算）**、再次开门、一人一工位、door_logs 记录、协议建议与安全建议。
> 2026-12-27 更新：扫码与点工位为同一种开门；开门口令（`door.open`）已下线；一次洗车一张订单，追加服务结束统一结算；结束先开回原门。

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
| 一人一工位（下单入口也拦截） | `order.create`：若本人已有进行中工位（`status:'busy' && occupiedBy:userId`）→ 409 提示先结束或改用追加服务；`order.create(addon:true)` 改走 `orderAddItem`（不占新工位）；`gate.open(mode:'addon')` 按本人 busy 工位找订单（传入别的 `bayId` 被忽略） |
| **本人使用中再次开门 = 只开门** | `mode='reopen'`：只更新 `lastOpenAt/lastOpenBy` 并下发开门；**计费不停止、不重置计时、不重复扣费**；前端洗车页底栏「再次开门」按钮即走此流程 |
| **再次开门 40 秒时间窗** | 距上次开门（`bays.lastOpenAt`，首次开门 / 上次再次开门）**超过 40 秒**即不可再开：`gate.scan` 返回 `reason='reopen_expired'`、`reopenRemainMs=0`、`reopenExpired=true`、`canOpen=false`；`gate.open` 返回 `400 已超过再次开门时间`。洗车页按钮倒计时到期后置灰显示「已超过再次开门时间」，点击 toast 同文案；再次开门成功后以当前时间为新的窗口起点再计 40 秒 |
| **一次洗车 = 一张订单** | 追加服务（`order.addItem` / `order.create(addon:true)` / `gate.open(mode:'addon')`）都记到当前进行中订单：`orders.extras`（`{id,serviceId,serviceName,price,qty,amount,time}`）+ `extrasAmount`，**追加时立即扣款**（储值→赠送→欠费，允许扣成负）；不占新工位、不下发开门 |
| **结束洗车 = 统一结算并释放工位** | 洗车页「结束洗车」→ `gate.open(mode:'finish')`（= `gate.finish`）：先下发**开回原来的门**（`source:'finish'`），**门开了才结算** → 扣 `超时费 + 附加服务`（起步价开门时已扣，不重复扣）→ 订单 `done`（`totalPrice = 起步价 + 超时费 + extrasAmount`、`price` 同步合计，记 `timeFee / usedSeconds / extrasAmount / balanceUsed / giftUsed / debt`）→ 释放工位 → `door_logs mode:'finish'`；桥接失败返回 502，不扣费，可重试 |
| **进行中自助单不能走订单接口** | `order.finish` / `order.cancel` 对 `gateBilling && status==='in_progress'` 单据返回 409（必须走结束洗车：先开门再结算） |
| **开门口令已下线** | `door.open` 返回 410「开门口令已停用，请升级小程序后扫码或点工位开门」；页面 `pages/door` 改为提示页（无口令输入），`canGo` 时跳 `pages/gate/gate?bay=<bayId>` |
| 超时扣成欠费 | `gate.finish` 扣超时费允许扣到负（`debt` 记差额）；之后 `gate.scan` 按 `起步价 + 欠费 - 余额` 给出 `needRecharge`，充值补足前不能再次开门 |
| 洗车照片=正面判定（2026-12-28 改） | `pages/wash/wash`：只有明确是「人工洗车」才渲染照片栏（`isManual`）：非 `gateBilling`、服务 id/名称不含 self/自助，且 id/名称含 manual/人工或订单标 `manual`。**默认不加载**，判定不到也不显示（不再用「非自助即人工」反向兜底，避免网络/字段缺失时误显示） |
| 全部操作留记录 | `door_logs`（`type:'gate'`：userId/bayId/gateId/mode(`start/reopen/addon/finish`)/source/reqId/timeFee/ok/topic/time）+ 审计 `audit_logs`（`gate.open` / `gate.finish` / `order.addItem`） |

> 说明：原「订单下单 → 开门口令」流程已废弃——扫码与点击工位都是 `gate.open`（`source` 仅记 `scan`/`click`），同走 MQTT 开门；普通 `order.create` 仅在本人**未在洗车中**时可用（建 `paid` 单占工位，随后扫码/点工位开门）；本人洗车中下单会被 409 拦住，需改用追加服务（`order.addItem` / `addon:true`）。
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
| `orders` | `extras` / `extrasAmount` | 追加服务明细数组 `{id,serviceId,serviceName,price,qty,amount,time}`、累计金额（结束时并入 `settleFee` 与 `totalPrice`） |

---

## 二、接口（云函数 `api`）

| action | 权限 | 入参 | 返回 |
|---|---|---|---|
| `gate.scan` | 登录（只读，不写审计） | `{ bayId }` | `{ bayId, bayName, gateId, status, hasPlate, canOpen, mode: 'start'\|'reopen'\|'', reason: ''\|'balance'\|'other_bay'\|'busy'\|'disabled'\|'reopen_expired', needRecharge, otherBayName, otherBayId, otherOrderId, orderId, serviceName, startFee:5, freeSeconds:300, ratePerMin:0.5, reopenWindowMs:40000, reopenRemainMs, reopenExpired, basePrice:5, startedAt, usedSeconds, timeFee, extrasAmount, totalPrice, currentFee }`；`otherBayId/otherOrderId` 在他人使用中且本人也在别处洗车时给出（提示先结束原订单）；`mode='reopen'` 时 `totalPrice = 5 + 超时费 + extrasAmount`；`reopenRemainMs` 为距再次开门窗口关闭的剩余毫秒（`reopen_expired` 时为 0） |
| `gate.open` | 登录 | `{ bayId, source?: 'scan'\|'click', mode?: ''\|'reopen'\|'addon'\|'finish', serviceId?, qty?, addon? }` | 统一入口：`mode` 空/`reopen` → 开门（start/reopen）；`mode:'addon'`（或 `addon:true` + `serviceId`）→ 追加服务到本人当前订单；`mode:'finish'` → 结束洗车统一结算。返回含 `mode, reqId, opened, orderId, bayId, bayName, gateId, startFee, freeSeconds, ratePerMin, timeFee, extrasAmount, extras?, settleFee?, totalPrice, usedSeconds, currentFee`；失败 400 已停用/项目下架/当前没有进行中的洗车/已超过再次开门时间，402 余额不足，403 他人使用中，409 一人一工位 / 并发被抢，502 下发失败（start 会退款+删单+释放工位） |
| `gate.finish` | 登录 | `{ bayId, payMethod?: 'balance'\|'wxpay', settleOrderId?, paid? }` | 保留（内部同 `gate.open(mode:'finish')`）：先开回原门再结算；`payMethod='balance'`（默认）返回 `{ mode:'finish', opened:true, orderId, usedSeconds, timeFee, extrasAmount, extras, settled, settleFee, totalPrice, payMethod:'balance' }`。`payMethod='wxpay'` 为两段式：① 不带 `paid` → 仅统一下单，返回 `{ mode:'prepay', payMethod:'wxpay', settleOrderId, payment, settleFee, totalPrice, usedSeconds, timeFee, extrasAmount, extras }`（不扣款、不开门、订单/工位不动；未配置 `WX_MCH_ID` → 503）；② 支付成功后带 `{ settleOrderId, paid:true }` → 校验 `settings/wxpay_<settleOrderId>` 状态为 paid 且本人/工位/金额一致 → 开门 + 结算（不扣储值，订单记 `settlePayMethod:'wxpay'`、`wxpayPaid`、`wxpayOrderId`），未核销 → 402。失败 400 当前没有进行中的洗车，403 非本人，502 下发失败（不结算，可重试） |
| `gate.checkout` | 登录（只读，不写审计） | `{ bayId }` | 结算页明细：`{ orderId, bayId, bayName, gateId, startFee, usedSeconds, timeFee, extrasAmount, extras, totalPrice, settleFee, balance, giftBalance, totalBalance, wxpayEnabled }`；失败 400 无进行中洗车，403 非本人 |
| `gate.payConfirm` | 登录 | `{ bayId, settleOrderId }` | 微信支付结算确认：校验 prepay 记录（本人/工位/金额）→ `pending` 置 `paid`（`paidBy:'client_confirm'`）；返回 `{ settleOrderId, status:'paid'\|'done', amount }`；失败 404 无记录，403 非本人，400 工位不匹配/状态异常 |
| `order.addItem` | 登录 | `{ serviceId, qty?, bayId? }` | 追加服务到本人进行中的 `gateBilling` 订单（无进行中订单 → 若带 `bayId` 走普通下单，否则 400）：立即扣款、写 `orders.extras/extrasAmount` 原子追加（`_.push` + `_.inc`）；返回 `{ mode:'addon', orderId, bayId, bayName, item, extras, extrasAmount, usedSeconds, timeFee, startFee, totalPrice, currentFee }`；失败 404 服务不存在、400 该服务已下架/当前洗车订单不存在、500 追加失败（已退款补偿） |
| `gate.ping` | 无需登录（诊断） | `{}` | `{ configured, url, bridgeOk, mqttConnected, gates }`（不回显令牌） |

环境变量（云函数 `api`）：`GATE_BRIDGE_URL`（默认 `http://43.142.248.231:50000`）、`GATE_TOKEN`（必须与服务器 `.env` 一致，**未配置时 `gate.open` / `gate.finish` 直接报错，不会发指令**）。

---

## 三、门禁桥接（服务器 43.142.248.231）

- 部署目录 `/opt/jingjie-gate`，源码在仓库 `deploy/gate/`（`docker compose up -d --build`）
- 容器：`jj-mosquitto`（1883，账号密码认证，`max_connections 20` / `max_keepalive 120`）、`jj-gate-bridge`（50000，HTTP → MQTT + 日志）
- 接口：`POST /api/door/open`（Header `X-Gate-Token`）、`GET /api/logs?limit=50`（token）、`GET /health`
- MQTT 缺省约定：`jingjie/gate/<gate>/cmd` payload `{"cmd":"open","gate":"1","bay":"bay_1","reqId":"GO...","ts":...,"source":"scan|click|finish","userId":"u_xxx"}`；回执 `jingjie/gate/<gate>/ack` `{"reqId":"...","ok":true,"value"?}`（可选）
- **RES value 参数（待设备侧确认）**：老板要求「MQTT 支持 RES 的 value 参数返回」——当前桥接 `server.py` 只把设备 `ack/status` 写日志，未把设备回执的 `value` 回传给云函数；待确认设备回执字段名（`value` 是门状态/结果码）后，在 `deploy/gate/bridge/server.py` 订阅 `+/ack` 时解析 `msg.get('value')` 并在 `/api/door/open` 响应中带回 `value`，云函数 `gateOpen/gateFinish` 存储到 `door_logs`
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

- `door_logs`：`type:'gate'` 为扫码/点击开门记录，`mode` 为 `start`（首次开门）/ `reopen`（再次开门）/ `addon`（追加服务，无 MQTT 下发）/ `finish`（结束洗车）；`ok:false` 带 `error`（桥接失败原因）；`timeFee` 为本次结算的超时费
- 统一订单排查：`orders.extras` 记录追加明细；`orders.extrasAmount` 与 `orders.totalPrice` 在结束时核对 = `startFee + timeFee + extrasAmount`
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
