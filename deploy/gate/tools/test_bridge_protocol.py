#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
桥接服务（deploy/gate/bridge/server.py）协议适配自测：不起网络、不连 MQTT，纯逻辑校验。
运行：python deploy/gate/tools/test_bridge_protocol.py
"""

import importlib.util
import json
import os
import sys
import tempfile
import types

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER_PY = os.path.abspath(os.path.join(HERE, '..', 'bridge', 'server.py'))

# ---------- 用假 paho 顶替（本机不需要装 paho-mqtt） ----------
published = []
subscribed = []


class FakeInfo:
    rc = 0

    def wait_for_publish(self, timeout=3):
        return True


class FakeClient:
    def __init__(self, *a, **kw):
        self.kwargs = kw
        self.on_connect = None
        self.on_disconnect = None
        self.on_message = None

    def username_pw_set(self, u, p):
        self.auth = (u, p)

    def connect(self, host, port, keepalive=30):
        return 0

    def loop_start(self):
        return None

    def subscribe(self, topic, qos=0):
        subscribed.append((topic, qos))

    def publish(self, topic, payload, qos=0, retain=False):
        published.append({'topic': topic, 'payload': payload, 'qos': qos, 'retain': retain})
        return FakeInfo()


paho = types.ModuleType('paho')
paho_mqtt = types.ModuleType('paho.mqtt')
paho_client = types.ModuleType('paho.mqtt.client')
paho_client.Client = FakeClient
paho_client.MQTTv311 = 4
paho_client.MQTT_ERR_SUCCESS = 0


class CallbackAPIVersion:
    VERSION1 = 1


paho_client.CallbackAPIVersion = CallbackAPIVersion
paho_mqtt.client = paho_client
paho.mqtt = paho_mqtt
sys.modules['paho'] = paho
sys.modules['paho.mqtt'] = paho_mqtt
sys.modules['paho.mqtt.client'] = paho_client

# ---------- 载入桥接模块（环境变量先设好） ----------
LOG_PATH = os.path.join(tempfile.mkdtemp(prefix='jj-bridge-test-'), 'door_logs.jsonl')
os.environ['DEVICE_MAP'] = '1=0090b2b90508:A01,2=0090-B2-B9-05-08:a02'
os.environ['PULSE_MS'] = '1000'
os.environ['LOG_PATH'] = LOG_PATH
os.environ['GATES'] = '1,2,3'
os.environ['GATE_TOKEN'] = 'test-token'

spec = importlib.util.spec_from_file_location('jj_bridge_server', SERVER_PY)
srv = importlib.util.module_from_spec(spec)
spec.loader.exec_module(srv)

passed = 0


def check(cond, msg):
    global passed
    if cond:
        passed += 1
        print('  ✓', msg)
    else:
        print('  ✗', msg)
        raise AssertionError(msg)


class FakeMsg:
    def __init__(self, topic, payload):
        self.topic = topic
        self.payload = payload.encode('utf-8')


print('[1] 设备映射解析')
check(srv.DEVICES == {
    '1': {'mac': '0090B2B90508', 'relay': 'A01'},
    '2': {'mac': '0090B2B90508', 'relay': 'A02'},
}, '小写 MAC / 带横线 MAC / 小写 relay 都能规范化')
check(srv.MAC_TO_GATES == {'0090B2B90508': ['1', '2']}, '一台设备（同 MAC）映射两个门')
check(srv.parse_device_map('1=BADMAC:A01,3=001122334455') == {'3': {'mac': '001122334455', 'relay': 'A01'}}, '非法 MAC 丢弃，relay 缺省 A01')

print('[2] on_connect 订阅设备 update 主题')
srv.client.on_connect(srv.client, None, None, 0)
check(('/croxnet/0090B2B90508/update', 1) in subscribed, '订阅 /croxnet/0090B2B90508/update（QoS1）')
check(('jingjie/gate/+/ack', 1) in subscribed and ('jingjie/gate/+/status', 1) in subscribed, '旧协议 ack/status 订阅保留')

print('[3] publish_open：科星设备走 /croxnet/<MAC>/set + 点动报文')
ok, topic, payload = srv.publish_open('1', 'bay_1', 'GO-REQ-1', 'scan', 'u_1')
check(ok is True, 'publish 返回 ok')
check(topic == '/croxnet/0090B2B90508/set', 'topic 为 /croxnet/<MAC>/set')
check(payload.get('A01') == '911000', 'A01 点动 1000ms 指令为 911000')
check(set(payload.keys()) == {'A01', 'res'}, 'payload 只有继电器指令和 res')
res1 = payload['res']
check(res1.isdigit() and len(res1) == 6, 'res 为 6 位数字码')
check(srv._pending_res[res1]['reqId'] == 'GO-REQ-1', 'res 已登记 reqId')
check(published[-1]['qos'] == 1 and published[-1]['retain'] is False, 'QoS1、不 retain')
check(json.loads(published[-1]['payload']) == payload, '发布内容为紧凑 JSON 且字段一致')

print('[4] 第二个门走 A02，同一 MAC 不同继电器')
ok2, topic2, payload2 = srv.publish_open('2', 'bay_2', 'GO-REQ-2', 'click', 'u_2')
check(topic2 == '/croxnet/0090B2B90508/set' and payload2.get('A02') == '911000', '门 2 → A02=911000')
check(payload2['res'] != payload['res'], '两次开门 res 码不重复')

print('[5] PULSE_MS 环境变量影响报文')
srv.PULSE_MS = 500
_, _, p3 = srv.publish_open('1', 'bay_1', 'GO-REQ-3', 'scan', 'u_1')
check(p3.get('A01') == '910500', 'PULSE_MS=500 → 910500')
srv.PULSE_MS = 1000

print('[6] 设备 update 回执：唤醒等待者、记日志、更新在线状态')
ev = {'set': __import__('threading').Event(), 'ok': None, 'value': None}
srv._ack_waiters['GO-REQ-2'] = ev
update = {'A01': 0, 'A02': 0, 'B01': 0, 'B02': 0, 'res': payload2['res']}
srv.client.on_message(srv.client, None, FakeMsg('/croxnet/0090B2B90508/update', json.dumps(update)))
check(ev['set'].is_set() and ev['ok'] is True, '回执唤醒 waiter 且 ok=True')
check(ev['value']['A02'] == 0 and ev['value']['res'] == payload2['res'], 'value 带回设备状态与 res')
check(payload2['res'] not in srv._pending_res, '回执后清理 pending res')
check(srv.device_state['0090B2B90508']['relays'] == {'A01': 0, 'A02': 0}, '记录继电器状态')
check(srv.device_state['0090B2B90508']['di'] == {'B01': 0, 'B02': 0}, '记录开关量状态')
with open(LOG_PATH, encoding='utf-8') as f:
    logs = [json.loads(line) for line in f if line.strip()]
ack_logs = [x for x in logs if x.get('type') == 'ack']
check(len(ack_logs) == 1 and ack_logs[0]['reqId'] == 'GO-REQ-2' and ack_logs[0]['device'] == '0090B2B90508', 'door_logs 记 ack（reqId/device/value）')

print('[7] 兼容固件把字段包在 data 里（带ID上传）')
srv.client.on_message(srv.client, None, FakeMsg('/croxnet/0090B2B90508/update', json.dumps({'id': '0090B2B90508', 'data': {'A01': 1, 'A02': 0, 'res': '999999'}})))
check(srv.device_state['0090B2B90508']['relays'] == {'A01': 1, 'A02': 0}, '嵌套 data 里的 A01/A02 能解出来')

print('[8] 未配置映射的门（gate 3）走旧协议，行为不变')
ok3, topic3, payload3 = srv.publish_open('3', 'bay_3', 'GO-REQ-4', 'click', 'u_3')
check(ok3 and topic3 == 'jingjie/gate/3/cmd', 'gate 3 → jingjie/gate/3/cmd')
check(payload3['cmd'] == 'open' and payload3['reqId'] == 'GO-REQ-4', '旧协议 payload 保持 cmd/reqId')
srv.client.on_message(srv.client, None, FakeMsg('jingjie/gate/3/ack', '{"reqId":"GO-REQ-4","ok":true}'))
with open(LOG_PATH, encoding='utf-8') as f:
    logs = [json.loads(line) for line in f if line.strip()]
check(any(x.get('type') == 'ack' and x.get('gate') == '3' for x in logs), '旧协议 ack 仍能写日志')

print(f'\n全部通过：{passed} 项')
