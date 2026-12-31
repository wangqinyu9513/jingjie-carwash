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
 * 哪些 Tab 需要显示数量角标（2026-12-30）：
 *   待确认 / 已确认 / 进行中 都要标数量（流程没走完的单），已完成 / 已取消 不标。
 *   顶部「待处理总数」= 三者之和。
 */
const COUNT_TABS = ['pending', 'confirmed', 'serving']

/** 本地日期 YYYY-MM-DD（避免 toISOString 的 UTC 跨天） */
function dateKey(d) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
function addDays(dateStr, n) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''))
  if (!m) return ''
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  d.setDate(d.getDate() + Number(n || 0))
  return dateKey(d)
}
function daysBetween(start, end) {
  if (!start || !end) return 0
  const a = new Date(start.replace(/-/g, '/') + ' 00:00:00').getTime()
  const b = new Date(end.replace(/-/g, '/') + ' 00:00:00').getTime()
  if (!isFinite(a) || !isFinite(b) || b < a) return 0
  return Math.round((b - a) / 86400000) + 1
}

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
    // 六态计数：pending / confirmed / serving / done / cancelled / active（待处理 = 前三者之和）
    counts: { pending: 0, confirmed: 0, serving: 0, done: 0, cancelled: 0, active: 0 },
    // 完成服务弹层（点「完成」后赋值）
    finish: null,
    // 开始服务前选择工位弹层（2026-12-31）：空闲或停用保养中的工位
    startPick: null,
    // 预约管控：禁止预约日期范围（同一时间仅一个）与设置弹层
    block: null,
    showBlockModal: false,
    blockForm: { start: '', end: '', minDate: '', maxDate: '', maxEnd: '', days: 1 },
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
      const counts = res.counts || {}
      const active =
        Number(counts.active) ||
        (Number(counts.pending) || 0) + (Number(counts.confirmed) || 0) + (Number(counts.serving) || 0)
      // Tab 数量角标：只有 待确认 / 已确认 / 进行中 显示
      const tabs = TABS.map((t) =>
        Object.assign({}, t, {
          showCount: COUNT_TABS.indexOf(t.value) >= 0,
          count: Number(counts[t.value]) || 0,
        })
      )
      const list = (res.list || []).map((b) => {
        const sm = STATUS_MAP[b.status] || STATUS_MAP.pending
        return {
          id: b.id || b._id,
          no: b.no || util.bookingNo(b),
          date: util.bookingDateKey(b) || '',
          time: b.time || '',
          timeLabel: b.timeLabel || util.bookingSlotLabel(b.time),
          serviceName: b.serviceName || '',
          // 预约分类（2026-12-30 新单有 category；老数据按 serviceId / 服务名 / 项目分类推断）
          category: this.inferBookingCategory(b),
          // 预约时选的项目（「完成」弹层默认按这些项目预选，2026-12-30）
          items: Array.isArray(b.items) ? b.items : [],
          orderId: b.orderId || '',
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
      this.setData({ list, tabs, counts, total: active, block: res.block || null })
    } catch (e) {
      util.toast(e.message || '加载失败')
    }
  },

  /** 服务分类归一化：moto=摩托车服务 / other=其他服务 / 其余（car/self/manual/空）= 汽车服务 */
  normCategory(raw) {
    const c = String(raw || '').toLowerCase()
    if (c === 'moto' || c === 'motorcycle') return 'moto'
    if (c === 'other' || c === 'addon') return 'other'
    return 'car'
  },

  /**
   * 推断预约所属分类（2026-12-30）：
   *   优先取预约记录里的 category；老数据没有时按 serviceId / 项目 / 服务名推断。
   *   分类决定「完成」弹层里展示哪一类服务（汽车 / 摩托车 / 其他）。
   */
  inferBookingCategory(b) {
    if (!b) return 'car'
    if (b.category) return this.normCategory(b.category)
    const items = Array.isArray(b.items) ? b.items : []
    const first = items[0] || {}
    if (first.category) return this.normCategory(first.category)
    const sid = String(b.serviceId || first.serviceId || '')
    if (/moto|motor/i.test(sid)) return 'moto'
    const text = [b.serviceName, first.name].filter(Boolean).join(' ')
    if (/摩托|机车/.test(text)) return 'moto'
    return 'car'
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

  /**
   * 开始服务（员工/店主）：先弹出工位选择（空闲工位 / 工位管理里「停用保养」的工位），
   * 选中工位后直接开始服务并占用该工位，其他人不能再扫码开门（2026-12-31）。
   */
  async onStart(e) {
    const id = e.currentTarget.dataset.id
    if (!id || this.starting) return
    const item = this.data.list.find((x) => x.id === id)
    if (!item) return
    try {
      const bays = await db.adminBays()
      const options = (bays || [])
        .filter((b) => b.status === 'idle' || b.status === 'disabled')
        .map((b) => ({
          id: b.id || b._id,
          name: b.name || '未命名工位',
          typeText: b.type === 'self' ? '自助' : '人工',
          status: b.status,
          statusText: b.status === 'disabled' ? '停用保养 · 可安排' : '空闲',
          statusClass: b.status === 'disabled' ? 'warn' : 'ok',
        }))
      this.setData({
        startPick: {
          bookingId: id,
          bookingNo: item.no || '',
          serviceName: item.serviceName || '',
          dateText: `${item.date || ''} ${item.timeLabel || ''}`.trim(),
          bays: options,
        },
      })
    } catch (err) {
      util.toast((err && err.message) || '工位加载失败')
    }
  },

  closeStartPick() {
    if (this.starting) return
    this.setData({ startPick: null })
  },

  /** 点选工位 → 自动进入开始逻辑并占用工位 */
  async onPickBay(e) {
    const bayId = e.currentTarget.dataset.id
    const pick = this.data.startPick
    if (!pick || !bayId || this.starting) return
    await this.doStartBooking(pick.bookingId, bayId)
  },

  async doStartBooking(bookingId, bayId) {
    if (!bookingId || !bayId || this.starting) return
    this.starting = true
    try {
      const r = await db.adminBookingStart(bookingId, bayId)
      util.toast(`已开始服务，已占用${(r && r.bayName) || '工位'}`)
      this.setData({ startPick: null })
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

  /** 预约管控按钮：未设置时打开日期范围弹层；已设置时确认恢复预约 */
  async onBlockAction() {
    if (this.data.block) {
      const b = this.data.block
      const yes = await util.confirm(
        `当前已禁止预约：${b.start} 至 ${b.end}。恢复后用户可正常预约该时间段，确定恢复吗？`,
        '恢复预约'
      )
      if (!yes) return
      try {
        await db.adminBookingBlockClear()
        util.toast('已恢复预约')
        this.load()
      } catch (err) {
        if (err && err.isOutdatedCloud) {
          util.showDeployGuide(err.rawMessage || 'admin.booking.block.clear')
          return
        }
        util.toast((err && err.message) || '恢复失败')
      }
      return
    }
    const today = dateKey(new Date())
    const maxDate = addDays(today, 365)
    this.setData({
      showBlockModal: true,
      blockForm: {
        start: today,
        end: today,
        minDate: today,
        maxDate,
        maxEnd: addDays(today, 6),
        days: 1,
      },
    })
  },

  onBlockStartChange(e) {
    const start = e.detail.value
    const f = this.data.blockForm
    let end = f.end
    if (!end || end < start) end = start
    if (end > addDays(start, 6)) end = addDays(start, 6)
    this.setData({
      blockForm: Object.assign({}, f, {
        start,
        end,
        maxEnd: addDays(start, 6),
        days: daysBetween(start, end),
      }),
    })
  },

  onBlockEndChange(e) {
    const end = e.detail.value
    const f = this.data.blockForm
    const start = f.start
    if (end < start) {
      util.toast('结束日期不能早于开始日期')
      return
    }
    if (daysBetween(start, end) > 7) {
      util.toast('禁止预约日期范围最长 7 天')
      return
    }
    this.setData({
      blockForm: Object.assign({}, f, { end, days: daysBetween(start, end) }),
    })
  },

  closeBlockModal() {
    this.setData({ showBlockModal: false })
  },

  async onBlockSubmit() {
    const f = this.data.blockForm
    if (!f.start || !f.end) {
      util.toast('请选择日期范围')
      return
    }
    if (f.end < f.start) {
      util.toast('结束日期不能早于开始日期')
      return
    }
    const days = daysBetween(f.start, f.end)
    if (days > 7) {
      util.toast('禁止预约日期范围最长 7 天')
      return
    }
    if (this.blockSaving) return
    this.blockSaving = true
    try {
      await db.adminBookingBlockSet(f.start, f.end)
      util.toast(`已禁止预约 ${f.start} 至 ${f.end}`)
      this.setData({ showBlockModal: false })
      this.load()
    } catch (err) {
      if (err && err.isOutdatedCloud) {
        util.showDeployGuide(err.rawMessage || 'admin.booking.block.set')
        return
      }
      util.toast((err && err.message) || '设置失败')
    } finally {
      this.blockSaving = false
    }
  },

  /** 完成服务（员工/店主）：点开补录本次服务项目 + 现场实付金额 */
  onFinish(e) {
    const id = e.currentTarget.dataset.id
    const item = this.data.list.find((x) => x.id === id)
    if (!item) return
    this.buildFinishForm(item)
  },

  /**
   * 完成弹层的服务项目清单（2026-12-30 改版）：
   *   按预约所属分类拉取该分类的全部服务（如预约摩托车则展示全部摩托车服务），
   *   预约时选的项目默认已添加，店员可在此基础上增删 / 改数量（电话沟通后常会追加或更换项目）。
   */
  async loadFinishCatalog(category) {
    if (!this._services) {
      try {
        const res = await db.getCatalog()
        this._services = (res.services || []).filter((s) => !s.deleted && s.status !== 'off')
      } catch (err) {
        this._services = []
      }
    }
    const norm = (raw) => this.normCategory(raw)
    const cat = norm(category)
    return (this._services || [])
      .filter((s) => norm(s.category) === cat)
      .map((s) => ({
        serviceId: s.id || s._id,
        name: s.name,
        price: Number(s.price) || 0,
        duration: Number(s.duration) || 0,
      }))
  },

  buildFinishForm(item) {
    // 先用预约时的项目占位，随后异步补上同分类的全部可选服务
    const items = Array.isArray(item.items) && item.items.length
      ? item.items.map((x) => ({
          serviceId: x.serviceId || '',
          name: x.name || '',
          price: Number(x.price) || 0,
          qty: Number(x.qty) || 1,
        }))
      : [{ serviceId: '', name: item.serviceName || '', price: 0, qty: 1 }]
    const total = items.reduce((s, x) => s + x.price * x.qty, 0)
    const form = {
      id: item.id,
      serviceName: item.serviceName || '',
      category: item.category || 'car',
      items,
      // 自定义项目（线下加项，2026-12-30）：可添加多个，按填写的名称与金额计费
      customs: [],
      customName: '',
      customAmount: '',
      amount: Math.round(total * 100) / 100,
      amountText: util.money(total),
      cash: '',
      balance: util.money(0),
      need: util.money(total),
      // 同分类可选服务清单（catalog）：{ serviceId, name, price, qtySelected }
      catalog: [],
    }
    this.setData({ finish: form })
    this.loadFinishCatalog(item.category || 'car').then((catalog) => {
      const f = this.data.finish
      if (!f || f.id !== item.id) return
      const picked = {}
      ;(f.items || []).forEach((x) => {
        if (x.serviceId) picked[x.serviceId] = Number(x.qty) || 1
      })
      const merged = catalog.map((s) => Object.assign({}, s, { qtySelected: picked[s.serviceId] || 0 }))
      // 预约时选的项目若已下架/不在目录里，仍按预约项目保留（避免丢失）
      ;(f.items || []).forEach((x) => {
        if (x.serviceId && !merged.some((m) => m.serviceId === x.serviceId)) {
          merged.push({ serviceId: x.serviceId, name: x.name, price: Number(x.price) || 0, qtySelected: Number(x.qty) || 1, retired: true })
        }
      })
      this.setData({ 'finish.catalog': merged })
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

  /** 汇总弹层合计：服务目录选中项（含数量）+ 自定义项目（2026-12-30） */
  recalcFinish() {
    const f = this.data.finish
    if (!f) return
    const items = (f.catalog || [])
      .filter((s) => s.qtySelected > 0)
      .map((s) => ({ serviceId: s.serviceId, name: s.name, price: Number(s.price) || 0, qty: s.qtySelected }))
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
    const raw = e.detail.value
    const cash = Number(raw) || 0
    const f = this.data.finish
    if (!f) return
    this.setData({ 'finish.cash': raw, 'finish.cashNum': cash })
  },

  closeFinish() {
    this.setData({ finish: null })
  },

  /** 弹层内空点击：阻止冒泡关闭 */
  noop() {},

  async onFinishSubmit() {
    const f = this.data.finish
    if (!f || !f.id || this.finishing) return
    const items = (f.catalog && f.catalog.length
      ? f.catalog.filter((s) => s.qtySelected > 0)
      : f.items || []
    )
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
      const r = await db.adminBookingFinish({
        bookingId: f.id,
        items,
        customItems,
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
