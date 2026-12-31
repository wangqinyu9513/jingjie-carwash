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
      confirmColor: '#79933D',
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

/** 预约固定三时段（2026-12-30）：08:00-12:00 / 12:00-16:00 / 16:00-20:00 */
const BOOKING_SLOTS = [
  { time: '08:00', label: '08:00-12:00' },
  { time: '12:00', label: '12:00-16:00' },
  { time: '16:00', label: '16:00-20:00' },
]

/** 某个预约时间的时段文案（兼容旧数据 08:30 → 08:00-12:00） */
function bookingSlotLabel(time) {
  const t = String(time || '')
  const hit = BOOKING_SLOTS.find((x) => x.time === t)
  if (hit) return hit.label
  const m = /^(\d{1,2}):(\d{2})$/.exec(t)
  if (!m) return t
  const a = Number(m[1]) * 60 + Number(m[2])
  if (a < 12 * 60) return '08:00-12:00'
  if (a < 16 * 60) return '12:00-16:00'
  if (a < 20 * 60) return '16:00-20:00'
  return t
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

/**
 * 预约的日期键（YYYY-MM-DD）
 * - 新数据直接存 date（YYYY-MM-DD）
 * - 老数据 date 里存的是「今天 / 明天 / 周X」：按 createdAt 折算成具体日期，避免永远显示「今天」
 */
function bookingDateKey(b) {
  const raw = String((b && b.date) || '').trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw
  const base = Number((b && b.createdAt) || Date.now())
  const d = new Date(base)
  if (raw === '今天') return formatDate(base)
  if (raw === '明天') return formatDate(base + 86400000)
  const m = /^周([日一二三四五六])$/.exec(raw)
  if (m) {
    const target = '日一二三四五六'.indexOf(m[1])
    const delta = (target - d.getDay() + 7) % 7
    return formatDate(base + delta * 86400000)
  }
  return raw
}

/** 预约时间展示：MM-DD HH:mm（与洗车订单卡片的时间格式一致） */
function bookingTimeText(b) {
  const key = bookingDateKey(b)
  const md = /^\d{4}-\d{2}-\d{2}$/.test(key) ? key.slice(5) : key
  return `${md} ${(b && b.time) || ''}`.trim()
}

/**
 * 预约号展示：新数据为 13 位（YY + 8 位时间 + 3 位随机，与订单号 JJ… 等长，前缀换 JJ 即可当订单号）
 * 老数据没有 no 时，用 id 后 11 位补一个同长度的，避免界面出现 32 位长 id
 */
function bookingNo(b) {
  if (b && b.no) return String(b.no)
  const hex = String((b && (b.id || b._id)) || '')
    .replace(/[^0-9a-zA-Z]/g, '')
    .toUpperCase()
  return 'YY' + hex.slice(-11).padStart(11, '0')
}

/** 线上云函数 api 版本过旧时的一键部署指引（可复制发到电脑照做） */
const DEPLOY_STEPS = [
  '1. 电脑打开微信开发者工具，导入「塔塔车」项目',
  '2. 左侧文件树右键 cloudfunctions/api → 「上传并部署：云端安装依赖」',
  '3. 等底部提示上传成功（约 1~2 分钟），再点工具栏「编译」重新进入小程序',
  '4. 验证：进入「我的 → 门店管理」，不再弹版本过旧提示、点工位「开门」成功',
  '命令行等价：tcb fn deploy api -e <你的云环境ID>',
].join('\n')

function showDeployGuide(detail, version) {
  const head = version
    ? `线上云函数 api 版本为 ${version}，需要 20270101.2。`
    : detail
      ? `线上云函数缺少 ${detail}。`
      : '线上云函数 api 版本过旧。'
  wx.showModal({
    title: '请重新部署云函数 api',
    content: `${head}最新版本 20270101.2 已包含工位开门、充值档位、门店保存、预约取消与选工位、禁止预约、已过时段置灰、昵称修改、头像上传自建存储、服务图文说明、微信支付查单核验等接口。\n\n请在电脑微信开发者工具中右键 cloudfunctions/api →「上传并部署：云端安装依赖」，等上传成功后重新编译小程序。`,
    confirmText: '复制步骤',
    cancelText: '知道了',
    success(res) {
      if (res.confirm) {
        wx.setClipboardData({
          data: DEPLOY_STEPS,
          success() {
            toast('部署步骤已复制，发到电脑照着做即可')
          },
        })
      }
    },
  })
}

module.exports = {
  showDeployGuide,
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
  BOOKING_SLOTS,
  bookingSlotLabel,
  timeSlots,
  bookingDateKey,
  bookingTimeText,
  bookingNo,
}
