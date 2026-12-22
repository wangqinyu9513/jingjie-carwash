/**
 * 通用格式化与交互工具
 * 所有函数都是纯函数或无副作用的薄封装，方便页面复用。
 */

function pad(n) {
  return String(n).padStart(2, '0')
}

/** 金额：12.00 / 12.5 → "12.00" */
function money(n) {
  const v = Number(n) || 0
  return v.toFixed(2)
}

/** 时间戳 → 2026-11-14 */
function formatDate(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/**
 * 'YYYY-MM-DD' → 当天北京时间 00:00:00.000 的时间戳（无效/空返回 0）
 * 用 UTC+8 计算，避免用户手机时区不同导致筛选边界偏移
 */
function dayStart(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim())
  if (!m) return 0
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - 8 * 3600000
}

/** 'YYYY-MM-DD' → 当天北京时间 23:59:59.999；无效/空返回 0 */
function dayEnd(dateStr) {
  const s = dayStart(dateStr)
  return s ? s + 86400000 - 1 : 0
}

/** 时间戳 → 11-14 09:30 */
function formatDateTime(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 时间戳 → 09:30:05（倒计时用） */
function formatClock(seconds) {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (h > 0) return `${pad(h)}:${pad(m)}:${pad(sec)}`
  return `${pad(m)}:${pad(sec)}`
}

/** 相对时间：刚刚 / 5 分钟前 / 3 天前 */
function fromNow(ts) {
  if (!ts) return ''
  const diff = Date.now() - ts
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hour = Math.floor(min / 60)
  if (hour < 24) return `${hour} 小时前`
  const day = Math.floor(hour / 24)
  if (day < 30) return `${day} 天前`
  return formatDate(ts)
}

/** 订单状态 → 文案与颜色 */
const ORDER_STATUS = {
  unpaid: { label: '待支付', tag: 'warn' },
  paid: { label: '待开始', tag: 'ok' },
  in_progress: { label: '洗车中', tag: 'accent' },
  done: { label: '已完成', tag: 'gray' },
  cancelled: { label: '已取消', tag: 'gray' },
}

function orderStatus(status) {
  return ORDER_STATUS[status] || { label: status, tag: 'gray' }
}

/** 车牌号脱敏：苏A·8D6K2 → 苏A·8**K2 */
function maskCarNo(carNo) {
  if (!carNo || carNo.length < 5) return carNo || ''
  return carNo.slice(0, 4) + '**' + carNo.slice(-2)
}

/** 手机号脱敏 */
function maskPhone(phone) {
  if (!phone || phone.length < 7) return phone || ''
  return phone.slice(0, 3) + '****' + phone.slice(-4)
}

/** 轻提示，统一时长，避免到处写 duration */
function toast(title, icon) {
  wx.showToast({ title, icon: icon || 'none', duration: 1800 })
}

/** 确认弹窗，Promise 化 */
function confirm(content, title) {
  return new Promise((resolve) => {
    wx.showModal({
      title: title || '提示',
      content,
      confirmColor: '#0B6E8F',
      success: (res) => resolve(!!res.confirm),
      fail: () => resolve(false),
    })
  })
}

/** 节流：onShow 高频请求用（对应错误对照 E-07） */
function throttle(fn, wait) {
  let last = 0
  return function throttled(...args) {
    const now = Date.now()
    if (now - last < wait) return undefined
    last = now
    return fn.apply(this, args)
  }
}

/** 生成未来 7 天日期选项 */
function nextDays(count) {
  const arr = []
  const week = ['日', '一', '二', '三', '四', '五', '六']
  for (let i = 0; i < (count || 7); i++) {
    const d = new Date(Date.now() + i * 86400000)
    arr.push({
      value: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      label: i === 0 ? '今天' : i === 1 ? '明天' : `周${week[d.getDay()]}`,
      sub: `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`,
    })
  }
  return arr
}

/** 营业时段：08:00 - 21:00，每 30 分钟一档 */
function timeSlots() {
  const arr = []
  for (let h = 8; h <= 21; h++) {
    arr.push(`${pad(h)}:00`)
    if (h < 21) arr.push(`${pad(h)}:30`)
  }
  return arr
}

module.exports = {
  pad,
  money,
  formatDate,
  dayStart,
  dayEnd,
  formatDateTime,
  formatClock,
  fromNow,
  orderStatus,
  maskCarNo,
  maskPhone,
  toast,
  confirm,
  throttle,
  nextDays,
  timeSlots,
}
