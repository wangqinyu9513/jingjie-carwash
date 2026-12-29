const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

const CURRENT_USER = 'u_demo_001'

const TYPE_LABEL = {
  consume: '洗车消费',
  refund: '退款',
  recharge: '储值充值',
  recharge_pending: '储值充值（待支付）',
  adjust: '门店调整',
}

/** 流水 → 展示字段（与钱包页一致） */
function mapLog(l) {
  return {
    ...l,
    amountText: util.money(Math.abs(l.amount)),
    timeText: util.formatDateTime(l.time),
    orderTip: l.orderId ? ' · 关联订单' : '',
  }
}

Page({
  data: {
    balanceText: '0.00',
    giftText: '0.00',
    logs: [],
    loaded: false,
  },

  onShow() {
    this.load()
  },

  userId() {
    return auth.userId() || CURRENT_USER
  },

  async load() {
    const userId = this.userId()
    try {
      const [summary, logs] = await Promise.all([
        db.getHomeSummary(userId),
        db.listBalanceLogs(userId),
      ])
      this.setData({
        balanceText: util.money(summary.balance),
        giftText: util.money(summary.giftBalance),
        logs: (logs || []).map(mapLog),
        loaded: true,
      })
    } catch (e) {
      this.setData({ loaded: true })
      util.toast(e.message || '加载失败')
    }
  },

  /** 点流水：关联了订单 → 对应订单详情；充值/调整流水 → 弹窗说明 */
  onLogTap(e) {
    const id = e.currentTarget.dataset.id
    const log = this.data.logs.find((l) => l.id === id)
    if (!log) return
    if (log.orderId) {
      wx.navigateTo({ url: `/pages/detail/detail?id=${log.orderId}` })
      return
    }
    const typeText = TYPE_LABEL[log.type] || '余额变动'
    wx.showModal({
      title: log.title,
      content: `金额：${log.amount > 0 ? '+' : '-'}¥${log.amountText}\n时间：${log.timeText}\n类型：${typeText}\n本笔流水未关联洗车订单`,
      showCancel: false,
      confirmText: '知道了',
      confirmColor: '#79933D',
    })
  },
})
