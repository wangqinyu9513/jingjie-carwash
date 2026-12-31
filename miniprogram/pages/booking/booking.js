const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

const CATEGORIES = [
  { key: 'car', label: '汽车服务' },
  { key: 'moto', label: '摩托车服务' },
  { key: 'other', label: '其他服务' },
]

/** 某日期某时段结束时刻（毫秒，北京时间）：08:00 段 → 当天 12:00；无效返回 0 */
function slotEndAt(date, time) {
  const ds = util.dayStart(date)
  const hit = util.BOOKING_SLOTS.find((x) => x.time === time)
  if (!ds || !hit) return 0
  const start = Number(hit.time.slice(0, 2)) * 60 + Number(hit.time.slice(3, 5))
  return ds + (start + 240) * 60000
}

/** 时段是否已过（2026-12-31）：时段结束时刻 <= 当前时刻，与云端 booking.slots 同规则 */
function slotPast(date, time) {
  const end = slotEndAt(date, time)
  return !!end && end <= Date.now()
}

Page({
  data: {
    categories: CATEGORIES,
    activeCat: 'car',
    activeLabel: '汽车服务',
    services: [],
    items: [],
    cart: {},
    catBadges: { car: 0, moto: 0, other: 0 },
    selected: [],
    totalText: '0.00',
    totalQty: 0,

    // 时间选择弹层（点「确认预约」后弹出，点「完成」才提交）
    showTime: false,
    days: [],
    dateValue: '',
    slots: [],
    timeValue: '',
    // 门店禁止预约：当前选中日期是否被禁，以及有效的禁止日期范围
    blocked: false,
    block: null,
    blockText: '',
    // 已过时段（2026-12-31）：dayPast=选中日期当天全部时段已结束；today=今天日期键
    dayPast: false,
    today: '',
    plates: [],
    carNo: '',
    remark: '',
    phone: '',
    canSubmit: false,
    submitting: false,

    // 服务详情弹层（店主在服务管理里编辑的图文说明）
    detailOpen: false,
    detailService: {},
    detailBlocks: [],
  },

  onLoad() {
    const days = util.nextDays(7)
    this.setData({ days, dateValue: days[0].value, timeValue: '' })
    this.loadSlots(days[0].value)
    this.load()
  },

  onShow() {
    // 从「我的」绑定车牌后返回本页：重新拉一次车牌；时段余量也刷新
    if (this.inited) {
      this.loadPlates()
      this.loadSlots(this.data.dateValue)
    }
  },

  /** 分类归并：管理端已支持 汽车服务 / 摩托车服务 / 其他服务 */
  categoryOf(s) {
    const raw = String(s && (s.category || s.categoryName || '')).toLowerCase()
    const text = String((s && s.name) || '')
    if (raw === 'moto' || raw === 'motorcycle' || /摩托|机车/.test(text)) return 'moto'
    if (raw === 'other' || raw === '其他' || s.category === 'addon') return 'other'
    return 'car'
  },

  async load() {
    const userId = auth.userId() || 'u_demo_001'
    try {
      const [catalog, profile] = await Promise.all([db.getCatalog(), db.getProfile(userId)])
      const services = (catalog.services || []).filter((s) => s.status !== 'off' && !s.deleted)
      const plates = (profile && profile.plates) || []
      this.setData({
        services,
        plates,
        phone: (profile && profile.phone) || '',
        carNo: (profile && profile.carNo) || plates[0] || '',
      }, () => {
        this.inited = true
        this.refreshCatalog()
        this.refreshSubmitState()
      })
    } catch (e) {
      util.toast(e.message || '加载失败')
    }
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
      const phone = (profile && profile.phone) || ''
      this.setData({ plates, carNo, phone }, () => this.refreshSubmitState())
    } catch (e) {
      // 车牌加载失败不打断预约页其余内容
    }
  },

  /** 按当前分类刷新右侧服务项目 */
  refreshCatalog() {
    const { services, activeCat } = this.data
    const items = services.filter((s) => this.categoryOf(s) === activeCat)
    const label = (CATEGORIES.find((c) => c.key === activeCat) || CATEGORIES[0]).label
    this.setData({ items, activeLabel: label })
  },

  /** 切换左侧分类 */
  onCat(e) {
    const key = e.currentTarget.dataset.key
    if (key === this.data.activeCat) return
    this.setData({ activeCat: key }, () => this.refreshCatalog())
  },

  /** 加号添加服务 */
  onPlus(e) {
    const id = e.currentTarget.dataset.id
    const cart = Object.assign({}, this.data.cart)
    cart[id] = Math.min(20, (Number(cart[id]) || 0) + 1)
    this.setData({ cart }, () => this.refreshCart())
  },

  /** 减号减少服务 */
  onMinus(e) {
    const id = e.currentTarget.dataset.id
    const cart = Object.assign({}, this.data.cart)
    const n = (Number(cart[id]) || 0) - 1
    if (n > 0) cart[id] = n
    else delete cart[id]
    this.setData({ cart }, () => this.refreshCart())
  },

  /** 从 cart 计算已选清单、合计金额、分类角标 */
  refreshCart() {
    const { services, cart } = this.data
    const selected = []
    const catBadges = { car: 0, moto: 0, other: 0 }
    let total = 0
    let totalQty = 0
    services.forEach((s) => {
      const qty = Number(cart[s.id]) || 0
      if (qty <= 0) return
      const price = Number(s.price) || 0
      total += price * qty
      totalQty += qty
      catBadges[this.categoryOf(s)] += qty
      selected.push({
        id: s.id,
        name: s.name,
        price,
        qty,
        subtotalText: util.money(price * qty),
      })
    })
    this.setData({
      selected,
      catBadges,
      totalQty,
      totalText: util.money(total),
    }, () => this.refreshSubmitState())
  },

  /**
   * 拉取某日期各时段的可约情况（与云端 booking.slots 一致）：
   *   每个预约占「开始后 1 小时」窗口，窗口内最多 3 单（= 3 个工位）；满了的时段置灰不可选
   */
  async loadSlots(dateValue) {
    const base = util.BOOKING_SLOTS.map((x) => x.time)
    const remainMap = {}
    const pastMap = {}
    let block = null
    let blockedDate = false
    let dayPast = false
    let today = util.formatDate(Date.now())
    try {
      const r = await db.bookingSlots(dateValue)
      block = (r && r.block) || null
      blockedDate = !!(r && r.blocked)
      if (r && r.today) today = r.today
      if (r && r.dayPast != null) dayPast = !!r.dayPast
      ;((r && r.slots) || []).forEach((s) => {
        remainMap[s.time] = Number(s.remain) || 0
        if (s.past) pastMap[s.time] = true
      })
    } catch (e) {
      // 忽略：走本地时间兜底 + 默认全部可约
    }
    if (!blockedDate && block && dateValue >= block.start && dateValue <= block.end) blockedDate = true
    // 已过时段置灰：优先用接口 past；旧版云函数未返回时按当前时间本地兜底（防止约到已过去的时间）
    const slots = base.map((time) => {
      const past = blockedDate ? false : (pastMap[time] === true || slotPast(dateValue, time))
      const remain = blockedDate ? 0 : (remainMap[time] == null ? 1 : remainMap[time])
      const full = blockedDate || past || remain <= 0
      const hit = util.BOOKING_SLOTS.find((x) => x.time === time)
      return { time, label: (hit && hit.label) || time, remain: full ? 0 : remain, full, past }
    })
    if (!blockedDate) dayPast = dayPast || slots.every((s) => s.past)
    else dayPast = false
    // 日期条上同步标出被禁止预约 / 已结束（今天且当天时段全部结束、或比今天更早）的日期
    const days = (this.data.days || []).map((d) =>
      Object.assign({}, d, {
        blocked: !!(block && d.value >= block.start && d.value <= block.end),
        ended: d.value < today || (d.value === today && dateValue === today && dayPast),
      })
    )
    const cur = this.data.timeValue
    let timeValue = !blockedDate && cur && slots.some((s) => s.time === cur && !s.full) ? cur : ''
    if (!timeValue && !blockedDate) {
      const first = slots.find((s) => !s.full)
      timeValue = first ? first.time : ''
    }
    this.setData(
      {
        slots,
        timeValue,
        days,
        block,
        blocked: blockedDate,
        blockText: block ? `${block.start} 至 ${block.end}` : '',
        dayPast,
        today,
      },
      () => this.refreshSubmitState()
    )
  },

  refreshSubmitState() {
    const { totalQty, dateValue, timeValue, carNo, submitting, blocked } = this.data
    this.setData({
      canSubmit: totalQty > 0 && !!dateValue && !!timeValue && carNo.length >= 5 && !submitting && !blocked,
    })
  },

  /** 底部「确认预约」：打开时间选择弹层（此时还不提交订单） */
  onOpenTime() {
    if (!this.data.totalQty) {
      util.toast('请先添加服务项目')
      return
    }
    this.setData({ showTime: true }, () => this.loadSlots(this.data.dateValue))
  },

  onCloseTime() {
    this.setData({ showTime: false })
  },

  noop() {},

  /** 打开项目详情：展示店主在服务管理里编辑的图文服务说明 */
  async onDetail(e) {
    const id = e.currentTarget.dataset.id
    const s = (this.data.services || []).find((x) => x.id === id)
    if (!s) return
    // 老服务没有 descBlocks 时，用文字说明 + 包含项目自动生成详情内容（无需重跑 init-db）
    const raw = Array.isArray(s.descBlocks) && s.descBlocks.length
      ? s.descBlocks.map((b) => Object.assign({}, b))
      : [].concat(
          s.desc ? [{ type: 'text', text: s.desc }] : [],
          Array.isArray(s.features) && s.features.length
            ? [{ type: 'text', text: '包含项目：' + s.features.join('、') }]
            : []
        )
    const blocks = await Promise.all(raw.map(async (b) => {
      if (b.type === 'image') {
        let url = b.url
        try {
          url = await db.fileUrl(url)
        } catch (err) {
          // 转临时链接失败时保留原始地址
        }
        return { type: 'image', url }
      }
      return b
    }))
    const cat = this.categoryOf(s)
    const catText = { car: '汽车服务', moto: '摩托车服务', other: '其他服务' }[cat] || '汽车服务'
    this.setData({
      detailOpen: true,
      detailService: {
        id: s.id,
        name: s.name,
        priceText: util.money(s.price || 0),
        duration: Number(s.duration || 0),
        unit: s.unit || '次',
        categoryText: catText,
        tags: Array.isArray(s.tags) ? s.tags : [],
        features: Array.isArray(s.features) ? s.features : [],
      },
      detailBlocks: blocks,
    })
  },

  onDetailClose() {
    this.setData({ detailOpen: false })
  },

  onDetailAdd(e) {
    this.onPlus(e)
    this.setData({ detailOpen: false })
    util.toast('已添加到预约清单')
  },

  onDetailPreview(e) {
    const url = e.currentTarget.dataset.url
    const urls = (this.data.detailBlocks || []).filter((b) => b.type === 'image').map((b) => b.url)
    if (url) wx.previewImage({ current: url, urls: urls.length ? urls : [url] })
  },

  onDate(e) {
    const value = e.currentTarget.dataset.value
    // 换日期：先清空已选时段（原时段在新日期可能已约满/被禁止），再拉新日期的可约情况
    this.setData({ dateValue: value, timeValue: '' }, () => {
      this.refreshSubmitState()
      this.loadSlots(value)
    })
  },

  onTime(e) {
    if (this.data.blocked) {
      util.toast('该日期暂停预约，请选择其他日期')
      return
    }
    const { value, full, past } = e.currentTarget.dataset
    if (past === true || past === 'true') {
      util.toast('该时段已过，请选择其他时间')
      return
    }
    if (full === true || full === 'true') {
      util.toast('该时段已被占用，请换个时间')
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

  /** 时间弹层点「完成」：此时才提交预约订单，店主端收到预约提示 */
  async onConfirmBooking() {
    if (!this.data.plates.length) {
      util.toast('请先在「我的」绑定车牌')
      return
    }
    if (!this.data.canSubmit) {
      util.toast('请选择服务项目、到店时段和车牌')
      return
    }
    const logged = await auth.requireLogin('预约需要先登录')
    if (!logged) return

    if (!String(this.data.phone || '').trim()) {
      await this.goBindPhone()
      return
    }

    const userId = auth.userId() || 'u_demo_001'
    this.setData({ submitting: true })
    try {
      await db.createBooking({
        userId,
        items: this.data.selected.map((x) => ({ serviceId: x.id, qty: x.qty })),
        date: this.data.dateValue,
        time: this.data.timeValue,
        carNo: this.data.carNo,
        remark: this.data.remark,
      })
      this.setData({ submitting: false, showTime: false })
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
      if (/约满|已有预约|占用|暂停预约|禁止预约/.test(msg)) this.loadSlots(this.data.dateValue)
      util.toast(msg)
    }
  },
})
