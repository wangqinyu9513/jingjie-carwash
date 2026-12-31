#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
桥接服务（deploy/gate/bridge/server.py）协议适配自测：不连真实 MQTT，纯逻辑 + 本地 HTTP 校验。
拓扑：一机一门（一台 CX-6102E 只管一个门，默认 A01 继电器 + B01 门磁），3 台控制器对应门 1/2/3。
运行：python deploy/gate/tools/test_bridge_protocol.py
"""

import importlib.util
import json
import os
import sys
import tempfile
import threading
import time
import types
import urllib.error
import urllib.request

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
MAC1 = '0090B2B90508'
MAC2 = '001122334455'
# 一机一门：门1 = MAC1（只写 MAC，默认 A01+B01）；门2 = MAC2（A01，第三段 "-" 表示不接门磁）；门3 未接
os.environ['DEVICE_MAP'] = f'1={MAC1.lower()},2={MAC2}:A01:-'
os.environ['PULSE_MS'] = '1000'
os.environ['LOG_PATH'] = LOG_PATH
os.environ['GATES'] = '1,2,3'
os.environ['GATE_TOKEN'] = 'test-token'
os.environ['DI_ACTIVE'] = '1'
os.environ['STRICT_UNMAPPED'] = '1'
os.environ['ACK_TIMEOUT_SEC'] = '0'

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


def read_logs():
    with open(LOG_PATH, encoding='utf-8') as f:
        return [json.loads(line) for line in f if line.strip()]


def post_open(body, timeout=6):
    """调本地桥接 HTTP（直接走 Handler，不经过网络）"""
    data = json.dumps(body).encode('utf-8')
    req = urllib.request.Request(f'http://127.0.0.1:{HTTP_PORT}/api/door/open', data=data, method='POST')
    req.add_header('Content-Type', 'application/json')
    req.add_header('X-Gate-Token', 'test-token')
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode('utf-8'))
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode('utf-8'))


print('[1] 一机一门映射解析：默认 A01+B01，mac 规范化')
check(srv.DEVICES == {
    '1': {'mac': MAC1, 'relay': 'A01', 'di': 'B01', 'val': 'str'},
    '2': {'mac': MAC2, 'relay': 'A01', 'di': '', 'val': 'str'},
}, '门1 只写 MAC → 默认 A01+B01；门2 显式 A01 且 "-" 关闭门磁')
check(srv.MAC_TO_GATES == {MAC1: ['1'], MAC2: ['2']}, '每台控制器只绑定一个门（一机一门）')
check(srv.parse_device_map('1=BADMAC,3=001122334455') == {'3': {'mac': MAC2, 'relay': 'A01', 'di': 'B01', 'val': 'str'}},
      '非法 MAC 丢弃；relay/di 缺省 A01/B01')
check(srv.parse_device_map('1=0090-B2-B9-05-08:a01:b01') == {'1': {'mac': MAC1, 'relay': 'A01', 'di': 'B01', 'val': 'str'}},
      '带横线/小写 MAC 与 relay/di 规范化')
check(srv.parse_device_map('1=0090B2B90508:A01:-') == {'1': {'mac': MAC1, 'relay': 'A01', 'di': '', 'val': 'str'}},
      '第三段写 "-" 表示该门不接门磁')

# 防止两个门共用同一台控制器（否则开 A 门实际开了 B 门）
srv.CONFIG_WARNINGS.clear()
dup = srv.parse_device_map(f'1={MAC1},2={MAC1},3={MAC2}')
check(dup == {'1': {'mac': MAC1, 'relay': 'A01', 'di': 'B01', 'val': 'str'}, '3': {'mac': MAC2, 'relay': 'A01', 'di': 'B01', 'val': 'str'}},
      '同一 MAC 重复绑定两个门：只保留先出现的门')
check(len(srv.CONFIG_WARNINGS) == 1 and MAC1 in srv.CONFIG_WARNINGS[0] and '一机一门' in srv.CONFIG_WARNINGS[0],
      '重复绑定记录配置告警（/health 可见）')

print('[2] on_connect 订阅每台设备各自的 update 主题')
srv.client.on_connect(srv.client, None, None, 0)
check((f'/croxnet/{MAC1}/update', 1) in subscribed, '订阅门1 控制器 /croxnet/<MAC1>/update（QoS1）')
check((f'/croxnet/{MAC2}/update', 1) in subscribed, '订阅门2 控制器 /croxnet/<MAC2>/update（QoS1）')
check(('jingjie/gate/+/ack', 1) in subscribed and ('jingjie/gate/+/status', 1) in subscribed, '旧协议 ack/status 订阅保留')

print('[3] publish_open：门1 → MAC1 的 A01 点动报文')
ok, topic, payload = srv.publish_open('1', 'bay_1', 'GO-REQ-1', 'scan', 'u_1')
check(ok is True, 'publish 返回 ok')
check(topic == f'/croxnet/{MAC1}/set', 'topic 为 /croxnet/<MAC1>/set')
check(payload.get('A01') == '911000', 'A01 点动 1000ms 指令为 911000')
check(set(payload.keys()) == {'A01', 'res'}, 'payload 只有继电器指令和 res')
res1 = payload['res']
check(res1.isdigit() and len(res1) == 6, 'res 为 6 位数字码')
check(srv._pending_res[res1]['reqId'] == 'GO-REQ-1', 'res 已登记 reqId')
check(published[-1]['qos'] == 1 and published[-1]['retain'] is False, 'QoS1、不 retain')
check(json.loads(published[-1]['payload']) == payload, '发布内容为紧凑 JSON 且字段一致')

print('[4] 门2 是另一台控制器：走 MAC2 的 A01（不再共用同一台设备的 A02）')
ok2, topic2, payload2 = srv.publish_open('2', 'bay_2', 'GO-REQ-2', 'click', 'u_2')
check(topic2 == f'/croxnet/{MAC2}/set', '门 2 → /croxnet/<MAC2>/set')
check(payload2.get('A01') == '911000' and 'A02' not in payload2, '门 2 → 同样用 A01=911000')
check(payload2['res'] != payload['res'], '两次开门 res 码不重复')

print('[5] PULSE_MS 环境变量影响报文')
srv.PULSE_MS = 500
_, _, p3 = srv.publish_open('1', 'bay_1', 'GO-REQ-3', 'scan', 'u_1')
check(p3.get('A01') == '910500', 'PULSE_MS=500 → 910500')
srv.PULSE_MS = 1000

print('[5.1] DEVICE_MAP 第四段 val=num：老固件（CX-5204E）下发布数字型指令')
check(srv.parse_device_map(f'2={MAC2}:A01:B01:num') == {'2': {'mac': MAC2, 'relay': 'A01', 'di': 'B01', 'val': 'num'}},
      '第四段写 num 解析为数字型指令值')
_dev2 = srv.DEVICES['2']
srv.DEVICES['2'] = {'mac': MAC2, 'relay': 'A01', 'di': 'B01', 'val': 'num'}
_, _, pnum = srv.publish_open('2', 'bay_2', 'GO-REQ-N', 'click', 'u_2')
check(pnum.get('A01') == 911000 and isinstance(pnum.get('A01'), int), 'val=num → A01 下发数字 911000（非字符串）')
check(json.loads(published[-1]['payload']).get('A01') == 911000, '线上 JSON 里 A01 为数字')
srv.DEVICES['2'] = _dev2
srv._pending_res.pop(pnum['res'], None)

print('[6] 设备 update：按 MAC 隔离；无门磁的门收 res 即完成；有门磁的门等 B01 触发')
# 门2（无门磁）：MAC2 的回执唤醒
ev2 = {'set': threading.Event(), 'ok': None, 'ack': None, 'value': None, 'di': None,
       'doorOpened': None, 'gate': '2', 'mac': MAC2, 'di_channel': ''}
srv._ack_waiters['GO-REQ-2'] = ev2
upd2 = {'A01': 0, 'A02': 0, 'B01': 0, 'B02': 0, 'res': payload2['res']}
srv.client.on_message(srv.client, None, FakeMsg(f'/croxnet/{MAC2}/update', json.dumps(upd2)))
check(ev2['set'].is_set() and ev2['ack'] is True, '门2：res 回执唤醒 waiter 且 ack=True')
check(ev2['value'] == {'A01': 0, 'A02': 0}, 'value 只含继电器状态（A01/A02）')
check(ev2['doorOpened'] is None, '门2 未接门磁：doorOpened 保持 None（未知）')
check(payload2['res'] not in srv._pending_res, '回执后清理 pending res')
check(srv.device_state[MAC2]['relays'] == {'A01': 0, 'A02': 0}, '记录 MAC2 继电器状态')
check(srv.device_state[MAC2]['di'] == {'B01': 0, 'B02': 0}, '记录 MAC2 开关量状态')
check(srv.device_state[MAC2]['gates'] == ['2'] and MAC1 not in srv.device_state, '设备状态按 MAC 独立，不串到门1 的控制器')
srv._ack_waiters.pop('GO-REQ-2', None)

# 门1（有门磁 B01）
_, _, p4 = srv.publish_open('1', 'bay_1', 'GO-REQ-4', 'scan', 'u_1')
ev1 = {'set': threading.Event(), 'ok': None, 'ack': None, 'value': None, 'di': None,
       'doorOpened': None, 'gate': '1', 'mac': MAC1, 'di_channel': 'B01'}
srv._ack_waiters['GO-REQ-4'] = ev1
# 别的控制器（MAC2）回显了同一个 res → 必须忽略（多设备防串号）
srv.client.on_message(srv.client, None, FakeMsg(f'/croxnet/{MAC2}/update',
                                                json.dumps({'A01': 0, 'A02': 0, 'B01': 0, 'B02': 0, 'res': p4['res']})))
check(ev1['ack'] is None and not ev1['set'].is_set(), '其它控制器的同号回执不被认领（防串号）')
check(p4['res'] in srv._pending_res, '不匹配的回执把 pending res 放回，等本设备回执')
# 门1 本机回执 res，但门磁 B01=0
srv.client.on_message(srv.client, None, FakeMsg(f'/croxnet/{MAC1}/update',
                                                json.dumps({'A01': 0, 'A02': 0, 'B01': 0, 'B02': 0, 'res': p4['res']})))
check(ev1['ack'] is True and ev1['doorOpened'] is None, '门1：res 到了但门磁 B01=0 → ack=True、doorOpened 仍 None、不唤醒')
check(not ev1['set'].is_set(), '门1：继续等门磁（不提前放行）')
srv.client.on_message(srv.client, None, FakeMsg(f'/croxnet/{MAC1}/update',
                                                json.dumps({'A01': 0, 'A02': 0, 'B01': 1, 'B02': 0})))
check(ev1['doorOpened'] is True and ev1['set'].is_set(), '门1：B01=1（门磁触发）→ doorOpened=True 并唤醒')
check(ev1['di']['B01'] == 1, 'waiter 记录门磁状态')
srv._ack_waiters.pop('GO-REQ-4', None)
logs = read_logs()
check(any(x.get('type') == 'door' and x.get('reqId') == 'GO-REQ-4' and x.get('doorOpened') for x in logs),
      'door_logs 记一条 door 事件（门磁确认）')
check(any(x.get('type') == 'ack' and x.get('reqId') == 'GO-REQ-2' and x.get('device') == MAC2 for x in logs),
      'door_logs 记 ack（reqId/device/value）')

print('[7] 兼容固件把字段包在 data 里（带ID上传）')
srv.client.on_message(srv.client, None, FakeMsg(f'/croxnet/{MAC1}/update',
                                                json.dumps({'id': MAC1, 'data': {'A01': 1, 'A02': 0, 'res': '999999'}})))
check(srv.device_state[MAC1]['relays'] == {'A01': 1, 'A02': 0}, '嵌套 data 里的 A01/A02 能解出来')

print('[8] 未配置映射的门（gate 3）旧协议可关（STRICT_UNMAPPED=0 时灰度回退）')
srv.STRICT_UNMAPPED = False
ok3, topic3, payload3 = srv.publish_open('3', 'bay_3', 'GO-REQ-5', 'click', 'u_3')
check(ok3 and topic3 == 'jingjie/gate/3/cmd', 'gate 3 → jingjie/gate/3/cmd')
check(payload3['cmd'] == 'open' and payload3['reqId'] == 'GO-REQ-5', '旧协议 payload 保持 cmd/reqId')
srv.client.on_message(srv.client, None, FakeMsg('jingjie/gate/3/ack', '{"reqId":"GO-REQ-5","ok":true}'))
check(any(x.get('type') == 'ack' and x.get('gate') == '3' for x in read_logs()), '旧协议 ack 仍能写日志')
srv.STRICT_UNMAPPED = True

print('[9] HTTP 端到端：严格拒绝未接设备的门 / 执行回执 / 门磁确认 / 超时')
published.clear()
srv.ACK_TIMEOUT_SEC = 1.2
httpd = srv.ThreadingHTTPServer(('127.0.0.1', 0), srv.Handler)
HTTP_PORT = httpd.server_address[1]
threading.Thread(target=httpd.serve_forever, daemon=True).start()

# 9.1 gate 3 未接控制器 → 503
code, body = post_open({'gate': '3', 'bayId': 'bay_3', 'reqId': 'H-3'})
check(code == 503 and '尚未接入门禁控制器' in body.get('msg', ''), 'gate 3 未映射 → 503 明确报错（不假装成功）')
check(not any('jingjie/gate/3/cmd' == p['topic'] for p in published), 'gate 3 没有往旧主题发消息')

# 9.2 门1：设备收到指令后回 res + B01=1 → ack=True, doorOpened=True
result = {}


def do_post(body):
    result['code'], result['body'] = post_open(body)


t = threading.Thread(target=do_post, args=({'gate': '1', 'bayId': 'bay_1', 'reqId': 'H-1', 'source': 'scan'},))
t.start()
for _ in range(50):
    time.sleep(0.05)
    if any(p['topic'] == f'/croxnet/{MAC1}/set' for p in published):
        last = json.loads(published[-1]['payload'])
        if 'res' in last and last.get('A01') == '911000':
            break
check(last.get('A01') == '911000', '门1 下发 A01 点动报文')
srv.client.on_message(srv.client, None, FakeMsg(f'/croxnet/{MAC1}/update',
                                                json.dumps({'A01': 0, 'A02': 0, 'B01': 0, 'B02': 0, 'res': last['res']})))
time.sleep(0.2)
check(t.is_alive(), '只有 res 没有门磁：HTTP 请求仍在等（等 B01 触发）')
srv.client.on_message(srv.client, None, FakeMsg(f'/croxnet/{MAC1}/update',
                                                json.dumps({'A01': 0, 'A02': 0, 'B01': 1, 'B02': 0})))
t.join(3)
b = result['body']
check(result['code'] == 200 and b['published'] is True and b['ack'] is True and b['doorOpened'] is True,
      '门1：HTTP 返回 published/ack/doorOpened 全 True')
check(b['ackEnabled'] is True and b['di']['B01'] == 1, '返回 ackEnabled=True、di.B01=1')

# 9.3 门2（无门磁）：只 res 回执即返回 ack=True、doorOpened=None
result.clear()
t = threading.Thread(target=do_post, args=({'gate': '2', 'bayId': 'bay_2', 'reqId': 'H-2'},))
t.start()
time.sleep(0.2)
m2 = [p for p in published if p['topic'] == f'/croxnet/{MAC2}/set']
m2_alt = [p for p in published if p['topic'] == f'/croxnet/{MAC2}/set{MAC2}']
check(bool(m2) and json.loads(m2[-1]['payload']).get('A01') == '911000', '门2 下发到 MAC2 的 set 主题')
check(bool(m2_alt) and json.loads(m2_alt[-1]['payload']) == json.loads(m2[-1]['payload']),
      '门2 双发到 set+MAC 变体主题（兼容主题尾部追加设备 ID 的设备）')
last = json.loads(m2[-1]['payload'])
# 用「主题尾部追加设备 ID」的变体主题回执，验证 on_message 归一化兼容
srv.client.on_message(srv.client, None, FakeMsg(f'/croxnet/{MAC2}/update{MAC2}',
                                                json.dumps({'A01': 0, 'A02': 0, 'B01': 0, 'B02': 0, 'res': last['res']})))
t.join(3)
b = result['body']
check(result['code'] == 200 and b['ack'] is True and b['doorOpened'] is None, '门2：ack=True、doorOpened=None（未接门磁）')

# 9.4 设备无响应（离线）→ 超时返回 ack=None，不报错但要能看出未确认
result.clear()
t0 = time.time()
t = threading.Thread(target=do_post, args=({'gate': '1', 'bayId': 'bay_1', 'reqId': 'H-4'},))
t.start()
t.join(4)
elapsed = time.time() - t0
b = result['body']
check(result['code'] == 200 and b['published'] is True and b['ack'] is None and b['doorOpened'] is None,
      '设备无响应：published=True、ack=None、doorOpened=None（云函数据此不算成功）')
check(1.0 <= elapsed < 3.0, f'等待时长约等于 ACK_TIMEOUT_SEC（实测 {elapsed:.1f}s）')

httpd.shutdown()
print(f'\n全部通过：{passed} 项')
