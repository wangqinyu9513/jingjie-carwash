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
      locationName: '',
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
          locationName: s.locationName || '',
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

  /** 门店位置：优先调微信地图选点；若接口未开通/权限受限，自动改用内置地图选点页（无需手填经纬度） */
  onChooseLocation() {
    if (!this.data.canEdit) return
    const openFallback = () => {
      const f = this.data.form
      const q = [
        'lat=' + encodeURIComponent(f.latitude || ''),
        'lng=' + encodeURIComponent(f.longitude || ''),
        'name=' + encodeURIComponent(f.locationName || ''),
        'address=' + encodeURIComponent(f.address || ''),
      ].join('&')
      wx.navigateTo({ url: '/pages/admin/location/index?' + q })
    }
    if (typeof wx.chooseLocation !== 'function') {
      openFallback()
      return
    }
    wx.chooseLocation({
      success: (res) => {
        const lat = Number(res.latitude)
        const lng = Number(res.longitude)
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return
        this.setShopLocation({
          latitude: lat,
          longitude: lng,
          locationName: res.name || '',
          address: res.address || this.data.form.address || '',
        })
      },
      fail: (err) => {
        const msg = (err && err.errMsg) || ''
        if (msg.indexOf('cancel') > -1 && msg.indexOf('privacy') < 0) return // 用户主动取消
        // 接口未开通、隐私协议未声明、拒绝授权等，统一落到内置地图选点页
        openFallback()
      },
    })
  },

  /** 内置地图选点页回填（点一下地图即可，不用手填经纬度） */
  setShopLocation(info) {
    const f = this.data.form
    this.setData({
      form: Object.assign({}, f, {
        latitude: info.latitude === undefined || info.latitude === null ? '' : String(info.latitude),
        longitude: info.longitude === undefined || info.longitude === null ? '' : String(info.longitude),
        locationName: info.locationName || '',
        address: info.address || f.address || '',
      }),
    })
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
        locationName: f.locationName,
      })
      util.toast('已保存，首页门店卡已更新')
    } catch (e) {
      const msg = (e && e.message) || '保存失败'
      if ((e && e.isOutdatedCloud) || msg === '服务异常，请稍后重试') {
        util.showDeployGuide((e && e.rawMessage) || 'admin.shop.save')
        return
      }
      util.toast(msg)
    } finally {
      this.setData({ submitting: false })
    }
  },
})
