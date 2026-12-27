/**
 * WXML 模板绑定校验
 *
 * 检查项：
 *   1. WXML 中出现的 {{ }} 绑定变量，是否在页面 data 中有定义（或为 wx:for 产生的局部变量）
 *   2. wx:for 的 item/index 别名是否被正确使用
 *   3. 事件绑定 bindtap/catchtap 指向的方法是否在 Page 中定义
 *
 * 这三类问题是小程序「看起来正常但点了没反应 / 渲染空白」最常见的原因。
 *
 * 用法：node scripts/template-check.js
 */

const fs = require('fs')
const path = require('path')

const MP = path.resolve(__dirname, '../miniprogram')

let errors = []
let warnings = []
let checked = 0

function walk(dir, out = []) {
  for (const n of fs.readdirSync(dir)) {
    const f = path.join(dir, n)
    if (fs.statSync(f).isDirectory()) walk(f, out)
    else out.push(f)
  }
  return out
}

/** 提取 Page 的 data 顶层字段 */
function extractDataKeys(jsSrc) {
  const keys = new Set()
  const m = jsSrc.match(/data:\s*\{/)
  if (!m) return keys
  // 从 data: 起始位置做括号配对
  let start = m.index + m[0].length - 1
  let depth = 0
  let end = -1
  for (let i = start; i < jsSrc.length; i++) {
    const ch = jsSrc[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  if (end < 0) return keys
  const body = jsSrc.slice(start + 1, end)
  // 只取第一层字段：行首缩进 4 空格的 key
  for (const line of body.split('\n')) {
    const km = line.match(/^\s{2,6}([a-zA-Z_$][\w$]*)\s*:/)
    if (km) keys.add(km[1])
  }
  return keys
}

/** 提取 Page / Component 对象上的方法名（Component 的方法在 methods: {} 里，多缩进一级） */
function extractMethods(jsSrc) {
  const names = new Set()
  const re = /^\s{2,4}(?:async\s+)?([a-zA-Z_$][\w$]*)\s*\([^)]*\)\s*\{/gm
  let m
  while ((m = re.exec(jsSrc))) {
    names.add(m[1])
  }
  return names
}

/** 提取 WXML 中的绑定表达式 */
function extractBindings(wxml) {
  const out = []
  const clean = wxml.replace(/<!--[\s\S]*?-->/g, '')
  const re = /\{\{([\s\S]*?)\}\}/g
  let m
  while ((m = re.exec(clean))) {
    out.push(m[1])
  }
  return out
}

/** 提取 wx:for / wx:for-item / wx:for-index / wx:if 里的局部变量名 */
function extractLocalVars(wxml) {
  const locals = new Set(['item', 'index'])
  const re = /wx:for-item\s*=\s*["']([\w$]+)["']/g
  let m
  while ((m = re.exec(wxml))) locals.add(m[1])
  const re2 = /wx:for-index\s*=\s*["']([\w$]+)["']/g
  while ((m = re2.exec(wxml))) locals.add(m[1])
  return locals
}

/** 提取事件绑定 */
function extractHandlers(wxml) {
  const out = new Set()
  const re = /\b(?:bind|catch|capture-bind|capture-catch):?([a-zA-Z]+)\s*=\s*["']([\w$]+)["']/g
  let m
  while ((m = re.exec(wxml))) out.add(m[2])
  return out
}

const JS_KEYWORDS = new Set([
  'true', 'false', 'null', 'undefined', 'typeof', 'in', 'of', 'new',
  'Math', 'JSON', 'String', 'Number', 'Boolean', 'Array', 'Object',
])

const wxmlFiles = walk(MP).filter((f) => f.endsWith('.wxml'))

console.log(`\n检查 ${wxmlFiles.length} 个 WXML 模板\n`)

for (const wxmlPath of wxmlFiles) {
  const rel = path.relative(MP, wxmlPath)
  const jsPath = wxmlPath.replace(/\.wxml$/, '.js')
  if (!fs.existsSync(jsPath)) {
    errors.push(`${rel}: 缺少同名 js 文件`)
    continue
  }
  checked++

  const wxml = fs.readFileSync(wxmlPath, 'utf8')
  const js = fs.readFileSync(jsPath, 'utf8')

  const dataKeys = extractDataKeys(js)
  const methods = extractMethods(js)
  const locals = extractLocalVars(wxml)
  const handlers = extractHandlers(wxml)

  // 1. 事件处理函数是否存在
  for (const h of handlers) {
    if (!methods.has(h)) {
      errors.push(`${rel}: 事件绑定 ${h} 在 js 中不存在（点了会没反应）`)
    }
  }

  // 2. 绑定变量是否在 data 中（只检查顶层标识符，属性访问不深入）
  const missing = new Set()
  for (const expr of extractBindings(wxml)) {
    // 去掉字符串字面量，避免把 "is-active" 里的词当变量
    const noStr = expr.replace(/'[^']*'|"[^"]*"/g, ' ')
    // 只取属性访问链的根标识符
    const ids = noStr.match(/(?:^|[^.\w$])[a-zA-Z_$][\w$]*/g) || []
    for (let raw of ids) {
      const id = raw.replace(/^[^a-zA-Z_$]/, '')
      if (!id) continue
      if (JS_KEYWORDS.has(id)) continue
      if (locals.has(id)) continue
      if (dataKeys.has(id) || methods.has(id)) continue
      missing.add(id)
    }
  }
  if (missing.size) {
    warnings.push(`${rel}: 模板引用但 data 中未见定义 → ${[...missing].join(', ')}`)
  }
}

console.log(`检查完成：${checked} 个模板文件`)

if (warnings.length) {
  console.log(`\n⚠ 提示 ${warnings.length} 条（可能是 item.xxx / order.xxx 这类子字段，需人工确认）：`)
  warnings.forEach((w, i) => console.log(`  ${i + 1}. ${w}`))
}

if (errors.length) {
  console.log(`\n✕ 错误 ${errors.length} 条：`)
  errors.forEach((e, i) => console.log(`  ${i + 1}. ${e}`))
  console.log('\n模板校验未通过\n')
  process.exit(1)
}

console.log('\n✓ 事件绑定全部有对应方法定义，模板校验通过\n')
