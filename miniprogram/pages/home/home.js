const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

Page({
  data: {
    shop: {},
    bays: [],
    idleCount: 0,
    banners: [],
    noticeTicker: null,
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
      const bays = this.withDisplayName(catalog.bays)
      this.setData(
        {
          shop: catalog.shop,
          bays,
          idleCount: bays.filter((b) => b.status === 'idle').length,
          hotServices: (catalog.services || []).slice(0, 3),
        },
        () => this.buildBanners()
      )
    } catch (e) {
      util.toast(e.message || '门店信息加载失败')
    }
  },

  /** 工位按顺序显示为「1号工位 / 2号工位 / 3号工位」，不区分自助/人工 */
  withDisplayName(list) {
    return (list || []).map((b, i) => ({ ...b, displayName: `${i + 1}号工位` }))
  },

  /** 拼装首页轮播：门店主视觉 + 最新公告（广告式 banner，可左右滑动） */
  buildBanners() {
    const shop = this.data.shop || {}
    const bays = this.data.bays || []
    const notices = this.data.notices || []
    const idle = bays.filter((b) => b.status === 'idle').length
    const icons = { activity: '🎉', system: '🛠️', notice: '📢' }

    const banners = []
    if (shop.branch) {
      banners.push({
        id: 'shop',
        kind: 'shop',
        icon: '🚿',
        tag: shop.branch,
        title: shop.name || '净界自助洗车',
        sub: `${shop.hours || '营业中'} · ${bays.length} 个工位 · 空闲 ${idle} 个`,
        cta: '查看门店公告',
      })
    }
    notices.forEach((n) => {
      banners.push({
        id: n.id || n._id,
        kind: n.type || 'notice',
        icon: icons[n.type] || '📢',
        tag: n.typeText || '公告',
        title: n.title || '',
        sub: String(n.content || n.timeText || '').slice(0, 28),
        cta: '查看详情',
      })
    })
    // 首页常驻公告条排序：置顶优先 → 排序值小在前 → 时间倒序（与管理端公告管理一致）
    const ordered = notices.slice().sort((a, b) => {
      const pa = a.pinned ? 0 : 1
      const pb = b.pinned ? 0 : 1
      if (pa !== pb) return pa - pb
      const sa = Number(a.sort || 0)
      const sb = Number(b.sort || 0)
      if (sa !== sb) return sa - sb
      return (b.time || 0) - (a.time || 0)
    })
    this.setData({ banners, noticeTicker: ordered[0] || null })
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
      const bays = this.withDisplayName(summary.bays)
      const notices = (summary.notices || []).slice(0, 3).map((n) => ({
        ...n,
        id: n.id || n._id,
        typeText: n.type === 'activity' ? '活动' : n.type === 'system' ? '系统' : '公告',
        timeText: util.fromNow(n.time),
      }))

      this.setData({
        isLoggedIn: auth.isLoggedIn(),
        bays,
        idleCount: bays.filter((b) => b.status === 'idle').length,
        runningOrder: running,
        runningStatusLabel: running ? util.orderStatus(running.status).label : '',
        notices,
      })
      this.buildBanners()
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

  /** 点击广告轮播（门店卡 / 公告卡）→ 消息页看公告全文 */
  onBannerTap() {
    this.goMessages()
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
