/**
 * 旧「开门口令」页（已统一改造）：
 *   设备是扫码即开门、没有门禁键盘，本页不再显示 4 位口令；
 *   订单状态允许时，直接跳转统一的扫码开门页（/pages/gate/gate?bay=<工位>），由 MQTT 下发开门。
 */
const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

Page({
  data: {
    orderId: '',
    order: {},
    bayId: '',
    bayName: '',
    statusText: '正在读取订单…',
    canGo: false,
    inProgress: false,
  },

  onLoad(options) {
    this.setData({ orderId: options.orderId || '' })
    this.load()
  },

  async load() {
    if (!this.data.orderId) {
      util.toast('订单不存在')
      return
    }
    try {
      const order = await db.getOrder(this.data.orderId)
      if (!order) {
        this.setData({ statusText: '订单不存在' })
        return
      }
      const status = order.status
      if (status === 'in_progress') {
        this.setData({ order, bayId: order.bayId || '', bayName: order.bayName || '', inProgress: true, canGo: false, statusText: '洗车进行中，请在洗车页开门' })
        return
      }
      const canGo = (status === 'paid' || status === 'unpaid') && !!order.bayId
      this.setData({
        order,
        bayId: order.bayId || '',
        bayName: order.bayName || '',
        canGo,
        statusText:
          status === 'paid' || status === 'unpaid'
            ? '请回到首页，点「扫码洗车」或点「工位」开门（其他入口不能开门）'
            : status === 'done'
            ? '订单已完成'
            : '订单已取消',
      })
    } catch (e) {
      this.setData({ statusText: (e && e.message) || '订单加载失败' })
    }
  },

  /** 开门入口已收敛到首页（扫码洗车 / 点工位）：本页只引导回首页 */
  goHome() {
    wx.switchTab({ url: '/pages/home/home' })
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
