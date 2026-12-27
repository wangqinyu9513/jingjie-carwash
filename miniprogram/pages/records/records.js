const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

const CURRENT_USER = 'u_demo_001'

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

      // 页头卡副标题：订单笔数 / 进行中 / 累计消费（只统计已完成），预约笔数 / 待到店
      const mappedOrders = (orders || []).map((o) => {
        const s = util.orderStatus(o.status)
        return {
          ...o,
          statusLabel: s.label,
          statusTag: s.tag,
          priceText: util.money(o.price),
          timeText: util.formatDateTime(o.createdAt),
        }
      })
      // 预约状态与洗车订单同构映射：状态标签样式对齐订单卡（已确认=ok，已取消=gray）
      const mappedBookings = (bookings || []).map((b) => ({
        ...b,
        statusLabel: b.status === 'confirmed' ? '已确认' : '已取消',
        statusTag: b.status === 'confirmed' ? 'ok' : 'gray',
      }))
      const ongoing = mappedOrders.filter(
        (o) => o.status === 'paid' || o.status === 'in_progress' || o.status === 'unpaid'
      ).length
      const spent = mappedOrders
        .filter((o) => o.status === 'done')
        .reduce((sum, o) => sum + Number(o.price || 0), 0)
      const confirmed = mappedBookings.filter((b) => b.status === 'confirmed').length

      this.setData(
        {
          orders: mappedOrders,
          bookings: mappedBookings,
          heroSubOrders: `${mappedOrders.length} 笔订单${ongoing ? ` · ${ongoing} 笔进行中` : ''} · 累计消费 ¥${util.money(spent)}`,
          heroSubBookings: `${mappedBookings.length} 个预约${confirmed ? ` · ${confirmed} 个待到店` : ''}`,
        },
        () => this.applyFilter()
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
    this.setData({ shownOrders: list })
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
})
