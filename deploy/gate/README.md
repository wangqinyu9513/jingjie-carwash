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
