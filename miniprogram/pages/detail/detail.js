const db = require('../../utils/db')
const util = require('../../utils/util')

const DESC = {
  unpaid: '订单已创建，等待支付',
  paid: '支付成功，请到店后由门店安排服务（预约/人工项目不能自己开门）',
  in_progress: '正在洗车中，祝您体验愉快',
  done: '本次洗车已完成，欢迎下次光临',
  cancelled: '订单已取消',
}

/** 预约订单（source=booking / 带 bookingId）：用户端只读查看，不按时间计费、不能自行动手 */
function isBookingOrderOf(order) {
  return !!(order && (order.source === 'booking' || order.bookingId))
}

/** 洗车时长文案（与收费无关，仅展示用了多久）：1 小时 5 分 / 12 分 30 秒 / 45 秒 */
function formatDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  if (h > 0) return m > 0 ? `${h} 小时 ${m} 分` : `${h} 小时`
  if (m > 0) return `${m} 分 ${r} 秒`
  return `${r} 秒`
}

Page({
  data: {
    orderId: '',
    fromAdmin: false,
    order: null,
    loading: true,
    statusLabel: '',
    statusDesc: '',
    priceText: '0.00',
    createdAtText: '',
    startedAtText: '',
    finishedAtText: '',
    // 预约服务单（2026-12-30）：只读查看 —— 预估金额 / 服务项目 / 洗车时长（不计费）
    isBookingOrder: false,
    bookingItems: [],
    durationText: '',
    // 统一结算明细（自助计时单）：起步价 + 超时费 + 附加服务 = 合计
    isGate: false,
    startFeeText: '0.00',
    timeFeeText: '0.00',
    extras: [],
    extrasAmountText: '0.00',
    totalText: '0.00',
    // 待支付（欠费）订单：已扣除部分 / 待支付部分（2026-12-30）
    isUnpaid: false,
    balancePaidText: '0.00',
    unpaidText: '0.00',
    debtInput: '',
    debtPaying: false,
  },

  onLoad(options) {
    // 兼容两种参数名：?id= 与 ?orderId=；admin=1 表示从「门店管理 → 订单核销」进入（隐藏用户端操作按钮）
    this.setData({
      orderId: options.id || options.orderId || '',
      fromAdmin: options.admin === '1',
    })
  },

  onShow() {
    this.load()
  },

  onHide() {
    this.stopDuration()
  },

  onUnload() {
    this.stopDuration()
  },

  onReload() {
    this.load()
  },

  /** 预约订单「洗车时长」计时（仅展示用时，与收费标准无关） */
  startDuration() {
    this.stopDuration()
    const o = this.data.order
    if (!o || !o.startedAt || o.status !== 'in_progress') return
    const tick = () => {
      const end = Date.now()
      this.setData({ durationText: formatDuration((end - o.startedAt) / 1000) })
    }
    tick()
    this.durationTimer = setInterval(tick, 1000)
  },

  stopDuration() {
    if (this.durationTimer) {
      clearInterval(this.durationTimer)
      this.durationTimer = null
    }
  },

  async load() {
    if (!this.data.orderId) {
      this.setData({ loading: false })
      return
    }
    this.setData({ loading: true })
    try {
      const order = await db.getOrder(this.data.orderId)
      if (!order) {
        // 刚结束洗车的单可能因同步延迟暂时取不到：稍后自动重试一次，避免误显示为空
        if (!this.retried) {
          this.retried = true
          setTimeout(() => this.load(), 600)
          return
        }
        this.setData({ order: null, loading: false })
        return
      }
      order.photos = order.photos || []
      const isGate = !!order.gateBilling
      const isBookingOrder = isBookingOrderOf(order)
      const extras = Array.isArray(order.extras) ? order.extras : []
      const extrasAmount = Number(order.extrasAmount || extras.reduce((sum, x) => sum + Number(x.amount || 0), 0))
      const startFee = Number(order.startFee != null ? order.startFee : 5)
      const timeFee = Number(order.timeFee || 0)
      const total = Number(order.totalPrice != null ? order.totalPrice : order.price || 0)
      const isUnpaid = order.status === 'unpaid'
      const balancePaid = Number(order.balanceUsed || 0) + Number(order.giftUsed || 0)
      const unpaidAmt = isUnpaid ? Number(order.debt || Math.max(0, total - balancePaid)) : 0
      // 预约服务单：展示预约/实际服务项目（名称 × 数量，金额），金额为预估（门店可能线下加项）
      const bookingItems = (Array.isArray(order.items) ? order.items : []).map((x) => {
        const qty = Number(x.qty) || 1
        const price = Number(x.price) || 0
        return {
          name: x.name || '',
          qty,
          amountText: util.money(price * qty),
        }
      })
      // 洗车时长：进行中按当前时间算（load 后由 startDuration 每秒刷新），已完成按结束时间
      let durationText = ''
      if (isBookingOrder && order.startedAt) {
        const endAt = order.status === 'in_progress' ? Date.now() : Number(order.finishedAt || Date.now())
        durationText = formatDuration((endAt - order.startedAt) / 1000)
      }
      this.setData({
        order,
        loading: false,
        statusLabel: util.orderStatus(order.status).label,
        statusDesc: DESC[order.status] || '',
        priceText: util.money(order.price),
        createdAtText: util.formatDateTime(order.createdAt),
        startedAtText: util.formatDateTime(order.startedAt),
        finishedAtText: util.formatDateTime(order.finishedAt),
        isGate,
        startFeeText: util.money(startFee),
        timeFeeText: util.money(timeFee),
        extras,
        extrasAmountText: util.money(extrasAmount),
        totalText: util.money(total),
        isUnpaid,
        balancePaidText: util.money(balancePaid),
        unpaidText: util.money(unpaidAmt),
        isBookingOrder,
        bookingItems,
        durationText,
      })
      if (isBookingOrder) this.startDuration()
      else this.stopDuration()
    } catch (e) {
      this.setData({ loading: false })
      util.toast(e.message || '加载失败')
    }
  },

  previewPhoto(e) {
    const idx = e.currentTarget.dataset.index
    const urls = this.data.order.photos.map((p) => p.tempUrl || p.fileID)
    wx.previewImage({ current: urls[idx], urls })
  },

  onPrimary() {
    const order = this.data.order
    if (!order) return
    // 只做「查看洗车」；开门只能从首页「扫码洗车」或点「工位」进入（2026-12-29）
    wx.navigateTo({ url: `/pages/wash/wash?orderId=${order.id}` })
  },

  /** 补缴金额输入（余额抵扣后不足部分，现场门店二维码实付） */
  onDebtInput(e) {
    this.setData({ debtInput: e.detail.value })
  },

  /** 去充值：余额不够时先充值再补缴 */
  goRecharge() {
    wx.navigateTo({ url: '/pages/recharge/recharge' })
  },

  /**
   * 补缴待支付订单（2026-12-30）：
   *   余额优先扣，余额不足部分填「现场实付」金额（门店二维码收款）；全额付清后订单变已完成
   */
  async onPayDebt() {
    if (!this.data.isUnpaid || this.data.debtPaying) return
    this.setData({ debtPaying: true })
    try {
      const r = await db.orderPayDebt(this.data.orderId, Number(this.data.debtInput) || 0)
      const p = (r && r.paid) || {}
      util.toast(`已补缴：余额 ¥${util.money(p.balancePaid)} + 现金 ¥${util.money(p.cashPaid)}`)
      this.setData({ debtInput: '' })
      this.load()
    } catch (e) {
      if (e && e.code === 402) {
        const go = await util.confirm(e.message || '余额不足，是否去充值？', '余额不足')
        if (go) wx.navigateTo({ url: '/pages/recharge/recharge' })
        return
      }
      util.toast((e && e.message) || '补缴失败，请稍后重试')
    } finally {
      this.setData({ debtPaying: false })
    }
  },

  async onCancel() {
    const yes = await util.confirm('取消后金额将原路退回储值余额，确定吗？', '取消订单')
    if (!yes) return
    try {
      await db.cancelOrder(this.data.orderId, '用户主动取消')
      util.toast('已取消，金额已退回')
      this.load()
    } catch (e) {
      util.toast(e.message || '取消失败')
    }
  },

  goBooking() {
    wx.navigateTo({ url: '/pages/booking/booking' })
  },

  goHome() {
    wx.switchTab({ url: '/pages/home/home' })
  },

  goWashAgain() {
    wx.navigateTo({ url: '/pages/checkout/checkout' })
  },
})
