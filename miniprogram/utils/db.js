/**
 * 统一数据访问层（Data Access Layer）
 *
 * 设计目标：页面层永远只调用 db.xxx()，不关心数据落在哪儿。
 *   - local 模式：写 wx.setStorageSync，零配置即可在开发者工具里跑通全流程
 *   - cloud 模式：走云函数 `api`，数据落云数据库，照片落云存储
 *
 * 切换方式：改 app.js 里 globalData.dataSource = 'cloud'，并把 project.config.json
 * 的 appid 换成你自己的正式 AppID、在开发者工具中开通云开发环境。
 *
 * 📌 云函数统一入口约定：wx.cloud.callFunction({ name: 'api', data: { action, payload } })
 *    返回 { code: 0, data } 为成功，其余为失败。
 */

const store = require('./store')

const COLLECTIONS = {
  ORDERS: 'orders',
  BOOKINGS: 'bookings',
  BALANCE_LOGS: 'balance_logs',
  USERS: 'users',
  MESSAGES: 'messages',
  SERVICES: 'services',
  PHOTOS: 'photos',
}

let cloudReady = false

function app() {
  return getApp()
}

function isCloud() {
  const g = app()
  return !!(g && g.globalData && g.globalData.dataSource === 'cloud')
}

function ensureCloud() {
  if (!cloudReady && wx.cloud) {
    wx.cloud.init({ traceUser: true })
    cloudReady = true
  }
}

/**
 * 云函数调用封装：统一错误处理，避免每个页面都写 try/catch。
 */
async function call(name, data) {
  ensureCloud()
  const res = await wx.cloud.callFunction({ name, data })
  const result = (res && res.result) || {}
  if (result.code !== 0) {
    const err = new Error(result.message || '服务异常')
    err.code = result.code
    throw err
  }
  return result.data
}

/** 生成订单号：JJ + yyyyMMddHHmmss + 4 位随机 */
function makeOrderId() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  const ts =
    d.getFullYear() +
    p(d.getMonth() + 1) +
    p(d.getDate()) +
    p(d.getHours()) +
    p(d.getMinutes()) +
    p(d.getSeconds())
  return 'JJ' + ts + String(Math.floor(Math.random() * 9000) + 1000)
}

/* ------------------------------------------------------------------ *
 * 读接口
 * ------------------------------------------------------------------ */

/** 门店与全部服务项目 */
async function getCatalog() {
  if (isCloud()) {
    return call('api', { action: 'catalog.get' })
  }
  return {
    shop: store.getShop(),
    services: store.getServices(),
    bays: store.getBays(),
  }
}

/** 首页聚合：余额、进行中订单、工位占用、最近公告 */
async function getHomeSummary(userId) {
  if (isCloud()) {
    return call('api', { action: 'home.summary', payload: { userId } })
  }
  const orders = store.getOrders(userId)
  const running = orders.find((o) => o.status === 'in_progress' || o.status === 'paid')
  return {
    balance: store.getBalance(userId),
    runningOrder: running || null,
    bays: store.getBays(),
    notices: store.getNotices(),
    orderCount: orders.length,
  }
}

/** 我的订单列表 */
async function listOrders(userId, status) {
  if (isCloud()) {
    return call('api', { action: 'order.list', payload: { userId, status } })
  }
  let list = store.getOrders(userId)
  if (status && status !== 'all') {
    list = list.filter((o) => o.status === status)
  }
  return list
}

/** 单笔订单详情 */
async function getOrder(orderId) {
  if (isCloud()) {
    return call('api', { action: 'order.get', payload: { orderId } })
  }
  return store.getOrder(orderId)
}

/** 预约列表 */
async function listBookings(userId) {
  if (isCloud()) {
    return call('api', { action: 'booking.list', payload: { userId } })
  }
  return store.getBookings(userId)
}

/** 排号队列 */
async function listQueue() {
  if (isCloud()) {
    return call('api', { action: 'queue.list' })
  }
  return store.getQueue()
}

/** 储值流水 */
async function listBalanceLogs(userId) {
  if (isCloud()) {
    return call('api', { action: 'balance.logs', payload: { userId } })
  }
  return store.getBalanceLogs(userId)
}

/** 消息中心 */
async function listMessages(userId) {
  if (isCloud()) {
    return call('api', { action: 'message.list', payload: { userId } })
  }
  return store.getMessages(userId)
}

/** 洗车门店照片墙 */
async function listPhotos() {
  if (isCloud()) {
    return call('api', { action: 'photo.list' })
  }
  return store.getPhotos()
}

/* ------------------------------------------------------------------ *
 * 写接口
 * ------------------------------------------------------------------ */

/**
 * 创建订单（含储值扣款）
 * @param {object} p { userId, serviceId, bayId, carNo, payMethod: 'balance' | 'wxpay' }
 */
async function createOrder(p) {
  if (isCloud()) {
    return call('api', { action: 'order.create', payload: p })
  }
  return store.createOrder(p)
}

/** 开门指令（写入开门记录并返回工位口令） */
async function openDoor(p) {
  if (isCloud()) {
    return call('api', { action: 'door.open', payload: p })
  }
  return store.openDoor(p)
}

/** 结束洗车 / 完成订单 */
async function finishOrder(orderId) {
  if (isCloud()) {
    return call('api', { action: 'order.finish', payload: { orderId } })
  }
  return store.finishOrder(orderId)
}

/** 取消订单 */
async function cancelOrder(orderId, reason) {
  if (isCloud()) {
    return call('api', { action: 'order.cancel', payload: { orderId, reason } })
  }
  return store.cancelOrder(orderId, reason)
}

/** 创建预约 */
async function createBooking(p) {
  if (isCloud()) {
    return call('api', { action: 'booking.create', payload: p })
  }
  return store.createBooking(p)
}

/** 取消预约 */
async function cancelBooking(bookingId) {
  if (isCloud()) {
    return call('api', { action: 'booking.cancel', payload: { bookingId } })
  }
  return store.cancelBooking(bookingId)
}

/** 取号排队 */
async function takeQueueNumber(userId) {
  if (isCloud()) {
    return call('api', { action: 'queue.take', payload: { userId } })
  }
  return store.takeQueueNumber(userId)
}

/** 充值（cloud 模式下由云函数统一下单，前端只负责拉起支付） */
async function recharge(p) {
  if (isCloud()) {
    // 生产环境：云函数调用微信支付统一下单，返回 payment 参数后由前端 wx.requestPayment
    // 支付回调由云函数 pay-notify 处理并加余额，前端不等支付回调结果
    return call('api', { action: 'recharge.create', payload: p })
  }
  return store.recharge(p)
}

/** 员工核销：校验取车码 */
async function verifyPickupCode(code) {
  if (isCloud()) {
    return call('api', { action: 'staff.verify', payload: { code } })
  }
  return store.verifyPickupCode(code)
}

/** 上传洗车照片到云存储，返回 fileID 列表 */
async function uploadPhotos(localPaths, orderId) {
  if (!isCloud()) {
    // 本地模式：仅保存临时路径，方便开发期预览，重启后失效属正常现象
    return localPaths.map((p) => ({ fileID: p, tempUrl: p }))
  }
  ensureCloud()
  const tasks = localPaths.map((filePath, i) => {
    const ext = (filePath.match(/\.(\w+)$/) || [, 'jpg'])[1]
    return wx.cloud
      .uploadFile({
        cloudPath: `wash/${orderId}/${Date.now()}_${i}.${ext}`,
        filePath,
      })
      .then((r) => ({ fileID: r.fileID }))
  })
  return Promise.all(tasks)
}

/** 标记消息已读 */
async function markMessagesRead(userId) {
  if (isCloud()) {
    return call('api', { action: 'message.read', payload: { userId } })
  }
  return store.markMessagesRead(userId)
}

module.exports = {
  COLLECTIONS,
  isCloud,
  call,
  makeOrderId,
  getCatalog,
  getHomeSummary,
  listOrders,
  getOrder,
  listBookings,
  listQueue,
  listBalanceLogs,
  listMessages,
  listPhotos,
  createOrder,
  openDoor,
  finishOrder,
  cancelOrder,
  createBooking,
  cancelBooking,
  takeQueueNumber,
  recharge,
  verifyPickupCode,
  uploadPhotos,
  markMessagesRead,
}
