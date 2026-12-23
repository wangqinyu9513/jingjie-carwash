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

TZ = timezone(timedelta(hours=8))
_log_lock = threading.Lock()
_ack_waiters = {}
_ack_lock = threading.Lock()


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
        print('[mqtt] connected', flush=True)
    else:
        print('[mqtt] connect failed rc=', rc, flush=True)


def on_disconnect(c, userdata, rc):
    mqtt_state['connected'] = False
    print('[mqtt] disconnected rc=', rc, flush=True)


def on_message(c, userdata, msg):
    raw = msg.payload.decode('utf-8', 'replace')
    try:
        data = json.loads(raw)
    except Exception:
        data = {'raw': raw}
    parts = msg.topic.split('/')
    gate = parts[-2] if len(parts) >= 2 else ''
    kind = parts[-1] if parts else ''
    write_log({'type': 'ack' if kind == 'ack' else 'status', 'gate': gate, 'topic': msg.topic, 'data': data})
    # 唤醒正在同步等回执的请求
    if kind == 'ack' and isinstance(data, dict) and data.get('reqId'):
        with _ack_lock:
            ev = _ack_waiters.get(data.get('reqId'))
        if ev:
            ev['ok'] = bool(data.get('ok', True))
            ev['set'].set()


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
    info = client.publish(topic, json.dumps(payload, ensure_ascii=False), qos=1)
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
            return self._send(200, {
                'ok': True, 'ts': now_ms(), 'service': 'jingjie-gate-bridge',
                'mqttConnected': mqtt_state['connected'], 'gates': sorted(GATES),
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

        ok, topic, payload = publish_open(gate, bay, req_id, source, user_id)
        ack = None
        if ok and ACK_TIMEOUT_SEC > 0:
            ev = {'set': threading.Event(), 'ok': None}
            with _ack_lock:
                _ack_waiters[req_id] = ev
            ev['set'].wait(ACK_TIMEOUT_SEC)
            with _ack_lock:
                _ack_waiters.pop(req_id, None)
            ack = ev['ok']

        write_log({
            'type': 'open', 'gate': gate, 'bay': bay, 'reqId': req_id, 'source': source,
            'userId': user_id, 'ok': ok, 'topic': topic, 'payload': payload,
            'ack': ack,
        })
        return self._send(200 if ok else 502, {
            'code': 0 if ok else 502, 'reqId': req_id, 'published': ok, 'topic': topic, 'ack': ack,
        })


def main():
    threading.Thread(target=mqtt_connect_loop, daemon=True).start()
    srv = ThreadingHTTPServer(('0.0.0.0', HTTP_PORT), Handler)
    print(f'[http] listening 0.0.0.0:{HTTP_PORT}', flush=True)
    write_log({'type': 'start', 'httpPort': HTTP_PORT, 'topicPrefix': TOPIC_PREFIX, 'gates': sorted(GATES)})
    srv.serve_forever()


if __name__ == '__main__':
    main()
