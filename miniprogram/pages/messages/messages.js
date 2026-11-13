const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

const TYPE_TEXT = {
  notice: '公告',
  activity: '活动',
  system: '系统',
}

Page({
  data: {
    list: [],
    unread: 0,
  },

  onShow() {
    this.load()
  },

  async load() {
    const userId = auth.userId() || 'u_demo_001'
    try {
      const raw = await db.listMessages(userId)
      const list = (raw || []).map((m) => ({
        ...m,
        typeText: TYPE_TEXT[m.type] || '通知',
        timeText: util.fromNow(m.time),
        expanded: false,
      }))
      this.setData({ list, unread: list.filter((m) => !m.read).length })
    } catch (e) {
      util.toast(e.message || '加载失败')
    }
  },

  /** 点击展开正文，同时标记已读 */
  onToggle(e) {
    const index = e.currentTarget.dataset.index
    const key = `list[${index}]`
    const item = this.data.list[index]
    this.setData({
      [`${key}.expanded`]: !item.expanded,
      [`${key}.read`]: true,
    })
    this.setData({ unread: this.data.list.filter((m) => !m.read).length })
  },

  async onReadAll() {
    const userId = auth.userId() || 'u_demo_001'
    try {
      await db.markMessagesRead(userId)
      const list = this.data.list.map((m) => ({ ...m, read: true }))
      this.setData({ list, unread: 0 })
      util.toast('已全部标记为已读')
    } catch (e) {
      util.toast(e.message || '操作失败')
    }
  },
})
