const db = require('../../utils/db')
const util = require('../../utils/util')

Page({
  data: {
    list: [],
    canUpload: true,
  },

  onLoad() {
    this.load()
  },

  async load() {
    try {
      const list = await db.listPhotos()
      this.setData({ list: list || [] })
    } catch (e) {
      util.toast(e.message || '加载失败')
    }
  },

  onPreview(e) {
    const list = this.data.list.filter((p) => p.thumb)
    if (list.length === 0) {
      util.toast('暂无可预览的照片')
      return
    }
    const idx = e.currentTarget.dataset.index
    const urls = list.map((p) => p.thumb)
    const current = (this.data.list[idx] && this.data.list[idx].thumb) || urls[0]
    wx.previewImage({ current, urls })
  },

  onUpload() {
    // 门店照片属门店内容，正式环境应走审核后台，小程序端仅开放门店账号上传
    util.toast('照片由门店统一上传，如需上传请联系管理员开通权限')
  },
})
