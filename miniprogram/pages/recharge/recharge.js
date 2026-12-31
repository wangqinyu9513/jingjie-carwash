const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

/** 兜底档位：接口没返回时先用默认值（与后端 / 本地默认一致） */
const DEFAULT_PLANS = [
  { value: 100, gift: 0 },
  { value: 200, gift: 0 },
  { value: 300, gift: 0 },
  { value: 500, gift: 80 },
  { value: 1000, gift: 200 },
  { value: 2000, gift: 500 },
]

Page({
  data: {
    // 充值档位（固定金额 + 赠送金额）由「门店管理 → 充值管理」配置，只可点选、不可自定义金额
    amounts: DEFAULT_PLANS,
    amount: 500,
    balanceText: '0.00',
    giftBalanceText: '0.00',
    payText: '500.00',
    giftText: '80.00',
    totalText: '580.00',
    canSubmit: true,
    submitting: false,
  },

  onShow() {
    this.loadBalance()
    this.loadPlans()
  },

  async loadBalance() {
    const userId = auth.userId() || 'u_demo_001'
    try {
      const summary = await db.getHomeSummary(userId)
      // 记录支付前余额合计：支付成功后轮询到账，避免回调延迟时误报「到账 ¥0.00」
      this.beforeTotal = Number(summary.balance || 0) + Number(summary.giftBalance || 0)
      this.setData({
        balanceText: util.money(summary.balance),
        giftBalanceText: util.money(summary.giftBalance),
      })
    } catch (e) {
      // 余额加载失败不影响充值流程，静默处理
    }
    this.calc()
  },

  /** 支付成功后等余额到账（服务端查单核验后入账，通常 1-2 秒；最多等约 4 秒），返回到账金额（0=还没到） */
  async waitArrive(userId) {
    const before = Number(this.beforeTotal || 0)
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 700))
      try {
        const s = await db.getHomeSummary(userId)
        const nowTotal = Number(s.balance || 0) + Number(s.giftBalance || 0)
        if (nowTotal > before + 0.001) {
          this.setData({
            balanceText: util.money(s.balance),
            giftBalanceText: util.money(s.giftBalance),
          })
          return Math.round((nowTotal - before) * 100) / 100
        }
      } catch (e) {
        // 单次查询失败继续重试
      }
    }
    return 0
  },

  /** 充值档位：店主在「门店管理 → 充值管理」设置的固定金额和赠送金额 */
  async loadPlans() {
    let list = DEFAULT_PLANS
    try {
      const res = await db.getRechargePlans()
      if (Array.isArray(res) && res.length) {
        list = res
          .map((p) => ({ value: Number(p.amount), gift: Number(p.gift || 0) }))
          .filter((p) => Number.isFinite(p.value) && p.value > 0)
      }
    } catch (e) {
      // 档位加载失败：用默认档位兜底，不阻断充值
    }
    if (!list.length) list = DEFAULT_PLANS
    const cur = Number(this.data.amount)
    const has = list.some((a) => a.value === cur)
    // 默认选第一个有赠送的档位（没有赠送就选第一个），避免落到总价不对的档位
    const def = has ? cur : (list.find((a) => a.gift > 0) || list[0]).value
    this.setData({ amounts: list, amount: def }, () => this.calc())
  },

  /** 按与门店一致的规则本地预估赠送，最终以服务端返回为准 */
  calc() {
    const pay = Number(this.data.amount) || 0
    const gift = this.giftOf(pay)
    this.setData({
      payText: util.money(pay),
      giftText: util.money(gift),
      totalText: util.money(pay + gift),
      canSubmit: pay > 0 && !this.data.submitting,
    })
  },

  /** 与后端一致：取「不超过该金额的最大档位」的赠送金额 */
  giftOf(v) {
    let gift = 0
    ;(this.data.amounts || []).forEach((a) => {
      if (v >= Number(a.value)) gift = Number(a.gift || 0)
    })
    return gift
  },

  onAmount(e) {
    const value = Number(e.currentTarget.dataset.value)
    this.setData({ amount: value }, () => this.calc())
  },

  async onRecharge() {
    if (!this.data.canSubmit) {
      util.toast('请选择充值档位')
      return
    }
    const logged = await auth.requireLogin('充值需要先登录')
    if (!logged) return

    const userId = auth.userId() || 'u_demo_001'
    this.setData({ submitting: true, canSubmit: false })

    try {
      const res = await db.recharge({ userId, amount: Number(this.data.amount) })

      // 云端模式返回 payment 参数，需拉起微信支付；到账由服务端查单核验（pay-notify）后入账
      if (res && res.payment) {
        await new Promise((resolve, reject) => {
          wx.requestPayment({ ...res.payment, success: resolve, fail: reject })
        })
        wx.showLoading({ title: '确认到账中', mask: true })
        const arrived = await this.waitArrive(userId)
        wx.hideLoading()
        wx.showToast({
          title: arrived > 0 ? `充值成功，到账 ¥${util.money(arrived)}` : '支付成功，余额稍后到账，请稍后刷新',
          icon: 'none',
        })
      } else {
        // 本地演示模式 / 无支付参数：按原有逻辑提示
        wx.showToast({
          title: `到账 ¥${util.money((res && res.balance) || 0)}`,
          icon: 'none',
        })
      }
      this.setData({ submitting: false })
      setTimeout(() => wx.navigateBack(), 1000)
    } catch (e) {
      this.setData({ submitting: false })
      this.calc()
      if (e && e.errMsg && e.errMsg.indexOf('cancel') > -1) {
        util.toast('已取消支付')
        return
      }
      util.toast((e && (e.message || e.errMsg)) || '充值失败')
    }
  },
})
