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
const subscribe = require('./subscribe')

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
  ADMIN_LOGS: 'admin_logs',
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
    plates: [],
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

/**
 * 手动绑定手机号（不依赖 getPhoneNumber 授权）：
 * 用户手输 11 位手机号，校验格式后写入 users.phone。
 * ⚠️ 未做短信验证码校验（无短信服务）；上线前如需强校验归属，应接入短信验证码。
 */
async function authBindPhone(payload, user) {
  const phone = String(payload.phone || '').replace(/\s|-/g, '')
  if (!/^1[3-9]\d{9}$/.test(phone)) return fail(400, '请输入正确的 11 位手机号')
  await db.collection(C.USERS).doc(user._id).update({
    data: { phone, phoneUpdatedAt: now() },
  })
  return ok({
    userId: user._id,
    token: makeNo('TK'),
    phone: phone.slice(0, 3) + '****' + phone.slice(-4),
  })
}

/* ------------------------------ 用户资料 / 车牌 ------------------------------ */

/** 车牌规范化：大写、去空格、去重 */
function normalizePlates(input) {
  const out = []
  ;(Array.isArray(input) ? input : []).forEach((p) => {
    const v = String(p || '').trim().toUpperCase().replace(/\s+/g, '')
    if (v && out.indexOf(v) < 0) out.push(v)
  })
  return out
}

/** 资料视图：兼容老用户只有 carNo 没有 plates 的情况 */
function profileView(user, platesOverride) {
  const plates = Array.isArray(platesOverride)
    ? platesOverride
    : normalizePlates(
        Array.isArray(user.plates) && user.plates.length ? user.plates : (user.carNo ? [user.carNo] : [])
      )
  const carNo = plates.indexOf(user.carNo) >= 0 ? user.carNo : (plates[0] || '')
  return {
    userId: user._id,
    nickName: user.nickName || '',
    phone: user.phone || '',
    plates,
    carNo,
  }
}

async function userProfile(payload, user) {
  return ok(profileView(user))
}

/**
 * 保存车牌列表与默认车牌（一个用户可绑多辆车）。
 * 校验：最多 4 辆；车牌 5-10 位，只允许汉字 / 字母 / 数字 / ·；默认车牌必须在列表内。
 */
async function userPlatesSet(payload, user) {
  const plates = normalizePlates(payload.plates)
  if (!plates.length) return fail(400, '至少保留一个车牌')
  if (plates.length > 4) return fail(400, '最多绑定 4 辆车')
  const bad = plates.find((p) => p.length < 5 || p.length > 10 || !/^[0-9A-Z\u4e00-\u9fa5·]+$/.test(p))
  if (bad) return fail(400, `车牌格式不正确：${bad}`)
  let carNo = String(payload.carNo || '').trim().toUpperCase().replace(/\s+/g, '')
  if (plates.indexOf(carNo) < 0) carNo = plates[0]
  await db.collection(C.USERS).doc(user._id).update({ data: { plates, carNo, updatedAt: now() } })
  return ok(profileView(user, plates))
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

  // 微信支付未配置商户号时直接拒绝，避免创建出无法支付的 unpaid 订单占住工位
  if (payMethod === 'wxpay' && !process.env.WX_MCH_ID) {
    return fail(503, '微信支付未配置，请改用储值余额支付')
  }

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
    // 统一下单失败：回滚订单与工位，避免留下无法支付的僵尸订单
    await db.collection(C.ORDERS).doc(orderId).remove().catch(() => {})
    await db
      .collection(C.BAYS)
      .doc(bayId)
      .update({ data: { status: 'idle', orderId: null } })
      .catch(() => {})
    return fail(502, '微信支付下单失败，请稍后重试或改用储值余额')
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
  const [waiting, called, serving] = await Promise.all([
    db.collection(C.QUEUE).where({ status: 'waiting' }).orderBy('createdAt', 'asc').limit(50).get(),
    db.collection(C.QUEUE).where({ status: 'called' }).orderBy('createdAt', 'asc').limit(20).get(),
    db.collection(C.QUEUE).where({ status: 'serving' }).limit(20).get(),
  ])
  // 云数据库用 _id/_openid，前端统一按 id/userId 取，这里做一次映射，
  // 保证 local 与 cloud 两种数据源返回结构一致
  const map = (q) => Object.assign({}, q, { id: q._id, userId: q._openid })
  const servingList = (serving.data || []).map(map)
  return ok({
    waiting: (waiting.data || []).map(map),
    called: (called.data || []).map(map),
    serving: servingList,
    current: servingList[0] || null,
  })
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

/* ------------------------------ 门店管理端 ------------------------------ */

/**
 * 角色说明：users 表的 role 字段
 *   owner —— 店主（可退款、可调余额）
 *   staff —— 店员（可叫号、核销、开工位）
 *
 * ⚠️ 首个店主必须在云开发控制台手动设置：users 集合里找到自己的记录，
 *    把 role 改成 owner。绝不提供「第一个调用者自动成为店主」的逻辑，
 *    否则任何人都能在你配置之前抢占管理员权限。
 */

function startOfDay(offset) {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  if (offset) d.setDate(d.getDate() + offset)
  return d.getTime()
}

function sumPrice(list) {
  return Math.round(list.reduce((s, o) => s + Number(o.price || 0), 0) * 100) / 100
}

function denyStaff(user) {
  if (!user) return fail(403, '未获取到身份')
  if (user.role !== 'owner' && user.role !== 'staff') return fail(403, '无门店管理权限')
  return null
}

function denyOwner(user) {
  if (!user) return fail(403, '未获取到身份')
  if (user.role !== 'owner') return fail(403, '该操作仅店主可执行')
  return null
}

/** 管理操作留痕，出问题能查到是谁在什么时候改的 */
async function audit(user, action, detail) {
  try {
    await db.collection(C.ADMIN_LOGS).add({
      data: {
        action,
        detail: detail || '',
        operatorId: user ? user._id : '',
        operatorName: (user && (user.nickName || user.nickName)) || 'staff',
        openid: user ? user._openid : '',
        time: now(),
      },
    })
  } catch (e) {
    // 日志失败不阻断业务，但要留痕到云函数日志
    console.warn('[audit] 写入失败', e)
  }
}

async function staffWhoAmI(payload, user) {
  const r = user.role || ''
  return ok({ role: r, isStaff: r === 'owner' || r === 'staff', nickName: user.nickName || '' })
}

async function adminSummary(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const t0 = startOfDay()
  const from = startOfDay(-6)

  const [orderRes, bayRes, queueRes, userRes] = await Promise.all([
    db.collection(C.ORDERS).where({ createdAt: _.gte(from) }).limit(1000).get(),
    db.collection(C.BAYS).limit(50).get(),
    db.collection(C.QUEUE).where({ status: _.in(['waiting', 'called', 'serving']) }).limit(200).get(),
    db.collection(C.USERS).limit(1000).get(),
  ])

  const orders = orderRes.data || []
  const bays = bayRes.data || []
  const queue = queueRes.data || []
  const users = userRes.data || []

  const todayAll = orders.filter((o) => o.createdAt >= t0)
  const todayValid = todayAll.filter((o) => o.status !== 'cancelled')

  const trend = []
  let maxAmount = 0
  for (let i = 6; i >= 0; i--) {
    const s = startOfDay(-i)
    const e = s + 86400000
    const list = orders.filter((o) => o.createdAt >= s && o.createdAt < e && o.status !== 'cancelled')
    const amount = sumPrice(list)
    if (amount > maxAmount) maxAmount = amount
    const d = new Date(s)
    trend.push({
      label: i === 0 ? '今天' : `${d.getMonth() + 1}/${d.getDate()}`,
      amount,
      count: list.length,
    })
  }
  trend.forEach((t) => {
    t.percent = maxAmount > 0 ? Math.max(4, Math.round((t.amount / maxAmount) * 100)) : 4
  })

  const recent = orders
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 6)
    .map((o) => {
      const u = users.find((x) => x._id === o.userId) || {}
      return Object.assign({}, o, {
        id: o._id,
        nickName: u.nickName || '车主',
        phone: u.phone || '',
        canRefund: ['paid', 'in_progress', 'done'].indexOf(o.status) >= 0 && !o.refunded,
      })
    })

  return ok({
    today: {
      revenue: sumPrice(todayValid),
      orderCount: todayValid.length,
      doneCount: todayValid.filter((o) => o.status === 'done').length,
      pendingCount: todayValid.filter((o) => o.status === 'paid').length,
      runningCount: todayValid.filter((o) => o.status === 'in_progress').length,
      cancelledCount: todayAll.filter((o) => o.status === 'cancelled').length,
    },
    bays: {
      total: bays.length,
      idle: bays.filter((b) => b.status === 'idle').length,
      busy: bays.filter((b) => b.status === 'busy').length,
      disabled: bays.filter((b) => b.status === 'disabled').length,
    },
    queue: {
      waiting: queue.filter((q) => q.status === 'waiting').length,
      called: queue.filter((q) => q.status === 'called').length,
      serving: queue.filter((q) => q.status === 'serving').length,
    },
    members: {
      total: users.length,
      balanceTotal: Math.round(users.reduce((s, u) => s + Number(u.balance || 0), 0) * 100) / 100,
    },
    trend,
    recent,
  })
}

/* ---------- 工位 ---------- */

async function adminBays(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const bayRes = await db.collection(C.BAYS).limit(50).get()
  const bays = bayRes.data || []
  const ids = bays.map((b) => b.orderId).filter(Boolean)

  let orders = []
  let users = []
  if (ids.length) {
    const [or, ur] = await Promise.all([
      db.collection(C.ORDERS).where({ _id: _.in(ids) }).get(),
      db.collection(C.USERS).limit(1000).get(),
    ])
    orders = or.data || []
    users = ur.data || []
  }

  return ok(
    bays.map((b) => {
      const order = b.orderId ? orders.find((o) => o._id === b.orderId) : null
      const u = order ? users.find((x) => x._id === order.userId) || {} : {}
      const usedMin = order && order.startedAt ? Math.max(0, Math.floor((now() - order.startedAt) / 60000)) : 0
      return Object.assign({}, b, {
        id: b._id,
        order: order
          ? {
              id: order._id,
              carNo: order.carNo || u.carNo || '',
              serviceName: order.serviceName,
              status: order.status,
            }
          : null,
        usedMin,
        overtime: order && order.duration ? usedMin > order.duration * 1.5 : false,
      })
    })
  )
}

async function adminBayToggle(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const { bayId } = payload
  const res = await db.collection(C.BAYS).doc(bayId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '工位不存在')
  if (res.data.status === 'busy') return fail(409, '该工位正在使用中，请先强制释放')

  const next = res.data.status === 'disabled' ? 'idle' : 'disabled'
  await db.collection(C.BAYS).doc(bayId).update({ data: { status: next } })
  await audit(user, 'bay.toggle', `${res.data.name} → ${next === 'disabled' ? '停用' : '启用'}`)
  return ok({ bayId, status: next })
}

async function adminBayRelease(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const { bayId, reason } = payload
  const res = await db.collection(C.BAYS).doc(bayId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '工位不存在')

  const bay = res.data
  const orderId = bay.orderId

  if (orderId) {
    const or = await db.collection(C.ORDERS).doc(orderId).get().catch(() => null)
    const order = or && or.data
    if (order && ['paid', 'in_progress'].indexOf(order.status) >= 0) {
      await db.collection(C.ORDERS).doc(orderId).update({
        data: { status: 'cancelled', cancelReason: reason || '门店强制释放工位', cancelledAt: now() },
      })
      if (order.payMethod === 'balance') {
        await db.collection(C.USERS).doc(order.userId).update({ data: { balance: _.inc(order.price) } })
        await db.collection(C.BALANCE_LOGS).add({
          data: {
            _openid: order._openid,
            userId: order.userId,
            type: 'refund',
            amount: order.price,
            title: `门店释放工位退款 · ${order.serviceName}`,
            orderId,
            time: now(),
          },
        })
      }
    }
  }

  await db.collection(C.BAYS).doc(bayId).update({
    data: { status: bay.status === 'disabled' ? 'disabled' : 'idle', orderId: null },
  })
  await audit(user, 'bay.release', `${bay.name} 强制释放${orderId ? '，订单 ' + orderId : ''}（${reason || '未填原因'}）`)
  return ok({ bayId, released: true })
}

/* ---------- 排号 ---------- */

async function adminQueue(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const [qRes, bayRes] = await Promise.all([
    db
      .collection(C.QUEUE)
      .where({ status: _.in(['waiting', 'called', 'serving']) })
      .orderBy('createdAt', 'asc')
      .limit(200)
      .get(),
    db.collection(C.BAYS).where({ status: 'idle' }).limit(50).get(),
  ])

  const items = qRes.data || []
  const openids = []
  items.forEach((q) => {
    if (q._openid && openids.indexOf(q._openid) < 0) openids.push(q._openid)
  })

  let users = []
  if (openids.length) {
    const ur = await db.collection(C.USERS).where({ _openid: _.in(openids) }).limit(100).get()
    users = ur.data || []
  }

  const bays = bayRes.data || []
  const decorate = (q) => {
    const u = users.find((x) => x._openid === q._openid) || {}
    const bay = q.bayId ? bays.find((b) => b._id === q.bayId) : null
    return Object.assign({}, q, {
      id: q._id,
      userId: q._openid,
      nickName: u.nickName || '车主',
      phone: u.phone || '',
      waitMin: Math.max(0, Math.floor((now() - q.createdAt) / 60000)),
      bayName: bay ? bay.name : '',
    })
  }

  return ok({
    waiting: items.filter((q) => q.status === 'waiting').map(decorate),
    called: items.filter((q) => q.status === 'called').map(decorate),
    serving: items.filter((q) => q.status === 'serving').map(decorate),
    idleBays: bays.map((b) => ({ id: b._id, name: b.name })),
  })
}

async function adminQueueCall(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const { queueId, bayId } = payload
  const q = await db.collection(C.QUEUE).doc(queueId).get().catch(() => null)
  if (!q || !q.data) return fail(404, '排队记录不存在')
  if (q.data.status !== 'waiting') return fail(409, '该号码当前不是等待状态')

  if (bayId) {
    const b = await db.collection(C.BAYS).doc(bayId).get().catch(() => null)
    if (!b || !b.data) return fail(404, '工位不存在')
    if (b.data.status === 'disabled') return fail(409, '该工位已停用')
    if (b.data.status === 'busy') return fail(409, '该工位正在使用中')
  }

  await db.collection(C.QUEUE).doc(queueId).update({
    data: { status: 'called', calledAt: now(), bayId: bayId || '' },
  })
  await audit(user, 'queue.call', `叫号 ${q.data.no}`)

  // 推送订阅消息：失败不影响叫号结果（用户可能没订阅或次数用完）
  let bayName = ''
  if (bayId) {
    const b = await db.collection(C.BAYS).doc(bayId).get().catch(() => null)
    bayName = (b && b.data && b.data.name) || ''
  }
  subscribe
    .queueCalled(cloud, q.data._openid, { no: q.data.no, bayName })
    .then((r) => { if (!r.ok) console.log('[subscribe] queueCalled skip:', r.errCode || r.msg) })
    .catch((e) => console.log('[subscribe] queueCalled error:', e.message))

  return ok({ queueId, status: 'called' })
}

async function adminQueueSkip(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const { queueId, reason } = payload
  const q = await db.collection(C.QUEUE).doc(queueId).get().catch(() => null)
  if (!q || !q.data) return fail(404, '排队记录不存在')
  if (q.data.status === 'done') return fail(409, '该号码已完成服务')

  await db.collection(C.QUEUE).doc(queueId).update({
    data: { status: 'skipped', skippedAt: now(), skipReason: reason || '超时未到' },
  })
  await audit(user, 'queue.skip', `过号 ${q.data.no}（${reason || '超时未到'}）`)
  return ok({ queueId, status: 'skipped' })
}

async function adminQueueStart(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const { queueId } = payload
  const q = await db.collection(C.QUEUE).doc(queueId).get().catch(() => null)
  if (!q || !q.data) return fail(404, '排队记录不存在')
  if (q.data.status !== 'called') return fail(409, '请先叫号再开始服务')

  if (q.data.bayId) {
    // 条件更新抢占工位，避免两个队列同时占用同一工位
    const lock = await db
      .collection(C.BAYS)
      .where({ _id: q.data.bayId, status: 'idle' })
      .update({ data: { status: 'busy', orderId: '' } })
    if (!lock.stats || lock.stats.updated === 0) {
      return fail(409, '该工位已被占用，请重新指定')
    }
  }

  await db.collection(C.QUEUE).doc(queueId).update({
    data: { status: 'serving', startedAt: now() },
  })
  await audit(user, 'queue.start', `${q.data.no} 开始服务`)
  return ok({ queueId, status: 'serving' })
}

async function adminQueueFinish(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const { queueId } = payload
  const q = await db.collection(C.QUEUE).doc(queueId).get().catch(() => null)
  if (!q || !q.data) return fail(404, '排队记录不存在')
  if (q.data.status !== 'serving') return fail(409, '该号码不在服务中')

  await db.collection(C.QUEUE).doc(queueId).update({
    data: { status: 'done', finishedAt: now() },
  })

  // 只释放「本队列占用」的工位（orderId 为空），不动正在洗车的付费订单
  if (q.data.bayId) {
    await db
      .collection(C.BAYS)
      .where({ _id: q.data.bayId, status: 'busy', orderId: '' })
      .update({ data: { status: 'idle' } })
  }
  await audit(user, 'queue.finish', `${q.data.no} 完成服务`)
  return ok({ queueId, status: 'done' })
}

/* ---------- 订单 ---------- */

async function adminOrders(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const { status = 'all', keyword = '' } = payload
  const base = db.collection(C.ORDERS)
  const query = status && status !== 'all' ? base.where({ status }) : base
  const res = await query.orderBy('createdAt', 'desc').limit(100).get()

  let list = res.data || []
  const kw = String(keyword || '').trim().toUpperCase()
  if (kw) {
    list = list.filter((o) => {
      const hay = [o._id, o.carNo, o.serviceName].join(' ').toUpperCase()
      return hay.indexOf(kw) >= 0
    })
  }

  const userIds = []
  list.forEach((o) => {
    if (o.userId && userIds.indexOf(o.userId) < 0) userIds.push(o.userId)
  })
  let users = []
  if (userIds.length) {
    const ur = await db.collection(C.USERS).where({ _id: _.in(userIds) }).limit(1000).get()
    users = ur.data || []
  }

  const valid = list.filter((o) => o.status !== 'cancelled')

  return ok({
    list: list.map((o) => {
      const u = users.find((x) => x._id === o.userId) || {}
      return Object.assign({}, o, {
        id: o._id,
        nickName: u.nickName || '车主',
        phone: u.phone || '',
        canRefund: ['paid', 'in_progress', 'done'].indexOf(o.status) >= 0 && !o.refunded,
      })
    }),
    stats: { count: list.length, amount: sumPrice(valid) },
  })
}

async function adminOrderRefund(payload, user) {
  const deny = denyOwner(user)
  if (deny) return deny

  const { orderId, reason } = payload
  const res = await db.collection(C.ORDERS).doc(orderId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '订单不存在')

  const order = res.data
  if (order.refunded) return fail(409, '该订单已退款，请勿重复操作')
  if (['paid', 'in_progress', 'done'].indexOf(order.status) < 0) {
    return fail(400, '该订单当前状态不可退款')
  }

  const isBalance = order.payMethod === 'balance'
  const wasDone = order.status === 'done'

  if (wasDone) {
    // 已完成的订单保留完成状态，只标记退款，避免财务口径里「完成的单消失」
    await db.collection(C.ORDERS).doc(orderId).update({
      data: { refunded: true, refundAt: now(), refundReason: reason || '门店退款' },
    })
  } else {
    await db.collection(C.ORDERS).doc(orderId).update({
      data: { status: 'cancelled', cancelReason: reason || '门店退款', cancelledAt: now() },
    })
    await db.collection(C.BAYS).where({ orderId }).update({ data: { status: 'idle', orderId: null } })
  }

  if (isBalance) {
    await db.collection(C.USERS).doc(order.userId).update({ data: { balance: _.inc(order.price) } })
    await db.collection(C.BALANCE_LOGS).add({
      data: {
        _openid: order._openid,
        userId: order.userId,
        type: 'refund',
        amount: order.price,
        title: `门店退款 · ${order.serviceName}`,
        orderId,
        time: now(),
      },
    })
  }

  await audit(user, 'order.refund', `退款 ${orderId}（¥${order.price}，${reason || '未填原因'}）`)
  return ok({
    orderId,
    refunded: true,
    refundChannel: isBalance ? '储值余额' : '微信支付（需调商户退款接口）',
  })
}

/* ---------- 会员 ---------- */

async function adminMembers(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const kw = String(payload.keyword || '').trim()
  let users = []

  if (kw) {
    const reg = db.RegExp({ regexp: kw, options: 'i' })
    const ur = await db
      .collection(C.USERS)
      .where(_.or([{ phone: reg }, { nickName: reg }, { carNo: reg }]))
      .limit(50)
      .get()
    users = ur.data || []

    // 兜底：用户档案没绑车牌时，用历史订单里的车牌找人
    const or = await db.collection(C.ORDERS).where({ carNo: reg }).limit(100).get()
    const extra = []
    ;(or.data || []).forEach((o) => {
      if (o.userId && !users.some((u) => u._id === o.userId) && extra.indexOf(o.userId) < 0) {
        extra.push(o.userId)
      }
    })
    if (extra.length) {
      const er = await db.collection(C.USERS).where({ _id: _.in(extra) }).limit(50).get()
      users = users.concat(er.data || [])
    }
  } else {
    const res = await db.collection(C.USERS).orderBy('createdAt', 'desc').limit(50).get()
    users = res.data || []
  }

  let orders = []
  if (users.length) {
    const ids = users.map((u) => u._id)
    const or = await db.collection(C.ORDERS).where({ userId: _.in(ids) }).limit(1000).get()
    orders = or.data || []
  }

  return ok(
    users.map((u) => {
      const mine = orders.filter((o) => o.userId === u._id && o.status !== 'cancelled')
      return Object.assign({}, u, {
        id: u._id,
        orderCount: mine.length,
        totalSpent: sumPrice(mine),
        lastOrderAt: mine.length ? Math.max.apply(null, mine.map((o) => o.createdAt)) : 0,
      })
    })
  )
}

async function adminMemberAdjust(payload, user) {
  const deny = denyOwner(user)
  if (deny) return deny

  const { userId, amount, reason } = payload
  const val = Math.round(Number(amount) * 100) / 100
  if (!val) return fail(400, '调整金额不能为 0')
  const why = String(reason || '').trim()
  if (why.length < 2) return fail(400, '请填写调整原因')

  const res = await db.collection(C.USERS).doc(userId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '会员不存在')

  const next = Math.round((Number(res.data.balance || 0) + val) * 100) / 100
  if (next < 0) return fail(402, '调整后余额不能为负数')

  await db.collection(C.USERS).doc(userId).update({ data: { balance: _.inc(val) } })
  await db.collection(C.BALANCE_LOGS).add({
    data: {
      _openid: res.data._openid,
      userId,
      type: 'adjust',
      amount: val,
      balance: next,
      title: `门店调整：${why}`,
      orderId: '',
      time: now(),
    },
  })
  await audit(user, 'member.adjust', `${res.data.nickName || userId} 余额 ${val > 0 ? '+' : ''}${val}（${why}）`)
  return ok({ balance: next, amount: val })
}

async function adminMemberLogs(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const res = await db
    .collection(C.BALANCE_LOGS)
    .where({ userId: payload.userId })
    .orderBy('time', 'desc')
    .limit(30)
    .get()
  return ok(res.data || [])
}

async function adminLogs(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const res = await db
    .collection(C.ADMIN_LOGS)
    .orderBy('time', 'desc')
    .limit(Number(payload.limit) || 30)
    .get()
    .catch(() => ({ data: [] }))
  return ok(res.data || [])
}

/* ------------------------------ 路由表 ------------------------------ */

const ROUTES = {
  'auth.login': auth(authLogin),
  'auth.phone': auth(authPhone),
  'auth.bindPhone': auth(authBindPhone),
  'user.profile': auth(userProfile),
  'user.plates.set': auth(userPlatesSet),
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

  // 门店管理端
  'staff.whoami': auth(staffWhoAmI),
  'admin.summary': auth(adminSummary),
  'admin.bays': auth(adminBays),
  'admin.bay.toggle': auth(adminBayToggle),
  'admin.bay.release': auth(adminBayRelease),
  'admin.queue': auth(adminQueue),
  'admin.queue.call': auth(adminQueueCall),
  'admin.queue.skip': auth(adminQueueSkip),
  'admin.queue.start': auth(adminQueueStart),
  'admin.queue.finish': auth(adminQueueFinish),
  'admin.orders': auth(adminOrders),
  'admin.order.refund': auth(adminOrderRefund),
  'admin.members': auth(adminMembers),
  'admin.member.adjust': auth(adminMemberAdjust),
  'admin.member.logs': auth(adminMemberLogs),
  'admin.logs': auth(adminLogs),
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
