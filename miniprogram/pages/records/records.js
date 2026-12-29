const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

const CURRENT_USER = 'u_demo_001'

/** 自助计时单实时费用（与 wash.js / 云端 gate.finish 同口径）：起步 5 元含 5 分钟，超时 0.5 元/分钟 */
const GATE_START = 5
const GATE_FREE_SECONDS = 5 * 60
const GATE_RATE_PER_MIN = 0.5

/** 进行中且有计时的订单：左下角显示「当前计时」 */
function hasTimer(order) {
  return !!(order && order.status === 'in_progress' && order.startedAt)
}

/** 进行中的自助计时单：金额按当前用时实时算（人工单金额不随时间变） */
function isLive(order) {
  return !!(hasTimer(order) && order.gateBilling)
}

function liveFee(order, seconds) {
  const over = Math.max(0, Number(seconds || 0) - GATE_FREE_SECONDS)
  const time = over <= 0 ? 0 : Math.ceil(over / 60) * GATE_RATE_PER_MIN
  const start = Number(order.startFee != null ? order.startFee : GATE_START)
  return Math.round((start + time + Number(order.extrasAmount || 0)) * 100) / 100
}

function fmtElapsed(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  return h > 0 ? `${h}:${util.pad(m)}:${util.pad(r)}` : `${util.pad(m)}:${util.pad(r)}`
}

Page({
  data: {
    tabs: [
      { label: '洗车订单', value: 'orders' },
      { label: '我的预约', value: 'bookings' },
    ],
    tab: 'orders',
    orderFilters: [
      { label: '全部', value: 'all' },
      { label: '进行中', value: 'ongoing' },
      { label: '已完成', value: 'done' },
      { label: '已取消', value: 'cancelled' },
    ],
    orderFilter: 'all',
    orders: [],
    shownOrders: [],
    bookings: [],
    bookingInOrders: 0,
    heroSubOrders: '',
    heroSubBookings: '',
  },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().setData({ selected: 2 })
    // 外部入口（我的 → 预约中 / 预约成功）带过来的 tab：一次性生效并清掉，
    // 否则之后从别处进来会落到上次停留的 tab（用户反馈的「跳错 tab」）
    // 旧的 balance（储值流水）tab 已迁到「钱包」页，这里做个兜底忽略
    const app = getApp()
    const pending = app && app.globalData && app.globalData.recordsTab
    if (pending && this.data.tabs.some((t) => t.value === pending)) {
      this.setData({ tab: pending })
    }
    if (app && app.globalData) app.globalData.recordsTab = ''
    this.loadAll()
  },

  userId() {
    return auth.userId() || CURRENT_USER
  },

  async loadAll() {
    const userId = this.userId()
    try {
      const [orders, bookings] = await Promise.all([
        db.listOrders(userId),
        db.listBookings(userId),
      ])

      // 页头卡副标题：订单笔数 / 进行中 / 累计消费（只统计已完成），预约笔数 / 待确认
      const mappedOrders = (orders || []).map((o) => {
        const s = util.orderStatus(o.status)
        const timer = hasTimer(o)
        const live = isLive(o)
        const sec = timer ? Math.max(0, Math.floor((Date.now() - o.startedAt) / 1000)) : 0
        const total = Number(o.totalPrice != null ? o.totalPrice : o.price || 0)
        const balancePaid = Number(o.balanceUsed || 0) + Number(o.giftUsed || 0)
        // 预约服务单（2026-12-30）：只显示洗车时长（不按时间计费）、金额为预估、只读查看
        const isBooking = !!(o.source === 'booking' || o.bookingId)
        return {
          ...o,
          isBookingOrder: isBooking,
          statusLabel: s.label,
          statusTag: s.tag,
          // 进行中的自助单：金额按当前用时实时算（后续由 tick 每秒刷新）
          priceText: util.money(live ? liveFee(o, sec) : o.price),
          liveText: timer ? fmtElapsed(sec) : '',
          liveLabel: isBooking ? '洗车时长' : '当前计时',
          timeText: util.formatDateTime(o.createdAt),
          // 待支付（欠费）订单：待支付部分 / 已扣除部分（2026-12-30）
          debtText: util.money(o.status === 'unpaid' ? (Number(o.debt || 0) || Math.max(0, total - balancePaid)) : 0),
          balancePaidText: util.money(balancePaid),
        }
      })
      // 预约状态与洗车订单同构映射：待门店确认=warn / 已确认=ok / 已取消=gray
      // 时间显示具体日期（MM-DD HH:mm，与订单卡一致）；预约号 13 位短号（与订单号等长）
      const BOOKING_LABEL = {
        pending: '门店待确认',
        confirmed: '门店已确认',
        shop_cancelled: '门店已取消',
        cancelled: '已取消',
        serving: '进行中',
        done: '已完成',
      }
      const BOOKING_TAG = {
        pending: 'warn',
        confirmed: 'ok',
        shop_cancelled: 'gray',
        cancelled: 'gray',
        serving: 'warn',
        done: 'ok',
      }
      const mappedBookings = (bookings || [])
        // 已转为订单的预约（serving 进行中 / done 已完成）不再留在「我的预约」，
        // 它们已生成 wash 订单，用户到「洗车订单」里查看（2026-12-30）
        .filter((b) => b.status !== 'serving' && b.status !== 'done')
        .map((b) => {
          const st = b.status || 'pending'
          return {
            ...b,
            noText: util.bookingNo(b),
            timeText: util.bookingTimeText(b),
            statusLabel: BOOKING_LABEL[st] || '门店待确认',
            statusTag: BOOKING_TAG[st] || 'warn',
            canCancelBooking: st === 'pending' || st === 'confirmed',
            priceText: util.money(b.amount || 0),
          }
        })
      const ongoing = mappedOrders.filter(
        (o) => o.status === 'paid' || o.status === 'in_progress' || o.status === 'unpaid'
      ).length
      const spent = mappedOrders
        .filter((o) => o.status === 'done')
        .reduce((sum, o) => sum + Number(o.price || 0), 0)
      const pendingBooking = mappedBookings.filter((b) => b.status === 'pending').length
      const confirmed = mappedBookings.filter((b) => b.status === 'confirmed').length

      this.setData(
        {
          orders: mappedOrders,
          bookings: mappedBookings,
          // 已转成订单的预约（进行中/已完成）数量：模板提示去「洗车订单」查看（2026-12-30）
          bookingInOrders: (bookings || []).filter((b) => b.status === 'serving' || b.status === 'done').length,
          heroSubOrders: `${mappedOrders.length} 笔订单${ongoing ? ` · ${ongoing} 笔进行中` : ''} · 累计消费 ¥${util.money(spent)}`,
          heroSubBookings: `${mappedBookings.length} 个预约${pendingBooking ? ` · ${pendingBooking} 个待确认` : ''}${confirmed ? ` · ${confirmed} 个已确认` : ''}`,
        },
        () => {
          this.applyFilter()
        }
      )
    } catch (e) {
      util.toast(e.message || '加载失败')
    }
  },

  /**
   * 订单筛选在本地做，避免每次切筛选都打接口
   * 结果写入 shownOrders 供模板渲染（之前只算了没渲染，筛选点了没反应）
   */
  applyFilter() {
    const { orders, orderFilter } = this.data
    let list = orders
    if (orderFilter === 'ongoing') {
      list = orders.filter((o) => o.status === 'paid' || o.status === 'in_progress' || o.status === 'unpaid')
    } else if (orderFilter !== 'all') {
      list = orders.filter((o) => o.status === orderFilter)
    }
    this.setData({ shownOrders: list }, () => this.syncTick())
  },

  /**
   * 进行中订单的实时计时与金额（2026-12-28 老板要求）：
   * 每秒按 startedAt 重算「当前计时」与「当前金额」，用路径 setData 只改这两项
   */
  syncTick() {
    this.stopTick()
    const hasLive = (this.data.shownOrders || []).some(hasTimer)
    if (!hasLive) return
    this.tick()
    this.timer = setInterval(() => this.tick(), 1000)
  },

  tick() {
    const list = this.data.shownOrders || []
    const patch = {}
    let any = false
    for (let i = 0; i < list.length; i++) {
      const o = list[i]
      if (!hasTimer(o)) continue
      const sec = Math.max(0, Math.floor((Date.now() - o.startedAt) / 1000))
      patch['shownOrders[' + i + '].liveText'] = fmtElapsed(sec)
      if (isLive(o)) patch['shownOrders[' + i + '].priceText'] = util.money(liveFee(o, sec))
      any = true
    }
    if (any) this.setData(patch)
  },

  stopTick() {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  },

  onHide() {
    this.stopTick()
  },

  onUnload() {
    this.stopTick()
  },

  onTab(e) {
    this.setData({ tab: e.currentTarget.dataset.value })
  },

  onOrderFilter(e) {
    const value = e.currentTarget.dataset.value
    if (value === this.data.orderFilter) return
    this.setData({ orderFilter: value }, () => this.applyFilter())
  },

  goOrderDetail(e) {
    wx.navigateTo({ url: `/pages/detail/detail?id=${e.currentTarget.dataset.id}` })
  },

  /** 进行中的自助洗车单 → 洗车中页（仅查看/结束，开门只能从首页扫码或点工位） */
  onGoWash(e) {
    const id = e.currentTarget.dataset.id
    wx.navigateTo({ url: `/pages/wash/wash?orderId=${id}` })
  },

  async onCancel(e) {
    const id = e.currentTarget.dataset.id
    const yes = await util.confirm('取消后储值支付的金额将原路退回余额，确定取消吗？', '取消订单')
    if (!yes) return
    try {
      await db.cancelOrder(id, '用户主动取消')
      util.toast('已取消，金额已退回')
      this.loadAll()
    } catch (err) {
      util.toast(err.message || '取消失败')
    }
  },

  async onCancelBooking(e) {
    const id = e.currentTarget.dataset.id
    const yes = await util.confirm('确定取消这个预约吗？')
    if (!yes) return
    try {
      await db.cancelBooking(id)
      util.toast('预约已取消')
      this.loadAll()
    } catch (err) {
      util.toast(err.message || '取消失败')
    }
  },

  goServices() {
    wx.switchTab({ url: '/pages/services/services' })
  },

  goBooking() {
    wx.navigateTo({ url: '/pages/booking/booking' })
  },
})
