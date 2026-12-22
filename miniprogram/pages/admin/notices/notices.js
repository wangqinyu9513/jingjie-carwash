const db = require('../../../utils/db')
const staff = require('../../../utils/staff')
const util = require('../../../utils/util')

const TYPE_TEXT = { notice: '公告', activity: '活动', system: '系统' }

Page({
  data: {
    ready: false,
    loading: false,
    canEdit: false,

    list: [],
    pinnedCount: 0,
    typeCounts: { notice: 0, activity: 0, system: 0 },

    // 弹层
    sheet: false,
    submitting: false,
    form: {
      id: '',
      type: 'notice',
      title: '',
      content: '',
      pinned: false,
      sort: '0',
    },
    typeTabs: [
      { value: 'notice', label: '公告' },
      { value: 'activity', label: '活动' },
      { value: 'system', label: '系统' },
    ],
  },

  async onLoad() {
    const allowed = await staff.guard()
    if (!allowed) return
    this.setData({ ready: true, canEdit: staff.isOwner() })
    this.load()
  },

  onShow() {
    if (this.data.ready && this.loadedOnce) this.load()
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },

  async load() {
    if (this.data.loading) return
    this.setData({ loading: true })
    try {
      const res = await db.adminNoticeList()
      this.loadedOnce = true
      const raw = (res && res.list) || []
      const list = raw.map((n) => this.decorate(n))
      const typeCounts = { notice: 0, activity: 0, system: 0 }
      list.forEach((n) => {
        if (typeCounts[n.type] !== undefined) typeCounts[n.type] += 1
      })
      this.setData({
        list,
        pinnedCount: list.filter((n) => n.pinned).length,
        typeCounts,
      })
    } catch (e) {
      util.toast(e.message || '加载失败')
    } finally {
      this.setData({ loading: false })
    }
  },

  decorate(n) {
    const type = TYPE_TEXT[n.type] ? n.type : 'notice'
    return {
      id: n.id || n._id || '',
      type,
      typeText: TYPE_TEXT[type],
      title: n.title || '',
      content: n.content || '',
      pinned: !!n.pinned,
      sort: Number(n.sort || 0),
      time: n.time || 0,
      timeText: n.time ? util.fromNow(n.time) : '',
    }
  },

  /* ---------------- 弹层 ---------------- */

  onCreate() {
    this.setData({
      sheet: true,
      submitting: false,
      form: { id: '', type: 'notice', title: '', content: '', pinned: false, sort: '0' },
    })
  },

  onEdit(e) {
    const index = e.currentTarget.dataset.index
    const item = this.data.list[index]
    if (!item) return
    this.setData({
      sheet: true,
      submitting: false,
      form: {
        id: item.id,
        type: item.type,
        title: item.title,
        content: item.content,
        pinned: item.pinned,
        sort: String(item.sort),
      },
    })
  },

  closeSheet() {
    this.setData({ sheet: false })
  },

  noop() {},

  onType(e) {
    this.setData({ 'form.type': e.currentTarget.dataset.type })
  },

  onTitle(e) {
    this.setData({ 'form.title': e.detail.value })
  },

  onContent(e) {
    this.setData({ 'form.content': e.detail.value })
  },

  onPinned(e) {
    this.setData({ 'form.pinned': !!e.detail.value })
  },

  onSort(e) {
    this.setData({ 'form.sort': String(e.detail.value || '').replace(/\D/g, '').slice(0, 3) })
  },

  async onSubmit() {
    if (this.data.submitting) return
    const f = this.data.form
    const title = (f.title || '').trim()
    const content = (f.content || '').trim()
    if (title.length < 2) return util.toast('标题至少 2 个字')
    if (content.length < 2) return util.toast('正文至少 2 个字')

    this.setData({ submitting: true })
    try {
      const sortVal = Number(f.sort || 0)
      await db.saveNotice({
        id: f.id || undefined,
        type: f.type,
        title,
        content,
        pinned: !!f.pinned,
        sort: Number.isFinite(sortVal) ? sortVal : 0,
      })
      util.toast(f.id ? '已保存' : '公告已发布')
      this.setData({ sheet: false, submitting: false })
      this.load()
    } catch (err) {
      this.setData({ submitting: false })
      util.toast(err.message || '保存失败')
    }
  },

  async onPin(e) {
    const id = e.currentTarget.dataset.id
    const pinned = !!e.currentTarget.dataset.pinned
    try {
      await db.pinNotice(id, !pinned)
      util.toast(!pinned ? '已置顶' : '已取消置顶')
      this.load()
    } catch (err) {
      util.toast(err.message || '操作失败')
    }
  },

  async onDelete(e) {
    const id = e.currentTarget.dataset.id
    const index = e.currentTarget.dataset.index
    const item = this.data.list[index]
    const yes = await util.confirm(`确定删除公告「${(item && item.title) || ''}」？删除后首页不再展示`, '删除公告')
    if (!yes) return
    try {
      await db.deleteNotice(id)
      util.toast('已删除')
      this.load()
    } catch (err) {
      util.toast(err.message || '删除失败')
    }
  },
})
