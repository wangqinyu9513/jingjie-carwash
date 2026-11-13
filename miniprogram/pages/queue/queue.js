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
    calledList: [],
    myCalled: null,
    nowLabel: '当前叫号',
    nowNo: '暂无',
    nowCar: '',
    nowBay: '',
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
      const calledList = (queue.called || []).map((q) => ({
        ...q,
        waitText: util.fromNow(q.calledAt || q.createdAt),
      }))

      const mine = waiting.find((q) => q.userId === myUserId)
      // 已叫号的号码优先展示——这是用户最需要看到的状态
      const myCalled = calledList.find((q) => q.userId === myUserId) || null
      const aheadCount = mine ? waiting.findIndex((q) => q.id === mine.id) : 0

      // 顶部「当前叫号」优先显示正在叫号（等待入场）的号码
      let nowLabel = '当前叫号'
      let nowNo = '暂无'
      let nowCar = ''
      let nowBay = ''
      if (calledList.length > 0) {
        nowLabel = '正在叫号'
        nowNo = calledList[0].no
        nowCar = calledList[0].carNo || ''
        nowBay = calledList[0].bayName || ''
      } else if (queue.current) {
        nowNo = queue.current.no
        nowCar = queue.current.carNo || ''
      }

      this.setData({
        myUserId,
        waiting,
        calledList,
        myCalled,
        current: queue.current || null,
        myNo: myCalled ? myCalled.no : mine ? mine.no : '',
        aheadCount,
        // 一个工位约 15 分钟，粗略估算
        waitMin: aheadCount * 15,
        nowLabel,
        nowNo,
        nowCar,
        nowBay,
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
