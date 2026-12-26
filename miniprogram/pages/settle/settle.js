/**
 * 结束洗车结算页（2026-12-27 新增）
 *
 * 流程：洗车页点「结束洗车」→ 跳到本页（计费项目订单：起步价 + 超时费 + 附加服务）
 *   → 默认选中「储值余额支付」，也可直接切换「微信支付」
 *   → 点「确认支付并开门」→ 显示 Loading → gate.finish（先开门，门开了才结算）→ 跳订单详情
 *
 * 支付方式：
 *   - 储值余额（默认）：gate.finish 服务端直接扣款（储值→赠送→欠费）
 *   - 微信支付（两段式）：
 *       ① gate.finish(payMethod:'wxpay') 只统一下单 → 返回 { mode:'prepay', settleOrderId, payment }
 *       ② 前端 wx.requestPayment 支付成功 → gate.payConfirm 核销结算单
 *       ③ gate.finish(payMethod:'wxpay', settleOrderId, paid:true) → 开门 + 结算
 *     未配置商户号（wxpayEnabled=false）时微信支付选项不可用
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
    payWay: 'balance',
    balanceText: '0.00',
    giftText: '0.00',
    totalBalanceText: '0.00',
    balanceEnough: true,
    wxpayEnabled: false,
    canSubmit: true,
    submitting: false,
  },

  onLoad(options) {
    this.setData({
      bayId: options.bayId || '',
      orderId: options.orderId || '',
    })
    this.load()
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
      // 默认选中储值余额；余额不足时默认切微信支付（若可用）
      const balanceEnough = totalBalance >= settleFee
      const wxpayEnabled = !!c.wxpayEnabled
      let payWay = 'balance'
      if (!balanceEnough && wxpayEnabled) payWay = 'wxpay'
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
        payWay,
        wxpayEnabled,
        balanceText: util.money(c.balance || 0),
        giftText: util.money(c.giftBalance || 0),
        totalBalanceText: util.money(totalBalance),
        balanceEnough,
      }, () => this.refreshSubmit())
    } catch (e) {
      util.toast((e && e.message) || '加载失败')
    }
  },

  onPayWay(e) {
    const way = e.currentTarget.dataset.way
    if (way === 'wxpay' && !this.data.wxpayEnabled) {
      util.toast('微信支付未开通，请用储值余额')
      return
    }
    this.setData({ payWay: way }, () => this.refreshSubmit())
  },

  refreshSubmit() {
    const { payWay, balanceEnough, submitting } = this.data
    let canSubmit = !submitting
    if (payWay === 'balance' && !balanceEnough) canSubmit = false
    this.setData({ canSubmit })
  },

  async onConfirm() {
    if (this.data.submitting) return
    if (this.data.payWay === 'balance' && !this.data.balanceEnough) {
      util.toast('储值余额不足，请充值或改选微信支付')
      return
    }
    const userId = auth.userId() || 'u_demo_001'
    const payMethod = this.data.payWay
    this.setData({ submitting: true })
    this.refreshSubmit()

    wx.showLoading({ title: '正在开门并结算', mask: true })
    try {
      let r = null
      if (payMethod === 'wxpay') {
        // 第一段：服务端统一下单（不扣款、不开门、订单不动）
        const pre = await db.gateFinish(userId, this.data.bayId, { payMethod: 'wxpay' })
        wx.hideLoading()
        if (!pre || pre.mode !== 'prepay' || !pre.payment) {
          throw new Error('微信支付下单失败，请稍后重试')
        }
        // 拉起支付
        try {
          await new Promise((resolve, reject) => {
            wx.requestPayment({
              ...pre.payment,
              success: resolve,
              fail: reject,
            })
          })
        } catch (e) {
          this.setData({ submitting: false })
          this.refreshSubmit()
          util.toast('支付已取消，可重新点击「确认支付并开门」')
          return
        }
        // 支付成功：核销结算单 → 第二段「确认已付款」后开门结算
        wx.showLoading({ title: '正在开门并结算', mask: true })
        await db.gatePayConfirm(userId, this.data.bayId, pre.settleOrderId)
        r = await db.gateFinish(userId, this.data.bayId, {
          payMethod: 'wxpay',
          settleOrderId: pre.settleOrderId,
          paid: true,
        })
      } else {
        r = await db.gateFinish(userId, this.data.bayId, { payMethod: 'balance' })
      }
      wx.hideLoading()
      this.setData({ submitting: false })
      this.refreshSubmit()
      wx.vibrateShort && wx.vibrateShort({ type: 'medium' })
      wx.showToast({ title: `已开门，结算完成 ¥${util.money(r.totalPrice)}`, icon: 'none' })
      const oid = (r && r.orderId) || this.data.orderId
      setTimeout(() => {
        if (oid) wx.redirectTo({ url: `/pages/detail/detail?id=${oid}` })
        else wx.switchTab({ url: '/pages/records/records' })
      }, 900)
    } catch (e) {
      wx.hideLoading()
      this.setData({ submitting: false })
      this.refreshSubmit()
      const msg = (e && e.message) || '结算失败，请重试'
      if (e && e.errMsg && e.errMsg.indexOf('cancel') > -1) {
        util.toast('支付已取消')
        return
      }
      util.toast(msg)
    }
  },

  goBack() {
    wx.navigateBack()
  },
})
