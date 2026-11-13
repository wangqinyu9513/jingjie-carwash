const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

Page({
  data: {
    myUserId: '',
    myNo: '',
    aheadCount: 0,
    waitMin: 0,
    current: null,
    waiting: [],
  },

  onShow() {
    this.load()
    this.startPoll()
  },

  onHide() {
    this.stopPoll()
  },

  onUnload() {
    this.stopPoll()
  },

  async load() {
    const myUserId = auth.userId() || 'u_demo_001'
    try {
      const queue = await db.listQueue()
      const waiting = (queue.waiting || []).map((q) => ({
        ...q,
        waitText: util.fromNow(q.createdAt),
      }))
      const mine = waiting.find((q) => q.userId === myUserId)
      const aheadCount = mine ? waiting.findIndex((q) => q.id === mine.id) : 0

      this.setData({
        myUserId,
        waiting,
        current: queue.current || null,
        myNo: mine ? mine.no : '',
        aheadCount,
        // 一个工位约 15 分钟，粗略估算
        waitMin: aheadCount * 15,
      })
    } catch (e) {
      util.toast(e.message || '加载失败')
    }
  },

  /** 排队状态需要及时性，用 20 秒轮询；离开页面立刻清掉（错误对照 E-09） */
  startPoll() {
    this.stopPoll()
    this.pollTimer = setInterval(() => this.load(), 20000)
  },

  stopPoll() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  },

  refresh() {
    this.load()
    util.toast('已刷新')
  },

  async onTake() {
    if (this.data.myNo) {
      util.toast(`你已在队列中，号码 ${this.data.myNo}`)
      return
    }
    const logged = await auth.requireLogin('取号需要先登录')
    if (!logged) return

    const userId = auth.userId() || 'u_demo_001'
    try {
      const item = await db.takeQueueNumber(userId)
      wx.showToast({ title: `取号成功 ${item.no}`, icon: 'none' })
      this.load()
    } catch (e) {
      util.toast(e.message || '取号失败')
    }
  },
})
