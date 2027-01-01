#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
塔塔洗车 · 科星 CX-6102E MQTT 连通性探测 / 点动开门测试（纯标准库，不需要 pip 装 paho）

用途：在店里/办公室的电脑上直连云服务器 MQTT Broker（43.142.248.231:1883），
      验证「设备已连上 Broker」并下发一次点动开门指令，看设备有没有把 res 回显回来。

用法示例（Git Bash / CMD / PowerShell 均可）：
  python deploy/gate/tools/mqtt_probe.py --password <MQTT_PASS>                # 只听 15 秒，看设备有没有上报
  python deploy/gate/tools/mqtt_probe.py --password <MQTT_PASS> --send         # 下发一次 1000ms 点动（门会动作！）
  python deploy/gate/tools/mqtt_probe.py --password <MQTT_PASS> --read         # 下发一次读状态
  python deploy/gate/tools/mqtt_probe.py --password <MQTT_PASS> --relay A02 --send --pulse-ms 500
  set MQTT_PASS=xxx && python deploy/gate/tools/mqtt_probe.py --send            # 也可用环境变量传密码

协议（科星《MQTT 协议文档》2025-09-01）：
  设备订阅 /croxnet/<MAC>/set     ← 云下发：{"A01":"911000","res":"100123"}
                                    9CDDDD = 点动(毫秒)，C 固定 1，DDDD 4 位毫秒（911000=1000ms）
  设备发布 /croxnet/<MAC>/update  → 云接收：{"A01":0,"A02":0,"B01":0,"B02":0,"res":"100123"}
                                    AXX 继电器状态 0/1，BXX 开关量 0/1，res 原样带回
  读状态：{"readall":0,"res":"100123"}（或 {"readsta":0,...}）
"""

import argparse
import json
import os
import socket
import struct
import sys
import time

DEFAULT_HOST = '43.142.248.231'
DEFAULT_PORT = 1883
DEFAULT_USER = 'gate'
DEFAULT_MAC = '0090B2B90508'


# ---------------- MQTT 3.1.1 最小实现 ----------------
def _u16(n):
    return struct.pack('>H', n)


def _str(s):
    b = s.encode('utf-8') if isinstance(s, str) else s
    return _u16(len(b)) + b


def _rem_len(n):
    out = bytearray()
    while True:
        b = n % 128
        n //= 128
        if n > 0:
            b |= 0x80
        out.append(b)
        if n == 0:
            break
    return bytes(out)


def pkt_connect(client_id, username=None, password=None, keepalive=30):
    flags = 0x02  # clean session
    payload = _str(client_id)
    if username:
        flags |= 0x80
        payload += _str(username)
        if password is not None:
            flags |= 0x40
            payload += _str(password)
    body = _str('MQTT') + bytes([4, flags]) + _u16(keepalive) + payload
    return bytes([0x10]) + _rem_len(len(body)) + body


def pkt_subscribe(pid, topic, qos=1):
    body = _u16(pid) + _str(topic) + bytes([qos])
    return bytes([0x82]) + _rem_len(len(body)) + body


def pkt_publish(topic, payload, qos=1, pid=1):
    body = _str(topic) + (_u16(pid) if qos else b'') + payload.encode('utf-8')
    return bytes([0x30 | (0x02 if qos else 0x00)]) + _rem_len(len(body)) + body


def pkt_ping():
    return b'\xc0\x00'


def _recv_exact(sock, n):
    buf = b''
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return buf


def read_packet(sock):
    """返回 (固定头字节, 剩余体)；对端关闭返回 (None, None)。socket 超时向上抛 socket.timeout"""
    hdr = _recv_exact(sock, 1)
    if hdr is None:
        return None, None
    length = 0
    mult = 1
    while True:
        b = _recv_exact(sock, 1)
        if b is None:
            return None, None
        length += (b[0] & 0x7F) * mult
        if not (b[0] & 0x80):
            break
        mult *= 128
    body = _recv_exact(sock, length) if length else b''
    if body is None:
        return None, None
    return hdr[0], body


def now_text():
    return time.strftime('%H:%M:%S')


def main():
    ap = argparse.ArgumentParser(description='科星 CX-6102E MQTT 连通性与点动开门探测')
    ap.add_argument('--host', default=DEFAULT_HOST)
    ap.add_argument('--port', type=int, default=DEFAULT_PORT)
    ap.add_argument('--user', default=DEFAULT_USER)
    ap.add_argument('--password', default=os.environ.get('MQTT_PASS', ''))
    ap.add_argument('--mac', default=DEFAULT_MAC, help='设备 MAC（12 位大写）；传空字符串则只订阅 /croxnet/#')
    ap.add_argument('--relay', default='A01', help='继电器通道：A01=第1路，A02=第2路')
    ap.add_argument('--pulse-ms', type=int, default=1000, help='点动毫秒（100~9999），默认 1000')
    ap.add_argument('--send', action='store_true', help='下发一次点动开门指令（门会真的动作！）')
    ap.add_argument('--read', action='store_true', help='下发一次读取状态指令')
    ap.add_argument('--listen', type=int, default=15, help='连接后观察多少秒，默认 15')
    args = ap.parse_args()

    if not args.password:
        print('缺少 MQTT 密码：用 --password 或环境变量 MQTT_PASS 传入（见服务器 /opt/jingjie-gate/.env）')
        return 2
    if not (100 <= args.pulse_ms <= 9999):
        print('--pulse-ms 必须在 100~9999 之间')
        return 2

    mac = (args.mac or '').strip().upper()
    set_topic = f'/croxnet/{mac}/set' if mac else ''
    update_topic = f'/croxnet/{mac}/update' if mac else '/croxnet/#'
    client_id = 'jj-probe-' + str(int(time.time() * 1000) % 1000000)

    print(f'连接 {args.host}:{args.port} （clientId={client_id}，user={args.user}）...')
    sock = socket.create_connection((args.host, args.port), timeout=8)
    sock.settimeout(5)
    sock.sendall(pkt_connect(client_id, args.user, args.password, keepalive=30))

    hdr, body = read_packet(sock)
    if hdr is None or (hdr >> 4) != 2 or len(body) < 2:
        print('连接失败：没有收到 CONNACK', hdr, body)
        return 1
    rc = body[1]
    if rc != 0:
        reasons = {1: '协议版本不支持', 2: 'clientId 被拒', 3: '服务不可用', 4: '用户名或密码错误', 5: '未授权'}
        print(f'CONNACK 拒绝 rc={rc}（{reasons.get(rc, "未知原因")}）')
        return 1
    print('✅ MQTT 登录成功（CONNACK rc=0）')

    pid = 1
    sock.sendall(pkt_subscribe(pid, update_topic, qos=1))
    pid += 1
    print(f'订阅：{update_topic}（QoS 1）')

    sent = []  # [(res_code, 描述)]

    if args.send:
        res = str(int(time.time() * 1000) % 900000 + 100000)  # 6 位数字
        value = '91' + str(args.pulse_ms).zfill(4)           # 9CDDDD：C=1 固定，DDDD=4位毫秒
        payload = json.dumps({args.relay: value, 'res': res}, separators=(',', ':'))
        sock.sendall(pkt_publish(set_topic, payload, qos=1, pid=pid))
        pid += 1
        sent.append((res, f'{args.relay}={value}（点动 {args.pulse_ms}ms）'))
        print(f'  下发点动：{set_topic}  {payload}')

    if args.read:
        res = str(int(time.time() * 1000) % 900000 + 100000)
        payload = json.dumps({'readall': 0, 'res': res}, separators=(',', ':'))
        sock.sendall(pkt_publish(set_topic, payload, qos=1, pid=pid))
        pid += 1
        sent.append((res, 'readall'))
        print(f'  下发读状态：{set_topic}  {payload}')

    sock.settimeout(0.5)
    deadline = time.time() + max(1, args.listen)
    acked = set()
    last_ping = time.time()
    print(f'观察 {args.listen} 秒（设备上报会实时打印；Ctrl+C 结束）...')
    try:
        while time.time() < deadline:
            if time.time() - last_ping > 15:
                sock.sendall(pkt_ping())
                last_ping = time.time()
            try:
                hdr, body = read_packet(sock)
            except socket.timeout:
                continue
            if hdr is None:
                print('连接被服务器关闭')
                break
            ptype = hdr >> 4
            qos = (hdr >> 1) & 0x03
            if ptype == 3:  # PUBLISH
                tlen = struct.unpack('>H', body[:2])[0]
                topic = body[2:2 + tlen].decode('utf-8', 'replace')
                rest = body[2 + tlen:]
                if qos > 0:  # 带 packet id 的 publish 跳过 2 字节
                    rest = rest[2:]
                text = rest.decode('utf-8', 'replace')
                try:
                    data = json.loads(text)
                    line = json.dumps(data, ensure_ascii=False)
                except Exception:
                    data = None
                    line = text[:200]
                mark = ''
                if isinstance(data, dict) and 'res' in data:
                    r = str(data['res'])
                    for c, desc in sent:
                        if r == c:
                            acked.add(r)
                            mark = f'  ✅ 回执匹配「{desc}」'
                print(f'[{now_text()}] {topic}  ← {line}{mark}')
            elif ptype == 9:  # SUBACK
                print('  SUBACK：订阅成功')
            elif ptype == 13:  # PINGRESP
                pass
            elif ptype == 4:  # PUBACK
                pass
    except KeyboardInterrupt:
        pass

    if sent:
        miss = [c for c, _ in sent if c not in acked]
        if miss:
            print(f'\n⚠️ 没有收到 res={", ".join(miss)} 的回执：设备没执行 / 没连上 / 主题没对上，检查设备配置和网络')
        else:
            print('\n✅ 所有指令都收到设备回执')
    sock.close()
    return 0


if __name__ == '__main__':
    sys.exit(main())
