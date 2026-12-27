/**
 * 结束洗车结算页
 *
 * 流程：洗车页点「结束洗车」→ 跳到本页（计费项目订单：起步价 + 超时费 + 附加服务）
 *   → 只有「储值余额」一种结算方式（不提供微信支付选择）
 *   → 点「确认支付」→ gate.finish（先开门，门开了才结算）→ 跳订单详情
 *
 * 余额不足：
 *   - 点「确认支付」时弹「余额不足，请充值」引导去充值页
 *   - 充值返回后在本页点「确定」即可继续开门（门先开才结算）
 *
 * 结算成功后进入订单详情，不再按「返回」回到洗车中页；
 *   - 页面销毁时若未完成结算，统一回首页，避免滑动手势退回旧的洗车页
 */
const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

Page({
  data: {
    loaded: false,
    bayId: '',
    orderId: '',
    bayName: '',
    startFeeText: '0.00',
    timeFeeText: '0.00',
    extras: [],
    extrasAmountText: '0.00',
    settleText: '0.00',
    totalText: '0.00',
    usedText: '0 分钟',
    balanceText: '0.00',
    giftText: '0.00',
    totalBalanceText: '0.00',
    balanceEnough: true,
    shortText: '0.00',
    submitting: false,
    // 余额不足弹窗
    showShortage: false,
    // 充值完成后「确定」弹窗
    showReady: false,
  },

  onLoad(options) {
    this.finished = false
    this.wasShortage = false
    this.setData({
      bayId: options.bayId || '',
      orderId: options.orderId || '',
    })
    this.load()
  },

  onShow() {
    // 从充值页返回后刷新余额：充值完成即可点「确定」继续开门
    if (this.data.loaded && this.data.bayId) this.refreshBalance()
  },

  onUnload() {
    // 未完成结算就离开（滑动返回等）：统一回首页，不回到旧的洗车中页
    if (this.data.loaded && !this.finished) {
      wx.switchTab({ url: '/pages/home/home' })
    }
  },

  async load() {
    if (!this.data.bayId) {
      util.toast('缺少工位信息')
      return
    }
    const userId = auth.userId() || 'u_demo_001'
    try {
      const c = await db.gateCheckout(userId, this.data.bayId)
      if (!c) {
        util.toast('当前没有进行中的洗车')
        return
      }
      const extras = (Array.isArray(c.extras) ? c.extras : []).map((x) =>
        Object.assign({}, x, { amountText: util.money(Number(x.amount || 0)) })
      )
      const settleFee = Number(c.settleFee != null ? c.settleFee : Number(c.timeFee || 0) + Number(c.extrasAmount || 0))
      const totalPrice = Number(c.totalPrice != null ? c.totalPrice : Number(c.startFee || 5) + settleFee)
      const sec = Number(c.usedSeconds || 0)
      const usedMin = Math.max(0, Math.ceil(sec / 60))
      const totalBalance = Number(c.totalBalance || 0)
      const balanceEnough = totalBalance >= settleFee
      const short = Math.max(0, Math.round((settleFee - totalBalance) * 100) / 100)
      this.setData({
        loaded: true,
        orderId: c.orderId || this.data.orderId || '',
        bayName: c.bayName || '当前工位',
        startFeeText: util.money(c.startFee != null ? c.startFee : 5),
        timeFeeText: util.money(c.timeFee || 0),
        extras,
        extrasAmountText: util.money(c.extrasAmount || 0),
        settleText: util.money(settleFee),
        totalText: util.money(totalPrice),
        usedText: usedMin > 0 ? `${usedMin} 分钟` : '不到 1 分钟',
        balanceText: util.money(c.balance || 0),
        giftText: util.money(c.giftBalance || 0),
        totalBalanceText: util.money(totalBalance),
        balanceEnough,
        shortText: util.money(short),
      })
    } catch (e) {
      util.toast((e && e.message) || '加载失败')
    }
  },

  /** 充值返回后刷新余额（其他字段不变）；若从余额不足去充值，回来结算完成后弹「确定」 */
  async refreshBalance() {
    const userId = auth.userId() || 'u_demo_001'
    try {
      const c = await db.gateCheckout(userId, this.data.bayId)
      if (!c) return
      const totalBalance = Number(c.totalBalance || 0)
      const settleFee = Number(c.settleFee != null ? c.settleFee : Number(c.timeFee || 0) + Number(c.extrasAmount || 0))
      const short = Math.max(0, Math.round((settleFee - totalBalance) * 100) / 100)
      const enough = totalBalance >= settleFee
      const wasShortage = this.wasShortage
      this.setData({
        balanceText: util.money(c.balance || 0),
        giftText: util.money(c.giftBalance || 0),
        totalBalanceText: util.money(totalBalance),
        balanceEnough: enough,
        shortText: util.money(short),
        // 充值到账且之前提示过余额不足：弹出「确定」让用户确认后再开门
        showReady: !!(wasShortage && enough && !this.finished),
      })
      this.wasShortage = false
    } catch (e) {
      // 刷新余额失败不影响主流程
    }
  },

  /** 余额不足弹窗 → 去充值 */
  onShortageConfirm() {
    this.wasShortage = true
    this.setData({ showShortage: false })
    wx.navigateTo({ url: '/pages/recharge/recharge' })
  },

  /** 充值完成后弹窗点「确定」：直接开门结算 */
  onReadyConfirm() {
    this.setData({ showReady: false })
    this.onConfirm()
  },

  onReadyClose() {
    this.setData({ showReady: false })
  },

  onShortageClose() {
    this.setData({ showShortage: false })
  },

  noop() {},

  async onConfirm() {
    if (this.data.submitting) return
    if (!this.data.balanceEnough) {
      // 余额不足：弹「余额不足，请充值」，充值后回到本页点「确定」再开门
      this.setData({ showShortage: true })
      return
    }
    const userId = auth.userId() || 'u_demo_001'
    this.setData({ submitting: true })

    wx.showLoading({ title: '正在开门并结算', mask: true })
    try {
      const r = await db.gateFinish(userId, this.data.bayId, { payMethod: 'balance' })
      wx.hideLoading()
      this.finished = true
      this.setData({ submitting: false })
      wx.vibrateShort && wx.vibrateShort({ type: 'medium' })
      wx.showToast({ title: `已开门，结算完成 ¥${util.money(r.totalPrice)}`, icon: 'none' })
      const oid = (r && r.orderId) || this.data.orderId
      setTimeout(() => {
        if (oid) wx.redirectTo({ url: `/pages/detail/detail?id=${oid}` })
        else wx.switchTab({ url: '/pages/home/home' })
      }, 900)
    } catch (e) {
      wx.hideLoading()
      this.setData({ submitting: false })
      const msg = (e && e.message) || '结算失败，请重试'
      if (/余额不足|还需充值/.test(msg)) {
        this.refreshBalance()
        this.setData({ showShortage: true })
        return
      }
      util.toast(msg)
    }
  },

  goBack() {
    wx.navigateBack()
  },
})
