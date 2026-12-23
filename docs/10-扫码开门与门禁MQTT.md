# 10 · 扫码开门与门禁 MQTT（简易版）

> 覆盖：二维码 / 扫码进入 → 登录 → 校验车牌 → 确认开门 → 云函数 → HTTP 桥接 → MQTT → 门禁；
> 工位状态机、计时口径、door_logs 记录、缺省协议与待定事项。

---

## 一、业务规则（已落地）

| 规则 | 实现 |
|---|---|
| 3 个二维码对应 3 个门 | `bay_1 → 门 1`、`bay_2 → 门 2`、`bay_3 → 门 3`（`bays.gateId`，老数据按 `bay_N` 末尾数字兜底） |
| 扫码进入 → 登录 → 先看是否绑定车牌 | 页面 `pages/gate/gate`：未登录引导登录；`hasPlate=false` 时提示「请先绑定车牌」并跳「我的」 |
| 绑定车牌后提示「是否开门」 | `gate.scan` 返回 `canOpen/mode` → 前端 `wx.showModal` 确认；选否 → 取消不开门 |
| 选择是 → 向 MQTT 下发 | `gate.open` → `POST /api/door/open` → publish `jingjie/gate/<gate>/cmd` |
| 开门后 1 分钟内可再次扫码开门 | `bays.lastOpenAt/lastOpenBy` 60 秒窗口：`gate.scan.withinMinute=true` → 前端免确认直接开 |
| 工位使用中不予开门，除非本人 | `gate.open`：`bay.status='busy'` 且不是本人（占用记录 `occupiedBy` 或订单归属人）→ 403「该工位正在使用中」 |
| 再次扫码 / 点击当前工位 → 确认后「停止计费并开门」 | `gate.scan.mode='finish'` → 确认 → `gate.open` → 释放工位（`status=idle, occupiedBy=null, startedAt=null`），挂了订单的同步置 `done` |
| 直接点小程序里的空闲工位 → 确认 → 开门并开始计时 | 首页工位格 `bindtap=onBayTap` → `gate.scan(mode=start)` → 确认 → `gate.open` → `bays.startedAt=now` |
| 不计算使用时长 / 从第一次开门开始计时 | 计时字段 `bays.startedAt` = 本次占用的第一次开门时间；`gate.scan` 返回 `startedAt/usedSeconds`；不做按时长计费（**计费口径待定，见 §六**） |
| 全部操作留记录 | `door_logs`（`type:'gate'`：userId/bayId/gateId/mode/source/reqId/ok/topic/time）+ 审计 `audit_logs`（`gate.open`） |

### 工位字段（`bays`）

| 字段 | 含义 |
|---|---|
| `gateId` | 门号 `'1'/'2'/'3'`（缺省按 `_id` 末尾数字兜底） |
| `occupiedBy` | 扫码占用人的 `users._id`（订单流程占用时为 `null`，走 `orderId`） |
| `startedAt` | 本次占用开始计时时间（第一次开门） |
| `lastOpenAt` / `lastOpenBy` | 最近一次开门时间/人（60 秒免确认窗口） |
| `lastDurationMs` | 最近一次结束时的使用时长（毫秒） |

---

## 二、接口（云函数 `api`）

| action | 权限 | 入参 | 返回 |
|---|---|---|---|
| `gate.scan` | 登录（只读，不写审计） | `{ bayId }` | `{ bayId, bayName, gateId, status, hasPlate, canOpen, mode: start/finish, reason: no_plate/busy/disabled, withinMinute, startedAt, usedSeconds }` |
| `gate.open` | 登录 | `{ bayId, source: 'scan'\|'click' }` | `{ bayId, bayName, gateId, mode, reqId, opened: true, startedAt, usedSeconds }`；失败 400 未绑车牌/已停用，403 他人使用中，409 并发被抢，502 下发失败（已回滚工位） |
| `gate.ping` | 无需登录（诊断） | `{}` | `{ configured, url, bridgeOk, mqttConnected, gates }`（不回显令牌） |

环境变量（云函数 `api`）：`GATE_BRIDGE_URL`（默认 `http://43.142.248.231:50000`）、`GATE_TOKEN`（必须与服务器 `.env` 一致，**未配置时 `gate.open` 直接报错，不会发指令**）。

---

## 三、门禁桥接（服务器 43.142.248.231）

- 部署目录 `/opt/jingjie-gate`，源码在仓库 `deploy/gate/`（`docker compose up -d --build`）
- 容器：`jj-mosquitto`（1883，账号密码认证）、`jj-gate-bridge`（50000，HTTP → MQTT + 日志）
- 接口：`POST /api/door/open`（Header `X-Gate-Token`）、`GET /api/logs?limit=50`（token）、`GET /health`
- MQTT 缺省约定：`jingjie/gate/<gate>/cmd` payload `{"cmd":"open","gate":"1","bay":"bay_1","reqId":"GO...","ts":...,"source":"scan","user":"u_xxx"}`；回执 `jingjie/gate/<gate>/ack` `{"reqId":"...","ok":true}`（可选）
- 日志：`/opt/jingjie-gate/data/door_logs.jsonl`（一行一条 JSON，5MB 轮转）

> ⚠️ 上线前必须改：`GATE_TOKEN`、`MQTT_PASS` 随机值（已随机生成，勿写进仓库）；1883 当前 `0.0.0.0/0` 放行 + 账号密码，测试期可接受。

---

## 四、二维码

- 图片：`deploy/gate/qrcodes/door-1.png` / `door-2.png` / `door-3.png`
- 内容：`bay=bay_1` / `bay=bay_2` / `bay=bay_3`
- **当前可用方式**：小程序首页底部「扫码开门」→ 扫二维码 → 进入 `pages/gate/gate?bay=bay_1`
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

## 六、待确认（本轮按默认假设实现，确认后再补）

1. **计费口径**：目前扫码/点击开门只做「占用 + 计时」，**不扣费、不建订单**（若工位上是原订单流程占用的，再次扫码会结束订单并释放）。后续是 A) 开门自动按「自助精洗 12 元」下单扣款（先扣储值余额、不足再扣赠送余额、不足提示充值），还是 B) 按开门时长计费（需单价）？
2. **设备协议**：设备订阅的 topic / 期望的 payload 字段（当前是缺省约定，改 `deploy/gate/bridge/server.py` 的 `publish_open` 或加配置即可）
3. **1 分钟内再次扫码**：是否就是「同一用户直接开门不弹确认」？（已按此实现）
4. **3 个二维码 = 1/2/3 号工位/门**（已按此实现）
