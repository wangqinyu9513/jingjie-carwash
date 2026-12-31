# 门禁 MQTT 服务（简易版）

小程序扫码开门 → 云函数 `gate.open` → HTTP 桥接（50000）→ MQTT Broker（1883）→ 门禁设备。

```
小程序
  │  gate.scan / gate.open（云函数 api）
  ▼
HTTP 桥接  http://43.142.248.231:50000  (X-Gate-Token)
  │  publish  jingjie/gate/<gate>/cmd
  ▼
MQTT Broker 43.142.248.231:1883  (用户 gate / 密码)
  │
  ▼
门禁设备（订阅 cmd；可选回执 ack）
```

## 一、缺省协议约定（设备实际协议不同时改 `.env` 或 `bridge/server.py` 的 `publish_open`）

> 实际接入的控制器是 **科星 CX-6102E（MQTT 对接版）**，走 `/croxnet/<MAC>/set` + `{"A01":"911000","res":"..."}` 点动报文；配了 `DEVICE_MAP` 的门自动切换，没配的门仍走下面这套旧协议。详见第五节。

| 方向 | Topic | Payload |
|---|---|---|
| 下发开门 | `jingjie/gate/<gate>/cmd` | `{"cmd":"open","gate":"1","bay":"bay_1","reqId":"req-xxx","ts":1766...,"source":"scan","user":"u_xxx"}` |
| 设备回执（可选） | `jingjie/gate/<gate>/ack` | `{"reqId":"req-xxx","ok":true}` |
| 设备在线（可选） | `jingjie/gate/<gate>/status` | `{"online":true}` |

- `<gate>` 取值 `1` / `2` / `3`，对应 1/2/3 号工位（`bays.gateId`）。
- QoS 1、不 retain；`reqId` 为一次开门请求的幂等号（同一 reqId 重发设备可去重）。
- 回执（ack）会写进日志；`ACK_TIMEOUT_SEC>0` 时桥接同步等设备回执。

## 二、HTTP 接口（云函数调用）

鉴权：请求头 `X-Gate-Token: <GATE_TOKEN>`（与服务器 `.env` 一致）。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 健康检查（无需 token）：`{ok, mqttConnected, gates}` |
| POST | `/api/door/open` | 开门：body `{gate:"1", bayId:"bay_1", action:"open", reqId, source, userId}` |
| GET | `/api/logs?limit=50` | 最近操作记录（token） |

返回：`{code:0, reqId, published:true, topic}`；失败 `code!=0`。

## 三、部署（服务器 `/opt/jingjie-gate`）

```bash
cd /opt/jingjie-gate
cp .env.example .env && vi .env           # 填 MQTT_PASS / GATE_TOKEN
docker run --rm -v /opt/jingjie-gate/mosquitto:/mosq eclipse-mosquitto:2 \
  mosquitto_passwd -b -c /mosq/passwd gate "$MQTT_PASS"
chmod 644 mosquitto/passwd
docker compose up -d --build
curl http://127.0.0.1:50000/health
```

腾讯云轻量防火墙需放行：TCP 50000（已放行）、TCP 1883（设备连 broker）。

## 四、日志

`/opt/jingjie-gate/data/door_logs.jsonl`：一行一条 JSON，包含
`type(open/ack/status/start) / gate / bay / reqId / source / userId / ok / topic / payload / ts / time`。
超过 5MB 自动轮转为 `.1`。

## 五、上线前必须改 / 安全加固

- `GATE_TOKEN`、`MQTT_PASS` 用随机值，`X-Gate-Token` 只放云函数环境变量/代码，不外泄。
- `mosquitto.conf` 已加 `allow_anonymous false` + `max_connections 20` + `max_keepalive 120`（防连接耗尽/降暴力尝试面）。
- 1883 当前 `0.0.0.0/0` 临时放行：**设备出口 IP 固定后，防火墙只放行该 IP**；设备支持 TLS 时改 8883 + 证书。
- 50000 为 HTTP 桥接（token 鉴权）；云函数出口 IP 不固定，勿关。
- 服务器 SSH（22/15122）仅放行固定 IP；建议改 SSH 密钥登录并关闭密码登录（当前 `PasswordAuthentication yes`）。
- 设备协议建议见 `docs/10-扫码开门与门禁MQTT.md` 第六节：每门独立 topic、`ack/status`、QoS1 不 retain、设备按 `reqId` 幂等、每设备独立账号 + ACL。

## 五、科星 CX-6102E（MQTT 对接版）接入（一机一门，3 台控制器 → 门 1/2/3）

> 拓扑：**一台控制器只管一个门**，每台只用第 1 路继电器 `A01`（点动开门）+ 第 1 路门磁 `B01`，`A02/B02` 留空。
> 现有 3 台控制器分别接入门 1、门 2、门 3；哪台还没到货，对应门就不配映射，开门直接返回 503，不会假装成功。

设备侧用厂商 **MQTT对接网络参数配置软件（V3.0.7）** 配置（设备与电脑同一路由器），每台设备参数相同（MAC 不同）：

| 字段 | 值 |
|---|---|
| 工作模式 | 自建 MQTT 服务器对接（07） |
| IP 获取 | DHCP（建议路由器里按 MAC 绑定固定 IP） |
| 服务器 IP / 端口 | `43.142.248.231` / `1883` |
| 是否启用 DNS | 不勾（用 IP 直连） |
| 用户名 / 密码 | `gate` / 服务器 `.env` 的 `MQTT_PASS` |
| 发布主题（设备→云） | `/croxnet/<MAC 大写 12 位>/update` |
| 订阅主题（云→设备） | `/croxnet/<MAC 大写 12 位>/set` |
| 设备 ID | `<MAC 大写 12 位>` |
| 上传格式 / QoS / Retain | 不带 ID（`F5=00`）/ QoS 0 / Retain 0 |
| 心跳 | 开，30 秒 |

服务器 `/opt/jingjie-gate/.env`（门 → 控制器映射，一机一门）：

```ini
# 门号=MAC，每台控制器默认 A01 继电器 + B01 门磁；3 台到齐后三个门都写上
# 当前只接了 1 号门的控制器（0090B2B90508），门 2/3 到货后追加：
#   DEVICE_MAP=1=0090B2B90508,2=<MAC2>,3=<MAC3>
DEVICE_MAP=1=0090B2B90508
PULSE_MS=1000
ACK_TIMEOUT_SEC=3
DI_ACTIVE=1
STRICT_UNMAPPED=1
```

- 只写 MAC 即默认 `A01` + `B01`；要改通道或关掉门磁才写全：`2=<MAC>:A01:-`（`-` = 不接门磁）。实测三台控制器（含门 1 新固件）都只认数字型指令值（字符串只回 `res` 不动继电器），因此都要加第四段 `:num`：`2=0090B20031E4:A01:B01:num`。
- **同一 MAC 只能绑一个门**：重复绑定的后一条会被忽略，并在 `/health.configWarnings` 里告警（防止两个门共用一路继电器）。
- 未映射的门返回 `503 门 X 尚未接入门禁控制器，请联系门店`，云函数不扣费、回滚状态。

下发报文：`/croxnet/<MAC>/set` `{"A01":"911000","res":"100123"}`
- `9CDDDD` = 点动（毫秒），C 固定 1，DDDD 4 位毫秒 → `911000` = 点动 1000ms（`PULSE_MS`）
- `res` = 6 位数字码，桥接用来把设备回执对回 `reqId`；设备在 `/croxnet/<MAC>/update` 原样带回，同时带 `A01/A02` 继电器状态与 `B01/B02` 开关量；桥接按 MAC 识别是哪台控制器（其它设备回显同号 res 不会被认领）

改完重建：`cd /opt/jingjie-gate && docker compose up -d --build`，然后 `curl http://127.0.0.1:50000/health` 看 `devices[]`（每门一台）、`mappedGates`、`configWarnings`。

本地工具（纯标准库，不需 pip）：
- `python deploy/gate/tools/mqtt_probe.py --password <MQTT_PASS> --mac <MAC> --listen 15`：只听指定设备上报
- 加 `--send`：下发一次点动（门会动作）；`--mac <MAC>` 指定控制器；`--pulse-ms 500` 改脉宽
- `python deploy/gate/tools/test_bridge_protocol.py`：桥接协议适配自测（不需要设备，一机一门 51 项）
