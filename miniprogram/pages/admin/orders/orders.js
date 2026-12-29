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
    // 完成订单弹层（2026-12-30）：选本次服务项目（目录 + 自定义加项）并结算
    finish: null,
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
        // 自助计时进行中：要回洗车页结束洗车（开回原门 + 按分钟计费），不能在订单页直接完成
        const gateRunning = !!o.gateBilling && o.status === 'in_progress'
        const canFinish = (o.status === 'paid' || o.status === 'in_progress') && !gateRunning
        return Object.assign({}, o, {
          priceText: util.money(o.price),
          statusText: o.refunded ? '已退款' : st.label,
          tagClass: o.refunded ? 'warn' : st.tag,
          timeText: util.formatDateTime(o.createdAt),
          payText: PAY_MAP[o.payMethod] || '储值余额',
          // 完成按钮：预约服务单 / 人工服务单可点（弹层选项目结算）；自助计时进行中不显示
          canFinish,
          gateRunning,
          isBookingOrder: !!(o.source === 'booking' || o.bookingId),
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

  /** 店员完成订单（2026-12-30）：先弹出「本次服务项目」选择（目录项目 + 自定义加项），确认后按项目结算 */
  onFinish(e) {
    const { id } = e.currentTarget.dataset
    const order = this.data.list.find((x) => x.id === id)
    if (!order) return
    // 自助计时单（gateBilling 进行中）必须走洗车页结束洗车结算（开回原门 + 按分钟计费）
    if (order.gateBilling && order.status === 'in_progress') {
      util.toast('自助洗车订单请在洗车页结束洗车并结算')
      return
    }
    this.buildFinishForm(order)
  },

  /** 服务分类归一化：moto=摩托车服务 / other=其他服务 / car=汽车服务(含自助/人工) */
  normCategory(raw) {
    const c = String(raw || '').toLowerCase()
    if (c === 'moto' || c === 'motorcycle') return 'moto'
    if (c === 'other' || c === 'addon') return 'other'
    if (c === 'car' || c === 'self' || c === 'manual') return 'car'
    return ''
  },

  /** 推断订单所属服务分类（用于展示该分类的服务项目列表） */
  inferOrderCategory(order) {
    if (!order) return 'car'
    if (order.category) return this.normCategory(order.category) || 'car'
    const items = Array.isArray(order.items) ? order.items : []
    for (const it of items) {
      if (it && it.category) {
        const c = this.normCategory(it.category)
        if (c) return c
      }
    }
    if (this._services && order.serviceId) {
      const svc = this._services.find((s) => (s.id || s._id) === order.serviceId)
      if (svc) {
        const c = this.normCategory(svc.category)
        if (c) return c
      }
    }
    return 'car'
  },

  /** 拉取该分类下的全部服务项目（完成弹层可选清单） */
  async loadFinishCatalog(order) {
    if (!this._services) {
      try {
        const res = await db.getCatalog()
        this._services = (res.services || []).filter((s) => !s.deleted && s.status !== 'off')
      } catch (err) {
        this._services = []
      }
    }
    const cat = this.inferOrderCategory(order)
    const norm = (raw) => this.normCategory(raw)
    const list = (this._services || [])
      .filter((s) => norm(s.category) === cat)
      .map((s) => ({
        serviceId: s.id || s._id,
        name: s.name,
        price: Number(s.price) || 0,
        duration: Number(s.duration) || 0,
      }))
    return { category: cat, list }
  },

  buildFinishForm(order) {
    const items = (Array.isArray(order.items) && order.items.length
      ? order.items
      : [{ serviceId: order.serviceId || '', name: order.serviceName || '', price: Number(order.price) || 0, qty: 1 }]
    ).map((x) => ({
      serviceId: x.serviceId || '',
      name: x.name || '',
      price: Number(x.price) || 0,
      qty: Number(x.qty) || 1,
    }))
    const total = items.reduce((s, x) => s + x.price * x.qty, 0)
    this.setData({
      finish: {
        id: order.id,
        bookingId: order.bookingId || '',
        serviceName: order.serviceName || '',
        category: this.inferOrderCategory(order),
        items,
        // 自定义项目（线下加项）：可添加多个，按填写的名称与金额计费
        customs: [],
        customName: '',
        customAmount: '',
        amount: Math.round(total * 100) / 100,
        amountText: util.money(total),
        cash: '',
        need: util.money(total),
        catalog: [],
      },
    })
    this.loadFinishCatalog(order).then(({ category, list }) => {
      const f = this.data.finish
      if (!f || f.id !== order.id) return
      const picked = {}
      ;(f.items || []).forEach((x) => {
        if (x.serviceId) picked[x.serviceId] = (picked[x.serviceId] || 0) + (Number(x.qty) || 1)
      })
      const merged = list.map((s) => Object.assign({}, s, { qtySelected: picked[s.serviceId] || 0 }))
      ;(f.items || []).forEach((x) => {
        if (x.serviceId && !merged.some((m) => m.serviceId === x.serviceId)) {
          merged.push({ serviceId: x.serviceId, name: x.name, price: Number(x.price) || 0, qtySelected: Number(x.qty) || 1, retired: true })
        }
      })
      this.setData({ 'finish.category': category || f.category, 'finish.catalog': merged })
      this.recalcFinish()
    })
  },

  /** 弹层里点 + / − 增减某个服务项目的数量 */
  onFinishQty(e) {
    const { id, delta } = e.currentTarget.dataset
    const f = this.data.finish
    if (!f || !f.catalog) return
    const step = Number(delta) || 0
    const catalog = f.catalog.map((s) => {
      if (s.serviceId !== id) return s
      const cur = Number(s.qtySelected) || 0
      return Object.assign({}, s, { qtySelected: Math.max(0, Math.min(20, cur + step)) })
    })
    this.setData({ 'finish.catalog': catalog })
    this.recalcFinish()
  },

  /** 汇总弹层合计：服务目录选中项（含数量）+ 自定义项目 */
  recalcFinish() {
    const f = this.data.finish
    if (!f) return
    const source = f.catalog && f.catalog.length ? f.catalog : (f.items || [])
    const items = source
      .filter((s) => (f.catalog && f.catalog.length ? s.qtySelected > 0 : true))
      .map((s) => ({
        serviceId: s.serviceId,
        name: s.name,
        price: Number(s.price) || 0,
        qty: f.catalog && f.catalog.length ? Number(s.qtySelected) || 0 : Number(s.qty) || 1,
      }))
    const customTotal = (f.customs || []).reduce((sum, c) => sum + Number(c.amount || 0), 0)
    const total = items.reduce((sum, x) => sum + x.price * x.qty, 0) + customTotal
    this.setData({
      'finish.items': items,
      'finish.amount': Math.round(total * 100) / 100,
      'finish.amountText': util.money(total),
      'finish.need': util.money(total),
    })
  },

  onCustomName(e) {
    this.setData({ 'finish.customName': e.detail.value })
  },

  onCustomAmount(e) {
    this.setData({ 'finish.customAmount': e.detail.value })
  },

  /** 添加自定义服务项目（线下加项，可添加多个）：名称 + 金额 */
  onAddCustom() {
    const f = this.data.finish
    if (!f) return
    const name = String(f.customName || '').trim()
    const amount = Math.round((Number(f.customAmount) || 0) * 100) / 100
    if (!name) {
      util.toast('请填写项目名称')
      return
    }
    if (!(amount > 0)) {
      util.toast('请填写大于 0 的金额')
      return
    }
    if ((f.customs || []).length >= 20) {
      util.toast('自定义项目最多 20 个')
      return
    }
    const customs = (f.customs || []).concat([{ name: name.slice(0, 40), amount, amountText: util.money(amount) }])
    this.setData({ 'finish.customs': customs, 'finish.customName': '', 'finish.customAmount': '' })
    this.recalcFinish()
  },

  onRemoveCustom(e) {
    const idx = Number(e.currentTarget.dataset.index)
    const f = this.data.finish
    if (!f || !f.customs) return
    const customs = f.customs.filter((_, i) => i !== idx)
    this.setData({ 'finish.customs': customs })
    this.recalcFinish()
  },

  onFinishCash(e) {
    this.setData({ 'finish.cash': e.detail.value })
  },

  closeFinish() {
    this.setData({ finish: null })
  },

  async onFinishSubmit() {
    const f = this.data.finish
    if (!f || !f.id || this.finishing) return
    const items = (f.catalog && f.catalog.length ? f.catalog.filter((s) => s.qtySelected > 0) : f.items || [])
      .filter((x) => x.serviceId)
      .map((x) => ({ serviceId: x.serviceId, qty: Number(x.qtySelected || x.qty || 1) }))
    const customItems = (f.customs || [])
      .map((c) => ({ name: c.name, amount: Number(c.amount) || 0 }))
      .filter((c) => c.name && c.amount > 0)
    if (!items.length && !customItems.length) {
      util.toast('请至少添加一个服务项目')
      return
    }
    this.finishing = true
    try {
      const cashAmount = Number(f.cash) || 0
      let ret = null
      if (f.bookingId) {
        // 预约服务单：走预约完成（同步预约状态 + 收款）
        ret = await db.adminBookingFinish({ bookingId: f.bookingId, items, customItems, cashAmount })
      } else {
        ret = await db.finishOrder(f.id, { items, customItems, cashAmount, byStaff: true })
      }
      const extra = ret && (ret.balancePaid != null || ret.cashPaid != null)
        ? `，余额 ¥${util.money(ret.balancePaid || 0)} · 现场实付 ¥${util.money(ret.cashPaid || 0)}`
        : ''
      util.toast(`已完成${extra}`)
      this.setData({ finish: null })
      this.load()
    } catch (err) {
      if (err && err.isOutdatedCloud) {
        util.showDeployGuide(err.rawMessage || 'order.finish')
        return
      }
      util.toast((err && err.message) || '操作失败')
    } finally {
      this.finishing = false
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
