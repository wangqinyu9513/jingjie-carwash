const db = require('../../utils/db')
const auth = require('../../utils/auth')
const store = require('../../utils/store')
const util = require('../../utils/util')

Page({
  data: {
    services: [],
    serviceId: '',
    days: [],
    dateValue: '',
    slots: [],
    timeValue: '',
    carNo: '',
    remark: '',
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

  async load() {
    const userId = auth.userId() || 'u_demo_001'
    try {
      const catalog = await db.getCatalog()
      const services = catalog.services || []
      const user = (store.getUser && store.getUser(userId)) || {}
      const preselected = services.find((s) => s.id === this.presetServiceId)
      this.setData(
        {
          services,
          serviceId: preselected ? preselected.id : services[0] ? services[0].id : '',
          carNo: user.carNo || '',
        },
        () => this.refreshSubmitState()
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

  onCarNo(e) {
    this.setData({ carNo: (e.detail.value || '').toUpperCase() }, () => this.refreshSubmitState())
  },

  onRemark(e) {
    this.setData({ remark: e.detail.value })
  },

  async onSubmit() {
    if (!this.data.canSubmit) {
      util.toast('请选择项目、日期、时段并填写车牌')
      return
    }
    const logged = await auth.requireLogin('预约需要先登录')
    if (!logged) return

    const userId = auth.userId() || 'u_demo_001'
    this.setData({ submitting: true })
    try {
      if (store.upsertUser) store.upsertUser({ id: userId, carNo: this.data.carNo })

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
      util.toast(e.message || '预约失败')
      this.setData({ submitting: false })
    }
  },
})
