const db = require('../../../utils/db')
const staff = require('../../../utils/staff')
const util = require('../../../utils/util')

const TABS = [
  { label: '全部', value: 'all' },
  { label: '待确认', value: 'pending' },
  { label: '已确认', value: 'confirmed' },
  { label: '已取消', value: 'cancelled' },
]

/** 预约状态 → 文案 / 标签样式（2026-12-28：新增 pending 待确认，员工确认后才是已确认） */
const STATUS_MAP = {
  pending: { text: '待确认', cls: 'warn' },
  confirmed: { text: '已确认', cls: 'ok' },
  cancelled: { text: '已取消', cls: 'muted' },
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
          serviceName: b.serviceName || '',
          amountText: util.money(b.amount || 0),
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
      util.toast('已确认，用户端显示已确认')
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

  /** 取消预约（员工/店主）：pending/confirmed → cancelled，用户端「我的预约」同步显示「已取消」 */
  async onCancel(e) {
    const id = e.currentTarget.dataset.id
    if (!id || this.cancelling) return
    const yes = await util.confirm('取消后该时段名额会释放，用户端会显示「已取消」。确定取消这条预约吗？', '取消预约')
    if (!yes) return
    this.cancelling = true
    try {
      await db.adminBookingCancel(id)
      util.toast('已取消，用户端显示已取消')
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
