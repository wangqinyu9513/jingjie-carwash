const db = require('../../../utils/db')
const staff = require('../../../utils/staff')
const util = require('../../../utils/util')

const TABS = [
  { label: '全部', value: 'all' },
  { label: '已预约', value: 'confirmed' },
  { label: '已取消', value: 'cancelled' },
]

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
      const list = (res.list || []).map((b) => ({
        id: b.id || b._id,
        date: b.date || '',
        time: b.time || '',
        serviceName: b.serviceName || '',
        carNo: b.carNo || '',
        remark: b.remark || '',
        phone: b.phone || '',
        nickName: b.nickName || '',
        statusText: b.status === 'cancelled' ? '已取消' : '已预约',
        statusClass: b.status === 'cancelled' ? 'muted' : 'ok',
        createdText: util.formatDateTime(b.createdAt),
      }))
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
