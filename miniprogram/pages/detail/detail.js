const db = require('../../utils/db')
const util = require('../../utils/util')

const DESC = {
  unpaid: '订单已创建，等待支付',
  paid: '支付成功，请前往工位开门',
  in_progress: '正在洗车中，祝您体验愉快',
  done: '本次洗车已完成，欢迎下次光临',
  cancelled: '订单已取消',
}

Page({
  data: {
    orderId: '',
    fromAdmin: false,
    order: null,
    loading: true,
    statusLabel: '',
    statusDesc: '',
    priceText: '0.00',
    createdAtText: '',
    startedAtText: '',
    finishedAtText: '',
    // 统一结算明细（自助计时单）：起步价 + 超时费 + 附加服务 = 合计
    isGate: false,
    startFeeText: '0.00',
    timeFeeText: '0.00',
    extras: [],
    extrasAmountText: '0.00',
    totalText: '0.00',
  },

  onLoad(options) {
    // 兼容两种参数名：?id= 与 ?orderId=；admin=1 表示从「门店管理 → 订单核销」进入（隐藏用户端操作按钮）
    this.setData({
      orderId: options.id || options.orderId || '',
      fromAdmin: options.admin === '1',
    })
  },

  onShow() {
    this.load()
  },

  onReload() {
    this.load()
  },

  async load() {
    if (!this.data.orderId) {
      this.setData({ loading: false })
      return
    }
    this.setData({ loading: true })
    try {
      const order = await db.getOrder(this.data.orderId)
      if (!order) {
        // 刚结束洗车的单可能因同步延迟暂时取不到：稍后自动重试一次，避免误显示为空
        if (!this.retried) {
          this.retried = true
          setTimeout(() => this.load(), 600)
          return
        }
        this.setData({ order: null, loading: false })
        return
      }
      order.photos = order.photos || []
      const isGate = !!order.gateBilling
      const extras = Array.isArray(order.extras) ? order.extras : []
      const extrasAmount = Number(order.extrasAmount || extras.reduce((sum, x) => sum + Number(x.amount || 0), 0))
      const startFee = Number(order.startFee != null ? order.startFee : 5)
      const timeFee = Number(order.timeFee || 0)
      const total = Number(order.totalPrice != null ? order.totalPrice : order.price || 0)
      this.setData({
        order,
        loading: false,
        statusLabel: util.orderStatus(order.status).label,
        statusDesc: DESC[order.status] || '',
        priceText: util.money(order.price),
        createdAtText: util.formatDateTime(order.createdAt),
        startedAtText: util.formatDateTime(order.startedAt),
        finishedAtText: util.formatDateTime(order.finishedAt),
        isGate,
        startFeeText: util.money(startFee),
        timeFeeText: util.money(timeFee),
        extras,
        extrasAmountText: util.money(extrasAmount),
        totalText: util.money(total),
      })
    } catch (e) {
      this.setData({ loading: false })
      util.toast(e.message || '加载失败')
    }
  },

  previewPhoto(e) {
    const idx = e.currentTarget.dataset.index
    const urls = this.data.order.photos.map((p) => p.tempUrl || p.fileID)
    wx.previewImage({ current: urls[idx], urls })
  },

  onPrimary() {
    const order = this.data.order
    if (!order) return
    if (order.status === 'paid' || order.status === 'unpaid') {
      // 无门口令：去统一开门页（扫码 / 点工位 MQTT 开门）
      wx.navigateTo({ url: `/pages/door/door?orderId=${order.id}` })
    } else {
      wx.navigateTo({ url: `/pages/wash/wash?orderId=${order.id}` })
    }
  },

  async onCancel() {
    const yes = await util.confirm('取消后金额将原路退回储值余额，确定吗？', '取消订单')
    if (!yes) return
    try {
      await db.cancelOrder(this.data.orderId, '用户主动取消')
      util.toast('已取消，金额已退回')
      this.load()
    } catch (e) {
      util.toast(e.message || '取消失败')
    }
  },

  goBooking() {
    wx.navigateTo({ url: '/pages/booking/booking' })
  },

  goHome() {
    wx.switchTab({ url: '/pages/home/home' })
  },

  goWashAgain() {
    wx.navigateTo({ url: '/pages/checkout/checkout' })
  },
})
