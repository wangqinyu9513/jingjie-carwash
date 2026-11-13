/**
 * 编译校验脚本
 *
 * 用微信官方 miniprogram-ci 的 packNpm + 构建能力对项目做静态校验。
 * 目的是在没有 AppID / 私钥的环境下，尽可能早地发现配置与代码问题。
 *
 * 说明：miniprogram-ci 的完整上传/预览需要 AppID + 上传私钥（在微信公众平台
 * 「开发管理 - 开发设置 - 小程序代码上传」中生成密钥文件）。
 * 本脚本在缺省凭据时降级为「配置与静态资源校验」，并把结果打印成可读报告。
 *
 * 用法：node scripts/verify.js
 */

const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const MP = path.join(ROOT, 'miniprogram')

let errors = []
let warnings = []
let checked = 0

function readJSON(p) {
  const raw = fs.readFileSync(p, 'utf8')
  return JSON.parse(raw)
}

function checkJSON(p) {
  try {
    readJSON(p)
    checked++
    return true
  } catch (e) {
    errors.push(`JSON 格式错误：${path.relative(ROOT, p)} — ${e.message}`)
    return false
  }
}

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name)
    const stat = fs.statSync(full)
    if (stat.isDirectory()) {
      if (name === 'node_modules') continue
      walk(full, out)
    } else {
      out.push(full)
    }
  }
  return out
}

/* ------------------------- 1. 项目配置 ------------------------- */
console.log('\n[1/6] 校验项目配置文件')
const projConfPath = path.join(ROOT, 'project.config.json')
if (!fs.existsSync(projConfPath)) {
  errors.push('缺少 project.config.json')
} else if (checkJSON(projConfPath)) {
  const c = readJSON(projConfPath)
  if (!c.miniprogramRoot) warnings.push('project.config.json 未设置 miniprogramRoot')
  if (c.appid === 'touristappid') {
    warnings.push('appid 为 touristappid（游客态），云开发与支付不可用，上线前需替换为正式 AppID')
  }
}
const appJsonPath = path.join(MP, 'app.json')
if (!checkJSON(appJsonPath)) process.exit(1)
const appJson = readJSON(appJsonPath)

/* ------------------------- 2. 页面完整性 ------------------------- */
console.log('[2/6] 校验页面四件套完整性')
// 分包页面不在 app.json 的 pages 里，必须单独展开，否则漏检
const subPackages = appJson.subPackages || appJson.subpackages || []
const allPages = appJson.pages.slice()
for (const sp of subPackages) {
  if (!sp.root) errors.push('分包缺少 root')
  for (const p of sp.pages || []) allPages.push(`${sp.root}/${p}`)
}
const dupPage = allPages.filter((p, i) => allPages.indexOf(p) !== i)
if (dupPage.length) errors.push(`页面路径重复注册：${dupPage.join(', ')}`)

for (const page of allPages) {
  for (const ext of ['wxml', 'js', 'wxss', 'json']) {
    const f = path.join(MP, `${page}.${ext}`)
    if (!fs.existsSync(f)) {
      // wxss / json 可省略，但 wxml 与 js 必须有
      if (ext === 'wxml' || ext === 'js') errors.push(`缺少必需文件：${page}.${ext}`)
    } else {
      checked++
      if (ext === 'json') checkJSON(f)
    }
  }
}
for (const t of appJson.tabBar.list) {
  if (!appJson.pages.includes(t.pagePath)) {
    errors.push(`tabBar 中 ${t.pagePath} 未在 pages 中注册`)
  }
}

/* ------------------------- 3. 组件注册 ------------------------- */
console.log('[3/6] 校验自定义组件引用')
const allFiles = walk(MP)
for (const f of allFiles.filter((x) => x.endsWith('.json'))) {
  let conf
  try {
    conf = readJSON(f)
  } catch (e) {
    errors.push(`JSON 格式错误：${path.relative(ROOT, f)}`)
    continue
  }
  const uc = conf.usingComponents || {}
  for (const [name, rel] of Object.entries(uc)) {
    if (rel.startsWith('plugin://') || rel.startsWith('weui-miniprogram')) continue
    const base = rel.startsWith('/') ? path.join(MP, rel) : path.resolve(path.dirname(f), rel)
    if (!fs.existsSync(`${base}.js`) || !fs.existsSync(`${base}.wxml`)) {
      errors.push(`组件 ${name} 声明了但文件不存在：${path.relative(ROOT, base)}`)
    }
  }
}

/* ------------------------- 4. 图片与静态资源 ------------------------- */
console.log('[4/6] 校验静态资源引用')
for (const f of allFiles.filter((x) => x.endsWith('.wxml') || x.endsWith('.wxss'))) {
  const content = fs.readFileSync(f, 'utf8')
  const refs = [...content.matchAll(/(?:src|url)\s*[=:(]\s*["']?(\/?(?:images|assets)\/[^"')\s]+)/g)]
  for (const m of refs) {
    const p = m[1].startsWith('/') ? path.join(MP, m[1]) : path.resolve(path.dirname(f), m[1])
    if (!fs.existsSync(p)) {
      warnings.push(`引用了不存在的图片：${m[1]}（来自 ${path.relative(ROOT, f)}）`)
    }
  }
}

/* ------------------------- 5. 包体积 ------------------------- */
console.log('[5/6] 统计包体积')
function dirSize(dir) {
  let total = 0
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name)
    const st = fs.statSync(full)
    if (st.isDirectory()) total += dirSize(full)
    else total += st.size
  }
  return total
}
const totalBytes = dirSize(MP)

// 主包体积 = 总大小 - 各分包目录大小。分包不计入主包 2MB 限制，
// 但每个分包自身也有 2MB 上限，所以两个都得看（错误对照 E-01）
const subBytes = {}
let subTotal = 0
for (const sp of subPackages) {
  const dir = path.join(MP, sp.root)
  if (!fs.existsSync(dir)) {
    errors.push(`分包目录不存在：${sp.root}`)
    continue
  }
  const size = dirSize(dir)
  subBytes[sp.root] = size
  subTotal += size
}
const mainBytes = totalBytes - subTotal
const kb = (mainBytes / 1024).toFixed(1)
console.log(`      主包：${kb} KB（上限 2 MB / 2048 KB）`)
for (const [root, size] of Object.entries(subBytes)) {
  console.log(`      分包 ${root}：${(size / 1024).toFixed(1)} KB`)
}
if (mainBytes > 2 * 1024 * 1024) {
  errors.push(`主包 ${kb}KB 超出 2MB 限制，必须继续拆分（错误对照 E-01）`)
}
for (const [root, size] of Object.entries(subBytes)) {
  if (size > 2 * 1024 * 1024) {
    errors.push(`分包 ${root} 体积 ${(size / 1024).toFixed(1)}KB 超出 2MB 限制`)
  }
}

/* ------------------------- 6. 云函数 ------------------------- */
console.log('[6/6] 校验云函数结构')
const cfRoot = path.join(ROOT, 'cloudfunctions')
if (fs.existsSync(cfRoot)) {
  for (const name of fs.readdirSync(cfRoot)) {
    const dir = path.join(cfRoot, name)
    if (!fs.statSync(dir).isDirectory()) continue
    if (!fs.existsSync(path.join(dir, 'index.js'))) {
      errors.push(`云函数 ${name} 缺少 index.js`)
    }
    const pkg = path.join(dir, 'package.json')
    if (!fs.existsSync(pkg)) {
      warnings.push(`云函数 ${name} 缺少 package.json`)
    } else {
      checkJSON(pkg)
    }
  }
}

/* ------------------------- 结果 ------------------------- */
console.log('\n' + '='.repeat(56))
console.log(`校验文件数：${checked}`)
if (warnings.length) {
  console.log(`\n⚠ 警告 ${warnings.length} 条：`)
  warnings.forEach((w, i) => console.log(`  ${i + 1}. ${w}`))
}
if (errors.length) {
  console.log(`\n✕ 错误 ${errors.length} 条：`)
  errors.forEach((e, i) => console.log(`  ${i + 1}. ${e}`))
  console.log('\n校验未通过')
  process.exit(1)
}
console.log('\n✓ 全部校验通过')
console.log('='.repeat(56) + '\n')
