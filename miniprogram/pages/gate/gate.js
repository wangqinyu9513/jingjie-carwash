/**
 * 扫码开门 / 点击工位开门
 *
 * 入口（扫码进入后落到本页）：
 *   小程序码：onLoad(options.scene)  → scene=rules: bay_1 / bay=bay_1 / bayId=bay_1
 *   普通链接二维码：onLoad(options.q) → q=encodeURIComponent('https://.../gate?bay=bay_1')
 *   小程序内跳转：/pages/gate/gate?bay=bay_1
 *
 * 流程：登录 → 判定工位状态 → 确认「请将车位摆正，门开后 30 秒自动下落」→ gate.open → MQTT 开门
 *   - 工位空闲：余额 ≥ 起步价 ¥5 → 扣起步价（含 5 分钟）→ 开始计时 → 跳「洗车中」页
 *   - 工位本人使用中：再次开门（只开门，计费不停止、不重新计时）
 *   - 他人使用中 / 已在别的工位洗车 / 余额不足 / 停用：拦截
 * 注：开门不需要绑定车牌。
 */
const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

const HERO = {
  loading: '正在检查工位状态…',
  needLogin: '请先登录',
  blocked: '暂不能开门',
  opened: '开门指令已下发',
  cancelled: '已取消',
  error: '操作失败',
  unpaid: '有未完成订单待支付',
}

Page({
  data: {
    bayId: '',
    bayName: '',
    gateId: '',
    state: 'loading',
    heroText: HERO.loading,
    message: '',
    mode: '',
    resultText: '',
    resultSub: '',
    busy: false,
    unpaidOrderId: '',
    unpaidText: '',
  },

  onLoad(options) {
    const bayId = this.parseBay(options)
    if (!bayId) {
      this.setState('error', { message: '未识别到门二维码，请扫描工位门上的二维码' })
      return
    }
    this.setData({ bayId })
    this.run()
  },

  onShow() {
    // 从登录页返回后自动继续
    if (this.data.state === 'needLogin' && auth.isLoggedIn()) this.run()
  },

  /** 解析扫码参数，返回 bayId（如 bay_1） */
  parseBay(options) {
    const o = options || {}
    const pick = (v) => {
      const s = String(v || '').trim()
      if (/^bay_\w+$/.test(s)) return s
      const m = s.match(/bay(?:Id)?[=:](bay_\w+)/)
      return m ? m[1] : ''
    }
    let q = ''
    let scene = ''
    try {
      q = o.q ? decodeURIComponent(o.q) : ''
      scene = o.scene ? decodeURIComponent(o.scene) : ''
    } catch (e) {
      // 参数编码异常按原始串继续尝试
      q = o.q || ''
      scene = o.scene || ''
    }
    return o.bay || o.bayId || pick(q) || pick(scene) || ''
  },

  setState(state, extra) {
    this.setData(Object.assign({ state, heroText: HERO[state] || '' }, extra || {}))
  },

  /** 主流程：登录 → 判定 → 确认 → 开门 */
  async run() {
    this.setState('loading', { message: '' })

    if (!auth.isLoggedIn()) {
      try {
        await auth.silentLogin()
      } catch (e) {
        // 静默登录失败交给 requireLogin 引导
      }
    }
    const logged = await auth.requireLogin('扫码开门需要先登录')
    if (!logged) {
      this.setState('needLogin')
      return
    }

    const userId = auth.userId() || 'u_demo_001'
    try {
      const s = await db.gateScan(userId, this.data.bayId)
      this.setData({
        bayName: s.bayName || '',
        gateId: s.gateId || '',
        mode: s.mode || '',
      })

      if (!s.canOpen) {
        // 待支付订单（欠费未补缴）：提示并给出跳转按钮，未完成订单不可扫码开门（2026-12-30）
        if (s.reason === 'unpaid_order') {
          const u = s.unpaid || {}
          this.setData({
            unpaidOrderId: u.orderId || '',
            unpaidText: `你有一笔未完成订单待支付 ¥${Number(u.debt || 0).toFixed(2)}（已扣除 ¥${Number(u.balancePaid || 0).toFixed(2)}），补缴后才能扫码开门`,
          })
          this.setState('unpaid', { message: this.data.unpaidText })
          return
        }
        const why =
          s.reason === 'busy'
            ? '该工位正在使用中，仅当前使用人可再次开门'
            : s.reason === 'disabled'
            ? '该工位已停用，请换一个工位或联系门店'
            : s.reason === 'other_bay'
            ? `你有一笔订单正在「${s.otherBayName || '其它工位'}」占用中（或使用中），一个账号同一时间只能开一个门，请先处理该订单后再开这个工位`
            : s.reason === 'not_gate'
            ? '该工位是预约/人工服务订单，不能自己开门，请到店后联系门店安排。'
            : s.reason === 'balance'
            ? `储值余额不足，还需充值 ¥${Number(s.needRecharge || 0).toFixed(2)}。开门起步价 ¥${Number(s.startFee || 5).toFixed(2)}（含 ${Math.round((s.freeSeconds || 300) / 60)} 分钟）。`
            : s.reason === 'reopen_expired'
            ? '已超过再次开门时间（距上次开门超过 40 秒），请重新扫码开门'
            : '当前暂不能开门'
        this.setState('blocked', { message: why })
        return
      }

      const isStart = s.mode === 'start'
      const content = isStart
        ? '请将车位摆正，门开后 30 秒自动下落。确认开门并开始计费？'
        : `确定开门？门开后 30 秒自动下落。当前已用 ${s.usedSeconds || 0} 秒，费用约 ¥${Number(s.totalPrice || s.currentFee || s.startFee || 5).toFixed(2)}（计费继续）。`
      const title = isStart ? '是否开门？' : '再次开门'
      const yes = await util.confirm(content, title)
      if (!yes) {
        this.setState('cancelled', { message: '已取消，未开门' })
        return
      }
      this.doOpen(s)
    } catch (e) {
      this.setState('error', { message: (e && e.message) || '状态获取失败，请重试' })
    }
  },

  /** 真正开门：调 gate.open（云端校验 + 扣起步价 + MQTT 下发 + 记录） */
  async doOpen(scan) {
    if (this.data.busy) return
    this.setData({ busy: true })
    wx.showLoading({ title: '正在开门', mask: true })
    let r = null
    try {
      r = await db.gateOpen(auth.userId() || 'u_demo_001', { bayId: this.data.bayId, source: 'scan' })
      wx.hideLoading()
      this.setData({ busy: false })
    } catch (e) {
      wx.hideLoading()
      this.setData({ busy: false })
      // 待支付订单（云端 gate.open 409 带 data.orderId）：引导去补缴
      if (e && e.code === 'UNPAID_ORDER' && e.unpaid && e.unpaid.orderId) {
        this.setData({ unpaidOrderId: e.unpaid.orderId, unpaidText: e.message || '有未完成订单待支付' })
        this.setState('unpaid', { message: e.message || '有未完成订单待支付' })
        return
      }
      this.setState('error', { message: (e && e.message) || '开门失败，请稍后重试' })
      return
    }
    wx.vibrateShort && wx.vibrateShort({ type: 'medium' })

    if (r.mode === 'start') {
      util.toast(`已开门，开始计费 ¥${Number(r.startFee || 5).toFixed(2)}`)
      if (r.orderId) {
        setTimeout(() => {
          wx.redirectTo({ url: `/pages/wash/wash?orderId=${r.orderId}` })
        }, 400)
        return
      }
    }

    // 再次开门（或 start 但没拿到订单号）：停留在结果页
    this.setData({
      mode: r.mode,
      resultText: r.mode === 'start' ? '已开门，开始计费' : '已开门',
      resultSub:
        r.mode === 'start'
          ? `门 ${this.data.gateId} 号已收到开门指令；起步价 ¥${Number(r.startFee || 5).toFixed(2)}（含 5 分钟），超出后 ¥${Number(r.ratePerMin || 0.5)}/分钟。`
          : `门 ${this.data.gateId} 号已收到开门指令；门开后 30 秒自动下落。计费不变（当前约 ¥${Number(r.currentFee || 0).toFixed(2)}）。`,
    })
    this.setState('opened')
  },

  retry() {
    this.run()
  },

  /** 去补缴待支付订单（欠费单详情页提供补缴入口） */
  goUnpaid() {
    const id = this.data.unpaidOrderId
    if (!id) return
    wx.navigateTo({ url: `/pages/detail/detail?id=${id}` })
  },

  goLogin() {
    wx.navigateTo({ url: '/pages/login/login' })
  },

  goHome() {
    wx.switchTab({ url: '/pages/home/home' })
  },
})
