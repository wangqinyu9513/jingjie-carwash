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
    order: null,
    statusLabel: '',
    statusDesc: '',
    priceText: '0.00',
    createdAtText: '',
    startedAtText: '',
    finishedAtText: '',
  },

  onLoad(options) {
    this.setData({ orderId: options.id || '' })
  },

  onShow() {
    this.load()
  },

  async load() {
    if (!this.data.orderId) return
    try {
      const order = await db.getOrder(this.data.orderId)
      if (!order) {
        this.setData({ order: null })
        return
      }
      order.photos = order.photos || []
      this.setData({
        order,
        statusLabel: util.orderStatus(order.status).label,
        statusDesc: DESC[order.status] || '',
        priceText: util.money(order.price),
        createdAtText: util.formatDateTime(order.createdAt),
        startedAtText: util.formatDateTime(order.startedAt),
        finishedAtText: util.formatDateTime(order.finishedAt),
      })
    } catch (e) {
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
    if (order.status === 'paid') {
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

  goWashAgain() {
    wx.navigateTo({ url: '/pages/checkout/checkout' })
  },
})
