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
let lastVisitAt = 0

function app() {
  return getApp()
}

function isCloud() {
  const g = app()
  return !!(g && g.globalData && g.globalData.dataSource === 'cloud')
}

function ensureCloud() {
  if (!cloudReady && wx.cloud) {
    // 显式带上环境 ID：app.js 在 onLaunch 已初始化过一次，这里兜底；
    // 多环境下不指定 env 会连到默认环境，与 app.js 保持同一份取值。
    const g = app()
    const opt = { traceUser: true }
    const env = g && g.globalData && g.globalData.cloudEnv
    if (env) opt.env = env
    wx.cloud.init(opt)
    cloudReady = true
  }
}

/**
 * 云函数调用封装：统一错误处理，避免每个页面都写 try/catch。
 */
/**
 * 云端文档的 `_id` 统一补一个 `id`，与本地模式的数据结构保持一致。
 * 页面层只认 `.id`（如 service.id / bay.id / order.id），
 * 不补的话云模式下会拿到 undefined —— 服务详情“不存在”、选工位不生效都是这个原因。
 */
function withId(v) {
  if (Array.isArray(v)) return v.map(withId)
  if (v && typeof v === 'object') {
    const out = {}
    Object.keys(v).forEach((k) => {
      out[k] = withId(v[k])
    })
    if (out._id && !out.id) out.id = out._id
    return out
  }
  return v
}

async function call(name, data) {
  ensureCloud()
  const res = await wx.cloud.callFunction({ name, data })
  // 访问上报：只在首次进入小程序（app.onShow）时带 payload.visit，计入 DAU
  if (data && data.payload && data.payload.visit) {
    lastVisitAt = Date.now()
  }
  const result = (res && res.result) || {}
  if (result.code !== 0) {
    const rawMsg = result.message || '服务异常'
    const outdated = rawMsg.indexOf('未知接口') > -1
    // 线上云函数未重新部署时会返回「未知接口：xxx」；把它翻译成可执行的动作提示
    const msg = outdated
      ? `云函数 api 版本过旧（${rawMsg}），请重新部署 api 后重试`
      : rawMsg
    const err = new Error(msg)
    err.code = result.code
    err.rawMessage = rawMsg
    err.isOutdatedCloud = outdated
    err.action = data && data.action
    // 失败时服务端附带的业务数据（如 409 待支付订单 data.orderId / data.debt）
    if (result.data && typeof result.data === 'object') {
      err.data = result.data
      if (result.data.orderId) err.unpaid = Object.assign({}, result.data)
    }
    if (outdated) {
      console.warn('[db] 云函数缺少接口，需在开发者工具重新上传部署 cloudfunctions/api：', rawMsg)
    }
    throw err
  }
  return withId(result.data)
}

/** 读取线上云函数版本（用于核对是否已部署最新 api） */
async function apiVersion() {
  if (!isCloud()) return { version: 'local', routes: 0 }
  return call('api', { action: 'sys.version' })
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
  const bays = store.getBays().map((b) => Object.assign({}, b, { myBayId: !!(b.occupiedBy && b.occupiedBy === userId) }))
  return {
    balance: store.getBalance(userId),
    giftBalance: store.getGiftBalance(userId),
    totalBalance: store.getTotalBalance(userId),
    runningOrder: running || null,
    bays,
    notices: store.getNotices(),
    orderCount: orders.length,
    washCount: orders.filter((o) => o.status === 'done').length,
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

/* ---------------- 公告管理（管理端） ---------------- */

/** 管理端：公告列表（置顶优先排序） */
async function adminNoticeList() {
  if (isCloud()) {
    return call('api', { action: 'admin.notice.list' })
  }
  return store.adminNoticeList()
}

/** 管理端：新增 / 编辑公告 */
async function saveNotice(payload) {
  if (isCloud()) {
    return call('api', { action: 'admin.notice.save', payload })
  }
  return store.saveNotice(payload)
}

/** 管理端：置顶 / 取消置顶 */
async function pinNotice(id, pinned) {
  if (isCloud()) {
    return call('api', { action: 'admin.notice.pin', payload: { id, pinned } })
  }
  return store.pinNotice(id, pinned)
}

/** 管理端：删除公告 */
async function deleteNotice(id) {
  if (isCloud()) {
    return call('api', { action: 'admin.notice.delete', payload: { id } })
  }
  return store.deleteNotice(id)
}

/* ---------------- 服务项目管理（管理端） ---------------- */

/** 管理端：服务列表（含软删除留档，用户侧目录自动过滤 deleted） */
async function adminServiceList() {
  if (isCloud()) {
    return call('api', { action: 'admin.service.list' })
  }
  return store.adminServiceList()
}

/** 管理端：新增 / 编辑服务 */
async function saveService(payload) {
  if (isCloud()) {
    return call('api', { action: 'admin.service.save', payload })
  }
  return store.saveService(payload)
}

/** 管理端：软删除 / 恢复服务（不删数据） */
async function deleteService(id, restore) {
  if (isCloud()) {
    return call('api', { action: 'admin.service.delete', payload: { id, restore: !!restore } })
  }
  return store.deleteService(id, restore)
}

/** 管理端：读取门店信息（首页门店卡内容） */
async function adminShopGet() {
  if (isCloud()) {
    return call('api', { action: 'admin.shop.get' })
  }
  return { shop: store.getShop() }
}

/** 管理端：修改门店信息（仅店主，首页门店卡内容） */
async function saveShop(payload) {
  if (isCloud()) {
    return call('api', { action: 'admin.shop.save', payload })
  }
  return store.saveShop(payload)
}

/** 洗车门店照片墙 */
async function listPhotos() {
  if (isCloud()) {
    return call('api', { action: 'photo.list' })
  }
  return store.getPhotos()
}

/** 当前用户资料：车牌列表 plates + 默认车牌 carNo（云/本地同构） */
async function getProfile(userId) {
  if (isCloud()) {
    return call('api', { action: 'user.profile' })
  }
  return store.getProfile(userId || 'u_demo_001')
}

/* ------------------------------------------------------------------ *
 * 写接口
 * ------------------------------------------------------------------ */

/** 保存车牌列表与默认车牌 */
async function savePlates(plates, carNo) {
  if (isCloud()) {
    return call('api', { action: 'user.plates.set', payload: { plates, carNo } })
  }
  return store.savePlates('u_demo_001', plates, carNo)
}

/** 保存用户昵称：云端存 users.nickName（user.nickname.set）；本地演示更新本地资料 */
async function saveNickname(nickName) {
  const name = String(nickName || '').trim()
  if (!name) throw new Error('昵称不能为空')
  if (Array.from(name).length > 20) throw new Error('昵称最多 20 个字')
  if (isCloud()) {
    return call('api', { action: 'user.nickname.set', payload: { nickName: name } })
  }
  return store.saveNickname('u_demo_001', name)
}

/** 读取本地图片为 base64（云函数中转上传自建 OSS 用） */
function readImageBase64(filePath) {
  return new Promise((resolve, reject) => {
    if (!wx.getFileSystemManager) {
      reject(new Error('当前微信版本过低，无法读取图片'))
      return
    }
    wx.getFileSystemManager().readFile({
      filePath,
      encoding: 'base64',
      success: (r) => resolve(String((r && r.data) || '')),
      fail: () => reject(new Error('读取图片失败，请重试')),
    })
  })
}

/** 头像压缩：宽 360px、质量 75（chooseAvatar 原图可能较大；压缩失败就用原图） */
function compressAvatar(filePath) {
  return new Promise((resolve) => {
    if (!wx.compressImage) {
      resolve(filePath)
      return
    }
    wx.compressImage({
      src: filePath,
      quality: 75,
      compressedWidth: 360,
      success: (r) => resolve((r && r.tempFilePath) || filePath),
      fail: () => resolve(filePath),
    })
  })
}

/**
 * 保存用户头像（2027-01-01 方案 A：自建 MinIO）
 *   cloud 模式：压缩 → base64 → 云函数 user.avatar.upload 中转上传到自建 OSS（返回公网 URL）；
 *              自建 OSS 未配置 / 上传失败时，回退原微信云存储（wx.cloud.uploadFile + user.avatar.set）。
 *   local 模式：直接把临时路径存起来（重启失效属正常）。
 */
async function saveAvatar(tempPath) {
  const path = String(tempPath || '').trim()
  if (!path) throw new Error('头像地址不能为空')
  if (!isCloud()) return store.saveAvatar('u_demo_001', path)
  ensureCloud()

  // 1）主路径：云函数中转上传到自建 OSS（服务端签名 PUT 到 MinIO，不受小程序域名/IP 限制）
  let ossErr = null
  try {
    const src = await compressAvatar(path)
    const b64 = await readImageBase64(src)
    if (b64) {
      try {
        return await call('api', { action: 'user.avatar.upload', payload: { fileBase64: b64 } })
      } catch (err) {
        ossErr = err
      }
    } else {
      ossErr = new Error('读取图片失败，请重试')
    }
  } catch (err) {
    ossErr = err
  }

  // 2）回退路径：微信云存储
  try {
    const ext = (path.match(/\.(\w+)$/) || [, 'png'])[1]
    const r = await wx.cloud.uploadFile({
      cloudPath: `avatar/${Date.now()}_${Math.floor(Math.random() * 9000 + 1000)}.${ext}`,
      filePath: path,
    })
    return await call('api', { action: 'user.avatar.set', payload: { avatarUrl: r.fileID } })
  } catch (err) {
    throw ossErr || err
  }
}

/** 店主上传服务说明里的图片：云端进云存储返回 fileID，本地演示返回临时路径 */
async function uploadServiceImage(filePath) {
  if (!filePath) throw new Error('请选择图片')
  if (!isCloud()) return filePath
  ensureCloud()
  const ext = (String(filePath).match(/\.(\w+)$/) || [, 'jpg'])[1]
  const r = await wx.cloud.uploadFile({
    cloudPath: `service-desc/${Date.now()}_${Math.floor(Math.random() * 9000 + 1000)}.${ext}`,
    filePath,
  })
  return r.fileID
}

/** 临时/云文件地址 → 可直接放进 <image src> 的地址 */
async function fileUrl(fileID) {
  const id = String(fileID || '')
  if (!id) return ''
  if (id.indexOf('cloud://') !== 0) return id
  try {
    const r = await wx.cloud.getTempFileURL({ fileList: [id] })
    return (r && r.fileList && r.fileList[0] && r.fileList[0].tempFileURL) || id
  } catch (e) {
    return id
  }
}

/**
 * 创建订单（普通下单，含储值扣款）
 * ⚠️ 统一规则：用户已在某工位洗车时不能再下单占用别的工位（云端会返回 409）
 * @param {object} p { userId, serviceId, bayId, carNo, payMethod: 'balance' | 'wxpay' }
 */
async function createOrder(p) {
  if (isCloud()) {
    return call('api', { action: 'order.create', payload: p })
  }
  return store.createOrder(p)
}

/**
 * 追加服务（一次洗车一张订单）：本人正在洗车 → 服务加到当前订单 extras，立即扣款，结束后统一结算
 * 返回 { mode:'addon', orderId, extras, extrasAmount, totalPrice, ... }；不在洗车且有 bayId 时按普通下单
 * @param {object} p { userId, serviceId, qty, bayId? }
 */
async function addOrderItem(p) {
  const userId = (p && p.userId) || 'u_demo_001'
  if (isCloud()) {
    return call('api', { action: 'order.addItem', payload: { serviceId: p.serviceId, qty: p.qty, bayId: p.bayId } })
  }
  return store.addOrderItem(Object.assign({ userId }, p))
}

/** 旧「开门口令」接口已下线（410 / DOOR_CODE_DISABLED），保留导出只给老页面一个明确报错 */
async function openDoor(p) {
  if (isCloud()) {
    return call('api', { action: 'door.open', payload: p })
  }
  return store.openDoor(p)
}

/** 扫码/点工位判定（只读）：能不能开门、是开始计时还是再次开门 */
async function gateScan(userId, bayId) {
  if (isCloud()) {
    return call('api', { action: 'gate.scan', payload: { bayId } })
  }
  return store.gateScan({ userId, bayId })
}

/**
 * 统一开门入口（云端 gate.open 同构，MQTT 下发，支持 3 个门）
 *   p.mode 不传 / 'reopen'：开门（空闲=开始计费扣起步价；本人使用中=再次开门）
 *   p.mode = 'addon'     ：追加服务（payload.serviceId / qty），不涉及开门
 *   p.mode = 'finish'    ：结束洗车（先开回原门 → 汇总结算 → 释放工位）
 *   p.source：'scan' 扫码 / 'click' 点工位（仅区分入口，MQTT 下发完全一致）
 */
async function gateOpen(userId, p) {
  if (isCloud()) {
    return call('api', { action: 'gate.open', payload: p })
  }
  return store.gateOpen(Object.assign({ userId }, p))
}

/**
 * 结束洗车结算页数据（只读）：计费项目明细 + 余额 + 是否开通微信支付
 * 返回 { orderId, bayId, bayName, gateId, startFee, usedSeconds, timeFee, extrasAmount, extras,
 *        totalPrice, settleFee, balance, giftBalance, totalBalance, wxpayEnabled }
 */
async function gateCheckout(userId, bayId) {
  if (isCloud()) {
    return call('api', { action: 'gate.checkout', payload: { bayId } })
  }
  return store.gateCheckout({ userId, bayId })
}

/**
 * 结束洗车：先开回原门 → 统一结算（起步价已扣 + 超时费 0.5 元/分钟 + 附加服务）→ 释放工位
 * p: { payMethod: 'balance'|'wxpay', settleOrderId?, paid? }
 *   - balance：直接开门 + 扣储值
 *   - wxpay：两段式
 *       ① 不带 paid → 服务端只统一下单返回 { mode:'prepay', settleOrderId, payment }
 *       ② 前端 wx.requestPayment 成功后 gatePayConfirm → 再调 gateFinish(..., { payMethod:'wxpay', settleOrderId, paid:true })
 */
async function gateFinish(userId, bayId, p) {
  const opts = p || {}
  const payload = { bayId, mode: 'finish', payMethod: opts.payMethod || 'balance' }
  if (opts.settleOrderId) payload.settleOrderId = opts.settleOrderId
  if (opts.paid) payload.paid = true
  if (isCloud()) {
    return call('api', { action: 'gate.open', payload })
  }
  return store.gateOpen({ userId, bayId, mode: 'finish', payMethod: payload.payMethod })
}

/** 微信支付结算确认：前端支付成功后核销 prepay 记录（服务端校验本人/工位/金额） */
async function gatePayConfirm(userId, bayId, settleOrderId) {
  if (isCloud()) {
    return call('api', { action: 'gate.payConfirm', payload: { bayId, settleOrderId } })
  }
  return store.gatePayConfirm({ userId, bayId, settleOrderId })
}

/**
 * 结束洗车 / 完成订单
 *   payload 可选（2026-12-30）：管理端完成时可带 { items:[{serviceId,qty}], customItems:[{name,amount}], cashAmount }
 *   用于按本次实际服务项目结算（余额优先 + 现场实付）
 */
async function finishOrder(orderId, payload) {
  const p = Object.assign({}, payload || {})
  if (isCloud()) {
    return call('api', { action: 'order.finish', payload: Object.assign({ orderId }, p) })
  }
  return store.finishOrder(orderId, p)
}

/** 取消订单 */
async function cancelOrder(orderId, reason) {
  if (isCloud()) {
    return call('api', { action: 'order.cancel', payload: { orderId, reason } })
  }
  return store.cancelOrder(orderId, reason)
}

/** 待支付订单补缴（欠费单：余额优先扣 + 现场二维码实付 cashAmount） */
async function orderPayDebt(orderId, cashAmount) {
  if (isCloud()) {
    return call('api', { action: 'order.payDebt', payload: { orderId, cashAmount: Number(cashAmount) || 0 } })
  }
  return store.orderPayDebt({ orderId, cashAmount: Number(cashAmount) || 0 })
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

/**
 * 某日期各预约时段的可用情况（用于预约页把「已约满」的时段置灰）
 * 返回 { date, capacity: 3, windowMinutes: 60, slots: [{ time, used, remain, full }] }
 */
async function bookingSlots(date) {
  if (isCloud()) {
    return call('api', { action: 'booking.slots', payload: { date } })
  }
  return store.bookingSlots(date)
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

/* ------------------------------------------------------------------ *
 * 门店管理端
 *
 * 这一组接口只有店员/店主可用。前端通过 utils/staff.js 隐藏入口，
 * 真正的权限判定在云函数里（每个 admin.* action 都过 requireStaff）。
 * ------------------------------------------------------------------ */

/** 当前登录者的门店角色：owner / staff / '' */
async function staffWhoAmI() {
  if (isCloud()) {
    return call('api', { action: 'staff.whoami' })
  }
  // 本地演示：默认给店主权限，方便零配置体验管理端
  return { role: 'owner', isDemo: true }
}

/** 经营看板：今日营收、工位、排队、会员、近 7 日趋势 */
async function adminSummary() {
  if (isCloud()) {
    return call('api', { action: 'admin.summary' })
  }
  return store.adminSummary()
}

/** 工位列表（带当前订单） */
async function adminBays() {
  if (isCloud()) {
    return call('api', { action: 'admin.bays' })
  }
  return store.adminBays()
}

/** 启用/停用工位 */
async function toggleBay(bayId) {
  if (isCloud()) {
    return call('api', { action: 'admin.bay.toggle', payload: { bayId } })
  }
  return store.toggleBay(bayId)
}

/** 强制释放工位（连带取消未完成订单并退款） */
async function releaseBay(bayId, reason) {
  if (isCloud()) {
    return call('api', { action: 'admin.bay.release', payload: { bayId, reason } })
  }
  return store.releaseBay(bayId, reason)
}

/** 管理端：洗车超时提醒列表（status: 'pending'|'continue'|'released'|'all'） */
async function adminWashReminders(p) {
  if (isCloud()) {
    return call('api', { action: 'admin.wash.reminders', payload: p || {} })
  }
  return store.adminWashReminders(p || {})
}

/** 管理端：处理洗车超时提醒（action: 'continue' 继续使用 | 'release' 释放工位） */
async function adminWashReminderHandle(reminderId, action) {
  if (isCloud()) {
    return call('api', { action: 'admin.wash.reminder.handle', payload: { reminderId, action } })
  }
  return store.adminWashReminderHandle({ reminderId, action })
}

/** 门店手动开门（不计费、不占工位，只下发一次门禁开门指令） */
async function adminOpenBay(bayId) {
  if (isCloud()) {
    return call('api', { action: 'admin.bay.open', payload: { bayId } })
  }
  return store.adminBayOpen(bayId)
}

/** 排队看板：等待 / 已叫号 / 服务中 + 空闲工位 */
async function adminQueue() {
  if (isCloud()) {
    return call('api', { action: 'admin.queue' })
  }
  return store.adminQueue()
}

/** 叫号 */
async function callQueue(queueId, bayId) {
  if (isCloud()) {
    return call('api', { action: 'admin.queue.call', payload: { queueId, bayId } })
  }
  return store.callQueue(queueId, bayId)
}

/** 过号 */
async function skipQueue(queueId, reason) {
  if (isCloud()) {
    return call('api', { action: 'admin.queue.skip', payload: { queueId, reason } })
  }
  return store.skipQueue(queueId, reason)
}

/** 开始服务 */
async function startQueueService(queueId) {
  if (isCloud()) {
    return call('api', { action: 'admin.queue.start', payload: { queueId } })
  }
  return store.startQueueService(queueId)
}

/** 完成服务 */
async function finishQueueService(queueId) {
  if (isCloud()) {
    return call('api', { action: 'admin.queue.finish', payload: { queueId } })
  }
  return store.finishQueueService(queueId)
}

/** 订单查询（全量，支持状态与关键词） */
async function adminOrders(p) {
  if (isCloud()) {
    return call('api', { action: 'admin.orders', payload: p || {} })
  }
  return store.adminOrders(p || {})
}

/** 营业额查询：按日期区间（YYYY-MM-DD）统计营业额与订单明细，最长 1 年 */
async function adminRevenue(p) {
  if (isCloud()) {
    return call('api', { action: 'admin.revenue', payload: p || {} })
  }
  return store.adminRevenue(p || {})
}

/** 预约管理（含手机号）：status / date / keyword 可选 */
async function adminBookings(p) {
  if (isCloud()) {
    return call('api', { action: 'admin.bookings', payload: p || {} })
  }
  return store.adminBookings(p || {})
}

/** 确认预约（管理后台：pending → confirmed，用户端「我的预约」才显示已确认） */
async function adminBookingConfirm(bookingId) {
  if (isCloud()) {
    return call('api', { action: 'admin.booking.confirm', payload: { bookingId } })
  }
  return store.adminBookingConfirm(bookingId)
}

/** 取消预约（管理后台：pending/confirmed → cancelled，用户端「我的预约」显示已取消） */
async function adminBookingCancel(bookingId) {
  if (isCloud()) {
    return call('api', { action: 'admin.booking.cancel', payload: { bookingId } })
  }
  return store.adminBookingCancel(bookingId)
}

/** 开始服务（管理后台：pending/confirmed → serving，生成进行中订单并占用所选工位） */
async function adminBookingStart(bookingId, bayId) {
  if (isCloud()) {
    return call('api', { action: 'admin.booking.start', payload: { bookingId, bayId: bayId || '' } })
  }
  return store.adminBookingStart({ bookingId, bayId: bayId || '' })
}

/** 设置「禁止预约」日期范围（最长 7 天，仅一个有效范围） */
async function adminBookingBlockSet(start, end) {
  if (isCloud()) {
    return call('api', { action: 'admin.booking.block.set', payload: { start, end } })
  }
  return store.adminBookingBlockSet({ start, end })
}

/** 恢复预约（清除禁止预约日期范围） */
async function adminBookingBlockClear() {
  if (isCloud()) {
    return call('api', { action: 'admin.booking.block.clear' })
  }
  return store.adminBookingBlockClear()
}

/** 完成服务（管理后台：serving → done；补录项目 + 余额优先扣 + 现场实付） */
async function adminBookingFinish(payload) {
  if (isCloud()) {
    return call('api', { action: 'admin.booking.finish', payload: payload || {} })
  }
  return store.adminBookingFinish(payload || {})
}

/** 充值档位（用户端充值页展示的固定金额 + 赠送金额） */
async function getRechargePlans() {
  if (isCloud()) {
    const res = await call('api', { action: 'recharge.plans' })
    return (res && res.plans) || []
  }
  return store.getRechargePlans()
}

/** 管理端：读取充值档位 */
async function adminRechargePlans() {
  if (isCloud()) {
    const res = await call('api', { action: 'admin.recharge.plans' })
    return (res && res.plans) || []
  }
  return store.adminRechargePlans()
}

/** 管理端：保存充值档位（店主设置固定充值金额与赠送金额） */
async function saveRechargePlans(plans) {
  if (isCloud()) {
    const res = await call('api', { action: 'admin.recharge.plans.save', payload: { plans } })
    return (res && res.plans) || []
  }
  return store.saveRechargePlans(plans)
}

/** 删除预约（管理后台，仅店主；用于清理无手机号的旧预约） */
async function adminBookingDelete(bookingId) {
  if (isCloud()) {
    return call('api', { action: 'admin.booking.delete', payload: { bookingId } })
  }
  return store.adminBookingDelete(bookingId)
}

/** 门店退款：amount 可选，不传按订单全额退 */
async function refundOrder(orderId, reason, amount) {
  if (isCloud()) {
    return call('api', { action: 'admin.order.refund', payload: { orderId, reason, amount } })
  }
  return store.refundOrder(orderId, reason, amount)
}

/** 会员查询 */
/**
 * 会员查询
 * @param {string} keyword 手机号 / 昵称 / 车牌
 * @param {{from?:string,to?:string}} [range] 时间区间 YYYY-MM-DD
 */
async function searchMembers(keyword, range) {
  const from = (range && range.from) || ''
  const to = (range && range.to) || ''
  if (isCloud()) {
    return call('api', { action: 'admin.members', payload: { keyword, from, to } })
  }
  return store.searchMembers(keyword, { from, to })
}

/** 调整余额（必须带原因） */
/**
 * 调整会员余额
 * @param {string} [kind] 'balance'（默认，储值余额）| 'gift'（赠送余额）
 */
async function adjustBalance(userId, amount, reason, kind) {
  const k = kind === 'gift' ? 'gift' : 'balance'
  if (isCloud()) {
    return call('api', { action: 'admin.member.adjust', payload: { userId, amount, reason, kind: k } })
  }
  return store.adjustBalance(userId, amount, reason, k)
}

/** 会员余额流水 */
async function memberLogs(userId) {
  if (isCloud()) {
    return call('api', { action: 'admin.member.logs', payload: { userId } })
  }
  return store.memberLogs(userId)
}

/** 管理操作日志 */
async function adminLogs(limit) {
  if (isCloud()) {
    return call('api', { action: 'admin.logs', payload: { limit } })
  }
  return store.adminLogs(limit)
}

/** 审计日志列表（支持 role/ok/action/keyword/limit/skip 筛选） */
async function adminAuditList(payload) {
  const p = payload || {}
  if (isCloud()) {
    return call('api', { action: 'admin.audit.list', payload: p })
  }
  return store.adminAuditList(p)
}

/** 运营分析总览：用户访问、日活趋势、功能使用、成功率 */
async function adminAnalytics(payload) {
  if (isCloud()) {
    return call('api', { action: 'admin.analytics.overview', payload: payload || {} })
  }
  return store.adminAnalytics(payload || {})
}

/** 某会员的访问报告 */
async function memberAnalytics(userId) {
  if (isCloud()) {
    return call('api', { action: 'member.analytics.report', payload: { userId } })
  }
  return store.memberAnalytics(userId)
}

module.exports = {
  apiVersion,
  COLLECTIONS,
  isCloud,
  call,
  lastVisitAt: () => lastVisitAt,
  makeOrderId,
  getCatalog,
  getHomeSummary,
  getProfile,
  savePlates,
  listOrders,
  getOrder,
  listBookings,
  listQueue,
  listBalanceLogs,
  listMessages,
  adminNoticeList,
  saveNotice,
  pinNotice,
  deleteNotice,
  adminServiceList,
  saveService,
  deleteService,
  adminShopGet,
  saveShop,
  listPhotos,
  createOrder,
  addOrderItem,
  openDoor,
  gateScan,
  gateOpen,
  gateFinish,
  gateCheckout,
  gatePayConfirm,
  finishOrder,
  cancelOrder,
  orderPayDebt,
  createBooking,
  bookingSlots,
  cancelBooking,
  takeQueueNumber,
  recharge,
  uploadPhotos,
  saveAvatar,
  saveNickname,
  uploadServiceImage,
  fileUrl,
  markMessagesRead,

  // 门店管理端
  staffWhoAmI,
  adminSummary,
  adminBays,
  toggleBay,
  releaseBay,
  adminOpenBay,
  adminWashReminders,
  adminWashReminderHandle,
  adminQueue,
  callQueue,
  skipQueue,
  startQueueService,
  finishQueueService,
  adminOrders,
  adminBookings,
  adminRevenue,
  adminBookingConfirm,
  adminBookingCancel,
  adminBookingStart,
  adminBookingFinish,
  adminBookingBlockSet,
  adminBookingBlockClear,
  adminBookingDelete,
  getRechargePlans,
  adminRechargePlans,
  saveRechargePlans,
  refundOrder,
  searchMembers,
  adjustBalance,
  memberLogs,
  adminLogs,
  adminAuditList,
  adminAnalytics,
  memberAnalytics,
}
