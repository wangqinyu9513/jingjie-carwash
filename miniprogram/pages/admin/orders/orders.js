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

  /** 退款：必须填原因，且不可重复退 */
  onRefund(e) {
    const { id, car, price, status } = e.currentTarget.dataset
    const isDone = status === 'done'
    wx.showModal({
      title: `退款 ¥${price}`,
      editable: true,
      placeholderText: '填写退款原因，例如：设备故障、重复支付',
      confirmText: '确认退款',
      confirmColor: '#DC2626',
      content: isDone ? '该订单已完成，退款后仍保留完成记录，仅退回款项。' : '',
      success: async (res) => {
        if (!res.confirm) return
        const reason = (res.content || '').trim()
        if (reason.length < 2) {
          util.toast('请填写退款原因')
          return
        }
        try {
          const r = await db.refundOrder(id, reason)
          util.toast(`已退款至${r.refundChannel || '原支付方式'}`)
          this.load()
        } catch (err) {
          util.toast(err.message || '退款失败')
        }
      },
    })
  },

  onDetail(e) {
    const id = e.currentTarget.dataset.id
    wx.navigateTo({ url: `/pages/detail/detail?id=${id}` })
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },
})
