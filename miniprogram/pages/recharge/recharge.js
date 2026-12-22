const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

const AMOUNTS = [
  { value: 100, gift: 0 },
  { value: 200, gift: 0 },
  { value: 500, gift: 80 },
  { value: 1000, gift: 200 },
  { value: 2000, gift: 500 },
  { value: 300, gift: 0 },
]

Page({
  data: {
    amounts: AMOUNTS,
    amount: 500,
    customAmount: '',
    balanceText: '0.00',
    giftText: '0.00',
    payText: '500.00',
    giftText: '80.00',
    totalText: '580.00',
    canSubmit: true,
    submitting: false,
  },

  onShow() {
    this.loadBalance()
  },

  async loadBalance() {
    const userId = auth.userId() || 'u_demo_001'
    try {
      const summary = await db.getHomeSummary(userId)
      this.setData({
        balanceText: util.money(summary.balance),
        giftText: util.money(summary.giftBalance),
      })
    } catch (e) {
      // 余额加载失败不影响充值流程，静默处理
    }
    this.calc()
  },

  /** 按与门店一致的规则本地预估赠送，最终以服务端返回为准 */
  calc() {
    const pay = Number(this.data.amount) || 0
    const gift = this.giftOf(pay)
    this.setData({
      payText: util.money(pay),
      giftText: util.money(gift),
      totalText: util.money(pay + gift),
      canSubmit: pay >= 10 && !this.data.submitting,
    })
  },

  giftOf(v) {
    if (v >= 2000) return 500
    if (v >= 1000) return 200
    if (v >= 500) return 80
    return 0
  },

  onAmount(e) {
    const value = Number(e.currentTarget.dataset.value)
    this.setData({ amount: value, customAmount: '' }, () => this.calc())
  },

  onCustom(e) {
    const raw = e.detail.value || ''
    const value = Number(raw) || 0
    this.setData({ customAmount: raw, amount: value }, () => this.calc())
  },

  async onRecharge() {
    if (!this.data.canSubmit) {
      util.toast('单次充值最低 10 元')
      return
    }
    const logged = await auth.requireLogin('充值需要先登录')
    if (!logged) return

    const userId = auth.userId() || 'u_demo_001'
    this.setData({ submitting: true, canSubmit: false })

    try {
      const res = await db.recharge({ userId, amount: Number(this.data.amount) })

      // 云端模式返回 payment 参数，需拉起微信支付，支付结果以服务端回调为准
      if (res && res.payment) {
        await new Promise((resolve, reject) => {
          wx.requestPayment({ ...res.payment, success: resolve, fail: reject })
        })
      }

      wx.showToast({
        title: `到账 ¥${util.money((res && res.balance) || 0)}`,
        icon: 'none',
      })
      this.setData({ submitting: false })
      setTimeout(() => wx.navigateBack(), 1000)
    } catch (e) {
      this.setData({ submitting: false })
      this.calc()
      if (e && e.errMsg && e.errMsg.indexOf('cancel') > -1) {
        util.toast('已取消支付')
        return
      }
      util.toast(e.message || '充值失败')
    }
  },
})
