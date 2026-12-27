const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

/** 计费规则（与云端 gate.finish 一致）：起步价 5 元含 5 分钟，超出 0.5 元/分钟（不足 1 分钟按 1 分钟） */
const START_FEE = 5
const FREE_SECONDS = 5 * 60
const RATE_PER_MIN = 0.5
/** 再次开门时间窗：距上次开门（首次开门/上次再次开门）40 秒内才可再次开门 */
const REOPEN_WINDOW_MS = 40 * 1000

/** 实时费用 = 起步价 + 超时费 + 附加服务（一次洗车统一结算） */
function calcFee(seconds, extrasAmount) {
  const over = Math.max(0, Number(seconds || 0) - FREE_SECONDS)
  const time = over <= 0 ? 0 : Math.ceil(over / 60) * RATE_PER_MIN
  return Math.round((START_FEE + time + Number(extrasAmount || 0)) * 100) / 100
}

/**
 * 是否「人工洗车」订单（决定是否加载照片栏，2026-12-28 老板要求正面判定）：
 *   1) 自助计时单（gateBilling）→ 明确不是人工
 *   2) 服务 id / 名称带 self / 自助 → 明确不是人工
 *   3) 服务 id / 名称带 manual / 人工、或订单/工位明确标了人工 → 是人工
 *   4) 其余（判定不到）→ 不算人工，不加载照片栏（避免网络/字段缺失时误显示）
 */
function isManualWash(order) {
  if (!order) return false
  const id = String(order.serviceId || '')
  const name = String(order.serviceName || '')
  if (order.gateBilling) return false
  if (/self/i.test(id) || /自助/.test(name)) return false
  if (order.manual === true || order.isManual === true) return true
  if (/manual/i.test(id) || /人工/.test(name)) return true
  return false
}

Page({
  data: {
    orderId: '',
    order: {},
    running: false,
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
    // 照片栏（正面判定）：只有明确为「人工洗车」才加载，默认不加载
    isManual: false,
    busy: false,
    extras: [],
    extrasAmount: 0,
    extrasAmountText: '0.00',
    startFeeText: '5.00',
    // 再次开门：距上次开门的剩余时间（毫秒）；≤0 表示已超过再次开门时间，按钮不可用
    reopenRemainMs: 0,
    reopenExpired: true,
    reopenTip: '已超过再次开门时间',
  },

  onLoad(options) {
    this.setData({ orderId: options.orderId || '' })
    this.load()
  },

  onShow() {
    // 从相册/其它页面返回时恢复正计时与再次开门倒计时
    if (this.data.order && this.data.order.id && this.data.running) {
      this.startTimer()
      if (this.reopenDeadline && this.reopenDeadline > Date.now()) this.startReopenTimer()
    }
  },

  onHide() {
    this.stopTimer()
    this.stopReopenTimer()
  },

  onUnload() {
    this.stopTimer()
    this.stopReopenTimer()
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
      // 照片栏正面判定（2026-12-28）：只有明确是「人工洗车」才加载，
      // 自助计时单（扫码/点工位开门）与判定不到的一律不加载 —— 不再用「非自助即人工」的反向兜底
      const isManual = isManualWash(order)
      const extras = (Array.isArray(order.extras) ? order.extras : []).map((x) =>
        Object.assign({}, x, { amountText: util.money(Number(x.amount || 0)) })
      )
      this.setData({
        order,
        running: order.status === 'in_progress',
        photos: order.photos || [],
        isManual,
        extras,
        extrasAmount: Number(order.extrasAmount || 0),
        extrasAmountText: util.money(Number(order.extrasAmount || 0)),
        startFeeText: util.money(Number(order.startFee != null ? order.startFee : START_FEE)),
        startTimeText: order.startedAt ? this.hhmm(order.startedAt) : '--:--',
      })
      // 再次开门倒计时：用工位最近一次开门时间（lastOpenAt）算 40 秒窗口
      this.initReopenWindow(order)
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

  /* ---------------- 再次开门时间窗（距上次开门 40 秒内可用） ---------------- */

  /**
   * 初始化再次开门倒计时：
   * 用 gateScan 读取本工位 lastOpenAt 推出的剩余时间（云端/本地同构返回 reopenRemainMs）。
   * 若工位不存在或不是本人使用中 → 直接按已过期处理。
   */
  async initReopenWindow(order) {
    this.stopReopenTimer()
    if (!order || order.status !== 'in_progress' || !order.bayId) {
      this.setData({ reopenRemainMs: 0, reopenExpired: true })
      return
    }
    try {
      const s = await db.gateScan(auth.userId() || 'u_demo_001', order.bayId)
      const remain = Number(s.reopenRemainMs) || 0
      if (s.mode === 'reopen' && remain > 0) {
        this.reopenDeadline = Date.now() + remain
        this.startReopenTimer()
      } else {
        this.setData({ reopenRemainMs: 0, reopenExpired: true })
      }
    } catch (e) {
      this.setData({ reopenRemainMs: 0, reopenExpired: true })
    }
  },

  startReopenTimer() {
    if (!this.reopenDeadline) return
    const tick = () => {
      const remain = Math.max(0, this.reopenDeadline - Date.now())
      const expired = remain <= 0
      this.setData({ reopenRemainMs: remain, reopenExpired: expired })
      if (expired) this.stopReopenTimer()
    }
    tick()
    this.reopenTimer = setInterval(tick, 500)
  },

  stopReopenTimer() {
    if (this.reopenTimer) {
      clearInterval(this.reopenTimer)
      this.reopenTimer = null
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

  /* ---------------- 拍照（仅人工洗车加载；自助洗车不加载照片栏） ---------------- */

  choosePhoto() {
    if (!this.data.isManual) return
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
    // 再次开门时间窗：距上次开门超过 40 秒 → 按钮不可用，点击提示
    if (this.data.reopenExpired || !this.reopenDeadline || this.reopenDeadline - Date.now() <= 0) {
      this.setData({ reopenRemainMs: 0, reopenExpired: true })
      util.toast('已超过再次开门时间')
      return
    }
    if (this.data.busy) return
    this.setData({ busy: true })
    wx.showLoading({ title: '正在开门', mask: true })
    try {
      await db.gateOpen(auth.userId() || 'u_demo_001', { bayId: order.bayId, source: 'click' })
      wx.hideLoading()
      this.setData({ busy: false })
      // 再次开门成功：以本次开门时间为新的窗口起点，重新倒计时 40 秒
      this.reopenDeadline = Date.now() + REOPEN_WINDOW_MS
      this.startReopenTimer()
      wx.vibrateShort && wx.vibrateShort({ type: 'medium' })
      util.toast('已开门，计费继续')
    } catch (e) {
      wx.hideLoading()
      this.setData({ busy: false })
      const msg = (e && e.message) || '开门失败，请稍后重试'
      if (/超过再次开门时间|超过再次开门/.test(msg)) {
        this.setData({ reopenRemainMs: 0, reopenExpired: true })
        this.stopReopenTimer()
      }
      util.toast(msg)
    }
  },

  /* ---------------- 追加服务已下线（2026-12-28：洗车中页不再展示附加服务入口） ---------------- */

  /* ---------------- 结束洗车 ---------------- */

  /**
   * 结束洗车（2026-12-28 改版）：
   *   自助计时单 → 弹确认「确认结束？门开后 30 秒自动下落」→ 确定后直接 gate.finish 扣款结算
   *     → 直接进入订单详情（结束）页；不再经过 settle「确认支付」页面
   *   普通订单 → 仍走原「确认完成」流程
   */
  async onFinish() {
    const order = this.data.order
    if (!order || !order.id) return
    const isGate = !!order.gateBilling
    if (isGate && order.bayId) {
      if (this.data.busy) return
      const yes = await util.confirm('确认结束？门开后 30 秒自动下落', '结束洗车')
      if (!yes) return
      this.setData({ busy: true })
      wx.showLoading({ title: '正在结束并结算', mask: true })
      try {
        const userId = auth.userId() || 'u_demo_001'
        const r = await db.gateFinish(userId, order.bayId, { payMethod: 'balance' })
        wx.hideLoading()
        this.stopTimer()
        this.stopReopenTimer()
        this.setData({ busy: false, running: false })
        wx.vibrateShort && wx.vibrateShort({ type: 'medium' })
        wx.showToast({ title: `已开门，结算完成 ¥${util.money(r.totalPrice)}`, icon: 'none' })
        const oid = (r && r.orderId) || order.id
        setTimeout(() => {
          if (oid) wx.redirectTo({ url: `/pages/detail/detail?id=${oid}` })
          else wx.switchTab({ url: '/pages/records/records' })
        }, 900)
      } catch (e) {
        wx.hideLoading()
        this.setData({ busy: false })
        util.toast((e && e.message) || '结算失败，请重试')
      }
      return
    }
    const yes = await util.confirm('确认洗车已完成？结束后工位将释放。', '结束洗车')
    if (!yes) return

    wx.showLoading({ title: '结算中', mask: true })
    try {
      await db.finishOrder(order.id)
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
