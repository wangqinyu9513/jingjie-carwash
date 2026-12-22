const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

const CURRENT_USER = 'u_demo_001'

Page({
  data: {
    tabs: [
      { label: '洗车订单', value: 'orders' },
      { label: '我的预约', value: 'bookings' },
      { label: '储值流水', value: 'balance' },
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
    bookings: [],
    logs: [],
    balanceText: '0.00',
    giftText: '0.00',
  },

  onShow() {
    // 外部入口（我的 → 预约中 / 预约成功）带过来的 tab：一次性生效并清掉，
    // 否则之后从别处进来会落到上次停留的 tab（用户反馈的「跳错 tab」）
    const app = getApp()
    const pending = app && app.globalData && app.globalData.recordsTab
    if (pending) {
      this.setData({ tab: pending })
      app.globalData.recordsTab = ''
    }
    this.loadAll()
  },

  userId() {
    return auth.userId() || CURRENT_USER
  },

  async loadAll() {
    const userId = this.userId()
    try {
      const [orders, bookings, logs, summary] = await Promise.all([
        db.listOrders(userId),
        db.listBookings(userId),
        db.listBalanceLogs(userId),
        db.getHomeSummary(userId),
      ])

      this.setData({
        orders: (orders || []).map((o) => {
          const s = util.orderStatus(o.status)
          return {
            ...o,
            statusLabel: s.label,
            statusTag: s.tag,
            priceText: util.money(o.price),
            timeText: util.formatDateTime(o.createdAt),
          }
        }),
        bookings: bookings || [],
        logs: (logs || []).map((l) => ({
          ...l,
          amountText: util.money(Math.abs(l.amount)),
          timeText: util.formatDateTime(l.time),
        })),
        balanceText: util.money(summary.balance),
        giftText: util.money(summary.giftBalance),
      })
    } catch (e) {
      util.toast(e.message || '加载失败')
    }
  },

  /** 订单筛选在本地做，避免每次切筛选都打接口 */
  filteredOrders() {
    const { orders, orderFilter } = this.data
    if (orderFilter === 'all') return orders
    if (orderFilter === 'ongoing') {
      return orders.filter((o) => o.status === 'paid' || o.status === 'in_progress' || o.status === 'unpaid')
    }
    return orders.filter((o) => o.status === orderFilter)
  },

  onTab(e) {
    this.setData({ tab: e.currentTarget.dataset.value })
  },

  onOrderFilter(e) {
    this.setData({ orderFilter: e.currentTarget.dataset.value })
  },

  goOrderDetail(e) {
    wx.navigateTo({ url: `/pages/detail/detail?id=${e.currentTarget.dataset.id}` })
  },

  onGoWash(e) {
    const id = e.currentTarget.dataset.id
    const order = this.data.orders.find((o) => o.id === id)
    if (!order) return
    if (order.status === 'paid') {
      wx.navigateTo({ url: `/pages/door/door?orderId=${id}` })
    } else {
      wx.navigateTo({ url: `/pages/wash/wash?orderId=${id}` })
    }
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

  goRecharge() {
    wx.navigateTo({ url: '/pages/recharge/recharge' })
  },
})
