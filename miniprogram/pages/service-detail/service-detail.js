const db = require('../../utils/db')
const util = require('../../utils/util')

Page({
  data: {
    serviceId: '',
    service: { tags: [], features: [] },
  },

  onLoad(options) {
    this.setData({ serviceId: options.id || '' })
    this.load()
  },

  async load() {
    try {
      const catalog = await db.getCatalog()
      const service = (catalog.services || []).find((s) => s.id === this.data.serviceId)
      if (!service) {
        util.toast('服务不存在或已下架')
        setTimeout(() => wx.navigateBack(), 1200)
        return
      }
      this.setData({ service })
      wx.setNavigationBarTitle({ title: service.name })
    } catch (e) {
      util.toast(e.message || '加载失败')
    }
  },

  goCheckout() {
    wx.navigateTo({ url: `/pages/checkout/checkout?serviceId=${this.data.serviceId}` })
  },

  goBooking() {
    wx.navigateTo({ url: `/pages/booking/booking?serviceId=${this.data.serviceId}` })
  },

  onShareAppMessage() {
    const s = this.data.service
    return {
      title: `${s.name} · ¥${s.price} / ${s.unit}`,
      path: `/pages/service-detail/service-detail?id=${this.data.serviceId}`,
    }
  },
})
