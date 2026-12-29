const db = require('../../../utils/db')
const staff = require('../../../utils/staff')
const util = require('../../../utils/util')

const TABS = [
  { label: '全部', value: 'all' },
  { label: '待开始', value: 'paid' },
  { label: '洗车中', value: 'in_progress' },
  { label: '已完成', value: 'done' },
  { label: '待支付', value: 'unpaid' },
  { label: '已取消', value: 'cancelled' },
]

const PAY_MAP = {
  balance: '储值余额',
  wxpay: '微信支付',
}

Page({
  data: {
    ready: false,
    tabs: TABS,
    status: 'all',
    keyword: '',
    list: [],
    stats: { count: 0, amountText: '0.00' },
    refund: null,
  },

  async onLoad(query) {
    const allowed = await staff.guard()
    if (!allowed) return

    this.setData({
      ready: true,
      status: (query && query.status) || 'all',
      keyword: (query && query.keyword) || '',
    })
    this.load()
  },

  onShow() {
    if (this.data.ready && this.loadedOnce) this.load()
  },

  async load() {
    try {
      const res = await db.adminOrders({
        status: this.data.status,
        keyword: this.data.keyword,
      })
      this.loadedOnce = true

      const list = (res.list || []).map((o) => {
        const st = util.orderStatus(o.status)
        return Object.assign({}, o, {
          priceText: util.money(o.price),
          statusText: o.refunded ? '已退款' : st.label,
          tagClass: o.refunded ? 'warn' : st.tag,
          timeText: util.formatDateTime(o.createdAt),
          payText: PAY_MAP[o.payMethod] || '储值余额',
        })
      })

      this.setData({
        list,
        stats: {
          count: (res.stats && res.stats.count) || 0,
          amountText: util.money(res.stats && res.stats.amount),
        },
      })
    } catch (e) {
      util.toast(e.message || '加载失败')
    }
  },

  onKeywordInput(e) {
    this.setData({ keyword: e.detail.value })
  },

  onSearch() {
    this.load()
  },

  onClear() {
    this.setData({ keyword: '' }, () => this.load())
  },

  onTab(e) {
    const value = e.currentTarget.dataset.value
    if (value === this.data.status) return
    this.setData({ status: value }, () => this.load())
  },

  /** 店员核销：把洗车中/待开始的订单标记完成并释放工位 */
  async onFinish(e) {
    const { id, car } = e.currentTarget.dataset
    const yes = await util.confirm(`确认 ${car || '该车辆'} 的洗车已完成？工位将被释放。`, '完成洗车')
    if (!yes) return
    try {
      await db.finishOrder(id)
      util.toast('已完成，工位已释放')
      this.load()
    } catch (err) {
      util.toast(err.message || '操作失败')
    }
  },

  /**
   * 退款弹层（2026-12-28：老板要求填写退款金额 + 原因）
   * 金额默认带出订单全额，可改（0 < 金额 ≤ 订单金额），原因必填
   */
  onRefund(e) {
    const { id, car, price, service, status } = e.currentTarget.dataset
    const max = Math.round(Number(price) * 100) / 100
    if (!id || !(max > 0)) {
      util.toast('订单金额异常，无法退款')
      return
    }
    this.setData({
      refund: {
        id,
        car: car || '',
        serviceName: service || '',
        status: status || '',
        max,
        maxText: util.money(max),
        priceText: util.money(max),
        amount: util.money(max),
        reason: '',
        submitDisabled: true,
      },
    })
  },

  closeRefund() {
    this.setData({ refund: null })
  },

  /** 金额 / 原因变化后统一算一次「能不能提交」 */
  refreshRefund(next) {
    const r = Object.assign({}, this.data.refund, next || {})
    if (!r) return
    const amount = Number(String(r.amount || '').trim())
    const reason = String(r.reason || '').trim()
    r.submitDisabled = !(amount > 0 && amount <= r.max + 0.001 && reason.length >= 2)
    this.setData({ refund: r })
  },

  onRefundAmount(e) {
    this.refreshRefund({ amount: e.detail.value })
  },

  onRefundReason(e) {
    this.refreshRefund({ reason: e.detail.value })
  },

  onRefundAll() {
    this.refreshRefund({ amount: util.money(this.data.refund.max) })
  },

  async onRefundSubmit() {
    const r = this.data.refund
    if (!r || this.refunding) return
    const amount = Math.round(Number(String(r.amount || '').trim()) * 100) / 100
    const reason = String(r.reason || '').trim()
    if (!(amount > 0)) {
      util.toast('请输入正确的退款金额')
      return
    }
    if (amount > r.max + 0.001) {
      util.toast(`退款金额不能超过 ¥${r.maxText}`)
      return
    }
    if (reason.length < 2) {
      util.toast('请填写退款原因')
      return
    }
    const partial = Math.abs(amount - r.max) > 0.001
    const yes = await util.confirm(
      `确认退款 ¥${util.money(amount)}（${partial ? '部分退款' : '全额退款'}）？\n原因：${reason}`,
      '确认退款'
    )
    if (!yes) return
    this.refunding = true
    try {
      const ret = await db.refundOrder(r.id, reason, amount)
      util.toast(`已退款 ¥${util.money(ret.refundAmount != null ? ret.refundAmount : amount)}`)
      this.setData({ refund: null })
      this.load()
    } catch (err) {
      util.toast(err.message || '退款失败')
    } finally {
      this.refunding = false
    }
  },

  noop() {},

  onDetail(e) {
    const id = e.currentTarget.dataset.id
    // admin=1：详情页只查看，不显示用户端的开门/取消按钮
    wx.navigateTo({ url: `/pages/detail/detail?id=${id}&admin=1` })
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },
})
