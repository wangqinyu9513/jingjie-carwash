const db = require('../../../utils/db')
const staff = require('../../../utils/staff')
const util = require('../../../utils/util')

const CATEGORY_TEXT = { car: '汽车服务', moto: '摩托车服务', other: '其他服务', self: '汽车服务', manual: '汽车服务', addon: '其他服务' }

Page({
  data: {
    ready: false,
    loading: false,
    canEdit: false,
    showDeleted: false,

    list: [],
    activeCount: 0,
    deletedCount: 0,
    offCount: 0,

    // 弹层
    sheet: false,
    submitting: false,
    form: {
      id: '',
      name: '',
      category: 'car',
      price: '',
      unit: '次',
      duration: '',
      desc: '',
      blocks: [],
      tags: '',
      features: '',
      status: 'on',
      sort: '0',
    },
    categories: [
      { value: 'car', label: '汽车服务' },
      { value: 'moto', label: '摩托车服务' },
      { value: 'other', label: '其他服务' },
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
      const res = await db.adminServiceList()
      this.loadedOnce = true
      const raw = (res && res.list) || []
      const all = raw.map((s) => this.decorate(s))
      const active = all.filter((s) => !s.deleted)
      const shown = this.data.showDeleted ? all : active
      this.setData({
        list: shown,
        activeCount: active.length,
        offCount: active.filter((s) => s.status === 'off').length,
        deletedCount: all.length - active.length,
      })
    } catch (e) {
      util.toast(e.message || '加载失败')
    } finally {
      this.setData({ loading: false })
    }
  },

  decorate(s) {
    const category = CATEGORY_TEXT[s.category] ? s.category : 'car'
    return {
      id: s.id || s._id || '',
      name: s.name || '',
      category,
      categoryText: CATEGORY_TEXT[category],
      price: Number(s.price || 0),
      priceText: util.money(s.price || 0),
      unit: s.unit || '次',
      duration: Number(s.duration || 0),
      desc: s.desc || '',
      descBlocks: Array.isArray(s.descBlocks) ? s.descBlocks : [],
      tags: s.tags || [],
      features: s.features || [],
      status: s.status === 'off' ? 'off' : 'on',
      sort: Number(s.sort || 0),
      deleted: !!s.deleted,
      deletedAt: s.deletedAt || 0,
    }
  },

  /** 切换查看已删除（只做标记，服务数据仍留档，可恢复） */
  onToggleDeleted(e) {
    this.setData({ showDeleted: !!e.detail.value }, () => this.load())
  },

  /* ---------------- 弹层 ---------------- */

  onCreate() {
    this.setData({
      sheet: true,
      submitting: false,
      form: {
        id: '', name: '', category: 'car', price: '', unit: '次',
        duration: '', desc: '', blocks: [], tags: '', features: '', status: 'on', sort: '0',
      },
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
        name: item.name,
        category: item.category,
        price: item.price ? String(item.price) : '',
        unit: item.unit,
        duration: item.duration ? String(item.duration) : '',
        desc: item.desc,
        blocks: item.descBlocks && item.descBlocks.length
          ? item.descBlocks.map((b) => Object.assign({}, b))
          : (item.desc ? [{ type: 'text', text: item.desc }] : []),
        tags: (item.tags || []).join('、'),
        features: (item.features || []).join('、'),
        status: item.status,
        sort: String(item.sort),
      },
    })
  },

  closeSheet() {
    this.setData({ sheet: false })
  },

  noop() {},

  onFormInput(e) {
    const key = e.currentTarget.dataset.key
    if (!key) return
    if (key === 'status') {
      this.setData({ 'form.status': e.detail.value ? 'on' : 'off' })
      return
    }
    this.setData({ ['form.' + key]: e.detail.value })
  },

  onCategory(e) {
    this.setData({ 'form.category': e.currentTarget.dataset.category })
  },

  /** 服务说明图文编辑器：添加一段文字 */
  onAddTextBlock() {
    const blocks = (this.data.form.blocks || []).slice(0, 30)
    if (blocks.length >= 30) return util.toast('最多添加 30 段说明')
    blocks.push({ type: 'text', text: '' })
    this.setData({ 'form.blocks': blocks })
  },

  /** 服务说明图文编辑器：选择并上传一张图片（云端进云存储） */
  onAddImageBlock() {
    if ((this.data.form.blocks || []).length >= 30) return util.toast('最多添加 30 段说明')
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sizeType: ['compressed'],
      success: async (res) => {
        const file = res && res.tempFiles && res.tempFiles[0]
        if (!file) return
        try {
          const url = await db.uploadServiceImage(file.tempFilePath)
          const blocks = (this.data.form.blocks || []).concat([{ type: 'image', url }])
          this.setData({ 'form.blocks': blocks })
        } catch (err) {
          util.toast((err && err.message) || '图片上传失败')
        }
      },
    })
  },

  onBlockInput(e) {
    const index = Number(e.currentTarget.dataset.index)
    this.setData({ ['form.blocks[' + index + '].text']: e.detail.value })
  },

  onRemoveBlock(e) {
    const index = Number(e.currentTarget.dataset.index)
    const blocks = (this.data.form.blocks || []).slice()
    blocks.splice(index, 1)
    this.setData({ 'form.blocks': blocks })
  },

  onPreviewImage(e) {
    const url = e.currentTarget.dataset.url
    const urls = (this.data.form.blocks || []).filter((b) => b.type === 'image').map((b) => b.url)
    if (url) wx.previewImage({ current: url, urls: urls.length ? urls : [url] })
  },

  async onSubmit() {
    if (this.data.submitting) return
    const f = this.data.form
    const name = (f.name || '').trim()
    if (name.length < 2 || name.length > 40) return util.toast('服务名称需 2~40 个字')
    const price = Number(f.price)
    if (!Number.isFinite(price) || price < 0 || price > 9999) return util.toast('价格需在 0~9999 之间')

    const split = (s, max) =>
      String(s || '')
        .split(/[,，、\s]+/)
        .map((x) => x.trim())
        .filter(Boolean)
        .slice(0, max)

    // 图文块按顺序保存；文字块拼成 desc 摘要，兼容列表与旧版客户端
    const blocks = (f.blocks || [])
      .map((b) => {
        if (b.type === 'text') {
          const text = String(b.text || '').trim()
          return text ? { type: 'text', text: text.slice(0, 500) } : null
        }
        if (b.type === 'image' && b.url) return { type: 'image', url: b.url }
        return null
      })
      .filter(Boolean)
      .slice(0, 30)
    const descSummary = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').slice(0, 200)

    this.setData({ submitting: true })
    try {
      await db.saveService({
        id: f.id || undefined,
        name,
        category: f.category,
        price,
        unit: (f.unit || '').trim() || '次',
        duration: Math.round(Number(f.duration) || 0),
        desc: descSummary || (f.desc || '').trim(),
        descBlocks: blocks,
        tags: split(f.tags, 5),
        features: split(f.features, 10),
        status: f.status === 'off' ? 'off' : 'on',
        sort: Math.round(Number(f.sort) || 0),
      })
      util.toast(f.id ? '已保存' : '服务已创建')
      this.setData({ sheet: false, submitting: false })
      this.load()
    } catch (err) {
      this.setData({ submitting: false })
      util.toast(err.message || '保存失败')
    }
  },

  async onToggleStatus(e) {
    const id = e.currentTarget.dataset.id
    const status = e.currentTarget.dataset.status
    const item = this.data.list.find((s) => s.id === id)
    if (!item) return
    const next = status === 'on' ? 'off' : 'on'
    try {
      await db.saveService(Object.assign({}, item, { id, status: next }))
      util.toast(next === 'on' ? '已上架' : '已下架')
      this.load()
    } catch (err) {
      util.toast(err.message || '操作失败')
    }
  },

  async onDelete(e) {
    const id = e.currentTarget.dataset.id
    const index = e.currentTarget.dataset.index
    const item = this.data.list[index]
    const yes = await util.confirm(
      `确定标记删除「${(item && item.name) || ''}」？服务数据会保留留档、历史订单不受影响，仅前端不再展示`,
      '删除服务'
    )
    if (!yes) return
    try {
      await db.deleteService(id, false)
      util.toast('已标记删除（数据保留）')
      this.load()
    } catch (err) {
      util.toast(err.message || '操作失败')
    }
  },

  async onRestore(e) {
    const id = e.currentTarget.dataset.id
    const index = e.currentTarget.dataset.index
    const item = this.data.list[index]
    const yes = await util.confirm(`恢复「${(item && item.name) || ''}」并重新上架？`, '恢复服务')
    if (!yes) return
    try {
      await db.deleteService(id, true)
      util.toast('已恢复上架')
      this.load()
    } catch (err) {
      util.toast(err.message || '操作失败')
    }
  },
})
