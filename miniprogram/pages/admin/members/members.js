const db = require('../../../utils/db')
const staff = require('../../../utils/staff')
const util = require('../../../utils/util')

Page({
  data: {
    ready: false,
    keyword: '',
    members: [],
    totalBalance: '0.00',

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
    this.setData({ ready: true })
    this.load()
  },

  onShow() {
    if (this.data.ready && this.loadedOnce) this.load()
  },

  async load() {
    try {
      const list = await db.searchMembers(this.data.keyword)
      this.loadedOnce = true

      const members = (list || []).map((u) => ({
        id: u.id,
        nickName: u.nickName || '未命名用户',
        avatarText: (u.nickName || '净').slice(0, 1),
        contactText: u.phone ? util.maskPhone(u.phone) : '未绑定手机号',
        carText: u.carNo ? u.carNo : '未绑定车牌',
        balance: Number(u.balance || 0),
        balanceText: util.money(u.balance),
        orderCount: u.orderCount || 0,
        spentText: util.money(u.totalSpent),
        lastText: u.lastOrderAt ? '最近消费 ' + util.fromNow(u.lastOrderAt) : '暂无消费',
      }))

      this.setData({
        members,
        totalBalance: util.money(members.reduce((s, m) => s + m.balance, 0)),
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
      adjSubmitText: mode === 'add' ? '确认增加' : '确认扣减',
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

    const signed = this.data.adjMode === 'add' ? amount : -amount
    const yes = await util.confirm(
      `将为 ${cur.nickName} ${signed > 0 ? '增加' : '扣减'} ¥${util.money(amount)}\n原因：${reason}`,
      '确认调整余额'
    )
    if (!yes) return

    this.setData({ submitting: true })
    try {
      const res = await db.adjustBalance(cur.id, signed, reason)
      util.toast('已调整，当前余额 ¥' + util.money(res.balance))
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
