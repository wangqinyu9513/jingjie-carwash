const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

Page({
  data: {
    orderId: '',
    order: {},
    priceText: '0.00',
    code: '',
    opened: false,
    expireText: 30,
  },

  onLoad(options) {
    this.setData({ orderId: options.orderId || '' })
    this.load()
  },

  onUnload() {
    this.stopExpireTimer()
  },

  async load() {
    if (!this.data.orderId) {
      util.toast('订单不存在')
      return
    }
    try {
      const order = await db.getOrder(this.data.orderId)
      if (!order) {
        util.toast('订单不存在')
        return
      }
      this.setData({
        order,
        priceText: util.money(order.price),
      })
    } catch (e) {
      util.toast(e.message || '订单加载失败')
    }
  },

  /** 开门：获取口令并启动 30 秒倒计时 */
  async onOpen() {
    const logged = await auth.requireLogin('开门需要先登录')
    if (!logged) return

    wx.showLoading({ title: '下发开门指令', mask: true })
    try {
      const res = await db.openDoor({ orderId: this.data.orderId })
      wx.hideLoading()
      this.setData({
        opened: true,
        code: res.code,
        expireText: res.expiresIn || 30,
      })
      wx.vibrateShort && wx.vibrateShort({ type: 'medium' })
      this.startExpireTimer()
      this.load()
    } catch (e) {
      wx.hideLoading()
      util.toast(e.message || '开门失败，请稍后重试')
    }
  },

  startExpireTimer() {
    this.stopExpireTimer()
    this.expireTimer = setInterval(() => {
      const left = this.data.expireText - 1
      if (left <= 0) {
        this.stopExpireTimer()
        this.setData({ expireText: 0, opened: false, code: '' })
        util.toast('口令已失效，请重新获取')
        return
      }
      this.setData({ expireText: left })
    }, 1000)
  },

  stopExpireTimer() {
    if (this.expireTimer) {
      clearInterval(this.expireTimer)
      this.expireTimer = null
    }
  },

  goWash() {
    wx.redirectTo({ url: `/pages/wash/wash?orderId=${this.data.orderId}` })
  },

  async onCancel() {
    const yes = await util.confirm('取消后金额将原路退回储值余额，确定吗？', '取消订单')
    if (!yes) return
    try {
      await db.cancelOrder(this.data.orderId, '开门前取消')
      util.toast('已取消，金额已退回')
      setTimeout(() => wx.navigateBack(), 800)
    } catch (e) {
      util.toast(e.message || '取消失败')
    }
  },
})
