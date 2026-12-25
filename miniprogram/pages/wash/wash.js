const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

/** 计费规则（与云端 gate.finish 一致）：起步价 5 元含 5 分钟，超出 0.5 元/分钟（不足 1 分钟按 1 分钟） */
const START_FEE = 5
const FREE_SECONDS = 5 * 60
const RATE_PER_MIN = 0.5

/** 实时费用 */
function calcFee(seconds) {
  const over = Math.max(0, Number(seconds || 0) - FREE_SECONDS)
  if (over <= 0) return START_FEE
  return Math.round((START_FEE + Math.ceil(over / 60) * RATE_PER_MIN) * 100) / 100
}

Page({
  data: {
    orderId: '',
    order: {},
    running: false,
    isOvertime: false,
    elapsedText: '00:00',
    elapsedSeconds: 0,
    fee: START_FEE,
    feeText: '5.00',
    startFee: START_FEE,
    ratePerMin: RATE_PER_MIN,
    freeMinutes: 5,
    progress: 0,
    startTimeText: '--:--',
    photos: [],
    isSelf: false,
    busy: false,
  },

  onLoad(options) {
    this.setData({ orderId: options.orderId || '' })
    this.load()
  },

  onShow() {
    // 从相册/其它页面返回时恢复正计时
    if (this.data.order && this.data.order.id && this.data.running) this.startTimer()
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
      const isSelf =
        !!order.gateBilling ||
        order.serviceId === 'svc_self' ||
        /自助/.test(String(order.serviceName || ''))
      this.setData({
        order,
        running: order.status === 'in_progress',
        photos: order.photos || [],
        isSelf,
        startTimeText: order.startedAt ? this.hhmm(order.startedAt) : '--:--',
      })
      if (order.status === 'in_progress' && order.startedAt) {
        this.startTimer()
      } else {
        // 已结束：展示结束时的用时与合计
        const sec = Number(order.usedSeconds || 0)
        const fee = order.totalPrice != null ? Number(order.totalPrice) : calcFee(sec)
        this.setData({
          elapsedSeconds: sec,
          elapsedText: this.formatElapsed(sec),
          fee,
          feeText: util.money(fee),
          isOvertime: sec > FREE_SECONDS,
          progress: 100,
        })
      }
    } catch (e) {
      util.toast(e.message || '加载失败')
    }
  },

  /**
   * 正计时：从开门（order.startedAt）起向上计时，每秒刷新已用时间与实时费用。
   * 用绝对时间戳计算，不累加 tick，息屏/后台回来后不漂移。
   */
  startTimer() {
    this.stopTimer()
    const order = this.data.order
    if (!order || !order.startedAt) return

    const tick = () => {
      const sec = Math.max(0, Math.floor((Date.now() - order.startedAt) / 1000))
      const fee = calcFee(sec)
      this.setData({
        elapsedSeconds: sec,
        elapsedText: this.formatElapsed(sec),
        fee,
        feeText: util.money(fee),
        isOvertime: sec > FREE_SECONDS,
        progress: Math.min(100, Math.round((sec / FREE_SECONDS) * 100)),
      })
    }
    tick()
    this.timer = setInterval(tick, 1000)
  },

  stopTimer() {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  },

  formatElapsed(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0))
    const h = Math.floor(s / 3600)
    const m = Math.floor((s % 3600) / 60)
    const r = s % 60
    return h > 0 ? `${h}:${util.pad(m)}:${util.pad(r)}` : `${util.pad(m)}:${util.pad(r)}`
  },

  hhmm(ts) {
    const d = new Date(ts)
    return util.pad(d.getHours()) + ':' + util.pad(d.getMinutes())
  },

  /* ---------------- 拍照（仅人工洗车；自助洗车隐藏） ---------------- */

  choosePhoto() {
    if (this.data.isSelf) return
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

  /* ---------------- 再次开门（洗车中，计费继续） ---------------- */

  async onReopen() {
    const order = this.data.order
    if (!order || !order.bayId) {
      util.toast('工位信息缺失，请重新扫码')
      return
    }
    if (this.data.busy) return
    this.setData({ busy: true })
    wx.showLoading({ title: '正在开门', mask: true })
    try {
      await db.gateOpen(auth.userId() || 'u_demo_001', { bayId: order.bayId, source: 'click' })
      wx.hideLoading()
      this.setData({ busy: false })
      wx.vibrateShort && wx.vibrateShort({ type: 'medium' })
      util.toast('已开门，计费继续')
    } catch (e) {
      wx.hideLoading()
      this.setData({ busy: false })
      util.toast((e && e.message) || '开门失败，请稍后重试')
    }
  },

  /* ---------------- 结束洗车 ---------------- */

  async onFinish() {
    const order = this.data.order
    if (!order || !order.id) return
    const isGate = !!order.gateBilling
    const yes = await util.confirm(
      isGate ? '确定开门？门开后30秒自动下落。' : '确认洗车已完成？结束后工位将释放。',
      '结束洗车'
    )
    if (!yes) return

    wx.showLoading({ title: '结算中', mask: true })
    try {
      if (isGate && order.bayId) {
        const r = await db.gateFinish(auth.userId() || 'u_demo_001', order.bayId)
        wx.hideLoading()
        wx.showToast({ title: `结算完成 ¥${util.money(r.totalPrice)}`, icon: 'none' })
        setTimeout(() => {
          wx.redirectTo({ url: `/pages/detail/detail?id=${order.id}` })
        }, 800)
      } else {
        await db.finishOrder(order.id)
        wx.hideLoading()
        wx.showToast({ title: '洗车完成', icon: 'success' })
        setTimeout(() => {
          wx.switchTab({ url: '/pages/records/records' })
        }, 900)
      }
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
