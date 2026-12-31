#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
净界洗车 · 门禁 MQTT 桥接服务（简易版）

职责（只做三件事，保持可替换）：
  1. 给小程序云函数暴露 HTTP 接口：POST /api/door/open（Header: X-Gate-Token 鉴权）
  2. 把开门指令 publish 到 MQTT：<TOPIC_PREFIX>/<gate>/cmd
  3. 订阅设备回执 <TOPIC_PREFIX>/+/ack 与状态 <TOPIC_PREFIX>/+/status，
     所有请求/回执逐行写入 /data/door_logs.jsonl（带时间、门号、reqId、结果）

缺省协议约定（设备实际协议不同时改 .env 或这里的 build_payload 即可）：
  cmd    topic  jingjie/gate/<gate>/cmd
         payload {"cmd":"open","gate":"1","bay":"bay_1","reqId":"...","ts":176...,"source":"scan","user":"u_xxx"}
  ack    topic  jingjie/gate/<gate>/ack        payload {"reqId":"...","ok":true}
  status topic  jingjie/gate/<gate>/status     payload {"online":true}

科星 CX-6102E（MQTT 对接版，网口 IO 控制器）协议适配（配了 DEVICE_MAP 后生效）：
  部署拓扑（2026-12-30 起）：一机一门 —— 每台控制器只管一个门，共 3 台控制器对应门 1/2/3；
    每台只使用第 1 路继电器 A01（点动开门）+ 第 1 路门磁 B01，A02/B02 留空不用。
  设备侧（厂商「MQTT对接网络参数配置软件 V3.0.7」）：
    工作模式 = 自建 MQTT 服务器对接；服务器 = 43.142.248.231:1883；用户名/密码 = gate/<.env MQTT_PASS>
    发布主题（设备→云）= /croxnet/<MAC>/update；订阅主题（云→设备）= /croxnet/<MAC>/set；设备 ID = <MAC 大写 12 位>
  云 → 设备：publish /croxnet/<MAC>/set
     payload {"A01":"911000","res":"100123"}
       A01 = 第 1 路继电器；9CDDDD = 点动(毫秒)，C 固定 1，DDDD 为 4 位毫秒（911000 = 点动 1000ms）
       res = 6 位数字码，设备执行成功会原样带回，用于把回执对回 reqId
  设备 → 云：subscribe /croxnet/<MAC>/update
     payload {"A01":0,"A02":0,"B01":0,"B02":0,"res":"100123"}
       AXX 继电器状态（0 断开 / 1 导通），BXX 开关量输入（0 未触发 / 1 触发），res 回显下发时的 res
"""

import json
import os
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import paho.mqtt.client as mqtt

# ---------------- 配置（全部可用环境变量覆盖） ----------------
MQTT_HOST = os.environ.get('MQTT_HOST', 'mosquitto')
MQTT_PORT = int(os.environ.get('MQTT_PORT', '1883'))
MQTT_USER = os.environ.get('MQTT_USER', 'gate')
MQTT_PASS = os.environ.get('MQTT_PASS', '')
TOPIC_PREFIX = os.environ.get('TOPIC_PREFIX', 'jingjie/gate').strip('/')
GATES = {g.strip() for g in os.environ.get('GATES', '1,2,3').split(',') if g.strip()}
GATE_TOKEN = os.environ.get('GATE_TOKEN', '')
HTTP_PORT = int(os.environ.get('HTTP_PORT', '50000'))
LOG_PATH = os.environ.get('LOG_PATH', '/data/door_logs.jsonl')
LOG_MAX_BYTES = int(os.environ.get('LOG_MAX_BYTES', str(5 * 1024 * 1024)))
ACK_TIMEOUT_SEC = float(os.environ.get('ACK_TIMEOUT_SEC', '0'))  # >0 时同步等设备回执

# ---- 科星 CX-6102E 等网口 IO 控制器协议适配（DEVICE_MAP 为空时全部走旧协议，行为不变）----
# 拓扑：一机一门（一台控制器只管一个门，共 3 台 → 门 1/2/3），每台默认第 1 路继电器 A01 + 第 1 路门磁 B01
# DEVICE_MAP="1=<MAC1>,2=<MAC2>,3=<MAC3>" 等价于 "1=<MAC1>:A01:B01,2=<MAC2>:A01:B01,3=<MAC3>:A01:B01"
# 四段写法 gate=MAC[:relay[:di[:val]]]：relay 缺省 A01；di 缺省 B01，写 "-" 表示该门不接门磁；
# val 为继电器指令值的 JSON 类型，缺省 str（新固件 "911000" 可用）；老固件（如 CX-5204E 旧固件）只认数字，写 num。
DEVICE_MAP_RAW = os.environ.get('DEVICE_MAP', '')
PULSE_MS = max(100, min(9999, int(os.environ.get('PULSE_MS', '1000'))))  # 点动开门脉冲毫秒
DEVICE_ONLINE_SEC = int(os.environ.get('DEVICE_ONLINE_SEC', '180'))       # 最近一次上报在此时长内算在线
DEVICE_TOPIC_SET = os.environ.get('DEVICE_TOPIC_SET', '/croxnet/{mac}/set')
DEVICE_TOPIC_UPDATE = os.environ.get('DEVICE_TOPIC_UPDATE', '/croxnet/{mac}/update')
DI_ACTIVE = str(os.environ.get('DI_ACTIVE', '1')).strip()          # 门磁触发时的开关量电平（1=闭合导通）
STRICT_UNMAPPED = os.environ.get('STRICT_UNMAPPED', '1') != '0'     # 门未绑设备时直接拒绝（避免假成功）
CONFIG_WARNINGS = []                                                # 配置告警（/health 里可见）


def parse_device_map(raw):
    """解析门→控制器映射（一机一门）：
       '1=0090B2B90508,2=001122334455'
       -> {'1': {'mac': '0090B2B90508', 'relay': 'A01', 'di': 'B01', 'val': 'str'},
           '2': {'mac': '001122334455', 'relay': 'A01', 'di': 'B01', 'val': 'str'}}
    四段 gate=MAC[:relay[:di[:val]]]：MAC 必填；relay 缺省 A01；di 缺省 B01，显式写 '-' 表示该门不接门磁；
    val 缺省 str（下发布 {"A01":"911000"}），写 num 时下发布 {"A01":911000}（老固件只认数字）。
    一机一门：同一台设备（MAC）只允许绑定一个门，重复绑定的后一条会被忽略并记入 CONFIG_WARNINGS，
    避免两个门共用同一路继电器（开 A 门实际开了 B 门）。"""
    out = {}
    seen = {}
    for part in (raw or '').split(','):
        part = part.strip()
        if not part or '=' not in part:
            continue
        gate, spec = part.split('=', 1)
        gate = gate.strip()
        segs = spec.strip().split(':')
        mac = segs[0].replace('-', '').replace(':', '').strip().upper()
        relay = (segs[1] if len(segs) > 1 and segs[1].strip() else 'A01').strip().upper()
        if len(segs) > 2:
            di = segs[2].strip().upper()
            if di in ('-', 'NONE', '0'):
                di = ''
        else:
            di = 'B01'
        val = 'num' if len(segs) > 3 and segs[3].strip().lower() in ('num', 'number', 'int') else 'str'
        if not gate or len(mac) != 12:
            continue
        if mac in seen:
            msg = f'DEVICE_MAP：设备 {mac} 已绑定门 {seen[mac]}，门 {gate} 重复绑定同一台设备被忽略（一机一门）'
            if msg not in CONFIG_WARNINGS:
                CONFIG_WARNINGS.append(msg)
            print('[config] ' + msg, flush=True)
            continue
        seen[mac] = gate
        out[gate] = {'mac': mac, 'relay': relay, 'di': di, 'val': val}
    return out


DEVICES = parse_device_map(DEVICE_MAP_RAW)
MAC_TO_GATES = {}
for _g, _d in DEVICES.items():
    MAC_TO_GATES.setdefault(_d['mac'], []).append(_g)

TZ = timezone(timedelta(hours=8))
_log_lock = threading.Lock()
_ack_waiters = {}
_ack_lock = threading.Lock()

# 设备回执：res 码 -> {'reqId', 'ts'}；device_state：mac -> {'lastSeen','relays','di'}
_res_lock = threading.Lock()
_pending_res = {}
_res_counter = [100000 + int(time.time()) % 800000]
device_state = {}


def new_res_code(req_id):
    """生成 6 位数字 res 码并登记到 reqId（设备原样带回，用来对上是谁开的门）"""
    now = now_ms()
    with _res_lock:
        for k in [k for k, v in _pending_res.items() if now - v['ts'] > 600000]:
            _pending_res.pop(k, None)
        for _ in range(100):
            _res_counter[0] = (_res_counter[0] % 999999) + 1
            code = str(_res_counter[0]).zfill(6)
            if code not in _pending_res:
                _pending_res[code] = {'reqId': req_id, 'ts': now}
                return code
    code = str(now % 1000000).zfill(6)
    _pending_res[code] = {'reqId': req_id, 'ts': now}
    return code


def now_ms():
    return int(time.time() * 1000)


def ts_text(ms=None):
    return datetime.fromtimestamp((ms or now_ms()) / 1000, TZ).strftime('%Y-%m-%d %H:%M:%S')


def write_log(rec):
    """追加一行 JSON 日志；超过 LOG_MAX_BYTES 时轮转成 .1（保留最近一份）"""
    rec.setdefault('ts', now_ms())
    rec.setdefault('time', ts_text(rec['ts']))
    line = json.dumps(rec, ensure_ascii=False)
    with _log_lock:
        try:
            if os.path.exists(LOG_PATH) and os.path.getsize(LOG_PATH) > LOG_MAX_BYTES:
                os.replace(LOG_PATH, LOG_PATH + '.1')
            d = os.path.dirname(LOG_PATH)
            if d:
                os.makedirs(d, exist_ok=True)
            with open(LOG_PATH, 'a', encoding='utf-8') as f:
                f.write(line + '\n')
        except Exception as e:  # 日志失败不影响主流程
            print('[log] 写日志失败:', e, flush=True)


# ---------------- MQTT ----------------
mqtt_state = {'connected': False, 'lastError': ''}

try:
    # paho-mqtt 2.x 用 VERSION1 回调签名（on_connect/on_disconnect 各 4/3 个参数），1.x 没有 CallbackAPIVersion
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION1, client_id='jj-gate-bridge-' + uuid.uuid4().hex[:6], protocol=mqtt.MQTTv311)
except AttributeError:
    client = mqtt.Client(client_id='jj-gate-bridge-' + uuid.uuid4().hex[:6], protocol=mqtt.MQTTv311)

if MQTT_USER:
    client.username_pw_set(MQTT_USER, MQTT_PASS)


def on_connect(c, userdata, flags, rc):
    mqtt_state['connected'] = (rc == 0)
    if rc == 0:
        c.subscribe(f'{TOPIC_PREFIX}/+/ack', qos=1)
        c.subscribe(f'{TOPIC_PREFIX}/+/status', qos=1)
        for mac in sorted(MAC_TO_GATES.keys()):
            c.subscribe(DEVICE_TOPIC_UPDATE.format(mac=mac), qos=1)
            # 兼容部分设备把设备 ID 追加在主题尾部（/croxnet/<MAC>/update<MAC>）
            c.subscribe(DEVICE_TOPIC_UPDATE.format(mac=mac) + mac, qos=1)
        print('[mqtt] connected', flush=True)
    else:
        print('[mqtt] connect failed rc=', rc, flush=True)


def on_disconnect(c, userdata, rc):
    mqtt_state['connected'] = False
    print('[mqtt] disconnected rc=', rc, flush=True)


def _wake_waiter(req_id, ok, value):
    if not req_id:
        return
    with _ack_lock:
        ev = _ack_waiters.get(str(req_id))
    if ev:
        ev['ok'] = ok
        ev['ack'] = ok
        ev['value'] = value
        ev['set'].set()


def _di_triggered(di, channel):
    """门磁通道是否处于「门已打开」电平；channel 为空视为未接门磁"""
    if not channel or not isinstance(di, dict):
        return False
    v = di.get(channel)
    return v is not None and str(v).strip() == DI_ACTIVE


def _unwrap_update(data):
    """兼容部分固件把业务字段包了一层（如 {'id':..,'data':{...}}）；没有嵌套就原样返回"""
    for k in ('data', 'msg', 'payload'):
        v = data.get(k)
        if isinstance(v, dict) and ('res' in v or any(str(x).startswith('A') for x in v)):
            return v
    return data


def on_message(c, userdata, msg):
    raw = msg.payload.decode('utf-8', 'replace')
    try:
        data = json.loads(raw)
    except Exception:
        data = {'raw': raw}
    if not isinstance(data, dict):
        data = {'raw': raw}
    data = _unwrap_update(data)

    # 1) 科星设备回执 / 状态：/croxnet/<MAC>/update
    mac = ''
    for d in DEVICES.values():
        base = DEVICE_TOPIC_UPDATE.format(mac=d['mac'])
        if msg.topic == base or msg.topic == base + d['mac']:
            mac = d['mac']
            break
    if mac:
        gates = MAC_TO_GATES.get(mac, [])
        res = data.get('res')
        req_id = ''
        if res is not None:
            with _res_lock:
                pend = _pending_res.pop(str(res), None)
            if pend:
                # 只认本设备（同一 MAC）的等待者：一机一门，其它控制器回显同一个 res 不算数
                with _ack_lock:
                    w0 = _ack_waiters.get(pend['reqId'])
                if w0 is None or not w0.get('mac') or w0.get('mac') == mac:
                    req_id = pend['reqId']
                else:
                    with _res_lock:
                        _pending_res[str(res)] = pend
        relays = {k: v for k, v in data.items() if k.startswith('A') and k[1:].isdigit()}
        di = {k: v for k, v in data.items() if k.startswith('B') and k[1:].isdigit()}
        device_state[mac] = {'lastSeen': now_ms(), 'relays': relays, 'di': di, 'gates': gates}

        # 1) 执行回执：res 对上等待者。配了门磁（:B01）的门要等门磁触发或超时才唤醒
        req_door_opened = None
        if req_id:
            with _ack_lock:
                w = _ack_waiters.get(req_id)
                if w:
                    w['ack'] = True
                    w['value'] = relays
                    w['di'] = di
                    if w.get('di_channel'):
                        if _di_triggered(di, w['di_channel']):
                            w['doorOpened'] = True
                            req_door_opened = True
                            w['set'].set()
                    else:
                        w['set'].set()

        # 2) 门磁触发：唤醒所有在等这台设备门磁的等待者（等价于「门确实开了」）
        door_hits = []
        if di:
            with _ack_lock:
                for rid, w in list(_ack_waiters.items()):
                    if (w.get('mac') == mac and w.get('di_channel') and not w.get('doorOpened')
                            and _di_triggered(di, w['di_channel'])):
                        w['doorOpened'] = True
                        w['di'] = di
                        if w.get('ack'):
                            w['set'].set()
                        door_hits.append((rid, w.get('gate', '')))
        for rid, hgate in door_hits:
            write_log({
                'type': 'door', 'gate': hgate, 'device': mac, 'reqId': rid,
                'doorOpened': True, 'di': di, 'topic': msg.topic,
            })

        write_log({
            'type': 'ack' if req_id else 'status',
            'gate': gates[0] if gates else '',
            'gates': gates,
            'device': mac,
            'reqId': req_id,
            'value': relays,
            'di': di,
            'doorOpened': req_door_opened,
            'topic': msg.topic,
            'data': data,
        })
        return

    # 2) 旧协议 ack/status：<TOPIC_PREFIX>/<gate>/ack|status
    parts = msg.topic.split('/')
    gate = parts[-2] if len(parts) >= 2 else ''
    kind = parts[-1] if parts else ''
    write_log({'type': 'ack' if kind == 'ack' else 'status', 'gate': gate, 'topic': msg.topic, 'data': data})
    if kind == 'ack' and data.get('reqId'):
        _wake_waiter(data.get('reqId'), bool(data.get('ok', True)), data)


client.on_connect = on_connect
client.on_disconnect = on_disconnect
client.on_message = on_message


def mqtt_connect_loop():
    """首次连接失败时每 3 秒重试；连上后由 paho loop_start 自己维护重连"""
    while True:
        try:
            client.connect(MQTT_HOST, MQTT_PORT, keepalive=30)
            client.loop_start()
            return
        except Exception as e:
            mqtt_state['lastError'] = str(e)
            print('[mqtt] connect error:', e, 'retry in 3s', flush=True)
            time.sleep(3)


def publish_open(gate, bay, req_id, source, user_id):
    dev = DEVICES.get(gate)
    alt_topic = ''
    if dev:
        # 科星（一机一门）：点动该门控制器的 A01 继电器（毫秒）9CDDDD，C 固定 1，如 1000ms → 911000；res 由设备原样带回
        # 新固件值可为字符串；老固件（CX-5204E 旧固件）只认数字，DEVICE_MAP 第四段写 num 时下发数字
        res = new_res_code(req_id)
        value = '91' + str(PULSE_MS).zfill(4)
        if dev.get('val') == 'num':
            value = int(value)
        payload = {dev['relay']: value, 'res': res}
        topic = DEVICE_TOPIC_SET.format(mac=dev['mac'])
        # 兼容把设备 ID 追加在主题尾部的设备（/croxnet/<MAC>/set<MAC>）
        alt_topic = topic + dev['mac']
    else:
        payload = {
            'cmd': 'open',
            'gate': gate,
            'bay': bay,
            'reqId': req_id,
            'ts': now_ms(),
            'source': source,
        }
        if user_id:
            payload['user'] = user_id
        topic = f'{TOPIC_PREFIX}/{gate}/cmd'
    raw_payload = json.dumps(payload, ensure_ascii=False)
    info = client.publish(topic, raw_payload, qos=1, retain=False)
    if alt_topic:
        client.publish(alt_topic, raw_payload, qos=1, retain=False)
    ok = (info.rc == mqtt.MQTT_ERR_SUCCESS)
    if ok:
        try:
            info.wait_for_publish(timeout=3)
        except Exception as e:
            ok = False
            mqtt_state['lastError'] = str(e)
    return ok, topic, payload


# ---------------- HTTP ----------------
class Handler(BaseHTTPRequestHandler):
    server_version = 'JingjieGateBridge/1.0'

    def log_message(self, fmt, *args):  # 关掉默认 stderr 访问日志，统一走 write_log
        pass

    def _send(self, code, data):
        body = json.dumps(data, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _auth(self):
        return bool(GATE_TOKEN) and self.headers.get('X-Gate-Token') == GATE_TOKEN

    def _read_json(self):
        try:
            n = int(self.headers.get('Content-Length') or 0)
            raw = self.rfile.read(n).decode('utf-8') if n > 0 else '{}'
            return json.loads(raw or '{}'), None
        except Exception as e:
            return None, str(e)

    def do_GET(self):
        path = self.path.split('?')[0]
        if path == '/health':
            now = now_ms()
            devs = []
            for g in sorted(DEVICES.keys()):
                d = DEVICES[g]
                st = device_state.get(d['mac']) or {}
                last = st.get('lastSeen') or 0
                devs.append({
                    'gate': g, 'mac': d['mac'], 'relay': d['relay'], 'diChannel': d.get('di') or '',
                    'valueType': d.get('val') or 'str',
                    'online': bool(last and now - last <= DEVICE_ONLINE_SEC * 1000),
                    'lastSeen': last, 'relays': st.get('relays') or {}, 'di': st.get('di') or {},
                })
            return self._send(200, {
                'ok': True, 'ts': now, 'service': 'jingjie-gate-bridge',
                'mqttConnected': mqtt_state['connected'], 'gates': sorted(GATES),
                'pulseMs': PULSE_MS, 'devices': devs,
                'ackTimeoutSec': ACK_TIMEOUT_SEC, 'diActive': DI_ACTIVE,
                'strictUnmapped': STRICT_UNMAPPED,
                'topology': 'one-device-per-gate',
                'mappedGates': sorted(DEVICES.keys()),
                'configWarnings': CONFIG_WARNINGS,
            })
        if path == '/api/logs':
            if not self._auth():
                return self._send(401, {'code': 401, 'msg': 'unauthorized'})
            limit = 50
            try:
                q = self.path.split('?', 1)[1] if '?' in self.path else ''
                for kv in q.split('&'):
                    if kv.startswith('limit='):
                        limit = max(1, min(500, int(kv.split('=', 1)[1])))
            except Exception:
                pass
            out = []
            try:
                with open(LOG_PATH, 'r', encoding='utf-8') as f:
                    for line in f:
                        line = line.strip()
                        if line:
                            out.append(line)
                out = out[-limit:]
            except FileNotFoundError:
                pass
            items = []
            for line in out:
                try:
                    items.append(json.loads(line))
                except Exception:
                    pass
            return self._send(200, {'code': 0, 'items': items})
        return self._send(404, {'code': 404, 'msg': 'not found'})

    def do_POST(self):
        path = self.path.split('?')[0]
        if path != '/api/door/open':
            return self._send(404, {'code': 404, 'msg': 'not found'})

        body, err = self._read_json()
        if err or not isinstance(body, dict):
            write_log({'type': 'open', 'ok': False, 'error': 'invalid json'})
            return self._send(400, {'code': 400, 'msg': 'invalid json'})

        gate = str(body.get('gate') or '').strip()
        req_id = str(body.get('reqId') or ('req-' + uuid.uuid4().hex[:12]))
        bay = str(body.get('bayId') or body.get('bay') or ('bay_' + gate))
        source = str(body.get('source') or 'cloud')
        user_id = str(body.get('userId') or '')
        action = str(body.get('action') or 'open')

        if not self._auth():
            write_log({'type': 'open', 'gate': gate, 'bay': bay, 'reqId': req_id, 'ok': False, 'error': 'unauthorized'})
            return self._send(401, {'code': 401, 'msg': 'unauthorized', 'reqId': req_id})
        if gate not in GATES:
            write_log({'type': 'open', 'gate': gate, 'bay': bay, 'reqId': req_id, 'ok': False, 'error': 'unknown gate'})
            return self._send(400, {'code': 400, 'msg': 'unknown gate', 'reqId': req_id})
        if action != 'open':
            write_log({'type': 'open', 'gate': gate, 'bay': bay, 'reqId': req_id, 'ok': False, 'error': 'unsupported action'})
            return self._send(400, {'code': 400, 'msg': 'unsupported action', 'reqId': req_id})
        if gate not in DEVICES and STRICT_UNMAPPED:
            # 该门还没有绑定控制器：直接拒绝，不能假装成功（避免「扣了钱门没开」/「白开门」）
            write_log({'type': 'open', 'gate': gate, 'bay': bay, 'reqId': req_id, 'ok': False, 'error': 'gate not provisioned'})
            return self._send(503, {'code': 503, 'msg': f'门 {gate} 尚未接入门禁控制器，请联系门店', 'reqId': req_id})

        dev = DEVICES.get(gate)
        # 先登记回执等待者再发布，避免设备回执比登记更快（竞态）
        ev = None
        if ACK_TIMEOUT_SEC > 0:
            ev = {
                'set': threading.Event(), 'ok': None, 'ack': None, 'value': None,
                'di': None, 'doorOpened': None, 'gate': gate,
                'mac': dev['mac'] if dev else '', 'di_channel': (dev.get('di') if dev else '') or '',
            }
            with _ack_lock:
                _ack_waiters[req_id] = ev

        ok, topic, payload = publish_open(gate, bay, req_id, source, user_id)
        ack = None
        ack_value = None
        door_opened = None
        di_state = None
        if ok and ev is not None:
            ev['set'].wait(ACK_TIMEOUT_SEC)
            ack = ev['ack']
            ack_value = ev.get('value')
            door_opened = ev.get('doorOpened')
            di_state = ev.get('di')
        if ev is not None:
            with _ack_lock:
                _ack_waiters.pop(req_id, None)

        write_log({
            'type': 'open', 'gate': gate, 'bay': bay, 'reqId': req_id, 'source': source,
            'userId': user_id, 'ok': ok, 'topic': topic, 'payload': payload,
            'ack': ack, 'value': ack_value, 'doorOpened': door_opened, 'di': di_state,
            'diChannel': (dev.get('di') if dev else '') or '',
        })
        return self._send(200 if ok else 502, {
            'code': 0 if ok else 502, 'reqId': req_id, 'published': ok, 'topic': topic,
            'ack': ack, 'ackEnabled': ACK_TIMEOUT_SEC > 0,
            'doorOpened': door_opened, 'di': di_state, 'value': ack_value,
        })


def main():
    threading.Thread(target=mqtt_connect_loop, daemon=True).start()
    srv = ThreadingHTTPServer(('0.0.0.0', HTTP_PORT), Handler)
    print(f'[http] listening 0.0.0.0:{HTTP_PORT}', flush=True)
    write_log({
        'type': 'start', 'httpPort': HTTP_PORT, 'topicPrefix': TOPIC_PREFIX, 'gates': sorted(GATES),
        'devices': {g: d['mac'] + ':' + d['relay'] + ':' + d['di'] + ':' + d.get('val', 'str') for g, d in DEVICES.items()}, 'pulseMs': PULSE_MS,
        'topology': 'one-device-per-gate', 'configWarnings': CONFIG_WARNINGS,
    })
    srv.serve_forever()


if __name__ == '__main__':
    main()
