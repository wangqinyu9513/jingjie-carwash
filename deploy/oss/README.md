# 自建对象存储（MinIO，S3 兼容）

给「塔塔车」小程序自建一个轻量 OSS：头像、服务图片、洗车照片等图片文件放这里，不再依赖外部云 OSS。

```
小程序 / 云函数  ──S3 API（AK/SK 签名）──▶  43.142.248.231:9000（MinIO）
浏览器 / <image> ──公开只读 GET──────────▶  http://43.142.248.231:9000/tatache/<key>
管理后台（浏览器）──仅本机 127.0.0.1:9001（SSH 隧道）──▶ MinIO Console
```

- 服务器：腾讯云轻量应用服务器 `lhins-4f12qfhm`（43.142.248.231），CentOS 7，2C4G，磁盘 69G（已用 5.3G）
- 部署目录：`/opt/jingjie-oss`（`docker-compose.yml`、`.env`、`data/`、`bucket-policy.json`、`tatache-rw.json`）
- 容器：`jj-minio`，镜像 `minio/minio:RELEASE.2025-09-07T16-13-09Z`（`restart: unless-stopped`，`TZ=Asia/Shanghai`，健康检查 `/minio/health/live`）
- 端口：`9000` S3 API（`0.0.0.0`，防火墙已放通） / `9001` 控制台（仅 `127.0.0.1`，外网不可直连）
- 存储桶：`tatache`（单桶，前缀分类：`avatars/` 头像、`services/` 服务图、`photos/` 洗车照片……）

## 一、访问凭据（只存在服务器 `/opt/jingjie-oss/.env`，不进仓库）

```bash
ssh root@43.142.248.231 -p 15122
cat /opt/jingjie-oss/.env
```

| 变量 | 用途 |
|---|---|
| `MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD` | 管理员（root），只在服务器上做管理用，**不要写进小程序/云函数** |
| `OSS_APP_ACCESS_KEY` / `OSS_APP_SECRET_KEY` | 业务专用用户 `tatache-app`，策略 `tatache-rw`：只能读写桶 `tatache` 的对象，不能建桶/管用户 |

> 安全提示：`.env` 是唯一保存明文密码的地方，权限 600；不要把真实 AK/SK 写进仓库或聊天记录。

## 二、S3 接入参数

| 项 | 值 |
|---|---|
| Endpoint | `http://43.142.248.231:9000` |
| Region | `us-east-1`（MinIO 默认，随便填也行） |
| Bucket | `tatache` |
| Path-style | 需要（MinIO 用 `http://host:9000/tatache/key`，不要用虚拟域名 `bucket.host`） |
| 公共访问 | 匿名**只能 GET 对象**（桶策略 `s3:GetObject` on `tatache/*`）；匿名列目录（ListBucket）返回 403；写/删必须带 AK/SK 签名 |

对象公网访问地址格式：`http://43.142.248.231:9000/tatache/<key>`

示例（在服务器上用 mc，`local` 别名已配置；也可 `docker exec jj-minio mc ...`）：

```bash
# 上传
docker exec -i jj-minio mc pipe local/tatache/avatars/test.txt < test.txt
# 列表 / 删除
docker exec jj-minio mc ls local/tatache/avatars/
docker exec jj-minio mc rm local/tatache/avatars/test.txt
# 匿名访问验证
curl http://43.142.248.231:9000/tatache/avatars/test.txt
```

## 三、控制台访问（可选）

控制台只监听服务器本机 `127.0.0.1:9001`，需要 SSH 隧道：

```bash
ssh -p 15122 root@43.142.248.231 -L 9001:127.0.0.1:9001
# 然后浏览器打开 http://127.0.0.1:9001 ，用 MINIO_ROOT_USER / MINIO_ROOT_PASSWORD 登录
```

注意：SSH 22 端口在防火墙只对 `117.88.218.229` 开放，SSH 走 15122（同样限该 IP）。家里 IP 变了要先在轻量控制台改防火墙规则。
如果只是看文件，直接用上面的公网 GET 地址即可，不用开控制台。

## 四、防火墙

轻量服务器防火墙通过 API 管理（`lighthouse` 服务，**版本号是 `2020-03-24`**，不是 `2020-03-13`）：

```bash
# 查看
python .local/tc.py lighthouse 2020-03-24 DescribeFirewallRules '{"InstanceId":"lhins-4f12qfhm","Limit":100}' ap-shanghai
```

已放通（2027-01-01 由脚本通过 `CreateFirewallRules` 添加）：`TCP 9000 0.0.0.0/0 ACCEPT`（MinIO S3 API）。
`9001` 未放通，也不需要放通。

> 注意：`docs/08` 里旧脚本用 `2020-03-13` 调 lighthouse 会报 `InvalidAction`，改成 `2020-03-24` 即可。

## 五、日常运维

```bash
cd /opt/jingjie-oss
docker compose ps            # 状态 / 健康
docker compose logs --tail 50 minio
docker compose restart       # 重启
docker compose up -d         # 更新配置后重建
```

- 数据：`/opt/jingjie-oss/data` 挂载到容器 `/data`，删容器不丢数据；**备份 = 备份这个目录**（目前 `jj-backup` 只把云开发数据同步到 MySQL，尚未纳入 OSS 数据，后续可加一份定时打包）。
- 容量：磁盘 61G 可用；1000 位客人头像（每张 50–100KB）约 50–100MB，洗车照片按每单 3 张 × 200KB 估算，1000 单约 600MB，空间充裕。
- 内存：MinIO 常驻约 70MB（服务器 3.5G 内存，很宽裕）。
- 许可证：MinIO 社区版为 GNU AGPLv3，自用/内部使用无影响；如对外提供服务需注意 AGPL 义务。

## 六、小程序接入（头像已按「方案 A」接入，2027-01-01）

方案 A：**小程序 → 云函数 `api` 中转 → MinIO**（云函数服务端签名 PUT，绕开小程序正式版不能直传 `http://IP:9000` 的限制）。

| 环节 | 实现 |
|---|---|
| 小程序 `utils/db.js saveAvatar` | 压缩（宽 360、质量 75）→ 读成 base64 → 调云函数 `user.avatar.upload`；失败自动回退原微信云存储（`wx.cloud.uploadFile` + `user.avatar.set`） |
| 云函数 `user.avatar.upload` | 校验 base64 大小（≤1MB）与文件头（仅 JPG/PNG/WEBP，挡 SVG/HTML）→ `oss.js` 用 AWS SigV4 PUT 到 MinIO → 返回公网 URL 并写 `users.avatarUrl`；旧头像若在同桶 `avatars/` 下自动 DELETE |
| 对象 key | `avatars/<sha1(用户ID)前12位>_<时间36进制><随机>.<jpg|png|webp>` |
| 云函数环境变量（`api`） | `OSS_ENDPOINT=http://43.142.248.231:9000`、`OSS_BUCKET=tatache`、`OSS_ACCESS_KEY=tatache-app`、`OSS_SECRET_KEY=<见服务器 .env>`（部署时由 cloudbaserc.json 的 envVariables 写入；`tcb fn detail api` 可核对） |
| `oss.js` | `cloudfunctions/api/oss.js`，只用 Node 内置 `http/https/crypto` 实现 SigV4，无第三方依赖；**PUT 必须带 Content-Length**（MinIO 拒绝 chunked 上传，已显式加入签名头） |
| `user.avatar.set` 白名单 | `cloud://…`、`https://…`、以及本站 OSS 的 `http://43.142.248.231:9000/tatache/…` |

注意：
- 浏览器/小程序展示头像用的是 `http://43.142.248.231:9000/tatache/avatars/…`（HTTP + IP）。`<image>` 组件在真机是否放行 HTTP 需实际验证；若被拦，需给服务器绑已备案域名 + HTTPS 反向代理（方案 B）再把 `OSS_PUBLIC_BASE` 换成 https 域名即可，代码不用改。
- **服务说明图片、洗车照片仍走微信云开发云存储**（`db.uploadServiceImage` 等），未迁到 MinIO。
- 云函数访问 MinIO 走公网（服务器无内网互通），延迟约几十毫秒，可接受。
