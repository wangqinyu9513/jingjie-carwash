const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

Page({
  data: {
    services: [],
    serviceId: '',
    days: [],
    dateValue: '',
    slots: [],
    timeValue: '',
    plates: [],
    carNo: '',
    remark: '',
    phone: '',
    canSubmit: false,
    submitting: false,
  },

  onLoad(options) {
    this.presetServiceId = options.serviceId || ''
    const days = util.nextDays(7)
    const slots = util.timeSlots()
    this.setData({
      days,
      dateValue: days[0].value,
      slots,
      timeValue: slots[0],
    })
    this.load()
  },

  onShow() {
    // 从「我的」绑定车牌后返回本页：重新拉一次车牌
    if (this.inited) this.loadPlates()
  },

  async loadPlates() {
    try {
      const userId = auth.userId() || 'u_demo_001'
      const profile = await db.getProfile(userId)
      const plates = (profile && profile.plates) || []
      const current = this.data.carNo
      const carNo = current && plates.indexOf(current) >= 0
        ? current
        : (profile && profile.carNo) || plates[0] || ''
      // 手机号也要刷新：从登录页绑定手机号返回本页时 phone 不能还是旧值（否则以为没绑、又拦不住）
      const phone = (profile && profile.phone) || ''
      this.setData({ plates, carNo, phone }, () => this.refreshSubmitState())
    } catch (e) {
      // 车牌加载失败不打断预约页其余内容
    }
  },

  async load() {
    const userId = auth.userId() || 'u_demo_001'
    try {
      const [catalog, profile] = await Promise.all([db.getCatalog(), db.getProfile(userId)])
      const services = catalog.services || []
      const plates = (profile && profile.plates) || []
      const preselected = services.find((s) => s.id === this.presetServiceId)
      this.setData(
        {
          services,
          plates,
          phone: (profile && profile.phone) || '',
          serviceId: preselected ? preselected.id : services[0] ? services[0].id : '',
          carNo: (profile && profile.carNo) || plates[0] || '',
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
    const { serviceId, dateValue, timeValue, carNo, submitting } = this.data
    this.setData({
      canSubmit: !!serviceId && !!dateValue && !!timeValue && carNo.length >= 5 && !submitting,
    })
  },

  onService(e) {
    this.setData({ serviceId: e.currentTarget.dataset.id }, () => this.refreshSubmitState())
  },

  onDate(e) {
    this.setData({ dateValue: e.currentTarget.dataset.value })
  },

  onTime(e) {
    this.setData({ timeValue: e.currentTarget.dataset.value }, () => this.refreshSubmitState())
  },

  /** 选择已绑定的车牌 */
  onPlate(e) {
    this.setData({ carNo: e.currentTarget.dataset.plate }, () => this.refreshSubmitState())
  },

  /** 未绑定车牌：去「我的」绑定 */
  goProfile() {
    wx.switchTab({ url: '/pages/profile/profile' })
  },

  onRemark(e) {
    this.setData({ remark: e.detail.value })
  },

  /** 未绑定手机号：提示并跳到「填写手机号」（登录页绑定手机号区） */
  async goBindPhone() {
    const yes = await util.confirm('预约需要先绑定手机号，是否现在去填写？', '需要手机号')
    if (yes) wx.navigateTo({ url: '/pages/login/login' })
  },

  async onSubmit() {
    if (!this.data.plates.length) {
      util.toast('请先在「我的」绑定车牌')
      return
    }
    if (!this.data.canSubmit) {
      util.toast('请选择项目、日期、时段和车牌')
      return
    }
    const logged = await auth.requireLogin('预约需要先登录')
    if (!logged) return

    // 预约需要手机号：门店需要能联系到用户
    if (!String(this.data.phone || '').trim()) {
      await this.goBindPhone()
      return
    }

    const userId = auth.userId() || 'u_demo_001'
    this.setData({ submitting: true })
    try {
      const day = this.data.days.find((d) => d.value === this.data.dateValue)
      await db.createBooking({
        userId,
        serviceId: this.data.serviceId,
        date: day ? day.label : this.data.dateValue,
        time: this.data.timeValue,
        carNo: this.data.carNo,
        remark: this.data.remark,
      })

      wx.showToast({ title: '预约成功', icon: 'success' })
      setTimeout(() => {
        const app = getApp()
        if (app.globalData) app.globalData.recordsTab = 'bookings'
        wx.switchTab({ url: '/pages/records/records' })
      }, 800)
    } catch (e) {
      this.setData({ submitting: false })
      const msg = (e && e.message) || '预约失败'
      if (msg.indexOf('手机号') >= 0) {
        await this.goBindPhone()
        return
      }
      util.toast(msg)
    }
  },
})
