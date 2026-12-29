const db = require('../../../utils/db')
const staff = require('../../../utils/staff')
const util = require('../../../utils/util')

/** 最长查询区间：1 年（366 天，含闰年） */
const MAX_DAYS = 366
/** 页面预览的订单条数（导出仍含全部） */
const PREVIEW_LIMIT = 100

function pad2(n) {
  return String(n).padStart(2, '0')
}

/** 时间戳 → 北京时间 YYYY-MM-DD */
function dateKey(ts) {
  const d = new Date((ts || Date.now()) + 8 * 3600000)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

/** YYYY-MM-DD 前后偏移天数 */
function shiftDay(key, delta) {
  return dateKey(util.dayStart(key) + delta * 86400000)
}

function rangeDays(start, end) {
  const s = util.dayStart(start)
  const e = util.dayStart(end)
  if (!s || !e) return 0
  return Math.round((e - s) / 86400000) + 1
}

Page({
  data: {
    ready: false,
    loading: false,
    exporting: false,
    today: '',
    start: '',
    end: '',
    preset: '30d',
    presets: [
      { key: '7d', label: '近 7 天' },
      { key: '30d', label: '近 30 天' },
      { key: 'month', label: '本月' },
      { key: 'year', label: '今年' },
    ],
    days: 0,
    summary: {
      orderCount: 0,
      revenueText: '0.00',
      refundCount: 0,
      refundAmountText: '0.00',
      netRevenueText: '0.00',
      avgTicketText: '0.00',
      cancelledCount: 0,
    },
    preview: [],
    total: 0,
  },

  async onLoad() {
    const allowed = await staff.guard()
    if (!allowed) return
    const today = dateKey()
    // 完整订单明细（导出用，避免把上千条放进 setData）
    this._list = []
    this.setData({ ready: true, today, start: shiftDay(today, -29), end: today, preset: '30d' })
    this.load()
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },

  /** 校验日期区间：开始 ≤ 结束，跨度 ≤ 366 天 */
  checkRange(start, end) {
    if (!start || !end) return '请选择开始和结束日期'
    if (!util.dayStart(start) || !util.dayStart(end)) return '日期格式不正确'
    if (util.dayStart(start) > util.dayStart(end)) return '开始日期不能晚于结束日期'
    if (rangeDays(start, end) > MAX_DAYS) return '查询区间最长 1 年（366 天），请缩短日期范围'
    return ''
  },

  async load() {
    if (this.data.loading) return
    const err = this.checkRange(this.data.start, this.data.end)
    if (err) {
      util.toast(err)
      return
    }
    this.setData({ loading: true })
    try {
      const res = await db.adminRevenue({ start: this.data.start, end: this.data.end })
      const s = res.summary || {}
      const list = (res.list || []).map((o) =>
        Object.assign({}, o, {
          timeText: util.formatDateTime(o.createdAt),
          priceText: util.money(o.price),
          refundText: util.money(o.refundAmount || 0),
          payText: o.payMethod === 'wxpay' ? '微信支付' : '余额/现金',
        })
      )
      this._list = list
      this.setData({
        days: res.days || rangeDays(this.data.start, this.data.end),
        total: res.total || list.length,
        preview: list.slice(0, PREVIEW_LIMIT),
        summary: {
          orderCount: Number(s.orderCount) || 0,
          revenueText: util.money(s.revenue),
          refundCount: Number(s.refundCount) || 0,
          refundAmountText: util.money(s.refundAmount),
          netRevenueText: util.money(s.netRevenue),
          avgTicketText: util.money(s.avgTicket),
          cancelledCount: Number(s.cancelledCount) || 0,
        },
      })
    } catch (e) {
      util.toast((e && e.message) || '查询失败')
    } finally {
      this.setData({ loading: false })
    }
  },

  onStartChange(e) {
    const start = e.detail.value
    const patch = { start }
    // 开始日期晚于结束日期时，结束日期跟着顺延到今天（或开始日期）
    if (util.dayStart(start) > util.dayStart(this.data.end)) patch.end = start > this.data.today ? this.data.today : start
    this.setData(patch)
  },

  onEndChange(e) {
    this.setData({ end: e.detail.value })
  },

  onPreset(e) {
    const key = e.currentTarget.dataset.key
    const today = this.data.today || dateKey()
    let start = shiftDay(today, -29)
    if (key === '7d') start = shiftDay(today, -6)
    else if (key === 'month') start = `${today.slice(0, 7)}-01`
    else if (key === 'year') start = `${today.slice(0, 4)}-01-01`
    this.setData({ preset: key, start, end: today }, () => this.load())
  },

  onQuery() {
    const err = this.checkRange(this.data.start, this.data.end)
    if (err) {
      util.toast(err)
      return
    }
    this.load()
  },

  /** 拼 CSV：顶部为统计区间与营业总额，随后是订单明细（导出内容 = 全部订单，不只是预览） */
  buildCsv() {
    const s = this.data.summary
    const esc = (v) => {
      const text = String(v === undefined || v === null ? '' : v)
      return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text
    }
    const row = (arr) => arr.map(esc).join(',')
    const lines = []
    lines.push(row(['统计区间', `${this.data.start} ~ ${this.data.end}（${this.data.days} 天）`]))
    lines.push(row(['营业总额（元）', s.revenueText]))
    lines.push(row(['已退款（元）', `${s.refundAmountText}（${s.refundCount} 笔）`]))
    lines.push(row(['净营业额（元）', s.netRevenueText]))
    lines.push(row(['有效订单数', s.orderCount]))
    lines.push(row(['客单价（元）', s.avgTicketText]))
    lines.push(row(['已取消订单数', s.cancelledCount]))
    lines.push('')
    lines.push(row(['订单号', '下单时间', '完成时间', '服务项目', '车牌号', '用户', '手机号', '支付方式', '订单金额', '退款金额', '状态']))
    ;(this._list || []).forEach((o) => {
      lines.push(
        row([
          o.id,
          util.formatDateTime(o.createdAt),
          o.finishedAt ? util.formatDateTime(o.finishedAt) : '',
          o.serviceName,
          o.carNo,
          o.nickName,
          o.phone,
          o.payMethod === 'wxpay' ? '微信支付' : '余额/现金',
          Number(o.price || 0).toFixed(2),
          Number(o.refundAmount || 0).toFixed(2),
          o.refunded ? '已退款' : (o.statusText || o.status || ''),
        ])
      )
    })
    return '\ufeff' + lines.join('\r\n')
  },

  copyCsv(csv) {
    wx.setClipboardData({
      data: csv.replace(/^\ufeff/, ''),
      success: () => util.toast('已复制表格内容，可粘贴到 Excel / WPS'),
    })
  },

  /** 导出：生成 CSV → 转发给好友（微信聊天里可直接用 Excel 打开）；不支持时退回复制内容 */
  async onExport() {
    if (this.data.exporting) return
    if (!this._list || !this._list.length) {
      util.toast('当前区间没有订单可导出')
      return
    }
    this.setData({ exporting: true })
    try {
      const csv = this.buildCsv()
      const fileName = `营业额_${this.data.start}_${this.data.end}.csv`
      const fs = typeof wx.getFileSystemManager === 'function' ? wx.getFileSystemManager() : null
      const base = wx.env && wx.env.USER_DATA_PATH
      if (!fs || !base) {
        this.copyCsv(csv)
        return
      }
      const filePath = `${base}/${fileName}`
      await new Promise((resolve, reject) => {
        fs.writeFile({ filePath, data: csv, encoding: 'utf8', success: resolve, fail: reject })
      })
      if (typeof wx.shareFileMessage !== 'function') {
        this.copyCsv(csv)
        return
      }
      wx.shareFileMessage({
        filePath,
        fileName,
        success: () => {},
        fail: (err) => {
          const msg = (err && err.errMsg) || ''
          if (msg.indexOf('cancel') >= 0) return
          this.copyCsv(csv)
        },
      })
    } catch (e) {
      util.toast('导出失败：' + ((e && (e.errMsg || e.message)) || '请重试'))
    } finally {
      this.setData({ exporting: false })
    }
  },
})
