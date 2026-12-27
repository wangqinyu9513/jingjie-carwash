const db = require('../../utils/db')
const util = require('../../utils/util')

Page({
  data: {
    categories: [
      { label: '全部', value: 'all' },
      { label: '汽车服务', value: 'car' },
      { label: '摩托车服务', value: 'moto' },
    ],
    current: 'all',
    all: [],
    list: [],
  },

  onLoad() {
    this.load()
  },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().setData({ selected: 1 })
    // 服务项目可能被门店后台改动，回来时刷新一次
    this.load()
  },

  async load() {
    try {
      const catalog = await db.getCatalog()
      const all = catalog.services || []
      this.setData({ all }, () => this.applyFilter())
    } catch (e) {
      util.toast(e.message || '加载失败')
    }
  },

  applyFilter() {
    const { all, current } = this.data
    const list = current === 'all' ? all : all.filter((s) => this.categoryOf(s) === current)
    this.setData({ list })
  },

  /** 分类归并：普通自助/人工 → 汽车服务；摩托车相关 → 摩托车服务（兼容旧数据） */
  categoryOf(s) {
    const raw = String(s && (s.category || s.categoryName || '')).toLowerCase()
    const text = String((s && s.name) || '')
    if (raw === 'moto' || raw === 'motorcycle' || /摩托|机车/.test(text)) return 'moto'
    return 'car'
  },

  onCategory(e) {
    const value = e.currentTarget.dataset.value
    if (value === this.data.current) return
    this.setData({ current: value }, () => this.applyFilter())
  },

  goDetail(e) {
    const id = e.currentTarget.dataset.id
    wx.navigateTo({ url: `/pages/service-detail/service-detail?id=${id}` })
  },

  onShareAppMessage() {
    return {
      title: '净界自助洗车 · 自助 12 元起，人工 39 元起',
      path: '/pages/services/services',
    }
  },
})
