const db = require('../../utils/db')
const auth = require('../../utils/auth')
const staff = require('../../utils/staff')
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
    isOwner: false,
    refreshing: false,
    tickerX: 0,
    balanceText: '0.00',
    giftBalanceText: '0.00',
  },

  onLoad() {
    this.timer = null
    this.loadStatic()
  },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().setData({ selected: 0 })
    // 每次回到首页都刷新状态，但用节流避免频繁切 tab 时重复请求（错误对照 E-07）
    this.refreshThrottled = this.refreshThrottled || util.throttle(this.refresh, 1500)
    this.refreshThrottled()
    this.startCountdown()
    this.initTicker()
    // 店主才能在首页门店卡上看到「编辑」入口
    staff.fetchRole().then(() => this.setData({ isOwner: staff.isOwner() })).catch(() => {})
  },

  onHide() {
    this.stopCountdown()
    this.stopTicker()
  },

  onUnload() {
    this.stopCountdown()
    this.stopTicker()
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
    this.setData({ banners, noticeTicker: ordered[0] || null }, () => this.initTicker())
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
        balanceText: util.money(summary.balance),
        giftBalanceText: util.money(summary.giftBalance),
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

  /** 洗车计时（正计时）：从开门（startedAt）起向上计 */
  startCountdown() {
    this.stopCountdown()
    const order = this.data.runningOrder
    if (!order || order.status !== 'in_progress' || !order.startedAt) {
      this.setData({ countdownText: '--:--' })
      return
    }

    const tick = () => {
      const used = Math.max(0, Math.floor((Date.now() - order.startedAt) / 1000))
      this.setData({ countdownText: util.formatClock(used) })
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

  /**
   * 公告跑马灯：
   *   - 文本宽度 ≤ 容器宽度 → 不滚动（直接显示）
   *   - 超出 → 匀速向左滚到结尾，停 3 秒，再从开头重新滚
   * 用真实测量宽度决定，不写死。
   */
  initTicker() {
    this.stopTicker()
    if (!this.data.noticeTicker) return
    setTimeout(() => {
      const q = wx.createSelectorQuery().in(this)
      q.select('.ticker__body').boundingClientRect()
      q.select('.ticker__text').boundingClientRect()
      q.exec((res) => {
        const body = res && res[0]
        const text = res && res[1]
        if (!body || !text) return
        this.tickerMax = Math.max(0, Math.ceil(text.width - body.width))
        this.tickerX = 0
        this.tickerHoldSince = 0
        this.setData({ tickerX: 0 })
        if (this.tickerMax <= 0) return // 不超宽：不滚动
        this.tickerTimer = setInterval(() => this.tickTicker(), 50)
      })
    }, 80)
  },

  tickTicker() {
    if (!this.tickerMax || this.tickerMax <= 0) return
    const step = 2 // 50ms 走 2px ≈ 40px/s
    if (this.tickerX > -this.tickerMax) {
      this.tickerX = Math.max(-this.tickerMax, this.tickerX - step)
      this.setData({ tickerX: this.tickerX })
      return
    }
    // 已到结尾：停 3 秒后再从开头重新滚动
    if (!this.tickerHoldSince) {
      this.tickerHoldSince = Date.now()
      return
    }
    if (Date.now() - this.tickerHoldSince >= 3000) {
      this.tickerHoldSince = 0
      this.tickerX = 0
      this.setData({ tickerX: 0 })
    }
  },

  stopTicker() {
    if (this.tickerTimer) {
      clearInterval(this.tickerTimer)
      this.tickerTimer = null
    }
    this.tickerHoldSince = 0
  },

  /* ---------------- 交互 ---------------- */

  goLogin() {
    wx.navigateTo({ url: '/pages/login/login' })
  },

  /** 首页储值余额 / 赠送余额 → 钱包页（总余额 + 储值/赠送 + 最近流水） */
  goWallet() {
    wx.navigateTo({ url: '/pages/wallet/wallet' })
  },

  /** 首页余额条「充值」按钮 → 充值页 */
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
   * 点击工位（与扫码同规则）：
   *   - 空闲：余额不足起步价 → 提示充值；否则确认「请将车位摆正，门开后 30 秒自动下落」→ 开门、收起步价 ¥5（含 5 分钟）、开始计时 → 进洗车中页
   *   - 本人使用中：确认「确定开门？门开后 30 秒自动下落」→ 只开门，计费不变
   *   - 他人使用中 / 已在其它工位 / 停用：提示不能开门
   */
  async onBayTap(e) {
    const bayId = e.currentTarget.dataset.id
    if (!bayId) return
    const logged = await auth.requireLogin('开门需要先登录')
    if (!logged) return

    const userId = auth.userId() || 'u_demo_001'
    try {
      const s = await db.gateScan(userId, bayId)
      if (!s.canOpen) {
        // 已在一个工位洗车时，点别的工位：提示先结束原订单（一个微信用户同一时间只能开一个门）
        const canEndHere = s.reason === 'other_bay'
        const msg =
          s.reason === 'busy'
            ? '该工位正在使用中'
            : s.reason === 'disabled'
            ? '该工位已停用'
            : s.reason === 'other_bay'
            ? `你正在「${s.otherBayName || '其它工位'}」使用中，同一时间只能开一个门。要结束原订单后再开这个工位吗？`
            : s.reason === 'balance'
            ? `余额不足，还需充值 ¥${Number(s.needRecharge || 0).toFixed(2)}`
            : s.reason === 'reopen_expired'
            ? '已超过再次开门时间，请重新扫码开门'
            : '当前暂不能开门'
        if (canEndHere && s.otherOrderId) {
          const go = await util.confirm(msg, '请先结束原订单')
          if (go) wx.navigateTo({ url: `/pages/wash/wash?orderId=${s.otherOrderId}` })
          return
        }
        util.toast(msg)
        // 再次开门已超过时间窗：直接进洗车页（按钮为「已超过再次开门时间」不可用），
        // 方便用户结束洗车或重新扫码开门
        if (s.reason === 'reopen_expired' && s.orderId) {
          wx.navigateTo({ url: `/pages/wash/wash?orderId=${s.orderId}` })
        }
        return
      }
      // 同一工位且本人使用中：直接进入洗车页（再次开门在洗车页里操作）
      if (s.mode === 'reopen' && s.orderId) {
        wx.navigateTo({ url: `/pages/wash/wash?orderId=${s.orderId}` })
        return
      }
      const isStart = s.mode === 'start'
      const content = isStart
        ? '请将车位摆正，门开后 30 秒自动下落。确认开门并开始计费？'
        : '确定开门？门开后30秒自动下落。'
      const title = isStart ? '是否开门？' : '再次开门'
      const yes = await util.confirm(content, title)
      if (!yes) return

      wx.showLoading({ title: '正在开门', mask: true })
      let r = null
      try {
        r = await db.gateOpen(userId, { bayId, source: 'click' })
        wx.hideLoading()
        wx.vibrateShort && wx.vibrateShort({ type: 'medium' })
      } catch (err) {
        wx.hideLoading()
        util.toast((err && err.message) || '开门失败，请稍后重试')
        this.refresh()
        return
      }
      if (r.mode === 'start') {
        util.toast(`已开门，开始计费 ¥${Number(r.startFee || 5).toFixed(2)}`)
        if (r.orderId) {
          setTimeout(() => {
            wx.navigateTo({ url: `/pages/wash/wash?orderId=${r.orderId}` })
          }, 500)
        }
      } else {
        util.toast('已开门，计费继续')
      }
      this.refresh()
    } catch (err) {
      util.toast((err && err.message) || '操作失败，请稍后重试')
    }
  },

  /**
   * 扫码开门：调用相机扫门店工位/订单二维码。
   * 支持的二维码内容：
   *   1) 纯订单号：JJ20261221xxxx
   *   2) 链接/文本含 orderId=JJxxx（如 pages/door/door?orderId=JJxxx）
   *   3) 门码：含 bay=bay_1 / bayId=bay_1 / bay:bay_1 / 纯 bay_1 → 进扫码开门页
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
    // 门码优先（一码对应一工位/门）：URL 参数 bay= / bayId=，或 bay:xxx / 纯 bay_1 → 统一走扫码开门页（MQTT 开门）
    const b = text.match(/[?&]bay(?:Id)?=([^&#]+)/) || text.match(/^bay[:=](.+)$/) || text.match(/^bay_\w+$/)
    if (b) {
      const bayId = b[1] ? decodeURIComponent(b[1]) : text
      wx.navigateTo({ url: `/pages/gate/gate?bay=${bayId}` })
      return
    }
    // 订单码：URL 参数 orderId= 或纯订单号 → 按订单状态跳转（不再有开门口令，paid 单也走工位扫码开门）
    const m = text.match(/[?&]orderId=([^&#]+)/)
    const orderId = m ? decodeURIComponent(m[1]) : (/^JJ[0-9A-Za-z]+$/.test(text) ? text : '')
    if (orderId) {
      wx.navigateTo({ url: `/pages/door/door?orderId=${orderId}` })
      return
    }
    util.toast('未识别的二维码，请扫工位门码')
  },

  goBooking() {
    wx.navigateTo({ url: '/pages/booking/booking' })
  },

  goQueue() {
    wx.navigateTo({ url: '/pages/queue/queue' })
  },

  /** 点击广告轮播：公告卡 → 本条公告详情；门店卡 → 消息（全部公告） */
  onBannerTap(e) {
    const kind = e.currentTarget.dataset.kind
    const id = e.currentTarget.dataset.id
    if (kind && kind !== 'shop' && id) {
      wx.navigateTo({ url: `/pages/notice-detail/notice-detail?id=${encodeURIComponent(id)}` })
      return
    }
    this.goMessages()
  },

  /** 店主从首页门店卡直接进「门店信息」编辑 */
  goShopEdit() {
    wx.navigateTo({ url: '/pages/admin/shop/shop' })
  },

  /** 首页常驻公告条：点开看本条公告的详情（不是全部公告列表） */
  goNoticeDetail() {
    const t = this.data.noticeTicker
    const id = t && (t.id || t._id)
    if (!id) {
      this.goMessages()
      return
    }
    wx.navigateTo({ url: `/pages/notice-detail/notice-detail?id=${encodeURIComponent(id)}` })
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
