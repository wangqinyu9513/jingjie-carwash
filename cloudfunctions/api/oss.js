/**
 * 自建对象存储（MinIO，S3 兼容）最小客户端（2027-01-01）
 *
 * 只用 Node 内置 http/https + crypto 实现 AWS Signature V4，不引第三方 SDK，
 * 云函数部署无需额外安装依赖。
 *
 * 用法：
 *   const oss = require('./oss')
 *   const cfg = oss.getConfig()               // 读 process.env.OSS_*
 *   await oss.putObject(cfg, 'avatars/a.jpg', buffer, 'image/jpeg')
 *   await oss.deleteObject(cfg, 'avatars/a.jpg')
 *
 * 环境变量（云函数 api 配置）：
 *   OSS_ENDPOINT   例 http://43.142.248.231:9000（不带桶名）
 *   OSS_BUCKET     桶名，如 tatache
 *   OSS_ACCESS_KEY / OSS_SECRET_KEY  业务密钥（服务器 /opt/jingjie-oss/.env 里的 OSS_APP_*）
 *   OSS_PUBLIC_BASE 可选，公网访问前缀，默认 ${OSS_ENDPOINT}/${OSS_BUCKET}
 *   OSS_REGION     可选，默认 us-east-1（MinIO 默认区域，签名用）
 */

const crypto = require('crypto')
const http = require('http')
const https = require('https')

const TIMEOUT_MS = 15000

function getConfig(env) {
  const e = env || process.env
  const endpoint = String(e.OSS_ENDPOINT || '').trim().replace(/\/+$/, '')
  const bucket = String(e.OSS_BUCKET || '').trim()
  const accessKey = String(e.OSS_ACCESS_KEY || '').trim()
  const secretKey = String(e.OSS_SECRET_KEY || '').trim()
  if (!endpoint || !bucket || !accessKey || !secretKey) return null
  const publicBase = String(e.OSS_PUBLIC_BASE || `${endpoint}/${bucket}`).trim().replace(/\/+$/, '')
  return {
    endpoint,
    bucket,
    accessKey,
    secretKey,
    publicBase,
    region: String(e.OSS_REGION || 'us-east-1').trim(),
  }
}

function sha256hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function hmacSha256(key, msg) {
  return crypto.createHmac('sha256', key).update(msg).digest()
}

/** 对象 key 按 RFC3986 逐段编码（保留 / 分隔符） */
function encodeKey(key) {
  return String(key || '')
    .split('/')
    .map((seg) =>
      encodeURIComponent(seg).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    )
    .join('/')
}

/**
 * 发一次 S3 请求（path-style：{endpoint}/{bucket}/{key}）
 * @returns Promise<{statusCode:number, etag:string}>
 */
function s3Request(cfg, method, key, body, contentType) {
  return new Promise((resolve, reject) => {
    let url
    try {
      url = new URL(cfg.endpoint)
    } catch (e) {
      reject(new Error('OSS_ENDPOINT 不合法'))
      return
    }
    const isHttps = url.protocol === 'https:'
    if (!isHttps && url.protocol !== 'http:') {
      reject(new Error('OSS_ENDPOINT 只支持 http/https'))
      return
    }
    const basePath = url.pathname.replace(/\/+$/, '')
    const canonicalUri = `${basePath}/${cfg.bucket}/${encodeKey(key)}`
    const host = url.host
    const payload = body || Buffer.alloc(0)
    const payloadHash = sha256hex(payload)

    // 时间戳：YYYYMMDD'T'HHmmss'Z'
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
    const dateStamp = amzDate.slice(0, 8)

    const headerMap = {
      host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    }
    // MinIO 不接受 chunked 上传，PUT 必须显式带 Content-Length（并参与签名）
    if (payload.length) headerMap['content-length'] = String(payload.length)
    if (contentType) headerMap['content-type'] = contentType
    const names = Object.keys(headerMap).sort()
    const canonicalHeaders = names.map((k) => `${k}:${headerMap[k]}\n`).join('')
    const signedHeaders = names.join(';')

    const canonicalRequest = [method, canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n')
    const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(Buffer.from(canonicalRequest, 'utf8'))].join(
      '\n'
    )
    const kDate = hmacSha256('AWS4' + cfg.secretKey, dateStamp)
    const kRegion = hmacSha256(kDate, cfg.region)
    const kService = hmacSha256(kRegion, 's3')
    const kSigning = hmacSha256(kService, 'aws4_request')
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex')
    const authorization =
      `AWS4-HMAC-SHA256 Credential=${cfg.accessKey}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`

    const headers = Object.assign({ Authorization: authorization }, headerMap)
    const options = {
      method,
      hostname: url.hostname,
      port: url.port ? Number(url.port) : isHttps ? 443 : 80,
      path: canonicalUri,
      headers,
      timeout: TIMEOUT_MS,
    }
    const mod = isHttps ? https : http
    let settled = false
    const done = (fn, v) => {
      if (settled) return
      settled = true
      fn(v)
    }
    const req = mod.request(options, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        if (res.statusCode >= 200 && res.statusCode < 300) {
          done(resolve, { statusCode: res.statusCode, etag: (res.headers && res.headers.etag) || '' })
        } else {
          const err = new Error(`OSS ${method} ${res.statusCode}: ${text.slice(0, 200)}`)
          err.statusCode = res.statusCode
          done(reject, err)
        }
      })
    })
    req.on('timeout', () => {
      try {
        req.destroy(new Error('OSS 请求超时'))
      } catch (e) {
        /* ignore */
      }
      done(reject, new Error('OSS 请求超时'))
    })
    req.on('error', (e) => done(reject, e))
    if (payload.length) req.write(payload)
    req.end()
  })
}

function putObject(cfg, key, body, contentType) {
  return s3Request(cfg, 'PUT', key, body, contentType || 'application/octet-stream')
}

function deleteObject(cfg, key) {
  return s3Request(cfg, 'DELETE', key, null, '')
}

module.exports = { getConfig, putObject, deleteObject, s3Request, encodeKey }
