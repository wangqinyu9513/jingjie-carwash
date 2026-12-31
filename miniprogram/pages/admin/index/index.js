const db = require('../../../utils/db')
const staff = require('../../../utils/staff')
const util = require('../../../utils/util')

Page({
  data: {
    ready: false,
    isDemo: false,
    shopName: '净界自助洗车',
    roleText: '',

    today: {
      revenueText: '0.00',
      avgTicket: '0.00',
      orderCount: 0,
      doneCount: 0,
      pendingCount: 0,
      runningCount: 0,
      cancelledCount: 0,
    },
    bays: { total: 0, idle: 0, busy: 0, disabled: 0, idlePercent: 0, busyPercent: 0, hint: '' },
    queue: { waiting: 0, called: 0, serving: 0, hint: '' },
    bookings: { pending: 0, confirmed: 0, serving: 0, active: 0, total: 0, today: 0 },
    reminders: { pending: 0 },
    members: { total: 0, balanceTotal: '0.00' },
    trend: [],
    weekTotal: '0.00',
    recent: [],
    logs: [],
  },

  async onLoad() {
    const allowed = await staff.guard()
    if (!allowed) return

    const app = getApp()
    this.setData({
      ready: true,
      isDemo: !staff.isCloud(),
      shopName: (app.globalData && app.globalData.shopName) || '净界自助洗车',
      roleText: staff.roleLabel(),
    })
    this.load()
    this.startPoll()
    this.checkApiVersion()
  },

  /** 核对线上云函数版本：旧版会报「未知接口：admin.booking.cancel / admin.recharge.plans.save」与「服务异常」 */
  async checkApiVersion() {
    if (!staff.isCloud()) return
    try {
      const r = await db.apiVersion()
      const v = (r && r.version) || '未知'
      if (v !== '20261231.3') {
        util.showDeployGuide(null, v)
      }
    } catch (e) {
      // 版本探针本身失败（例如旧版没有 sys.version）→ 同样说明需要重新部署
      util.showDeployGuide(null, '旧版（不支持版本探针）')
    }
  },

  onShow() {
    // onLoad 里已完成首次加载，这里只处理从子页面返回时的刷新
    if (this.data.ready && this.loadedOnce) this.load(true)
    this.startPoll()
  },

  onHide() {
    this.stopPoll()
  },

  onUnload() {
    // 定时器必须清掉，否则反复进出会累积（错误对照 E-09）
    this.stopPoll()
  },

  /** 管理端需要及时性，30 秒刷新一次即可，不必更密 */
  startPoll() {
    this.stopPoll()
    if (!this.data.ready) return
    this.pollTimer = setInterval(() => this.load(true), 30000)
  },

  stopPoll() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  },

  async load(silent) {
    try {
      const [summary, logs] = await Promise.all([db.adminSummary(), db.adminLogs(6)])
      this.loadedOnce = true

      const t = summary.today || {}
      const b = summary.bays || {}
      const q = summary.queue || {}
      const bk = summary.bookings || {}
      const rm = summary.reminders || {}
      const m = summary.members || {}

      const trend = (summary.trend || []).map((x) => ({
        label: x.label,
        amount: x.amount,
        percent: x.percent,
      }))
      const weekTotal = trend.reduce((s, x) => s + Number(x.amount || 0), 0)

      this.setData({
        today: {
          revenueText: util.money(t.revenue),
          avgTicket: t.orderCount ? util.money(t.revenue / t.orderCount) : '0.00',
          orderCount: t.orderCount || 0,
          doneCount: t.doneCount || 0,
          pendingCount: t.pendingCount || 0,
          runningCount: t.runningCount || 0,
          cancelledCount: t.cancelledCount || 0,
        },
        bays: {
          total: b.total || 0,
          idle: b.idle || 0,
          busy: b.busy || 0,
          disabled: b.disabled || 0,
          idlePercent: b.total ? Math.round((b.idle / b.total) * 100) : 0,
          busyPercent: b.total ? Math.round((b.busy / b.total) * 100) : 0,
          hint: this.bayHint(b),
        },
        queue: {
          waiting: q.waiting || 0,
          called: q.called || 0,
          serving: q.serving || 0,
          hint: this.queueHint(q),
        },
        bookings: {
          pending: bk.pending || 0,
          confirmed: bk.confirmed || 0,
          serving: bk.serving || 0,
          // 待处理总数 = 待确认 + 已确认 + 进行中（确认后角标不会立刻清零，要走完整流程）
          active: bk.active !== undefined ? bk.active : (bk.pending || 0) + (bk.confirmed || 0) + (bk.serving || 0),
          total: bk.total || 0,
          today: bk.today || 0,
        },
        reminders: {
          pending: rm.pending || 0,
        },
        members: {
          total: m.total || 0,
          balanceTotal: util.money(m.balanceTotal),
        },
        trend,
        weekTotal: util.money(weekTotal),
        recent: (summary.recent || []).map((o) => this.decorate(o)),
        logs: (logs || []).map((l) => ({
          id: l.id,
          action: l.action,
          detail: l.detail,
          timeText: util.formatDateTime(l.time),
        })),
      })
    } catch (e) {
      if (!silent) util.toast(e.message || '加载失败')
    }
  },

  bayHint(b) {
    if (!b.total) return '尚未配置工位'
    if (b.disabled > 0) return `${b.disabled} 个工位已停用`
    if (b.busy >= b.total) return '全部工位使用中'
    return `${b.busy} 个使用中`
  },

  queueHint(q) {
    if (q.called > 0) return `${q.called} 位已叫号待入场`
    if (q.waiting > 0) return `最长等待约 ${q.waiting * 5} 分钟`
    return '无人排队'
  },

  decorate(o) {
    const st = util.orderStatus(o.status)
    return {
      id: o.id,
      carNo: o.carNo,
      serviceName: o.serviceName,
      priceText: util.money(o.price),
      statusText: o.refunded ? '已退款' : st.label,
      tagClass: o.refunded ? 'warn' : st.tag,
      timeText: util.formatDateTime(o.createdAt),
    }
  },

  go(e) {
    const url = e.currentTarget.dataset.url
    if (!url) return
    wx.navigateTo({ url })
  },

  goOrders(e) {
    const status = (e.currentTarget.dataset && e.currentTarget.dataset.status) || 'all'
    wx.navigateTo({ url: `/pages/admin/orders/orders?status=${status}` })
  },

  goOrder(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    wx.navigateTo({ url: `/pages/admin/orders/orders?keyword=${id}` })
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },
})
