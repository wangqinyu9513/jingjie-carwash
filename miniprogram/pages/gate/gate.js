/**
 * 扫码开门 / 点击工位开门 结果页
 *
 * 入口（扫码进入后落到本页）：
 *   小程序码：onLoad(options.scene)  → scene=rules: bay_1 / bay=bay_1 / bayId=bay_1
 *   普通链接二维码：onLoad(options.q) → q=encodeURIComponent('https://.../gate?bay=bay_1')
 *   小程序内跳转：/pages/gate/gate?bay=bay_1
 *
 * 流程：登录 → 是否绑定车牌 → 判定工位状态 → 弹窗确认「是否开门」→ 调 gate.open → MQTT 下发 + 计费
 *   - 工位空闲：校验余额 ≥ 基础价（未充值 / 不足 → 提示充值，不能开门）→ 扣基础价 → 开始计费
 *   - 工位使用中且是本人 + 60 秒内首次重开：免确认直接开门，计费不停止，重新开始计费（仅一次）
 *   - 工位使用中且是本人 + 60 秒内再次重开（免确认已用）：确认后只开门，计费不停止、不重置
 *   - 工位使用中且是本人 + 超过 60 秒：确认后停止计费（结算时长费 0.3 元/分钟）并开门
 *   - 工位使用中且是他人：不予开门
 */
const db = require('../../utils/db')
const auth = require('../../utils/auth')
const util = require('../../utils/util')

const HERO = {
  loading: '正在检查工位状态…',
  needLogin: '请先登录',
  needPlate: '未绑定车牌',
  blocked: '暂不能开门',
  opened: '开门指令已下发',
  cancelled: '已取消',
  error: '操作失败',
}

Page({
  data: {
    bayId: '',
    bayName: '',
    gateId: '',
    state: 'loading',
    heroText: HERO.loading,
    message: '',
    mode: '',
    usedText: '',
    resultText: '',
    resultSub: '',
    basePrice: 0,
    ratePerMin: 0.3,
    busy: false,
  },

  onLoad(options) {
    const bayId = this.parseBay(options)
    if (!bayId) {
      this.setState('error', { message: '未识别到门二维码，请扫描工位门上的二维码' })
      return
    }
    this.setData({ bayId })
    this.run()
  },

  onShow() {
    // 从登录页返回后自动继续
    if (this.data.state === 'needLogin' && auth.isLoggedIn()) this.run()
  },

  /** 解析扫码参数，返回 bayId（如 bay_1） */
  parseBay(options) {
    const o = options || {}
    const pick = (v) => {
      const s = String(v || '').trim()
      if (/^bay_\w+$/.test(s)) return s
      const m = s.match(/bay(?:Id)?[=:](bay_\w+)/)
      return m ? m[1] : ''
    }
    let q = ''
    let scene = ''
    try {
      q = o.q ? decodeURIComponent(o.q) : ''
      scene = o.scene ? decodeURIComponent(o.scene) : ''
    } catch (e) {
      // 参数编码异常按原始串继续尝试
      q = o.q || ''
      scene = o.scene || ''
    }
    return o.bay || o.bayId || pick(q) || pick(scene) || ''
  },

  setState(state, extra) {
    this.setData(Object.assign({ state, heroText: HERO[state] || '' }, extra || {}))
  },

  /** 主流程：登录 → 拉状态 → 是否需要绑车牌 / 能否开门 → 确认 → 开门 */
  async run() {
    this.setState('loading', { message: '', usedText: '' })

    if (!auth.isLoggedIn()) {
      try {
        await auth.silentLogin()
      } catch (e) {
        // 静默登录失败交给 requireLogin 引导
      }
    }
    const logged = await auth.requireLogin('扫码开门需要先登录')
    if (!logged) {
      this.setState('needLogin')
      return
    }

    const userId = auth.userId() || 'u_demo_001'
    try {
      const s = await db.gateScan(userId, this.data.bayId)
      this.setData({
        bayName: s.bayName || '',
        gateId: s.gateId || '',
        mode: s.mode || '',
        basePrice: Number(s.basePrice || 0),
        ratePerMin: Number(s.ratePerMin || 0.3),
        usedText: s.startedAt && s.usedSeconds ? this.formatUsed(s.usedSeconds) : '',
      })

      // 1) 先看是否绑定车牌
      if (!s.hasPlate) {
        this.setState('needPlate', { message: '扫码开门前，请先在「我的」里绑定至少一个车牌' })
        return
      }
      // 2) 工位状态判定：他人使用中 / 停用 / 余额不足（未充值）→ 不能开门
      if (!s.canOpen) {
        const why =
          s.reason === 'busy'
            ? '该工位正在使用中，仅当前使用人可再次扫码开门'
            : s.reason === 'disabled'
            ? '该工位已停用，请换一个工位或联系门店'
            : s.reason === 'balance'
            ? `储值余额不足，还需充值 ¥${Number(s.needRecharge || 0).toFixed(2)}。开门需先支付「${s.serviceName || '自助精洗'}」基础价 ¥${Number(s.basePrice || 0).toFixed(2)}，此后 ¥${Number(s.ratePerMin || 0.3)}/分钟。`
            : '当前暂不能开门'
        this.setState('blocked', { message: why })
        return
      }
      // 3) 60 秒内同一人同一门首次重开：免确认直接开门（仅一次，门端会重新开始计费）
      if (s.noConfirm) {
        this.doOpen(true, s)
        return
      }
      // 4) 弹窗确认「是否开门」
      const isFinish = s.mode === 'finish'
      const isReopen = s.mode === 'reopen'
      let content = ''
      let title = ''
      if (isFinish) {
        const fee = s.timeFee
          ? `，当前时长费约 ¥${Number(s.timeFee).toFixed(2)}（合计约 ¥${Number(s.totalFee || Number(s.basePrice || 0) + Number(s.timeFee)).toFixed(2)}）`
          : ''
        content = `你正在使用${s.bayName}，已用时 ${this.formatUsed(s.usedSeconds)}${fee}。确认后将停止计费并打开车门。`
        title = '停止计费并开门？'
      } else if (isReopen) {
        content = `${s.bayName}计费中，60 秒内再次开门仅开门：计费不停止，也不重新计时。`
        title = '开门（计费继续）？'
      } else {
        content = `${s.bayName}当前空闲。确认开门后开始计费：「${s.serviceName || '自助精洗'}」基础价 ¥${Number(s.basePrice || 0).toFixed(2)} + 时长费 ¥${Number(s.ratePerMin || 0.3)}/分钟（不足 1 分钟按 1 分钟）。`
        title = '是否开门并开始计费？'
      }
      const yes = await util.confirm(content, title)
      if (!yes) {
        this.setState('cancelled', { message: '已取消，未开门' })
        return
      }
      this.doOpen(false, s)
    } catch (e) {
      this.setState('error', { message: (e && e.message) || '状态获取失败，请重试' })
    }
  },

  /** 真正开门：调 gate.open（云端校验 + 扣费 + MQTT 下发 + 记录） */
  async doOpen(repeat, scan) {
    if (this.data.busy) return
    this.setData({ busy: true })
    wx.showLoading({ title: '正在开门', mask: true })
    try {
      const r = await db.gateOpen(auth.userId() || 'u_demo_001', { bayId: this.data.bayId, source: 'scan' })
      wx.hideLoading()
      const isFinish = r.mode === 'finish'
      const isReopen = r.mode === 'reopen'
      const gate = this.data.gateId
      let resultText = ''
      let resultSub = ''
      if (isFinish) {
        const feeTxt = r.timeFee ? `，时长费 ¥${Number(r.timeFee).toFixed(2)}，本单合计 ¥${Number(r.totalPrice).toFixed(2)}` : ''
        resultText = '已停止计费并开门'
        resultSub = `本次使用 ${this.formatUsed(r.usedSeconds)}${feeTxt}，工位已释放`
      } else if (isReopen) {
        resultText = '已开门，计费继续'
        resultSub = r.resetBilling
          ? `门 ${gate} 号已收到开门指令；60 秒内再次开门已重新开始计费（免确认机会已用完）`
          : `门 ${gate} 号已收到开门指令；仅开门，计费不停止、不重新计时`
      } else {
        resultText = '已开门，开始计费'
        resultSub = `门 ${gate} 号已收到开门指令；基础价 ¥${Number(r.basePrice || 0).toFixed(2)}，此后 ¥${Number(r.ratePerMin || 0.3)}/分钟`
      }
      this.setData({ busy: false, mode: r.mode, usedText: '', resultText, resultSub })
      this.setState('opened')
      wx.vibrateShort && wx.vibrateShort({ type: 'medium' })
    } catch (e) {
      wx.hideLoading()
      this.setState('error', { message: (e && e.message) || '开门失败，请稍后重试' })
    }
  },

  formatUsed(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0))
    return `${Math.floor(s / 60)} 分 ${s % 60} 秒`
  },

  retry() {
    this.run()
  },

  goLogin() {
    wx.navigateTo({ url: '/pages/login/login' })
  },

  goBindPlate() {
    wx.switchTab({ url: '/pages/profile/profile' })
  },

  goHome() {
    wx.switchTab({ url: '/pages/home/home' })
  },
})
