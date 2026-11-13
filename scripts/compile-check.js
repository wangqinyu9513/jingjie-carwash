/**
 * 真实编译校验：调用微信官方 miniprogram-ci 编译器处理整个项目
 *
 * 与 scripts/verify.js 的分工：
 *   verify.js   —— 结构与配置校验（文件完整性、JSON 合法性、包体积、云函数结构）
 *   本脚本      —— 编译层校验（WXML 编译、WXSS 编译、JS 转换、配置合并）
 *
 * 编译通过基本等价于「用开发者工具打开项目不报编译错误」。
 * 注意：完整的上传/预览还需要 AppID + 上传私钥；本脚本用游客 AppID + 本地生成的
 * 临时密钥占位做纯本地编译，不访问任何远程服务、不上传任何代码。
 *
 * 用法：node scripts/compile-check.js
 */

const path = require('path')
const fs = require('fs')

const ROOT = path.resolve(__dirname, '..')

async function main() {
  let ci
  try {
    ci = require('miniprogram-ci')
  } catch (e) {
    console.error('未安装 miniprogram-ci，请先执行 npm i')
    process.exit(2)
  }

  const outputDir = path.join(ROOT, '.compile-out')
  fs.rmSync(outputDir, { recursive: true, force: true })
  fs.mkdirSync(outputDir, { recursive: true })

  let project
  try {
    project = new ci.Project({
      type: 'miniProgram',
      appid: 'touristappid',
      projectPath: ROOT,
      // 本地编译不需要真实私钥，用 .local/test_private.key 占位
      privateKeyPath: path.join(ROOT, '.local', 'test_private.key'),
      ignores: ['node_modules/**/*', 'scripts/**/*', 'docs/**/*', '.compile-out/**/*'],
    })
  } catch (e) {
    console.error('✕ 创建项目对象失败：', e.message)
    process.exit(1)
  }

  console.log('开始编译项目...')
  const startTime = Date.now()

  let result
  try {
    result = await ci.getCompiledResult({
      project,
      desc: 'verify',
      setting: {
        es6: true,
        es7: true,
        minify: false,
        enhance: true,
        autoPrefixWXSS: true,
        compileHotReLoad: false,
        ignoreUploadUnusedFiles: true,
      },
      onProgressUpdate: () => {},
    })
  } catch (e) {
    console.error('\n✕ 编译失败：')
    console.error(e && e.message ? e.message : e)
    if (e && e.errCode) console.error('errCode:', e.errCode)
    if (e && e.stack) console.error(e.stack.split('\n').slice(0, 10).join('\n'))
    process.exit(1)
  }

  const cost = ((Date.now() - startTime) / 1000).toFixed(1)

  // getCompiledResult 返回 Buffer 或对象，统一处理
  let bytes = 0
  let fileCount = 0
  if (Buffer.isBuffer(result)) {
    bytes = result.length
    fs.writeFileSync(path.join(outputDir, 'compiled.zip'), result)
    fileCount = -1
  } else if (result && typeof result === 'object') {
    const keys = Object.keys(result)
    fileCount = keys.length
    for (const k of keys) {
      const v = result[k]
      bytes += Buffer.isBuffer(v) ? v.length : Buffer.byteLength(String(v || ''))
    }
  }

  console.log('\n' + '='.repeat(52))
  console.log(`✓ 编译通过  耗时 ${cost}s`)
  if (fileCount >= 0) console.log(`  编译产物 ${fileCount} 个文件，${(bytes / 1024).toFixed(1)} KB`)
  else console.log(`  编译产物 ${(bytes / 1024).toFixed(1)} KB（zip 包）`)
  console.log('='.repeat(52) + '\n')
}

main()
