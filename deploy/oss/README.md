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

## 六、与小程序对接的注意点（待接）

目前小程序头像/服务图片/洗车照片仍走微信云开发的 `wx.cloud.uploadFile`（云存储），它自带免域名、免鉴权、免费额度，直接可用。
若要改存这台自建 MinIO，需注意：

1. **小程序不能直传 `http://IP:9000`**：正式版要求 `wx.request/uploadFile/downloadFile` 的域名在后台白名单、HTTPS + 已备案域名。可选方案：
   - **方案 A（推荐，改动小）**：云函数中转。小程序把图片以 base64 传给云函数（头像压缩后约 50–150KB），云函数用 `OSS_APP_ACCESS_KEY` 签名 PUT 到 MinIO（服务端之间 HTTP 即可，不受小程序域名限制），返回 `http://43.142.248.231:9000/tatache/avatars/xxx.jpg`。
   - **方案 B**：给服务器绑已备案域名 + HTTPS 证书 + 反向代理，然后在小程序后台配 `uploadFile`/`downloadFile` 合法域名，小程序直传（MinIO 支持预签名 PUT）。
2. **图片展示**：`<image src="http://43.142.248.231:9000/...">` 在正式版里是否被拦（要求 HTTPS）需要在真机确认；稳妥做法仍是上 HTTPS 域名，或继续用云存储 fileID（`cloud://` 自动换临时链接）。
3. 目前**只是把服务装好了**，小程序代码未改，线上功能不受影响。要接入的话告诉我选方案 A 还是 B。
