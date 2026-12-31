const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

Page({
  data: {
    services: [],
    bays: [],
    idleCount: 0,
    serviceId: '',
    bayId: '',
    plates: [],
    carNo: '',
    payWay: 'balance',
    balance: 0,
    balanceText: '0.00',
    giftBalance: 0,
    giftText: '0.00',
    totalBalanceText: '0.00',
    servicePrice: 0,
    servicePriceText: '0.00',
    canSubmit: false,
    submitting: false,
    // 统一订单：已经在某工位洗车时，本页变成「追加服务」（不占新工位、不换工位）
    myBayId: '',
    myBayName: '',
    myOrderId: '',
    isAddon: false,
  },

  onLoad(options) {
    this.presetServiceId = options.serviceId || ''
    this.presetBayId = options.bayId || ''
    this.load()
  },

  onShow() {
    // 用户可能去「我的」绑定车牌后返回本页：每次显示重新拉一次车牌
    if (this.inited) this.loadPlates()
  },

  /** 只刷新车牌列表：未选过车牌时默认选用户默认车牌 */
  async loadPlates() {
    try {
      const userId = auth.userId() || 'u_demo_001'
      const profile = await db.getProfile(userId)
      const plates = (profile && profile.plates) || []
      const current = this.data.carNo
      const carNo = current && plates.indexOf(current) >= 0
        ? current
        : (profile && profile.carNo) || plates[0] || ''
      this.setData({ plates, carNo }, () => this.refreshSubmitState())
    } catch (e) {
      // 车牌加载失败不打断下单页其余内容
    }
  },

  async load() {
    const userId = auth.userId() || 'u_demo_001'
    try {
      const [catalog, summary, profile] = await Promise.all([
        db.getCatalog(),
        db.getHomeSummary(userId),
        db.getProfile(userId),
      ])
      const services = catalog.services || []
      const bays = catalog.bays || []
      const plates = (profile && profile.plates) || []

      const firstIdle = bays.find((b) => b.status === 'idle')
      const preselected = services.find((s) => s.id === this.presetServiceId)
      // 统一订单：本人已在某工位洗车（myBayId）→ 本页只做「追加服务」到该订单，不能再选/占别的工位
      const myBay = bays.find((b) => b.myBayId) || null
      const running = summary && summary.runningOrder && summary.runningOrder.status === 'in_progress' ? summary.runningOrder : null
      // 扫工位码进来时预选该工位（若已被占用则回退到第一个空闲工位并提示）
      const presetBay = bays.find((b) => b.id === this.presetBayId && b.status === 'idle')
      if (this.presetBayId && !presetBay && !myBay) {
        util.toast('该工位刚被占用，已为你选择其他空闲工位')
      }
      const bayId = myBay ? myBay.id : presetBay ? presetBay.id : firstIdle ? firstIdle.id : ''

      this.setData(
        {
          services,
          bays,
          idleCount: bays.filter((b) => b.status === 'idle').length,
          balance: summary.balance,
          balanceText: util.money(summary.balance),
          giftBalance: Number(summary.giftBalance || 0),
          giftText: util.money(summary.giftBalance),
          totalBalance: Number(summary.totalBalance || (Number(summary.balance || 0) + Number(summary.giftBalance || 0))),
          totalBalanceText: util.money(summary.totalBalance || (Number(summary.balance || 0) + Number(summary.giftBalance || 0))),
          plates,
          carNo: (profile && profile.carNo) || plates[0] || '',
          serviceId: preselected ? preselected.id : services[0] ? services[0].id : '',
          servicePrice: preselected ? preselected.price : services[0] ? services[0].price : 0,
          servicePriceText: util.money(preselected ? preselected.price : services[0] ? services[0].price : 0),
          bayId,
          myBayId: myBay ? myBay.id : '',
          myBayName: myBay ? (myBay.name || '') : '',
          myOrderId: (running && running.id) || '',
          isAddon: !!myBay,
        },
        () => {
          this.inited = true
          this.refreshSubmitState()
        }
      )
    } catch (e) {
      util.toast(e.message || '加载失败')
    }
  },

  refreshSubmitState() {
    const { serviceId, bayId, carNo, submitting, isAddon } = this.data
    if (isAddon) {
      // 追加服务：不需要工位和车牌，只需要选服务
      this.setData({ canSubmit: !!serviceId && !submitting })
      return
    }
    this.setData({ canSubmit: !!serviceId && !!bayId && carNo.length >= 5 && !submitting })
  },

  onService(e) {
    const id = e.currentTarget.dataset.id
    const svc = this.data.services.find((s) => s.id === id)
    if (!svc) return
    this.setData(
      {
        serviceId: id,
        servicePrice: svc.price,
        servicePriceText: util.money(svc.price),
      },
      () => this.refreshSubmitState()
    )
  },

  onBay(e) {
    if (this.data.isAddon) {
      // 已在洗车中：只能追加到当前工位订单，不能换工位（一人一工位）
      if (e.currentTarget.dataset.id !== this.data.myBayId) {
        util.toast(`你正在「${this.data.myBayName || '当前工位'}」洗车中，同一时间只能开一个门`)
      }
      return
    }
    const { id, status } = e.currentTarget.dataset
    if (status !== 'idle') {
      util.toast('该工位正在使用中')
      return
    }
    this.setData({ bayId: id }, () => this.refreshSubmitState())
  },

  /** 选择已绑定的车牌 */
  onPlate(e) {
    this.setData({ carNo: e.currentTarget.dataset.plate }, () => this.refreshSubmitState())
  },

  /** 未绑定车牌：去「我的」绑定 */
  goProfile() {
    wx.switchTab({ url: '/pages/profile/profile' })
  },

  onPayWay(e) {
    this.setData({ payWay: e.currentTarget.dataset.way })
  },

  async onSubmit() {
    if (this.data.isAddon) {
      return this.onSubmitAddon()
    }
    if (!this.data.plates.length) {
      util.toast('请先在「我的」绑定车牌')
      return
    }
    if (!this.data.canSubmit) {
      util.toast('请先选择服务、工位和车牌')
      return
    }
    if (this.data.payWay === 'balance' && this.data.totalBalance < this.data.servicePrice) {
      const go = await util.confirm(
        `储值余额不足，还需 ¥${util.money(this.data.servicePrice - this.data.totalBalance)}。是否去充值？`,
        '余额不足'
      )
      if (go) wx.navigateTo({ url: '/pages/recharge/recharge' })
      return
    }

    const logged = await auth.requireLogin('下单需要先登录')
    if (!logged) return

    const userId = auth.userId() || 'u_demo_001'
    this.setData({ submitting: true })

    try {
      const order = await db.createOrder({
        userId,
        serviceId: this.data.serviceId,
        bayId: this.data.bayId,
        carNo: this.data.carNo,
        payMethod: this.data.payWay,
      })

      if (this.data.payWay === 'wxpay') {
        // ⚠️ cloud 模式下，createOrder 返回 payment 参数，这里统一走支付拉起
        try {
          await this.payIfNeeded(order)
        } catch (payErr) {
          const msg = (payErr && (payErr.errMsg || payErr.message)) || ''
          // 用户取消支付：订单保持待支付，不跳转
          if (/cancel/i.test(msg)) {
            util.toast('已取消支付，订单暂未支付')
            this.setData({ submitting: false })
            return
          }
          throw payErr
        }
        // 2026-12-31：支付成功后等服务端查单确认（pay-notify 核验后把订单置为 paid），再进入下一步
        wx.showLoading({ title: '确认支付结果', mask: true })
        const paid = await this.waitOrderPaid(order._id || order.id)
        wx.hideLoading()
        if (!paid) {
          util.toast('支付结果确认中，请稍后在「我的订单」查看订单状态')
          this.setData({ submitting: false })
          return
        }
      }

      // 无门口令：下单后进入工位开门（扫码 / 点工位统一走 gate 流程）
      wx.showToast({ title: this.data.payWay === 'wxpay' ? '支付成功' : '下单成功', icon: 'success' })
      setTimeout(() => {
        wx.redirectTo({ url: `/pages/gate/gate?bay=${order.bayId || this.data.bayId}` })
      }, 700)
    } catch (e) {
      util.toast(e.message || '下单失败')
      this.setData({ submitting: false })
    }
  },

  /** 追加服务：把所选服务加到进行中的洗车订单（立即扣款，结束时统一结算） */
  async onSubmitAddon() {
    if (this.data.submitting) return
    if (!this.data.serviceId) {
      util.toast('请先选择要追加的服务')
      return
    }
    const svc = this.data.services.find((s) => s.id === this.data.serviceId)
    const yes = await util.confirm(
      `把「${svc ? svc.name : '所选服务'}」¥${util.money(this.data.servicePrice)} 追加到当前洗车订单？费用立即从储值余额扣除，结束洗车时统一结算。`,
      '追加服务'
    )
    if (!yes) return
    const logged = await auth.requireLogin('追加服务需要先登录')
    if (!logged) return
    this.setData({ submitting: true })
    try {
      const r = await db.addOrderItem({
        userId: auth.userId() || 'u_demo_001',
        serviceId: this.data.serviceId,
        qty: 1,
      })
      this.setData({ submitting: false })
      wx.showToast({ title: `已追加，合计 ¥${util.money(r.totalPrice)}`, icon: 'none' })
      setTimeout(() => {
        if (this.data.myOrderId) wx.redirectTo({ url: `/pages/wash/wash?orderId=${this.data.myOrderId}` })
        else wx.navigateBack()
      }, 800)
    } catch (e) {
      this.setData({ submitting: false })
      util.toast((e && e.message) || '追加失败')
    }
  },

  /** 轮询订单是否已被服务端确认支付（微信支付回调/查单有 1-2 秒延迟；最多等约 4 秒） */
  async waitOrderPaid(orderId) {
    if (!orderId) return false
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 700))
      try {
        const o = await db.getOrder(orderId)
        if (o && (o.status === 'paid' || o.status === 'in_progress' || o.status === 'done')) return true
      } catch (e) {
        // 单次查询失败继续重试
      }
    }
    return false
  },

  /**
   * 微信支付拉起。
   * ⚠️ 支付参数必须由服务端（云函数）调用微信支付统一下单接口生成，
   * 前端只负责拉起，绝不参与签名（对应错误对照 E-04）。
   * 本地模式没有商户号，这里给出明确提示而不是静默失败。
   */
  payIfNeeded(order) {
    // 服务端未返回支付参数时不再伪造成功，直接提示并中止
    if (!order.payment) {
      return Promise.reject(new Error('支付参数缺失，请改用储值余额支付'))
    }
    return new Promise((resolve, reject) => {
      wx.requestPayment({
        ...order.payment,
        success: resolve,
        fail: reject,
      })
    })
  },
})
