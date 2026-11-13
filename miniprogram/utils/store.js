/**
 * 本机存储实现（local 数据源）
 *
 * ⚠️ 定位说明：这一层用于「零配置跑通全流程」——不需要 AppID、不需要云开发环境，
 * 导入开发者工具即可点完下单/开门/充值/预约/核销。它的数据只在本机 storage，
 * 多人协作、跨设备同步必须切到 cloud 数据源（见 utils/db.js）。
 *
 * 所有写操作都遵循「先校验再落库」，返回值与云函数保持一致的结构，
 * 这样页面代码在两种数据源之间切换时无需改动。
 */

const KEY = 'jingjie_db_v1'

/* ---------------------------- 基础读写 ---------------------------- */

function now() {
  return Date.now()
}

/**
 * 读取整库。首次调用时自动播种演示数据。
 */
function read() {
  let db = wx.getStorageSync(KEY)
  if (!db || !db.version) {
    db = seed()
    wx.setStorageSync(KEY, db)
  }
  return db
}

function write(db) {
  db.updatedAt = now()
  wx.setStorageSync(KEY, db)
  return db
}

/** 深拷贝，避免页面拿到库内对象后直接改到库里 */
function clone(v) {
  return JSON.parse(JSON.stringify(v))
}

function ok(data) {
  return data
}

function fail(code, message) {
  const err = new Error(message)
  err.code = code
  throw err
}

/* ---------------------------- 播种数据 ---------------------------- */

function seed() {
  const t = now()
  return {
    version: 1,
    createdAt: t,
    updatedAt: t,
    shop: {
      id: 'shop_cd_01',
      name: '净界自助洗车',
      branch: '城东旗舰店',
      address: '📌 门店详细地址待配置（在 utils/store.js 的 shop 中修改）',
      hours: '08:00 - 21:00',
      phone: '',
      latitude: null,
      longitude: null,
      bays: 4,
      notice: '首次到店请在「我的 - 登录」绑定车牌，开门更顺畅',
      notices: [
        { id: 'n1', type: 'notice', title: '冬季洗车提醒', content: '室外温度低于 0℃ 时，请勿使用高压水枪冲洗车门密封条，避免结冰脱落。', time: t - 3600 * 1000 * 5, read: false },
        { id: 'n2', type: 'activity', title: '储值 500 送 80', content: '活动截止至本月末，赠送金额即时到账，不可提现、不可开票。', time: t - 3600 * 1000 * 26, read: false },
        { id: 'n3', type: 'system', title: '洗车机维护通知', content: '2 号自助工位将于本周四 09:00-11:00 例行保养，期间暂停使用。', time: t - 3600 * 1000 * 50, read: true },
      ],
    },
    bays: [
      { id: 'bay_1', name: '1 号自助工位', type: 'self', status: 'idle', orderId: null },
      { id: 'bay_2', name: '2 号自助工位', type: 'self', status: 'busy', orderId: 'JJDEMO0001' },
      { id: 'bay_3', name: '3 号人工工位', type: 'manual', status: 'idle', orderId: null },
      { id: 'bay_4', name: '4 号人工工位', type: 'manual', status: 'busy', orderId: null },
    ],
    services: [
      {
        id: 'svc_self',
        name: '自助精洗',
        category: 'self',
        price: 12,
        unit: '15 分钟',
        duration: 15,
        desc: '高压水枪 + 泡沫 + 吸尘，自己动手最划算',
        features: ['高压水枪', '泡沫枪', '车载吸尘器'],
        tags: ['热门'],
        status: 'on',
      },
      {
        id: 'svc_self_plus',
        name: '自助精洗（加时）',
        category: 'self',
        price: 18,
        unit: '25 分钟',
        duration: 25,
        desc: '在 15 分钟基础上增加 10 分钟，适合 SUV / 商务车',
        features: ['高压水枪', '泡沫枪', '车载吸尘器', '加时 10 分钟'],
        tags: [],
        status: 'on',
      },
      {
        id: 'svc_manual_basic',
        name: '人工普洗',
        category: 'manual',
        price: 39,
        unit: '次',
        duration: 40,
        desc: '内外精洗，师傅全程操作，洗完直接开走',
        features: ['车身清洗', '轮毂清洁', '内饰吸尘', '玻璃擦拭'],
        tags: [],
        status: 'on',
      },
      {
        id: 'svc_manual_wax',
        name: '人工普洗 + 打蜡',
        category: 'manual',
        price: 89,
        unit: '次',
        duration: 60,
        desc: '含普洗全部项目，附赠车身上蜡养护',
        features: ['车身清洗', '轮毂清洁', '内饰吸尘', '玻璃擦拭', '车身上蜡'],
        tags: ['推荐'],
        status: 'on',
      },
      {
        id: 'svc_interior',
        name: '内饰深度清洁',
        category: 'manual',
        price: 129,
        unit: '次',
        duration: 90,
        desc: '座椅、地毯、顶棚深度清洗，除味养护',
        features: ['座椅清洗', '地毯清洗', '顶棚清洁', '除味杀菌'],
        tags: [],
        status: 'on',
      },
    ],
    users: {
      u_demo_001: {
        id: 'u_demo_001',
        nickName: '访客',
        avatarUrl: '',
        phone: '',
        carNo: '',
        balance: 168.5,
        isMember: false,
        createdAt: t - 86400000 * 30,
      },
    },
    orders: [
      {
        id: 'JJDEMO0001',
        userId: 'u_demo_001',
        serviceId: 'svc_self',
        serviceName: '自助精洗',
        price: 12,
        bayId: 'bay_2',
        bayName: '2 号自助工位',
        carNo: '苏A·8D6K2',
        payMethod: 'balance',
        status: 'in_progress',
        createdAt: t - 1000 * 60 * 12,
        startedAt: t - 1000 * 60 * 10,
        duration: 15,
        photos: [],
      },
      {
        id: 'JJDEMO0002',
        userId: 'u_demo_001',
        serviceId: 'svc_manual_basic',
        serviceName: '人工普洗',
        price: 39,
        bayId: 'bay_3',
        bayName: '3 号人工工位',
        carNo: '苏A·8D6K2',
        payMethod: 'balance',
        status: 'done',
        createdAt: t - 86400000 * 3,
        startedAt: t - 86400000 * 3,
        finishedAt: t - 86400000 * 3 + 1000 * 60 * 45,
        duration: 40,
        photos: [],
      },
      {
        id: 'JJDEMO0003',
        userId: 'u_demo_001',
        serviceId: 'svc_manual_wax',
        serviceName: '人工普洗 + 打蜡',
        price: 89,
        bayId: 'bay_4',
        bayName: '4 号人工工位',
        carNo: '苏A·8D6K2',
        payMethod: 'balance',
        status: 'done',
        createdAt: t - 86400000 * 12,
        startedAt: t - 86400000 * 12,
        finishedAt: t - 86400000 * 12 + 1000 * 60 * 65,
        duration: 60,
        photos: [],
      },
    ],
    balanceLogs: [
      { id: 'bl1', userId: 'u_demo_001', type: 'recharge', amount: 200, balance: 248.5, title: '储值充值', time: t - 86400000 * 12, orderId: '' },
      { id: 'bl2', userId: 'u_demo_001', type: 'consume', amount: -89, balance: 159.5, title: '人工普洗 + 打蜡', time: t - 86400000 * 12 + 1000 * 60 * 65, orderId: 'JJDEMO0003' },
      { id: 'bl3', userId: 'u_demo_001', type: 'consume', amount: -39, balance: 120.5, title: '人工普洗', time: t - 86400000 * 3 + 1000 * 60 * 45, orderId: 'JJDEMO0002' },
      { id: 'bl4', userId: 'u_demo_001', type: 'refund', amount: 60, balance: 180.5, title: '订单退款', time: t - 86400000 * 2, orderId: '' },
      { id: 'bl5', userId: 'u_demo_001', type: 'consume', amount: -12, balance: 168.5, title: '自助精洗', time: t - 1000 * 60 * 12, orderId: 'JJDEMO0001' },
    ],
    bookings: [
      {
        id: 'bk1',
        userId: 'u_demo_001',
        serviceId: 'svc_manual_wax',
        serviceName: '人工普洗 + 打蜡',
        bayId: 'bay_4',
        bayName: '4 号人工工位',
        date: '明天',
        time: '10:00',
        carNo: '苏A·8D6K2',
        remark: '车内有点脏，麻烦多吸一下',
        status: 'confirmed',
        createdAt: t - 1000 * 60 * 60 * 3,
      },
    ],
    queue: [
      { id: 'q1', userId: 'u_other_1', no: 'A003', carNo: '苏A·K92L1', status: 'waiting', createdAt: t - 1000 * 60 * 8 },
      { id: 'q2', userId: 'u_demo_001', no: 'A004', carNo: '苏A·8D6K2', status: 'waiting', createdAt: t - 1000 * 60 * 3 },
    ],
    queueSeq: 4,
    doorLogs: [
      { id: 'd1', userId: 'u_demo_001', orderId: 'JJDEMO0001', bayId: 'bay_2', code: '3681', time: t - 1000 * 60 * 10 },
    ],
    photos: [
      { id: 'p1', title: '2 号工位 · 高压水枪', thumb: '', desc: '设备每周保养' },
      { id: 'p2', title: '3 号人工工位', thumb: '', desc: '师傅两人一班' },
      { id: 'p3', title: '休息区', thumb: '', desc: '免费茶水 + 充电' },
    ],
  }
}

/* ---------------------------- 门店与服务 ---------------------------- */

function getShop() {
  return clone(read().shop)
}

function getServices() {
  return clone(read().services.filter((s) => s.status === 'on'))
}

function getBays() {
  return clone(read().bays)
}

function getNotices() {
  const db = read()
  return clone(db.shop.notices || [])
}

/* ---------------------------- 用户与余额 ---------------------------- */

function getUser(userId) {
  const db = read()
  return db.users[userId] || null
}

function getBalance(userId) {
  const u = getUser(userId)
  return u ? Number(u.balance || 0) : 0
}

function upsertUser(user) {
  const db = read()
  const old = db.users[user.id] || { balance: 0, createdAt: now() }
  db.users[user.id] = Object.assign({}, old, user)
  write(db)
  return clone(db.users[user.id])
}

/** 余额变动并落流水，amount 为负数表示扣款 */
function changeBalance(userId, amount, title, orderId) {
  const db = read()
  const u = db.users[userId]
  if (!u) fail('USER_NOT_FOUND', '用户不存在')
  const next = Math.round((Number(u.balance) + amount) * 100) / 100
  if (next < 0) fail('BALANCE_NOT_ENOUGH', '储值余额不足')
  u.balance = next
  db.balanceLogs.unshift({
    id: 'bl' + now() + Math.floor(Math.random() * 1000),
    userId,
    type: amount >= 0 ? 'recharge' : 'consume',
    amount,
    balance: next,
    title,
    time: now(),
    orderId: orderId || '',
  })
  write(db)
  return next
}

function getBalanceLogs(userId) {
  return clone(read().balanceLogs.filter((l) => l.userId === userId))
}

/* ---------------------------- 订单 ---------------------------- */

function getOrders(userId) {
  const db = read()
  return db.orders
    .filter((o) => o.userId === userId)
    .sort((a, b) => b.createdAt - a.createdAt)
}

function getOrder(orderId) {
  const db = read()
  const o = db.orders.find((x) => x.id === orderId)
  return o ? clone(o) : null
}

/**
 * 创建订单
 * 校验链：服务存在 → 工位可用 → 余额充足（储值支付）→ 扣款 → 占用工位 → 落单
 */
function createOrder(p) {
  const db = read()
  const service = db.services.find((s) => s.id === p.serviceId)
  if (!service) fail('SERVICE_NOT_FOUND', '服务项目不存在或已下架')

  const bay = db.bays.find((b) => b.id === p.bayId)
  if (!bay) fail('BAY_NOT_FOUND', '工位不存在')
  if (bay.status !== 'idle') fail('BAY_BUSY', '该工位正在使用中，请换一个或稍后再试')

  const user = db.users[p.userId]
  if (!user) fail('USER_NOT_FOUND', '请先登录')

  const payMethod = p.payMethod || 'balance'
  if (payMethod === 'balance' && Number(user.balance) < service.price) {
    fail('BALANCE_NOT_ENOUGH', `储值余额不足，还需充值 ¥${(service.price - user.balance).toFixed(2)}`)
  }

  const orderId = p.orderId || 'JJ' + now() + Math.floor(Math.random() * 1000)

  // 储值支付：先扣款（changeBalance 内部会再次校验余额）
  if (payMethod === 'balance') {
    changeBalance(p.userId, -service.price, service.name, orderId)
  }

  // 重新读取，确保拿到扣款后的库
  const db2 = read()
  const bay2 = db2.bays.find((b) => b.id === p.bayId)
  bay2.status = 'busy'
  bay2.orderId = orderId

  const order = {
    id: orderId,
    userId: p.userId,
    serviceId: service.id,
    serviceName: service.name,
    price: service.price,
    bayId: bay.id,
    bayName: bay.name,
    carNo: p.carNo || db2.users[p.userId].carNo || '',
    payMethod,
    status: payMethod === 'balance' ? 'paid' : 'unpaid',
    createdAt: now(),
    startedAt: null,
    finishedAt: null,
    duration: service.duration,
    photos: [],
  }
  db2.orders.unshift(order)
  write(db2)
  return clone(order)
}

function finishOrder(orderId) {
  const db = read()
  const order = db.orders.find((o) => o.id === orderId)
  if (!order) fail('ORDER_NOT_FOUND', '订单不存在')
  if (order.status === 'done') return clone(order)

  order.status = 'done'
  order.finishedAt = order.finishedAt || now()

  const bay = db.bays.find((b) => b.orderId === orderId)
  if (bay) {
    bay.status = 'idle'
    bay.orderId = null
  }
  write(db)
  return clone(order)
}

function cancelOrder(orderId, reason) {
  const db = read()
  const order = db.orders.find((o) => o.id === orderId)
  if (!order) fail('ORDER_NOT_FOUND', '订单不存在')
  if (order.status === 'done') fail('ORDER_FINISHED', '已完成的订单不能取消')
  if (order.status === 'cancelled') return clone(order)

  const wasPaid = order.status === 'paid' || order.status === 'in_progress'
  order.status = 'cancelled'
  order.cancelReason = reason || '用户取消'
  order.cancelledAt = now()

  const bay = db.bays.find((b) => b.orderId === orderId)
  if (bay) {
    bay.status = 'idle'
    bay.orderId = null
  }
  write(db)

  // 已支付的走原路退回储值
  if (wasPaid && order.payMethod === 'balance') {
    changeBalance(order.userId, order.price, `订单退款 · ${order.serviceName}`, orderId)
  }
  return clone(getOrder(orderId))
}

/* ---------------------------- 开门 ---------------------------- */

/**
 * 开门指令
 * 真实场景应调用云函数 → 物联网平台下发开闸指令；此处生成 4 位口令用于本地演示，
 * 并在订单上记录开场时间，洗车倒计时以 startedAt 为基准。
 */
function openDoor(p) {
  const db = read()
  const order = db.orders.find((o) => o.id === p.orderId)
  if (!order) fail('ORDER_NOT_FOUND', '订单不存在')
  if (order.status !== 'paid' && order.status !== 'in_progress') {
    fail('ORDER_STATUS_INVALID', '该订单当前不可开门，请先完成支付')
  }

  const code = String(Math.floor(Math.random() * 9000) + 1000)
  order.status = 'in_progress'
  order.startedAt = order.startedAt || now()

  const log = {
    id: 'd' + now(),
    userId: order.userId,
    orderId: order.id,
    bayId: order.bayId,
    code,
    time: now(),
  }
  db.doorLogs.unshift(log)
  write(db)

  return {
    code,
    openAt: log.time,
    bayName: order.bayName,
    expiresIn: 30,
    // 真实设备接入后，这里返回设备指令流水号，供前端轮询开门结果
    deviceTraceId: '',
  }
}

/* ---------------------------- 预约 ---------------------------- */

function createBooking(p) {
  const db = read()
  const service = db.services.find((s) => s.id === p.serviceId)
  if (!service) fail('SERVICE_NOT_FOUND', '服务项目不存在')

  const booking = {
    id: 'bk' + now(),
    userId: p.userId,
    serviceId: service.id,
    serviceName: service.name,
    bayId: p.bayId || '',
    bayName: p.bayName || '门店安排',
    date: p.date,
    time: p.time,
    carNo: p.carNo || '',
    remark: p.remark || '',
    status: 'confirmed',
    createdAt: now(),
  }
  db.bookings.unshift(booking)
  write(db)
  return clone(booking)
}

function getBookings(userId) {
  const db = read()
  return clone(db.bookings.filter((b) => b.userId === userId).sort((a, b) => b.createdAt - a.createdAt))
}

function cancelBooking(bookingId) {
  const db = read()
  const b = db.bookings.find((x) => x.id === bookingId)
  if (!b) fail('BOOKING_NOT_FOUND', '预约不存在')
  b.status = 'cancelled'
  b.cancelledAt = now()
  write(db)
  return clone(b)
}

/* ---------------------------- 排队 ---------------------------- */

function getQueue() {
  const db = read()
  return clone({
    waiting: db.queue.filter((q) => q.status === 'waiting'),
    current: db.queue.find((q) => q.status === 'serving') || null,
  })
}

function takeQueueNumber(userId) {
  const db = read()
  const exist = db.queue.find((q) => q.userId === userId && q.status === 'waiting')
  if (exist) fail('QUEUE_EXISTS', `你已在队列中，号码 ${exist.no}`)

  db.queueSeq = (db.queueSeq || 0) + 1
  const item = {
    id: 'q' + now(),
    userId,
    no: 'A' + String(db.queueSeq).padStart(3, '0'),
    carNo: (db.users[userId] && db.users[userId].carNo) || '',
    status: 'waiting',
    createdAt: now(),
  }
  db.queue.push(item)
  write(db)
  return clone(item)
}

/* ---------------------------- 充值 ---------------------------- */

/**
 * 本地模式充值：直接加余额。
 * ⚠️ 生产环境绝不允许前端直接加余额——必须走微信支付 + 服务端回调校验金额。
 */
function recharge(p) {
  const amount = Number(p.amount)
  if (!amount || amount <= 0) fail('AMOUNT_INVALID', '充值金额不合法')
  const gift = getGift(amount)
  const total = amount + gift

  const db = read()
  db.users[p.userId].balance = Math.round((Number(db.users[p.userId].balance) + total) * 100) / 100
  db.balanceLogs.unshift({
    id: 'bl' + now(),
    userId: p.userId,
    type: 'recharge',
    amount: total,
    balance: db.users[p.userId].balance,
    title: gift > 0 ? `储值充值 ¥${amount}（赠送 ¥${gift}）` : `储值充值 ¥${amount}`,
    time: now(),
    orderId: '',
  })
  write(db)
  return {
    amount,
    gift,
    balance: db.users[p.userId].balance,
  }
}

/** 充值赠送规则：500 送 80，1000 送 200，2000 送 500 */
function getGift(amount) {
  if (amount >= 2000) return 500
  if (amount >= 1000) return 200
  if (amount >= 500) return 80
  return 0
}

/* ---------------------------- 员工核销 ---------------------------- */

function verifyPickupCode(code) {
  const db = read()
  for (const log of db.doorLogs) {
    if (log.code === code) {
      const order = db.orders.find((o) => o.id === log.orderId)
      if (order) {
        return {
          ok: true,
          order: clone(order),
          doorLog: clone(log),
        }
      }
    }
  }
  return { ok: false, order: null, doorLog: null }
}

/* ---------------------------- 消息 ---------------------------- */

function getMessages(userId) {
  const db = read()
  return clone(
    (db.shop.notices || [])
      .slice()
      .sort((a, b) => b.time - a.time)
  )
}

function markMessagesRead() {
  const db = read()
  ;(db.shop.notices || []).forEach((n) => {
    n.read = true
  })
  write(db)
  return true
}

/* ---------------------------- 照片墙 ---------------------------- */

function getPhotos() {
  return clone(read().photos || [])
}

/* ---------------------------- 调试工具 ---------------------------- */

/** 一键重置演示数据（「我的 - 设置」里可调用） */
function reset() {
  wx.removeStorageSync(KEY)
  return read()
}

module.exports = {
  read,
  write,
  reset,
  getShop,
  getServices,
  getBays,
  getNotices,
  getUser,
  getBalance,
  upsertUser,
  changeBalance,
  getBalanceLogs,
  getOrders,
  getOrder,
  createOrder,
  finishOrder,
  cancelOrder,
  openDoor,
  createBooking,
  getBookings,
  cancelBooking,
  getQueue,
  takeQueueNumber,
  recharge,
  getGift,
  verifyPickupCode,
  getMessages,
  markMessagesRead,
  getPhotos,
}
