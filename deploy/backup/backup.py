#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
塔塔洗车 · 云开发数据 → 云服务器 MySQL 定时备份服务

流程（每 BACKUP_INTERVAL_HOURS 小时跑一轮，默认 12 小时）：
  1. 通过云开发 HTTP 网关（tcb gateway route → 云函数 api 的 action=backup.export）
     分页拉取 orders / services / users / balance_logs / audit_logs / admin_logs / bookings / door_logs
  2. 写入 MySQL：一个集合一张表（表名同集合名），_id 当主键，INSERT ... ON DUPLICATE KEY UPDATE 覆盖
     原始文档整体存进 doc JSON 列（字段全保留），同时把常用字段抽成列方便 SQL 查询/对账
  3. 把 orders 的基础服务与 extras 附加服务展开到 order_items 明细表，
     一条 SQL 即可按「客人 → 订单 → 服务 → 单价/数量/金额」对账
  4. 每次运行写 backup_runs 表（开始/结束时间、各集合拉取条数、是否成功、错误信息）

增量策略：
  - 默认全量（每轮都拉全表；数据量几百条级别，全量最稳、不会漏更新）
  - 每 BACKUP_FULL_EVERY_HOURS 小时一次「全量」，其余轮次按 since=上次成功时间 增量（只拉更新的）
    ⚠️ 增量只适用 createdAt/time 单调递增的字段；被「更新」但时间字段不变的记录要等下一轮全量补上

环境变量（docker-compose 注入）：
  MYSQL_HOST / MYSQL_PORT / MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE
  CLOUD_GATEWAY_URL   云开发 HTTP 网关地址（默认按环境 ID 拼）
  CLOUD_ENV_ID        云环境 ID
  BACKUP_TOKEN        与云函数 api 环境变量 BACKUP_TOKEN 一致
  BACKUP_INTERVAL_HOURS     默认 12
  BACKUP_FULL_EVERY_HOURS   默认 168（7 天一次全量）
"""

import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

import pymysql

MYSQL_HOST = os.environ.get('MYSQL_HOST', 'mysql')
MYSQL_PORT = int(os.environ.get('MYSQL_PORT', '3306'))
MYSQL_USER = os.environ.get('MYSQL_USER', 'jingjie')
MYSQL_PASSWORD = os.environ.get('MYSQL_PASSWORD', '')
MYSQL_DATABASE = os.environ.get('MYSQL_DATABASE', 'jingjie_backup')

CLOUD_ENV_ID = os.environ.get('CLOUD_ENV_ID', '')
CLOUD_GATEWAY_URL = os.environ.get('CLOUD_GATEWAY_URL', '').rstrip('/')
# 云开发「HTTP 访问服务默认域名」：<envId>-<数字>.ap-shanghai.app.tcloudbase.com（见 tcb gateway domain list）
# 注意不是 <envId>.api.tcloudbasegateway.com（那个域名要求 AccessToken，匿名请求会 401）
CLOUD_GATEWAY_HOST = os.environ.get('CLOUD_GATEWAY_HOST', 'typical-elephant-d6el8i5dd205766-1570433997.ap-shanghai.app.tcloudbase.com')
BACKUP_TOKEN = os.environ.get('BACKUP_TOKEN', '')
BACKUP_INTERVAL_HOURS = float(os.environ.get('BACKUP_INTERVAL_HOURS', '12'))
BACKUP_FULL_EVERY_HOURS = float(os.environ.get('BACKUP_FULL_EVERY_HOURS', '168'))
PAGE_SIZE = int(os.environ.get('BACKUP_PAGE_SIZE', '500'))
# 网关路由路径（tcb gateway route add --path /jitubackup --target function:api）
GATEWAY_PATH = os.environ.get('CLOUD_GATEWAY_PATH', '/jitubackup')

# 每张表的时间索引列（用抽取后的列名）
INDEX_COL = {
    'orders': 'created_at', 'services': 'updated_at', 'users': 'created_at',
    'balance_logs': 'time', 'audit_logs': 'time',
    'admin_logs': 'time', 'bookings': 'created_at', 'door_logs': 'time',
}

# 要备份的集合 + 用于增量过滤的时间字段（与云函数 backup.export 的 BACKUP_COLLECTIONS 对齐）
COLLECTIONS = [
    # (集合名, 时间字段, 建表时抽出的常用列)
    ('services', 'updatedAt', [
        ('name', 'VARCHAR(80)'), ('category', 'VARCHAR(24)'), ('price', 'DECIMAL(12,2)'),
        ('unit', 'VARCHAR(32)'), ('duration', 'INT'), ('description', 'VARCHAR(255)'),
        ('tags', 'VARCHAR(255)'), ('features', 'VARCHAR(255)'), ('status', 'VARCHAR(16)'),
        ('deleted', 'TINYINT(1)'), ('sort', 'INT'), ('created_at', 'BIGINT'), ('updated_at', 'BIGINT'),
    ]),
    ('orders', 'createdAt', [
        ('user_id', 'VARCHAR(64)'), ('status', 'VARCHAR(24)'), ('service_id', 'VARCHAR(64)'),
        ('service_name', 'VARCHAR(128)'), ('price', 'DECIMAL(12,2)'), ('total_price', 'DECIMAL(12,2)'),
        ('time_fee', 'DECIMAL(12,2)'), ('start_fee', 'DECIMAL(12,2)'), ('balance_used', 'DECIMAL(12,2)'),
        ('gift_used', 'DECIMAL(12,2)'), ('debt', 'DECIMAL(12,2)'), ('bay_id', 'VARCHAR(64)'),
        ('pay_method', 'VARCHAR(24)'), ('gate_billing', 'TINYINT(1)'), ('used_seconds', 'INT'),
        ('created_at', 'BIGINT'), ('finished_at', 'BIGINT'),
    ]),
    ('users', 'createdAt', [
        ('nick_name', 'VARCHAR(128)'), ('phone', 'VARCHAR(32)'), ('car_no', 'VARCHAR(32)'),
        ('balance', 'DECIMAL(12,2)'), ('gift_balance', 'DECIMAL(12,2)'), ('role', 'VARCHAR(24)'),
        ('created_at', 'BIGINT'),
    ]),
    ('balance_logs', 'time', [
        ('user_id', 'VARCHAR(64)'), ('type', 'VARCHAR(24)'), ('amount', 'DECIMAL(12,2)'),
        ('bonus', 'DECIMAL(12,2)'), ('debt', 'DECIMAL(12,2)'), ('title', 'VARCHAR(255)'),
        ('order_id', 'VARCHAR(64)'), ('time', 'BIGINT'),
    ]),
    ('audit_logs', 'time', [
        ('action', 'VARCHAR(64)'), ('actor_role', 'VARCHAR(24)'), ('actor_id', 'VARCHAR(64)'),
        ('actor_name', 'VARCHAR(128)'), ('ok', 'TINYINT(1)'), ('error_code', 'INT'),
        ('error_msg', 'VARCHAR(255)'), ('summary', 'VARCHAR(500)'), ('time', 'BIGINT'),
    ]),
    ('admin_logs', 'time', [
        ('action', 'VARCHAR(64)'), ('operator_name', 'VARCHAR(128)'), ('detail', 'TEXT'), ('time', 'BIGINT'),
    ]),
    ('bookings', 'createdAt', [
        ('user_id', 'VARCHAR(64)'), ('service_id', 'VARCHAR(64)'), ('service_name', 'VARCHAR(128)'),
        ('phone', 'VARCHAR(32)'), ('nick_name', 'VARCHAR(128)'), ('car_no', 'VARCHAR(32)'),
        ('date', 'VARCHAR(16)'), ('time_text', 'VARCHAR(16)'), ('status', 'VARCHAR(24)'),
        ('remark', 'VARCHAR(255)'), ('created_at', 'BIGINT'),
    ]),
    ('door_logs', 'time', [
        ('user_id', 'VARCHAR(64)'), ('bay_id', 'VARCHAR(64)'), ('gate_id', 'VARCHAR(16)'),
        ('mode', 'VARCHAR(16)'), ('source', 'VARCHAR(16)'), ('ok', 'TINYINT(1)'),
        ('time_fee', 'DECIMAL(12,2)'), ('error', 'VARCHAR(255)'), ('time', 'BIGINT'),
    ]),
]

TZ = timezone(timedelta(hours=8))


def log(msg):
    print('[backup %s] %s' % (datetime.now(TZ).strftime('%Y-%m-%d %H:%M:%S'), msg), flush=True)


def gateway_url():
    if CLOUD_GATEWAY_URL:
        return CLOUD_GATEWAY_URL.rstrip('/') + GATEWAY_PATH
    if not CLOUD_GATEWAY_HOST:
        raise RuntimeError('缺少 CLOUD_GATEWAY_HOST / CLOUD_GATEWAY_URL')
    return 'https://%s%s' % (CLOUD_GATEWAY_HOST.strip('/'), GATEWAY_PATH)


def call_cloud(action, payload, timeout=30):
    """POST JSON 到云开发网关（tcb gateway route → api 云函数），返回解析后的 {code, data, message}"""
    url = gateway_url()
    body = json.dumps({'action': action, 'payload': payload}, ensure_ascii=False).encode('utf-8')
    req = urllib.request.Request(url, data=body, method='POST', headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        raw = e.read().decode('utf-8', 'replace')
        raise RuntimeError('云函数 HTTP %s: %s' % (e.code, raw[:300]))
    try:
        data = json.loads(raw)
    except Exception:
        raise RuntimeError('云函数返回不是 JSON: %s' % raw[:300])
    # 网关有时把函数结果包在 body / data 里
    if isinstance(data, dict) and 'code' not in data and isinstance(data.get('body'), str):
        try:
            data = json.loads(data['body'])
        except Exception:
            pass
    return data


def fetch_collection(name, *, full, since_ms):
    """分页拉取一个集合的全部文档。返回 rows；拉取失败直接抛错让本轮记失败"""
    rows = []
    skip = 0
    while True:
        payload = {'collection': name, 'token': BACKUP_TOKEN, 'skip': skip, 'limit': PAGE_SIZE}
        if not full and since_ms:
            payload['since'] = since_ms
        res = call_cloud('backup.export', payload)
        if not res or res.get('code') != 0:
            raise RuntimeError('backup.export(%s) 失败: %s' % (name, json.dumps(res, ensure_ascii=False)[:300]))
        data = res.get('data') or {}
        batch = data.get('rows') or []
        rows.extend(batch)
        if data.get('done') or len(batch) < PAGE_SIZE:
            break
        skip = int(data.get('nextSkip') or (skip + len(batch)))
        if skip <= 0:
            break
    return rows


def ensure_schema(conn):
    """建库/建表/建 backup_runs（幂等）"""
    cur = conn.cursor()
    cur.execute(
        "CREATE TABLE IF NOT EXISTS backup_runs ("
        "id BIGINT AUTO_INCREMENT PRIMARY KEY,"
        "started_at BIGINT NOT NULL, finished_at BIGINT NULL,"
        "mode VARCHAR(8) NOT NULL, ok TINYINT(1) NOT NULL DEFAULT 0,"
        "total_rows INT NOT NULL DEFAULT 0, detail TEXT NULL, error VARCHAR(500) NULL"
        ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4"
    )
    for (name, tfield, cols) in COLLECTIONS:
        col_defs = []
        for col, typ in cols:
            col_defs.append('`%s` %s NULL' % (col, typ))
        cur.execute(
            "CREATE TABLE IF NOT EXISTS `%s` ("
            "`_id` VARCHAR(80) NOT NULL PRIMARY KEY,"
            "%s"
            "`doc` JSON NOT NULL,"
            "`synced_at` BIGINT NOT NULL,"
            "INDEX idx_time (%s)"
            ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4"
            % (name, (''.join(c + ', ' for c in col_defs)), INDEX_COL.get(name, tfield.lower()))
        )
    # 订单服务明细表：基础服务 + 附加服务逐行展开，方便按客人/订单/服务直接 SQL 对账
    cur.execute(
        "CREATE TABLE IF NOT EXISTS `order_items` ("
        "`_id` VARCHAR(120) NOT NULL PRIMARY KEY,"
        "`order_id` VARCHAR(80) NOT NULL,"
        "`user_id` VARCHAR(64) NULL,"
        "`service_id` VARCHAR(64) NULL,"
        "`service_name` VARCHAR(128) NULL,"
        "`kind` VARCHAR(16) NULL,"
        "`unit_price` DECIMAL(12,2) NULL,"
        "`qty` INT NULL,"
        "`amount` DECIMAL(12,2) NULL,"
        "`item_time` BIGINT NULL,"
        "`created_at` BIGINT NULL,"
        "`doc` JSON NOT NULL,"
        "`synced_at` BIGINT NOT NULL,"
        "INDEX idx_order (order_id), INDEX idx_user (user_id),"
        "INDEX idx_service (service_id), INDEX idx_time (created_at)"
        ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4"
    )
    conn.commit()


def _get(doc, *keys):
    """从 doc 里按多个候选键取第一个存在的值"""
    for k in keys:
        if k in doc and doc[k] is not None:
            return doc[k]
    return None


def build_columns(name):
    """把原始文档映射到抽出的列（按集合名写死的映射，保持简单可读）"""
    if name == 'services':
        return lambda d: [
            _get(d, 'name'), _get(d, 'category'), _get(d, 'price'), _get(d, 'unit'), _get(d, 'duration'),
            _get(d, 'desc'), json.dumps(d.get('tags') or [], ensure_ascii=False),
            json.dumps(d.get('features') or [], ensure_ascii=False),
            _get(d, 'status'), 1 if d.get('deleted') else 0, _get(d, 'sort'),
            _get(d, 'createdAt'), _get(d, 'updatedAt', 'createdAt'),
        ]
    if name == 'orders':
        return lambda d: [
            _get(d, 'userId'), _get(d, 'status'), _get(d, 'serviceId'), _get(d, 'serviceName'),
            _get(d, 'price'), _get(d, 'totalPrice'), _get(d, 'timeFee'), _get(d, 'startFee', 'basePrice'),
            _get(d, 'balanceUsed'), _get(d, 'giftUsed'), _get(d, 'debt'), _get(d, 'bayId'),
            _get(d, 'payMethod'), 1 if d.get('gateBilling') else 0, _get(d, 'usedSeconds'),
            _get(d, 'createdAt'), _get(d, 'finishedAt'),
        ]
    if name == 'users':
        return lambda d: [
            _get(d, 'nickName'), _get(d, 'phone'), _get(d, 'carNo'),
            _get(d, 'balance'), _get(d, 'giftBalance'), _get(d, 'role'), _get(d, 'createdAt'),
        ]
    if name == 'balance_logs':
        return lambda d: [
            _get(d, 'userId'), _get(d, 'type'), _get(d, 'amount'), _get(d, 'bonus'),
            _get(d, 'debt'), _get(d, 'title'), _get(d, 'orderId'), _get(d, 'time'),
        ]
    if name == 'audit_logs':
        return lambda d: [
            _get(d, 'action'), _get(d, 'actorRole'), _get(d, 'actorId'), _get(d, 'actorName'),
            _get(d, 'ok') and 1 or 0, _get(d, 'errorCode'), _get(d, 'errorMsg'), _get(d, 'summary'), _get(d, 'time'),
        ]
    if name == 'admin_logs':
        return lambda d: [_get(d, 'action'), _get(d, 'operatorName'), _get(d, 'detail'), _get(d, 'time')]
    if name == 'bookings':
        return lambda d: [
            _get(d, 'userId'), _get(d, 'serviceId'), _get(d, 'serviceName'), _get(d, 'phone'),
            _get(d, 'nickName'), _get(d, 'carNo'), _get(d, 'date'), _get(d, 'time'), _get(d, 'status'),
            _get(d, 'remark'), _get(d, 'createdAt'),
        ]
    if name == 'door_logs':
        return lambda d: [
            _get(d, 'userId'), _get(d, 'bayId'), _get(d, 'gateId'), _get(d, 'mode'), _get(d, 'source'),
            1 if d.get('ok') else 0, _get(d, 'timeFee'), _get(d, 'error'), _get(d, 'time'),
        ]
    return lambda d: []


def upsert_rows(conn, name, rows, now_ms):
    """把一个集合的文档 upsert 进 MySQL（_id 主键幂等）"""
    col_names = [c for c, _ in next(c for c in COLLECTIONS if c[0] == name)[2]]
    mapper = build_columns(name)
    cur = conn.cursor()
    # 占位符总数：_id(1) + 抽出的列(len) + doc(1) + synced_at(1)
    insert_cols = '`_id`, ' + ''.join('`%s`, ' % c for c in col_names) + '`doc`, `synced_at`'
    placeholders = ', '.join(['%s'] * (len(col_names) + 3))
    sql = (
        'INSERT INTO `' + name + '` (' + insert_cols + ') VALUES (' + placeholders + ') '
        'ON DUPLICATE KEY UPDATE '
        + ''.join('`%s`=VALUES(`%s`), ' % (c, c) for c in col_names)
        + '`doc`=VALUES(`doc`), `synced_at`=VALUES(`synced_at`)'
    )
    n = 0
    for d in rows:
        if not isinstance(d, dict) or not d.get('_id'):
            continue
        # 去掉 _id 以外的内部字段不进 simplified；doc 存原样（含 _openid/_id）
        doc = {k: v for k, v in d.items() if k != '_id'}
        vals = mapper(d)
        params = [str(d['_id'])] + [v for v in vals] + [json.dumps(doc, ensure_ascii=False, default=str), now_ms]
        cur.execute(sql, params)
        n += 1
    conn.commit()
    return n


def sync_order_items(conn, orders, now_ms):
    """把订单的基础服务与 extras 附加服务展开成 order_items 明细行（幂等重建）"""
    if not orders:
        return 0
    cur = conn.cursor()
    by_order = {}
    for d in orders:
        if not isinstance(d, dict) or not d.get('_id'):
            continue
        oid = str(d['_id'])
        uid = _get(d, 'userId')
        created = _get(d, 'createdAt')
        items = [{
            '_id': oid + '#base',
            'order_id': oid,
            'user_id': uid,
            'service_id': _get(d, 'serviceId'),
            'service_name': _get(d, 'serviceName'),
            'kind': 'base',
            'unit_price': _get(d, 'price'),
            'qty': 1,
            'amount': _get(d, 'price'),
            'item_time': _get(d, 'startedAt', 'createdAt'),
            'created_at': created,
            'doc': {k: v for k, v in d.items() if k != '_id'},
        }]
        extras = d.get('extras') or []
        if isinstance(extras, list):
            for i, e in enumerate(extras):
                if not isinstance(e, dict):
                    continue
                price = _get(e, 'price')
                qty = _get(e, 'qty') or 1
                items.append({
                    '_id': '%s#e%s' % (oid, i),
                    'order_id': oid,
                    'user_id': uid,
                    'service_id': _get(e, 'serviceId', 'id'),
                    'service_name': _get(e, 'serviceName'),
                    'kind': 'extra',
                    'unit_price': price,
                    'qty': qty,
                    'amount': _get(e, 'amount', price),
                    'item_time': _get(e, 'time'),
                    'created_at': created,
                    'doc': e,
                })
        by_order[oid] = items

    sql = (
        'INSERT INTO `order_items` ('
        '`_id`, `order_id`, `user_id`, `service_id`, `service_name`, `kind`,'
        '`unit_price`, `qty`, `amount`, `item_time`, `created_at`, `doc`, `synced_at`'
        ') VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) '
        'ON DUPLICATE KEY UPDATE '
        '`order_id`=VALUES(`order_id`), `user_id`=VALUES(`user_id`),'
        '`service_id`=VALUES(`service_id`), `service_name`=VALUES(`service_name`),'
        '`kind`=VALUES(`kind`), `unit_price`=VALUES(`unit_price`), `qty`=VALUES(`qty`),'
        '`amount`=VALUES(`amount`), `item_time`=VALUES(`item_time`),'
        '`created_at`=VALUES(`created_at`), `doc`=VALUES(`doc`), `synced_at`=VALUES(`synced_at`)'
    )
    oids = list(by_order.keys())
    # 先删掉本轮涉及订单的旧明细，再按最新订单文档重建（避免附加服务改动后残留旧行）
    for i in range(0, len(oids), 200):
        chunk = oids[i:i + 200]
        ph = ', '.join(['%s'] * len(chunk))
        cur.execute('DELETE FROM `order_items` WHERE `order_id` IN (' + ph + ')', chunk)

    n = 0
    for items in by_order.values():
        for it in items:
            cur.execute(sql, (
                it['_id'], it['order_id'], it['user_id'], it['service_id'], it['service_name'],
                it['kind'], it['unit_price'], it['qty'], it['amount'], it['item_time'],
                it['created_at'], json.dumps(it['doc'], ensure_ascii=False, default=str), now_ms,
            ))
            n += 1
    conn.commit()
    return n


def latest_ok_time(conn):
    cur = conn.cursor()
    cur.execute("SELECT finished_at FROM backup_runs WHERE ok=1 AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1")
    row = cur.fetchone()
    return int(row[0]) if row and row[0] else 0


def last_run(conn):
    cur = conn.cursor()
    cur.execute("SELECT started_at, finished_at, mode, ok FROM backup_runs ORDER BY id DESC LIMIT 1")
    row = cur.fetchone()
    return row


def run_once():
    now_ms = int(time.time() * 1000)
    conn = pymysql.connect(host=MYSQL_HOST, port=MYSQL_PORT, user=MYSQL_USER, password=MYSQL_PASSWORD,
                           database=MYSQL_DATABASE, charset='utf8mb4', autocommit=False)
    try:
        ensure_schema(conn)
        cur = conn.cursor()
        cur.execute(
            "INSERT INTO backup_runs (started_at, mode, ok, total_rows) VALUES (%s, 'full', 0, 0)",
            (now_ms,),
        )
        run_id = cur.lastrowid
        conn.commit()

        # 上一轮成功时间：距现在超过 BACKUP_FULL_EVERY_HOURS 就全量，否则增量
        since = latest_ok_time(conn)
        full = (not since) or (now_ms - since > BACKUP_FULL_EVERY_HOURS * 3600 * 1000)
        cur.execute("UPDATE backup_runs SET mode=%s WHERE id=%s", ('full' if full else 'inc', run_id))
        conn.commit()

        log('开始备份 mode=%s since=%s' % ('full' if full else 'inc', since or '-'))
        detail = {}
        total = 0
        orders_rows = []
        for (name, tfield, cols) in COLLECTIONS:
            try:
                rows = fetch_collection(name, full=full, since_ms=since)
                n = upsert_rows(conn, name, rows, now_ms)
                detail[name] = n
                total += n
                if name == 'orders':
                    orders_rows = rows
                log('  %-14s 拉取 %d 条' % (name, len(rows)))
            except Exception as e:
                # 单个集合失败记下来，其它集合继续；最后把该轮标失败
                detail[name] = 'ERR: %s' % str(e)[:200]
                log('  %-14s 失败: %s' % (name, str(e)[:200]))

        # 订单服务明细表：按本轮拉取到的订单重建（全量轮覆盖全部历史订单）
        try:
            n = sync_order_items(conn, orders_rows, now_ms)
            detail['order_items'] = n
            total += n
            log('  %-14s 展开 %d 行' % ('order_items', n))
        except Exception as e:
            detail['order_items'] = 'ERR: %s' % str(e)[:200]
            log('  %-14s 失败: %s' % ('order_items', str(e)[:200]))

        has_err = any(isinstance(v, str) for v in detail.values())
        cur.execute(
            "UPDATE backup_runs SET finished_at=%s, ok=%s, total_rows=%s, detail=%s, error=%s WHERE id=%s",
            (int(time.time() * 1000), 0 if has_err else 1, total,
             json.dumps(detail, ensure_ascii=False)[:2000], None if not has_err else '部分集合失败', run_id),
        )
        conn.commit()
        log('完成：%s，共 %d 条，明细=%s' % ('成功' if not has_err else '部分失败', total, json.dumps(detail, ensure_ascii=False)))
        return not has_err
    finally:
        conn.close()


def main():
    if not BACKUP_TOKEN:
        log('未配置 BACKUP_TOKEN，退出（备份脚本需要与云函数 api 环境变量 BACKUP_TOKEN 一致）')
        sys.exit(1)
    interval = max(60, int(BACKUP_INTERVAL_HOURS * 3600))  # 至少 1 分钟，避免配错把接口打爆
    log('备份服务启动 interval=%ss fullEvery=%sh' % (interval, BACKUP_FULL_EVERY_HOURS))
    while True:
        try:
            run_once()
        except Exception as e:
            log('本轮异常：%s' % e)
        time.sleep(interval)


if __name__ == '__main__':
    main()
