const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

Page({
  data: {
    services: [],
    // 预约项目按车型分组：[{ key:'car', label:'汽车', items:[…] }, { key:'moto', label:'摩托车', items:[…] }]
    serviceGroups: [],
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
    this.setData({
      days,
      dateValue: days[0].value,
      timeValue: '',
    })
    this.loadSlots(days[0].value)
    this.load()
  },

  onShow() {
    // 从「我的」绑定车牌后返回本页：重新拉一次车牌；时段余量也刷新（有人取消/新增预约后要更新置灰）
    if (this.inited) {
      this.loadPlates()
      this.loadSlots(this.data.dateValue)
    }
  },

  /**
   * 拉取某日期各时段的可约情况（2026-12-28 起与云端 booking.slots 一致）：
   *   每个预约占「开始后 1 小时」窗口，窗口内最多 3 单（= 3 个工位）；满了的时段置灰不可选
   *   拉取失败时降级为全部可选，不阻塞预约页其它内容
   */
  async loadSlots(dateValue) {
    const base = util.timeSlots()
    const remainMap = {}
    try {
      const r = await db.bookingSlots(dateValue)
      ;((r && r.slots) || []).forEach((s) => {
        remainMap[s.time] = Number(s.remain) || 0
      })
    } catch (e) {
      // 忽略：走默认全部可约
    }
    const slots = base.map((time) => {
      const remain = remainMap[time] == null ? 3 : remainMap[time]
      return { time, remain, full: remain <= 0 }
    })
    const cur = this.data.timeValue
    let timeValue = cur && slots.some((s) => s.time === cur && !s.full) ? cur : ''
    if (!timeValue) {
      const first = slots.find((s) => !s.full)
      timeValue = first ? first.time : ''
    }
    this.setData({ slots, timeValue }, () => this.refreshSubmitState())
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
      // 按车型分组（某组没有项目就不显示，例如门店还没上架摩托车项目）
      const serviceGroups = [
        { key: 'car', label: '汽车', items: services.filter((s) => this.categoryOf(s) === 'car') },
        { key: 'moto', label: '摩托车', items: services.filter((s) => this.categoryOf(s) === 'moto') },
      ].filter((g) => g.items.length)
      const firstId = serviceGroups.length ? serviceGroups[0].items[0].id : ''
      this.setData(
        {
          services,
          serviceGroups,
          plates,
          phone: (profile && profile.phone) || '',
          serviceId: preselected ? preselected.id : firstId,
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

  /** 分类归并（与服务页一致）：摩托车相关 → moto；其余（含旧数据的 self/manual/addon）→ 汽车 */
  categoryOf(s) {
    const raw = String(s && (s.category || s.categoryName || '')).toLowerCase()
    const text = String((s && s.name) || '')
    if (raw === 'moto' || raw === 'motorcycle' || /摩托|机车/.test(text)) return 'moto'
    return 'car'
  },

  onService(e) {
    this.setData({ serviceId: e.currentTarget.dataset.id }, () => this.refreshSubmitState())
  },

  onDate(e) {
    const value = e.currentTarget.dataset.value
    // 换日期：先清空已选时段（原时段在新日期可能已约满），再拉新日期的可约情况
    this.setData({ dateValue: value, timeValue: '' }, () => {
      this.refreshSubmitState()
      this.loadSlots(value)
    })
  },

  onTime(e) {
    const { value, full } = e.currentTarget.dataset
    if (full === true || full === 'true') {
      util.toast('该时段已约满，请换个时间')
      return
    }
    this.setData({ timeValue: value }, () => this.refreshSubmitState())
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
      // 预约日期存具体日期（YYYY-MM-DD），不再存「今天 / 明天 / 周X」文案（2026-12-28）
      await db.createBooking({
        userId,
        serviceId: this.data.serviceId,
        date: this.data.dateValue,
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
      // 时段刚被约满 / 重复预约：刷新一下时段置灰状态
      if (/约满|已有预约/.test(msg)) this.loadSlots(this.data.dateValue)
      util.toast(msg)
    }
  },
})
