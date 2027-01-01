const db = require('../../utils/db')
const auth = require('../../utils/auth')
const staff = require('../../utils/staff')
const util = require('../../utils/util')

const DEFAULT_TICKER = '本店 24 小时营业 · 充值满 200 送 20 · 洗车工具免费使用，用完请放回原处'
const DEFAULT_FEE = '前10分钟5元，超过10分钟0.5元每分钟计费'

Page({
  data: {
    shop: {},
    bays: [],
    idleCount: 0,
    isLoggedIn: false,
    isOwner: false,
    refreshing: false,
    pageH: 0,

    // 首页头部（hero / 会员卡）
    heroKicker: '洗了一整年车',
    heroTitleTop: '一次洗车',
    heroTitleBottom: '亮晶晶出发',
    heroSub: '（塔塔车 · 24 小时营业）',
    tickerText: DEFAULT_TICKER,
    feeText: DEFAULT_FEE,
    tickerX: 0,
    balanceText: '0.00',
    giftBalanceText: '0.00',
    washCountText: '已洗 0 次',
    nickName: '',
    avatarUrl: '',
    // 2027-01-01：是否需要先同意隐私保护指引（头像/昵称能力前置）
    needPrivacy: false,
  },

  onLoad() {
    this.syncWindowHeight()
    this.loadStatic()
  },

  onResize() {
    this.syncWindowHeight()
  },

  /** 用真实窗口高度锁住一屏：避免 100vh 与自定义 tabBar 实际高度不一致造成上下滑动 */
  syncWindowHeight() {
    const info = (wx.getWindowInfo && wx.getWindowInfo()) || wx.getSystemInfoSync()
    const h = info && info.windowHeight
    if (h > 0) this.setData({ pageH: Math.floor(h) })
  },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().setData({ selected: 0 })
    this.checkPrivacy()
    // 每次回到首页都刷新状态，但用节流避免频繁切 tab 时重复请求（错误对照 E-07）
    this.refreshThrottled = this.refreshThrottled || util.throttle(this.refresh, 1500)
    this.refreshThrottled()
    this.initTicker()
    // 店主才能在首页门店卡上看到「编辑」入口
    staff.fetchRole().then(() => this.setData({ isOwner: staff.isOwner() })).catch(() => {})
  },

  onHide() {
    this.stopTicker()
  },

  onUnload() {
    this.stopTicker()
  },

  /** 加载门店与服务：这部分几乎不变，只在 onLoad 拉一次 */
  async loadStatic() {
    try {
      const catalog = await db.getCatalog()
      const shop = catalog.shop || {}
      const bays = this.withDisplayName(catalog.bays)
      this.setData(
        {
          shop,
          bays,
          idleCount: bays.filter((b) => b.status === 'idle').length,
          heroSub: `（${shop.name || '塔塔车'} · ${shop.hours || '24 小时营业'}）`,
          tickerText: shop.ticker || DEFAULT_TICKER,
          feeText: shop.feeText || DEFAULT_FEE,
        },
        () => this.initTicker()
      )
    } catch (e) {
      util.toast(e.message || '门店信息加载失败')
    }
  },

  /** 工位按顺序显示为「1号工位 / 2号工位 / 3号工位」，不区分自助/人工 */
  withDisplayName(list) {
    return (list || []).map((b, i) => ({ ...b, displayName: `${i + 1}号工位` }))
  },

  /** 手动点「刷新」：真正重新拉取工位状态，并给出反馈 */
  async onRefreshTap() {
    if (this.data.refreshing) return
    const success = await this.refresh()
    if (success) util.toast('工位状态已更新')
  },

  /** 刷新动态状态：余额、洗车次数、工位、公告；返回是否成功 */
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
      const bays = this.withDisplayName(summary.bays)
      const gifts = summary.giftBalance || 0
      const profile = await db.getProfile(userId).catch(() => null)
      const avatar = (profile && profile.avatarUrl) || ''
      this.setData({
        isLoggedIn: auth.isLoggedIn(),
        balanceText: util.money(summary.balance),
        giftBalanceText: util.money(gifts),
        washCountText: `已洗 ${summary.washCount || 0} 次`,
        nickName: (profile && profile.nickName) || '',
        avatarUrl: avatar ? await db.fileUrl(avatar) : '',
        bays,
        idleCount: bays.filter((b) => b.status === 'idle').length,
      })
      return true
    } catch (e) {
      util.toast(e.message || '刷新失败')
      return false
    } finally {
      this.setData({ refreshing: false })
    }
  },

  /**
   * 公告跑马灯（hero 下方独立胶囊条）：
   *   - 文本宽度 ≤ 容器宽度 → 不滚动（直接显示）
   *   - 超出 → 匀速向左滚到结尾，停 3 秒，再从开头重新滚
   * 用真实测量宽度决定，不写死。
   * 注：`.notice-bar__marq` 必须 display:inline-block + nowrap，否则块级宽度 = 容器宽，
   *     量出来 text.width - track.width 恒为 0，就永远不动了（2026-12-29 修复）。
   */
  initTicker() {
    this.stopTicker()
    if (!this.data.tickerText) return
    this.tickerDelay = setTimeout(() => {
      this.tickerDelay = null
      const q = wx.createSelectorQuery().in(this)
      q.select('.notice-bar__track').boundingClientRect()
      q.select('.notice-bar__marq').boundingClientRect()
      q.exec((res) => {
        const track = res && res[0]
        const text = res && res[1]
        if (!track || !text) return
        this.tickerMax = Math.max(0, Math.ceil(text.width - track.width))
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
    const step = 1.5 // 50ms 走 1.5px ≈ 30px/s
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
    if (this.tickerDelay) {
      clearTimeout(this.tickerDelay)
      this.tickerDelay = null
    }
    this.tickerHoldSince = 0
  },

  /* ---------------- 交互 ---------------- */

  /** 会员卡余额区：未登录先去登录，已登录进钱包 */
  onBalanceTap() {
    if (!this.data.isLoggedIn) {
      this.goLogin()
      return
    }
    this.goWallet()
  },

  goLogin() {
    wx.navigateTo({ url: '/pages/login/login' })
  },

  /** 首页余额区 → 钱包页（总余额 + 储值/赠送 + 最近流水） */
  goWallet() {
    wx.navigateTo({ url: '/pages/wallet/wallet' })
  },

  /** 首页底部「收费说明」条：弹出收费标准说明面板（内容来自门店配置） */
  onFeeTap() {
    const fee = this.data.feeText || DEFAULT_FEE
    const shop = this.data.shop || {}
    wx.showModal({
      title: '收费标准',
      content: `${fee}\n\n${shop.name || '塔塔车'}${shop.hours ? ' · 营业时间 ' + shop.hours : ''}`,
      showCancel: false,
      confirmText: '我知道了',
      confirmColor: '#79933D',
    })
  },

  /** 检查隐私授权状态（未同意时头像/昵称能力会被微信拦截） */
  checkPrivacy() {
    if (!wx.getPrivacySetting) return
    try {
      wx.getPrivacySetting({
        success: (res) => this.setData({ needPrivacy: !!(res && res.needAuthorization) }),
      })
    } catch (e) {
      // 低版本基础库忽略
    }
  },

  /**
   * 点头像时先处理登录与隐私授权（2027-01-01）：
   * 以前代码只在回调里拦截，用户点完没反应也不知道原因；这里同步检查，
   * 未同意隐私指引时直接调起官方授权弹窗（requirePrivacyAuthorize），同意后再点头像即可选照片。
   */
  onAvatarTap() {
    if (!auth.isLoggedIn()) {
      util.toast('请先登录后再更换头像')
      return
    }
    if (!this.data.needPrivacy) return
    if (wx.requirePrivacyAuthorize) {
      wx.requirePrivacyAuthorize({
        success: () => {
          this.setData({ needPrivacy: false })
          util.toast('已同意，请再点一次头像选择照片')
        },
        fail: () => util.toast('需要同意《用户隐私保护指引》后才能更换头像'),
      })
    } else {
      util.toast('请先到「我的」页同意《用户隐私保护指引》')
    }
  },

  /**
   * 会员卡换头像（2027-01-01）：官方头像填写能力
   * button open-type="chooseAvatar" → e.detail.avatarUrl 临时文件 → 云函数中转上传自建 MinIO → 存 users.avatarUrl
   */
  async onChooseAvatar(e) {
    // 基础库 2.24.4 起：图片未通过微信内容安全检测时不会返回头像路径
    const path = (e && e.detail && e.detail.avatarUrl) || ''
    if (!auth.isLoggedIn()) {
      util.toast('请先登录后再更换头像')
      return
    }
    if (this.data.needPrivacy) {
      util.toast('请先同意《用户隐私保护指引》（点上方「同意」）')
      return
    }
    if (!path) {
      util.toast('未获取到头像图片，请重试')
      return
    }
    if (this.avatarPicking) return
    this.avatarPicking = true
    wx.showLoading({ title: '正在保存头像', mask: true })
    let okMsg = ''
    let errMsg = ''
    try {
      const saved = await db.saveAvatar(path)
      const fileID = (saved && saved.avatarUrl) || ''
      const url = fileID ? await db.fileUrl(fileID) : path
      this.setData({ avatarUrl: url })
      okMsg = '头像已更新'
    } catch (err) {
      errMsg = (err && err.message) || '头像保存失败'
    }
    wx.hideLoading()
    this.avatarPicking = false
    util.toast(okMsg || errMsg)
  },

  /** 首页定位 / hero 文案 → 门店信息（店主可编辑，普通用户看门店简介） */
  goShopInfo() {
    if (this.data.isOwner) {
      wx.navigateTo({ url: '/pages/admin/shop/shop' })
      return
    }
    this.onFeeTap()
  },

  /** 首页公告条 → 公告列表 */
  goNoticeList() {
    this.goMessages()
  },

  /** 首页储值充值 → 充值页 */
  goRecharge() {
    wx.navigateTo({ url: '/pages/recharge/recharge' })
  },

  /** 导航到店：调用地图打开门店坐标 */
  onNavigate() {
    const shop = this.data.shop || {}
    if (!shop.latitude || !shop.longitude) {
      util.toast('门店位置待设置，请店主在「门店信息」里选择门店位置')
      return
    }
    wx.openLocation({
      latitude: Number(shop.latitude),
      longitude: Number(shop.longitude),
      name: `${shop.name || '塔塔车'}${shop.branch ? ' ' + shop.branch : ''}`,
      address: shop.address || '',
      scale: 18,
    })
  },

  goRecords() {
    wx.switchTab({ url: '/pages/records/records' })
  },

  goServices() {
    wx.switchTab({ url: '/pages/services/services' })
  },

  /**
   * 点击工位（与扫码同规则）：
   *   - 空闲：余额不足起步价 → 提示充值；否则确认「请将车位摆正，门开后 40 秒自动下落」→ 开门、收起步价 ¥5（含 5 分钟）、开始计时 → 进洗车中页
   *   - 本人使用中：确认「确定开门？门开后 40 秒自动下落」→ 只开门，计费不变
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
        // 待支付订单（欠费未补缴）：提示并跳转该订单补缴，未完成订单不可扫码开门（2026-12-30）
        if (s.reason === 'unpaid_order') {
          const u = s.unpaid || {}
          const go = await util.confirm(
            `你有一笔未完成订单待支付 ¥${Number(u.debt || 0).toFixed(2)}（已扣 ¥${Number(u.balancePaid || 0).toFixed(2)}），补缴后才能再次开门。要现在去补缴吗？`,
            '有未完成订单待支付'
          )
          if (go && u.orderId) wx.navigateTo({ url: `/pages/detail/detail?id=${u.orderId}` })
          return
        }
        // 已有别的工位/订单占用中（一个账号同一时间只能开一个门）
        const canEndHere = s.reason === 'other_bay'
        const msg =
          s.reason === 'busy'
            ? '该工位正在使用中'
            : s.reason === 'disabled'
            ? '该工位已停用'
            : s.reason === 'other_bay'
            ? `你有一笔订单正在「${s.otherBayName || '其它工位'}」占用中（或使用中），一个账号同一时间只能开一个门。要查看该订单吗？`
            : s.reason === 'not_gate'
            ? '该订单为预约/人工服务，不能自己开门，请到店后联系门店安排'
            : s.reason === 'balance'
            ? `余额不足，还需充值 ¥${Number(s.needRecharge || 0).toFixed(2)}`
            : s.reason === 'reopen_expired'
            ? '已超过再次开门时间，请重新扫码开门'
            : '当前暂不能开门'
        if (canEndHere && s.otherOrderId) {
          const go = await util.confirm(msg, '同一时间只能开一个门')
          if (go) wx.navigateTo({ url: `/pages/detail/detail?id=${s.otherOrderId}` })
          return
        }
        util.toast(msg)
        // 再次开门已超过时间窗：进洗车页，方便结束洗车或重新扫码开门
        if (s.reason === 'reopen_expired' && s.orderId) {
          wx.navigateTo({ url: `/pages/wash/wash?orderId=${s.orderId}` })
        }
        return
      }
      // 本人使用中（同一工位）：直接走确认 → 再次开门，计费继续（不再跳洗车页）
      const isStart = s.mode === 'start'
      const content = isStart
        ? '请将车位摆正，门开后 40 秒自动下落。确认开门并开始计费？'
        : '确定开门？门开后 40 秒自动下落（计费继续）。'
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
        // 待支付订单（云端 gate.open 409 带 data.orderId）：直接引导去补缴
        if (err && err.code === 'UNPAID_ORDER' && err.unpaid && err.unpaid.orderId) {
          const go = await util.confirm((err.message || '有未完成订单待支付') + '，要现在去补缴吗？', '有未完成订单待支付')
          if (go) wx.navigateTo({ url: `/pages/detail/detail?id=${err.unpaid.orderId}` })
          return
        }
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
    // 订单码：URL 参数 orderId= 或纯订单号 → 看订单详情（开门只认工位门码；预约/人工单不能自己开门）
    const m = text.match(/[?&]orderId=([^&#]+)/)
    const orderId = m ? decodeURIComponent(m[1]) : (/^JJ[0-9A-Za-z]+$/.test(text) ? text : '')
    if (orderId) {
      wx.navigateTo({ url: `/pages/detail/detail?id=${orderId}` })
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

  /** 店主从首页直接进「门店信息」编辑 */
  goShopEdit() {
    wx.navigateTo({ url: '/pages/admin/shop/shop' })
  },

  /** 首页公告条：点开看全部公告列表（可逐条看详情） */
  goNoticeDetail() {
    this.goMessages()
  },

  goMessages() {
    wx.navigateTo({ url: '/pages/messages/messages' })
  },

  goServiceDetail(e) {
    const id = e.currentTarget.dataset.id
    wx.navigateTo({ url: `/pages/service-detail/service-detail?id=${id}` })
  },

  onPullDownRefresh() {
    this.refresh().then(() => wx.stopPullDownRefresh())
  },

  onShareAppMessage() {
    return {
      title: '塔塔车 · 自己动手，一次只要 12 元',
      path: '/pages/home/home',
    }
  },
})
