/**
 * 登录态管理
 *
 * 设计原则（对应错误对照 E-03）：
 *   - 前端永远不接触 session_key，只持有自己签发的登录态
 *   - 静默登录：wx.login 拿 code → 云函数换取 openid → 返回自定义 token
 *   - 手机号登录：getPhoneNumber 拿 code → 云函数解密 → 绑定手机号（需用户主动点击）
 *
 * 本地模式（demoMode）下用固定演示用户 u_demo_001，方便零配置跑通流程。
 * 正式上线前把 isDemoMode 改为读取 app.globalData.dataSource。
 */

const KEY_SESSION = 'jingjie_session'

function app() {
  return getApp()
}

function isDemoMode() {
  const g = app()
  return !g || !g.globalData || g.globalData.dataSource !== 'cloud'
}

function current() {
  try {
    return wx.getStorageSync(KEY_SESSION) || null
  } catch (e) {
    return null
  }
}

function save(session) {
  wx.setStorageSync(KEY_SESSION, session)
  const g = app()
  if (g && g.globalData) {
    g.globalData.userId = session.userId
    g.globalData.isLoggedIn = true
  }
  return session
}

function clear() {
  wx.removeStorageSync(KEY_SESSION)
  const g = app()
  if (g && g.globalData) {
    g.globalData.isLoggedIn = false
    g.globalData.userId = ''
  }
}

/**
 * 静默登录：只拿登录态，不索取任何个人信息，不会弹窗。
 * 用于「浏览即可用、下单前才要求登录」的体验。
 */
function silentLogin() {
  if (isDemoMode()) {
    return Promise.resolve(
      save({
        userId: 'u_demo_001',
        token: 'demo_token',
        loginAt: Date.now(),
        mode: 'demo',
      })
    )
  }

  return new Promise((resolve, reject) => {
    wx.login({
      success: (res) => {
        if (!res.code) {
          reject(new Error('未获取到登录凭证'))
          return
        }
        wx.cloud
          .callFunction({ name: 'api', data: { action: 'auth.login', payload: { code: res.code } } })
          .then((r) => {
            const result = (r && r.result) || {}
            if (result.code !== 0) {
              reject(new Error(result.message || '登录失败'))
              return
            }
            resolve(
              save({
                userId: result.data.userId,
                token: result.data.token,
                loginAt: Date.now(),
                mode: 'cloud',
              })
            )
          })
          .catch(reject)
      },
      fail: reject,
    })
  })
}

/**
 * 手机号快捷登录。
 * ⚠️ 必须在用户点击 <button open-type="getPhoneNumber"> 的回调里调用，不能自动触发。
 * ⚠️ 需先在小程序后台「用户隐私保护指引」中声明手机号用途，否则接口会失败。
 */
function phoneLogin(e) {
  if (!e || !e.detail || !e.detail.code) {
    return Promise.reject(new Error('未授权手机号'))
  }
  if (isDemoMode()) {
    return Promise.resolve(
      save({
        userId: 'u_demo_001',
        token: 'demo_token',
        loginAt: Date.now(),
        mode: 'demo',
        phone: '138****0000',
      })
    )
  }
  return wx.cloud
    .callFunction({ name: 'api', data: { action: 'auth.phone', payload: { code: e.detail.code } } })
    .then((r) => {
      const result = (r && r.result) || {}
      if (result.code !== 0) throw new Error(result.message || '手机号登录失败')
      return save({
        userId: result.data.userId,
        token: result.data.token,
        phone: result.data.phone,
        loginAt: Date.now(),
        mode: 'cloud',
      })
    })
}

/**
 * 手动输入手机号登录/绑定（不依赖 getPhoneNumber 授权弹窗）。
 * 校验 11 位格式后提交云函数写入 users.phone；local 模式直接本地保存。
 */
function manualPhoneLogin(phone) {
  const p = String(phone || '').replace(/\s|-/g, '')
  if (!/^1[3-9]\d{9}$/.test(p)) return Promise.reject(new Error('请输入正确的 11 位手机号'))
  const masked = p.slice(0, 3) + '****' + p.slice(-4)
  if (isDemoMode()) {
    return Promise.resolve(
      save({ userId: 'u_demo_001', token: 'demo_token', loginAt: Date.now(), mode: 'demo', phone: masked })
    )
  }
  return wx.cloud
    .callFunction({ name: 'api', data: { action: 'auth.bindPhone', payload: { phone: p } } })
    .then((r) => {
      const result = (r && r.result) || {}
      if (result.code !== 0) throw new Error(result.message || '手机号登录失败')
      return save({
        userId: result.data.userId,
        token: result.data.token,
        phone: result.data.phone || masked,
        loginAt: Date.now(),
        mode: 'cloud',
      })
    })
}

/**
 * 拦截式登录：调用方在敏感操作前调用。
 * @returns {Promise<boolean>} 已登录返回 true；未登录时引导跳转登录页并返回 false
 */
function requireLogin(tip) {
  if (current() && current().userId) return Promise.resolve(true)
  wx.showModal({
    title: '需要登录',
    content: tip || '登录后才能继续操作',
    confirmText: '去登录',
    cancelText: '再看看',
    success: (res) => {
      if (res.confirm) {
        wx.navigateTo({ url: '/pages/login/login' })
      }
    },
  })
  return Promise.resolve(false)
}

function isLoggedIn() {
  const s = current()
  return !!(s && s.userId)
}

function userId() {
  const s = current()
  return (s && s.userId) || ''
}

module.exports = {
  current,
  save,
  clear,
  silentLogin,
  phoneLogin,
  manualPhoneLogin,
  requireLogin,
  isLoggedIn,
  userId,
  isDemoMode,
}
