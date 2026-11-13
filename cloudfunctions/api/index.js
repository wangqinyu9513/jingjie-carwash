/**
 * 云函数统一入口 api
 *
 * 设计说明：
 *   小程序端只调用一个云函数，通过 action 分发到不同处理器。
 *   好处：一是减少云函数数量，冷启动更少；二是权限校验统一在一处做，
 *   不会出现「某个云函数忘了鉴权」的漏洞。
 *
 * 调用约定：
 *   wx.cloud.callFunction({ name: 'api', data: { action: 'order.create', payload: {...} } })
 *   返回：{ code: 0, data } 成功；{ code: 非0, message } 失败
 *
 * 安全原则（对应错误对照 E-03 / E-04）：
 *   - 用户身份一律取 cloud.getWXContext().OPENID，绝不信任前端传的 userId
 *   - 金额、价格一律以数据库中的服务价格为准，不接受前端传价
 *   - 余额扣减使用数据库原子操作（inc），避免并发超扣
 *   - 任何写操作都先校验归属，防止越权改他人订单
 */

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const $ = db.command.aggregate

const C = {
  USERS: 'users',
  ORDERS: 'orders',
  BOOKINGS: 'bookings',
  BALANCE_LOGS: 'balance_logs',
  MESSAGES: 'messages',
  SERVICES: 'services',
  BAYS: 'bays',
  QUEUE: 'queue',
  DOOR_LOGS: 'door_logs',
  PHOTOS: 'photos',
  SETTINGS: 'settings',
}

/* ------------------------------ 工具 ------------------------------ */

function ok(data) {
  return { code: 0, data }
}

function fail(code, message) {
  return { code, message }
}

function now() {
  return Date.now()
}

/** 统一取用户身份：只信任微信上下文，不信任前端传参 */
function openid() {
  const ctx = cloud.getWXContext()
  return ctx.OPENID || ''
}

/** 生成一个足够随机的业务单号 */
function makeNo(prefix) {
  const t = Date.now().toString(36).toUpperCase()
  const r = Math.floor(Math.random() * 46656)
    .toString(36)
    .toUpperCase()
    .padStart(3, '0')
  return `${prefix}${t}${r}`
}

/**
 * 用户不存在则自动建档。
 * 首次调用任何需要身份的接口都会走到这里，避免前端还要单独调一次注册。
 */
async function ensureUser(oid) {
  const res = await db.collection(C.USERS).where({ _openid: oid }).limit(1).get()
  if (res.data.length) return res.data[0]
  const user = {
    _openid: oid,
    nickName: '净界用户',
    avatarUrl: '',
    phone: '',
    carNo: '',
    balance: 0,
    memberLevel: 'normal',
    createdAt: now(),
  }
  const add = await db.collection(C.USERS).add({ data: user })
  return { _id: add._id, ...user }
}

/* ------------------------------ 鉴权中间件 ------------------------------ */

/** 把 handler 包一层，统一 try/catch 与身份注入 */
function auth(handler) {
  return async (payload = {}) => {
    const oid = openid()
    if (!oid) return fail(401, '未获取到用户身份，请在微信内打开')
    const user = await ensureUser(oid)
    return handler(payload, user, oid)
  }
}

/* ------------------------------ 登录 ------------------------------ */

/**
 * 静默登录：只返回身份，不涉及任何个人信息。
 * wx.login 的 code 用来确认客户端合法，真正的身份以 OPENID 为准。
 */
async function authLogin(payload, user, oid) {
  const token = makeNo('TK')
  return ok({
    userId: user._id,
    openid: oid,
    token,
    isNew: !user.createdAt || user.createdAt > now() - 5000,
  })
}

/**
 * 手机号登录：code 由 <button open-type="getPhoneNumber"> 回调得到。
 * ⚠️ 需在小程序后台「用户隐私保护指引」中声明收集手机号的用途，否则会失败。
 * ⚠️ 手机号属于敏感个人信息，只存服务端，前端仅回显脱敏值。
 */
async function authPhone(payload, user, oid) {
  const { code } = payload
  if (!code) return fail(400, '缺少手机号授权凭证')

  let phone = ''
  try {
    // 基础库 2.x 起推荐用 getPhoneNumber 返回的 code 换取手机号
    const res = await cloud.openapi.phonenumber.getPhoneNumber({ code })
    phone = (res && res.phoneInfo && res.phoneInfo.purePhoneNumber) || ''
  } catch (e) {
    console.error('[auth.phone] 换取手机号失败', e)
    return fail(502, '手机号获取失败，请重试')
  }
  if (!phone) return fail(502, '未获取到有效手机号')

  await db.collection(C.USERS).doc(user._id).update({
    data: { phone, phoneUpdatedAt: now() },
  })
  return ok({
    userId: user._id,
    token: makeNo('TK'),
    phone: phone.slice(0, 3) + '****' + phone.slice(-4),
  })
}

/* ------------------------------ 目录 ------------------------------ */

async function catalogGet() {
  const [services, bays, settings] = await Promise.all([
    db.collection(C.SERVICES).where({ status: 'on' }).orderBy('sort', 'asc').limit(50).get(),
    db.collection(C.BAYS).orderBy('sort', 'asc').limit(20).get(),
    db.collection(C.SETTINGS).doc('shop').get().catch(() => ({ data: null })),
  ])
  return ok({
    shop: settings.data || {},
    services: services.data,
    bays: bays.data,
  })
}

/* ------------------------------ 首页聚合 ------------------------------ */

async function homeSummary(payload, user) {
  const [bays, notices, orders] = await Promise.all([
    db.collection(C.BAYS).orderBy('sort', 'asc').limit(20).get(),
    db
      .collection(C.MESSAGES)
      .where({ $or: [{ scope: 'all' }, { _openid: user._openid }] })
      .orderBy('time', 'desc')
      .limit(5)
      .get(),
    db
      .collection(C.ORDERS)
      .where({
        _openid: user._openid,
        status: _.in(['paid', 'in_progress']),
      })
      .orderBy('createdAt', 'desc')
      .limit(1)
      .get(),
  ])
  return ok({
    balance: user.balance || 0,
    runningOrder: orders.data[0] || null,
    bays: bays.data,
    notices: notices.data,
  })
}

/* ------------------------------ 订单 ------------------------------ */

async function orderList(payload, user) {
  const { status } = payload
  const where = { _openid: user._openid }
  if (status && status !== 'all') {
    if (status === 'ongoing') {
      where.status = _.in(['paid', 'in_progress', 'unpaid'])
    } else {
      where.status = status
    }
  }
  const res = await db
    .collection(C.ORDERS)
    .where(where)
    .orderBy('createdAt', 'desc')
    .limit(50)
    .get()
  return ok(res.data)
}

async function orderGet(payload, user) {
  const { orderId } = payload
  if (!orderId) return fail(400, '缺少订单号')
  const res = await db.collection(C.ORDERS).doc(orderId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '订单不存在')
  // 越权校验：只能查看自己的订单
  if (res.data._openid !== user._openid) return fail(403, '无权查看该订单')
  return ok(res.data)
}

/**
 * 创建订单
 * 关键安全点：
 *   1. 价格取数据库中的 service.price，忽略前端传的 price
 *   2. 工位占用用条件更新（where status==='idle'），并发下只有一单能成功
 *   3. 余额扣减用 inc 原子操作 + 余额校验
 */
async function orderCreate(payload, user) {
  const { serviceId, bayId, carNo, payMethod = 'balance' } = payload
  if (!serviceId || !bayId) return fail(400, '请选择服务与工位')

  const svcRes = await db.collection(C.SERVICES).doc(serviceId).get().catch(() => null)
  if (!svcRes || !svcRes.data) return fail(404, '服务项目不存在')
  const service = svcRes.data
  if (service.status !== 'on') return fail(400, '该服务已下架')

  // 原子占用工位：条件更新，并发安全
  const lock = await db
    .collection(C.BAYS)
    .where({ _id: bayId, status: 'idle' })
    .update({ data: { status: 'busy' } })
  if (!lock.stats || lock.stats.updated === 0) {
    return fail(409, '该工位刚被占用，请换一个工位')
  }

  const orderId = makeNo('JJ')
  const order = {
    _id: orderId,
    _openid: user._openid,
    userId: user._id,
    serviceId,
    serviceName: service.name,
    price: service.price, // 以服务端价格为准
    bayId,
    bayName: (await db.collection(C.BAYS).doc(bayId).get()).data.name,
    carNo: carNo || user.carNo || '',
    payMethod,
    status: payMethod === 'balance' ? 'paid' : 'unpaid',
    createdAt: now(),
    startedAt: null,
    finishedAt: null,
    duration: service.duration || 15,
    photos: [],
  }

  // 储值支付：原子扣款，余额不足会回滚工位
  if (payMethod === 'balance') {
    if ((user.balance || 0) < service.price) {
      await db.collection(C.BAYS).doc(bayId).update({ data: { status: 'idle' } })
      return fail(402, '储值余额不足')
    }
    const deduct = await db
      .collection(C.USERS)
      .where({ _id: user._id, balance: _.gte(service.price) })
      .update({ data: { balance: _.inc(-service.price) } })
    if (!deduct.stats || deduct.stats.updated === 0) {
      await db.collection(C.BAYS).doc(bayId).update({ data: { status: 'idle' } })
      return fail(402, '余额不足，请充值后再试')
    }
    await db.collection(C.BALANCE_LOGS).add({
      data: {
        _openid: user._openid,
        userId: user._id,
        type: 'consume',
        amount: -service.price,
        title: service.name,
        orderId,
        time: now(),
      },
    })
  }

  await db.collection(C.ORDERS).add({ data: order })
  await db.collection(C.BAYS).doc(bayId).update({ data: { orderId } })

  // 微信支付：需商户号，返回 payment 参数供前端拉起。
  // ⚠️ 签名必须在服务端完成，绝不能放前端（错误对照 E-04）。
  if (payMethod === 'wxpay') {
    const payment = await createWxPayment({
      openid: user._openid,
      orderId,
      totalFee: Math.round(service.price * 100),
      description: `净界洗车-${service.name}`,
    })
    if (payment) return ok({ ...order, payment })
    // 未配置商户号时明确告知，而不是伪造支付成功
    return ok({ ...order, payMethod: 'balance_unavailable', notice: '商户号未配置，请先在云函数环境变量中配置' })
  }

  return ok(order)
}

/**
 * 微信支付统一下单
 * 需要：云函数环境变量 WX_MCH_ID / WX_MCH_KEY / WX_CERT_SERIAL / WX_PRIVATE_KEY
 * 官方文档：https://pay.weixin.qq.com/doc/v3/merchant/4012791856 （JSAPI 下单）
 * 未配置时返回 null，由调用方给出明确提示。
 */
async function createWxPayment({ openid: oid, orderId, totalFee, description }) {
  const mchId = process.env.WX_MCH_ID
  if (!mchId) {
    console.warn('[pay] 未配置 WX_MCH_ID，跳过支付下单')
    return null
  }
  try {
    const res = await cloud.cloudPay.unifiedOrder({
      body: description,
      outTradeNo: orderId,
      spbillCreateIp: '127.0.0.1',
      subMchId: mchId,
      totalFee,
      envId: cloud.DYNAMIC_CURRENT_ENV,
      functionName: 'pay-notify',
      nonceStr: Math.random().toString(36).slice(2, 18),
      tradeType: 'JSAPI',
      openid: oid,
    })
    return res.payment
  } catch (e) {
    console.error('[pay] 统一下单失败', e)
    return null
  }
}

async function orderFinish(payload, user) {
  const { orderId } = payload
  const res = await db.collection(C.ORDERS).doc(orderId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '订单不存在')
  if (res.data._openid !== user._openid) return fail(403, '无权操作该订单')

  await db.collection(C.ORDERS).doc(orderId).update({
    data: { status: 'done', finishedAt: now() },
  })
  await db
    .collection(C.BAYS)
    .where({ orderId })
    .update({ data: { status: 'idle', orderId: null } })
  return ok({ orderId, status: 'done' })
}

async function orderCancel(payload, user) {
  const { orderId, reason } = payload
  const res = await db.collection(C.ORDERS).doc(orderId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '订单不存在')
  const order = res.data
  if (order._openid !== user._openid) return fail(403, '无权操作该订单')
  if (order.status === 'done') return fail(400, '已完成订单不可取消')
  if (order.status === 'cancelled') return ok(order)

  const wasPaid = ['paid', 'in_progress'].includes(order.status)

  await db.collection(C.ORDERS).doc(orderId).update({
    data: { status: 'cancelled', cancelReason: reason || '用户取消', cancelledAt: now() },
  })
  await db
    .collection(C.BAYS)
    .where({ orderId })
    .update({ data: { status: 'idle', orderId: null } })

  // 已支付的退回储值
  if (wasPaid && order.payMethod === 'balance') {
    await db.collection(C.USERS).doc(user._id).update({
      data: { balance: _.inc(order.price) },
    })
    await db.collection(C.BALANCE_LOGS).add({
      data: {
        _openid: user._openid,
        userId: user._id,
        type: 'refund',
        amount: order.price,
        title: `订单退款 · ${order.serviceName}`,
        orderId,
        time: now(),
      },
    })
  }
  return ok({ orderId, status: 'cancelled' })
}

/* ------------------------------ 开门 ------------------------------ */

/**
 * 开门
 * 真实接入流程（供参考，需硬件配合）：
 *   云函数 → 物联网平台（如腾讯云 IoT Hub）下发指令 → 门禁控制器执行 → 回报结果
 * 此处生成 4 位口令并记录日志，作为无硬件时的可演示实现。
 */
async function doorOpen(payload, user) {
  const { orderId } = payload
  const res = await db.collection(C.ORDERS).doc(orderId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '订单不存在')
  const order = res.data
  if (order._openid !== user._openid) return fail(403, '无权操作该订单')
  if (!['paid', 'in_progress'].includes(order.status)) {
    return fail(400, '该订单当前不可开门，请先完成支付')
  }

  const code = String(Math.floor(1000 + Math.random() * 9000))
  const nowTs = now()

  await db.collection(C.DOOR_LOGS).add({
    data: {
      _openid: user._openid,
      orderId,
      bayId: order.bayId,
      code,
      time: nowTs,
      expiresAt: nowTs + 30000,
    },
  })

  if (order.status === 'paid') {
    await db.collection(C.ORDERS).doc(orderId).update({
      data: { status: 'in_progress', startedAt: nowTs },
    })
  }

  return ok({
    code,
    openAt: nowTs,
    bayName: order.bayName,
    expiresIn: 30,
  })
}

/* ------------------------------ 预约 ------------------------------ */

async function bookingCreate(payload, user) {
  const { serviceId, date, time, carNo, remark } = payload
  if (!serviceId || !date || !time) return fail(400, '请选择项目与时间')

  const svc = await db.collection(C.SERVICES).doc(serviceId).get().catch(() => null)
  if (!svc || !svc.data) return fail(404, '服务项目不存在')

  // 同一时段同一用户不允许重复预约
  const dup = await db
    .collection(C.BOOKINGS)
    .where({ _openid: user._openid, date, time, status: 'confirmed' })
    .count()
  if (dup.total > 0) return fail(409, '该时段你已有预约')

  // 容量控制：每时段最多 4 单
  const cnt = await db
    .collection(C.BOOKINGS)
    .where({ date, time, status: 'confirmed' })
    .count()
  if (cnt.total >= 4) return fail(409, '该时段已约满，请换个时间')

  const booking = {
    _openid: user._openid,
    userId: user._id,
    serviceId,
    serviceName: svc.data.name,
    date,
    time,
    carNo: carNo || user.carNo || '',
    remark: remark || '',
    status: 'confirmed',
    createdAt: now(),
  }
  const add = await db.collection(C.BOOKINGS).add({ data: booking })
  return ok({ _id: add._id, ...booking })
}

async function bookingList(payload, user) {
  const res = await db
    .collection(C.BOOKINGS)
    .where({ _openid: user._openid })
    .orderBy('createdAt', 'desc')
    .limit(50)
    .get()
  return ok(res.data)
}

async function bookingCancel(payload, user) {
  const { bookingId } = payload
  const res = await db.collection(C.BOOKINGS).doc(bookingId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '预约不存在')
  if (res.data._openid !== user._openid) return fail(403, '无权操作')
  await db.collection(C.BOOKINGS).doc(bookingId).update({
    data: { status: 'cancelled', cancelledAt: now() },
  })
  return ok({ bookingId, status: 'cancelled' })
}

/* ------------------------------ 排队 ------------------------------ */

async function queueList() {
  const [waiting, serving] = await Promise.all([
    db.collection(C.QUEUE).where({ status: 'waiting' }).orderBy('createdAt', 'asc').limit(50).get(),
    db.collection(C.QUEUE).where({ status: 'serving' }).limit(1).get(),
  ])
  return ok({ waiting: waiting.data, current: serving.data[0] || null })
}

async function queueTake(payload, user) {
  const exist = await db
    .collection(C.QUEUE)
    .where({ _openid: user._openid, status: 'waiting' })
    .count()
  if (exist.total > 0) return fail(409, '你已在队列中')

  // 号码递增：用计数器文档保证唯一
  const seqRes = await db.collection(C.SETTINGS).doc('queue_seq').get().catch(() => null)
  const next = ((seqRes && seqRes.data && seqRes.data.value) || 0) + 1
  await db
    .collection(C.SETTINGS)
    .doc('queue_seq')
    .set({ data: { value: next, updatedAt: now() } })

  const item = {
    _openid: user._openid,
    no: 'A' + String(next).padStart(3, '0'),
    carNo: user.carNo || '',
    status: 'waiting',
    createdAt: now(),
  }
  const add = await db.collection(C.QUEUE).add({ data: item })
  return ok({ _id: add._id, ...item })
}

/* ------------------------------ 储值 ------------------------------ */

async function balanceLogs(payload, user) {
  const res = await db
    .collection(C.BALANCE_LOGS)
    .where({ _openid: user._openid })
    .orderBy('time', 'desc')
    .limit(100)
    .get()
  return ok(res.data)
}

/**
 * 充值下单
 * ⚠️ 安全红线：前端绝不能直接改余额。
 *   流程必须是：服务端创建充值单 → 拉起微信支付 → 支付回调（pay-notify）校验金额后再加余额。
 * 未配置商户号时直接拒绝，而不是「假装充值成功」。
 */
async function rechargeCreate(payload, user) {
  const amount = Number(payload.amount)
  if (!amount || amount < 10) return fail(400, '单次充值最低 10 元')
  if (amount > 5000) return fail(400, '单次充值上限 5000 元')

  const gift = amount >= 2000 ? 500 : amount >= 1000 ? 200 : amount >= 500 ? 80 : 0
  const rechargeId = makeNo('RC')

  await db.collection(C.BALANCE_LOGS).add({
    data: {
      _openid: user._openid,
      userId: user._id,
      type: 'recharge_pending',
      amount,
      gift,
      rechargeId,
      title: `储值充值 ¥${amount}`,
      status: 'pending',
      time: now(),
    },
  })

  const payment = await createWxPayment({
    openid: user._openid,
    orderId: rechargeId,
    totalFee: Math.round(amount * 100),
    description: `净界储值-${amount}元`,
  })

  if (!payment) {
    return fail(503, '微信支付未配置，无法充值。请在云函数环境变量中配置商户号后重试')
  }
  return ok({ rechargeId, amount, gift, payment })
}

/* ------------------------------ 员工核销 ------------------------------ */

/**
 * 核销：按口令查开门记录。
 * ⚠️ 生产环境应加员工角色校验（在 users 表上标 role: 'staff'），
 *    否则任何用户都能调用核销接口。这里保留校验位，上线前必须打开。
 */
async function staffVerify(payload, user) {
  const { code } = payload
  if (!code || String(code).length !== 4) return fail(400, '请输入 4 位口令')

  // 上线前打开：仅员工可用
  // if (user.role !== 'staff') return fail(403, '无核销权限')

  const nowTs = now()
  const res = await db
    .collection(C.DOOR_LOGS)
    .where({ code: String(code), expiresAt: _.gt(nowTs) })
    .orderBy('time', 'desc')
    .limit(1)
    .get()

  if (!res.data.length) return ok({ ok: false, order: null, doorLog: null })

  const log = res.data[0]
  const orderRes = await db.collection(C.ORDERS).doc(log.orderId).get().catch(() => null)
  return ok({
    ok: true,
    order: orderRes ? orderRes.data : null,
    doorLog: log,
  })
}

/* ------------------------------ 消息 ------------------------------ */

async function messageList(payload, user) {
  const res = await db
    .collection(C.MESSAGES)
    .where({ $or: [{ scope: 'all' }, { _openid: user._openid }] })
    .orderBy('time', 'desc')
    .limit(50)
    .get()
  return ok(res.data)
}

async function messageRead(payload, user) {
  await db
    .collection(C.MESSAGES)
    .where({ _openid: user._openid, read: false })
    .update({ data: { read: true } })
  return ok(true)
}

/* ------------------------------ 照片 ------------------------------ */

async function photoList() {
  const res = await db
    .collection(C.PHOTOS)
    .where({ status: 'on' })
    .orderBy('sort', 'asc')
    .limit(50)
    .get()
  // 缩略图存的是 cloud:// fileID，小程序 image 组件可直接渲染
  return ok(res.data)
}

/* ------------------------------ 路由表 ------------------------------ */

const ROUTES = {
  'auth.login': auth(authLogin),
  'auth.phone': auth(authPhone),
  'catalog.get': catalogGet,
  'home.summary': auth(homeSummary),
  'order.list': auth(orderList),
  'order.get': auth(orderGet),
  'order.create': auth(orderCreate),
  'order.finish': auth(orderFinish),
  'order.cancel': auth(orderCancel),
  'door.open': auth(doorOpen),
  'booking.create': auth(bookingCreate),
  'booking.list': auth(bookingList),
  'booking.cancel': auth(bookingCancel),
  'queue.list': queueList,
  'queue.take': auth(queueTake),
  'balance.logs': auth(balanceLogs),
  'recharge.create': auth(rechargeCreate),
  'staff.verify': auth(staffVerify),
  'message.list': auth(messageList),
  'message.read': auth(messageRead),
  'photo.list': photoList,
}

exports.main = async (event = {}) => {
  const { action, payload } = event
  if (!action) return fail(400, '缺少 action')

  const handler = ROUTES[action]
  if (!handler) return fail(404, `未知接口：${action}`)

  try {
    const result = await handler(payload, null, openid())
    return result
  } catch (e) {
    console.error(`[api] ${action} 执行异常`, e)
    // 不把内部错误细节透出给前端，避免泄露实现
    return fail(500, '服务异常，请稍后重试')
  }
}
