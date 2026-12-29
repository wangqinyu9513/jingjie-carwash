const db = require('../../../utils/db')
const staff = require('../../../utils/staff')
const util = require('../../../utils/util')

const TABS = [
  { label: '全部', value: 'all' },
  { label: '待确认', value: 'pending' },
  { label: '已确认', value: 'confirmed' },
  { label: '进行中', value: 'serving' },
  { label: '已完成', value: 'done' },
  { label: '已取消', value: 'cancelled' },
]

/**
 * 预约状态 → 文案 / 标签样式（2026-12-30 六态）：
 *   pending 门店待确认 / confirmed 门店已确认 / shop_cancelled 门店已取消
 *   cancelled 已取消（用户自己取消）/ serving 进行中 / done 已完成
 */
const STATUS_MAP = {
  pending: { text: '门店待确认', cls: 'warn' },
  confirmed: { text: '门店已确认', cls: 'ok' },
  shop_cancelled: { text: '门店已取消', cls: 'muted' },
  cancelled: { text: '已取消', cls: 'muted' },
  serving: { text: '进行中', cls: 'ok' },
  done: { text: '已完成', cls: 'muted' },
}

Page({
  data: {
    ready: false,
    canDelete: false,
    tabs: TABS,
    status: 'all',
    keyword: '',
    list: [],
    total: 0,
    // 完成服务弹层（点「完成」后赋值）
    finish: null,
  },

  async onLoad() {
    const allowed = await staff.guard()
    if (!allowed) return
    this.setData({ ready: true, canDelete: staff.isOwner() })
    this.load()
  },

  onShow() {
    if (this.data.ready && this.loadedOnce) this.load()
  },

  async load() {
    try {
      const res = await db.adminBookings({
        status: this.data.status === 'all' ? '' : this.data.status,
        keyword: this.data.keyword,
      })
      this.loadedOnce = true
      const list = (res.list || []).map((b) => {
        const sm = STATUS_MAP[b.status] || STATUS_MAP.pending
        return {
          id: b.id || b._id,
          no: b.no || util.bookingNo(b),
          date: util.bookingDateKey(b) || '',
          time: b.time || '',
          timeLabel: b.timeLabel || util.bookingSlotLabel(b.time),
          serviceName: b.serviceName || '',
          amountText: util.money(b.amount || 0),
          cashText: util.money(b.cashPaid || 0),
          balanceText: util.money(b.balancePaid || 0),
          carNo: b.carNo || '',
          remark: b.remark || '',
          phone: b.phone || '',
          nickName: b.nickName || '',
          status: b.status || 'pending',
          statusText: b.statusText || sm.text,
          statusClass: sm.cls,
          createdText: util.formatDateTime(b.createdAt),
        }
      })
      this.setData({ list, total: res.total || list.length })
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

  /** 点手机号直接拨号联系用户 */
  onCall(e) {
    const phone = e.currentTarget.dataset.phone
    if (!phone) {
      util.toast('该预约没有手机号')
      return
    }
    wx.makePhoneCall({ phoneNumber: String(phone) })
  },

  /** 确认预约（员工/店主）：pending → confirmed，管理端待确认计数 -1，用户端变「已确认」 */
  async onConfirm(e) {
    const id = e.currentTarget.dataset.id
    if (!id || this.confirming) return
    this.confirming = true
    try {
      await db.adminBookingConfirm(id)
      util.toast('已确认，用户端显示「门店已确认」')
      this.load()
    } catch (err) {
      if (err && err.isOutdatedCloud) {
        util.showDeployGuide(err.rawMessage || 'admin.booking.confirm')
        return
      }
      util.toast((err && err.message) || '确认失败')
    } finally {
      this.confirming = false
    }
  },

  /** 开始服务（员工/店主）：门店已确认 → 进行中，同时生成一笔订单 */
  async onStart(e) {
    const id = e.currentTarget.dataset.id
    if (!id || this.starting) return
    const yes = await util.confirm('开始服务后会生成一笔订单，预约状态变为「进行中」。确定开始吗？', '开始服务')
    if (!yes) return
    this.starting = true
    try {
      await db.adminBookingStart(id)
      util.toast('已开始服务，已生成订单')
      this.load()
    } catch (err) {
      if (err && err.isOutdatedCloud) {
        util.showDeployGuide(err.rawMessage || 'admin.booking.start')
        return
      }
      util.toast((err && err.message) || '开始失败')
    } finally {
      this.starting = false
    }
  },

  /** 完成服务（员工/店主）：点开补录本次服务项目 + 现场实付金额 */
  onFinish(e) {
    const id = e.currentTarget.dataset.id
    const item = this.data.list.find((x) => x.id === id)
    if (!item) return
    this.setData({ finish: this.buildFinishForm(item) })
  },

  buildFinishForm(item) {
    const items = Array.isArray(item.items) && item.items.length
      ? item.items.map((x) => ({
          serviceId: x.serviceId || '',
          name: x.name || '',
          price: Number(x.price) || 0,
          qty: Number(x.qty) || 1,
        }))
      : [{ serviceId: '', name: item.serviceName || '', price: 0, qty: 1 }]
    const total = items.reduce((s, x) => s + x.price * x.qty, 0)
    return {
      id: item.id,
      serviceName: item.serviceName || '',
      items,
      amount: Math.round(total * 100) / 100,
      amountText: util.money(total),
      cash: '',
      balance: util.money(0),
      need: util.money(total),
    }
  },

  onFinishCash(e) {
    const raw = e.detail.value
    const cash = Number(raw) || 0
    const f = this.data.finish
    if (!f) return
    this.setData({ 'finish.cash': raw, 'finish.cashNum': cash })
  },

  onFinishField(e) {
    const { index, field } = e.currentTarget.dataset
    const v = e.detail.value
    const finish = this.data.finish
    if (!finish) return
    finish.items[index][field] = field === 'qty' ? Number(v) || 1 : v
    const total = finish.items.reduce((s, x) => s + (Number(x.price) || 0) * (Number(x.qty) || 1), 0)
    this.setData({
      finish: Object.assign({}, finish, {
        amount: Math.round(total * 100) / 100,
        amountText: util.money(total),
        need: util.money(total),
      }),
    })
  },

  closeFinish() {
    this.setData({ finish: null })
  },

  /** 弹层内空点击：阻止冒泡关闭 */
  noop() {},

  async onFinishSubmit() {
    const f = this.data.finish
    if (!f || !f.id || this.finishing) return
    this.finishing = true
    try {
      const items = f.items
        .filter((x) => x.serviceId)
        .map((x) => ({ serviceId: x.serviceId, qty: Number(x.qty) || 1 }))
      const r = await db.adminBookingFinish({
        bookingId: f.id,
        items: items.length ? items : undefined,
        cashAmount: Number(f.cash) || 0,
      })
      util.toast(`已完成，余额 ¥${util.money(r.balancePaid || 0)} · 现场实付 ¥${util.money(r.cashPaid || 0)}`)
      this.setData({ finish: null })
      this.load()
    } catch (err) {
      if (err && err.isOutdatedCloud) {
        util.showDeployGuide(err.rawMessage || 'admin.booking.finish')
        return
      }
      util.toast((err && err.message) || '完成失败')
    } finally {
      this.finishing = false
    }
  },

  /** 取消预约（员工/店主）：pending/confirmed → cancelled，用户端「我的预约」同步显示「已取消」 */
  async onCancel(e) {
    const id = e.currentTarget.dataset.id
    if (!id || this.cancelling) return
    const yes = await util.confirm('取消后该时段名额会释放，用户端会显示「已取消」。确定取消这条预约吗？', '取消预约')
    if (!yes) return
    this.cancelling = true
    try {
      await db.adminBookingCancel(id)
      util.toast('门店已取消，用户端显示「门店已取消」')
      this.load()
    } catch (err) {
      if (err && err.isOutdatedCloud) {
        util.showDeployGuide(err.rawMessage || 'admin.booking.cancel')
        return
      }
      util.toast((err && err.message) || '取消失败')
    } finally {
      this.cancelling = false
    }
  },

  /** 删除预约（仅店主）：清理无手机号的旧预约/失效预约 */
  async onDelete(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    const yes = await util.confirm('确定删除这条预约吗？删除后不可恢复。', '删除预约')
    if (!yes) return
    try {
      await db.adminBookingDelete(id)
      util.toast('已删除')
      this.load()
    } catch (err) {
      util.toast((err && err.message) || '删除失败')
    }
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },
})
