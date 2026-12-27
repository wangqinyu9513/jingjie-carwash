const db = require('../../utils/db')
const util = require('../../utils/util')

Page({
  data: {
    categories: [
      { label: '全部', value: 'all' },
      { label: '自助洗车', value: 'self' },
      { label: '人工洗车', value: 'manual' },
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
    // 服务项目可能被门店后台改动，回来时刷新一次  onShow() {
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
    const list = current === 'all' ? all : all.filter((s) => s.category === current)
    this.setData({ list })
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
