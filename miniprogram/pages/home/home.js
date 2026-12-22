const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

Page({
  data: {
    shop: {},
    bays: [],
    idleCount: 0,
    balanceText: '0.00',
    runningOrder: null,
    runningStatusLabel: '',
    countdownText: '00:00',
    hotServices: [],
    notices: [],
    isLoggedIn: false,
    refreshing: false,
  },

  onLoad() {
    this.timer = null
    this.loadStatic()
  },

  onShow() {
    // 每次回到首页都刷新状态，但用节流避免频繁切 tab 时重复请求（错误对照 E-07）
    this.refreshThrottled = this.refreshThrottled || util.throttle(this.refresh, 1500)
    this.refreshThrottled()
    this.startCountdown()
  },

  onHide() {
    this.stopCountdown()
  },

  onUnload() {
    this.stopCountdown()
  },

  /** 加载门店与服务：这部分几乎不变，只在 onLoad 拉一次 */
  async loadStatic() {
    try {
      const catalog = await db.getCatalog()
      this.setData({
        shop: catalog.shop,
        bays: catalog.bays,
        idleCount: catalog.bays.filter((b) => b.status === 'idle').length,
        hotServices: (catalog.services || []).slice(0, 3),
      })
    } catch (e) {
      util.toast(e.message || '门店信息加载失败')
    }
  },

  /** 手动点「刷新」：真正重新拉取工位状态，并给出反馈 */
  async onRefreshTap() {
    if (this.data.refreshing) return
    const success = await this.refresh()
    if (success) util.toast('工位状态已更新')
  },

  /** 刷新动态状态：余额、进行中订单、工位、公告；返回是否成功 */
  async refresh() {
    this.setData({ refreshing: true })
    // cloud 模式下若无本地登录态，先尝试静默登录（只拿身份，不读昵称/手机号）
    if (!auth.isLoggedIn()) {
      try {
        await auth.silentLogin()
      } catch (e) {
        // 静默登录失败不阻断浏览（弱网/未绑定开发者时仍可看目录）
      }
    }
    const userId = auth.userId() || 'u_demo_001'
    try {
      const summary = await db.getHomeSummary(userId)
      const running = summary.runningOrder
      const bays = summary.bays || []
      const notices = (summary.notices || []).slice(0, 3).map((n) => ({
        ...n,
        typeText: n.type === 'activity' ? '活动' : n.type === 'system' ? '系统' : '公告',
        timeText: util.fromNow(n.time),
      }))

      this.setData({
        isLoggedIn: auth.isLoggedIn(),
        balanceText: util.money(summary.balance),
        bays,
        idleCount: bays.filter((b) => b.status === 'idle').length,
        runningOrder: running,
        runningStatusLabel: running ? util.orderStatus(running.status).label : '',
        notices,
      })
      this.startCountdown()
      return true
    } catch (e) {
      util.toast(e.message || '刷新失败')
      return false
    } finally {
      this.setData({ refreshing: false })
    }
  },

  /** 洗车倒计时：以订单 startedAt + duration 分钟为终点 */
  startCountdown() {
    this.stopCountdown()
    const order = this.data.runningOrder
    if (!order || order.status !== 'in_progress' || !order.startedAt) {
      this.setData({ countdownText: '--:--' })
      return
    }
    const endAt = order.startedAt + (order.duration || 15) * 60 * 1000

    const tick = () => {
      const left = Math.max(0, Math.floor((endAt - Date.now()) / 1000))
      this.setData({ countdownText: util.formatClock(left) })
      if (left === 0) {
        this.stopCountdown()
        this.setData({ countdownText: '已结束' })
      }
    }
    tick()
    this.timer = setInterval(tick, 1000)
  },

  stopCountdown() {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  },

  /* ---------------- 交互 ---------------- */

  goLogin() {
    wx.navigateTo({ url: '/pages/login/login' })
  },

  goRecharge() {
    wx.navigateTo({ url: '/pages/recharge/recharge' })
  },

  goRecords() {
    wx.switchTab({ url: '/pages/records/records' })
  },

  goServices() {
    wx.switchTab({ url: '/pages/services/services' })
  },

  /**
   * 扫码开门：调用相机扫门店工位/订单二维码。
   * 支持的二维码内容：
   *   1) 纯订单号：JJ20261221xxxx
   *   2) 链接/文本含 orderId=JJxxx（如 pages/door/door?orderId=JJxxx）
   *   3) 含 bayId=xx 或 bay:xx → 当作工位码，进下单页预选该工位
   */
  onScanDoor() {
    wx.scanCode({
      onlyFromCamera: true,
      scanType: ['qrCode'],
      success: (res) => this.handleScanResult((res && res.result) || ''),
      fail: (err) => {
        const msg = (err && err.errMsg) || ''
        if (msg.indexOf('cancel') > -1) return // 用户主动取消，不提示
        util.toast('未获得相机权限，请在设置中允许使用摄像头')
      },
    })
  },

  handleScanResult(raw) {
    const text = String(raw || '').trim()
    if (!text) {
      util.toast('二维码内容为空')
      return
    }
    // 订单码：URL 参数 orderId= 或纯订单号
    const m = text.match(/[?&]orderId=([^&#]+)/)
    const orderId = m ? decodeURIComponent(m[1]) : (/^JJ[0-9A-Za-z]+$/.test(text) ? text : '')
    if (orderId) {
      wx.navigateTo({ url: `/pages/door/door?orderId=${orderId}` })
      return
    }
    // 工位码：URL 参数 bayId= 或 bay:xxx
    const b = text.match(/[?&]bayId=([^&#]+)/) || text.match(/^bay[:=](.+)$/)
    if (b) {
      wx.navigateTo({ url: `/pages/checkout/checkout?bayId=${decodeURIComponent(b[1])}` })
      return
    }
    util.toast('未识别的二维码，请扫工位码或订单码')
  },

  goBooking() {
    wx.navigateTo({ url: '/pages/booking/booking' })
  },

  goQueue() {
    wx.navigateTo({ url: '/pages/queue/queue' })
  },

  goMessages() {
    wx.navigateTo({ url: '/pages/messages/messages' })
  },

  goServiceDetail(e) {
    const id = e.currentTarget.dataset.id
    wx.navigateTo({ url: `/pages/service-detail/service-detail?id=${id}` })
  },

  /** 进行中订单 → 洗车页（带倒计时和结束按钮） */
  goRunning() {
    const order = this.data.runningOrder
    if (!order) return
    if (order.status === 'paid') {
      wx.navigateTo({ url: `/pages/door/door?orderId=${order.id}` })
    } else {
      wx.navigateTo({ url: `/pages/wash/wash?orderId=${order.id}` })
    }
  },

  onPullDownRefresh() {
    this.refresh().then(() => wx.stopPullDownRefresh())
  },

  onShareAppMessage() {
    return {
      title: '净界自助洗车 · 自己动手，一次只要 12 元',
      path: '/pages/home/home',
    }
  },
})
