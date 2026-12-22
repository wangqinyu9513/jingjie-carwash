const db = require('../../../utils/db')
const staff = require('../../../utils/staff')
const util = require('../../../utils/util')

Page({
  data: {
    ready: false,
    keyword: '',
    // 时间区间筛选（YYYY-MM-DD，按订单消费时间，北京时间自然日）
    fromDate: '',
    toDate: '',
    today: '',
    quick: '',
    hasRange: false,
    members: [],
    totalBalance: '0.00',
    totalGift: '0.00',
    totalSpent: '0.00',

    // 弹层
    current: null,
    currentIndex: -1,
    logs: [],
    adjMode: 'add',
    adjSubmitText: '确认增加',
    adjAmount: '',
    adjReason: '',
    submitting: false,
  },

  async onLoad() {
    const allowed = await staff.guard()
    if (!allowed) return
    this.setData({ ready: true, today: util.formatDate(Date.now()) })
    this.load()
  },

  onShow() {
    if (this.data.ready && this.loadedOnce) this.load()
  },

  async load() {
    try {
      const from = this.data.fromDate || ''
      const to = this.data.toDate || ''
      const list = await db.searchMembers(this.data.keyword, { from, to })
      this.loadedOnce = true

      const members = (list || []).map((u) => ({
        id: u.id,
        nickName: u.nickName || '未命名用户',
        avatarText: (u.nickName || '净').slice(0, 1),
        contactText: u.phone ? util.maskPhone(u.phone) : '未绑定手机号',
        carText: u.carNo ? u.carNo : '未绑定车牌',
        balance: Number(u.balance || 0),
        balanceText: util.money(u.balance),
        gift: Number(u.giftBalance || 0),
        giftText: util.money(u.giftBalance),
        total: Number(u.totalBalance || Number(u.balance || 0) + Number(u.giftBalance || 0)),
        totalText: util.money(Number(u.totalBalance || Number(u.balance || 0) + Number(u.giftBalance || 0))),
        orderCount: u.orderCount || 0,
        spent: Number(u.totalSpent || 0),
        spentText: util.money(u.totalSpent),
        lastText: u.lastOrderAt ? '最近消费 ' + util.fromNow(u.lastOrderAt) : '暂无消费',
      }))

      // 合计随筛选结果一起变：会员数、储值余额合计、消费合计（选了区间就是区间内消费）
      this.setData({
        members,
        hasRange: !!(from || to),
        totalBalance: util.money(members.reduce((s, m) => s + m.balance, 0)),
        totalGift: util.money(members.reduce((s, m) => s + m.gift, 0)),
        totalSpent: util.money(members.reduce((s, m) => s + m.spent, 0)),
      })

      // 详情弹层开着时同步刷新，避免余额显示旧值
      if (this.data.currentIndex >= 0) {
        const cur = members[this.data.currentIndex]
        if (cur) this.setData({ current: cur })
      }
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

  /* ---------------- 时间区间 ---------------- */

  onFromChange(e) {
    const v = e.detail.value || ''
    // 开始日期不能晚于结束日期：结束日期更早时自动清掉
    const to = this.data.toDate && this.data.toDate < v ? '' : this.data.toDate
    this.setData({ fromDate: v, toDate: to, quick: '' }, () => this.load())
  },

  onToChange(e) {
    const v = e.detail.value || ''
    const from = this.data.fromDate && this.data.fromDate > v ? '' : this.data.fromDate
    this.setData({ toDate: v, fromDate: from, quick: '' }, () => this.load())
  },

  onClearDate() {
    this.setData({ fromDate: '', toDate: '', quick: '' }, () => this.load())
  },

  /** 快捷区间：今天 / 近 7 天 / 近 30 天 / 本月 */
  onQuickRange(e) {
    const q = e.currentTarget.dataset.quick
    const now = Date.now()
    const today = util.formatDate(now)
    let from = ''
    if (q === 'today') from = today
    else if (q === '7d') from = util.formatDate(now - 6 * 86400000)
    else if (q === '30d') from = util.formatDate(now - 29 * 86400000)
    else if (q === 'month') {
      const d = new Date(now)
      from = util.formatDate(new Date(d.getFullYear(), d.getMonth(), 1).getTime())
    }
    if (!from) return
    this.setData({ fromDate: from, toDate: today, quick: q }, () => this.load())
  },

  async onOpen(e) {
    const index = e.currentTarget.dataset.index
    const member = this.data.members[index]
    if (!member) return

    this.setData({
      current: member,
      currentIndex: index,
      logs: [],
      adjAmount: '',
      adjReason: '',
      adjMode: 'add',
      adjSubmitText: '确认增加',
    })
    this.loadLogs(member.id)
  },

  async loadLogs(userId) {
    try {
      const list = await db.memberLogs(userId)
      this.setData({
        logs: (list || []).map((l) => ({
          id: l.id,
          title: l.title,
          timeText: util.formatDateTime(l.time),
          balanceText: util.money(l.balance),
          giftText: util.money(l.giftBalance || 0),
          amountText: util.money(Math.abs(Number(l.amount || 0))),
          positive: Number(l.amount || 0) >= 0,
        })),
      })
    } catch (e) {
      // 流水加载失败不阻断调整余额
    }
  },

  closeSheet() {
    this.setData({ current: null, currentIndex: -1, logs: [] })
  },

  noop() {},

  onMode(e) {
    const mode = e.currentTarget.dataset.mode
    this.setData({
      adjMode: mode,
      adjSubmitText: mode === 'add' ? '确认增加' : mode === 'gift' ? '确认赠送' : '确认扣减',
    })
  },

  onAdjAmount(e) {
    this.setData({ adjAmount: e.detail.value })
  },

  onAdjReason(e) {
    this.setData({ adjReason: e.detail.value })
  },

  async onSubmitAdjust() {
    if (this.data.submitting) return
    const cur = this.data.current
    if (!cur) return

    const amount = Math.round(Number(this.data.adjAmount) * 100) / 100
    if (!amount || amount <= 0) {
      util.toast('请输入大于 0 的金额')
      return
    }
    const reason = (this.data.adjReason || '').trim()
    if (reason.length < 2) {
      util.toast('请填写调整原因')
      return
    }

    const isGift = this.data.adjMode === 'gift'
    const signed = this.data.adjMode === 'sub' ? -amount : amount
    const kindText = isGift ? '赠送余额' : '储值余额'
    const yes = await util.confirm(
      `将为 ${cur.nickName} ${signed > 0 ? '增加' : '扣减'}${kindText} ¥${util.money(amount)}\n原因：${reason}`,
      '确认调整余额'
    )
    if (!yes) return

    this.setData({ submitting: true })
    try {
      const res = await db.adjustBalance(cur.id, signed, reason, isGift ? 'gift' : 'balance')
      const tip = isGift
        ? '已调整，赠送余额 ¥' + util.money(res.giftBalance || 0)
        : '已调整，当前余额 ¥' + util.money(res.balance)
      util.toast(tip)
      this.setData({ adjAmount: '', adjReason: '', submitting: false })
      await this.load()
      this.loadLogs(cur.id)
    } catch (err) {
      this.setData({ submitting: false })
      util.toast(err.message || '调整失败')
    }
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },
})
