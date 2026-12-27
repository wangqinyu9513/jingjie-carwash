const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

const CURRENT_USER = 'u_demo_001'

/** 流水 → 展示字段（与钱包明细页一致） */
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
    totalText: '0.00',
    logs: [],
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
      const total =
        summary.totalBalance != null
          ? summary.totalBalance
          : Number(summary.balance || 0) + Number(summary.giftBalance || 0)
      this.setData({
        balanceText: util.money(summary.balance),
        giftText: util.money(summary.giftBalance),
        totalText: util.money(total),
        // 钱包页只预览最近 3 条，完整流水走右上角「明细」
        logs: (logs || []).slice(0, 3).map(mapLog),
      })
    } catch (e) {
      util.toast(e.message || '加载失败')
    }
  },

  /** 右上角「明细」：进入完整流水明细页 */
  goLogs() {
    wx.navigateTo({ url: '/pages/wallet-logs/wallet-logs' })
  },

  goRecharge() {
    wx.navigateTo({ url: '/pages/recharge/recharge' })
  },

  /** 流水点击：关联了订单 → 跳订单详情；充值/调整流水 → 弹窗说明 */
  onLogTap(e) {
    const id = e.currentTarget.dataset.id
    const log = this.data.logs.find((l) => l.id === id)
    if (!log) return
    if (log.orderId) {
      wx.navigateTo({ url: `/pages/detail/detail?id=${log.orderId}` })
      return
    }
    wx.showModal({
      title: log.title,
      content: `金额：${log.amount > 0 ? '+' : '-'}¥${log.amountText}\n时间：${log.timeText}\n本笔流水未关联洗车订单`,
      showCancel: false,
      confirmText: '知道了',
      confirmColor: '#4C2E1B',
    })
  },
})
