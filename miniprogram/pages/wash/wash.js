const db = require('../../utils/db')
const util = require('../../utils/util')

Page({
  data: {
    orderId: '',
    order: {},
    running: false,
    isOvertime: false,
    countdownText: '--:--',
    progress: 0,
    startTimeText: '--:--',
    endTimeText: '--:--',
    photos: [],
  },

  onLoad(options) {
    this.setData({ orderId: options.orderId || '' })
    this.load()
  },

  onShow() {
    // 从相册返回时重算倒计时，避免计时暂停
    this.startTimer()
  },

  onHide() {
    this.stopTimer()
  },

  onUnload() {
    this.stopTimer()
  },

  async load() {
    if (!this.data.orderId) {
      util.toast('订单不存在')
      return
    }
    try {
      const order = await db.getOrder(this.data.orderId)
      if (!order) {
        util.toast('订单不存在')
        return
      }
      this.setData({
        order,
        running: order.status === 'in_progress',
        photos: order.photos || [],
      })
      this.startTimer()
    } catch (e) {
      util.toast(e.message || '加载失败')
    }
  },

  /**
   * 倒计时基于订单 startedAt 做绝对时间计算，
   * 不累加本地 tick，避免息屏/后台回来后时间漂移。
   */
  startTimer() {
    this.stopTimer()
    const order = this.data.order
    if (!order || !order.startedAt) return

    const total = (order.duration || 15) * 60 * 1000
    const endAt = order.startedAt + total

    const tick = () => {
      const now = Date.now()
      const leftMs = endAt - now
      const leftSec = Math.floor(leftMs / 1000)
      const isOvertime = leftSec < 0
      const usedRatio = Math.min(1, Math.max(0, (now - order.startedAt) / total))

      this.setData({
        isOvertime,
        running: this.data.order.status === 'in_progress',
        countdownText: isOvertime
          ? '+' + util.formatClock(Math.abs(leftSec))
          : util.formatClock(leftSec),
        progress: Math.round(usedRatio * 100),
      })
    }

    this.setData({
      startTimeText: this.hhmm(order.startedAt),
      endTimeText: this.hhmm(endAt),
    })
    tick()
    this.timer = setInterval(tick, 1000)
  },

  stopTimer() {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  },

  hhmm(ts) {
    const d = new Date(ts)
    return util.pad(d.getHours()) + ':' + util.pad(d.getMinutes())
  },

  /* ---------------- 拍照 ---------------- */

  choosePhoto() {
    const remain = 6 - this.data.photos.length
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      sizeType: ['compressed'],
      success: async (res) => {
        const paths = res.tempFiles.map((f) => f.tempFilePath)
        wx.showLoading({ title: '上传中', mask: true })
        try {
          const uploaded = await db.uploadPhotos(paths, this.data.orderId)
          const photos = this.data.photos.concat(
            uploaded.map((u) => ({ fileID: u.fileID, tempUrl: u.tempUrl || u.fileID }))
          )
          this.setData({ photos })
          wx.hideLoading()
          util.toast('已保存')
        } catch (e) {
          wx.hideLoading()
          util.toast('上传失败，请重试')
        }
      },
    })
  },

  previewPhoto(e) {
    const idx = e.currentTarget.dataset.index
    const urls = this.data.photos.map((p) => p.tempUrl || p.fileID)
    wx.previewImage({ current: urls[idx], urls })
  },

  async removePhoto(e) {
    const idx = e.currentTarget.dataset.index
    const yes = await util.confirm('删除这张照片？')
    if (!yes) return
    const photos = this.data.photos.slice()
    photos.splice(idx, 1)
    this.setData({ photos })
  },

  /* ---------------- 结束洗车 ---------------- */

  async onFinish() {
    const yes = await util.confirm(
      this.data.isOvertime
        ? '已经超时，结束后按原价结算，不再额外计费。确认结束吗？'
        : '确认洗车已完成？结束后工位将释放。',
      '结束洗车'
    )
    if (!yes) return

    wx.showLoading({ title: '结算中', mask: true })
    try {
      await db.finishOrder(this.data.orderId)
      wx.hideLoading()
      wx.showToast({ title: '洗车完成', icon: 'success' })
      setTimeout(() => {
        wx.switchTab({ url: '/pages/records/records' })
      }, 900)
    } catch (e) {
      wx.hideLoading()
      util.toast(e.message || '结算失败')
    }
  },

  goRecords() {
    wx.switchTab({ url: '/pages/records/records' })
  },

  onShareAppMessage() {
    return {
      title: '净界自助洗车 · 自己动手，一次只要 12 元',
      path: '/pages/home/home',
    }
  },
})
