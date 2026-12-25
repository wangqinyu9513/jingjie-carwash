# 云服务器 MySQL 数据备份（定时 12 小时）

> 云开发数据库（pgdoc）→ 云函数 `api` 的 `backup.export` → 服务器上的备份容器 → MySQL（`jingjie_backup` 库）。
> 主要备份：**订单 `orders`、用户 `users`、资金流水 `balance_logs`、审计 `audit_logs`**，另有 `admin_logs`、`bookings`、`door_logs`。

```
云开发数据库
  │ backup.export（分页拉取，BACKUP_TOKEN 鉴权）
  ▼
云开发 HTTP 访问服务默认域名 /jitubackup → 云函数 api
  │
  ▼
服务器 43.142.248.231 · /opt/jingjie-backup · 容器 jj-backup（每 12 小时一轮）
  │ PyMySQL INSERT ... ON DUPLICATE KEY UPDATE
  ▼
容器 jj-mysql（MySQL 8.0，127.0.0.1:3306，不对外网开放）
  └─ 库 jingjie_backup：orders / users / balance_logs / audit_logs / admin_logs / bookings / door_logs / backup_runs
```

## 一、部署（服务器 `/opt/jingjie-backup`）

```bash
cd /opt/jingjie-backup
cp .env.example .env && vi .env    # 填 MYSQL_ROOT_PASSWORD / MYSQL_PASSWORD / BACKUP_TOKEN
docker compose up -d --build       # 起 jj-mysql + jj-backup
docker logs -f jj-backup           # 看首轮日志
```

`.env` 关键项：

| 变量 | 说明 |
|---|---|
| `MYSQL_ROOT_PASSWORD` / `MYSQL_PASSWORD` | 随机密码，只存在服务器 `.env`（不进仓库） |
| `MYSQL_DATABASE` | 默认 `jingjie_backup` |
| `CLOUD_ENV_ID` / `CLOUD_GATEWAY_HOST` | 云环境 ID + HTTP 访问服务默认域名（`tcb gateway domain list` 查） |
| `BACKUP_TOKEN` | **必须与云函数 `api` 环境变量 `BACKUP_TOKEN` 一致** |
| `BACKUP_INTERVAL_HOURS` | 备份间隔小时，默认 `12`（每天 0 点/12 点前后各跑一轮，服务启动时先跑一轮） |
| `BACKUP_FULL_EVERY_HOURS` | 每隔多少小时做一次全量，默认 `168`（7 天）；其余轮次按 `since=上次成功时间` 增量 |
| `BACKUP_PAGE_SIZE` | 每页拉取条数，默认 `500`（云函数单次最多 1000） |

## 二、云函数侧（`cloudfunctions/api/index.js`）

- 新增 `backup.export`：`{ collection, token, skip, limit, since, ping }`
  - 集合白名单：`orders / users / balance_logs / audit_logs / admin_logs / bookings / door_logs`
  - `token` 必须等于环境变量 `BACKUP_TOKEN`，否则 401；未配置返回 503
  - 返回 `{ collection, rows, nextSkip, done, count }`，按时间字段升序分页
  - 不在 `READ_ONLY_ACTIONS` 之外的审计范围（已列入只读，不产生业务审计/访问统计）
- `exports.main` 兼容 HTTP 网关事件体（`event.body` 字符串、base64），方便服务器用普通 HTTP POST 调用
- 云开发网关路由：`tcb gateway route add -e <envId> --path /jitubackup --target function:api`
  - 默认域名：`https://<envId>-<数字>.ap-shanghai.app.tcloudbase.com/jitubackup`
  - 该路径只对持有 `BACKUP_TOKEN` 的调用返回数据，其它 action 仍需登录态（401）
  - 如需撤销：`tcb gateway route delete -e <envId> --path /jitubackup`

## 三、MySQL 表结构

每集合一张表，表名同集合名：

| 列 | 说明 |
|---|---|
| `_id` VARCHAR(80) PK | 云数据库文档 `_id`，upsert 幂等 |
| 常用抽取列 | 如 `orders.price / total_price / time_fee / status / user_id`，`users.phone / balance / gift_balance`，`balance_logs.amount / type`，`audit_logs.action / actor_role / ok`，方便 SQL 对账 |
| `doc` JSON | 原始文档完整内容（所有字段原样保留） |
| `synced_at` BIGINT | 本次写入时间（毫秒） |

另有 `backup_runs` 表记录每轮：`started_at / finished_at / mode(full|inc) / ok / total_rows / detail(JSON 各集合条数) / error`。

常用对账 SQL：

```sql
USE jingjie_backup;
-- 最近 10 轮备份
SELECT id, mode, ok, total_rows, FROM_UNIXTIME(started_at/1000) t, detail FROM backup_runs ORDER BY id DESC LIMIT 10;
-- 今日订单金额
SELECT COUNT(*), SUM(price) FROM orders WHERE created_at >= UNIX_TIMESTAMP(CURDATE())*1000 AND status <> 'cancelled';
-- 用户余额合计
SELECT SUM(balance) 本金, SUM(gift_balance) 赠金 FROM users;
-- 资金流水（近 20 条）
SELECT time, user_id, type, amount, title FROM balance_logs ORDER BY time DESC LIMIT 20;
-- 审计失败记录
SELECT time, action, actor_role, error_msg FROM audit_logs WHERE ok=0 ORDER BY time DESC LIMIT 20;
```

## 四、运维排查

| 现象 | 处理 |
|---|---|
| `jj-backup` 日志 `云函数 HTTP 401 MISSING_CREDENTIALS` | 网关域名不对：确认 `.env` 的 `CLOUD_GATEWAY_HOST` 是 HTTP 访问服务默认域名（`tcb gateway domain list`），不是 `api.tcloudbasegateway.com` |
| 日志 `401 备份令牌不正确` | `.env` 的 `BACKUP_TOKEN` 与云函数环境变量不一致，改完 `docker compose up -d --force-recreate backup` |
| 日志 `503` | 云函数没配 `BACKUP_TOKEN`：`tcb fn detail api` 确认 |
| 某个集合 `ERR:` | 看 `backup_runs.detail`；单个集合失败不影响其它集合，下一轮会重试 |
| 想立即跑一轮 | `docker exec jj-backup python3 -c "import backup; print(backup.run_once())"` |
| 看容器日志 | `docker logs jj-backup --tail 50` |

## 五、安全

- MySQL **只绑 `127.0.0.1:3306`**，外网连不到，防火墙也不需要放行 3306；不要改成 `0.0.0.0:3306`
- 密码与 `BACKUP_TOKEN` 只在服务器 `.env` 和云函数环境变量里，不进仓库（`.gitignore` 已忽略 `deploy/backup/.env`、`mysql-data/`、`logs/`）
- 备份是**只读导出**：云函数侧只读，不写云数据库；服务器侧只写本地 MySQL
- 服务器本身建议仍按 `docs/10` 的安全建议执行（SSH 限源 IP、定期更新镜像）
