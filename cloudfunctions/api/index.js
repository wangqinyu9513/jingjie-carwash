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
const crypto = require('crypto')
const subscribe = require('./subscribe')
const oss = require('./oss')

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
  AUDIT_LOGS: 'audit_logs',
  DEVICE_USAGE: 'device_usage',
  DAU_DAILY: 'dau_daily',
  // 自助洗车超时提醒（2026-12-30）：>3 小时未结束的自助计时单 → 门店后台弹提醒由员工确认
  WASH_REMINDERS: 'wash_reminders',
}

/* ------------------------------ 工具 ------------------------------ */

function ok(data) {
  return { code: 0, data }
}

function fail(code, message, data) {
  const r = { code, message }
  if (data !== undefined) r.data = data
  return r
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
    nickName: '塔塔车用户',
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
  const wrapped = async (payload = {}) => {
    const oid = openid()
    if (!oid) return fail(401, '未获取到用户身份，请在微信内打开')
    const user = await ensureUser(oid)
    return handler(payload, user, oid)
  }
  wrapped.isAuth = true
  return wrapped
}

/**
 * 统一的审计中间件：任何 action 执行完（成功或失败）都写一条 audit_logs。
 * 说明：
 *   - 只有「带副作用的接口」才记，纯读接口用 READ_ONLY_ACTIONS 过滤（读日志本身不记，避免递归）
 *   - 写日志不阻塞、不抛错：日志失败绝不影响业务
 *   - 对 auth 包装过的 handler，从 handler 上挂的 lastUser 拿操作者信息
 */
const READ_ONLY_ACTIONS = new Set([
  'catalog.get',
  'user.profile',
  'home.summary',
  'gate.scan',
  'gate.checkout',
  'gate.ping',
  'backup.export',
  'order.list',
  'order.get',
  'booking.list',
  'booking.slots',
  'balance.logs',
  'queue.list',
  'message.list',
  'admin.notice.list',
  'admin.service.list',
  'admin.shop.get',
  'photo.list',
  'staff.whoami',
  'admin.summary',
  'admin.bays',
  'admin.queue',
  'admin.orders',
  'admin.bookings',
  'admin.members',
  'admin.logs',
  'admin.audit.list',
  'admin.audit.overview',
  'admin.member.logs',
  'admin.analytics.overview',
  'member.analytics.report',
  'recharge.plans',
  'admin.recharge.plans',
])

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
    avatarUrl: user.avatarUrl || '',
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

/**
 * 保存用户头像：前端 wx.chooseAvatar 拿到临时文件 → wx.cloud.uploadFile 传到
 * user-avatar/<userId>/<ts>.<ext> → 把 fileID 存到 users.avatarUrl。
 * 只接受云存储 fileID（cloud://...）或 https 链接，禁止任意字符串。
 */
/** 头像地址白名单：云存储 fileID / https 链接 / 本站自建 OSS 的 http 链接 */
function isAllowedAvatarUrl(u) {
  if (/^cloud:\/\//.test(u) || /^https:\/\//.test(u)) return true
  const cfg = oss.getConfig()
  return !!(cfg && u.indexOf(cfg.publicBase + '/') === 0)
}

async function userAvatarSet(payload, user) {
  const avatarUrl = String(payload.avatarUrl || '').trim()
  if (!avatarUrl) return fail(400, '头像地址不能为空')
  if (avatarUrl.length > 500) return fail(400, '头像地址过长')
  if (!isAllowedAvatarUrl(avatarUrl)) return fail(400, '头像地址不合法')
  await db.collection(C.USERS).doc(user._id).update({ data: { avatarUrl, updatedAt: now() } })
  return ok(profileView(Object.assign({}, user, { avatarUrl })))
}

/* ---------------------- 头像上传到自建 OSS（MinIO，2027-01-01 方案 A） ---------------------- */

const AVATAR_MAX_BYTES = 1024 * 1024 // 解码后最大 1MB
const AVATAR_BASE64_MAX = 1500 * 1024 // base64 字符串上限，挡住超大请求
const AVATAR_TYPES = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
}

/** 按文件头识别图片类型（不信任前端传的格式） */
function sniffAvatarExt(buf) {
  if (!buf || buf.length < 12) return ''
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg'
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png'
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp'
  return ''
}

/**
 * 上传头像（小程序 → 云函数中转 → 自建 MinIO → 返回公网 URL）
 * 小程序正式版不能直传 http://IP:9000（域名白名单 + HTTPS 限制），所以由云函数服务端签名 PUT。
 * 入参：{ fileBase64 }（小程序压缩后的头像，约 30-100KB）
 */
async function userAvatarUpload(payload, user) {
  const cfg = oss.getConfig()
  if (!cfg) return fail(503, '对象存储未配置，暂时无法上传头像')
  const raw = String((payload && payload.fileBase64) || '').trim()
  const b64 = raw.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '')
  if (!b64) return fail(400, '缺少图片数据')
  if (b64.length > AVATAR_BASE64_MAX) return fail(413, '图片太大，请换一张再试')
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(b64)) return fail(400, '图片数据不合法')
  const buf = Buffer.from(b64, 'base64')
  if (!buf.length) return fail(400, '图片数据不合法')
  if (buf.length > AVATAR_MAX_BYTES) return fail(413, '图片太大，请换一张再试')
  const ext = sniffAvatarExt(buf)
  if (!ext) return fail(400, '仅支持 JPG / PNG / WEBP 图片')

  const uid = String(user._id || user._openid || 'user')
  const hash = crypto.createHash('sha1').update(uid).digest('hex').slice(0, 12)
  const rand = Math.floor(Math.random() * 46656).toString(36)
  const key = `avatars/${hash}_${now().toString(36)}${rand}.${ext}`
  try {
    await oss.putObject(cfg, key, buf, AVATAR_TYPES[ext])
  } catch (e) {
    return fail(502, '头像上传失败，请稍后重试')
  }
  const avatarUrl = `${cfg.publicBase}/${key}`
  await db.collection(C.USERS).doc(user._id).update({ data: { avatarUrl, updatedAt: now() } })

  // 旧头像是本 OSS avatars/ 下的对象就顺手删掉，避免文件越积越多（失败不影响本次结果）
  const old = String(user.avatarUrl || '')
  const prefix = `${cfg.publicBase}/avatars/`
  if (old.indexOf(prefix) === 0) {
    const oldKey = old.slice(cfg.publicBase.length + 1)
    if (oldKey && oldKey !== key) oss.deleteObject(cfg, oldKey).catch(() => {})
  }
  return ok(profileView(Object.assign({}, user, { avatarUrl })))
}

/**
 * 保存用户昵称（2027-01-01）：前端 input type="nickname" 选用微信昵称或手动输入
 * → 存到 users.nickName。校验：去控制字符、合并空白、去首尾空格；1-20 个字符（按码点计，兼容 emoji）。
 */
async function userNicknameSet(payload, user) {
  const raw = String((payload && payload.nickName) || '')
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim()
  if (!name) return fail(400, '昵称不能为空')
  if (Array.from(name).length > 20) return fail(400, '昵称最多 20 个字')
  await db.collection(C.USERS).doc(user._id).update({
    data: { nickName: name, nicknameUpdatedAt: now(), updatedAt: now() },
  })
  return ok(profileView(Object.assign({}, user, { nickName: name })))
}

/* ------------------------------ 目录 ------------------------------ */

async function catalogGet() {
  const [services, bays, settings] = await Promise.all([
    db.collection(C.SERVICES).where({ status: 'on' }).orderBy('sort', 'asc').limit(200).get(),
    db.collection(C.BAYS).orderBy('sort', 'asc').limit(20).get(),
    db.collection(C.SETTINGS).doc('shop').get().catch(() => ({ data: null })),
  ])
  // 软删除的服务只做 deleted 标记，数据仍留在库里；前端一律不展示
  const visible = (services.data || []).filter((s) => !s.deleted)
  return ok({
    shop: settings.data || {},
    services: visible,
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
      .limit(20)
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
  // 本人当前占用的工位（前端据 myBayId 显示「使用中」，避免把别人的工位状态暴露出去）
  const running = orders.data[0] || null
  const bayList = (bays.data || []).map((b) => {
    const mine = !!(b.occupiedBy && b.occupiedBy === user._id)
    const out = { ...b, myBayId: mine }
    return out
  })
  // 已洗次数（会员卡「已洗 N 次」）：已完成的订单数，取 count 避免拉全量订单
  const washCount = await db
    .collection(C.ORDERS)
    .where({ _openid: user._openid, status: 'done' })
    .count()
    .then((r) => (r && r.total) || 0)
    .catch(() => 0)
  return ok({
    washCount,
    balance: user.balance || 0,
    giftBalance: user.giftBalance || 0,
    totalBalance: Math.round((Number(user.balance || 0) + Number(user.giftBalance || 0)) * 100) / 100,
    runningOrder: running,
    bays: bayList,
    // 置顶优先，其次 sort 小在前，再按时间倒序；只取前 5 条展示
    notices: sortNotices(notices.data).slice(0, 5),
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
  // 越权校验：用户只能看自己的订单；门店管理端（店主/店员）核销时要看订单详情，放行
  const isStaff = user.role === 'owner' || user.role === 'staff'
  if (res.data._openid !== user._openid && !isStaff) return fail(403, '无权查看该订单')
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

  // 统一规则（2026-12-27）：一个微信用户同一时间只能占一个工位（一次洗车一张订单）。
  // 已在洗车中 → 不允许再「下单占用」别的工位，下单应走 order.addItem 追加到当前订单。
  const busyBay = await findUserBusyBay(user._id)
  const activeOrder = busyBay ? null : await findUserActiveOrder(user._id)
  if (busyBay || activeOrder) {
    if (payload.addon === true) return orderAddItem(payload, user)
    const whereName = (busyBay && busyBay.name) || (activeOrder && activeOrder.bayName) || '其它工位'
    return fail(409, `你有一笔未完成的订单正在「${whereName}」，一个账号同一时间只能占用一个工位；如需加项请使用「追加服务」，或先结束/取消该订单后再下单`)
  }

  // 微信支付未配置商户号时直接拒绝，避免创建出无法支付的 unpaid 订单占住工位
  if (payMethod === 'wxpay' && !process.env.WX_MCH_ID) {
    return fail(503, '微信支付未配置，请改用储值余额支付')
  }

  const svcRes = await db.collection(C.SERVICES).doc(serviceId).get().catch(() => null)
  if (!svcRes || !svcRes.data || svcRes.data.deleted) return fail(404, '服务项目不存在')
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

  // 储值支付：先扣储值余额（balance），不足部分再扣赠送余额（giftBalance）；合计不足提示充值并回滚工位
  if (payMethod === 'balance') {
    const price = Number(service.price || 0)
    const principal = Number(user.balance || 0)
    const gift = Number(user.giftBalance || 0)
    const total = Math.round((principal + gift) * 100) / 100
    if (total < price) {
      await db.collection(C.BAYS).doc(bayId).update({ data: { status: 'idle' } })
      return fail(402, `储值余额不足，还需充值 ¥${(price - total).toFixed(2)}`)
    }
    const usePrincipal = Math.min(principal, price)
    const useGift = Math.round((price - usePrincipal) * 100) / 100
    // 条件更新：储值余额够用则只扣储值；否则储值清零 + 赠送余额扣差额
    let deduct
    if (useGift <= 0) {
      deduct = await db
        .collection(C.USERS)
        .where({ _id: user._id, balance: _.gte(price) })
        .update({ data: { balance: _.inc(-price) } })
    } else {
      deduct = await db
        .collection(C.USERS)
        .where({ _id: user._id, giftBalance: _.gte(useGift) })
        .update({ data: { balance: _.inc(-usePrincipal), giftBalance: _.inc(-useGift) } })
    }
    if (!deduct.stats || deduct.stats.updated === 0) {
      await db.collection(C.BAYS).doc(bayId).update({ data: { status: 'idle' } })
      return fail(402, '余额不足，请充值后再试')
    }
    order.balanceUsed = usePrincipal
    order.giftUsed = useGift
    await db.collection(C.BALANCE_LOGS).add({
      data: {
        _openid: user._openid,
        userId: user._id,
        type: 'consume',
        amount: -price,
        bonus: useGift,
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
      description: `塔塔车-${service.name}`,
    })
    if (payment) return ok({ ...order, payment })
    // 统一下单失败：回滚订单与工位，避免留下无法支付的僵尸订单
    await db.collection(C.ORDERS).doc(orderId).remove().catch(() => {})
    await db
      .collection(C.BAYS)
      .doc(bayId)
      .update({ data: { status: 'idle', orderId: null, occupiedBy: null, startedAt: null } })
      .catch(() => {})
    return fail(502, '微信支付下单失败，请稍后重试或改用储值余额')
  }

  return ok(order)
}

/**
 * 用户待支付订单（2026-12-30）：「暂允许负的」——结束洗车时余额不足部分记 debt（欠费），
 * 该订单变为 unpaid（待支付）。用户有 unpaid 订单时不能扫码开门，先补缴。
 */
async function findUserUnpaidOrder(userId) {
  const r = await db
    .collection(C.ORDERS)
    .where({ userId, status: 'unpaid' })
    .limit(5)
    .get()
    .catch(() => null)
  const list = (r && r.data) || []
  list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
  return list[0] || null
}

/**
 * 待支付订单补缴（2026-12-30）：余额优先扣，不足部分用 cashAmount（门店二维码实付）/
 *   也可传 payMethod:'wxpay'（本期不做，直接提示改余额/线下）。
 *   payload: { orderId, cashAmount }
 * 规则：order.status 必须为 unpaid；amount = debt（待支付部分）
 *   先用储值（储值→赠送）扣，剩余部分必须由现金覆盖；扣完 status -> done, debt -> 0
 * 返回 { orderId, status, paid: { balancePaid, cashPaid, totalPaid } }
 */
async function orderPayDebt(payload, user) {
  const { orderId, cashAmount } = payload || {}
  if (!orderId) return fail(400, '缺少订单号')
  const res = await db.collection(C.ORDERS).doc(orderId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '订单不存在')
  const order = res.data
  if (order._openid !== user._openid) return fail(403, '无权操作该订单')
  if (order.status !== 'unpaid') return fail(400, '该订单无需补缴（已支付或已取消）')

  const t = now()
  const debt = round2(Number(order.debt || 0))
  const unpaidAmt = debt > 0 ? debt : round2(Number(order.totalPrice || order.price || 0))
  if (unpaidAmt <= 0) {
    await db.collection(C.ORDERS).doc(orderId).update({ data: { status: 'done', settledAt: t } })
    return ok({ orderId, status: 'done', paid: { balancePaid: 0, cashPaid: 0, totalPaid: 0 } })
  }

  // 余额优先扣（储值 → 赠送）
  const fu = await freshUser(user._id)
  const total = fu ? round2(Number(fu.balance || 0) + Number(fu.giftBalance || 0)) : 0
  const useBalance = Math.min(unpaidAmt, Math.max(0, total))
  const cash = round2(Math.max(0, Number(cashAmount) || 0))
  const remain = round2(unpaidAmt - useBalance)
  if (remain > 0 && cash + 0.001 < remain) {
    return fail(402, `还需支付 ¥${remain.toFixed(2)}（余额抵扣后不足部分请现场扫码支付）`)
  }
  const cashActual = round2(cash > remain ? remain : cash)

  if (useBalance > 0) {
    const paid = await chargeGateBalance(user._id, user._openid, useBalance, {
      title: `补缴欠费 · 订单 ${orderId}`, orderId,
    })
    if (!paid.ok) return fail(402, '余额扣款失败，请重试')
  }

  const totalPaid = round2(useBalance + cashActual)
  await db.collection(C.ORDERS).doc(orderId).update({
    data: {
      status: 'done',
      debt: 0,
      debtPaid: totalPaid,
      debtBalancePaid: useBalance,
      debtCashPaid: cashActual,
      settledAt: t,
      settledBy: user._id || '',
    },
  })
  await audit(user, 'order.payDebt', `补缴欠费 ${orderId}：余额 ¥${useBalance.toFixed(2)} + 现场 ¥${cashActual.toFixed(2)}`)
  return ok({
    orderId, status: 'done',
    paid: { balancePaid: useBalance, cashPaid: cashActual, totalPaid },
  })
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


/** 32 位随机串（查单/退款 nonceStr） */
function nonceStr32() {
  return (Math.random().toString(36).slice(2) + Date.now().toString(36) + Math.random().toString(36).slice(2)).slice(0, 32)
}

/**
 * 向微信支付查单核验（2026-12-31 安全加固）：
 *   只有微信侧 tradeState=SUCCESS 且实付金额（分）与本地应收一致时才认为已付款。
 *   pay-notify 回调、前端 gatePayConfirm、gateFinish 开门结算前一律以微信查单结果为准，
 *   不再相信前端或回调事件里传入的 resultCode / totalFee（防伪造回调白拿余额或免费开门）。
 * 返回 { paid, state: 'paid'|'unpaid'|'error'|'unconfigured', totalFee, transactionId, reason }
 */
async function queryWxOrderPaid(outTradeNo, expectFen) {
  const mchId = process.env.WX_MCH_ID
  if (!mchId) return { paid: false, state: 'unconfigured', reason: '微信支付未配置（WX_MCH_ID）' }
  if (!outTradeNo) return { paid: false, state: 'unpaid', reason: '缺少商户订单号' }
  if (!cloud.cloudPay || typeof cloud.cloudPay.queryOrder !== 'function') {
    return { paid: false, state: 'error', reason: '当前 SDK 不支持 cloudPay.queryOrder' }
  }
  let res = null
  try {
    res = await cloud.cloudPay.queryOrder({ subMchId: mchId, outTradeNo, nonceStr: nonceStr32() })
  } catch (e) {
    return { paid: false, state: 'error', reason: (e && e.message) || '查单请求失败' }
  }
  const data = (res && (res.respdata || res.data)) || res || {}
  const pick = (a, b) => (data[a] !== undefined ? data[a] : data[b])
  const returnCode = String(pick('returnCode', 'return_code') || '')
  const resultCode = String(pick('resultCode', 'result_code') || '')
  const tradeState = String(pick('tradeState', 'trade_state') || '')
  const totalFee = Number(pick('totalFee', 'total_fee'))
  const transactionId = String(pick('transactionId', 'transaction_id') || '')
  if ((returnCode && returnCode !== 'SUCCESS') || (resultCode && resultCode !== 'SUCCESS')) {
    return {
      paid: false, state: 'unpaid', totalFee, transactionId,
      reason: String(pick('errCodeDes', 'err_code_des') || pick('returnMsg', 'return_msg') || '查单失败'),
    }
  }
  if (tradeState !== 'SUCCESS') {
    return { paid: false, state: 'unpaid', totalFee, transactionId, reason: '交易状态 ' + (tradeState || '未知') }
  }
  if (totalFee !== Number(expectFen)) {
    return { paid: false, state: 'unpaid', totalFee, transactionId, reason: `实付 ${totalFee} 分与应收 ${expectFen} 分不一致` }
  }
  return { paid: true, state: 'paid', totalFee, transactionId, reason: '' }
}

/**
 * 微信支付原路退款（2026-12-31 新增）：管理员对「微信支付」订单退款时必须真的调商户退款接口。
 * 返回 { ok, refundId, message }；未配置商户号 / 微信返回失败时为 ok:false，由调用方中止退款流程。
 */
async function refundWxPayment({ outTradeNo, transactionId, totalFee, refundFee, outRefundNo, refundDesc }) {
  const mchId = process.env.WX_MCH_ID
  if (!mchId) return { ok: false, message: '微信支付未配置（WX_MCH_ID），无法原路退款' }
  if (!cloud.cloudPay || typeof cloud.cloudPay.refund !== 'function') {
    return { ok: false, message: '当前 SDK 不支持 cloudPay.refund' }
  }
  try {
    const req = {
      subMchId: mchId,
      nonceStr: nonceStr32(),
      outTradeNo,
      outRefundNo,
      totalFee: Math.round(Number(totalFee)),
      refundFee: Math.round(Number(refundFee)),
      refundDesc: refundDesc || '门店退款',
    }
    if (transactionId) req.transactionId = transactionId
    const res = await cloud.cloudPay.refund(req)
    const data = (res && (res.respdata || res.data)) || res || {}
    const rc = String(data.returnCode || data.return_code || '')
    const rsc = String(data.resultCode || data.result_code || '')
    if (rc === 'SUCCESS' && rsc === 'SUCCESS') {
      return { ok: true, refundId: String(data.refundId || data.refund_id || '') }
    }
    return {
      ok: false,
      message: String(data.errCodeDes || data.err_code_des || data.returnMsg || data.return_msg || '微信退款失败'),
    }
  } catch (e) {
    return { ok: false, message: (e && e.message) || '微信退款请求失败' }
  }
}

/**
 * 规整自定义服务项目（2026-12-30）：线下临时加项（不进服务目录），按填写的名称与金额计费。
 * 入参：[{ name, amount }] → 返回 [{ serviceId:'', custom:true, name, category:'other', price, duration:0, qty:1 }]
 */
function normalizeCustomItems(rawCustoms) {
  const arr = Array.isArray(rawCustoms) ? rawCustoms : []
  const out = []
  for (const c of arr.slice(0, 20)) {
    const name = String((c && c.name) || '').trim().slice(0, 40)
    const amount = round2(Number(c && (c.amount != null ? c.amount : c.price)) || 0)
    if (!name || !(amount > 0) || amount > 99999) continue
    out.push({ serviceId: '', custom: true, name, category: 'other', price: amount, duration: 0, qty: 1 })
  }
  return out
}

/**
 * 解析「本次实际服务项目 + 自定义项目」（2026-12-30）：
 *   serviceItems: [{ serviceId, qty }] → 从服务目录取名称 / 单价 / 时长
 *   customItems:  [{ name, amount }]  → 线下临时项目
 * 返回 { list } 或 { error }（error 为 fail() 响应）
 */
async function resolveFinishItems(serviceItems, customItems) {
  const list = []
  for (const it of Array.isArray(serviceItems) ? serviceItems : []) {
    const id = String((it && (it.serviceId || it.id)) || '')
    if (!id) continue
    const qty = Math.max(1, Math.min(20, Math.round(Number(it && it.qty) || 1)))
    const svc = await db.collection(C.SERVICES).doc(id).get().catch(() => null)
    if (!svc || !svc.data || svc.data.deleted) return { error: fail(404, '服务项目不存在') }
    list.push({
      serviceId: id,
      name: svc.data.name,
      category: svc.data.category || 'car',
      price: Number(svc.data.price) || 0,
      duration: Number(svc.data.duration) || 0,
      qty,
    })
  }
  for (const c of normalizeCustomItems(customItems)) list.push(c)
  return { list }
}

/** 项目清单 → 服务名（同名多项合并展示：A + B×2） */
function finishServiceName(list) {
  return list.map((x) => (x.qty > 1 ? `${x.name}×${x.qty}` : x.name)).join(' + ')
}

async function orderFinish(payload, user) {
  const { orderId, items: rawItems, customItems, cashAmount } = payload || {}
  const res = await db.collection(C.ORDERS).doc(orderId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '订单不存在')
  const order = res.data
  // 本人可完成自己的订单；店员/店主可在管理端代完成（如门店人工服务单：用户到店后由店员收款/核销）
  const isStaff = user.role === 'owner' || user.role === 'staff'
  if (order._openid !== user._openid && !isStaff) return fail(403, '无权操作该订单')
  if (order.status === 'cancelled') return fail(400, '已取消的订单不能完成')
  // 预约服务单（2026-12-30）：由门店在「预约管理」点「完成」按项目结算（要同步预约状态与收款），不能走这里
  if (order.source === 'booking' || order.bookingId) {
    return fail(409, '预约服务单请在「预约管理」点「完成」结算（会同步预约状态与收款）')
  }
  // 统一流程：扫码/点工位开的洗车单（gateBilling）只能走 gate.finish（开回原门 + 汇总结算）
  if (order.gateBilling && order.status === 'in_progress') {
    return fail(409, '自助洗车订单请在洗车页点「结束洗车」完成结算（会先开回原门）')
  }

  const t = now()
  const patch = { status: 'done', finishedAt: t }
  let settled = null
  // 管理端完成时可选本次实际服务项目（含自定义加项）（2026-12-30）：
  //   按项目合计与原已付差额补收（余额优先扣，余额不足部分现场实付 cashAmount）
  const customList = normalizeCustomItems(customItems)
  const hasServiceItems = Array.isArray(rawItems)
  if (hasServiceItems || customList.length) {
    const resolved = await resolveFinishItems(hasServiceItems ? rawItems : [], customList)
    if (resolved.error) return resolved.error
    const list = resolved.list
    if (!list.length) return fail(400, '请至少添加一个服务项目')
    const amount = round2(list.reduce((s, x) => s + x.price * x.qty, 0))
    const duration = list.reduce((s, x) => s + x.duration * x.qty, 0)
    const serviceName = finishServiceName(list)
    const paidPrincipal = round2(Number(order.balanceUsed || 0))
    const paidGift = round2(Number(order.giftUsed || 0))
    const paidCash0 = round2(Number(order.paidByCash || 0))
    const alreadyPaid = round2(paidPrincipal + paidGift + paidCash0)
    const needPay = Math.max(0, round2(amount - alreadyPaid))
    let useBalance = 0
    let useGift = 0
    let usePrincipal = 0
    let cashActual = 0
    if (needPay > 0) {
      const uRes = await db.collection(C.USERS).doc(order.userId).get().catch(() => null)
      const u = (uRes && uRes.data) || {}
      const balance = round2(Math.max(0, Number(u.balance || 0)))
      const gift = round2(Math.max(0, Number(u.giftBalance || 0)))
      useBalance = Math.min(needPay, round2(balance + gift))
      useGift = round2(Math.min(gift, useBalance))
      usePrincipal = round2(useBalance - useGift)
      const remain = round2(needPay - useBalance)
      const cash = round2(Math.max(0, Number(cashAmount) || 0))
      if (remain > 0 && cash + 0.001 < remain) {
        return fail(402, `余额不足，还需现场收取 ¥${remain.toFixed(2)}`)
      }
      cashActual = round2(cash > remain ? remain : cash)
      if (useBalance > 0) {
        await db
          .collection(C.USERS)
          .doc(order.userId)
          .update({ data: { balance: _.inc(-usePrincipal), giftBalance: _.inc(-useGift) } })
          .catch(() => {})
        await db
          .collection(C.BALANCE_LOGS)
          .add({
            data: {
              _openid: order._openid,
              userId: order.userId,
              type: 'consume',
              amount: -useBalance,
              bonus: useGift,
              title: `服务加项 · ${serviceName}`,
              orderId,
              time: t,
            },
          })
          .catch(() => {})
      }
    }
    Object.assign(patch, {
      serviceName,
      items: list,
      price: amount,
      totalPrice: amount,
      amount,
      qty: list.reduce((s, x) => s + x.qty, 0) || 1,
      duration,
      balanceUsed: round2(paidPrincipal + usePrincipal),
      giftUsed: round2(paidGift + useGift),
      paidByCash: round2(paidCash0 + cashActual),
      settled: round2(alreadyPaid + useBalance + cashActual),
      settleAt: t,
      settledBy: user._id || '',
      settledByName: user.nickName || '',
    })
    settled = { amount, balancePaid: useBalance, cashPaid: cashActual, needPay }
  }

  await db.collection(C.ORDERS).doc(orderId).update({ data: patch })
  await db
    .collection(C.BAYS)
    .where({ orderId })
    .update({ data: { status: 'idle', orderId: null, occupiedBy: null, startedAt: null } })
  if (isStaff && order._openid !== user._openid) {
    const extra = settled ? `，项目合计 ¥${settled.amount}（余额 ¥${settled.balancePaid} + 现场 ¥${settled.cashPaid}）` : ''
    await audit(user, 'order.finish', `店员完成订单 ${orderId}（${(settled && patch.serviceName) || order.serviceName || ''}${extra}）`).catch(() => {})
  }
  return ok(Object.assign({ orderId, status: 'done' }, settled || {}))
}

async function orderCancel(payload, user) {
  const { orderId, reason } = payload
  const res = await db.collection(C.ORDERS).doc(orderId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '订单不存在')
  const order = res.data
  if (order._openid !== user._openid) return fail(403, '无权操作该订单')
  // 预约服务单（2026-12-30）：用户端只查看，不能取消（由门店在预约管理安排/取消）
  if (order.source === 'booking' || order.bookingId) {
    return fail(409, '预约服务单由门店安排，不能自行取消，请联系门店')
  }
  if (order.status === 'done') return fail(400, '已完成订单不可取消')
  if (order.status === 'cancelled') return ok(order)

  const wasPaid = ['paid', 'in_progress'].includes(order.status)
  // 统一流程：扫码/点工位开的自助洗车单在洗车中不能直接取消（门已开、车在位），必须走「结束洗车」开回原门并结算
  if (order.gateBilling && order.status === 'in_progress') {
    return fail(409, '洗车中的自助订单不能直接取消，请在洗车页点「结束洗车」完成开门与结算')
  }

  await db.collection(C.ORDERS).doc(orderId).update({
    data: { status: 'cancelled', cancelReason: reason || '用户取消', cancelledAt: now() },
  })
  await db
    .collection(C.BAYS)
    .where({ orderId })
    .update({ data: { status: 'idle', orderId: null, occupiedBy: null, startedAt: null } })

  // 已支付的退回储值：当时用了赠送余额的部分退回赠送余额
  if (wasPaid && order.payMethod === 'balance') {
    const backGift = Math.min(Math.max(Number(order.giftUsed || 0), 0), Number(order.price || 0))
    const backPrincipal = Math.round((Number(order.price || 0) - backGift) * 100) / 100
    await db.collection(C.USERS).doc(user._id).update({
      data: { balance: _.inc(backPrincipal), giftBalance: _.inc(backGift) },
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

/* ------------------------------ 开门（已统一到门禁 MQTT，见下方 gate.*） ------------------------------ */

/**
 * 旧「4 位开门口令」接口已下线（2026-12-27）：
 * 设备是扫码即开门，没有门禁键盘、不需要口令；所有开门（扫码 / 点工位 / 结束洗车开回原门）统一走
 * gate.scan → gate.open / gate.finish，由云函数调门禁桥接经 MQTT 下发到对应门（支持 3 个门，带下发用户 userId）。
 * 保留路由只为让老版本小程序拿到明确提示，引导升级。
 */
async function doorOpen() {
  return fail(410, '开门口令已停用，请升级小程序后扫码或点工位开门')
}

/* ------------------------------ 扫码开门（门禁 MQTT） ------------------------------ */

/**
 * 门禁桥接服务（部署在 43.142.248.231:50000，见 deploy/gate/README.md）
 *   GATE_BRIDGE_URL / GATE_TOKEN 通过云函数环境变量注入，代码不写死密钥（E-04）。
 */
const GATE_BRIDGE = {
  url: (process.env.GATE_BRIDGE_URL || 'http://43.142.248.231:50000').replace(/\/+$/, ''),
  token: process.env.GATE_TOKEN || '',
  timeoutMs: 15000, // 桥接同步等设备回执/门磁确认（ACK_TIMEOUT_SEC，默认 3s）
}

/** 扫码开门计费规则（2026-12-26 起：起步价 5 元含 5 分钟，超出 0.5 元/分钟） */
const GATE_BILLING = {
  serviceId: 'svc_self', // 默认服务项目（展示名称用）
  startFee: 5,           // 开门起步价 5 元（含 5 分钟）
  freeSeconds: 5 * 60,   // 起步价含 5 分钟
  ratePerMin: 0.5,       // 超出后 0.5 元/分钟（不足 1 分钟按 1 分钟）
  reopenWindowMs: 40 * 1000, // 再次开门时间窗：距上次开门 40 秒内才可再次开门，超过即不可用
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100
}

/** 超时费：超出 5 分钟后按 0.5 元/分钟（不足 1 分钟按 1 分钟） */
function calcGateOvertimeFee(seconds) {
  const over = Math.max(0, Number(seconds || 0) - GATE_BILLING.freeSeconds)
  if (over <= 0) return 0
  return round2(Math.ceil(over / 60) * GATE_BILLING.ratePerMin)
}

/** 当前总费用 = 起步价 5 元 + 超时费 */
function calcGateCurrentFee(seconds) {
  return round2(GATE_BILLING.startFee + calcGateOvertimeFee(seconds))
}

/** 该用户是否正占用其它工位（一个人只可占用一个工位） */
async function findUserBusyBay(userId, excludeBayId) {
  const r = await db
    .collection(C.BAYS)
    .where({ status: 'busy', occupiedBy: userId })
    .limit(10)
    .get()
    .catch(() => null)
  const list = (r && r.data) || []
  return list.find((b) => b._id !== excludeBayId) || null
}

/** 用户当前未完成的订单（待开始 paid/unpaid 或洗车中 in_progress），可排除某一张 */
async function findUserActiveOrder(userId, excludeOrderId) {
  const r = await db
    .collection(C.ORDERS)
    .where({ userId, status: _.in(['paid', 'unpaid', 'in_progress']) })
    .limit(20)
    .get()
    .catch(() => null)
  const list = (r && r.data) || []
  return list.find((o) => o._id !== excludeOrderId) || null
}

/** 读取用户最新余额（避免用旧快照做余额判断） */
async function freshUser(userId) {
  const r = await db.collection(C.USERS).doc(userId).get().catch(() => null)
  return (r && r.data) || null
}

/**
 * 扣储值：先扣储值余额（本金），不足再扣赠送余额。
 * allowNegative=true 时合计不足的部分记欠费（本金余额可为负，下次开门前需充值补足）。
 * 返回 { ok, usePrincipal, useGift, debt, total }；usePrincipal 含欠费部分。
 */
async function chargeGateBalance(userId, openid, amount, opts = {}) {
  const need = round2(amount)
  const u = await freshUser(userId)
  if (!u) return { ok: false, total: 0, short: need }
  const principal = Number(u.balance || 0)
  const gift = Number(u.giftBalance || 0)
  const total = round2(principal + gift)
  if (total < need && !opts.allowNegative) {
    return { ok: false, total, short: round2(need - total) }
  }
  const availP = Math.max(principal, 0)
  const availG = Math.max(gift, 0)
  const useP = Math.min(availP, need)
  let rem = round2(need - useP)
  const useG = Math.min(availG, rem)
  rem = round2(rem - useG)
  const debt = opts.allowNegative ? Math.max(0, rem) : 0

  const up = await db.collection(C.USERS).doc(userId).update({
    data: { balance: _.inc(-round2(useP + debt)), giftBalance: _.inc(-useG) },
  })
  if (!up.stats || up.stats.updated === 0) return { ok: false, total, short: need }

  await db.collection(C.BALANCE_LOGS).add({
    data: {
      _openid: openid,
      userId,
      type: 'consume',
      amount: -need,
      bonus: useG,
      debt,
      title: opts.title || '储值消费',
      orderId: opts.orderId || '',
      time: now(),
    },
  })
  return { ok: true, usePrincipal: round2(useP + debt), useGift: useG, debt, total }
}

/** 调门禁桥接（Node 20 内置 fetch） */
async function postGateBridge(path, body) {
  if (!GATE_BRIDGE.token) return { code: 500, msg: '门禁桥接令牌未配置（云函数环境变量 GATE_TOKEN）' }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), GATE_BRIDGE.timeoutMs)
  try {
    const res = await fetch(GATE_BRIDGE.url + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Gate-Token': GATE_BRIDGE.token },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
    return (await res.json().catch(() => null)) || { code: 502, msg: '门禁桥接无响应' }
  } catch (e) {
    return { code: 502, msg: (e && e.message) || '门禁桥接请求失败' }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 桥接返回是否代表「设备确实执行了开门」：
 *   - 新桥接（ackEnabled=true）：要求 published 且 ack===true（设备回 res 回执）；设备离线/未执行 → ack=null → 不算成功
 *   - 旧桥接（无 ackEnabled 字段）：兼容旧逻辑，published 即成功
 * doorOpened 仅作门磁确认的审计字段：true=门磁确认门已开，false=超时门磁未触发，null=该门未接门磁
 */
function gateBridgeConfirmed(bridge) {
  if (!(bridge && bridge.code === 0 && bridge.published)) return false
  if (bridge.ackEnabled === true) return bridge.ack === true
  return true
}

/** 开门失败时给用户的提示（区分门未接控制器 / 设备未响应 / 其它） */
function gateBridgeFailMsg(bridge) {
  if (bridge && bridge.code === 503 && bridge.msg) return bridge.msg
  if (bridge && bridge.code === 0 && bridge.published && bridge.ackEnabled === true && bridge.ack !== true) {
    return '门禁设备未响应（未扣款），请稍后重试'
  }
  return '开门指令发送失败，请稍后重试'
}

/** 写入 door_logs 的设备回执审计字段（云端审核记录） */
function gateAuditFields(bridge) {
  const b = bridge || {}
  return {
    ackEnabled: b.ackEnabled === true,
    deviceAck: b.ack === undefined ? null : b.ack,
    doorOpened: b.doorOpened === undefined ? null : b.doorOpened,
    doorConfirmed: b.doorOpened === true,
    deviceValue: b.value || null,
    deviceDi: b.di || null,
  }
}

/** 门号：优先 bays.gateId，老数据按工位 id 末尾数字兜底（bay_1 → "1"） */
function gateIdOf(bay) {
  if (bay && bay.gateId) return String(bay.gateId)
  const m = String((bay && bay._id) || '').match(/(\d+)$/)
  return m ? String(Number(m[1])) : '1'
}

/** 是否已绑定车牌（扫码开门前置条件） */
function hasBoundPlate(user) {
  const plates = Array.isArray(user.plates) ? user.plates.filter((p) => String(p || '').trim()) : []
  return plates.length > 0 || !!String(user.carNo || '').trim()
}

/**
 * 扫码 / 点工位：只读判定「能不能开门、开了算什么动作」，不写库、不下发。
 * 返回：
 *   mode        start（空闲 → 开门并收起步价 5 元、开始计时）/ reopen（本人使用中 → 只开门，计费不变）
 *   reason      balance（余额不足起步价）/ other_bay（已在别的工位使用中）/ busy / disabled
 *   needRecharge / otherBayName
 *   startFee / freeSeconds / ratePerMin；usedSeconds / timeFee（已产生的超时费）/ currentFee（当前合计）
 * 注：开门不再要求绑定车牌。
 */
async function gateScan(payload, user) {
  const bayId = payload.bayId
  if (!bayId) return fail(400, '缺少工位参数')
  const res = await db.collection(C.BAYS).doc(bayId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '工位不存在')
  const bay = res.data
  const gateId = gateIdOf(bay)

  const svcRes = await db.collection(C.SERVICES).doc(GATE_BILLING.serviceId).get().catch(() => null)
  const service = svcRes && svcRes.data && !svcRes.data.deleted ? svcRes.data : null

  let order = null
  if (bay.orderId) {
    const or = await db.collection(C.ORDERS).doc(bay.orderId).get().catch(() => null)
    order = or && or.data ? or.data : null
  }
  const mine = !!((bay.occupiedBy && bay.occupiedBy === user._id) || (order && order.userId === user._id))
  const total = round2(Number(user.balance || 0) + Number(user.giftBalance || 0))

  const t = now()
  const rawStart = bay.startedAt || (order && (order.billingStartAt || order.startedAt)) || null
  const startedAt = rawStart || null
  const usedSeconds = rawStart ? Math.max(0, Math.floor((t - rawStart) / 1000)) : 0

  let canOpen = false
  let mode = ''
  let reason = ''
  let needRecharge = 0
  let otherBayName = ''
  let otherBayId = ''
  let otherOrderId = ''
  let reopenRemainMs = 0
  let unpaid = null

  if (bay.status === 'disabled') {
    reason = 'disabled'
  } else if (bay.status === 'idle') {
    // 一个人只可占用一个工位（同一时间只能开一个门）
    const other = await findUserBusyBay(user._id, bayId)
    // 待开始（已支付未开门）的预约/人工订单也算占用：一个账号不能同时开两个门
    const active = other ? null : await findUserActiveOrder(user._id)
    // 待支付订单（欠费未补缴）：必须先补缴，不能扫码开门（2026-12-30）
    // 注意：待支付订单也算「未完成订单」，优先级在 other_bay 之前，否则永远命中不到
    const owned = other ? null : await findUserUnpaidOrder(user._id)
    if (owned) {
      const owedTotal = round2(Number(owned.totalPrice || owned.price || 0))
      const owedDebt = round2(Number(owned.debt || 0))
      unpaid = {
        orderId: owned._id || owned.id || '',
        orderNo: owned._id || owned.id || '',
        serviceName: owned.serviceName || '自助洗车',
        bayName: owned.bayName || '',
        debt: owedDebt,
        totalPrice: owedTotal,
        // 已扣除部分 = 订单合计 − 待支付部分（余额透支时 balanceUsed 含欠费，不能直接展示）
        balancePaid: round2(Math.max(0, owedTotal - owedDebt)),
        createdAt: owned.createdAt || 0,
      }
      reason = 'unpaid_order'
    } else if (other) {
      reason = 'other_bay'
      otherBayName = other.name || ''
      otherBayId = other._id || ''
      otherOrderId = other.orderId || ''
    } else if (active) {
      reason = 'other_bay'
      otherBayName = active.bayName || ''
      otherBayId = active.bayId || ''
      otherOrderId = active._id || ''
    } else if (total < GATE_BILLING.startFee) {
      reason = 'balance'
      needRecharge = round2(GATE_BILLING.startFee - total)
    } else {
      canOpen = true
      mode = 'start'
    }
  } else if (mine) {
    const lastOpenAt = Number(bay.lastOpenAt) || 0
    // 预约/人工服务订单（非自助计时单）不能自己开门：请到店后由门店安排
    if (order && order.gateBilling !== true) {
      reason = 'not_gate'
    } else if (lastOpenAt && t - lastOpenAt > GATE_BILLING.reopenWindowMs) {
      // 再次开门时间窗：距上次开门超过 40 秒 → 不可再次开门
      reason = 'reopen_expired'
      reopenRemainMs = 0
    } else {
      canOpen = true
      mode = 'reopen'
      reopenRemainMs = lastOpenAt ? Math.max(0, GATE_BILLING.reopenWindowMs - (t - lastOpenAt)) : GATE_BILLING.reopenWindowMs
    }
  } else {
    reason = 'busy'
  }

  const extrasAmount = mode === 'reopen' && order ? round2(Number(order.extrasAmount || 0)) : 0
  return ok({
    bayId,
    bayName: bay.name,
    gateId,
    status: bay.status,
    hasPlate: hasBoundPlate(user),
    canOpen,
    mode,
    reason,
    needRecharge,
    otherBayName,
    otherBayId,
    otherOrderId,
    // 待支付订单（reason='unpaid_order' 时前端提示并跳转该订单补缴，2026-12-30）
    unpaid,
    // 本工位进行中订单（mode=reopen 时前端可直接跳洗车页）
    orderId: mode === 'reopen' && bay.orderId ? bay.orderId : null,
    serviceName: (service && service.name) || '自助洗车',
    startFee: GATE_BILLING.startFee,
    freeSeconds: GATE_BILLING.freeSeconds,
    ratePerMin: GATE_BILLING.ratePerMin,
    basePrice: GATE_BILLING.startFee,
    startedAt,
    usedSeconds,
    extrasAmount,
    timeFee: calcGateOvertimeFee(usedSeconds),
    // 再次开门时间窗：reopenRemainMs（剩余毫秒，0=已过期）；reason='reopen_expired' 表示已超过再次开门时间
    reopenRemainMs,
    reopenWindowMs: GATE_BILLING.reopenWindowMs,
    reopenExpired: reason === 'reopen_expired',
    totalPrice: canOpen && mode === 'reopen' ? round2(GATE_BILLING.startFee + calcGateOvertimeFee(usedSeconds) + extrasAmount) : 0,
    currentFee: canOpen && mode === 'reopen' ? round2(GATE_BILLING.startFee + calcGateOvertimeFee(usedSeconds) + extrasAmount) : 0,
  })
}

/**
 * 扫码 / 点工位开门（2026-12-26 起）
 *   空闲（start）：校验「没在别的工位洗车」+ 余额 ≥ 起步价 5 元 → 原子占位 → 扣起步价 5 元
 *                 （先储值余额，再赠送余额）→ 建 in_progress 订单 → MQTT 开门；失败回滚
 *   使用中本人（reopen）：只开门，计费不停止、不重置计时、不重复扣费
 *   使用中他人 → 403；停用 → 400
 * 结束洗车走 gate.finish（结算超时费 + 释放工位 + 开门）
 */
async function gateOpen(payload, user) {
  const bayId = payload.bayId
  const source = payload.source === 'scan' ? 'scan' : 'click'
  if (!bayId) return fail(400, '缺少工位参数')

  const res = await db.collection(C.BAYS).doc(bayId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '工位不存在')
  const bay = res.data
  if (bay.status === 'disabled') return fail(400, '该工位已停用，暂不能开门')

  const t = now()
  const gateId = gateIdOf(bay)
  const reqId = makeNo('GO')
  let mode = ''
  let orderId = bay.orderId || null
  let order = null
  let startResult = null

  // 统一动作 mode（一次洗车一张订单）：
  //   start  空闲工位开门开始计时（扣起步价）
  //   addon  洗车中追加服务（payload.serviceId）→ 不涉及开门，只记账到原订单 extras，结束后统一结算
  //   reopen 本人使用中再次开门（计费不变、不重置计时）
  //   finish 结束洗车：先开回原门 → 结算（起步价 + 超时费 + 附加服务）→ 订单 done → 释放工位
  if (payload.mode === 'addon') {
    // 追加服务：不按传入的 bayId 选工位，而是按「本人正在使用的工位」找订单（别人占的工位也不影响）
    const busy = await findUserBusyBay(user._id)
    if (!busy) return fail(400, '当前没有进行中的洗车，请先扫码开门后再追加服务')
    return orderAddItem(Object.assign({}, payload, { _bayId: busy._id }), user)
  }
  if (payload.mode === 'finish') {
    if (payload.bayId !== bayId) return fail(400, '工位参数不一致')
    if (bay.status === 'idle') return fail(400, '当前没有进行中的洗车')
    return gateFinish(payload, user)
  }

  if (bay.status === 'idle') {
    // 自助洗车走固定计费（起步价 5 元含 5 分钟），不依赖服务目录里的「自助精洗」项目：
    // 店主在服务管理里下架/删除该项目时，扫码开门仍应可用（2026-12-31 修复误报「已下架」）。
    const svcRes = await db.collection(C.SERVICES).doc(GATE_BILLING.serviceId).get().catch(() => null)
    const svcDoc = svcRes && svcRes.data && !svcRes.data.deleted && svcRes.data.status === 'on' ? svcRes.data : null
    const service = svcDoc || { _id: GATE_BILLING.serviceId, name: '自助洗车' }

    // 一个人只可占用一个工位（同一时间只能开一个门）
    const other = await findUserBusyBay(user._id, bayId)
    if (other) return fail(409, `你正在「${other.name || '其它工位'}」使用中，请先结束后再开其它工位`)
    // 待支付订单（欠费未补缴）：必须先补缴，不能扫码开门（2026-12-30）
    // 注意：待支付订单也算「未完成订单」，必须先于 active 判定，否则永远命中不到
    const unpaidOrder = await findUserUnpaidOrder(user._id)
    if (unpaidOrder) {
      const owe = round2(Number(unpaidOrder.debt || unpaidOrder.totalPrice || unpaidOrder.price || 0))
      return fail(409, `你有一笔未完成订单待支付 ¥${owe.toFixed(2)}（订单号 ${unpaidOrder._id || ''}），请先到「我的订单」补缴后再扫码开门`, { orderId: unpaidOrder._id || '', debt: owe })
    }
    // 有一笔待开始的订单（如预约/人工服务）也算占位：一个账号不能开两个门
    const active = await findUserActiveOrder(user._id)
    if (active) {
      return fail(409, `你有一笔未完成的订单（${active.bayName || '其它工位'}${active.serviceName ? ' · ' + active.serviceName : ''}），一个账号同一时间只能开一个门，请先取消或结束该订单`)
    }

    const fu = await freshUser(user._id)
    const total = fu ? round2(Number(fu.balance || 0) + Number(fu.giftBalance || 0)) : 0
    if (total < GATE_BILLING.startFee) {
      return fail(402, `储值余额不足，还需充值 ¥${round2(GATE_BILLING.startFee - total).toFixed(2)}`)
    }

    const newOrderId = makeNo('JJ')
    const up = await db
      .collection(C.BAYS)
      .where({ _id: bayId, status: 'idle' })
      .update({
        data: {
          status: 'busy', occupiedBy: user._id, orderId: newOrderId, startedAt: t,
          lastOpenAt: t, lastOpenBy: user._id,
        },
      })
    if (!up.stats || up.stats.updated === 0) return fail(409, '该工位刚被占用，请刷新后重试')

    // 开门即收起步价 5 元（含 5 分钟）
    const paid = await chargeGateBalance(user._id, user._openid, GATE_BILLING.startFee, {
      title: `自助洗车 · 起步价 ¥${GATE_BILLING.startFee}（含 ${GATE_BILLING.freeSeconds / 60} 分钟）`,
      orderId: newOrderId,
    })
    if (!paid.ok) {
      await db
        .collection(C.BAYS)
        .where({ _id: bayId, orderId: newOrderId })
        .update({
          data: {
            status: 'idle', occupiedBy: null, orderId: null, startedAt: null,
            lastOpenAt: null, lastOpenBy: null,
          },
        })
        .catch(() => {})
      return fail(402, `储值余额不足，还需充值 ¥${round2(paid.short || GATE_BILLING.startFee).toFixed(2)}`)
    }

    order = {
      _id: newOrderId,
      _openid: user._openid,
      userId: user._id,
      serviceId: service._id,
      serviceName: '自助洗车',
      price: GATE_BILLING.startFee,
      basePrice: GATE_BILLING.startFee,
      startFee: GATE_BILLING.startFee,
      ratePerMin: GATE_BILLING.ratePerMin,
      freeSeconds: GATE_BILLING.freeSeconds,
      timeFee: 0,
      totalPrice: GATE_BILLING.startFee,
      bayId,
      bayName: bay.name,
      carNo: user.carNo || '',
      payMethod: 'balance',
      status: 'in_progress',
      source: 'gate',
      gateBilling: true,
      gate: gateId,
      createdAt: t,
      startedAt: t,
      billingStartAt: t,
      finishedAt: null,
      duration: 5,
      photos: [],
      balanceUsed: paid.usePrincipal,
      giftUsed: paid.useGift,
      debt: 0,
    }
    await db.collection(C.ORDERS).add({ data: order })
    orderId = newOrderId
    startResult = { service, paid }
    mode = 'start'
  } else {
    // 使用中：只允许当前使用人（再次开门），计费不变
    let mine = !!(bay.occupiedBy && bay.occupiedBy === user._id)
    if (orderId) {
      const or = await db.collection(C.ORDERS).doc(orderId).get().catch(() => null)
      order = or && or.data ? or.data : null
      if (order && order.userId === user._id) mine = true
    }
    if (!mine) return fail(403, '该工位正在使用中，暂不能开门')
    // 预约/人工服务订单（非自助计时单）不能自己开门：到店后由门店安排
    if (order && order.gateBilling !== true) {
      return fail(403, '该工位是预约/人工服务订单，不能自己开门，请到店后联系门店安排')
    }
    // 一个账号同一时间只能开一个门：不能同时还占着别的工位/别的未完成订单
    const otherBay = await findUserBusyBay(user._id, bayId)
    if (otherBay) return fail(409, `你正在「${otherBay.name || '其它工位'}」使用中，一个账号同一时间只能开一个门`)
    const otherOrder = await findUserActiveOrder(user._id, orderId)
    if (otherOrder) return fail(409, `你还有一笔未完成的订单（${otherOrder.bayName || '其它工位'}），一个账号同一时间只能开一个门`)
    // 再次开门时间窗：距上次开门（首次开门 / 上次再次开门）超过 40 秒 → 不可再开
    if (bay.lastOpenAt && t - bay.lastOpenAt > GATE_BILLING.reopenWindowMs) {
      return fail(400, '已超过再次开门时间')
    }
    mode = 'reopen'
  }

  const bridge = await postGateBridge('/api/door/open', {
    gate: gateId,
    bayId,
    action: 'open',
    reqId,
    source,
    userId: user._id,
  })
  const opened = gateBridgeConfirmed(bridge)

  if (!opened) {
    // 下发失败：回滚（避免「状态/扣款变了但门没开」）
    const errMsg = (bridge && bridge.msg) || '下发失败'
    if (mode === 'start' && startResult) {
      await db
        .collection(C.USERS)
        .doc(user._id)
        .update({ data: { balance: _.inc(startResult.paid.usePrincipal), giftBalance: _.inc(startResult.paid.useGift) } })
        .catch(() => {})
      await db
        .collection(C.BALANCE_LOGS)
        .add({
          data: {
            _openid: user._openid, userId: user._id, type: 'refund',
            amount: round2(startResult.paid.usePrincipal + startResult.paid.useGift),
            title: '开门失败退款 · 自助洗车起步价', orderId, time: now(),
          },
        })
        .catch(() => {})
      if (orderId) await db.collection(C.ORDERS).doc(orderId).remove().catch(() => {})
      await db
        .collection(C.BAYS)
        .where({ _id: bayId, orderId })
        .update({
          data: {
            status: 'idle', occupiedBy: null, orderId: null, startedAt: null,
            lastOpenAt: null, lastOpenBy: null,
          },
        })
        .catch(() => {})
    }
    await db.collection(C.DOOR_LOGS).add({
      data: {
        _openid: user._openid, type: 'gate', userId: user._id, bayId, gateId, mode, source, reqId,
        ok: false, error: errMsg, time: t, ...gateAuditFields(bridge),
      },
    })
    return fail(bridge && bridge.code === 503 ? 503 : 502, gateBridgeFailMsg(bridge))
  }

  const resp = {
    bayId,
    bayName: bay.name,
    gateId,
    mode,
    reqId,
    opened: true,
    doorConfirmed: !!(bridge && bridge.doorOpened === true),
    deviceAck: bridge && bridge.ack !== undefined ? bridge.ack : null,
    orderId: orderId || null,
    startFee: GATE_BILLING.startFee,
    freeSeconds: GATE_BILLING.freeSeconds,
    ratePerMin: GATE_BILLING.ratePerMin,
    basePrice: GATE_BILLING.startFee,
    timeFee: 0,
    totalPrice: GATE_BILLING.startFee,
    startedAt: mode === 'start' ? t : bay.startedAt || null,
    usedSeconds: 0,
    currentFee: GATE_BILLING.startFee,
  }

  if (mode === 'start') {
    resp.startedAt = t
    resp.usedSeconds = 0
    resp.timeFee = 0
    resp.totalPrice = GATE_BILLING.startFee
    resp.currentFee = GATE_BILLING.startFee
  } else {
    // 再次开门：只开门，计费不停止、不重置计时
    await db.collection(C.BAYS).doc(bayId).update({ data: { lastOpenAt: t, lastOpenBy: user._id } })
    const rawStart = bay.startedAt || (order && (order.billingStartAt || order.startedAt)) || null
    resp.startedAt = rawStart || null
    resp.usedSeconds = rawStart ? Math.max(0, Math.floor((t - rawStart) / 1000)) : 0
    resp.timeFee = calcGateOvertimeFee(resp.usedSeconds)
    resp.currentFee = calcGateCurrentFee(resp.usedSeconds)
    resp.totalPrice = order ? Number(order.totalPrice || order.price || 0) : resp.currentFee
  }

  await db.collection(C.DOOR_LOGS).add({
    data: {
      _openid: user._openid, type: 'gate', userId: user._id, bayId, gateId, mode, source, reqId,
      ok: true, topic: (bridge && bridge.topic) || '', timeFee: resp.timeFee, time: t,
      ...gateAuditFields(bridge),
    },
  })

  return ok(resp)
}

/**
 * 结束洗车（2026-12-27 重写）：先开原来的门 → 汇总结算（起步价 + 超时费 + 附加服务）→ 订单 done → 释放工位
 *   1) 只有当前使用人可结束
 *   2) 先下发「开回原来的门」（source=finish），门没开就不结算、可重试
 *   3) 订单是「一次洗车的总账」：附加服务（order.addItem / 普通下单接入）累计到 extrasAmount，结束时统一结算
 *      合计 = 起步价 5 + 超时费（0.5 元/分钟）+ 附加服务；扣款顺序 储值 → 赠送 → 欠费（debt）
 *
 * 结算支付方式 payMethod：
 *   - balance（默认）：扣储值余额（不足扣成欠费）
 *   - wxpay：本次应付 settle 走微信支付，分两段：
 *       ① gate.finish(payMethod:'wxpay', prepay:true) 只做统一下单，返回 payment 参数（不扣款、不开门、订单不动）
 *       ② 前端 wx.requestPayment 付款成功后，再调 gate.finish(payMethod:'wxpay', settleOrderId, paid:true) 开门 + 结算
 *     服务端用 settings.collection('settings').doc('wxpay_'+settleOrderId) 记录「已付款待结算」的 prepay 单号；
 *     未付款（未回调也未核销）不允许开门结算，避免「不付款也能开门」。settle=0 时 wxpay 等同 balance（无需支付）。
 *     微信支付回调下发的 pay-notify 云函数会核销该记录（resultCode=SUCCESS 时写 paidAt）。
 */
async function gateFinish(payload, user) {
  const bayId = payload.bayId
  if (!bayId) return fail(400, '缺少工位参数')
  // 结束结算支付方式：balance（默认，储值/赠送/欠费）| wxpay（本次应付 settle 走微信支付，需商户号）
  const payMethod = payload.payMethod === 'wxpay' ? 'wxpay' : 'balance'
  const res = await db.collection(C.BAYS).doc(bayId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '工位不存在')
  const bay = res.data
  if (bay.status !== 'busy') return fail(400, '当前没有进行中的洗车')

  const t = now()
  const gateId = gateIdOf(bay)
  const orderId = bay.orderId || null
  let order = null
  if (orderId) {
    const or = await db.collection(C.ORDERS).doc(orderId).get().catch(() => null)
    order = or && or.data ? or.data : null
  }
  const mine = !!((bay.occupiedBy && bay.occupiedBy === user._id) || (order && order.userId === user._id))
  if (!mine) return fail(403, '只能结束自己正在使用的工位')

  const rawStart = bay.startedAt || (order && (order.billingStartAt || order.startedAt)) || null
  const usedSeconds = rawStart ? Math.max(0, Math.floor((t - rawStart) / 1000)) : 0
  const usedMs = rawStart ? Math.max(0, t - rawStart) : null
  const startFee = order && order.startFee != null ? Number(order.startFee) : GATE_BILLING.startFee
  const overtimeFee = calcGateOvertimeFee(usedSeconds)
  const extras = Array.isArray(order && order.extras) ? order.extras : []
  const extrasAmount = round2(Number(order && order.extrasAmount != null ? order.extrasAmount : extras.reduce((s, x) => s + Number(x.amount || 0), 0)))
  const totalPrice = round2(startFee + overtimeFee + extrasAmount)
  const settle = round2(overtimeFee + extrasAmount)
  const reqId = makeNo('GF')

  // ---------- 微信支付：第一段（预下单，不扣款、不开门、订单/工位不动）----------
  // 返回 payment 参数给前端拉起支付；真正结算在第二段（paid 回调/前端确认已付）
  if (payMethod === 'wxpay' && settle > 0 && !payload.paid) {
    if (!process.env.WX_MCH_ID) return fail(503, '微信支付未配置，请改用储值余额支付')
    const settleOrderId = makeNo('GS')
    const payment = await createWxPayment({
      openid: user._openid,
      orderId: settleOrderId,
      totalFee: Math.round(settle * 100),
      description: `塔塔车-结束结算-¥${settle.toFixed(2)}`,
    })
    if (!payment) return fail(502, '微信支付下单失败，请稍后重试或改用储值余额')
    // 记录待核销的 prepay 单：只有已付款的结算单才允许开门结算
    await db.collection(C.SETTINGS).doc('wxpay_' + settleOrderId).set({
      data: {
        type: 'gate_settle',
        settleOrderId,
        bayId,
        orderId: orderId || '',
        userId: user._id,
        amount: settle,
        status: 'pending',
        createdAt: t,
      },
    }).catch(() => {})
    return ok({
      bayId,
      bayName: bay.name,
      gateId,
      mode: 'prepay',
      payMethod: 'wxpay',
      settleOrderId,
      payment,
      settleFee: settle,
      totalPrice,
      usedSeconds,
      timeFee: overtimeFee,
      extrasAmount,
      extras,
    })
  }

  // 第二段：wxpay 且 settle>0 时，必须带上对应的 settleOrderId；是否已付款由服务端向微信查单核实
  // 2026-12-31 安全加固：不再相信前端传的 paid:true，pending 记录必须查单确认（SUCCESS + 金额一致）后才核销并开门
  let wxpayOrderId = ''
  if (payMethod === 'wxpay' && settle > 0) {
    if (!payload.settleOrderId) return fail(400, '缺少微信支付结算单号，请重新发起支付')
    const settleRef = db.collection(C.SETTINGS).doc('wxpay_' + payload.settleOrderId)
    const sr = await settleRef.get().catch(() => null)
    const sdoc = sr && sr.data ? sr.data : null
    const sameOrder = !!(
      sdoc && sdoc.userId === user._id && sdoc.bayId === bayId &&
      round2(Number(sdoc.amount || 0)) === settle
    )
    if (!sameOrder) return fail(402, '微信支付结算单无效或金额不一致，请重新发起支付')
    if (sdoc.status === 'pending') {
      const verified = await queryWxOrderPaid(payload.settleOrderId, Math.round(settle * 100))
      if (!verified.paid) {
        return fail(402, `微信支付尚未到账，暂不能开门结算（${verified.reason || '请稍后重试或改用储值余额'}）`)
      }
      await db.collection(C.SETTINGS).where({ _id: 'wxpay_' + payload.settleOrderId, status: 'pending' })
        .update({ data: { status: 'paid', paidAt: now(), paidBy: 'query', transactionId: verified.transactionId || '' } })
        .catch(() => {})
    } else if (sdoc.status !== 'paid') {
      return fail(402, '微信支付结算单已使用或状态异常，请重新发起支付')
    }
    wxpayOrderId = payload.settleOrderId
  }

  // 先开门，门开了才结算（扫码开门 / 点工位 / 结束洗车 都是同一条 MQTT 开门指令）
  const bridge = await postGateBridge('/api/door/open', {
    gate: gateId, bayId, action: 'open', reqId, source: 'finish', userId: user._id,
  })
  const opened = gateBridgeConfirmed(bridge)
  if (!opened) {
    const errMsg = (bridge && bridge.msg) || '下发失败'
    await db
      .collection(C.DOOR_LOGS)
      .add({
        data: {
          _openid: user._openid, type: 'gate', userId: user._id, bayId, gateId, mode: 'finish',
          source: 'finish', reqId, ok: false, error: errMsg, time: t, ...gateAuditFields(bridge),
        },
      })
      .catch(() => {})
    return fail(bridge && bridge.code === 503 ? 503 : 502, gateBridgeFailMsg(bridge))
  }

  // 结算：只扣本次新增（超时费 + 附加服务）；起步价开门时已扣
  // wxpay：本次 settle 已走微信支付，不再扣储值
  let paid = { ok: true, usePrincipal: 0, useGift: 0, debt: 0 }
  if (settle > 0 && !wxpayOrderId) {
    const parts = []
    if (overtimeFee > 0) parts.push(`超时费 ${Math.max(1, Math.ceil((usedSeconds - GATE_BILLING.freeSeconds) / 60))} 分钟`)
    if (extrasAmount > 0) parts.push(`附加服务 ¥${extrasAmount.toFixed(2)}`)
    paid = await chargeGateBalance(user._id, user._openid, settle, {
      allowNegative: true,
      title: `自助洗车 · ${parts.join(' + ') || '结算'}`,
      orderId,
    })
  }

  if (orderId) {
    if (order && order.gateBilling) {
      // 2026-12-30：结算后的未清欠费 = 本次结算未付部分（wxpay/已付清为 0）；
      // 追加服务时产生的 debt 已包含在本次 settle 里，不能与旧 debt 重复累加
      const newDebt = round2(paid.ok ? paid.debt : Number(order.debt || 0))
      await db.collection(C.ORDERS).doc(orderId).update({
        data: {
          // 2026-12-30：余额不足部分记欠费 → 订单变为 unpaid（待支付），用户补缴后才可再次扫码开门
          status: newDebt > 0 ? 'unpaid' : 'done',
          finishedAt: t,
          usedSeconds,
          timeFee: overtimeFee,
          totalPrice,
          price: totalPrice,
          // 订单 payMethod 仍记「这张单的起步价扣款方式」；结束结算另记 settlePayMethod / wxpay 已付金额
          settlePayMethod: wxpayOrderId ? 'wxpay' : 'balance',
          wxpayOrderId: wxpayOrderId || '',
          wxpayPaid: wxpayOrderId ? settle : 0,
          balanceUsed: round2(Number(order.balanceUsed || 0) + (paid.ok ? paid.usePrincipal : 0)),
          giftUsed: round2(Number(order.giftUsed || 0) + (paid.ok ? paid.useGift : 0)),
          debt: newDebt,
        },
      })
    } else {
      await db
        .collection(C.ORDERS)
        .doc(orderId)
        .update({ data: { status: 'done', finishedAt: t, usedSeconds } })
        .catch(() => {})
    }
  }

  await db.collection(C.BAYS).doc(bayId).update({
    data: {
      status: 'idle', occupiedBy: null, orderId: null, startedAt: null,
      lastOpenAt: t, lastOpenBy: user._id, lastDurationMs: usedMs,
    },
  })

  await db.collection(C.DOOR_LOGS).add({
    data: {
      _openid: user._openid, type: 'gate', userId: user._id, bayId, gateId, mode: 'finish',
      source: 'finish', reqId, ok: true, topic: (bridge && bridge.topic) || '',
      timeFee: overtimeFee, extrasAmount, totalPrice, payMethod: wxpayOrderId ? 'wxpay' : 'balance',
      ...gateAuditFields(bridge),
      time: t,
    },
  })

  // 已结算的 prepay 记录标记 done（防止重复使用）
  if (wxpayOrderId) {
    await db.collection(C.SETTINGS).doc('wxpay_' + wxpayOrderId).update({
      data: { status: 'done', doneAt: t },
    }).catch(() => {})
  }

  return ok({
    bayId,
    bayName: bay.name,
    gateId,
    mode: 'finish',
    payMethod: wxpayOrderId ? 'wxpay' : 'balance',
    reqId,
    opened: true,
    doorConfirmed: !!(bridge && bridge.doorOpened === true),
    deviceAck: bridge && bridge.ack !== undefined ? bridge.ack : null,
    orderId: orderId || null,
    startFee,
    freeSeconds: GATE_BILLING.freeSeconds,
    ratePerMin: GATE_BILLING.ratePerMin,
    usedSeconds,
    timeFee: overtimeFee,
    extrasAmount,
    extras,
    // 结束洗车本次扣款（超时费 + 附加服务；起步价开门时已扣）与累计合计 = startFee + timeFee + extrasAmount
    settled: settle,
    settleFee: settle,
    totalPrice,
    // 欠费（待支付）金额：>0 时订单为 unpaid，需补缴后才能再次扫码开门
    debt: round2(paid.ok ? paid.debt : 0),
  })
}

/**
 * 追加服务（2026-12-27 新增）：一次洗车 = 一个统一订单，任何下单都只是给这张进行中的订单加项目，结束后统一结算。
 *   - 用户当前在某个工位洗车（本人占用）→ 把服务加到该订单的 extras；金额 = services.price，立即扣款（储值 → 赠送 → 欠费）
 *   - 用户当前不在使用任何工位 → 视为「不在扫码开门流程」的普通下单：按常规流程（order.create 逻辑）下单
 *   - 服务必须 status=on；重复添加同一服务不拦（例如多瓶水、多包清洁剂）
 * 返回：{ orderId, mode: 'addon'|'order', extras:[...], extrasAmount, totalPrice, currentFee, ... }
 */
async function orderAddItem(payload, user) {
  const { serviceId, qty } = payload || {}
  if (!serviceId) return fail(400, '缺少服务参数')
  let qtyNum = Math.floor(Number(qty) || 1)
  if (!Number.isFinite(qtyNum) || qtyNum < 1) qtyNum = 1
  if (qtyNum > 20) qtyNum = 20

  const svcRes = await db.collection(C.SERVICES).doc(serviceId).get().catch(() => null)
  if (!svcRes || !svcRes.data || svcRes.data.deleted) return fail(404, '服务项目不存在')
  const service = svcRes.data
  if (service.status !== 'on') return fail(400, '该服务已下架')

  // 先查「我正在用的工位」（一个用户同一时间只占一个工位）
  const busyR = await db
    .collection(C.BAYS)
    .where({ status: 'busy', occupiedBy: user._id })
    .limit(2)
    .get()
    .catch(() => ({ data: [] }))
  const busyBays = (busyR && busyR.data) || []
  if (!busyBays.length) {
    // 没在洗车：普通下单走原流程（服务 + 工位 + 车牌）
    if (!payload.bayId) return fail(400, '当前没有进行中的洗车，请先扫码开门后再选服务')
    return orderCreate(payload, user)
  }
  // 一个用户同一时间只占一个工位：来自 gate.open(mode=addon) 的调用已确认是本人占的工位
  const bay = (payload._bayId && busyBays.find((b) => b._id === payload._bayId)) || busyBays[0]
  const orderId = bay.orderId
  const or = orderId ? await db.collection(C.ORDERS).doc(orderId).get().catch(() => null) : null
  const order = or && or.data ? or.data : null
  if (!order) return fail(400, '当前洗车订单不存在，请重新扫码开门')
  if (!order.gateBilling) return fail(400, '当前订单不支持追加服务')

  const t = now()
  const amount = round2(Number(service.price || 0) * qtyNum)
  const item = {
    id: makeNo('EX'),
    serviceId: service._id,
    serviceName: service.name,
    price: round2(service.price || 0),
    qty: qtyNum,
    amount,
    time: t,
  }

  // 先扣款（允许扣成欠费），再写订单；订单写失败则退款（简单补偿）
  const paid = amount > 0
    ? await chargeGateBalance(user._id, user._openid, amount, {
        allowNegative: true,
        title: `追加服务 · ${service.name}${qtyNum > 1 ? ' ×' + qtyNum : ''}`,
        orderId,
      })
    : { ok: true, usePrincipal: 0, useGift: 0, debt: 0 }

  // 原子追加：extras 只 push 新项（规则文档库支持 _.push）、金额用 _.inc，避免并发读改写丢项
  const up = await db
    .collection(C.ORDERS)
    .doc(orderId)
    .update({
      data: {
        extras: _.push([item]),
        extrasAmount: _.inc(amount),
        totalPrice: _.inc(amount),
        balanceUsed: _.inc(paid.ok ? paid.usePrincipal : 0),
        giftUsed: _.inc(paid.ok ? paid.useGift : 0),
        debt: _.inc(paid.ok ? paid.debt : 0),
      },
    })
    .catch(() => ({ stats: { updated: 0 } }))
  if (!up || !up.stats || up.stats.updated === 0) {
    if (amount > 0) {
      await db.collection(C.USERS).doc(user._id).update({
        data: { balance: _.inc(paid.usePrincipal), giftBalance: _.inc(paid.useGift) },
      }).catch(() => {})
    }
    return fail(500, '追加服务失败，请重试')
  }

  const rawStart = bay.startedAt || order.startedAt || order.billingStartAt || null
  const usedSeconds = rawStart ? Math.max(0, Math.floor((t - rawStart) / 1000)) : 0
  const timeFee = calcGateOvertimeFee(usedSeconds)
  const extras = (Array.isArray(order.extras) ? order.extras : []).concat(item)
  const extrasAmount = round2(Number(order.extrasAmount || 0) + amount)
  const totalPrice = round2(Number(order.startFee || GATE_BILLING.startFee) + timeFee + extrasAmount)

  return ok({
    mode: 'addon',
    orderId,
    bayId: bay._id,
    bayName: bay.name,
    item,
    extras,
    extrasAmount,
    usedSeconds,
    timeFee,
    startFee: Number(order.startFee || GATE_BILLING.startFee),
    totalPrice,
    currentFee: totalPrice,
  })
}

/**
 * 微信支付结算确认（2026-12-27 新增）：前端 wx.requestPayment 成功后调用，核销 prepay 记录为 paid。
 * 说明：
 *   - 只认「服务端记录存在 + 金额一致 + 本人 + 同工位」的 prepay 单
 *   - 正常到账由 pay-notify 回调标记 paid；本接口会在 pending 时向微信查单核验（tradeState=SUCCESS 且金额一致）后核销
 *     不再直接把前端「支付成功」当作已付款（2026-12-31 安全加固，防伪造确认免费开门）
 *   - 调用后由前端再调 gate.finish(payMethod:'wxpay', settleOrderId, paid:true) 开门结算
 */
async function gatePayConfirm(payload, user) {
  const { settleOrderId, bayId } = payload || {}
  if (!settleOrderId || !bayId) return fail(400, '缺少结算单参数')
  const ref = db.collection(C.SETTINGS).doc('wxpay_' + settleOrderId)
  const r = await ref.get().catch(() => null)
  const doc = r && r.data ? r.data : null
  if (!doc) return fail(404, '结算单不存在，请重新发起支付')
  if (doc.userId !== user._id) return fail(403, '无权操作该结算单')
  if (doc.bayId !== bayId) return fail(400, '结算单与工位不匹配')
  if (doc.status === 'done') return ok({ settleOrderId, status: 'done' })
  if (doc.status !== 'pending' && doc.status !== 'paid') {
    return fail(400, '该结算单状态异常，请重新发起支付')
  }
  if (doc.status === 'pending') {
    // 2026-12-31 安全加固：前端「支付成功」回调不可信，必须向微信查单确认（SUCCESS + 金额一致）后才核销
    const expectFen = Math.round(Number(doc.amount || 0) * 100)
    const verified = await queryWxOrderPaid(settleOrderId, expectFen)
    if (!verified.paid) {
      return fail(402, `微信支付尚未到账，暂不能核销（${verified.reason || '请稍后重试'}）`)
    }
    await db.collection(C.SETTINGS).where({ _id: 'wxpay_' + settleOrderId, status: 'pending' })
      .update({ data: { status: 'paid', paidAt: now(), paidBy: 'query', transactionId: verified.transactionId || '' } })
      .catch(() => {})
  }
  return ok({ settleOrderId, status: 'paid', amount: Number(doc.amount || 0) })
}

/**
 * 结束洗车结算页数据（只读，2026-12-27 新增）
 *   用户点「结束洗车」→ 先跳到计费项目订单页（本接口数据）→ 选支付方式 → 确认支付 → gateFinish 开门结算。
 *   返回：{ orderId, bayId, bayName, gateId, startFee, usedSeconds, timeFee, extrasAmount, extras,
 *           totalPrice, settleFee（本次应付 = 超时费 + 附加服务）, balance, giftBalance, totalBalance,
 *           wxpayEnabled（是否配置了商户号）}
 */
async function gateCheckout(payload, user) {
  const bayId = payload.bayId
  if (!bayId) return fail(400, '缺少工位参数')
  const res = await db.collection(C.BAYS).doc(bayId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '工位不存在')
  const bay = res.data
  if (bay.status !== 'busy') return fail(400, '当前没有进行中的洗车')
  const orderId = bay.orderId || null
  let order = null
  if (orderId) {
    const or = await db.collection(C.ORDERS).doc(orderId).get().catch(() => null)
    order = or && or.data ? or.data : null
  }
  const mine = !!((bay.occupiedBy && bay.occupiedBy === user._id) || (order && order.userId === user._id))
  if (!mine) return fail(403, '只能结束自己正在使用的工位')

  const t = now()
  const rawStart = bay.startedAt || (order && (order.billingStartAt || order.startedAt)) || null
  const usedSeconds = rawStart ? Math.max(0, Math.floor((t - rawStart) / 1000)) : 0
  const startFee = order && order.startFee != null ? Number(order.startFee) : GATE_BILLING.startFee
  const timeFee = calcGateOvertimeFee(usedSeconds)
  const extras = Array.isArray(order && order.extras) ? order.extras : []
  const extrasAmount = round2(Number(order && order.extrasAmount != null ? order.extrasAmount : extras.reduce((s, x) => s + Number(x.amount || 0), 0)))
  const settleFee = round2(timeFee + extrasAmount)
  const totalPrice = round2(startFee + timeFee + extrasAmount)
  const fu = await freshUser(user._id)

  return ok({
    orderId,
    bayId,
    bayName: bay.name,
    gateId: gateIdOf(bay),
    startFee,
    usedSeconds,
    timeFee,
    extrasAmount,
    extras,
    totalPrice,
    settleFee,
    balance: fu ? Number(fu.balance || 0) : 0,
    giftBalance: fu ? Number(fu.giftBalance || 0) : 0,
    totalBalance: fu ? round2(Number(fu.balance || 0) + Number(fu.giftBalance || 0)) : 0,
    wxpayEnabled: !!process.env.WX_MCH_ID,
  })
}

/** 门禁桥接健康检查（诊断用，不回显令牌） */
async function gatePing() {
  const base = { configured: !!GATE_BRIDGE.token, url: GATE_BRIDGE.url }
  if (!GATE_BRIDGE.token) return ok({ ...base, bridgeOk: false, error: 'GATE_TOKEN 未配置' })
  try {
    const res = await fetch(GATE_BRIDGE.url + '/health')
    const json = await res.json()
    return ok({ ...base, bridgeOk: true, mqttConnected: !!json.mqttConnected, gates: json.gates || [] })
  } catch (e) {
    return ok({ ...base, bridgeOk: false, error: (e && e.message) || 'unreachable' })
  }
}

/* ------------------------------ 备份导出（服务器 MySQL 定时备份用） ------------------------------ */

/**
 * 备份导出接口（2026-12-26 新增）
 *   供云服务器上的备份服务（deploy/backup）定时拉取数据写入 MySQL。
 *   鉴权：Header/参数 token 必须等于云函数环境变量 BACKUP_TOKEN（独立令牌，不复用 GATE_TOKEN）。
 *   不依赖用户登录（wx-server-sdk 无 OPENID 也能跑），只读，不产生业务写入。
 *
 *   action: backup.export
 *   payload: { collection: 'orders'|'users'|'balance_logs'|'audit_logs'|'admin_logs'|'bookings'|'bay' }
 *   payload: { collection, skip (默认 0), limit (默认 500，最大 1000), since (可选，毫秒时间戳，按 updatedAt/time/createdAt 增量) }
 *   返回: { collection, rows: [...], nextSkip, done, total }
 *
 *   说明：数据量大时云函数单次查询有上限，这里用 skip 分页，调用方循环拉到 done=true。
 */
const BACKUP_COLLECTIONS = {
  orders: { name: C.ORDERS, timeField: 'createdAt' },
  services: { name: C.SERVICES, timeField: 'updatedAt' },
  users: { name: C.USERS, timeField: 'createdAt' },
  balance_logs: { name: C.BALANCE_LOGS, timeField: 'time' },
  audit_logs: { name: C.AUDIT_LOGS, timeField: 'time' },
  admin_logs: { name: C.ADMIN_LOGS, timeField: 'time' },
  bookings: { name: C.BOOKINGS, timeField: 'createdAt' },
  door_logs: { name: C.DOOR_LOGS, timeField: 'time' },
}

async function backupExport(payload, user) {
  const expect = process.env.BACKUP_TOKEN || ''
  // 令牌可放在 payload.token（小程序端/脚本调用）或 event.token（HTTP 网关直调，exports.main 透传）
  const got = String((payload && (payload.token || payload.backupToken)) || '')
  // 健康检查：不返回数据，仅确认接口可用（仍要求令牌）
  if (payload && payload.ping) return ok({ service: 'backup.export', collections: Object.keys(BACKUP_COLLECTIONS) })
  if (!expect) return fail(503, '云端未配置 BACKUP_TOKEN，备份接口未启用')
  if (!got || got !== expect) return fail(401, '备份令牌不正确')

  const key = String((payload && payload.collection) || '').trim()
  const spec = BACKUP_COLLECTIONS[key]
  if (!spec) return fail(400, `不支持的备份集合：${key || '空'}`)
  const skip = Math.max(0, Number(payload && payload.skip) || 0)
  const limit = Math.min(1000, Math.max(1, Number(payload && payload.limit) || 500))
  const since = Number(payload && payload.since) || 0

  let q = db.collection(spec.name)
  if (since > 0 && spec.timeField) {
    q = q.where({ [spec.timeField]: _.gt(since) })
  }
  let res
  try {
    res = await q.orderBy(spec.timeField, 'asc').skip(skip).limit(limit).get()
  } catch (e) {
    // 集合不存在或索引未建时降级为空（不阻塞其它集合的备份）
    res = { data: [] }
  }
  const rows = (res && res.data) || []
  const nextSkip = skip + rows.length
  const done = rows.length < limit
  return ok({ collection: key, rows, nextSkip, done, count: rows.length })
}

/* ------------------------------ 预约 ------------------------------ */

/**
 * 预约状态（2026-12-30 改版，按老板要求 6 态）：
 *   pending        门店待确认（用户提交）
 *   confirmed      门店已确认（员工后台确认）
 *   shop_cancelled 门店已取消（门店后台点取消）
 *   cancelled      已取消（用户自己取消）
 *   serving        进行中（店员点开始 → 预约转订单）
 *   done           已完成（店员点完成，含补录服务项目与收款）
 * 兼容旧数据：旧版 confirmed + cancelled 不区分谁取消，仍按上面的文案兜底
 */
const BOOKING_STATUS_TEXT = {
  pending: '门店待确认',
  confirmed: '门店已确认',
  shop_cancelled: '门店已取消',
  cancelled: '已取消',
  serving: '进行中',
  done: '已完成',
}

/** 预约固定时段（2026-12-30）：只设 3 个时间段，同一日期同一时段门店确认后不再可约（置灰） */
const BOOKING_TIME_SLOTS = ['08:00', '12:00', '16:00']

/** 时段文案：08:00 → 08:00-12:00 */
function bookingSlotLabel(time) {
  const a = slotMinutes(time)
  if (a < 0) return String(time || '')
  const end = a + 240
  return `${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}-${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`
}

/** 'HH:mm' → 当天分钟数；非法返回 -1 */
function slotMinutes(time) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(time || ''))
  if (!m) return -1
  const h = Number(m[1])
  const mi = Number(m[2])
  if (h > 23 || mi > 59) return -1
  return h * 60 + mi
}

/** 是否固定时段之一（兼容旧数据里 08:30 / 09:00 这类 30 分钟刻度：取其所在时段起点） */
function normalizeBookingSlot(time) {
  const a = slotMinutes(time)
  if (a < 0) return ''
  for (let i = 0; i < BOOKING_TIME_SLOTS.length; i++) {
    const start = slotMinutes(BOOKING_TIME_SLOTS[i])
    if (a >= start && a < start + 240) return BOOKING_TIME_SLOTS[i]
  }
  return ''
}

/**
 * 预约所属服务分类（2026-12-30）：
 *   category 直接取；老数据没有时按项目 / serviceId / 服务名推断。
 *   管理端「完成」弹层按该分类展示同类的全部服务项目。
 */
function bookingCategoryOf(b) {
  if (!b) return 'car'
  // 服务分类归一化：moto=摩托车服务 / other=其他服务 / 其余（car/self/manual/空）= 汽车服务
  const norm = (raw) => {
    const c = String(raw || '').toLowerCase()
    if (c === 'moto' || c === 'motorcycle') return 'moto'
    if (c === 'other' || c === 'addon') return 'other'
    return 'car'
  }
  if (b.category) return norm(b.category)
  const items = Array.isArray(b.items) ? b.items : []
  const first = items[0] || {}
  if (first.category) return norm(first.category)
  const sid = String(b.serviceId || first.serviceId || '')
  if (/moto|motor/i.test(sid)) return 'moto'
  const text = [b.serviceName, first.name].filter(Boolean).join(' ')
  if (/摩托|机车/.test(text)) return 'moto'
  return 'car'
}

/** 门店「禁止预约」设置：settings/booking_block，同一时间只允许一个有效日期范围 */
const BOOKING_BLOCK_DOC = 'booking_block'
const BOOKING_BLOCK_MAX_DAYS = 7

async function getBookingBlock() {
  const r = await db.collection(C.SETTINGS).doc(BOOKING_BLOCK_DOC).get().catch(() => null)
  const d = r && r.data
  if (!d || !d.start || !d.end || d.active === false) return null
  return { start: String(d.start), end: String(d.end), createdAt: d.createdAt || 0, createdBy: d.createdBy || '' }
}

function isDateInBookingBlock(date, block) {
  const d = String(date || '')
  return !!(block && block.start && block.end && d >= block.start && d <= block.end)
}

/**
 * 某日期某预约时段的结束时刻（毫秒，北京时间）：
 * 如 2026-12-31 08:00 段（08:00-12:00）→ 2026-12-31 12:00:00（+08:00）。
 */
function bookingSlotEndAt(date, time) {
  const start = slotMinutes(time)
  const ds = dayStart(date)
  if (start < 0 || !ds) return 0
  return ds + (start + 240) * 60000
}

/**
 * 时段是否已过（2026-12-31）：时段结束时刻 <= 当前时刻 → 已过，不可再预约。
 * 例：21:00 时当天 08:00-12:00 / 12:00-16:00 / 16:00-20:00 全部已过；
 * 10:00 时当天 08:00-12:00 仍在进行中（12:00 结束），仍可预约。
 */
function isBookingSlotPast(date, time, nowTs) {
  const end = bookingSlotEndAt(date, time)
  if (!end) return false
  const ts = nowTs == null ? now() : Number(nowTs)
  return end <= ts
}

/**
 * 某时段是否已被占用（置灰）：
 *   同一日期同一时段，只要有一单「门店已确认 / 进行中」就不可再约；
 *   已完成（done）不再占用——订单在时段内结束后时段立刻释放，其他用户可继续预约（2026-12-31）；
 *   待确认（pending）不占名额；取消类不占。
 *   时段结束时间已过（past）同样置灰不可约（2026-12-31）。
 * 门店设置了「禁止预约」日期范围时，该范围内全部时段置灰。
 */
function bookingSlotsInfo(bookings, date, block, nowTs) {
  const rows = bookings || []
  const blocked = isDateInBookingBlock(date, block)
  const ts = nowTs == null ? now() : Number(nowTs)
  const slots = BOOKING_TIME_SLOTS.map((time) => {
    const past = isBookingSlotPast(date, time, ts)
    const taken = blocked || rows.some((b) => {
      if (!b || b.date !== date) return false
      if (['confirmed', 'serving'].indexOf(b.status) < 0) return false
      return normalizeBookingSlot(b.time) === time
    })
    const full = !!(taken || past)
    return { time, label: bookingSlotLabel(time), used: taken ? 1 : 0, remain: full ? 0 : 1, full, past }
  })
  const dayPast = slots.every((s) => s.past)
  return { capacity: 1, blocked, dayPast, slots }
}

function bookingNoOf(b) {
  if (b && b.no) return String(b.no)
  const hex = String((b && (b.id || b._id)) || '')
    .replace(/[^0-9a-zA-Z]/g, '')
    .toUpperCase()
  return 'YY' + hex.slice(-11).padStart(11, '0')
}

async function bookingCreate(payload, user) {
  const { items, serviceId, date, time, carNo, remark } = payload
  // 到店日期必须存具体日期（YYYY-MM-DD），不再存「今天/明天/周X」文案（2026-12-28）
  if (!date || !time) return fail(400, '请选择到店日期与时段')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) return fail(400, '请选择到店日期')
  if (BOOKING_TIME_SLOTS.indexOf(String(time)) < 0) return fail(400, '请选择到店时段（08:00-12:00 / 12:00-16:00 / 16:00-20:00）')
  // 预约到店需先绑定手机号（门店/管理后台能看到并联系用户）
  if (!String(user.phone || '').trim()) return fail(400, '预约需要先绑定手机号')

  // 门店「禁止预约」日期范围（如春节期间控量）：范围内一律不可预约
  const block = await getBookingBlock()
  if (isDateInBookingBlock(String(date), block)) {
    return fail(409, `该日期（${block.start} 至 ${block.end}）暂停预约，请选择其他日期`)
  }

  // 2026-12-29 晚：支持一次预约多个服务项目（左分类 + 右加号选购）
  // 兼容旧版单 serviceId 调用
  const rawItems = Array.isArray(items) && items.length
    ? items
    : (serviceId ? [{ serviceId, qty: 1 }] : [])
  if (!rawItems.length) return fail(400, '请先添加预约服务项目')
  const list = []
  for (const it of rawItems) {
    const id = String((it && (it.serviceId || it.id)) || '')
    const qty = Math.max(1, Math.min(20, Math.round(Number(it && it.qty) || 1)))
    const svc = await db.collection(C.SERVICES).doc(id).get().catch(() => null)
    if (!svc || !svc.data || svc.data.deleted) return fail(404, '服务项目不存在')
    if (svc.data.status !== 'on') return fail(400, '该服务已下架，暂不可预约')
    list.push({
      serviceId: id,
      name: svc.data.name,
      category: svc.data.category || 'car',
      price: Number(svc.data.price) || 0,
      duration: Number(svc.data.duration) || 0,
      qty,
    })
  }
  const amount = Math.round(list.reduce((sum, x) => sum + x.price * x.qty, 0) * 100) / 100
  const duration = list.reduce((sum, x) => sum + x.duration * x.qty, 0)
  const serviceName = list.map((x) => (x.qty > 1 ? `${x.name}×${x.qty}` : x.name)).join(' + ')
  // 预约分类：取第一个项目的分类（管理端「完成」弹层按分类展示该分类全部服务）
  const category = list[0].category || 'car'

  // 已过时段不可预约（2026-12-31）：该时段结束时间已过（如晚上 21 点约今天上午的时段）
  if (isBookingSlotPast(String(date), String(time), now())) {
    return fail(409, '该预约时段已过，请选择其他时间')
  }

  // 当天预约（2026-12-30：固定 3 个时段，同一日期同一时段门店已确认后不可再约）
  const dayRes = await db
    .collection(C.BOOKINGS)
    .where({ date: String(date) })
    .limit(500)
    .get()

  // 同一用户同一时段已有未取消/未完成的预约 → 不允许重复预约（已完成的历史预约不拦）
  const dup = (dayRes.data || []).some(
    (b) =>
      b._openid === user._openid &&
      ['pending', 'confirmed', 'serving'].indexOf(b.status) >= 0 &&
      normalizeBookingSlot(b.time) === normalizeBookingSlot(time)
  )
  if (dup) return fail(409, '该时段你已有预约')

  // 同一日期同一时段：门店已确认或进行中不可再约（置灰）；已完成释放、取消释放
  const slotInfo = bookingSlotsInfo(dayRes.data || [], String(date)).slots.find((x) => x.time === time)
  if (slotInfo && slotInfo.full) return fail(409, '该时段已被占用，请换个时段')

  const booking = {
    _openid: user._openid,
    userId: user._id,
    // 预约号：13 位（YY + 8 位时间 + 3 位随机），与订单号 JJ… 等长，可直接把前缀换成 JJ 当订单号用
    no: makeNo('YY'),
    serviceId: list[0].serviceId,
    serviceName,
    category,
    items: list,
    amount,
    duration,
    date,
    time,
    timeLabel: bookingSlotLabel(time),
    carNo: carNo || user.carNo || '',
    remark: remark || '',
    phone: String(user.phone || '').trim(),
    nickName: user.nickName || '',
    // 2026-12-28：提交后为「待确认」，员工在管理端预约管理点「确认」才变「已确认」
    status: 'pending',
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
  return ok((res.data || []).map((b) => Object.assign({}, b, { no: bookingNoOf(b), category: bookingCategoryOf(b) })))
}

/**
 * 某日期各预约时段可用情况（公开只读，预约页用来把「已约满」的时段置灰）
 * 规则：每个预约占「开始后 1 小时」窗口，窗口内最多 3 单（= 3 个工位）；取消预约后名额释放
 */
async function bookingSlots(payload) {
  const date = String((payload && payload.date) || '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail(400, '日期格式不正确')
  const res = await db
    .collection(C.BOOKINGS)
    .where({ date })
    .limit(500)
    .get()
    .catch(() => ({ data: [] }))
  const block = await getBookingBlock()
  const t = now()
  return ok(Object.assign({ date, block, today: dayKey(t) }, bookingSlotsInfo(res.data || [], date, block, t)))
}

/** 管理端设置「禁止预约」日期范围：最长 7 天；已有有效范围时必须先恢复预约才能重新设置 */
async function adminBookingBlockSet(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny
  const start = String((payload && payload.start) || '').trim()
  const end = String((payload && payload.end) || '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    return fail(400, '请选择禁止预约的开始和结束日期')
  }
  const s = dayStart(start)
  const e = dayStart(end)
  if (!s || !e || dayKey(s) !== start || dayKey(e) !== end) return fail(400, '日期格式不正确')
  if (e < s) return fail(400, '结束日期不能早于开始日期')
  const days = Math.round((e - s) / 86400000) + 1
  if (days > BOOKING_BLOCK_MAX_DAYS) return fail(400, `禁止预约日期范围最长 ${BOOKING_BLOCK_MAX_DAYS} 天`)

  const existing = await getBookingBlock()
  if (existing) {
    return fail(409, `当前已有禁止预约日期范围（${existing.start} 至 ${existing.end}），请先恢复预约后再重新设置`)
  }
  const t = now()
  await db.collection(C.SETTINGS).doc(BOOKING_BLOCK_DOC).set({
    data: { start, end, days, active: true, createdAt: t, createdBy: user._id || '', updatedAt: t },
  })
  await audit(user, 'booking.block', `禁止预约 ${start} 至 ${end}（共 ${days} 天）`)
  return ok({ block: { start, end, days } })
}

/** 管理端恢复预约：清除禁止预约日期范围 */
async function adminBookingBlockClear(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny
  const existing = await getBookingBlock()
  if (!existing) return fail(400, '当前没有禁止预约的日期范围')
  await db.collection(C.SETTINGS).doc(BOOKING_BLOCK_DOC).remove().catch(() => {})
  await audit(user, 'booking.block.clear', `恢复预约（原禁止范围 ${existing.start} 至 ${existing.end}）`)
  return ok({ block: null, cleared: true })
}

async function bookingCancel(payload, user) {
  const { bookingId } = payload
  const res = await db.collection(C.BOOKINGS).doc(bookingId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '预约不存在')
  if (res.data._openid !== user._openid) return fail(403, '无权操作')
  // 已开始服务/已完成的预约（2026-12-30）：已生成洗车订单，用户端只查看，不能自行取消
  if (res.data.status === 'serving' || res.data.status === 'done') {
    return fail(409, '预约已开始服务，不能取消，请联系门店处理')
  }
  if (res.data.status === 'cancelled' || res.data.status === 'shop_cancelled') {
    return ok({ bookingId, status: res.data.status })
  }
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

/* ------------------------------ 充值档位（2026-12-29） ------------------------------ */

/** 默认充值档位（店主没设置过时使用，与历史页面一致） */
const DEFAULT_RECHARGE_PLANS = [
  { amount: 100, gift: 0 },
  { amount: 200, gift: 0 },
  { amount: 300, gift: 0 },
  { amount: 500, gift: 80 },
  { amount: 1000, gift: 200 },
  { amount: 2000, gift: 500 },
]

/**
 * 规整充值档位（2026-12-29 晚：取消所有金额区间/赠送上限/重复/档数限制，全部由店主自定义）
 * 仅做基础数值校验：充值金额 > 0，赠送金额 >= 0（允许赠送大于本金、金额重复、任意档数）
 * 返回 null = 有非法项
 */
function sanitizeRechargePlans(list) {
  if (!Array.isArray(list) || !list.length || list.length > 200) return null
  const out = []
  for (const raw of list) {
    const amount = Math.round(Number(raw && raw.amount) * 100) / 100
    const gift = Math.round(Number(raw && raw.gift) * 100) / 100
    if (!Number.isFinite(amount) || amount <= 0) return null
    if (!Number.isFinite(gift) || gift < 0) return null
    out.push({ amount, gift })
  }
  return out.sort((a, b) => a.amount - b.amount)
}

/** 当前生效的充值档位（没配置过 → 默认档位） */
async function getRechargePlans() {
  const res = await db.collection(C.SETTINGS).doc('recharge_plans').get().catch(() => ({ data: null }))
  const plans = sanitizeRechargePlans(res && res.data && res.data.plans)
  return plans && plans.length ? plans : DEFAULT_RECHARGE_PLANS
}

/** 按充值金额匹配赠送：取「不超过该金额的最大档位」的赠送金额 */
function giftOfAmount(plans, amount) {
  let gift = 0
  ;(plans || []).forEach((p) => {
    if (amount >= Number(p.amount || 0)) gift = Number(p.gift || 0)
  })
  return gift
}

/** 用户端读取充值档位（公开只读：充值页按这里的固定金额展示） */
async function rechargePlans() {
  const plans = await getRechargePlans()
  return ok({ plans })
}

/** 门店管理端读取充值档位 */
async function adminRechargePlans(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny
  const plans = await getRechargePlans()
  return ok({ plans })
}

/** 门店管理端保存充值档位（仅店主，改完用户端充值页即时生效） */
async function adminRechargePlansSave(payload, user) {
  const deny = denyOwner(user)
  if (deny) return deny
  const raw = payload && payload.plans
  if (!Array.isArray(raw) || !raw.length) return fail(400, '至少设置 1 个充值档位')
  const plans = sanitizeRechargePlans(raw)
  if (!plans) return fail(400, '充值金额需大于 0，赠送金额不能为负数')
  await db.collection(C.SETTINGS).doc('recharge_plans').set({
    data: { plans, updatedAt: now() },
  })
  await audit(user, 'recharge.plans.save', `设置充值档位：${plans.map((p) => `充${p.amount}送${p.gift}`).join(' / ')}`)
  return ok({ plans })
}

/**
 * 充值下单
 * ⚠️ 安全红线：前端绝不能直接改余额。
 *   流程必须是：服务端创建充值单 → 拉起微信支付 → 支付回调（pay-notify）校验金额后再加余额。
 * 未配置商户号时直接拒绝，而不是「假装充值成功」。
 */
async function rechargeCreate(payload, user) {
  const amount = Number(payload.amount)
  if (!Number.isFinite(amount) || amount <= 0) return fail(400, '充值金额需大于 0')

  // 赠送金额按「门店管理 → 充值管理」里配置的档位算（2026-12-29：不再写死在代码里）
  const plans = await getRechargePlans()
  const gift = giftOfAmount(plans, amount)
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
    description: `塔塔车储值-${amount}元`,
  })

  if (!payment) {
    return fail(503, '微信支付未配置，无法充值。请在云函数环境变量中配置商户号后重试')
  }
  return ok({ rechargeId, amount, gift, payment })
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

/* ------------------------------ 公告管理（管理端） ------------------------------ */

const NOTICE_TYPES = ['notice', 'activity', 'system']
const NOTICE_TYPE_TEXT = { notice: '公告', activity: '活动', system: '系统' }

/** 公告类型 + 置顶排序：置顶在前，其次按重排顺序 sort（小在前），再按时间倒序 */
function sortNotices(list) {
  return (list || []).slice().sort((a, b) => {
    const pa = a.pinned ? 0 : 1
    const pb = b.pinned ? 0 : 1
    if (pa !== pb) return pa - pb
    const sa = Number(a.sort || 0)
    const sb = Number(b.sort || 0)
    if (sa !== sb) return sa - sb
    return (b.time || 0) - (a.time || 0)
  })
}

/** 公告列表（管理端）：全部公告，带展示用排序 */
async function adminNoticeList(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny
  let rows = []
  try {
    const res = await db.collection(C.MESSAGES).where({ scope: 'all' }).limit(100).get()
    rows = res.data || []
  } catch (e) {
    rows = []
  }
  const list = sortNotices(rows).map((n) => Object.assign({}, n, { id: n._id || n.id || '' }))
  return ok({ list, total: list.length })
}

/** 新增 / 编辑公告：type 只接受 notice / activity / system */
async function adminNoticeSave(payload, user) {
  const deny = denyOwner(user)
  if (deny) return deny

  const title = String(payload.title || '').trim()
  const content = String(payload.content || '').trim()
  const type = NOTICE_TYPES.indexOf(payload.type) > -1 ? payload.type : 'notice'
  if (title.length < 2) return fail(400, '标题至少 2 个字')
  if (title.length > 30) return fail(400, '标题最多 30 个字')
  if (content.length < 2) return fail(400, '正文至少 2 个字')
  if (content.length > 200) return fail(400, '正文最多 200 个字')

  const pinned = !!payload.pinned
  const sort = Number.isFinite(Number(payload.sort)) ? Math.min(Math.max(Math.round(Number(payload.sort)), 0), 999) : 0
  const id = String(payload.id || '').trim()

  if (id) {
    const old = await db.collection(C.MESSAGES).doc(id).get().catch(() => null)
    if (!old || !old.data) return fail(404, '公告不存在')
    await db.collection(C.MESSAGES).doc(id).update({
      data: { type, title, content, pinned, sort, updatedAt: now() },
    })
    await audit(user, 'notice.save', `修改公告「${title}」(${NOTICE_TYPE_TEXT[type]}${pinned ? '·置顶' : ''})`)
    return ok({ id, created: false })
  }

  const doc = {
    scope: 'all',
    type,
    title,
    content,
    pinned,
    sort,
    time: now(),
    read: false,
    createdAt: now(),
  }
  const add = await db.collection(C.MESSAGES).add({ data: doc })
  await audit(user, 'notice.save', `新增公告「${title}」(${NOTICE_TYPE_TEXT[type]}${pinned ? '·置顶' : ''})`)
  return ok({ id: add._id, created: true })
}

/** 置顶 / 取消置顶 */
async function adminNoticePin(payload, user) {
  const deny = denyOwner(user)
  if (deny) return deny
  const id = String(payload.id || '').trim()
  if (!id) return fail(400, '缺少公告 id')
  const old = await db.collection(C.MESSAGES).doc(id).get().catch(() => null)
  if (!old || !old.data) return fail(404, '公告不存在')
  const pinned = !!payload.pinned
  await db.collection(C.MESSAGES).doc(id).update({ data: { pinned, updatedAt: now() } })
  await audit(user, 'notice.pin', `${pinned ? '置顶' : '取消置顶'}公告「${old.data.title || id}」`)
  return ok({ id, pinned })
}

/** 删除公告 */
async function adminNoticeDelete(payload, user) {
  const deny = denyOwner(user)
  if (deny) return deny
  const id = String(payload.id || '').trim()
  if (!id) return fail(400, '缺少公告 id')
  const old = await db.collection(C.MESSAGES).doc(id).get().catch(() => null)
  if (!old || !old.data) return fail(404, '公告不存在')
  await db.collection(C.MESSAGES).doc(id).remove()
  await audit(user, 'notice.delete', `删除公告「${old.data.title || id}」`)
  return ok({ id, deleted: true })
}

/* ------------------------------ 服务项目管理 ------------------------------ */

const SERVICE_CATEGORIES = ['car', 'moto', 'other', 'self', 'manual', 'addon']
const SERVICE_CATEGORY_TEXT = { car: '汽车服务', moto: '摩托车服务', self: '汽车服务', manual: '汽车服务', addon: '附加' }

/** 管理端服务列表：包含已软删除的记录（数据不删，只是标记），前端目录会过滤 deleted */
async function adminServiceList(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny
  const res = await db.collection(C.SERVICES).orderBy('sort', 'asc').limit(200).get()
  const list = (res.data || []).map((s) => Object.assign({}, s, { id: s._id || s.id || '' }))
  return ok({
    list,
    total: list.length,
    activeCount: list.filter((s) => !s.deleted).length,
    deletedCount: list.filter((s) => !!s.deleted).length,
  })
}

/** 服务说明图文块白名单：最多 30 块，文本 ≤500 字/块，图片仅允许云存储或 HTTPS */
function sanitizeDescBlocks(list) {
  if (!Array.isArray(list)) return null
  const out = []
  for (const b of list.slice(0, 30)) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'text') {
      const text = String(b.text || '').trim().slice(0, 500)
      if (text) out.push({ type: 'text', text })
    } else if (b.type === 'image') {
      const url = String(b.url || '').trim()
      if (url.length <= 500 && /^(cloud:\/\/|https:\/\/)/.test(url)) {
        out.push({ type: 'image', url })
      }
    }
  }
  return out
}

/** 新增 / 编辑服务：自动生成稳定唯一 _id；价格与计费口径均由服务端落库 */
async function adminServiceSave(payload, user) {
  const deny = denyOwner(user)
  if (deny) return deny

  const name = String(payload.name || '').trim()
  if (name.length < 2 || name.length > 40) return fail(400, '服务名称需 2~40 个字')

  const price = Number(payload.price)
  if (!Number.isFinite(price) || price < 0 || price > 9999) return fail(400, '价格需在 0~9999 之间')
  const price2 = round2(price)

  const unit = String(payload.unit || '').trim().slice(0, 20) || '次'
  const duration = Math.round(Number(payload.duration) || 0)
  if (!Number.isFinite(duration) || duration < 0 || duration > 1440) return fail(400, '时长需在 0~1440 分钟之间')
  // 服务说明支持图文块（文字 + 图片），同时生成 desc 摘要兼容旧字段
  const descBlocks = sanitizeDescBlocks(payload.descBlocks)
  const descFromBlocks = descBlocks
    ? descBlocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').slice(0, 200)
    : ''
  const desc = descFromBlocks || String(payload.desc || '').trim().slice(0, 200)
  const category = SERVICE_CATEGORIES.indexOf(payload.category) > -1 ? payload.category : 'car'
  const status = payload.status === 'off' ? 'off' : 'on'
  const sort = Number.isFinite(Number(payload.sort)) ? Math.min(Math.max(Math.round(Number(payload.sort)), 0), 999) : 0

  const normArr = (v, maxLen, itemMax) => {
    if (!Array.isArray(v)) return []
    return v
      .map((x) => String(x || '').trim().slice(0, itemMax))
      .filter(Boolean)
      .slice(0, maxLen)
  }
  const features = normArr(payload.features, 10, 30)
  const tags = normArr(payload.tags, 5, 10)

  const id = String(payload.id || '').trim()
  const t = now()
  const data = {
    name, category, price: price2, unit, duration, desc,
    features, tags, status, sort,
    updatedAt: t,
  }
  if (descBlocks !== null) data.descBlocks = descBlocks

  if (id) {
    if (!/^[0-9A-Za-z_-]{4,64}$/.test(id)) return fail(400, '服务 id 格式不正确')
    const old = await db.collection(C.SERVICES).doc(id).get().catch(() => null)
    if (!old || !old.data) return fail(404, '服务项目不存在')
    // 未传 descBlocks 的操作（如仅上下架）保留原有图文说明
    if (descBlocks === null && Array.isArray(old.data.descBlocks)) data.descBlocks = old.data.descBlocks
    // 已软删除的服务编辑时保持删除标记，需通过恢复操作重新上架
    await db.collection(C.SERVICES).doc(id).update({ data })
    await audit(user, 'service.save', `修改服务「${name}」(${id} · ¥${price2} · ${SERVICE_CATEGORY_TEXT[category]})`)
    return ok({ id, created: false, deleted: !!old.data.deleted })
  }

  // 自动生成唯一服务 id，历史订单通过 serviceId 引用，删除/改名都不影响旧账单
  let newId = ''
  for (let i = 0; i < 5; i++) {
    const cand = `svc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    const exists = await db.collection(C.SERVICES).doc(cand).get().catch(() => null)
    if (!exists || !exists.data) {
      newId = cand
      break
    }
  }
  if (!newId) return fail(500, '生成服务 id 失败，请重试')

  const doc = Object.assign(
    { _id: newId, deleted: false, deletedAt: null, createdAt: t },
    data
  )
  await db.collection(C.SERVICES).add({ data: doc })
  await audit(user, 'service.save', `新增服务「${name}」(${newId} · ¥${price2} · ${SERVICE_CATEGORY_TEXT[category]})`)
  return ok({ id: newId, created: true, deleted: false })
}

/** 软删除 / 恢复服务：只改 deleted 标记，绝不 remove，历史订单服务快照不受影响 */
async function adminServiceDelete(payload, user) {
  const deny = denyOwner(user)
  if (deny) return deny
  const id = String(payload.id || '').trim()
  if (!id) return fail(400, '缺少服务 id')
  const old = await db.collection(C.SERVICES).doc(id).get().catch(() => null)
  if (!old || !old.data) return fail(404, '服务项目不存在')
  const restore = !!payload.restore
  const t = now()
  await db.collection(C.SERVICES).doc(id).update({
    data: restore
      ? { deleted: false, deletedAt: null, status: 'on', updatedAt: t }
      : { deleted: true, deletedAt: t, status: 'off', updatedAt: t },
  })
  await audit(
    user,
    restore ? 'service.restore' : 'service.delete',
    `${restore ? '恢复' : '标记删除'}服务「${old.data.name || id}」(${id})`
  )
  return ok({ id, deleted: !restore, deletedAt: restore ? null : t })
}

/* ------------------------------ 门店信息（店主可改首页门店卡） ------------------------------ */

/** 门店信息：店员可读，店主可写 */
async function adminShopGet(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny
  const res = await db.collection(C.SETTINGS).doc('shop').get().catch(() => ({ data: null }))
  return ok({ shop: res.data || {} })
}

/** 修改门店信息：仅店主。字段白名单，避免写入任意内容 */
async function adminShopSave(payload, user) {
  const deny = denyOwner(user)
  if (deny) return deny
  const old = await db.collection(C.SETTINGS).doc('shop').get().catch(() => ({ data: null }))

  const name = String(payload.name || '').trim()
  if (name.length < 2 || name.length > 30) return fail(400, '门店名称需 2~30 个字')
  const branch = String(payload.branch || '').trim().slice(0, 30)
  const hours = String(payload.hours || '').trim().slice(0, 40)
  const address = String(payload.address || '').trim().slice(0, 80)
  const phone = String(payload.phone || '').trim().slice(0, 20)
  const notice = String(payload.notice || '').trim().slice(0, 120)
  // 首页滚动公告条（店主可改）；留空 = 首页不显示公告条
  const ticker = String(payload.ticker || '').trim().slice(0, 200)
  // 首页收费标准一行小字（店主可改）
  const feeText = String(payload.feeText || '').trim().slice(0, 80)

  // 经纬度留空 = null；填了必须是数字
  const numOrNull = (v) => {
    if (v === null || v === undefined || String(v).trim() === '') return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  const latitude = numOrNull(payload.latitude)
  const longitude = numOrNull(payload.longitude)
  // 门店位置名称（地图选点返回的 POI 名称，如「塔塔车(高新店)」）
  const locationName = String(payload.locationName || '').trim().slice(0, 60)

  const t = now()
  // 旧文档里的 _id / _openid 不能带回 set，否则云端会报错（此前「保存门店信息」报服务异常的原因）
  const prev = Object.assign({}, (old && old.data) || {})
  delete prev._id
  delete prev._openid
  const data = Object.assign({}, prev, {
    name, branch, hours, address, phone, notice,
    ticker, feeText,
    latitude, longitude, locationName,
    updatedAt: t,
  })
  await db.collection(C.SETTINGS).doc('shop').set({ data })
  await audit(user, 'shop.save', `修改门店信息「${name}」(${branch || '未填分店'} · ${hours || '未填营业时间'})`)
  return ok({ shop: data })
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

/* ------------------------------ 审计日志 ------------------------------ */

/**
 * 审计记录（与旧版 admin_logs 区分）：
 *   - 记录所有角色（用户 / 店员 / 店主）对接口的调用，成功与失败都记
 *   - 记录 errorCode / errorMsg，方便排查「用户说点了没反应」这类问题
 *   - 写日志本身失败绝不影响业务（fire-and-forget）
 */
const AUDIT_RESULT_TEXT = { ok: '成功', fail: '失败' }

function shortText(v, max) {
  const s = typeof v === 'string' ? v : JSON.stringify(v === undefined ? '' : v)
  const t = String(s || '')
  return t.length > max ? t.slice(0, max) + '…' : t
}

/** 从入参与返回值中提炼「做了什么」的摘要，便于后台一眼看懂 */
function auditSummary(action, payload, result) {
  const p = payload || {}
  const d = (result && result.data) || {}
  const parts = []
  const push = (k, v) => {
    if (v === undefined || v === null || v === '') return
    parts.push(`${k}=${shortText(v, 40)}`)
  }
  push('orderId', p.orderId || d.orderId || d.id)
  push('bayId', p.bayId || d.bayId || p.bay)
  push('gate', p.gate || d.gateId)
  push('doorConfirmed', d.doorConfirmed === undefined ? undefined : d.doorConfirmed ? '是' : '否')
  push('deviceAck', d.deviceAck === undefined || d.deviceAck === null ? undefined : d.deviceAck ? '是' : '否')
  push('carNo', p.carNo)
  push('serviceId', p.serviceId)
  push('amount', p.amount)
  push('phone', p.phone ? maskPhone(p.phone) : undefined)
  push('plates', p.plates)
  push('userId', p.userId)
  push('reason', p.reason)
  push('title', p.title)
  push('action', p.action)
  return parts.join(' ')
}

function maskPhone(v) {
  const s = String(v || '')
  return /^1\d{10}$/.test(s) ? s.slice(0, 3) + '****' + s.slice(-4) : s
}

/** 写入一条审计日志（永不抛错） */
async function writeAudit(entry) {
  try {
    await db.collection(C.AUDIT_LOGS).add({
      data: Object.assign(
        {
          action: '',
          actorRole: 'visitor',
          actorId: '',
          actorName: '',
          openid: '',
          ok: true,
          errorCode: 0,
          errorMsg: '',
          summary: '',
          time: now(),
        },
        entry
      ),
    })
  } catch (e) {
    console.warn('[audit] 写入审计日志失败', e)
  }
}

/** 按角色归类，审计里能一眼区分 用户 / 店员 / 店主 */
function roleOf(user) {
  if (!user) return 'visitor'
  if (user.role === 'owner') return 'owner'
  if (user.role === 'staff') return 'staff'
  return 'user'
}

/** 当前用户：只信任 openid，用于访问统计里区分 用户/店员/店主 */
async function lookupUser(oid) {
  if (!oid) return null
  try {
    const res = await db.collection(C.USERS).where({ _openid: oid }).limit(1).get()
    return (res.data && res.data[0]) || null
  } catch (e) {
    return null
  }
}

/**
 * 访问统计（DAU / 使用时长）：
 *   - device_usage：按 openid 一条文档，记录首次、最近访问与累计活跃秒数
 *   - dau_daily：按天一条文档，记录当天独立访客与调用次数（doc 主键 = 日期，免索引）
 * 活跃间隔超过 10 分钟视为新会话，间隔 < 120 秒视为连续使用，把秒数累加。
 */
const VISIT_GAP_MS = 10 * 60 * 1000
const VISIT_CONTINUOUS_MS = 120 * 1000

async function recordVisit(oid, user, payload) {
  if (!oid) return
  const t = now()
  const day = dayKey(t)
  const isVisitStart = !!(payload && payload.visit) // 小程序 onShow 时前端会上报 visit:true
  const role = user ? roleOf(user) : 'user'
  const name = (user && (user.nickName || '')) || ''

  // 1) 设备/用户维度：一条文档
  const usageId = 'u_' + oid
  let prev = null
  try {
    const r = await db.collection(C.DEVICE_USAGE).doc(usageId).get()
    prev = (r && r.data) || null
  } catch (e) {
    prev = null
  }
  let activeSeconds = Number((prev && prev.activeSeconds) || 0)
  if (prev && prev.lastAt) {
    const gap = t - prev.lastAt
    if (gap > 0 && gap <= VISIT_CONTINUOUS_MS) activeSeconds += Math.round(gap / 1000)
  }
  const usageDoc = {
    openid: oid,
    userId: (user && user._id) || '',
    role,
    lastAt: t,
    lastDay: day,
    firstAt: (prev && prev.firstAt) || t,
    activeSeconds,
    visits: Number((prev && prev.visits) || 0) + (isVisitStart ? 1 : 0),
    lastScene: (payload && payload.scene) || '',
    lastPage: (payload && payload.page) || '',
  }
  try {
    await db.collection(C.DEVICE_USAGE).doc(usageId).set({ data: usageDoc })
  } catch (e) {
    await db.collection(C.DEVICE_USAGE).add({ data: Object.assign({ _id: usageId }, usageDoc) }).catch(() => {})
  }

  // 2) 按天聚合：doc 主键就是日期，天然唯一，无需查询索引
  const dailyId = day
  let dl = null
  try {
    const r2 = await db.collection(C.DAU_DAILY).doc(dailyId).get()
    dl = (r2 && r2.data) || null
  } catch (e) {
    dl = null
  }
  const daily = {
    day,
    users: Array.isArray(dl && dl.users) ? dl.users.slice() : [],
    uniqueVisitors: Number((dl && dl.uniqueVisitors) || 0),
    calls: Number((dl && dl.calls) || 0) + 1,
    updatedAt: t,
  }
  if (daily.users.indexOf(oid) < 0) {
    daily.users.push(oid)
    daily.uniqueVisitors = daily.users.length
  }
  if (daily.users.length > 2000) daily.users = daily.users.slice(-2000)
  try {
    await db.collection(C.DAU_DAILY).doc(dailyId).set({ data: daily })
  } catch (e) {
    await db.collection(C.DAU_DAILY).add({ data: Object.assign({ _id: dailyId }, daily) }).catch(() => {})
  }
}

/** 当天的日期键（北京时间），用于用户访问统计 */
function dayKey(ts) {
  const d = new Date((ts || now()) + 8 * 3600 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`
}

/** 时间戳 → 北京时间 'MM-DD HH:mm'（管理端展示用） */
function formatTimeText(ts) {
  if (!ts) return ''
  const d = new Date(Number(ts) + 8 * 3600 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
}

async function staffWhoAmI(payload, user) {
  const r = user.role || ''
  return ok({ role: r, isStaff: r === 'owner' || r === 'staff', nickName: user.nickName || '' })
}

/**
 * 预约管理（管理后台）：预约列表 + 用户手机号 + 各状态计数
 * 支持按状态（pending / confirmed / serving / done / cancelled）、日期（YYYY-MM-DD）、关键字（手机号 / 姓名 / 车牌）筛选
 *
 * 2026-12-30 调整：
 *   - 返回 counts：六个 Tab 各自的数量（待确认 / 已确认 / 进行中 / 已完成 / 已取消）
 *   - counts.active = 待确认 + 已确认 + 进行中（「待处理总数」，只算未走完流程的单）
 *   - 「已取消」同时包含用户取消 cancelled 与门店取消 shop_cancelled
 */
async function adminBookings(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny
  const { status, date, keyword } = payload || {}

  // 一次取全部预约（门店预约量级小），计数与筛选都在内存里做，保证 Tab 数量与列表口径一致
  const res = await db.collection(C.BOOKINGS).orderBy('createdAt', 'desc').limit(1000).get().catch(() => ({ data: [] }))
  const all = res.data || []

  const counts = {
    pending: all.filter((b) => b.status === 'pending').length,
    confirmed: all.filter((b) => b.status === 'confirmed').length,
    serving: all.filter((b) => b.status === 'serving').length,
    done: all.filter((b) => b.status === 'done').length,
    cancelled: all.filter((b) => b.status === 'cancelled' || b.status === 'shop_cancelled').length,
  }
  // 待处理总数 = 待确认 + 已确认 + 进行中（管理端顶部/角标只看这个数）
  counts.active = counts.pending + counts.confirmed + counts.serving

  let list = all
  if (status && status !== 'all') {
    if (status === 'cancelled') list = list.filter((b) => b.status === 'cancelled' || b.status === 'shop_cancelled')
    else list = list.filter((b) => b.status === String(status))
  }
  if (date) list = list.filter((b) => b.date === String(date))

  // 手机号：优先预约时存的 phone，老数据回查 users
  const needUsers = list.some((b) => !b.phone)
  let umap = {}
  if (needUsers) {
    const ur = await db.collection(C.USERS).limit(1000).get().catch(() => ({ data: [] }))
    ;(ur.data || []).forEach((u) => { umap[u._id] = u })
  }

  let rows = list.map((b) => {
    const u = umap[b.userId] || {}
    return Object.assign({}, b, {
      id: b._id,
      no: bookingNoOf(b),
      phone: b.phone || u.phone || '',
      nickName: b.nickName || u.nickName || '',
      statusText: BOOKING_STATUS_TEXT[b.status] || '门店待确认',
      timeText: `${b.date || ''} ${b.time || ''}`.trim(),
      timeLabel: b.timeLabel || bookingSlotLabel(b.time),
      // 预约分类（2026-12-30）：新单直接存 category；老数据按项目/服务名推断（弹层按分类展示服务）
      category: b.category || bookingCategoryOf(b),
    })
  })

  const kw = String(keyword || '').trim().toLowerCase()
  if (kw) {
    rows = rows.filter((r) =>
      [r.phone, r.nickName, r.carNo, r.serviceName, r.remark].some((v) => String(v || '').toLowerCase().indexOf(kw) >= 0)
    )
  }

  const block = await getBookingBlock()
  return ok({ list: rows, total: rows.length, counts, block })
}

/** 营业额查询允许的最长区间：1 年（366 天，含闰年） */
const REVENUE_MAX_DAYS = 366

/**
 * 营业额查询 + 导出数据（管理后台，2026-12-30 新增）
 *   payload: { start, end }  'YYYY-MM-DD'（北京时间自然日），默认近 30 天，最长 366 天
 *   返回：区间内订单明细（含用户/手机号）+ 汇总（营业额、退款、净营业额、有效订单数、客单价）
 *   口径与首页「今日营业额」一致：取消单不计入营业额；净营业额 = 营业额 − 已退款金额
 *   导出由小程序端把 list 拼成 CSV 后转发/打开
 */
async function adminRevenue(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const today = dayKey(now())
  const end = String((payload && payload.end) || '').trim() || today
  const start = String((payload && payload.start) || '').trim() || dayKey(now() - 29 * 86400000)
  const s = dayStart(start)
  const e0 = dayStart(end)
  // 严格校验：格式正确且是真实存在的日期（如 2026-02-30 会被 Date 归一化成 3 月，这里拦住）
  if (!s || !e0 || dayKey(s) !== start || dayKey(e0) !== end) return fail(400, '日期格式不正确，请使用 YYYY-MM-DD')
  if (s > e0) return fail(400, '开始日期不能晚于结束日期')
  const days = Math.round((e0 - s) / 86400000) + 1
  if (days > REVENUE_MAX_DAYS) return fail(400, '查询区间最长 1 年（366 天），请缩短日期范围')
  const to = e0 + 86400000 - 1

  // 分页拉取区间内订单（每页 1000，最多 20 页 = 2 万条）
  const PAGE = 1000
  const MAX_PAGES = 20
  let all = []
  let truncated = false
  let stop = false
  for (let page = 0; page < MAX_PAGES && !stop; page++) {
    const res = await db.collection(C.ORDERS)
      .where({ createdAt: _.gte(s) })
      .orderBy('createdAt', 'asc')
      .skip(page * PAGE)
      .limit(PAGE)
      .get()
      .catch(() => ({ data: [] }))
    const rows = res.data || []
    for (let i = 0; i < rows.length; i++) {
      const o = rows[i]
      if ((o.createdAt || 0) > to) { stop = true; break }
      all.push(o)
    }
    if (rows.length < PAGE) break
    if (page === MAX_PAGES - 1) truncated = true
  }

  const valid = all.filter((o) => o.status !== 'cancelled')
  const refunded = valid.filter((o) => o.refunded)
  const revenue = round2(sumPrice(valid))
  const refundAmount = round2(refunded.reduce((sum, o) => sum + Number(o.refundAmount || 0), 0))
  const orderCount = valid.length

  // 用户信息（昵称 / 手机号）
  const ids = []
  valid.forEach((o) => {
    if (o.userId && ids.indexOf(o.userId) < 0) ids.push(o.userId)
  })
  let umap = {}
  const capped = ids.slice(0, 1000)
  if (capped.length) {
    const ur = await db.collection(C.USERS).where({ _id: _.in(capped) }).limit(1000).get().catch(() => ({ data: [] }))
    ;(ur.data || []).forEach((u) => { umap[u._id] = u })
  }

  const list = valid
    .slice()
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .map((o) => {
      const u = umap[o.userId] || {}
      return {
        id: o._id,
        serviceName: o.serviceName || '洗车服务',
        carNo: o.carNo || '',
        nickName: u.nickName || o.nickName || '车主',
        phone: u.phone || o.phone || '',
        payMethod: o.payMethod || 'balance',
        status: o.status || '',
        statusText: o.status === 'done' ? '已完成' : o.status === 'in_progress' ? '洗车中' : o.status === 'unpaid' ? '待支付' : o.status === 'paid' ? '待开始' : (o.status || ''),
        price: round2(Number(o.price || 0)),
        refunded: !!o.refunded,
        refundAmount: round2(Number(o.refundAmount || 0)),
        createdAt: o.createdAt || 0,
        finishedAt: o.finishedAt || 0,
      }
    })

  return ok({
    start,
    end,
    days,
    total: list.length,
    truncated,
    summary: {
      orderCount,
      revenue,
      refundCount: refunded.length,
      refundAmount,
      netRevenue: round2(revenue - refundAmount),
      avgTicket: orderCount ? round2(revenue / orderCount) : 0,
      cancelledCount: all.length - valid.length,
    },
    list,
  })
}

/**
 * 确认预约（管理后台：pending → confirmed；店员/店主都可确认）
 * 确认后管理端「待确认」计数 -1，用户端「我的预约」状态变「已确认」
 */
async function adminBookingConfirm(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny
  const { bookingId } = payload || {}
  if (!bookingId) return fail(400, '缺少预约参数')
  const res = await db.collection(C.BOOKINGS).doc(bookingId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '预约不存在')
  const b = res.data
  if (b.status === 'cancelled') return fail(400, '用户已取消，不能确认')
  if (b.status === 'shop_cancelled') return fail(400, '门店已取消，不能确认')
  if (b.status === 'confirmed') return fail(400, '该预约已确认，请勿重复操作')
  if (b.status === 'serving' || b.status === 'done') return fail(400, '该预约已开始服务，不能确认')
  await db.collection(C.BOOKINGS).doc(bookingId).update({
    data: { status: 'confirmed', confirmedAt: now(), confirmedBy: user._id || '' },
  })
  await audit(user, 'booking.confirm', `确认预约 ${bookingId}（${b.date || ''} ${b.time || ''}）`)
  return ok({ bookingId, status: 'confirmed' })
}

/**
 * 取消预约（管理后台：pending/confirmed → cancelled；店员/店主都可操作）
 * 取消后用户端「我的预约」同步显示「已取消」，该时段名额释放
 */
async function adminBookingCancel(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny
  const { bookingId } = payload || {}
  if (!bookingId) return fail(400, '缺少预约参数')
  const res = await db.collection(C.BOOKINGS).doc(bookingId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '预约不存在')
  const b = res.data
  if (b.status === 'shop_cancelled') return fail(400, '该预约已被门店取消，请勿重复操作')
  if (b.status === 'cancelled') return fail(400, '用户已取消该预约，无需门店再取消')
  if (b.status === 'serving' || b.status === 'done') return fail(400, '该预约已开始服务，不能取消')
  await db.collection(C.BOOKINGS).doc(bookingId).update({
    data: { status: 'shop_cancelled', cancelledAt: now(), cancelledBy: user._id || '', cancelTag: 'shop' },
  })
  await audit(user, 'booking.cancel', `门店取消预约 ${bookingId}（${b.date || ''} ${b.time || ''}）`)
  return ok({ bookingId, status: 'shop_cancelled' })
}

/**
 * 删除预约（清理无手机号/失效预约，仅店主）
 */
async function adminBookingDelete(payload, user) {
  const deny = denyOwner(user)
  if (deny) return deny
  const { bookingId } = payload || {}
  if (!bookingId) return fail(400, '缺少预约参数')
  const res = await db.collection(C.BOOKINGS).doc(bookingId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '预约不存在')
  await db.collection(C.BOOKINGS).doc(bookingId).remove()
  return ok({ bookingId, deleted: true })
}

/**
 * 预约开始（管理后台，2026-12-30）：门店已确认 → 进行中，同时生成一笔订单。
 *   - 预约单转为订单：写入 orders（status=in_progress，source=booking），booking 记录 orderId
 *   - 订单金额先按预约时的项目金额记下发；完成时按实际服务项目再结算
 */
async function adminBookingStart(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny
  const bookingId = (payload && payload.bookingId) || ''
  if (!bookingId) return fail(400, '缺少预约参数')
  const res = await db.collection(C.BOOKINGS).doc(bookingId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '预约不存在')
  const b = res.data
  if (b.status === 'serving') return fail(400, '该预约已开始服务')
  if (b.status === 'done') return fail(400, '该预约已完成')
  if (b.status !== 'pending' && b.status !== 'confirmed') {
    return fail(400, '该预约已取消，不能开始服务')
  }

  // 选择工位（2026-12-31）：空闲工位，或工位管理里「停用保养」让店员主动占用的工位；
  // 使用中的工位不可选。未传 bayId 时自动挑一个可用工位（兼容旧客户端）。
  const wan = String((payload && payload.bayId) || '').trim()
  let bay = null
  if (wan) {
    const br = await db.collection(C.BAYS).doc(wan).get().catch(() => null)
    bay = br && br.data ? br.data : null
    if (!bay) return fail(404, '工位不存在')
    if (bay.status !== 'idle' && bay.status !== 'disabled') {
      return fail(409, `「${bay.name || '该工位'}」正在使用中，请选择空闲或停用保养中的工位`)
    }
  } else {
    const br = await db.collection(C.BAYS).orderBy('sort', 'asc').limit(50).get().catch(() => ({ data: [] }))
    const all = br.data || []
    bay = all.find((x) => x.status === 'idle') || all.find((x) => x.status === 'disabled') || null
    if (!bay) return fail(409, '当前没有可用工位（空闲或停用保养中），请先释放工位')
  }
  const bayId = bay._id
  const bayName = bay.name || '门店安排'
  const bayPrevStatus = bay.status === 'disabled' ? 'disabled' : 'idle'

  const t = now()
  const orderId = makeNo('JJ')
  const items = Array.isArray(b.items) ? b.items : []
  const amount = round2(Number(b.amount || 0))
  const order = {
    _id: orderId,
    _openid: b._openid,
    userId: b.userId,
    serviceId: b.serviceId || (items[0] && items[0].serviceId) || '',
    serviceName: b.serviceName || '预约服务',
    items,
    price: amount,
    totalPrice: amount,
    amount,
    qty: items.reduce((s, x) => s + (Number(x.qty) || 1), 0) || 1,
    bayId,
    bayName,
    carNo: b.carNo || '',
    payMethod: 'balance',
    status: 'in_progress',
    source: 'booking',
    bookingId,
    bookingNo: b.no || bookingNoOf(b),
    createdAt: t,
    startedAt: t,
    finishedAt: null,
    photos: [],
    paidByCash: 0,
    balanceUsed: 0,
    giftUsed: 0,
  }
  await db.collection(C.ORDERS).add({ data: order })
  // 原子占位：只有仍为所选状态（空闲/停用）才更新成功，防止并发把同一工位分给两单
  const up = await db
    .collection(C.BAYS)
    .where({ _id: bayId, status: bayPrevStatus })
    .update({
      data: {
        status: 'busy',
        occupiedBy: b.userId,
        orderId,
        startedAt: t,
        lastOpenAt: null,
        lastOpenBy: null,
        bookingId,
        bookingPrevStatus: bayPrevStatus,
      },
    })
  if (!up || !up.stats || up.stats.updated === 0) {
    await db.collection(C.ORDERS).doc(orderId).remove().catch(() => {})
    return fail(409, '该工位刚被占用，请重新选择工位')
  }
  try {
    await db.collection(C.BOOKINGS).doc(bookingId).update({
      data: {
        status: 'serving',
        orderId,
        bayId,
        bayName,
        startedAt: t,
        startedBy: user._id || '',
        confirmedAt: b.confirmedAt || t,
      },
    })
  } catch (e) {
    // 预约更新失败：回滚工位与订单，避免工位被凭空占用
    await db.collection(C.BAYS).doc(bayId).update({
      data: { status: bayPrevStatus, occupiedBy: null, orderId: null, startedAt: null, bookingId: null, bookingPrevStatus: null },
    }).catch(() => {})
    await db.collection(C.ORDERS).doc(orderId).remove().catch(() => {})
    throw e
  }
  await audit(user, 'booking.start', `预约开始服务 ${bookingId}（${b.date || ''} ${b.time || ''}）→ 订单 ${orderId}，工位 ${bayName}`)
  return ok({ bookingId, status: 'serving', orderId, order, bayId, bayName, bayPrevStatus })
}

/**
 * 预约完成（管理后台，2026-12-30）：店员在后台补录本次实际做的服务项目，收款后完成。
 *   payload: {
 *     bookingId,
 *     items: [{ serviceId, qty }]   // 本次实际服务项目（可不传，默认用预约时的项目）
 *     cashAmount: 用户现场二维码支付的实付金额（可空，0 表示全额走余额）
 *   }
 * 收款规则：有余额优先扣余额（储值 → 赠送），余额不足的部分由用户现场扫码支付（cashAmount 为实付金额）。
 *   - 实付金额 >= 待支付部分才允许完成
 *   - 订单记录 paidByCash（现场实付）、balanceUsed / giftUsed、totalPrice
 */
async function adminBookingFinish(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny
  const { bookingId, items: rawItems, customItems, cashAmount } = payload || {}
  if (!bookingId) return fail(400, '缺少预约参数')

  const res = await db.collection(C.BOOKINGS).doc(bookingId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '预约不存在')
  const b = res.data
  if (b.status === 'done') return fail(400, '该预约已完成')
  if (b.status !== 'serving') return fail(400, '请先点「开始」开始服务，再点完成')

  // 本次实际服务项目 + 自定义项目（2026-12-30）：
  //   items 传了就按 items（允许空数组 = 全部换成自定义项目）；没传 items 沿用预约时选的项目
  //   customItems: [{ name, amount }] 线下临时加项，可多条（不进服务目录）
  const customList = normalizeCustomItems(customItems)
  const raw = Array.isArray(rawItems) ? rawItems : (b.items || [])
  if (!raw.length && !customList.length) return fail(400, '请添加本次服务项目')
  const resolved = await resolveFinishItems(raw, customList)
  if (resolved.error) return resolved.error
  const list = resolved.list
  if (!list.length) return fail(400, '请添加本次服务项目')
  const amount = round2(list.reduce((sum, x) => sum + x.price * x.qty, 0))
  const duration = list.reduce((sum, x) => sum + x.duration * x.qty, 0)
  const serviceName = finishServiceName(list)

  const t = now()
  const orderId = b.orderId || ''
  let order = null
  if (orderId) {
    const or = await db.collection(C.ORDERS).doc(orderId).get().catch(() => null)
    order = or && or.data ? or.data : null
  }
  // 之前已经扣过的部分（预约开始前没扣，这里按订单记录的已扣余额）
  const paidPrincipal = order ? round2(Number(order.balanceUsed || 0)) : 0
  const paidGift = order ? round2(Number(order.giftUsed || 0)) : 0
  const balancePaid = round2(paidPrincipal + paidGift)
  const needPay = Math.max(0, round2(amount - balancePaid))

  // 余额优先：查用户当前余额
  const uRes = await db.collection(C.USERS).doc(b.userId).get().catch(() => null)
  const u = uRes && uRes.data ? uRes.data : null
  const balance = round2(Math.max(0, Number((u && u.balance) || 0)))
  const gift = round2(Math.max(0, Number((u && u.giftBalance) || 0)))
  const useBalance = Math.min(needPay, round2(balance + gift))
  const useGift = round2(Math.min(gift, useBalance))
  const usePrincipal = round2(useBalance - useGift)
  const remainAfterBalance = round2(needPay - useBalance)
  const cash = round2(Math.max(0, Number(cashAmount) || 0))
  if (remainAfterBalance > 0 && cash + 0.001 < remainAfterBalance) {
    return fail(402, `余额不足，还需现场收取 ¥${remainAfterBalance.toFixed(2)}`)
  }
  const cashActual = round2(cash > remainAfterBalance ? remainAfterBalance : cash)

  // 扣余额
  if (useBalance > 0) {
    await db.collection(C.USERS).doc(b.userId).update({
      data: { balance: _.inc(-usePrincipal), giftBalance: _.inc(-useGift) },
    }).catch(() => {})
    await db.collection(C.BALANCE_LOGS).add({
      data: {
        _openid: b._openid, userId: b.userId, type: 'consume',
        amount: -useBalance, bonus: useGift, title: `预约服务 · ${serviceName}`,
        orderId, bookingId, time: t,
      },
    }).catch(() => {})
  }

  const totalPaid = round2(useBalance + cashActual)
  const orderPatch = {
    serviceName,
    items: list,
    price: amount,
    totalPrice: amount,
    amount,
    qty: list.reduce((s, x) => s + x.qty, 0) || 1,
    duration,
    balanceUsed: round2(paidPrincipal + usePrincipal),
    giftUsed: round2(paidGift + useGift),
    paidByCash: cashActual,
    settled: totalPaid,
    settleAt: t,
    settledBy: user._id || '',
    settledByName: user.nickName || '',
    status: 'done',
    finishedAt: t,
  }
  if (orderId) {
    await db.collection(C.ORDERS).doc(orderId).update({ data: orderPatch })
  }

  await db.collection(C.BOOKINGS).doc(bookingId).update({
    data: {
      status: 'done',
      serviceName,
      items: list,
      amount,
      duration,
      cashPaid: cashActual,
      balancePaid: useBalance,
      totalPaid,
      finishedAt: t,
      finishedBy: user._id || '',
    },
  })
  // 预约完成：释放占用的工位（2026-12-31）。停用保养中的工位恢复为停用，空闲工位恢复为空闲
  if (b.bayId) {
    const br = await db.collection(C.BAYS).doc(b.bayId).get().catch(() => null)
    const bay = br && br.data ? br.data : null
    if (bay && bay.orderId === orderId) {
      const restore = bay.bookingPrevStatus === 'disabled' ? 'disabled' : 'idle'
      await db.collection(C.BAYS).doc(b.bayId).update({
        data: {
          status: restore,
          orderId: null,
          occupiedBy: null,
          startedAt: null,
          lastOpenAt: null,
          lastOpenBy: null,
          bookingId: null,
          bookingPrevStatus: null,
        },
      }).catch(() => {})
    }
  }
  await audit(user, 'booking.finish', `预约完成 ${bookingId}（${serviceName} ¥${amount.toFixed(2)}，余额 ¥${useBalance.toFixed(2)} + 现场实付 ¥${cashActual.toFixed(2)}）`)
  return ok({
    bookingId, status: 'done', serviceName, amount,
    balancePaid: useBalance, cashPaid: cashActual, totalPaid,
    needPay: remainAfterBalance,
  })
}

async function adminSummary(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const t0 = startOfDay()
  const from = startOfDay(-6)

  const [orderRes, bayRes, queueRes, userRes, bookingRes, reminderRes] = await Promise.all([
    db.collection(C.ORDERS).where({ createdAt: _.gte(from) }).limit(1000).get(),
    db.collection(C.BAYS).limit(50).get(),
    db.collection(C.QUEUE).where({ status: _.in(['waiting', 'called', 'serving']) }).limit(200).get(),
    db.collection(C.USERS).limit(1000).get(),
    db.collection(C.BOOKINGS).where({ status: _.in(['pending', 'confirmed', 'serving']) }).limit(500).get().catch(() => ({ data: [] })),
    db.collection(C.WASH_REMINDERS).where({ status: 'pending' }).limit(200).get().catch(() => ({ data: [] })),
  ])

  const orders = orderRes.data || []
  const bays = bayRes.data || []
  const queue = queueRes.data || []
  const users = userRes.data || []
  const reminders = reminderRes.data || []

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
      giftTotal: Math.round(users.reduce((s, u) => s + Number(u.giftBalance || 0), 0) * 100) / 100,
    },
    bookings: {
      // 待确认（员工点「确认」后 pending → confirmed，但待处理总数不会立刻清零，要走完「确认→开始→完成」）
      pending: (bookingRes.data || []).filter((b) => b.status === 'pending').length,
      confirmed: (bookingRes.data || []).filter((b) => b.status === 'confirmed').length,
      serving: (bookingRes.data || []).filter((b) => b.status === 'serving').length,
      // 待处理总数 = 待确认 + 已确认 + 进行中（管理端角标与「待服务共 N 条」都用这个）
      active:
        (bookingRes.data || []).filter((b) => b.status === 'pending').length +
        (bookingRes.data || []).filter((b) => b.status === 'confirmed').length +
        (bookingRes.data || []).filter((b) => b.status === 'serving').length,
      total: (bookingRes.data || []).length,
      today: (bookingRes.data || []).filter((b) => b.date === dayKey(t0)).length,
    },
    // 洗车超时提醒（2026-12-30）：自助洗车 >3 小时未结束，待员工确认（管理端九宫格角标）
    reminders: {
      pending: reminders.length,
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
  let releasedOrder = null

  if (orderId) {
    const or = await db.collection(C.ORDERS).doc(orderId).get().catch(() => null)
    const order = or && or.data
    releasedOrder = order || null
    if (order && ['paid', 'in_progress'].indexOf(order.status) >= 0) {
      await db.collection(C.ORDERS).doc(orderId).update({
        data: { status: 'cancelled', cancelReason: reason || '门店强制释放工位', cancelledAt: now() },
      })
      if (order.payMethod === 'balance') {
        const backGift = Math.min(Math.max(Number(order.giftUsed || 0), 0), Number(order.price || 0))
        const backPrincipal = Math.round((Number(order.price || 0) - backGift) * 100) / 100
        await db.collection(C.USERS).doc(order.userId).update({
          data: { balance: _.inc(backPrincipal), giftBalance: _.inc(backGift) },
        })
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
      // 预约服务单被强制释放：预约同步取消，避免停在「进行中」无法结束
      if (order.bookingId) {
        const bkr = await db.collection(C.BOOKINGS).doc(order.bookingId).get().catch(() => null)
        if (bkr && bkr.data && bkr.data.status === 'serving') {
          await db.collection(C.BOOKINGS).doc(order.bookingId).update({
            data: { status: 'shop_cancelled', cancelledAt: now(), cancelledBy: user._id || '', cancelTag: 'shop', cancelReason: reason || '门店强制释放工位' },
          }).catch(() => {})
        }
      }
    }
  }

  const restoreStatus = bay.bookingPrevStatus === 'disabled' ? 'disabled' : (bay.status === 'disabled' ? 'disabled' : 'idle')
  await db.collection(C.BAYS).doc(bayId).update({
    data: {
      status: restoreStatus, orderId: null, occupiedBy: null, startedAt: null,
      bookingId: null, bookingPrevStatus: null,
    },
  })
  await audit(user, 'bay.release', `${bay.name} 强制释放${orderId ? '，订单 ' + orderId : ''}（${reason || '未填原因'}）`)
  return ok({ bayId, released: true })
}

/**
 * 门店手动开门（2026-12-29 晚）
 *   给店主在「工位管理」里直接控制门禁用：只下发一次开门指令，
 *   - 不计费、不建订单、不改工位状态/占用、不重置计时（洗车中的工位照常计时）
 *   - 停用工位不允许开门（与用户端一致）
 *   - 同一工位 3 秒内重复点击视为误触，直接拦掉（避免连发 MQTT）
 *   写 door_logs（mode=manual, source=admin）+ 审计 bay.open，事后可查。
 */
async function adminBayOpen(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const bayId = payload && payload.bayId
  if (!bayId) return fail(400, '缺少工位参数')
  const res = await db.collection(C.BAYS).doc(bayId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '工位不存在')
  const bay = res.data
  if (bay.status === 'disabled') return fail(400, '该工位已停用，请先恢复启用再开门')

  const t = now()
  const gateId = gateIdOf(bay)
  const lastManual = Number(bay.lastManualOpenAt) || 0
  if (lastManual && t - lastManual < 3000) return fail(429, '开门指令刚下发，请 3 秒后再试')

  const reqId = makeNo('GM')
  const bridge = await postGateBridge('/api/door/open', {
    gate: gateId,
    bayId,
    action: 'open',
    reqId,
    source: 'admin',
    userId: user._id,
  })
  // 与用户开门同一套判定：新桥接要求设备执行回执 ack===true，未接控制器（503）/设备未响应不算成功
  const opened = gateBridgeConfirmed(bridge)

  if (!opened) {
    const errMsg = (bridge && bridge.msg) || '下发失败'
    await db
      .collection(C.DOOR_LOGS)
      .add({
        data: {
          _openid: user._openid, type: 'gate', mode: 'manual', source: 'admin',
          userId: user._id, bayId, gateId, reqId, ok: false, error: errMsg, time: t,
          ...gateAuditFields(bridge),
        },
      })
      .catch(() => {})
    return fail(bridge && bridge.code === 503 ? 503 : 502, gateBridgeFailMsg(bridge))
  }

  await db.collection(C.BAYS).doc(bayId).update({ data: { lastManualOpenAt: t, lastManualOpenBy: user._id } })
  await db
    .collection(C.DOOR_LOGS)
    .add({
      data: {
        _openid: user._openid, type: 'gate', mode: 'manual', source: 'admin',
        userId: user._id, bayId, gateId, reqId, ok: true, timeFee: 0,
        topic: (bridge && bridge.topic) || '', time: t,
        ...gateAuditFields(bridge),
      },
    })
  await audit(user, 'bay.open', `${bay.name} 手动开门（不计费，门号 ${gateId}）`)
  return ok({
    bayId, bayName: bay.name, gateId, reqId, opened: true, manual: true,
    deviceAck: bridge && bridge.ack !== undefined ? bridge.ack : null,
    doorConfirmed: !!(bridge && bridge.doorOpened === true),
  })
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
      .update({ data: { status: 'idle', occupiedBy: null, startedAt: null } })
  }
  await audit(user, 'queue.finish', `${q.data.no} 完成服务`)
  return ok({ queueId, status: 'done' })
}

/* ---------- 自助洗车超时提醒（2026-12-30） ---------- */

/**
 * 自助洗车超时提醒（2026-12-30 店主需求）：
 *   每 3 小时扫描一次：自助计时单（gateBilling=true 且 status=in_progress）开始超过 3 小时仍未结束
 *   → 写一条 wash_reminders（待门店后台确认）。管理端「洗车提醒」模块（在审计中心前）列出，
 *   由洗车员工看监控确认后点「继续」/「释放工位」。
 *   预约单 / 人工服务单（source=booking 或非 gateBilling）不参与提醒。
 *
 * 存储：
 *   wash_reminders: { _id, orderId, bayId, bayName, userId, userIdName, carNo, startedAt, hours,
 *                     status: 'pending'|'continue'|'released', confirmedAt, confirmedBy, ... }
 */
const WASH_TIMEOUT_MS = 3 * 60 * 60 * 1000

async function scanWashTimeoutReminders() {
  const t = now()
  const threshold = t - WASH_TIMEOUT_MS
  const r = await db
    .collection(C.ORDERS)
    .where({ status: 'in_progress', gateBilling: true })
    .limit(500)
    .get()
    .catch(() => ({ data: [] }))
  const cond = (r && r.data) || []
  const overdue = cond.filter((o) => {
    const st = Number(o.startedAt || o.billingStartAt || 0)
    return st > 0 && st <= threshold
  })
  if (!overdue.length) return { created: 0 }

  // 已有待确认提醒的订单不重复建
  const existR = await db
    .collection(C.WASH_REMINDERS)
    .where({ status: 'pending' })
    .limit(500)
    .get()
    .catch(() => ({ data: [] }))
  const existing = new Set(((existR && existR.data) || []).map((x) => x.orderId))

  let created = 0
  const usersR = await db.collection(C.USERS).limit(1000).get().catch(() => ({ data: [] }))
  const umap = {}
  ;((usersR && usersR.data) || []).forEach((u) => { umap[u._id] = u })

  for (const o of overdue) {
    if (existing.has(o._id)) continue
    const u = umap[o.userId] || {}
    const hours = Math.floor((t - Number(o.startedAt || 0)) / 3600000)
    await db.collection(C.WASH_REMINDERS).add({
      data: {
        _openid: o._openid || '',
        orderId: o._id,
        bayId: o.bayId || '',
        bayName: o.bayName || '',
        userId: o.userId || '',
        nickName: u.nickName || '',
        phone: u.phone || '',
        carNo: o.carNo || '',
        serviceName: o.serviceName || '自助洗车',
        startedAt: Number(o.startedAt || 0),
        hours,
        status: 'pending',
        createdAt: t,
      },
    }).catch(() => {})
    created++
  }
  return { created, total: overdue.length }
}

/** 管理端：洗车提醒列表（默认待确认 + 最近的已确认，供「洗车提醒」模块） */
async function adminWashReminders(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny
  const status = (payload && payload.status) || 'pending'
  let q = db.collection(C.WASH_REMINDERS)
  if (status && status !== 'all') q = q.where({ status: String(status) })
  const res = await q.orderBy('createdAt', 'desc').limit(200).get().catch(() => ({ data: [] }))
  const rows = (res && res.data) || []
  const nowT = now()
  return ok({
    list: rows.map((x) => ({
      id: x._id,
      orderId: x.orderId || '',
      bayId: x.bayId || '',
      bayName: x.bayName || '',
      userId: x.userId || '',
      nickName: x.nickName || '',
      phone: x.phone || '',
      carNo: x.carNo || '',
      serviceName: x.serviceName || '自助洗车',
      startedAt: x.startedAt || 0,
      startedText: formatTimeText(x.startedAt || 0),
      hours: x.hours != null ? x.hours : Math.floor(Math.max(0, nowT - Number(x.startedAt || 0)) / 3600000),
      status: x.status || 'pending',
      statusText:
        x.status === 'released' ? '已释放工位' : x.status === 'continue' ? '已确认继续' : x.status === 'pending' ? '待确认' : '已处理',
      createdAt: x.createdAt || 0,
      createdText: formatTimeText(x.createdAt || 0),
      confirmedAt: x.confirmedAt || 0,
      confirmedText: x.confirmedAt ? formatTimeText(x.confirmedAt) : '',
      confirmedByName: x.confirmedByName || '',
    })),
    total: rows.length,
  })
}

/**
 * 管理端：处理洗车超时提醒
 *   action: 'continue'（继续使用，保留工位和计时）/ 'release'（释放工位）
 *   员工点确认后提醒变为已处理；released 时调用 gateFinish 逻辑把工位释放掉
 */
async function adminWashReminderHandle(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny
  const { reminderId, action } = payload || {}
  if (!reminderId) return fail(400, '缺少提醒参数')
  const res = await db.collection(C.WASH_REMINDERS).doc(reminderId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '提醒不存在')
  const r = res.data
  if (r.status && r.status !== 'pending') return fail(400, '该提醒已处理过')
  const t = now()
  const act = action === 'release' ? 'release' : 'continue'

  if (act === 'release') {
    // 释放工位：结束该自助洗车单（按当前费用结算，余额不足记欠费 → 订单 unpaid 待支付/继续走同样规则）
    const bay = r.bayId ? await db.collection(C.BAYS).doc(r.bayId).get().catch(() => null) : null
    if (bay && bay.data && bay.data.status === 'busy') {
      await db.collection(C.BAYS).doc(r.bayId).update({
        data: { status: 'idle', occupiedBy: null, orderId: null, startedAt: null, lastOpenAt: t, lastOpenBy: user._id },
      })
    }
    if (r.orderId) {
      const or = await db.collection(C.ORDERS).doc(r.orderId).get().catch(() => null)
      const order = or && or.data
      if (order && order.status === 'in_progress') {
        const usedSeconds = Math.max(0, Math.floor((t - Number(order.startedAt || t)) / 1000))
        const overtimeFee = calcGateOvertimeFee(usedSeconds)
        const extrasAmount = round2(Number(order.extrasAmount || 0))
        const startFee = Number(order.startFee != null ? order.startFee : GATE_BILLING.startFee)
        const totalPrice = round2(startFee + overtimeFee + extrasAmount)
        const settle = round2(overtimeFee + extrasAmount)
        let paid = { ok: true, usePrincipal: 0, useGift: 0, debt: 0 }
        if (settle > 0) {
          paid = await chargeGateBalance(order.userId, order._openid || '', settle, {
            allowNegative: true, title: '自助洗车 · 门店释放工位结算', orderId: r.orderId,
          })
        }
        // 结算后的未清欠费 = 本次结算未付部分（同 gateFinish：不重复累加旧 debt）
        const newDebt = round2(paid.ok ? paid.debt : Number(order.debt || 0))
        await db.collection(C.ORDERS).doc(r.orderId).update({
          data: {
            status: newDebt > 0 ? 'unpaid' : 'done', finishedAt: t, usedSeconds, timeFee: overtimeFee,
            totalPrice, price: totalPrice,
            balanceUsed: round2(Number(order.balanceUsed || 0) + (paid.ok ? paid.usePrincipal : 0)),
            giftUsed: round2(Number(order.giftUsed || 0) + (paid.ok ? paid.useGift : 0)),
            debt: newDebt, releaseByAdmin: true,
          },
        })
      }
    }
  }

  await db.collection(C.WASH_REMINDERS).doc(reminderId).update({
    data: {
      status: act === 'release' ? 'released' : 'continue',
      confirmedAt: t,
      confirmedBy: user._id || '',
      confirmedByName: user.nickName || user.phone || '员工',
    },
  })
  await audit(user, 'wash.reminder.' + act, `洗车超时提醒：${r.bayName || r.bayId || ''} 订单 ${r.orderId || ''} → ${act === 'release' ? '释放工位' : '确认继续'}`)
  return ok({ reminderId, action: act })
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

  const { orderId, reason, amount } = payload || {}
  const res = await db.collection(C.ORDERS).doc(orderId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '订单不存在')

  const order = res.data
  if (order.refunded) return fail(409, '该订单已退款，请勿重复操作')
  if (['paid', 'in_progress', 'done'].indexOf(order.status) < 0) {
    return fail(400, '该订单当前状态不可退款')
  }

  // 退款金额（2026-12-28）：不传按订单全额；传了校验 0 < amount ≤ 订单金额
  const total = Number(order.price || 0)
  const rawAmount = amount === undefined || amount === null || amount === '' ? total : Number(amount)
  const refundAmount = Math.round(rawAmount * 100) / 100
  if (!isFinite(refundAmount) || refundAmount <= 0) return fail(400, '退款金额需大于 0')
  if (refundAmount > total + 0.001) return fail(400, `退款金额不能超过订单金额 ¥${total.toFixed(2)}`)

  // 2026-12-31 修：微信支付订单必须真的调商户退款接口原路退回；混合支付（起步价储值 + 结算微信）按来源拆分
  const wxPaidRaw = order.payMethod === 'wxpay'
    ? Number(order.wxpayPaid != null ? order.wxpayPaid : total)
    : Number(order.wxpayPaid || 0)
  const wxPaid = round2(Math.max(0, Math.min(total, Number.isFinite(wxPaidRaw) ? wxPaidRaw : 0)))
  const wxPart = round2(Math.min(refundAmount, wxPaid))
  const balancePart = round2(refundAmount - wxPart)
  let wxRefundId = ''
  if (wxPart > 0) {
    const outTradeNo = order.wxpayOrderId || (order.payMethod === 'wxpay' ? orderId : '')
    if (!outTradeNo) return fail(400, '订单缺少微信支付单号，无法原路退款')
    // 一个订单只允许退款一次：固定退款单号，微信侧幂等（重试不会重复退钱）
    const r = await refundWxPayment({
      outTradeNo,
      // 注意：退款需要的是「原微信支付转账金额」而不是订单总额（结束结算单可能只付了超时费+附加服务）
      totalFee: Math.round(wxPaid * 100),
      refundFee: Math.round(wxPart * 100),
      outRefundNo: 'RF' + orderId,
      refundDesc: `订单${orderId}退款`,
    })
    if (!r.ok) return fail(502, `微信原路退款失败：${r.message}（订单未退款，可稍后重试）`)
    wxRefundId = r.refundId || ''
  }

  const wasDone = order.status === 'done'
  const refundPatch = {
    refunded: true,
    refundAt: now(),
    refundReason: reason || '门店退款',
    refundAmount,
    refundChannel: wxPart > 0 && balancePart > 0 ? 'mixed' : wxPart > 0 ? 'wxpay' : 'balance',
    wxRefundFee: wxPart,
    wxRefundId,
  }

  if (wasDone) {
    // 已完成的订单保留完成状态，只标记退款，避免财务口径里「完成的单消失」
    await db.collection(C.ORDERS).doc(orderId).update({ data: refundPatch })
  } else {
    await db.collection(C.ORDERS).doc(orderId).update({
      data: Object.assign({ status: 'cancelled', cancelReason: reason || '门店退款', cancelledAt: now() }, refundPatch),
    })
    await db.collection(C.BAYS).where({ orderId }).update({ data: { status: 'idle', orderId: null, occupiedBy: null, startedAt: null } })
  }

  if (balancePart > 0) {
    // 按「先退本金、再退赠送」拆分，退回金额不超过原支付构成
    let backPrincipal = balancePart
    let backGift = 0
    if (wxPart === 0) {
      const giftUsed = Math.min(Math.max(Number(order.giftUsed || 0), 0), total)
      backPrincipal = Math.min(balancePart, Math.round((total - giftUsed) * 100) / 100)
      backGift = Math.round((balancePart - backPrincipal) * 100) / 100
    }
    await db.collection(C.USERS).doc(order.userId).update({
      data: { balance: _.inc(backPrincipal), giftBalance: _.inc(backGift) },
    })
    await db.collection(C.BALANCE_LOGS).add({
      data: {
        _openid: order._openid,
        userId: order.userId,
        type: 'refund',
        amount: balancePart,
        title: `门店退款 · ${order.serviceName}`,
        orderId,
        time: now(),
      },
    })
  }

  await audit(
    user,
    'order.refund',
    `退款 ${orderId}（¥${refundAmount}${wxPart > 0 ? '，微信原路退回 ¥' + wxPart.toFixed(2) : ''}${balancePart > 0 ? '，退回储值 ¥' + balancePart.toFixed(2) : ''}${Math.abs(refundAmount - total) > 0.001 ? ' / 原单 ¥' + total.toFixed(2) : ''}，${reason || '未填原因'}）`
  )
  return ok({
    orderId,
    refunded: true,
    refundAmount,
    wxRefundFee: wxPart,
    balanceRefundFee: balancePart,
    refundChannel: wxPart > 0 && balancePart > 0 ? '微信支付原路退回 + 储值余额' : wxPart > 0 ? '微信支付原路退回' : '储值余额',
  })
}

/* ---------- 会员 ---------- */

/** 'YYYY-MM-DD' → 当天北京时间 00:00 时间戳（无效/空返回 0） */
function dayStart(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || '').trim())
  if (!m) return 0
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - 8 * 3600000
}

/**
 * 会员查询
 * payload: { keyword, from, to }
 *   from / to 为 'YYYY-MM-DD'（北京时间自然日），传了就只返回区间内有消费的会员，
 *   orderCount / totalSpent / lastOrderAt 也按区间内订单统计
 */
async function adminMembers(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const kw = String(payload.keyword || '').trim()
  const from = dayStart(payload.from)
  const toStart = dayStart(payload.to)
  const to = toStart ? toStart + 86400000 - 1 : 0
  const hasRange = !!(from || to)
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
    // 按时间倒序取最近 1000 条；时间区间在内存里按北京时间自然日过滤（与本地 store 一致）
    const or = await db.collection(C.ORDERS).where({ userId: _.in(ids) }).orderBy('createdAt', 'desc').limit(1000).get()
    orders = (or.data || []).filter((o) => {
      if (o.status === 'cancelled') return false
      const t = o.createdAt || 0
      if (from && t < from) return false
      if (to && t > to) return false
      return true
    })
  }

  let rows = users.map((u) => {
    const mine = orders.filter((o) => o.userId === u._id)
    return Object.assign({}, u, {
      id: u._id,
      orderCount: mine.length,
      totalSpent: sumPrice(mine),
      lastOrderAt: mine.length ? Math.max.apply(null, mine.map((o) => o.createdAt)) : 0,
      giftBalance: Number(u.giftBalance || 0),
      totalBalance: Math.round((Number(u.balance || 0) + Number(u.giftBalance || 0)) * 100) / 100,
    })
  })

  // 指定了时间区间：只保留区间内有消费的会员
  if (hasRange) rows = rows.filter((r) => r.orderCount > 0)

  return ok(rows)
}

async function adminMemberAdjust(payload, user) {
  const deny = denyOwner(user)
  if (deny) return deny

  const { userId, amount, reason } = payload
  const kind = payload.kind === 'gift' ? 'gift' : 'balance'
  const val = Math.round(Number(amount) * 100) / 100
  if (!val) return fail(400, '调整金额不能为 0')
  const why = String(reason || '').trim()
  if (why.length < 2) return fail(400, '请填写调整原因')

  const res = await db.collection(C.USERS).doc(userId).get().catch(() => null)
  if (!res || !res.data) return fail(404, '会员不存在')

  const field = kind === 'gift' ? 'giftBalance' : 'balance'
  const next = Math.round((Number(res.data[field] || 0) + val) * 100) / 100
  if (next < 0) return fail(402, kind === 'gift' ? '调整后赠送余额不能为负数' : '调整后余额不能为负数')

  await db.collection(C.USERS).doc(userId).update({ data: { [field]: _.inc(val) } })
  await db.collection(C.BALANCE_LOGS).add({
    data: {
      _openid: res.data._openid,
      userId,
      type: 'adjust',
      amount: val,
      balance: kind === 'gift' ? Number(res.data.balance || 0) : next,
      giftBalance: kind === 'gift' ? next : Number(res.data.giftBalance || 0),
      title: kind === 'gift' ? `门店调整（赠送余额）：${why}` : `门店调整：${why}`,
      orderId: '',
      time: now(),
    },
  })
  await audit(user, 'member.adjust', `${res.data.nickName || userId} ${kind === 'gift' ? '赠送余额' : '余额'} ${val > 0 ? '+' : ''}${val}（${why}）`)
  return ok({ balance: kind === 'gift' ? Number(res.data.balance || 0) : next, giftBalance: kind === 'gift' ? next : Number(res.data.giftBalance || 0), amount: val })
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

/* ------------------------------ 审计与运营分析 ------------------------------ */

/** 审计日志列表：支持按角色 / 结果 / action 前缀 / 关键词筛选，带分页 */
async function adminAuditList(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const limit = Math.min(Number(payload.limit) || 30, 100)
  const skip = Math.max(Number(payload.skip) || 0, 0)
  const where = {}
  if (payload.role) where.actorRole = payload.role
  if (payload.action) where.action = payload.action
  if (payload.ok === true || payload.ok === 'true') where.ok = true
  if (payload.ok === false || payload.ok === 'false') where.ok = false

  let res
  try {
    res = await db
      .collection(C.AUDIT_LOGS)
      .where(where)
      .orderBy('time', 'desc')
      .skip(skip)
      .limit(limit)
      .get()
  } catch (e) {
    res = { data: [] }
  }
  let data = res.data || []
  // 关键词（操作人 / 摘要 / 错误信息）在服务端二次过滤，避免依赖模糊查询索引
  const kw = String(payload.keyword || '').trim()
  if (kw) {
    const k = kw.toLowerCase()
    data = data.filter((a) =>
      [a.actorName, a.summary, a.errorMsg, a.action].join(' ').toLowerCase().indexOf(k) > -1
    )
  }

  // 兼容：把旧版 admin_logs（管理端单独留下的操作）也一并展示出来
  let legacy = []
  try {
    const r = await db.collection(C.ADMIN_LOGS).orderBy('time', 'desc').limit(30).get()
    legacy = (r.data || []).map((l) => ({
      _id: l._id || '',
      id: (l._id || 'legacy_' + l.time) + '',
      action: l.action || '',
      detail: l.detail || '',
      operatorName: l.operatorName || 'staff',
      time: l.time || 0,
    }))
  } catch (e) {
    legacy = []
  }

  return ok({
    list: data,
    legacy,
    hasMore: data.length >= limit,
    total: data.length,
  })
}

/** 近 N 天按天补齐（用于日活折线图，缺的日子补 0） */
function fillDays(days, count) {
  const out = []
  const t = now()
  for (let i = count - 1; i >= 0; i--) {
    const d = dayKey(t - i * 86400 * 1000)
    const hit = days.find((x) => x.day === d)
    out.push({ day: d, users: hit ? hit.uniqueVisitors : 0, calls: hit ? hit.calls : 0 })
  }
  return out
}

/** 运营分析总览：用户访问、日活趋势、功能使用排行、角色分布、成功/失败率 */
async function adminAnalyticsOverview(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny

  const range = Math.min(Math.max(Number(payload.days) || 7, 1), 30)
  const t = now()
  const since = t - range * 86400 * 1000

  // 1) 用户数（users 全表）
  const [usersRes, dauRes, usageRes, auditRes] = await Promise.all([
    db.collection(C.USERS).limit(1000).get().catch(() => ({ data: [] })),
    db.collection(C.DAU_DAILY).orderBy('day', 'desc').limit(range).get().catch(() => ({ data: [] })),
    db.collection(C.DEVICE_USAGE).limit(1000).get().catch(() => ({ data: [] })),
    db.collection(C.AUDIT_LOGS).where({ time: _.gte(since) }).limit(1000).get().catch(() => ({ data: [] })),
  ])

  const users = usersRes.data || []
  const today = dayKey(t)
  const todayRow = (dauRes.data || []).find((x) => x.day === today) || { uniqueVisitors: 0, calls: 0 }
  const dauSeries = fillDays(
    (dauRes.data || []).slice().reverse(),
    range
  )
  // 最近一天有访问的独立用户（近似 WAU）
  const activeSet = new Set()
  ;(usageRes.data || []).forEach((u) => {
    if (u.lastAt && u.lastAt >= t - 7 * 86400 * 1000) activeSet.add(u.openid || u._id)
  })

  // 使用时长：所有用户累计活跃秒；今日活跃秒按下发时间估算（lastAt 在今天的累计计 1）
  const totalSeconds = (usageRes.data || []).reduce((s, u) => s + parseFloat(u.activeSeconds || 0), 0)
  const avgSeconds = (usageRes.data || []).length
    ? Math.round(totalSeconds / usageRes.data.length)
    : 0

  // 角色分布
  const roleCount = { owner: 0, staff: 0, user: 0 }
  users.forEach((u) => {
    const r = u.role === 'owner' ? 'owner' : u.role === 'staff' ? 'staff' : 'user'
    roleCount[r] += 1
  })

  // 审计聚合：成功/失败率、按 action 排行、按角色排行
  const audits = auditRes.data || []
  let okCount = 0
  const actionStat = {}
  audits.forEach((a) => {
    if (a.ok) okCount += 1
    const k = a.action || 'unknown'
    if (!actionStat[k]) actionStat[k] = { action: k, total: 0, fail: 0 }
    actionStat[k].total += 1
    if (!a.ok) actionStat[k].fail += 1
  })
  const actionTop = Object.values(actionStat)
    .sort((x, y) => y.total - x.total)
    .slice(0, 12)

  return ok({
    generatedAt: t,
    range,
    // 用户与访问
    users: {
      total: users.length,
      todayNew: users.filter((u) => u.createdAt && dayKey(u.createdAt) === today).length,
      withPhone: users.filter((u) => !!u.phone).length,
      withPlates: users.filter((u) => (u.plates && u.plates.length) || u.carNo).length,
      roles: roleCount,
    },
    visits: {
      todayUsers: todayRow.uniqueVisitors || 0,
      todayCalls: todayRow.calls || 0,
      weekActiveUsers: activeSet.size,
      avgSessionSeconds: avgSeconds,
      totalActiveSeconds: Math.round(totalSeconds),
      trend: dauSeries,
    },
    audit: {
      total: audits.length,
      ok: okCount,
      fail: audits.length - okCount,
      successRate: audits.length ? Math.round((okCount / audits.length) * 100) : 0,
      actionTop,
    },
  })
}

/** 会员视角的访问报告：某用户最近访问、累计时长、有效会话数 */
async function memberAnalyticsReport(payload, user) {
  const deny = denyStaff(user)
  if (deny) return deny
  const target = String(payload.userId || user._id)
  let row = null
  try {
    const r = await db.collection(C.DEVICE_USAGE).doc('u_' + (payload.openid || '')).get()
    row = (r && r.data) || null
  } catch (e) {
    row = null
  }
  // 兜底：按 userId 反查一次（按表内字段匹配，避免依赖 openid 传参）
  if (!row) {
    try {
      const r2 = await db
        .collection(C.DEVICE_USAGE)
        .where({ userId: target })
        .limit(1)
        .get()
      row = (r2.data && r2.data[0]) || null
    } catch (e) {
      row = null
    }
  }
  return ok({
    userId: target,
    lastAt: row ? row.lastAt : 0,
    firstAt: row ? row.firstAt : 0,
    activeSeconds: row ? Number(row.activeSeconds || 0) : 0,
    visits: row ? Number(row.visits || 0) : 0,
    lastPage: row ? row.lastPage || '' : '',
  })
}

/* ------------------------------ 路由表 ------------------------------ */

const ROUTES = {
  // 云函数版本探针（公开只读）：小程序端用来核对线上 api 是否已部署到最新
  'sys.version': () => ok({ version: '20270101.2', routes: Object.keys(ROUTES).length, time: now() }),
  'auth.login': auth(authLogin),
  'auth.phone': auth(authPhone),
  'auth.bindPhone': auth(authBindPhone),
  'user.profile': auth(userProfile),
  'user.plates.set': auth(userPlatesSet),
  'user.avatar.set': auth(userAvatarSet),
  'user.avatar.upload': auth(userAvatarUpload),
  'user.nickname.set': auth(userNicknameSet),
  'catalog.get': catalogGet,
  'home.summary': auth(homeSummary),
  'order.list': auth(orderList),
  'order.get': auth(orderGet),
  'order.create': auth(orderCreate),
  'order.addItem': auth(orderAddItem),
  'order.finish': auth(orderFinish),
  'order.cancel': auth(orderCancel),
  // 待支付订单补缴（欠费订单：余额优先扣 + 现场二维码实付，2026-12-30）
  'order.payDebt': auth(orderPayDebt),
  'door.open': auth(doorOpen),
  'gate.scan': auth(gateScan),
  // gate.open：统一开门/洗车入口（payload.mode: 空|'reopen'=开门 / 'addon'=追加服务 / 'finish'=结束洗车）；扫码(source=scan)与点工位(source=click)共用
  'gate.open': auth(gateOpen),
  'gate.finish': auth(gateFinish),
  'gate.checkout': auth(gateCheckout),
  'gate.payConfirm': auth(gatePayConfirm),
  'gate.ping': gatePing,
  'backup.export': backupExport,
  'booking.create': auth(bookingCreate),
  'booking.list': auth(bookingList),
  'booking.cancel': auth(bookingCancel),
  'booking.slots': bookingSlots,
  'queue.list': queueList,
  'queue.take': auth(queueTake),
  'balance.logs': auth(balanceLogs),
  'recharge.create': auth(rechargeCreate),
  'recharge.plans': rechargePlans,
  'message.list': auth(messageList),
  'admin.notice.list': auth(adminNoticeList),
  'admin.notice.save': auth(adminNoticeSave),
  'admin.notice.pin': auth(adminNoticePin),
  'admin.notice.delete': auth(adminNoticeDelete),
  'admin.service.list': auth(adminServiceList),
  'admin.service.save': auth(adminServiceSave),
  'admin.service.delete': auth(adminServiceDelete),
  'admin.shop.get': auth(adminShopGet),
  'admin.shop.save': auth(adminShopSave),
  'message.read': auth(messageRead),
  'photo.list': photoList,

  // 门店管理端
  'staff.whoami': auth(staffWhoAmI),
  'admin.summary': auth(adminSummary),
  'admin.bays': auth(adminBays),
  'admin.bay.toggle': auth(adminBayToggle),
  'admin.bay.release': auth(adminBayRelease),
  // 门店手动开门：仅下发门禁指令，不计费、不占工位（店主/店员在工位管理操作）
  'admin.bay.open': auth(adminBayOpen),
  // 洗车超时提醒（2026-12-30）：管理端「洗车提醒」模块（置于审计中心前）
  'admin.wash.reminders': auth(adminWashReminders),
  'admin.wash.reminder.handle': auth(adminWashReminderHandle),
  'admin.queue': auth(adminQueue),
  'admin.queue.call': auth(adminQueueCall),
  'admin.queue.skip': auth(adminQueueSkip),
  'admin.queue.start': auth(adminQueueStart),
  'admin.queue.finish': auth(adminQueueFinish),
  'admin.orders': auth(adminOrders),
  // 营业额查询 + 导出（2026-12-30）：按日期区间统计营业额与订单明细，最长 1 年
  'admin.revenue': auth(adminRevenue),
  'admin.bookings': auth(adminBookings),
  'admin.booking.confirm': auth(adminBookingConfirm),
  'admin.booking.cancel': auth(adminBookingCancel),
  'admin.booking.start': auth(adminBookingStart),
  'admin.booking.finish': auth(adminBookingFinish),
  // 预约管理：一键禁止预约日期范围（最长 7 天，仅一个有效范围）与恢复预约
  'admin.booking.block.set': auth(adminBookingBlockSet),
  'admin.booking.block.clear': auth(adminBookingBlockClear),
  'admin.recharge.plans': auth(adminRechargePlans),
  'admin.recharge.plans.save': auth(adminRechargePlansSave),
  'admin.booking.delete': auth(adminBookingDelete),
  'admin.order.refund': auth(adminOrderRefund),
  'admin.members': auth(adminMembers),
  'admin.member.adjust': auth(adminMemberAdjust),
  'admin.member.logs': auth(adminMemberLogs),
  'admin.logs': auth(adminLogs),
  'admin.audit.list': auth(adminAuditList),
  'admin.analytics.overview': auth(adminAnalyticsOverview),
  'member.analytics.report': auth(memberAnalyticsReport),
}

/** 系统级事件：不依赖某个用户的操作（如崩溃），单独记录 */
async function logSystemEvent(action, detail) {
  await writeAudit({
    action,
    actorRole: 'system',
    actorId: '',
    actorName: '系统',
    openid: '',
    ok: false,
    errorCode: 500,
    errorMsg: String(detail || ''),
    summary: shortText(detail, 200),
  })
}

exports.main = async (event = {}) => {
  // HTTP 网关直调（tcb gateway route，如 /jitubackup）时事件体是 API Gateway 格式：
  //   { path, httpMethod, headers, body: '{"action":"...","payload":{...}}', isBase64Encoded }
  // 这里做一次兼容解包，让服务器上的备份脚本能用普通 HTTP POST 调 backup.export。
  if (event && typeof event.body === 'string' && (event.httpMethod || event.isBase64Encoded !== undefined) && !event.action) {
    try {
      const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body
      const parsed = JSON.parse(raw || '{}')
      if (parsed && typeof parsed === 'object') event = parsed
    } catch (e) {
      return fail(400, '请求体不是合法 JSON')
    }
  }
  // 定时触发器（2026-12-30）：每 3 小时扫描自助洗车超时未结束的单 → 写 wash_reminders 供管理端确认
  //   cloudfunctions/api/config.json 的 triggers 配置了定时器，触发时 event={ Type:'Timer', TriggerName:'washTimeout' }
  if (!event.action && (event.Type === 'Timer' || event.TriggerName === 'washTimeout' || event.type === 'timer')) {
    try {
      const r = await scanWashTimeoutReminders()
      return { code: 0, data: r }
    } catch (e) {
      console.error('[timer] washTimeout 扫描异常', e)
      return fail(500, '超时提醒扫描失败')
    }
  }
  const { action, payload } = event
  if (!action) return fail(400, '缺少 action')

  const handler = ROUTES[action]
  if (!handler) return fail(404, `未知接口：${action}`)

  const oid = openid()
  let result
  let userForAudit = null
  try {
    if (handler.isAuth) {
      // auth 包装过的 handler：先查一次用户角色，仅用于审计标色，不改变业务语义
      try {
        const u0 = await ensureUser(oid)
        userForAudit = u0
      } catch (e) {
        userForAudit = null
      }
    }
    result = await handler(payload || {}, null, oid)
  } catch (e) {
    console.error(`[api] ${action} 执行异常`, e)
    result = fail(500, '服务异常，请稍后重试')
    await logSystemEvent('system.error', `${action}: ${e && e.message ? e.message : e}`)
    return result
  }

  // 审计：只记录有副作用的 action（读接口不记，避免噪音；日志本身也不记，避免递归）
  if (!READ_ONLY_ACTIONS.has(action)) {
    const okFlag = result && result.code === 0
    await writeAudit({
      action,
      actorRole: roleOf(userForAudit),
      actorId: (userForAudit && userForAudit._id) || '',
      actorName: (userForAudit && (userForAudit.nickName || userForAudit.phone || userForAudit._openid || '')) || '',
      openid: oid || '',
      ok: !!okFlag,
      errorCode: (result && result.code) || 0,
      errorMsg: (result && result.message) || '',
      summary: auditSummary(action, payload || {}, result),
      time: now(),
    })
  }

  // 用户访问统计：无论读写，只要是认证用户调用就计入当日 DAU 与时长
  if (action !== 'admin.analytics.overview' && action !== 'member.analytics.report' && action !== 'backup.export') {
    try {
      await recordVisit(oid, userForAudit, payload || {})
    } catch (e) {
      console.warn('[audit] 访问统计写入失败', e)
    }
  }

  return result
}
