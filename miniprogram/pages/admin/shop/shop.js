const db = require('../../../utils/db')
const staff = require('../../../utils/staff')
const util = require('../../../utils/util')

Page({
  data: {
    ready: false,
    loading: false,
    canEdit: false,
    submitting: false,

    form: {
      name: '',
      branch: '',
      hours: '',
      phone: '',
      address: '',
      notice: '',
      ticker: '',
      feeText: '',
      latitude: '',
      longitude: '',
    },
  },

  async onLoad() {
    const allowed = await staff.guard()
    if (!allowed) return
    this.setData({ ready: true, canEdit: staff.isOwner() })
    this.load()
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },

  async load() {
    if (this.data.loading) return
    this.setData({ loading: true })
    try {
      const res = await db.adminShopGet()
      const s = (res && res.shop) || {}
      this.setData({
        form: {
          name: s.name || '',
          branch: s.branch || '',
          hours: s.hours || '',
          phone: s.phone || '',
          address: s.address || '',
          notice: s.notice || '',
          ticker: s.ticker || '',
          feeText: s.feeText || '',
          latitude: s.latitude === null || s.latitude === undefined ? '' : String(s.latitude),
          longitude: s.longitude === null || s.longitude === undefined ? '' : String(s.longitude),
        },
      })
    } catch (e) {
      util.toast(e.message || '加载失败')
    } finally {
      this.setData({ loading: false })
    }
  },

  onInput(e) {
    const field = e.currentTarget.dataset.field
    if (!field) return
    this.setData({ [`form.${field}`]: e.detail.value })
  },

  async onSave() {
    if (!this.data.canEdit || this.data.submitting) return
    const f = this.data.form
    const name = String(f.name || '').trim()
    if (name.length < 2 || name.length > 30) {
      util.toast('门店名称需 2~30 个字')
      return
    }
    this.setData({ submitting: true })
    try {
      await db.saveShop({
        name,
        branch: f.branch,
        hours: f.hours,
        phone: f.phone,
        address: f.address,
        notice: f.notice,
        ticker: f.ticker,
        feeText: f.feeText,
        latitude: f.latitude,
        longitude: f.longitude,
      })
      util.toast('已保存，首页门店卡已更新')
    } catch (e) {
      util.toast(e.message || '保存失败')
    } finally {
      this.setData({ submitting: false })
    }
  },
})
