const db = require('../../../utils/db')
const staff = require('../../../utils/staff')
const util = require('../../../utils/util')

Page({
  data: {
    ready: false,
    waiting: [],
    called: [],
    serving: [],
    idleBays: [],
  },

  async onLoad() {
    const allowed = await staff.guard()
    if (!allowed) return
    this.setData({ ready: true })
    this.load()
    this.startPoll()
  },

  onShow() {
    if (this.data.ready && this.loadedOnce) this.load()
    this.startPoll()
  },

  onHide() {
    this.stopPoll()
  },

  onUnload() {
    this.stopPoll()
  },

  /** 排队变化快，15 秒轮询；离开页面立即清理（错误对照 E-09） */
  startPoll() {
    this.stopPoll()
    if (!this.data.ready) return
    this.pollTimer = setInterval(() => this.load(true), 15000)
  },

  stopPoll() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  },

  async load(silent) {
    try {
      const res = await db.adminQueue()
      this.loadedOnce = true
      this.setData({
        waiting: (res.waiting || []).map((q) => Object.assign({}, q, {
          waitMin: q.waitMin || 0,
        })),
        called: (res.called || []).map((q) => Object.assign({}, q, {
          waitMin: q.waitMin || 0,
        })),
        serving: (res.serving || []).map((q) =>
          Object.assign({}, q, {
            serveMin: q.startedAt ? Math.max(0, Math.floor((Date.now() - q.startedAt) / 60000)) : 0,
          })
        ),
        idleBays: res.idleBays || [],
      })
    } catch (e) {
      if (!silent) util.toast(e.message || '加载失败')
    }
  },

  /**
   * 叫号：有多个空闲工位时让店员挑一个，
   * 没有空闲工位也允许叫号——现场经常是「先叫人、再腾位置」。
   */
  async onCall(e) {
    const { id, no } = e.currentTarget.dataset
    const bays = this.data.idleBays || []

    if (bays.length === 0) {
      const yes = await util.confirm(`当前没有空闲工位，仍要为 ${no} 叫号吗？`, '叫号')
      if (!yes) return
      return this.doCall(id, '', no)
    }

    // showActionSheet 最多 6 项，工位多时留最后一项「不指定」
    const list = bays.slice(0, 5)
    const items = list.map((b) => b.name)
    if (bays.length <= 5) items.push('暂不指定工位')

    wx.showActionSheet({
      itemList: items,
      success: (res) => {
        const bay = list[res.tapIndex]
        this.doCall(id, bay ? bay.id : '', no)
      },
    })
  },

  async doCall(id, bayId, no) {
    try {
      await db.callQueue(id, bayId)
      const bay = (this.data.idleBays || []).find((b) => b.id === bayId)
      util.toast(`${no} 已叫号${bay ? '，' + bay.name : ''}`)
      this.load()
    } catch (e) {
      util.toast(e.message || '叫号失败')
    }
  },

  async onSkip(e) {
    const { id, no } = e.currentTarget.dataset
    const yes = await util.confirm(`确认将 ${no} 过号？用户需重新取号。`, '过号')
    if (!yes) return
    try {
      await db.skipQueue(id, '店员手动过号')
      util.toast('已过号')
      this.load()
    } catch (err) {
      util.toast(err.message || '操作失败')
    }
  },

  async onStart(e) {
    const id = e.currentTarget.dataset.id
    try {
      await db.startQueueService(id)
      util.toast('已开始服务')
      this.load()
    } catch (err) {
      util.toast(err.message || '操作失败')
    }
  },

  async onFinish(e) {
    const id = e.currentTarget.dataset.id
    const yes = await util.confirm('确认该车辆已完成洗车？工位将被释放。', '完成服务')
    if (!yes) return
    try {
      await db.finishQueueService(id)
      util.toast('已完成')
      this.load()
    } catch (err) {
      util.toast(err.message || '操作失败')
    }
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },
})
