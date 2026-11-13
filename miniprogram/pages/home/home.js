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

  /** 刷新动态状态：余额、进行中订单、工位、公告 */
  async refresh() {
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
    } catch (e) {
      util.toast(e.message || '刷新失败')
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

  /** 「立即洗车 / 扫码开门」入口：先进入下单页选服务和工位 */
  goWash() {
    wx.navigateTo({ url: '/pages/checkout/checkout' })
  },

  goBooking() {
    wx.navigateTo({ url: '/pages/booking/booking' })
  },

  goQueue() {
    wx.navigateTo({ url: '/pages/queue/queue' })
  },

  goGallery() {
    wx.navigateTo({ url: '/pages/gallery/gallery' })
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
