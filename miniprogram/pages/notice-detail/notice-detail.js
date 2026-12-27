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
    notice: null,
    typeText: '公告',
    timeText: '',
    loading: true,
    notFound: false,
  },

  onLoad(options) {
    const id = decodeURIComponent((options && options.id) || '')
    this.noticeId = id
    this.load(id)
  },

  async load(id) {
    const userId = auth.userId() || 'u_demo_001'
    try {
      const list = (await db.listMessages(userId)) || []
      const hit = list.find((m) => String(m.id || m._id) === String(id))
      if (!hit) {
        this.setData({ loading: false, notFound: true })
        return
      }
      this.setData({
        notice: hit,
        typeText: TYPE_TEXT[hit.type] || '公告',
        timeText: util.formatDateTime(hit.time),
        loading: false,
        notFound: false,
      })
    } catch (e) {
      this.setData({ loading: false, notFound: true })
      util.toast(e.message || '加载失败')
    }
  },

  onRetry() {
    this.setData({ loading: true, notFound: false })
    this.load(this.noticeId)
  },
})
