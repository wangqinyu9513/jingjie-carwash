const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

/** 计费规则（与云端 gate.finish 一致）：起步价 5 元含 5 分钟，超出 0.5 元/分钟（不足 1 分钟按 1 分钟） */
const START_FEE = 5
const FREE_SECONDS = 5 * 60
const RATE_PER_MIN = 0.5

/** 实时费用 = 起步价 + 超时费 + 附加服务（一次洗车一张订单，结束后统一结算） */
function calcFee(seconds, extrasAmount) {
  const over = Math.max(0, Number(seconds || 0) - FREE_SECONDS)
  const time = over <= 0 ? 0 : Math.ceil(over / 60) * RATE_PER_MIN
  return Math.round((START_FEE + time + Number(extrasAmount || 0)) * 100) / 100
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
    extras: [],
    extrasAmount: 0,
    extrasAmountText: '0.00',
    startFeeText: '5.00',
    services: [],
    addOpen: false,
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
      const extras = Array.isArray(order.extras) ? order.extras : []
      this.setData({
        order,
        running: order.status === 'in_progress',
        photos: order.photos || [],
        isSelf,
        extras,
        extrasAmount: Number(order.extrasAmount || 0),
        extrasAmountText: util.money(Number(order.extrasAmount || 0)),
        startFeeText: util.money(Number(order.startFee != null ? order.startFee : START_FEE)),
        startTimeText: order.startedAt ? this.hhmm(order.startedAt) : '--:--',
      })
      if (order.status === 'in_progress' && order.startedAt) {
        this.startTimer()
      } else {
        // 已结束：展示结束时的用时与合计
        const sec = Number(order.usedSeconds || 0)
        const fee = order.totalPrice != null ? Number(order.totalPrice) : calcFee(sec, order.extrasAmount)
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
      const fee = calcFee(sec, this.data.extrasAmount)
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

  /* ---------------- 追加服务（加到当前订单，结束后统一结算） ---------------- */

  async onAddService() {
    const order = this.data.order
    if (!order || order.status !== 'in_progress') return
    if (!order.gateBilling) {
      util.toast('该订单不支持追加服务')
      return
    }
    if (this.data.addOpen) {
      this.setData({ addOpen: false })
      return
    }
    try {
      if (!this.data.services.length) {
        const catalog = await db.getCatalog()
        const list = (catalog.services || []).filter((s) => s.id !== 'svc_self' && s.id !== 'svc_self_plus')
        this.setData({ services: list })
      }
      this.setData({ addOpen: true })
    } catch (e) {
      util.toast((e && e.message) || '服务列表加载失败')
    }
  },

  async onPickService(e) {
    const svc = this.data.services[e.currentTarget.dataset.index]
    const order = this.data.order
    if (!svc || !order) return
    if (this.data.busy) return
    const yes = await util.confirm(`追加「${svc.name}」¥${util.money(svc.price)}？费用加到本次洗车订单，结束洗车时一并结算。`, '追加服务')
    if (!yes) return
    this.setData({ busy: true })
    wx.showLoading({ title: '提交中', mask: true })
    try {
      const r = await db.addOrderItem({ userId: auth.userId() || 'u_demo_001', serviceId: svc.id, qty: 1 })
      wx.hideLoading()
      this.setData({
        busy: false,
        addOpen: false,
        extras: r.extras || this.data.extras,
        extrasAmount: Number(r.extrasAmount || 0),
        extrasAmountText: util.money(Number(r.extrasAmount || 0)),
      })
      util.toast(`已追加，当前合计 ¥${util.money(r.totalPrice)}`)
      this.load()
    } catch (err) {
      wx.hideLoading()
      this.setData({ busy: false })
      util.toast((err && err.message) || '追加失败，请重试')
    }
  },

  /* ---------------- 结束洗车 ---------------- */

  async onFinish() {
    const order = this.data.order
    if (!order || !order.id) return
    const isGate = !!order.gateBilling
    const extrasAmount = Number(this.data.extrasAmount || 0)
    const feeNow = calcFee(this.data.elapsedSeconds, extrasAmount)
    const yes = await util.confirm(
      isGate
        ? `结束将开门（门开后 30 秒自动下落），并结算本次洗车：计时合计约 ¥${util.money(feeNow)}${extrasAmount > 0 ? `（含附加服务 ¥${util.money(extrasAmount)}）` : ''}。确定结束？`
        : '确认洗车已完成？结束后工位将释放。',
      '结束洗车'
    )
    if (!yes) return

    wx.showLoading({ title: '结算中', mask: true })
    try {
      if (isGate && order.bayId) {
        const r = await db.gateFinish(auth.userId() || 'u_demo_001', order.bayId)
        wx.hideLoading()
        wx.showToast({ title: `已开门，结算完成 ¥${util.money(r.totalPrice)}`, icon: 'none' })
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
