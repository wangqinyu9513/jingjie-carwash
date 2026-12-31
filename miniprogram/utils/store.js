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

const util = require('./util')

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

/** 短单号生成（与云端 makeNo 完全一致）：前缀 + 8 位 36 进制时间 + 3 位随机 = 13 位（JJ… 订单号 / YY… 预约号） */
function makeNo(prefix) {
  const t = now().toString(36).toUpperCase()
  const r = Math.floor(Math.random() * 46656)
    .toString(36)
    .toUpperCase()
    .padStart(3, '0')
  return `${prefix}${t}${r}`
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
      name: '塔塔车',
      branch: '',
      address: '📌 门店详细地址待配置（在 utils/store.js 的 shop 中修改）',
      hours: '08:00 - 21:00',
      phone: '13451877452',
      latitude: null,
      longitude: null,
      bays: 3,
      notice: '首次到店请在「我的 - 登录」绑定车牌，开门更顺畅',
      ticker: '本店 24 小时营业 · 充值满 200 送 20 · 洗车工具免费使用，用完请放回原处',
      feeText: '前10分钟5元，超过10分钟0.5元每分钟计费',
      rechargePlans: [
        { amount: 100, gift: 0 },
        { amount: 200, gift: 0 },
        { amount: 300, gift: 0 },
        { amount: 500, gift: 80 },
        { amount: 1000, gift: 200 },
        { amount: 2000, gift: 500 },
      ],
      notices: [
        { id: 'n1', type: 'notice', title: '冬季洗车提醒', content: '室外温度低于 0℃ 时，请勿使用高压水枪冲洗车门密封条，避免结冰脱落。', time: t - 3600 * 1000 * 5, read: false },
        { id: 'n2', type: 'activity', title: '储值 500 送 80', content: '活动截止至本月末，赠送金额即时到账，不可提现、不可开票。', time: t - 3600 * 1000 * 26, read: false },
        { id: 'n3', type: 'system', title: '洗车机维护通知', content: '2号工位将于本周四 09:00-11:00 例行保养，期间暂停使用。', time: t - 3600 * 1000 * 50, read: true },
      ],
    },
    bays: [
      { id: 'bay_1', name: '1号工位', type: 'self', status: 'idle', orderId: null, gateId: '1', occupiedBy: null, startedAt: null, lastOpenAt: null, lastOpenBy: null },
      { id: 'bay_2', name: '2号工位', type: 'self', status: 'busy', orderId: 'JJDEMO0001', gateId: '2', occupiedBy: null, startedAt: null, lastOpenAt: null, lastOpenBy: null },
      { id: 'bay_3', name: '3号工位', type: 'manual', status: 'idle', orderId: null, gateId: '3', occupiedBy: null, startedAt: null, lastOpenAt: null, lastOpenBy: null },
    ],
    services: [
      {
        id: 'svc_self',
        name: '自助精洗',
        category: 'car',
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
        category: 'car',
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
        category: 'car',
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
        category: 'car',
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
        category: 'car',
        price: 129,
        unit: '次',
        duration: 90,
        desc: '座椅、地毯、顶棚深度清洗，除味养护',
        features: ['座椅清洗', '地毯清洗', '顶棚清洁', '除味杀菌'],
        tags: [],
        status: 'on',
      },
      {
        id: 'svc_moto_self',
        name: '摩托车自助精洗',
        category: 'moto',
        price: 15,
        unit: '15 分钟',
        duration: 15,
        desc: '摩托车工位高压水枪 + 泡沫，自己动手冲干净',
        features: ['高压水枪', '泡沫枪', '毛巾擦干'],
        tags: [],
        status: 'on',
      },
      {
        id: 'svc_moto_manual',
        name: '摩托车人工精洗',
        category: 'moto',
        price: 35,
        unit: '次',
        duration: 25,
        desc: '师傅手工清洗车身、轮毂与链条，擦干交付',
        features: ['车身清洗', '轮毂清洁', '链条清洁', '毛巾擦干'],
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
        plates: [],
        balance: 168.5,
        giftBalance: 0,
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
        bayName: '2号工位',
        carNo: '苏A·8D6K2',
        payMethod: 'balance',
        status: 'in_progress',
        // 固定为「今天 00:00 之后」：原先用 now-12 分钟，跨天后「今日营业额」断言会挂
        createdAt: new Date(new Date().setHours(0, 0, 0, 0)).getTime() + 60000,
        startedAt: new Date(new Date().setHours(0, 0, 0, 0)).getTime() + 180000,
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
        bayName: '3号工位',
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
        bayId: 'bay_3',
        bayName: '3号工位',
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
      { id: 'bl5', userId: 'u_demo_001', type: 'consume', amount: -12, balance: 168.5, title: '自助精洗', time: new Date(new Date().setHours(0, 0, 0, 0)).getTime() + 60000, orderId: 'JJDEMO0001' },
    ],
    bookings: [
      {
        id: 'bk1',
        no: 'YYDEMO0000001',
        userId: 'u_demo_001',
        serviceId: 'svc_manual_wax',
        serviceName: '人工普洗 + 打蜡',
        bayId: 'bay_3',
        bayName: '3号工位',
        date: dayKeyToday(t + 86400000),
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
      { id: 'd1', userId: 'u_demo_001', orderId: 'JJDEMO0001', bayId: 'bay_2', code: '3681', time: new Date(new Date().setHours(0, 0, 0, 0)).getTime() + 180000 },
    ],
    photos: [
      { id: 'p1', title: '2号工位 · 高压水枪', thumb: '', desc: '设备每周保养' },
      { id: 'p2', title: '3号工位', thumb: '', desc: '师傅两人一班' },
      { id: 'p3', title: '休息区', thumb: '', desc: '免费茶水 + 充电' },
    ],
  }
}

/* ---------------------------- 门店与服务 ---------------------------- */

function getShop() {
  return clone(read().shop)
}

/** 管理端：修改门店信息（店主），字段白名单，与云端 admin.shop.save 一致 */
function saveShop(payload) {
  const db = read()
  const p = payload || {}
  const name = String(p.name || '').trim()
  if (name.length < 2 || name.length > 30) fail('VALIDATION', '门店名称需 2~30 个字')
  const numOrNull = (v) => {
    if (v === null || v === undefined || String(v).trim() === '') return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  db.shop = Object.assign({}, db.shop, {
    name,
    branch: String(p.branch || '').trim().slice(0, 30),
    hours: String(p.hours || '').trim().slice(0, 40),
    address: String(p.address || '').trim().slice(0, 80),
    phone: String(p.phone || '').trim().slice(0, 20),
    notice: String(p.notice || '').trim().slice(0, 120),
    ticker: String(p.ticker || '').trim().slice(0, 200),
    feeText: String(p.feeText || '').trim().slice(0, 80),
    latitude: numOrNull(p.latitude),
    longitude: numOrNull(p.longitude),
    locationName: String(p.locationName || '').trim().slice(0, 60),
  })
  write(db)
  return clone({ shop: db.shop })
}

function getServices() {
  // 软删除的服务只打 deleted 标记，用户侧目录不展示
  return clone(read().services.filter((s) => s.status === 'on' && !s.deleted))
}

function getBays() {
  return clone(read().bays)
}

function getNotices() {
  const db = read()
  // 置顶优先 + sort + 时间倒序，与云端 home.summary 返回顺序一致
  return sortNotices(db.shop.notices || [])
}

/* ---------------------------- 公告管理（管理端） ---------------------------- */

const NOTICE_TYPES = ['notice', 'activity', 'system']
const NOTICE_TYPE_TEXT = { notice: '公告', activity: '活动', system: '系统' }

/** 置顶优先 → sort 小在前 → 时间倒序（与云端 sortNotices 保持一致） */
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

/** 管理端：全部公告（带 id） */
function adminNoticeList() {
  const db = read()
  const list = sortNotices(db.shop.notices || []).map((n) => clone(n))
  return { list, total: list.length }
}

/* ---------------------------- 服务项目管理（本地演示） ---------------------------- */

function adminServiceList() {
  const list = clone(read().services || []).sort((a, b) => (a.sort || 0) - (b.sort || 0))
  return {
    list,
    total: list.length,
    activeCount: list.filter((s) => !s.deleted).length,
    deletedCount: list.filter((s) => !!s.deleted).length,
  }
}

/** 服务说明图文块（本地演示模式允许临时图片路径，云端严格限 cloud:// 或 https://） */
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
      if (url && url.length <= 500) out.push({ type: 'image', url })
    }
  }
  return out
}

function saveService(payload) {
  const p = payload || {}
  const name = String(p.name || '').trim()
  if (name.length < 2 || name.length > 40) fail(400, '服务名称需 2~40 个字')
  const price = Number(p.price)
  if (!Number.isFinite(price) || price < 0 || price > 9999) fail(400, '价格需在 0~9999 之间')
  const duration = Math.round(Number(p.duration) || 0)
  if (!Number.isFinite(duration) || duration < 0 || duration > 1440) fail(400, '时长需在 0~1440 分钟之间')

  const descBlocks = sanitizeDescBlocks(p.descBlocks)
  const descFromBlocks = descBlocks
    ? descBlocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').slice(0, 200)
    : ''
  const db = read()
  const data = {
    name,
    category: ['car', 'moto', 'self', 'manual', 'addon', 'other'].indexOf(p.category) > -1 ? p.category : 'car',
    price: Math.round(price * 100) / 100,
    unit: String(p.unit || '').trim().slice(0, 20) || '次',
    duration,
    desc: descFromBlocks || String(p.desc || '').trim().slice(0, 200),
    features: Array.isArray(p.features) ? p.features.slice(0, 10) : [],
    tags: Array.isArray(p.tags) ? p.tags.slice(0, 5) : [],
    status: p.status === 'off' ? 'off' : 'on',
    sort: Math.min(Math.max(Math.round(Number(p.sort) || 0), 0), 999),
    updatedAt: now(),
  }
  if (descBlocks !== null) data.descBlocks = descBlocks
  const id = String(p.id || '').trim()
  if (id) {
    const hit = db.services.find((s) => s.id === id)
    if (!hit) fail(404, '服务项目不存在')
    if (descBlocks === null && Array.isArray(hit.descBlocks)) data.descBlocks = hit.descBlocks
    Object.assign(hit, data)
    logAdmin(db, 'service.save', `修改服务「${name}」(${id})`)
    write(db)
    return { id, created: false, deleted: !!hit.deleted }
  }
  const newId = 'svc_' + now().toString(36) + Math.floor(Math.random() * 10000).toString(36)
  db.services.push(Object.assign({ id: newId, deleted: false, deletedAt: null, createdAt: now() }, data))
  logAdmin(db, 'service.save', `新增服务「${name}」(${newId})`)
  write(db)
  return { id: newId, created: true, deleted: false }
}

function deleteService(id, restore) {
  const db = read()
  const hit = db.services.find((s) => s.id === id)
  if (!hit) fail(404, '服务项目不存在')
  const t = now()
  if (restore) {
    hit.deleted = false
    hit.deletedAt = null
    hit.status = 'on'
  } else {
    hit.deleted = true
    hit.deletedAt = t
    hit.status = 'off'
  }
  hit.updatedAt = t
  logAdmin(db, restore ? 'service.restore' : 'service.delete', `${restore ? '恢复' : '标记删除'}服务「${hit.name || id}」(${id})`)
  write(db)
  return { id, deleted: !restore, deletedAt: restore ? null : t }
}

/** 新增 / 编辑公告：type 仅允许 notice / activity / system */
function saveNotice(payload) {
  const p = payload || {}
  const db = read()
  if (!db.shop.notices) db.shop.notices = []

  const title = String(p.title || '').trim()
  const content = String(p.content || '').trim()
  const type = NOTICE_TYPES.indexOf(p.type) > -1 ? p.type : 'notice'
  if (title.length < 2) fail(400, '标题至少 2 个字')
  if (title.length > 30) fail(400, '标题最多 30 个字')
  if (content.length < 2) fail(400, '正文至少 2 个字')
  if (content.length > 200) fail(400, '正文最多 200 个字')

  const pinned = !!p.pinned
  const sort = Number.isFinite(Number(p.sort)) ? Math.min(Math.max(Math.round(Number(p.sort)), 0), 999) : 0
  const id = String(p.id || '').trim()

  if (id) {
    const hit = db.shop.notices.find((n) => n.id === id)
    if (!hit) fail(404, '公告不存在')
    Object.assign(hit, { type, title, content, pinned, sort, updatedAt: now() })
    logAdmin(db, 'notice.save', `修改公告「${title}」(${NOTICE_TYPE_TEXT[type]}${pinned ? '·置顶' : ''})`)
    write(db)
    return { id, created: false }
  }

  const newId = 'n' + now() + Math.floor(Math.random() * 1000)
  db.shop.notices.unshift({
    id: newId,
    type,
    title,
    content,
    pinned,
    sort,
    time: now(),
    read: false,
    createdAt: now(),
  })
  logAdmin(db, 'notice.save', `新增公告「${title}」(${NOTICE_TYPE_TEXT[type]}${pinned ? '·置顶' : ''})`)
  write(db)
  return { id: newId, created: true }
}

/** 置顶 / 取消置顶 */
function pinNotice(id, pinned) {
  const db = read()
  const hit = (db.shop.notices || []).find((n) => n.id === id)
  if (!hit) fail(404, '公告不存在')
  hit.pinned = !!pinned
  hit.updatedAt = now()
  logAdmin(db, 'notice.pin', `${pinned ? '置顶' : '取消置顶'}公告「${hit.title}」`)
  write(db)
  return { id, pinned: !!pinned }
}

/** 删除公告 */
function deleteNotice(id) {
  const db = read()
  const list = db.shop.notices || []
  const idx = list.findIndex((n) => n.id === id)
  if (idx < 0) fail(404, '公告不存在')
  const [removed] = list.splice(idx, 1)
  logAdmin(db, 'notice.delete', `删除公告「${removed.title || id}」`)
  write(db)
  return { id, deleted: true }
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

/** 赠送余额（充值时送的金额，单独列示，可用于消费） */
function getGiftBalance(userId) {
  const u = getUser(userId)
  return u ? Number(u.giftBalance || 0) : 0
}

/** 可用余额合计 = 储值本金 + 赠送余额 */
function getTotalBalance(userId) {
  return Math.round((getBalance(userId) + getGiftBalance(userId)) * 100) / 100
}

function upsertUser(user) {
  const db = read()
  const old = db.users[user.id] || { balance: 0, giftBalance: 0, createdAt: now() }
  db.users[user.id] = Object.assign({}, old, user)
  write(db)
  return clone(db.users[user.id])
}

/** 用户资料：车牌列表 + 默认车牌（与云端 user.profile 返回结构一致） */
function getProfile(userId) {
  const u = getUser(userId) || {}
  const list = Array.isArray(u.plates) ? u.plates.slice() : (u.carNo ? [u.carNo] : [])
  return {
    userId,
    nickName: u.nickName || '',
    phone: u.phone || '',
    avatarUrl: u.avatarUrl || '',
    plates: list,
    carNo: u.carNo || list[0] || '',
  }
}

/** 保存用户头像（本地模式：直接把地址存进 users.avatarUrl） */
/** 保存用户昵称（本地演示模式，与云端 user.nickname.set 同规则）：1-20 个字符（按码点计） */
function saveNickname(userId, nickName) {
  const name = String(nickName || '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim()
  if (!name) fail('VALIDATION', '昵称不能为空')
  if (Array.from(name).length > 20) fail('VALIDATION', '昵称最多 20 个字')
  const db = read()
  const old = db.users[userId] || { id: userId, balance: 0, giftBalance: 0, createdAt: now() }
  db.users[userId] = Object.assign({}, old, { nickName: name })
  write(db)
  return getProfile(userId)
}

function saveAvatar(userId, avatarUrl) {
  const v = String(avatarUrl || '').trim()
  if (!v) fail('VALIDATION', '头像地址不能为空')
  const db = read()
  const old = db.users[userId] || { id: userId, balance: 0, giftBalance: 0, createdAt: now() }
  db.users[userId] = Object.assign({}, old, { avatarUrl: v })
  write(db)
  return getProfile(userId)
}

/** 保存车牌列表与默认车牌（本地模式） */
function savePlates(userId, plates, carNo) {
  const list = normalizePlates(plates)
  if (!list.length) fail('PLATES_EMPTY', '至少保留一个车牌')
  const def = list.indexOf(carNo) >= 0 ? carNo : list[0]
  const db = read()
  const old = db.users[userId] || { id: userId, balance: 0, giftBalance: 0, createdAt: now() }
  db.users[userId] = Object.assign({}, old, { plates: list, carNo: def })
  write(db)
  return getProfile(userId)
}

/** 车牌规范化：大写、去空格、去重，最多 4 个 */
function normalizePlates(plates) {
  const out = []
  ;(Array.isArray(plates) ? plates : []).forEach((p) => {
    const v = String(p || '').trim().toUpperCase().replace(/\s+/g, '')
    if (v && out.indexOf(v) < 0) out.push(v)
  })
  return out.slice(0, 4)
}

/**
 * 余额变动并落流水，amount 为负数表示扣款。
 * 扣款时先扣「储值余额（本金）」，不足部分再扣赠送余额。
 * 冲正/退款时金额为正：按原付款方式退回——订单记录过 giftUsed，则赠送部分退回赠送余额，其余回本金。
 */
function changeBalance(userId, amount, title, orderId, giftPart) {
  const db = read()
  const u = db.users[userId]
  if (!u) fail('USER_NOT_FOUND', '用户不存在')
  if (u.giftBalance === undefined) u.giftBalance = 0

  const total = Math.round((Number(u.balance || 0) + Number(u.giftBalance || 0)) * 100) / 100
  let principal = Number(u.balance || 0)
  let gift = Number(u.giftBalance || 0)

  if (amount < 0) {
    const need = Math.round(-amount * 100) / 100
    if (total < need) fail('BALANCE_NOT_ENOUGH', '储值余额不足')
    // 先扣储值余额（本金），不足部分再扣赠送余额
    const usePrincipal = Math.min(principal, need)
    principal = Math.round((principal - usePrincipal) * 100) / 100
    gift = Math.round((gift - (need - usePrincipal)) * 100) / 100
  } else {
    // 正数：退款/冲正。giftPart 有值则按来源退回，否则全部回到本金
    const g = Math.min(Math.max(Number(giftPart || 0), 0), amount)
    gift = Math.round((gift + g) * 100) / 100
    principal = Math.round((principal + (amount - g)) * 100) / 100
  }

  u.balance = principal
  u.giftBalance = gift
  db.balanceLogs.unshift({
    id: 'bl' + now() + Math.floor(Math.random() * 1000),
    userId,
    type: amount >= 0 ? 'recharge' : 'consume',
    amount,
    balance: principal,
    giftBalance: gift,
    title,
    time: now(),
    orderId: orderId || '',
  })
  write(db)
  return Math.round((principal + gift) * 100) / 100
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
  const service = db.services.find((s) => s.id === p.serviceId && s.status === 'on' && !s.deleted)
  if (!service) fail('SERVICE_NOT_FOUND', '服务项目不存在或已下架')

  const bay = db.bays.find((b) => b.id === p.bayId)
  if (!bay) fail('BAY_NOT_FOUND', '工位不存在')
  if (bay.status !== 'idle') fail('BAY_BUSY', '该工位正在使用中，请换一个或稍后再试')

  const user = db.users[p.userId]
  if (!user) fail('USER_NOT_FOUND', '请先登录')

  // 统一规则（2026-12-27）：一个微信用户同一时间只能占一个工位（一次洗车一张订单）。
  // 已在别处洗车中 → 不允许再「下单占用」别的工位；下单即追加服务（addon=true）或提示先结束。
  const busyOther = (db.bays || []).find((b) => b.status === 'busy' && b.occupiedBy === p.userId && b.id !== bay.id)
  // 待开始（已支付未开门）的订单也算占用：一个账号同一时间只能有一个门 / 一笔未完成订单
  const activeOrder = busyOther ? null : findUserActiveOrder(db, p.userId, p.orderId)
  if (busyOther || activeOrder) {
    if (p.addon === true) return addOrderItem(p)
    const whereName = (busyOther && busyOther.name) || (activeOrder && activeOrder.bayName) || '其它工位'
    fail('OTHER_BAY_BUSY', `你有一笔未完成的订单正在「${whereName}」，一个账号同一时间只能占用一个工位；如需加项请使用「追加服务」，或先结束/取消该订单后再下单`)
  }

  const payMethod = p.payMethod || 'balance'
  const totalBalance = Math.round((Number(user.balance || 0) + Number(user.giftBalance || 0)) * 100) / 100
  if (payMethod === 'balance' && totalBalance < service.price) {
    fail('BALANCE_NOT_ENOUGH', `储值余额不足，还需充值 ¥${(service.price - totalBalance).toFixed(2)}`)
  }

  const orderId = p.orderId || makeNo('JJ')

  // 储值支付：先扣款（changeBalance 内部会再次校验余额；先扣储值余额，不足再扣赠送余额）
  let giftUsed = 0
  let balanceUsed = 0
  if (payMethod === 'balance') {
    balanceUsed = Math.min(Number(user.balance || 0), service.price)
    balanceUsed = Math.round(balanceUsed * 100) / 100
    giftUsed = Math.round((service.price - balanceUsed) * 100) / 100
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
    balanceUsed,
    giftUsed,
  }
  db2.orders.unshift(order)
  write(db2)
  return clone(order)
}

/**
 * 规整自定义服务项目（2026-12-30，与云端同构）：线下临时加项，不进服务目录，按填写的名称与金额计费。
 * 入参：[{ name, amount }] → [{ serviceId:'', custom:true, name, category:'other', price, duration:0, qty:1 }]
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

/** 解析本次实际服务项目 + 自定义项目（本地版，与云端 resolveFinishItems 同构） */
function resolveFinishItems(db, serviceItems, customItems) {
  const list = []
  for (const it of Array.isArray(serviceItems) ? serviceItems : []) {
    const id = String((it && (it.serviceId || it.id)) || '')
    if (!id) continue
    const qty = Math.max(1, Math.min(20, Math.round(Number(it && it.qty) || 1)))
    const svc = (db.services || []).find((s) => s.id === id)
    if (!svc || svc.deleted) fail('SERVICE_NOT_FOUND', '服务项目不存在')
    list.push({
      serviceId: id,
      name: svc.name,
      category: svc.category || 'car',
      price: Number(svc.price) || 0,
      duration: Number(svc.duration) || 0,
      qty,
    })
  }
  for (const c of normalizeCustomItems(customItems)) list.push(c)
  return list
}

/** 项目清单 → 服务名（A + B×2），与云端 finishServiceName 同构 */
function finishServiceName(list) {
  return list.map((x) => (x.qty > 1 ? `${x.name}×${x.qty}` : x.name)).join(' + ')
}

/**
 * 完成订单（p 可选）：
 *   - 不带 items/customItems：只把状态改为 done（用户端人工单完成、旧逻辑兼容）
 *   - 带 items / customItems（管理端完成弹层）：按本次实际服务项目结算（2026-12-30）
 *     · 项目合计与「已付」的差额：余额优先扣（储值→赠送），不足部分必须现场实付 cashAmount
 *     · 预约服务单（source=booking）由预约管理完成；自助计时单（gateBilling）走 gate.finish
 */
function finishOrder(orderId, p) {
  const payload = p || {}
  const db = read()
  const order = db.orders.find((o) => o.id === orderId)
  if (!order) fail('ORDER_NOT_FOUND', '订单不存在')
  if (order.status === 'cancelled') fail('ORDER_STATUS_INVALID', '已取消的订单不能完成')
  if (order.source === 'booking' || order.bookingId) {
    fail('ORDER_BOOKING_LOCKED', '预约服务单请在「预约管理」点「完成」结算（会同步预约状态与收款）')
  }
  if (order.gateBilling && order.status === 'in_progress') {
    fail('GATE_FINISH_REQUIRED', '自助洗车订单请在洗车页点「结束洗车」完成结算（会先开回原门）')
  }
  if (order.status === 'done') return clone(order)

  const t = now()
  const customList = normalizeCustomItems(payload.customItems)
  const hasServiceItems = Array.isArray(payload.items)
  if (hasServiceItems || customList.length) {
    const list = resolveFinishItems(db, hasServiceItems ? payload.items : [], customList)
    if (!list.length) fail('PARAM', '请至少添加一个服务项目')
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
      const u = db.users[order.userId] || {}
      const balance = round2(Math.max(0, Number(u.balance || 0)))
      const gift = round2(Math.max(0, Number(u.giftBalance || 0)))
      useBalance = Math.min(needPay, round2(balance + gift))
      useGift = round2(Math.min(gift, useBalance))
      usePrincipal = round2(useBalance - useGift)
      const remain = round2(needPay - useBalance)
      const cash = round2(Math.max(0, Number(payload.cashAmount) || 0))
      if (remain > 0 && cash + 0.001 < remain) {
        fail('PAY_REQUIRED', `余额不足，还需现场收取 ¥${remain.toFixed(2)}`)
      }
      cashActual = round2(cash > remain ? remain : cash)
      if (useBalance > 0 && db.users[order.userId]) {
        const uu = db.users[order.userId]
        uu.balance = round2(balance - usePrincipal)
        uu.giftBalance = round2(gift - useGift)
        if (!db.balanceLogs) db.balanceLogs = []
        db.balanceLogs.unshift({
          id: 'bl' + now() + Math.floor(Math.random() * 1000),
          userId: order.userId,
          type: 'consume',
          amount: -useBalance,
          balance: uu.balance,
          giftBalance: uu.giftBalance,
          bonus: useGift,
          title: `服务加项 · ${serviceName}`,
          time: t,
          orderId,
        })
      }
    }
    Object.assign(order, {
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
    })
  }

  order.status = 'done'
  order.finishedAt = order.finishedAt || t

  const bay = db.bays.find((b) => b.orderId === orderId)
  if (bay) {
    bay.status = 'idle'
    bay.orderId = null
  }
  if (payload.byStaff) logAdmin(db, 'order.finish', `店员完成订单 ${orderId}（${order.serviceName || ''}）`)
  write(db)
  return clone(order)
}

function cancelOrder(orderId, reason) {
  const db = read()
  const order = db.orders.find((o) => o.id === orderId)
  if (!order) fail('ORDER_NOT_FOUND', '订单不存在')
  // 预约服务单（2026-12-30）：用户端只查看，不能取消（由门店在预约管理安排/取消）
  if (order.source === 'booking' || order.bookingId) {
    fail('ORDER_BOOKING_LOCKED', '预约服务单由门店安排，不能自行取消，请联系门店')
  }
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

  // 已支付的走原路退回储值：当时用了赠送余额的部分退回赠送余额
  if (wasPaid && order.payMethod === 'balance') {
    changeBalance(order.userId, order.price, `订单退款 · ${order.serviceName}`, orderId, order.giftUsed || 0)
  }
  return clone(getOrder(orderId))
}

/* ---------------------------- 待支付订单补缴（本地同构） ---------------------------- */

/**
 * 待支付订单补缴（2026-12-30，与云端 order.payDebt 同构）：
 *   order.status 必须为 unpaid；amount = debt（待支付部分）
 *   先用储值（储值→赠送）扣，剩余部分必须由现金覆盖（门店二维码实付）→ 全额付清后 status -> done
 */
function orderPayDebt(p) {
  const orderId = p && p.orderId
  if (!orderId) fail('PARAM', '缺少订单号')
  const db = read()
  const order = db.orders.find((o) => o.id === orderId)
  if (!order) fail('ORDER_NOT_FOUND', '订单不存在')
  if (p.userId && order.userId !== p.userId) fail('FORBIDDEN', '无权操作该订单')
  if (order.status !== 'unpaid') fail('ORDER_NOT_UNPAID', '该订单无需补缴（已支付或已取消）')

  const t = now()
  const debt = round2(Number(order.debt || 0))
  const unpaidAmt = debt > 0 ? debt : round2(Number(order.totalPrice || order.price || 0))
  if (unpaidAmt <= 0) {
    order.status = 'done'
    order.settledAt = t
    write(db)
    return clone({ orderId, status: 'done', paid: { balancePaid: 0, cashPaid: 0, totalPaid: 0 } })
  }

  const u = db.users[order.userId] || {}
  const total = round2(Math.max(0, Number(u.balance || 0)) + Math.max(0, Number(u.giftBalance || 0)))
  const useBalance = Math.min(unpaidAmt, total)
  const cash = round2(Math.max(0, Number(p.cashAmount) || 0))
  const remain = round2(unpaidAmt - useBalance)
  if (remain > 0 && cash + 0.001 < remain) fail('PAY_REQUIRED', `还需支付 ¥${remain.toFixed(2)}（余额抵扣后不足部分请现场扫码支付）`)
  const cashActual = round2(cash > remain ? remain : cash)

  if (useBalance > 0) {
    gateCharge(db, u, useBalance, {
      allowNegative: false,
      title: `补缴欠费 · 订单 ${orderId}`,
      orderId,
    })
  }
  const totalPaid = round2(useBalance + cashActual)
  order.status = 'done'
  order.debt = 0
  order.debtPaid = totalPaid
  order.debtBalancePaid = useBalance
  order.debtCashPaid = cashActual
  order.settledAt = t
  write(db)
  return clone({ orderId, status: 'done', paid: { balancePaid: useBalance, cashPaid: cashActual, totalPaid } })
}

/* ---------------------------- 开门 ---------------------------- */

/**
 * 旧「4 位开门口令」已下线（2026-12-27）：设备扫码即开门、无门禁键盘。
 * 本地演示同样统一走 gateOpen / gateFinish（云端对应 gate.open / gate.finish，经 MQTT 下发）。
 */
function openDoor() {
  fail('DOOR_CODE_DISABLED', '开门口令已停用，请扫码或点工位开门')
}

/* ---------------------------- 扫码开门（门禁，本地模拟） ---------------------------- */

/** 门号：优先 gateId，老数据按 id 末尾数字兜底（bay_1 → '1'） */
function gateIdOf(bay) {
  if (bay && bay.gateId) return String(bay.gateId)
  const m = String((bay && bay.id) || '').match(/(\d+)$/)
  return m ? String(Number(m[1])) : '1'
}

/** 是否已绑定车牌（扫码开门前置） */
function hasBoundPlate(u) {
  const plates = Array.isArray(u.plates) ? u.plates.filter((x) => String(x || '').trim()) : []
  return plates.length > 0 || !!String(u.carNo || '').trim()
}

/** 扫码开门计费规则（与云端 api 一致）：起步价 5 元含 5 分钟，超出 0.5 元/分钟 */
const GATE_BILLING = {
  serviceId: 'svc_self',
  startFee: 5,
  freeSeconds: 5 * 60,
  ratePerMin: 0.5,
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
function findUserBusyBay(db, userId, excludeBayId) {
  return (db.bays || []).find((b) => b.status === 'busy' && b.occupiedBy === userId && b.id !== excludeBayId) || null
}

/** 用户当前未完成的订单（待开始 paid/unpaid 或洗车中 in_progress），可排除某一张 */
function findUserActiveOrder(db, userId, excludeOrderId) {
  return (
    (db.orders || []).find(
      (o) =>
        o.userId === userId &&
        (o.status === 'paid' || o.status === 'unpaid' || o.status === 'in_progress') &&
        o.id !== excludeOrderId
    ) || null
  )
}

/** 用户待支付订单（2026-12-30）：结束洗车余额不足部分记 debt → 订单 unpaid，需补缴后才能扫码开门 */
function findUserUnpaidOrder(db, userId) {
  const list = (db.orders || [])
    .filter((o) => o.userId === userId && o.status === 'unpaid')
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
  return list[0] || null
}

/** 待支付订单 → 页面展示用摘要（已扣除部分 / 待支付部分） */
function unpaidBrief(o) {
  if (!o) return null
  const total = round2(Number(o.totalPrice != null ? o.totalPrice : o.price || 0))
  const debt = round2(Number(o.debt || 0))
  const realDebt = debt > 0 ? debt : round2(Math.max(0, total - round2(Number(o.balanceUsed || 0) + Number(o.giftUsed || 0))))
  // 已扣除部分 = 订单合计 − 待支付部分（余额透支时 balanceUsed 含欠费，不能直接展示）
  const paidBalance = round2(Math.max(0, total - realDebt))
  return {
    orderId: o.id || o._id || '',
    orderNo: o.id || o._id || '',
    serviceName: o.serviceName || '自助洗车',
    bayName: o.bayName || '',
    totalPrice: total,
    debt: realDebt,
    balancePaid: paidBalance,
    createdAt: o.createdAt || 0,
  }
}

/**
 * 扣储值：先扣储值余额（本金），不足再扣赠送余额。
 * allowNegative=true 时合计不足部分记欠费（本金余额可为负，下次开门前需充值补足）。
 * 直接修改传入的 db / u（调用方统一 write）。
 */
function gateCharge(db, u, amount, opts) {
  const need = round2(amount)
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

  u.balance = round2(principal - useP - debt)
  u.giftBalance = round2(gift - useG)
  db.balanceLogs.unshift({
    id: 'bl' + now() + Math.floor(Math.random() * 1000),
    userId: u.id,
    type: 'consume',
    amount: -need,
    balance: u.balance,
    giftBalance: u.giftBalance,
    bonus: useG,
    debt,
    title: opts.title || '储值消费',
    time: now(),
    orderId: opts.orderId || '',
  })
  return { ok: true, usePrincipal: round2(useP + debt), useGift: useG, debt, total }
}

/**
 * 扫码 / 点工位：只读判定（与云端 gate.scan 同构）
 *   mode: start（空闲 → 开门、收起步价 5 元、开始计时）/ reopen（本人使用中 → 只开门，计费不变）
 *   reason: balance / other_bay / busy / disabled；needRecharge / otherBayName
 */
function gateScan(p) {
  const db = read()
  const bay = db.bays.find((b) => b.id === p.bayId)
  if (!bay) fail('BAY_NOT_FOUND', '工位不存在')
  const u = db.users[p.userId] || {}
  const order = bay.orderId ? db.orders.find((o) => o.id === bay.orderId) : null
  const mine = !!((bay.occupiedBy && bay.occupiedBy === p.userId) || (order && order.userId === p.userId))
  const service = db.services.find((s) => s.id === GATE_BILLING.serviceId)
  const total = round2(Number(u.balance || 0) + Number(u.giftBalance || 0))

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

  if (bay.status === 'disabled') reason = 'disabled'
  else if (bay.status === 'idle') {
    const other = findUserBusyBay(db, p.userId, bay.id)
    const active = other ? null : findUserActiveOrder(db, p.userId)
    // 待支付订单（欠费未补缴）：必须先补缴，不能扫码开门（2026-12-30）
    // 注意：待支付订单也算「未完成订单」，优先级在 other_bay 之前，否则永远命中不到
    const owned = other ? null : findUserUnpaidOrder(db, p.userId)
    if (owned) {
      unpaid = unpaidBrief(owned)
      reason = 'unpaid_order'
    } else if (other) {
      reason = 'other_bay'
      otherBayName = other.name || ''
      otherBayId = other.id || ''
      otherOrderId = other.orderId || ''
    } else if (active) {
      reason = 'other_bay'
      otherBayName = active.bayName || ''
      otherBayId = active.bayId || ''
      otherOrderId = active.id || ''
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

  const extrasAmount = order && mode === 'reopen' ? round2(Number(order.extrasAmount || 0)) : 0
  const reopenTotal = round2(GATE_BILLING.startFee + calcGateOvertimeFee(usedSeconds) + extrasAmount)
  return {
    bayId: bay.id,
    bayName: bay.name,
    gateId: gateIdOf(bay),
    status: bay.status,
    hasPlate: hasBoundPlate(u),
    canOpen,
    mode,
    reason,
    needRecharge,
    otherBayName,
    otherBayId,
    otherOrderId,
    unpaid,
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
    reopenRemainMs,
    reopenWindowMs: GATE_BILLING.reopenWindowMs,
    reopenExpired: reason === 'reopen_expired',
    totalPrice: canOpen && mode === 'reopen' ? reopenTotal : 0,
    currentFee: canOpen && mode === 'reopen' ? reopenTotal : 0,
  }
}

/**
 * 扫码 / 点工位开门（本地模拟：不真发 MQTT，只改库并写 doorLogs；规则与云端 gate.open 同构）
 *   空闲 → 校验「未在其它工位」+ 余额 ≥ 起步价 5 元 → 扣起步价 → 占位 + 开始计时
 *   本人使用中 → 再次开门：只开门，计费不停止、不重置
 */
function gateOpen(p) {
  // 统一入口（与云端 gate.open 同构）：mode=addon 追加服务 / mode=finish 结束洗车 / 其余=开门
  if (p && p.mode === 'addon') {
    const db0 = read()
    const bay0 = db0.bays.find((b) => b.id === p.bayId)
    if (!bay0) fail('BAY_NOT_FOUND', '工位不存在')
    if (bay0.status === 'idle') fail('NO_ACTIVE', '当前没有进行中的洗车，请先扫码开门后再追加服务')
    return addOrderItem(Object.assign({}, p, { bayId: bay0.id }))
  }
  if (p && p.mode === 'finish') {
    if (p.bayId) return gateFinish(p)
    const db1 = read()
    const mine = (db1.bays || []).find((b) => b.status === 'busy' && b.occupiedBy === p.userId)
    if (!mine) fail('NO_ACTIVE', '当前没有进行中的洗车')
    return gateFinish({ userId: p.userId, bayId: mine.id })
  }
  const db = read()
  const bay = db.bays.find((b) => b.id === p.bayId)
  if (!bay) fail('BAY_NOT_FOUND', '工位不存在')
  const u = db.users[p.userId]
  if (!u) fail('USER_NOT_FOUND', '用户不存在')
  if (u.giftBalance === undefined) u.giftBalance = 0
  if (bay.status === 'disabled') fail('BAY_DISABLED', '该工位已停用，暂不能开门')

  const t = now()
  const gateId = gateIdOf(bay)
  const source = p.source === 'scan' ? 'scan' : 'click'
  let mode = ''
  let usedSeconds = 0
  let timeFee = 0
  let totalPrice = GATE_BILLING.startFee
  let startedAt = null
  let orderId = null
  let newOrder = null

  if (bay.status === 'idle') {
    // 自助洗车固定计费，不依赖服务目录里的「自助精洗」项目是否上架
    const service = db.services.find((s) => s.id === GATE_BILLING.serviceId) || { id: GATE_BILLING.serviceId, name: '自助洗车' }
    const other = findUserBusyBay(db, p.userId, bay.id)
    if (other) fail('OTHER_BAY_BUSY', `你正在「${other.name || '其它工位'}」使用中，请先结束后再开其它工位`)
    // 待支付订单（欠费未补缴）：必须先补缴，不能扫码开门（2026-12-30）
    // 注意：待支付订单也算「未完成订单」，必须先于 active 判定，否则永远命中不到
    const unpaidOrder = findUserUnpaidOrder(db, p.userId)
    if (unpaidOrder) {
      const owe = round2(Number(unpaidOrder.debt || unpaidOrder.totalPrice || unpaidOrder.price || 0))
      const e = new Error(`你有一笔未完成订单待支付 ¥${owe.toFixed(2)}（订单号 ${unpaidOrder.id || ''}），请先到「订单」补缴后再扫码开门`)
      e.code = 'UNPAID_ORDER'
      e.unpaid = unpaidBrief(unpaidOrder)
      throw e
    }
    // 待开始/进行中的订单（如预约/人工服务）：一个账号不能开两个门
    const active = findUserActiveOrder(db, p.userId)
    if (active) {
      fail('OTHER_BAY_BUSY', `你有一笔未完成的订单（${active.bayName || '其它工位'}${active.serviceName ? ' · ' + active.serviceName : ''}），一个账号同一时间只能开一个门，请先取消或结束该订单`)
    }
    const total = round2(Number(u.balance || 0) + Number(u.giftBalance || 0))
    if (total < GATE_BILLING.startFee) {
      fail('BALANCE_NOT_ENOUGH', `储值余额不足，还需充值 ¥${round2(GATE_BILLING.startFee - total).toFixed(2)}`)
    }

    orderId = makeNo('JJ')
    const paid = gateCharge(db, u, GATE_BILLING.startFee, {
      title: `自助洗车 · 起步价 ¥${GATE_BILLING.startFee}（含 5 分钟）`,
      orderId,
    })
    if (!paid.ok) fail('BALANCE_NOT_ENOUGH', `储值余额不足，还需充值 ¥${(paid.short || 0).toFixed(2)}`)

    newOrder = {
      id: orderId,
      userId: p.userId,
      serviceId: service.id,
      serviceName: '自助洗车',
      price: GATE_BILLING.startFee,
      basePrice: GATE_BILLING.startFee,
      startFee: GATE_BILLING.startFee,
      ratePerMin: GATE_BILLING.ratePerMin,
      freeSeconds: GATE_BILLING.freeSeconds,
      timeFee: 0,
      extras: [],
      extrasAmount: 0,
      totalPrice: GATE_BILLING.startFee,
      bayId: bay.id,
      bayName: bay.name,
      carNo: u.carNo || '',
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
    bay.status = 'busy'
    bay.occupiedBy = p.userId
    bay.orderId = orderId
    bay.startedAt = t
    bay.lastOpenAt = t
    bay.lastOpenBy = p.userId
    mode = 'start'
    startedAt = t
    timeFee = 0
    totalPrice = GATE_BILLING.startFee
    usedSeconds = 0
  } else {
    const order = bay.orderId ? db.orders.find((o) => o.id === bay.orderId) : null
    const mine = (bay.occupiedBy && bay.occupiedBy === p.userId) || (order && order.userId === p.userId)
    if (!mine) fail('BAY_BUSY', '该工位正在使用中，暂不能开门')
    // 预约/人工服务订单（非自助计时单）不能自己开门：到店后由门店安排
    if (order && order.gateBilling !== true) {
      fail('NOT_GATE_ORDER', '该工位是预约/人工服务订单，不能自己开门，请到店后联系门店安排')
    }
    // 一个账号同一时间只能开一个门
    const otherBay = findUserBusyBay(db, p.userId, bay.id)
    if (otherBay) fail('OTHER_BAY_BUSY', `你正在「${otherBay.name || '其它工位'}」使用中，一个账号同一时间只能开一个门`)
    const otherOrder = findUserActiveOrder(db, p.userId, order ? order.id : null)
    if (otherOrder) fail('OTHER_BAY_BUSY', `你还有一笔未完成的订单（${otherOrder.bayName || '其它工位'}），一个账号同一时间只能开一个门`)
    // 待支付订单（欠费未补缴）：必须先补缴，不能扫码开门（2026-12-30）
    const unpaidOrder = findUserUnpaidOrder(db, p.userId)
    if (unpaidOrder) {
      const owe = round2(Number(unpaidOrder.debt || unpaidOrder.totalPrice || unpaidOrder.price || 0))
      const e = new Error(`你有一笔未完成订单待支付 ¥${owe.toFixed(2)}（订单号 ${unpaidOrder.id || ''}），请先到「订单」补缴后再扫码开门`)
      e.code = 'UNPAID_ORDER'
      e.unpaid = unpaidBrief(unpaidOrder)
      throw e
    }
    // 再次开门时间窗：距上次开门超过 40 秒 → 不可再次开门
    if (bay.lastOpenAt && t - bay.lastOpenAt > GATE_BILLING.reopenWindowMs) {
      fail('REOPEN_EXPIRED', '已超过再次开门时间')
    }
    orderId = order ? order.id : null
    mode = 'reopen'

    bay.lastOpenAt = t
    bay.lastOpenBy = p.userId
    const rawStart = bay.startedAt || (order && (order.billingStartAt || order.startedAt)) || null
    startedAt = rawStart || null
    usedSeconds = rawStart ? Math.max(0, Math.floor((t - rawStart) / 1000)) : 0
    timeFee = calcGateOvertimeFee(usedSeconds)
    totalPrice = order
      ? round2(GATE_BILLING.startFee + timeFee + Number(order.extrasAmount || 0))
      : calcGateCurrentFee(usedSeconds)
  }

  if (newOrder) db.orders.unshift(newOrder)

  const reqId = 'GO' + t + Math.floor(Math.random() * 1000)
  db.doorLogs.unshift({
    id: 'd' + t,
    type: 'gate',
    userId: p.userId,
    bayId: bay.id,
    gateId,
    mode,
    source,
    reqId,
    ok: true,
    timeFee,
    time: t,
  })
  write(db)
  return {
    bayId: bay.id,
    bayName: bay.name,
    gateId,
    mode,
    reqId,
    opened: true,
    orderId,
    startFee: GATE_BILLING.startFee,
    freeSeconds: GATE_BILLING.freeSeconds,
    ratePerMin: GATE_BILLING.ratePerMin,
    basePrice: GATE_BILLING.startFee,
    timeFee,
    extrasAmount: (mode === 'reopen' && orderId && db.orders.find((o) => o.id === orderId) ? Number((db.orders.find((o) => o.id === orderId) || {}).extrasAmount || 0) : 0),
    totalPrice,
    usedSeconds,
    startedAt,
    currentFee: totalPrice,
  }
}

/**
 * 结束洗车结算页数据（本地同构，云端 gate.checkout）
 * 返回 { orderId, bayId, bayName, gateId, startFee, usedSeconds, timeFee, extrasAmount, extras,
 *        totalPrice, settleFee, balance, giftBalance, totalBalance, wxpayEnabled }
 */
function gateCheckout(p) {
  const db = read()
  const bay = db.bays.find((b) => b.id === p.bayId)
  if (!bay) fail('BAY_NOT_FOUND', '工位不存在')
  if (bay.status !== 'busy') fail('NO_ACTIVE', '当前没有进行中的洗车')
  const order = bay.orderId ? db.orders.find((o) => o.id === bay.orderId) : null
  const mine = (bay.occupiedBy && bay.occupiedBy === p.userId) || (order && order.userId === p.userId)
  if (!mine) fail('FORBIDDEN', '只能结束自己正在使用的工位')
  const u = db.users[p.userId] || {}
  const t = now()
  const rawStart = bay.startedAt || (order && (order.billingStartAt || order.startedAt)) || null
  const usedSeconds = rawStart ? Math.max(0, Math.floor((t - rawStart) / 1000)) : 0
  const startFee = order && order.startFee != null ? Number(order.startFee) : GATE_BILLING.startFee
  const timeFee = calcGateOvertimeFee(usedSeconds)
  const extras = order && Array.isArray(order.extras) ? order.extras : []
  const extrasAmount = round2(Number(order && order.extrasAmount != null ? order.extrasAmount : extras.reduce((s2, x) => s2 + Number(x.amount || 0), 0)))
  return {
    orderId: order ? order.id : null,
    bayId: bay.id,
    bayName: bay.name,
    gateId: gateIdOf(bay),
    startFee,
    usedSeconds,
    timeFee,
    extrasAmount,
    extras: clone(extras),
    totalPrice: round2(startFee + timeFee + extrasAmount),
    settleFee: round2(timeFee + extrasAmount),
    balance: Number(u.balance || 0),
    giftBalance: Number(u.giftBalance || 0),
    totalBalance: round2(Number(u.balance || 0) + Number(u.giftBalance || 0)),
    // 本地演示模式没有商户号：微信支付不可用（与云端未配置 WX_MCH_ID 时一致）
    wxpayEnabled: false,
  }
}

/**
 * 微信支付结算确认（本地演示同构：无商户号，仅做参数校验；云端会核销 prepay 记录）
 */
function gatePayConfirm(p) {
  if (!p || !p.settleOrderId) fail('PARAM', '缺少结算单号')
  if (!p.bayId) fail('PARAM', '缺少工位参数')
  fail('PAY_NOT_CONFIGURED', '微信支付未配置，请改用储值余额支付')
}

/**
 * 结束洗车（与云端 gate.finish 同构）：
 *   一次洗车一张订单：合计 = 起步价 5 + 超时费（0.5 元/分钟，不足 1 分钟按 1 分钟）+ 附加服务（extrasAmount）
 *   本次扣款 = 超时费 + 附加服务（起步价开门时已扣），可扣成欠费 → 订单 done → 释放工位（门已开回）
 */
function gateFinish(p) {
  if (p && p.payMethod === 'wxpay') {
    const dbW = read()
    const bayW = dbW.bays.find((b) => b.id === p.bayId)
    if (!bayW) fail('BAY_NOT_FOUND', '工位不存在')
    if (bayW.status !== 'busy') fail('NO_ACTIVE', '当前没有进行中的洗车')
    const tW = now()
    const rawStartW = bayW.startedAt || null
    const usedW = rawStartW ? Math.max(0, Math.floor((tW - rawStartW) / 1000)) : 0
    const orderW = bayW.orderId ? dbW.orders.find((o) => o.id === bayW.orderId) : null
    const extrasW = orderW && Array.isArray(orderW.extras) ? orderW.extras : []
    const extrasAmtW = round2(Number(orderW && orderW.extrasAmount != null ? orderW.extrasAmount : extrasW.reduce((s2, x) => s2 + Number(x.amount || 0), 0)))
    const settleW = round2(calcGateOvertimeFee(usedW) + extrasAmtW)
    // 本地演示无商户号：无法预下单，统一提示改用储值
    if (settleW > 0) fail('PAY_NOT_CONFIGURED', '微信支付未配置，请改用储值余额支付')
  }
  const db = read()
  const bay = db.bays.find((b) => b.id === p.bayId)
  if (!bay) fail('BAY_NOT_FOUND', '工位不存在')
  if (bay.status !== 'busy') fail('NO_ACTIVE', '当前没有进行中的洗车')

  const order = bay.orderId ? db.orders.find((o) => o.id === bay.orderId) : null
  const mine = (bay.occupiedBy && bay.occupiedBy === p.userId) || (order && order.userId === p.userId)
  if (!mine) fail('FORBIDDEN', '只能结束自己正在使用的工位')

  const u = db.users[p.userId]
  if (!u) fail('USER_NOT_FOUND', '用户不存在')
  if (u.giftBalance === undefined) u.giftBalance = 0

  const t = now()
  const gateId = gateIdOf(bay)
  const rawStart = bay.startedAt || (order && (order.billingStartAt || order.startedAt)) || null
  const usedSeconds = rawStart ? Math.max(0, Math.floor((t - rawStart) / 1000)) : 0
  const usedMs = rawStart ? Math.max(0, t - rawStart) : null
  const startFee = order && order.startFee != null ? Number(order.startFee) : GATE_BILLING.startFee
  const overtimeFee = calcGateOvertimeFee(usedSeconds)
  const extras = order && Array.isArray(order.extras) ? order.extras : []
  const extrasAmount = round2(Number(order ? (order.extrasAmount != null ? order.extrasAmount : extras.reduce((s, x) => s + Number(x.amount || 0), 0)) : 0))
  const totalPrice = round2(startFee + overtimeFee + extrasAmount)
  const settle = round2(overtimeFee + extrasAmount)

  let paid = { ok: true, usePrincipal: 0, useGift: 0, debt: 0 }
  if (settle > 0) {
    const parts = []
    if (overtimeFee > 0) parts.push(`超时费 ${Math.max(1, Math.ceil((usedSeconds - GATE_BILLING.freeSeconds) / 60))} 分钟`)
    if (extrasAmount > 0) parts.push(`附加服务 ¥${extrasAmount.toFixed(2)}`)
    paid = gateCharge(db, u, settle, {
      allowNegative: true,
      title: `自助洗车 · ${parts.join(' + ') || '结算'}`,
      orderId: order ? order.id : '',
    })
  }

  if (order) {
    // 2026-12-30：结算后的未清欠费 = 本次结算未付部分（wxpay/已付清为 0）；
    // 追加服务时产生的 debt 已包含在本次 settle 里，不能与旧 debt 重复累加
    const newDebt = round2(paid.ok ? paid.debt : Number(order.debt || 0))
    // 2026-12-30：余额不足部分记欠费 → 订单变为 unpaid（待支付），补缴后才可再次扫码开门
    order.status = newDebt > 0 ? 'unpaid' : 'done'
    order.finishedAt = t
    order.usedSeconds = usedSeconds
    order.timeFee = overtimeFee
    order.extrasAmount = extrasAmount
    order.totalPrice = totalPrice
    order.price = totalPrice
    order.balanceUsed = round2(Number(order.balanceUsed || 0) + (paid.ok ? paid.usePrincipal : 0))
    order.giftUsed = round2(Number(order.giftUsed || 0) + (paid.ok ? paid.useGift : 0))
    order.debt = newDebt
  }

  bay.status = 'idle'
  bay.occupiedBy = null
  bay.orderId = null
  bay.startedAt = null
  bay.lastOpenAt = t
  bay.lastOpenBy = p.userId
  bay.lastDurationMs = usedMs

  const reqId = 'GF' + t + Math.floor(Math.random() * 1000)
  db.doorLogs.unshift({
    id: 'df' + t,
    type: 'gate',
    userId: p.userId,
    bayId: bay.id,
    gateId,
    mode: 'finish',
    source: 'finish',
    reqId,
    ok: true,
    timeFee: overtimeFee,
    extrasAmount,
    totalPrice,
    time: t,
  })
  write(db)

  return {
    bayId: bay.id,
    bayName: bay.name,
    gateId,
    mode: 'finish',
    reqId,
    opened: true,
    orderId: order ? order.id : null,
    startFee,
    freeSeconds: GATE_BILLING.freeSeconds,
    ratePerMin: GATE_BILLING.ratePerMin,
    usedSeconds,
    timeFee: overtimeFee,
    extrasAmount,
    extras,
    settled: settle,
    settleFee: settle,
    totalPrice,
    debt: round2(paid.ok ? paid.debt : 0),
  }
}

/**
 * 追加服务（与云端 order.addItem 同构）：
 *   本人正在某工位洗车 → 服务加到该订单 extras，立即扣款（储值 → 赠送 → 欠费），结束后统一结算
 *   没在洗车 → 走普通下单（createOrder）
 * 返回 { mode:'addon', orderId, bayId, bayName, item, extras, extrasAmount, usedSeconds, timeFee, startFee, totalPrice, currentFee }
 */
function addOrderItem(p) {
  if (!p || !p.serviceId) fail('SERVICE_REQUIRED', '缺少服务参数')
  let qty = Math.floor(Number(p.qty) || 1)
  if (!Number.isFinite(qty) || qty < 1) qty = 1
  if (qty > 20) qty = 20

  const db = read()
  const service = db.services.find((s) => s.id === p.serviceId && s.status === 'on' && !s.deleted)
  if (!service) fail('SERVICE_NOT_FOUND', '服务项目不存在或已下架')

  const busyBays = (db.bays || []).filter((b) => b.status === 'busy' && b.occupiedBy === p.userId)
  if (!busyBays.length) {
    if (!p.bayId) fail('NO_ACTIVE', '当前没有进行中的洗车，请先扫码开门后再选服务')
    return createOrder(p)
  }
  const bay = (p.bayId && busyBays.find((b) => b.id === p.bayId)) || busyBays[0]
  if (p.bayId && p.bayId !== bay.id) fail('OTHER_BAY_BUSY', `你正在「${bay.name || '其它工位'}」洗车中，请先结束后再开其它工位`)

  const order = bay.orderId ? db.orders.find((o) => o.id === bay.orderId) : null
  if (!order) fail('ORDER_NOT_FOUND', '当前洗车订单不存在，请重新扫码开门')
  if (!order.gateBilling) fail('ORDER_UNSUPPORTED', '当前订单不支持追加服务')

  const u = db.users[p.userId]
  if (!u) fail('USER_NOT_FOUND', '用户不存在')
  if (u.giftBalance === undefined) u.giftBalance = 0

  const t = now()
  const amount = round2(Number(service.price || 0) * qty)
  const item = {
    id: 'EX' + t + Math.floor(Math.random() * 1000),
    serviceId: service.id,
    serviceName: service.name,
    price: round2(service.price),
    qty,
    amount,
    time: t,
  }
  const paid = amount > 0
    ? gateCharge(db, u, amount, { allowNegative: true, title: `追加服务 · ${service.name}${qty > 1 ? ' ×' + qty : ''}`, orderId: order.id })
    : { ok: true, usePrincipal: 0, useGift: 0, debt: 0 }

  order.extras = (Array.isArray(order.extras) ? order.extras : []).concat(item)
  order.extrasAmount = round2(Number(order.extrasAmount || 0) + amount)
  order.balanceUsed = round2(Number(order.balanceUsed || 0) + paid.usePrincipal)
  order.giftUsed = round2(Number(order.giftUsed || 0) + paid.useGift)
  order.debt = round2(Number(order.debt || 0) + paid.debt)

  const rawStart = bay.startedAt || order.startedAt || order.billingStartAt || null
  const usedSeconds = rawStart ? Math.max(0, Math.floor((t - rawStart) / 1000)) : 0
  const timeFee = calcGateOvertimeFee(usedSeconds)
  const totalPrice = round2(Number(order.startFee || GATE_BILLING.startFee) + timeFee + order.extrasAmount)
  order.totalPrice = totalPrice

  db.doorLogs.unshift({
    id: 'ex' + t,
    type: 'gate',
    userId: p.userId,
    bayId: bay.id,
    gateId: gateIdOf(bay),
    mode: 'addon',
    source: p.source === 'scan' ? 'scan' : 'click',
    reqId: '',
    ok: true,
    timeFee,
    extrasAmount: order.extrasAmount,
    totalPrice,
    time: t,
  })
  write(db)

  return {
    mode: 'addon',
    orderId: order.id,
    bayId: bay.id,
    bayName: bay.name,
    item,
    extras: clone(order.extras),
    extrasAmount: order.extrasAmount,
    usedSeconds,
    timeFee,
    startFee: Number(order.startFee || GATE_BILLING.startFee),
    totalPrice,
    currentFee: totalPrice,
  }
}

/* ---------------------------- 预约 ---------------------------- */

/** 预约固定三时段（与云端 BOOKING_TIME_SLOTS 一致） */
const BOOKING_TIME_SLOTS = ['08:00', '12:00', '16:00']

/** 'HH:mm' → 当天分钟数；非法返回 -1 */
function slotMinutes(time) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(time || ''))
  if (!m) return -1
  const h = Number(m[1])
  const mi = Number(m[2])
  if (h > 23 || mi > 59) return -1
  return h * 60 + mi
}

/** 固定时段文案：08:00 → 08:00-12:00 */
function bookingSlotLabel(time) {
  const a = slotMinutes(time)
  if (a < 0) return String(time || '')
  const end = a + 240
  return `${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}-${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`
}

/** 旧数据 30 分钟刻度归到所属固定时段（08:30 → 08:00） */
function normalizeBookingSlot(time) {
  const a = slotMinutes(time)
  if (a < 0) return ''
  for (let i = 0; i < BOOKING_TIME_SLOTS.length; i++) {
    const start = slotMinutes(BOOKING_TIME_SLOTS[i])
    if (a >= start && a < start + 240) return BOOKING_TIME_SLOTS[i]
  }
  return ''
}

/** 门店「禁止预约」设置：存在 db.bookingBlock，同一时间只允许一个有效日期范围（最长 7 天） */
const BOOKING_BLOCK_MAX_DAYS = 7

function getBookingBlock(db) {
  const b = db && db.bookingBlock
  if (!b || !b.start || !b.end || b.active === false) return null
  return { start: String(b.start), end: String(b.end), createdAt: b.createdAt || 0, createdBy: b.createdBy || '' }
}

function isDateInBookingBlock(date, block) {
  const d = String(date || '')
  return !!(block && block.start && block.end && d >= block.start && d <= block.end)
}

function parseDayKey(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || '').trim())
  if (!m) return 0
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}

/** 某日期某时段的结束时刻（毫秒，北京时间）：08:00 段 → 当天 12:00；无效返回 0 */
function bookingSlotEndAt(date, time) {
  const start = slotMinutes(time)
  const ds = parseDayKey(date)
  if (start < 0 || !ds) return 0
  return ds - 8 * 3600000 + (start + 240) * 60000
}

/** 时段是否已过（2026-12-31）：时段结束时刻 <= 当前时刻 → 已过，不可再预约（与云端同规则） */
function isBookingSlotPast(date, time, nowTs) {
  const end = bookingSlotEndAt(date, time)
  if (!end) return false
  const ts = nowTs == null ? now() : Number(nowTs)
  return end <= ts
}

/**
 * 某日期各时段占用（2026-12-31）：固定 3 个时段；
 * 同一日期同一时段「门店已确认 / 进行中」置灰不可约（pending 不占）；
 * 已完成（done）后释放时段，取消也释放；门店设置禁止预约的日期范围整体置灰；
 * 时段结束时间已过（past）同样置灰不可约。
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

/** 某日期预约时段可用表（与云端 booking.slots 同构） */
function bookingSlots(date) {
  const db = read()
  const block = getBookingBlock(db)
  return clone(Object.assign({ date, block, today: dayKeyToday() }, bookingSlotsInfo(db.bookings || [], date, block)))
}

/** 设置禁止预约日期范围（管理端）：已有有效范围时必须先恢复预约 */
function adminBookingBlockSet(p) {
  const start = String((p && p.start) || '').trim()
  const end = String((p && p.end) || '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    fail('PARAM', '请选择禁止预约的开始和结束日期')
  }
  const s = parseDayKey(start)
  const e = parseDayKey(end)
  // 2026-02-30 这类不存在的日期会被 Date 归一化，回算比对拦住
  const back = (t) => {
    const d = new Date(t)
    const pad = (n) => String(n).padStart(2, '0')
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
  }
  if (!s || !e || back(s) !== start || back(e) !== end) fail('DATE_INVALID', '日期格式不正确')
  if (e < s) fail('DATE_INVALID', '结束日期不能早于开始日期')
  const days = Math.round((e - s) / 86400000) + 1
  if (days > BOOKING_BLOCK_MAX_DAYS) fail('DATE_RANGE_TOO_LONG', `禁止预约日期范围最长 ${BOOKING_BLOCK_MAX_DAYS} 天`)
  const db = read()
  const existing = getBookingBlock(db)
  if (existing) {
    fail('BOOKING_BLOCK_EXISTS', `当前已有禁止预约日期范围（${existing.start} 至 ${existing.end}），请先恢复预约后再重新设置`)
  }
  const t = now()
  db.bookingBlock = { start, end, days, active: true, createdAt: t }
  logAdmin(db, 'booking.block', `禁止预约 ${start} 至 ${end}（共 ${days} 天）`)
  write(db)
  return clone({ block: { start, end, days } })
}

/** 恢复预约：清除禁止预约日期范围 */
function adminBookingBlockClear() {
  const db = read()
  const existing = getBookingBlock(db)
  if (!existing) fail('BOOKING_BLOCK_NOT_FOUND', '当前没有禁止预约的日期范围')
  db.bookingBlock = null
  logAdmin(db, 'booking.block.clear', `恢复预约（原禁止范围 ${existing.start} 至 ${existing.end}）`)
  write(db)
  return clone({ block: null, cleared: true })
}

function createBooking(p) {
  const db = read()
  // 2026-12-29 晚：支持一次预约多个服务项目（左分类 + 右加号选购），兼容旧版单 serviceId
  const rawItems = Array.isArray(p.items) && p.items.length
    ? p.items
    : (p.serviceId ? [{ serviceId: p.serviceId, qty: 1 }] : [])
  if (!rawItems.length) fail('PARAM', '请先添加预约服务项目')
  const list = []
  for (const it of rawItems) {
    const id = String((it && (it.serviceId || it.id)) || '')
    const qty = Math.max(1, Math.min(20, Math.round(Number(it && it.qty) || 1)))
    const svc = db.services.find((s) => s.id === id && s.status === 'on' && !s.deleted)
    if (!svc) fail('SERVICE_NOT_FOUND', '服务项目不存在或已下架')
    list.push({
      serviceId: svc.id,
      name: svc.name,
      category: svc.category || 'car',
      price: Number(svc.price) || 0,
      duration: Number(svc.duration) || 0,
      qty,
    })
  }
  const amount = Math.round(list.reduce((sum, x) => sum + x.price * x.qty, 0) * 100) / 100
  const duration = list.reduce((sum, x) => sum + x.duration * x.qty, 0)
  const serviceName = list.map((x) => (x.qty > 1 ? `${x.name}×${x.qty}` : x.name)).join(' + ')
  // 预约分类：取第一个项目的分类（管理端「完成」弹层按分类展示该分类全部服务）
  const category = list[0].category || 'car'
  const u = db.users[p.userId] || {}
  if (!String(u.phone || '').trim()) fail('PHONE_REQUIRED', '预约需要先绑定手机号')
  // 到店日期必须存具体日期（YYYY-MM-DD）：不再存「今天/明天/周X」文案（2026-12-28）
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p.date || ''))) fail('PARAM', '请选择到店日期')
  if (BOOKING_TIME_SLOTS.indexOf(String(p.time)) < 0) fail('PARAM', '请选择到店时段（08:00-12:00 / 12:00-16:00 / 16:00-20:00）')
  // 门店「禁止预约」日期范围：范围内不可预约
  const block = getBookingBlock(db)
  if (isDateInBookingBlock(String(p.date), block)) {
    fail('DATE_BLOCKED', `该日期（${block.start} 至 ${block.end}）暂停预约，请选择其他日期`)
  }
  // 已过时段不可预约（2026-12-31）：时段结束时间已过
  if (isBookingSlotPast(String(p.date), String(p.time), now())) {
    fail('SLOT_PAST', '该预约时段已过，请选择其他时间')
  }

  // 同一日期同一时段的预约
  const sameDay = (db.bookings || []).filter((b) => b.date === p.date)
  // 同一用户同一时段已有未取消/未完成的预约 → 不允许重复预约（已完成的历史预约不拦）
  const dup = sameDay.find(
    (b) =>
      b.userId === p.userId &&
      ['pending', 'confirmed', 'serving'].indexOf(b.status) >= 0 &&
      normalizeBookingSlot(b.time) === normalizeBookingSlot(p.time)
  )
  if (dup) fail('BOOKING_DUP', '该时段你已有预约')

  // 同一日期同一时段：门店已确认 / 进行中占用，已完成释放、取消释放
  const slot = bookingSlotsInfo(sameDay, p.date).slots.find((x) => x.time === p.time)
  if (slot && slot.full) fail('SLOT_FULL', '该时段已被占用，请换个时段')

  const booking = {
    id: makeNo('bk'),
    // 预约号：13 位（YY + 8 位时间 + 3 位随机），与订单号 JJ… 等长，可直接把前缀换成 JJ 当订单号用
    no: makeNo('YY'),
    userId: p.userId,
    serviceId: list[0].serviceId,
    serviceName,
    category,
    items: list,
    amount,
    duration,
    bayId: p.bayId || '',
    bayName: p.bayName || '门店安排',
    date: p.date,
    time: p.time,
    timeLabel: bookingSlotLabel(p.time),
    carNo: p.carNo || '',
    remark: p.remark || '',
    phone: String(u.phone || '').trim(),
    nickName: u.nickName || '',
    status: 'pending',
    createdAt: now(),
  }
  db.bookings.unshift(booking)
  write(db)
  return clone(booking)
}

function getBookings(userId) {
  const db = read()
  return clone(
    db.bookings
      .filter((b) => b.userId === userId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((b) => Object.assign({}, b, { no: util.bookingNo(b), category: bookingCategoryOf(b) }))
  )
}

/** 预约所属服务分类（2026-12-30）：老数据没有 category 时按项目 / serviceId / 服务名推断 */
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


/**
 * 预约状态文案（2026-12-30 六态）：
 *   pending 门店待确认 / confirmed 门店已确认 / shop_cancelled 门店已取消 / cancelled 已取消 / serving 进行中 / done 已完成
 */
const BOOKING_STATUS_TEXT = {
  pending: '门店待确认',
  confirmed: '门店已确认',
  shop_cancelled: '门店已取消',
  cancelled: '已取消',
  serving: '进行中',
  done: '已完成',
}

/**
 * 预约管理（管理后台，本地版）：预约列表 + 手机号 + 各状态计数
 * 2026-12-30：
 *   - counts 与六个 Tab 一一对应；已取消 = 用户取消 cancelled + 门店取消 shop_cancelled
 *   - counts.active = 待确认 + 已确认 + 进行中（待处理总数）
 */
function adminBookings(p) {
  const db = read()
  const users = db.users || {}
  const status = p && p.status
  const date = p && p.date
  const kw = String((p && p.keyword) || '').trim().toLowerCase()
  const all = (db.bookings || []).slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
  const isCancelled = (b) => b.status === 'cancelled' || b.status === 'shop_cancelled'
  const counts = {
    pending: all.filter((b) => b.status === 'pending').length,
    confirmed: all.filter((b) => b.status === 'confirmed').length,
    serving: all.filter((b) => b.status === 'serving').length,
    done: all.filter((b) => b.status === 'done').length,
    cancelled: all.filter(isCancelled).length,
  }
  counts.active = counts.pending + counts.confirmed + counts.serving

  let rows = all
  if (status && status !== 'all') {
    if (status === 'cancelled') rows = rows.filter(isCancelled)
    else rows = rows.filter((b) => b.status === status)
  }
  if (date) rows = rows.filter((b) => b.date === date)
  rows = rows.map((b) => {
    const u = users[b.userId] || {}
    return Object.assign({}, b, {
      no: util.bookingNo(b),
      phone: b.phone || u.phone || '',
      nickName: b.nickName || u.nickName || '',
      statusText: BOOKING_STATUS_TEXT[b.status] || '门店待确认',
      // 预约分类（2026-12-30）：新单直接存 category；老数据按项目/服务名推断
      category: bookingCategoryOf(b),
      timeText: `${util.bookingDateKey(b)} ${b.time || ''}`.trim(),
      timeLabel: b.timeLabel || bookingSlotLabel(b.time),
      slotText: `${util.bookingDateKey(b)} ${b.timeLabel || bookingSlotLabel(b.time)}`.trim(),
    })
  })
  if (kw) {
    rows = rows.filter((r) =>
      [r.phone, r.nickName, r.carNo, r.serviceName, r.remark].some((v) => String(v || '').toLowerCase().indexOf(kw) >= 0)
    )
  }
  return clone({ list: rows, total: rows.length, counts, block: getBookingBlock(db) })
}

/** 确认预约（管理后台，本地版）：pending → confirmed，用户端「我的预约」才会显示已确认 */
function adminBookingConfirm(bookingId) {
  const db = read()
  const b = (db.bookings || []).find((x) => (x.id || x._id) === bookingId)
  if (!b) fail('BOOKING_NOT_FOUND', '预约不存在')
  if (b.status === 'cancelled') fail('BOOKING_STATUS_INVALID', '用户已取消，不能确认')
  if (b.status === 'shop_cancelled') fail('BOOKING_STATUS_INVALID', '门店已取消，不能确认')
  if (b.status === 'confirmed') fail('BOOKING_STATUS_INVALID', '该预约已确认，请勿重复操作')
  if (b.status === 'serving' || b.status === 'done') fail('BOOKING_STATUS_INVALID', '该预约已开始服务，不能确认')
  b.status = 'confirmed'
  b.confirmedAt = now()
  logAdmin(db, 'booking.confirm', `确认预约 ${b.id}（${b.date || ''} ${b.time || ''}）`)
  write(db)
  return clone(b)
}

/** 取消预约（管理后台，本地版）：门店取消后用户端「我的预约」同步显示已取消 */
function adminBookingCancel(bookingId) {
  const db = read()
  const b = (db.bookings || []).find((x) => (x.id || x._id) === bookingId)
  if (!b) fail('BOOKING_NOT_FOUND', '预约不存在')
  if (b.status === 'shop_cancelled') fail('BOOKING_STATUS_INVALID', '该预约已被门店取消，请勿重复操作')
  if (b.status === 'cancelled') fail('BOOKING_STATUS_INVALID', '用户已取消该预约，无需门店再取消')
  if (b.status === 'serving' || b.status === 'done') fail('BOOKING_STATUS_INVALID', '该预约已开始服务，不能取消')
  b.status = 'shop_cancelled'
  b.cancelledAt = now()
  b.cancelTag = 'shop'
  logAdmin(db, 'booking.cancel', `门店取消预约 ${b.id || b._id}（${b.date || ''} ${b.time || ''}）`)
  write(db)
  return clone(b)
}

/**
 * 预约开始服务（管理后台，本地版）：pending/confirmed → serving，并生成一张进行中的订单。
 * 预约/人工服务不走门禁（不可自己开门），到店后由店员安排工位。
 */
function adminBookingStart(input) {
  const db = read()
  const bookingId = typeof input === 'string' ? input : ((input && input.bookingId) || '')
  const wantBayId = typeof input === 'object' && input ? String(input.bayId || '') : ''
  const b = (db.bookings || []).find((x) => (x.id || x._id) === bookingId)
  if (!b) fail('BOOKING_NOT_FOUND', '预约不存在')
  if (b.status === 'serving') fail('BOOKING_STATUS_INVALID', '该预约已开始服务')
  if (b.status === 'done') fail('BOOKING_STATUS_INVALID', '该预约已完成')
  if (b.status !== 'pending' && b.status !== 'confirmed') fail('BOOKING_STATUS_INVALID', '该预约已取消，不能开始服务')

  // 选择工位（2026-12-31）：空闲工位，或工位管理里「停用保养」的工位；使用中的不可选。
  // 未指定时自动挑一个可用工位（兼容旧调用）。
  let bay = null
  if (wantBayId) {
    bay = (db.bays || []).find((x) => (x.id || x._id) === wantBayId) || null
    if (!bay) fail('BAY_NOT_FOUND', '工位不存在')
    if (bay.status !== 'idle' && bay.status !== 'disabled') {
      fail('BAY_BUSY', `「${bay.name || '该工位'}」正在使用中，请选择空闲或停用保养中的工位`)
    }
  } else {
    bay = (db.bays || []).find((x) => x.status === 'idle') || (db.bays || []).find((x) => x.status === 'disabled') || null
    if (!bay) fail('BAY_BUSY', '当前没有可用工位（空闲或停用保养中），请先释放工位')
  }
  const bayPrevStatus = bay.status === 'disabled' ? 'disabled' : 'idle'

  if (!db.orders) db.orders = []
  const t = now()
  const items = Array.isArray(b.items) ? b.items : []
  const amount = round2(Number(b.amount || 0))
  const orderId = makeNo('JJ')
  const order = {
    id: orderId,
    userId: b.userId,
    serviceId: b.serviceId || (items[0] && items[0].serviceId) || '',
    serviceName: b.serviceName || '预约服务',
    items,
    price: amount,
    totalPrice: amount,
    amount,
    qty: items.reduce((s, x) => s + (Number(x.qty) || 1), 0) || 1,
    bayId: bay.id,
    bayName: bay.name || '门店安排',
    carNo: b.carNo || '',
    payMethod: 'balance',
    status: 'in_progress',
    source: 'booking',
    bookingId,
    bookingNo: b.no || util.bookingNo(b),
    createdAt: t,
    startedAt: t,
    finishedAt: null,
    photos: [],
    paidByCash: 0,
    balanceUsed: 0,
    giftUsed: 0,
  }
  db.orders.unshift(order)
  // 占用工位：其他人扫码/点工位会被拒（使用中），预约本人也不能自行开门
  bay.status = 'busy'
  bay.occupiedBy = b.userId
  bay.orderId = orderId
  bay.startedAt = t
  bay.bookingId = bookingId
  bay.bookingPrevStatus = bayPrevStatus
  b.status = 'serving'
  b.orderId = orderId
  b.bayId = bay.id
  b.bayName = bay.name
  b.startedAt = t
  b.confirmedAt = b.confirmedAt || t
  logAdmin(db, 'booking.start', `预约开始服务 ${bookingId}（${b.date || ''} ${b.time || ''}）→ 订单 ${orderId}，工位 ${bay.name}`)
  write(db)
  return clone({ bookingId, status: 'serving', orderId, order, bayId: bay.id, bayName: bay.name, bayPrevStatus })
}

/**
 * 预约完成（管理后台，本地版，与云端 admin.booking.finish 同构）：
 *   店员补录本次实际做的服务项目 → 余额优先扣（储值→赠送）→ 不足部分由用户现场扫码支付（cashAmount）
 *   - cashAmount < 余额不足部分 → fail PAY_REQUIRED
 *   - 订单记录 paidByCash / balanceUsed / giftUsed / totalPrice，状态 done
 */
function adminBookingFinish(p) {
  const bookingId = (p && p.bookingId) || ''
  if (!bookingId) fail('PARAM', '缺少预约参数')
  const db = read()
  const b = (db.bookings || []).find((x) => (x.id || x._id) === bookingId)
  if (!b) fail('BOOKING_NOT_FOUND', '预约不存在')
  if (b.status === 'done') fail('BOOKING_STATUS_INVALID', '该预约已完成')
  if (b.status !== 'serving') fail('BOOKING_STATUS_INVALID', '请先点「开始」开始服务，再点完成')

  // 本次实际服务项目 + 自定义项目（2026-12-30）：
  //   items 传了就按 items（允许空数组 = 全部换成自定义项目）；没传 items 沿用预约时选的项目
  const customList = normalizeCustomItems(p && p.customItems)
  const raw = Array.isArray(p && p.items) ? p.items : b.items || []
  if (!raw.length && !customList.length) fail('PARAM', '请添加本次服务项目')
  const list = resolveFinishItems(db, raw, customList)
  if (!list.length) fail('PARAM', '请添加本次服务项目')
  const amount = round2(list.reduce((sum, x) => sum + x.price * x.qty, 0))
  const duration = list.reduce((sum, x) => sum + x.duration * x.qty, 0)
  const serviceName = finishServiceName(list)

  const t = now()
  const order = b.orderId ? (db.orders || []).find((o) => o.id === b.orderId) : null
  const paidPrincipal = order ? round2(Number(order.balanceUsed || 0)) : 0
  const paidGift = order ? round2(Number(order.giftUsed || 0)) : 0
  const balancePaid = round2(paidPrincipal + paidGift)
  const needPay = Math.max(0, round2(amount - balancePaid))

  const u = db.users[b.userId] || null
  const balance = round2(Math.max(0, Number((u && u.balance) || 0)))
  const gift = round2(Math.max(0, Number((u && u.giftBalance) || 0)))
  const useBalance = Math.min(needPay, round2(balance + gift))
  const useGift = round2(Math.min(gift, useBalance))
  const usePrincipal = round2(useBalance - useGift)
  const remainAfterBalance = round2(needPay - useBalance)
  const cash = round2(Math.max(0, Number(p.cashAmount) || 0))
  if (remainAfterBalance > 0 && cash + 0.001 < remainAfterBalance) {
    fail('PAY_REQUIRED', `余额不足，还需现场收取 ¥${remainAfterBalance.toFixed(2)}`)
  }
  const cashActual = round2(cash > remainAfterBalance ? remainAfterBalance : cash)

  if (useBalance > 0 && u) {
    u.balance = round2(balance - usePrincipal)
    u.giftBalance = round2(gift - useGift)
    if (!db.balanceLogs) db.balanceLogs = []
    db.balanceLogs.unshift({
      id: 'bl' + now() + Math.floor(Math.random() * 1000),
      userId: b.userId,
      type: 'consume',
      amount: -useBalance,
      balance: u.balance,
      giftBalance: u.giftBalance,
      bonus: useGift,
      title: `预约服务 · ${serviceName}`,
      time: t,
      orderId: b.orderId || '',
      bookingId,
    })
  }

  const totalPaid = round2(useBalance + cashActual)
  if (order) {
    order.serviceName = serviceName
    order.items = list
    order.price = amount
    order.totalPrice = amount
    order.amount = amount
    order.qty = list.reduce((s, x) => s + x.qty, 0) || 1
    order.duration = duration
    order.balanceUsed = round2(paidPrincipal + usePrincipal)
    order.giftUsed = round2(paidGift + useGift)
    order.paidByCash = round2(Number(order.paidByCash || 0) + cashActual)
    order.settled = totalPaid
    order.settleAt = t
    order.status = 'done'
    order.finishedAt = t
  }

  b.status = 'done'
  b.serviceName = serviceName
  b.items = list
  b.amount = amount
  b.duration = duration
  b.cashPaid = cashActual
  b.balancePaid = useBalance
  b.totalPaid = totalPaid
  b.finishedAt = t

  // 预约完成：释放占用的工位（停用保养中的恢复停用，空闲的恢复空闲）
  const usedBay = b.bayId ? (db.bays || []).find((x) => x.id === b.bayId) : null
  if (usedBay && usedBay.orderId === b.orderId) {
    usedBay.status = usedBay.bookingPrevStatus === 'disabled' ? 'disabled' : 'idle'
    usedBay.orderId = null
    usedBay.occupiedBy = null
    usedBay.startedAt = null
    delete usedBay.bookingId
    delete usedBay.bookingPrevStatus
  }
  logAdmin(db, 'booking.finish', `预约完成 ${bookingId}（${serviceName} ¥${amount.toFixed(2)}，余额 ¥${useBalance.toFixed(2)} + 现场实付 ¥${cashActual.toFixed(2)}）`)
  write(db)
  return clone({
    bookingId,
    status: 'done',
    serviceName,
    amount,
    balancePaid: useBalance,
    cashPaid: cashActual,
    totalPaid,
    needPay: remainAfterBalance,
  })
}

/** 删除预约（管理后台，本地版）：按 id 移除 */
function adminBookingDelete(bookingId) {
  const db = read()
  const idx = (db.bookings || []).findIndex((x) => (x.id || x._id) === bookingId)
  if (idx < 0) fail('BOOKING_NOT_FOUND', '预约不存在')
  const removed = db.bookings.splice(idx, 1)[0]
  write(db)
  return clone({ bookingId, deleted: true, removed })
}

function cancelBooking(bookingId) {
  const db = read()
  const b = db.bookings.find((x) => x.id === bookingId)
  if (!b) fail('BOOKING_NOT_FOUND', '预约不存在')
  // 已开始服务 / 已完成（2026-12-30）：已生成洗车订单，用户端只查看，不能自行取消
  if (b.status === 'serving' || b.status === 'done') {
    fail('BOOKING_STATUS_INVALID', '预约已开始服务，不能取消，请联系门店处理')
  }
  if (b.status === 'cancelled' || b.status === 'shop_cancelled') return clone(b)
  b.status = 'cancelled'
  b.cancelledAt = now()
  write(db)
  return clone(b)
}

/* ---------------------------- 排队 ---------------------------- */

function getQueue() {
  const db = read()
  const serving = db.queue.filter((q) => q.status === 'serving')
  return clone({
    waiting: db.queue.filter((q) => q.status === 'waiting'),
    // 已叫号的号码：用户端要能看到「叫到你了」
    called: db.queue.filter((q) => q.status === 'called'),
    serving,
    // 兼容旧字段：当前正在服务的号码
    current: serving[0] || null,
  })
}

function takeQueueNumber(userId) {
  const db = read()
  // 等待中、已叫号、服务中都算「已在队列」，避免一人同时占多个号
  const exist = db.queue.find(
    (q) => q.userId === userId && ['waiting', 'called', 'serving'].indexOf(q.status) >= 0
  )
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
  const u = db.users[p.userId]
  if (u.giftBalance === undefined) u.giftBalance = 0
  // 本金进储值余额，赠送单独记到赠送余额
  u.balance = Math.round((Number(u.balance || 0) + amount) * 100) / 100
  u.giftBalance = Math.round((Number(u.giftBalance || 0) + gift) * 100) / 100
  db.balanceLogs.unshift({
    id: 'bl' + now(),
    userId: p.userId,
    type: 'recharge',
    amount: total,
    balance: u.balance,
    giftBalance: u.giftBalance,
    title: gift > 0 ? `储值充值 ¥${amount}（赠送 ¥${gift}）` : `储值充值 ¥${amount}`,
    time: now(),
    orderId: '',
  })
  write(db)
  return {
    amount,
    gift,
    balance: u.balance,
    giftBalance: u.giftBalance,
    totalBalance: Math.round((u.balance + u.giftBalance) * 100) / 100,
  }
}

/* ---------------- 充值档位（2026-12-29：店主可在「门店管理 → 充值管理」设置固定金额与赠送金额） ---------------- */

/** 默认充值档位（店主没设置过时使用） */
const DEFAULT_RECHARGE_PLANS = [
  { amount: 100, gift: 0 },
  { amount: 200, gift: 0 },
  { amount: 300, gift: 0 },
  { amount: 500, gift: 80 },
  { amount: 1000, gift: 200 },
  { amount: 2000, gift: 500 },
]

/** 规整充值档位（全部由店主自定义，仅防非法数值）：充值金额 > 0、赠送金额 >= 0 */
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

/** 当前生效的充值档位（没设置过 → 默认档位） */
function getRechargePlans() {
  const db = read()
  const plans = sanitizeRechargePlans((db.shop && db.shop.rechargePlans) || null)
  return plans && plans.length ? plans : clone(DEFAULT_RECHARGE_PLANS)
}

/** 按充值金额匹配赠送：取「不超过该金额的最大档位」的赠送金额 */
function giftOfAmount(plans, amount) {
  let gift = 0
  ;(plans || []).forEach((p) => {
    if (amount >= Number(p.amount || 0)) gift = Number(p.gift || 0)
  })
  return gift
}

/** 充值赠送规则：按门店设置的充值档位计算 */
function getGift(amount) {
  return giftOfAmount(getRechargePlans(), Number(amount) || 0)
}

/** 门店管理端：读取充值档位 */
function adminRechargePlans() {
  return clone(getRechargePlans())
}

/** 门店管理端：保存充值档位（本地演示版，仅校验后写入本机数据） */
function saveRechargePlans(plans) {
  if (!Array.isArray(plans) || !plans.length) fail('PLANS_INVALID', '至少设置 1 个充值档位')
  const clean = sanitizeRechargePlans(plans)
  if (!clean) fail('PLANS_INVALID', '充值金额需大于 0，赠送金额不能为负数')
  const db = read()
  if (!db.shop) db.shop = {}
  db.shop.rechargePlans = clean
  logAdmin(db, 'recharge.plans.save', `设置充值档位：${clean.map((p) => `充${p.amount}送${p.gift}`).join(' / ')}`)
  write(db)
  return clone(clean)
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

/* ---------------------------- 门店管理端 ---------------------------- */

/**
 * 管理端所有写操作都会经过这里，统一留痕。
 * 真实场景应记录操作人 openid；本地模式只有一台设备，用 staff 占位。
 */
function logAdmin(db, action, detail) {
  if (!db.adminLogs) db.adminLogs = []
  db.adminLogs.unshift({
    id: 'al' + now() + Math.floor(Math.random() * 1000),
    action,
    detail: detail || '',
    operator: 'staff',
    time: now(),
  })
  if (db.adminLogs.length > 200) db.adminLogs = db.adminLogs.slice(0, 200)

  // 同步写进审计日志（本地演示模式），这样「审计中心」能看到完整的店员/店主操作
  ensureAudit(db)
  const a = localActor()
  db.auditLogs.unshift({
    id: 'au' + now() + Math.floor(Math.random() * 1000),
    action,
    actorRole: a.role,
    actorId: a.id,
    actorName: a.name,
    ok: true,
    errorCode: 0,
    errorMsg: '',
    summary: detail || '',
    time: now(),
  })
  if (db.auditLogs.length > 500) db.auditLogs = db.auditLogs.slice(0, 500)
}

/** 今天 00:00 的时间戳 */
function dayKeyToday(ts) {
  const d = new Date((ts || now()) + 8 * 3600 * 1000)
  const p2 = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`
}

function startOfDay(offset) {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  if (offset) d.setDate(d.getDate() + offset)
  return d.getTime()
}

/** 某用户在某个时间段的消费合计（不含取消） */
function sumAmount(list) {
  return Math.round(list.reduce((s, o) => s + Number(o.price || 0), 0) * 100) / 100
}

/**
 * 经营看板
 * 只统计「未取消」订单，取消单不计入营业额——这点和财务口径必须一致，
 * 否则店员看到的数字和后台对不上。
 */
function adminSummary() {
  const db = read()
  const t0 = startOfDay()
  const todayAll = db.orders.filter((o) => o.createdAt >= t0)
  const todayValid = todayAll.filter((o) => o.status !== 'cancelled')

  const bays = db.bays || []
  const queue = db.queue || []
  const users = Object.keys(db.users || {}).map((k) => db.users[k])

  // 近 7 天趋势：用于看板的最小柱状图，不引图表库
  const trend = []
  let maxAmount = 0
  for (let i = 6; i >= 0; i--) {
    const s = startOfDay(-i)
    const e = s + 86400000
    const list = db.orders.filter((o) => o.createdAt >= s && o.createdAt < e && o.status !== 'cancelled')
    const amount = sumAmount(list)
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

  return {
    today: {
      revenue: sumAmount(todayValid),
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
    bookings: (function () {
      const list = db.bookings || []
      const pending = list.filter((b) => b.status === 'pending').length
      const confirmed = list.filter((b) => b.status === 'confirmed').length
      const serving = list.filter((b) => b.status === 'serving').length
      return {
        // 待处理总数 = 待确认 + 已确认 + 进行中（确认后角标不会立刻清零，要走完整流程）
        pending,
        confirmed,
        serving,
        active: pending + confirmed + serving,
        total: pending + confirmed + serving,
        today: list.filter((b) => (b.status === 'pending' || b.status === 'confirmed' || b.status === 'serving') && b.date === dayKeyToday()).length,
      }
    })(),
    // 洗车超时提醒（2026-12-30）：自助洗车 >3 小时未结束，待员工确认
    reminders: {
      pending: (db.washReminders || []).filter((x) => x.status === 'pending').length,
    },
    trend,
    recent: db.orders
      .slice()
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 6)
      .map((o) => decorateOrder(db, o)),
  }
}

/** 营业额查询允许的最长区间：1 年（366 天，含闰年） */
const REVENUE_MAX_DAYS = 366

/**
 * 营业额查询 + 导出数据（管理后台，本地版，2026-12-30 新增）
 *   payload: { start, end } 'YYYY-MM-DD'（北京时间自然日），默认近 30 天，最长 366 天
 *   口径与「今日营业额」一致：取消单不计入营业额；净营业额 = 营业额 − 已退款金额
 */
function adminRevenue(p) {
  const db = read()
  const today = dayKeyToday()
  const end = String((p && p.end) || '').trim() || today
  const start = String((p && p.start) || '').trim() || dayKeyToday(now() - 29 * 86400000)
  const s = util.dayStart(start)
  const e0 = util.dayStart(end)
  if (!s || !e0 || dayKeyToday(s) !== start || dayKeyToday(e0) !== end) fail('DATE_INVALID', '日期格式不正确，请使用 YYYY-MM-DD')
  if (s > e0) fail('DATE_INVALID', '开始日期不能晚于结束日期')
  const days = Math.round((e0 - s) / 86400000) + 1
  if (days > REVENUE_MAX_DAYS) fail('DATE_RANGE_TOO_LONG', '查询区间最长 1 年（366 天），请缩短日期范围')
  const to = e0 + 86400000 - 1

  const all = (db.orders || []).filter((o) => {
    const t = o.createdAt || 0
    return t >= s && t <= to
  })
  const valid = all.filter((o) => o.status !== 'cancelled')
  const refunded = valid.filter((o) => o.refunded)
  const revenue = round2(sumAmount(valid))
  const refundAmount = round2(refunded.reduce((sum, o) => sum + Number(o.refundAmount || 0), 0))
  const orderCount = valid.length
  const users = db.users || {}
  const list = valid
    .slice()
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .map((o) => {
      const u = users[o.userId] || {}
      return {
        id: o.id || o._id,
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

  return clone({
    start,
    end,
    days,
    total: list.length,
    truncated: false,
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

/** 给订单补上展示字段，避免页面各自拼装 */
function decorateOrder(db, o) {
  const u = (db.users && db.users[o.userId]) || {}
  return clone(
    Object.assign({}, o, {
      nickName: u.nickName || '车主',
      phone: u.phone || '',
      // 是否可退款：已支付/洗车中/已完成且未退过
      canRefund: ['paid', 'in_progress', 'done'].indexOf(o.status) >= 0 && !o.refunded,
    })
  )
}

/* ---------- 工位 ---------- */

/** 工位列表（带当前订单摘要） */
function adminBays() {
  const db = read()
  return clone(
    db.bays.map((b) => {
      const order = b.orderId ? db.orders.find((o) => o.id === b.orderId) : null
      const u = order ? (db.users[order.userId] || {}) : {}
      let usedMin = 0
      if (order && order.startedAt) {
        usedMin = Math.max(0, Math.floor((now() - order.startedAt) / 60000))
      }
      return Object.assign({}, b, {
        order: order
          ? {
              id: order.id,
              carNo: order.carNo || (u.carNo || ''),
              serviceName: order.serviceName,
              status: order.status,
            }
          : null,
        usedMin,
        // 超时提醒：自助 15 分钟、人工按时长，超过 1.5 倍就标黄
        overtime: order && order.duration ? usedMin > order.duration * 1.5 : false,
      })
    })
  )
}

/** 启用 / 停用（巡检、保养时用）。使用中的工位必须先释放，避免用户被莫名中断 */
function toggleBay(bayId) {
  const db = read()
  const bay = db.bays.find((b) => b.id === bayId)
  if (!bay) fail('BAY_NOT_FOUND', '工位不存在')
  if (bay.status === 'busy') fail('BAY_BUSY', '该工位正在使用中，请先强制释放')

  bay.status = bay.status === 'disabled' ? 'idle' : 'disabled'
  logAdmin(db, 'bay.toggle', `${bay.name} → ${bay.status === 'disabled' ? '停用' : '启用'}`)
  write(db)
  return clone(bay)
}

/**
 * 强制释放工位。
 * 有进行中订单时会连带取消该订单，储值支付的自动原路退回——
 * 这是「设备故障导致洗不了」时店员唯一的止损手段。
 */
function releaseBay(bayId, reason) {
  const db = read()
  const bay = db.bays.find((b) => b.id === bayId)
  if (!bay) fail('BAY_NOT_FOUND', '工位不存在')

  const orderId = bay.orderId
  if (orderId) {
    const order = db.orders.find((o) => o.id === orderId)
    if (order && order.status !== 'done' && order.status !== 'cancelled') {
      if (order.source === 'booking' || order.bookingId) {
        // 预约服务单：不能走用户取消（会抛 ORDER_BOOKING_LOCKED），门店释放时直接取消订单与预约
        order.status = 'cancelled'
        order.cancelReason = reason || '门店强制释放工位'
        order.cancelledAt = now()
        const bk = (db.bookings || []).find((x) => (x.id || x._id) === order.bookingId)
        if (bk && bk.status === 'serving') {
          bk.status = 'shop_cancelled'
          bk.cancelledAt = now()
          bk.cancelTag = 'shop'
          bk.cancelReason = order.cancelReason
        }
      } else {
        cancelOrder(orderId, reason || '门店强制释放工位')
      }
    } else if (order) {
      // 已完成的订单只是占着工位没释放
      order.bayReleased = true
    }
  }

  const db2 = read()
  const bay2 = db2.bays.find((b) => b.id === bayId)
  bay2.status = bay.bookingPrevStatus === 'disabled' ? 'disabled' : (bay2.status === 'disabled' ? 'disabled' : 'idle')
  bay2.orderId = null
  bay2.occupiedBy = null
  bay2.startedAt = null
  delete bay2.bookingId
  delete bay2.bookingPrevStatus
  logAdmin(db2, 'bay.release', `${bay2.name} 强制释放${orderId ? '，订单 ' + orderId : ''}（${reason || '未填原因'}）`)
  write(db2)
  return clone(bay2)
}

/**
 * 门店手动开门（本地模式，与云端 admin.bay.open 同构）：
 *   只记一次开门记录，不计费、不建订单、不改工位状态/占用、不动计时。
 *   停用工位不能开；同一工位 3 秒内重复点按视为误触。
 */
function adminBayOpen(bayId) {
  const db = read()
  const bay = db.bays.find((b) => b.id === bayId)
  if (!bay) fail('BAY_NOT_FOUND', '工位不存在')
  if (bay.status === 'disabled') fail('BAY_DISABLED', '该工位已停用，请先恢复启用再开门')

  const t = now()
  const gateId = gateIdOf(bay)
  const last = Number(bay.lastManualOpenAt) || 0
  if (last && t - last < 3000) fail('TOO_FAST', '开门指令刚下发，请 3 秒后再试')

  bay.lastManualOpenAt = t
  const reqId = makeNo('GM')
  db.doorLogs.unshift({
    id: 'd' + t,
    type: 'gate',
    mode: 'manual',
    source: 'admin',
    userId: 'staff',
    bayId: bay.id,
    gateId,
    reqId,
    ok: true,
    timeFee: 0,
    time: t,
  })
  logAdmin(db, 'bay.open', `${bay.name} 手动开门（不计费，门号 ${gateId}）`)
  write(db)
  return clone({ bayId: bay.id, bayName: bay.name, gateId, reqId, opened: true, manual: true })
}

/* ---------- 排号叫号 ---------- */

/** 队列全量视图：等待 / 已叫号 / 服务中 */
function adminQueue() {
  const db = read()
  const decorate = (q) => {
    const u = db.users[q.userId] || {}
    const bay = q.bayId ? db.bays.find((b) => b.id === q.bayId) : null
    return clone(
      Object.assign({}, q, {
        nickName: u.nickName || '车主',
        phone: u.phone || '',
        waitMin: Math.max(0, Math.floor((now() - q.createdAt) / 60000)),
        bayName: bay ? bay.name : '',
      })
    )
  }
  const byTime = (a, b) => a.createdAt - b.createdAt
  return {
    waiting: db.queue.filter((q) => q.status === 'waiting').sort(byTime).map(decorate),
    called: db.queue.filter((q) => q.status === 'called').sort(byTime).map(decorate),
    serving: db.queue.filter((q) => q.status === 'serving').sort(byTime).map(decorate),
    idleBays: db.bays.filter((b) => b.status === 'idle').map((b) => ({ id: b.id, name: b.name })),
  }
}

/** 叫号：等待 → 已叫号，可指定工位 */
function callQueue(queueId, bayId) {
  const db = read()
  const q = db.queue.find((x) => x.id === queueId)
  if (!q) fail('QUEUE_NOT_FOUND', '排队记录不存在')
  if (q.status !== 'waiting') fail('QUEUE_STATUS_INVALID', '该号码当前不是等待状态')

  if (bayId) {
    const bay = db.bays.find((b) => b.id === bayId)
    if (!bay) fail('BAY_NOT_FOUND', '工位不存在')
    if (bay.status === 'disabled') fail('BAY_DISABLED', '该工位已停用')
    if (bay.status === 'busy') fail('BAY_BUSY', '该工位正在使用中')
  }

  q.status = 'called'
  q.calledAt = now()
  q.bayId = bayId || ''
  logAdmin(db, 'queue.call', `叫号 ${q.no}`)
  write(db)
  return clone(q)
}

/** 过号：等待/已叫号 → 已过号。叫号 3 分钟未到，由店员手动处理 */
function skipQueue(queueId, reason) {
  const db = read()
  const q = db.queue.find((x) => x.id === queueId)
  if (!q) fail('QUEUE_NOT_FOUND', '排队记录不存在')
  if (q.status === 'done') fail('QUEUE_DONE', '该号码已完成服务')
  if (q.status === 'skipped') return clone(q)

  q.status = 'skipped'
  q.skippedAt = now()
  q.skipReason = reason || '超时未到'
  logAdmin(db, 'queue.skip', `过号 ${q.no}（${q.skipReason}）`)
  write(db)
  return clone(q)
}

/** 开始服务：已叫号 → 服务中，并把工位置为占用 */
function startQueueService(queueId) {
  const db = read()
  const q = db.queue.find((x) => x.id === queueId)
  if (!q) fail('QUEUE_NOT_FOUND', '排队记录不存在')
  if (q.status !== 'called') fail('QUEUE_STATUS_INVALID', '请先叫号再开始服务')

  q.status = 'serving'
  q.startedAt = now()

  if (q.bayId) {
    const bay = db.bays.find((b) => b.id === q.bayId)
    if (bay) {
      if (bay.status === 'busy' && bay.orderId) fail('BAY_BUSY', '该工位刚被占用，请换一个')
      bay.status = 'busy'
      bay.orderId = ''
    }
  }
  logAdmin(db, 'queue.start', `${q.no} 开始服务${q.bayId ? '（' + q.bayId + '）' : ''}`)
  write(db)
  return clone(q)
}

/** 完成服务：服务中 → 已完成，释放工位 */
function finishQueueService(queueId) {
  const db = read()
  const q = db.queue.find((x) => x.id === queueId)
  if (!q) fail('QUEUE_NOT_FOUND', '排队记录不存在')
  if (q.status !== 'serving') fail('QUEUE_STATUS_INVALID', '该号码不在服务中')

  q.status = 'done'
  q.finishedAt = now()

  if (q.bayId) {
    const bay = db.bays.find((b) => b.id === q.bayId)
    // 只释放「本队列占用」的工位，避免误放正在洗车的付费订单工位
    if (bay && bay.status === 'busy' && !bay.orderId) {
      bay.status = 'idle'
    }
  }
  logAdmin(db, 'queue.finish', `${q.no} 完成服务`)
  write(db)
  return clone(q)
}

/* ---------- 自助洗车超时提醒（2026-12-30） ---------- */

const WASH_TIMEOUT_MS = 3 * 60 * 60 * 1000

/**
 * 扫一批超时提醒（本地同构云端定时任务）：自助计时单 in_progress 且开始超过 3 小时 → 建 pending 提醒；
 * 预约/人工服务单不参与（gateBilling !== true 的直接跳过）。返回 { created }
 */
function scanWashReminders() {
  const db = read()
  if (!Array.isArray(db.washReminders)) db.washReminders = []
  const t = now()
  const exist = new Set(db.washReminders.filter((x) => x.status === 'pending').map((x) => x.orderId))
  let created = 0
  for (const o of db.orders || []) {
    if (o.status !== 'in_progress' || o.gateBilling !== true) continue
    const st = Number(o.startedAt || o.billingStartAt || 0)
    if (!st || t - st < WASH_TIMEOUT_MS) continue
    if (exist.has(o.id)) continue
    const u = (db.users && db.users[o.userId]) || {}
    db.washReminders.unshift({
      id: 'wr' + t + Math.floor(Math.random() * 1000),
      orderId: o.id,
      bayId: o.bayId || '',
      bayName: o.bayName || '',
      userId: o.userId || '',
      nickName: u.nickName || '',
      phone: u.phone || '',
      carNo: o.carNo || '',
      serviceName: o.serviceName || '自助洗车',
      startedAt: st,
      hours: Math.floor((t - st) / 3600000),
      status: 'pending',
      createdAt: t,
    })
    created++
  }
  if (created) write(db)
  return { created }
}

/** 管理端：洗车提醒列表 */
function adminWashReminders(p) {
  const db = read()
  const status = (p && p.status) || 'pending'
  let list = (db.washReminders || []).slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
  if (status !== 'all') list = list.filter((x) => x.status === status)
  return clone({
    list: list.map((x) => Object.assign({}, x, {
      statusText:
        x.status === 'released' ? '已释放工位' : x.status === 'continue' ? '已确认继续' : x.status === 'pending' ? '待确认' : '已处理',
      hours: Math.max(1, Math.floor((now() - Number(x.startedAt || x.createdAt || now())) / 3600000)),
      startedText: util.formatDateTime(x.startedAt || 0),
      createdText: util.formatDateTime(x.createdAt || 0),
      confirmedText: x.confirmedAt ? util.formatDateTime(x.confirmedAt) : '',
    })),
    total: list.length,
  })
}

/** 管理端：处理洗车超时提醒（continue 继续 / release 释放工位） */
function adminWashReminderHandle(p) {
  const rid = p && p.reminderId
  if (!rid) fail('PARAM', '缺少提醒参数')
  const db = read()
  const r = (db.washReminders || []).find((x) => x.id === rid)
  if (!r) fail('REMINDER_NOT_FOUND', '提醒不存在')
  if (r.status && r.status !== 'pending') fail('REMINDER_HANDLED', '该提醒已处理过')
  const t = now()
  const act = p.action === 'release' ? 'release' : 'continue'
  if (act === 'release') {
    const bay = (db.bays || []).find((b) => b.id === r.bayId)
    if (bay && bay.status === 'busy') {
      bay.status = 'idle'
      bay.occupiedBy = null
      bay.orderId = null
      bay.startedAt = null
      bay.lastOpenAt = t
    }
    const order = (db.orders || []).find((o) => o.id === r.orderId)
    if (order && order.status === 'in_progress') {
      const u = db.users[order.userId] || {}
      const usedSeconds = Math.max(0, Math.floor((t - Number(order.startedAt || t)) / 1000))
      const overtimeFee = calcGateOvertimeFee(usedSeconds)
      const extrasAmount = round2(Number(order.extrasAmount || 0))
      const startFee = Number(order.startFee != null ? order.startFee : GATE_BILLING.startFee)
      const totalPrice = round2(startFee + overtimeFee + extrasAmount)
      const settle = round2(overtimeFee + extrasAmount)
      let paid = { ok: true, usePrincipal: 0, useGift: 0, debt: 0 }
      if (settle > 0 && u.id) {
        paid = gateCharge(db, u, settle, { allowNegative: true, title: '自助洗车 · 门店释放工位结算', orderId: order.id })
      }
      // 结算后的未清欠费 = 本次结算未付部分（同 gateFinish：不重复累加旧 debt）
      const newDebt = round2(paid.ok ? paid.debt : Number(order.debt || 0))
      order.status = newDebt > 0 ? 'unpaid' : 'done'
      order.finishedAt = t
      order.usedSeconds = usedSeconds
      order.timeFee = overtimeFee
      order.totalPrice = totalPrice
      order.price = totalPrice
      order.balanceUsed = round2(Number(order.balanceUsed || 0) + (paid.ok ? paid.usePrincipal : 0))
      order.giftUsed = round2(Number(order.giftUsed || 0) + (paid.ok ? paid.useGift : 0))
      order.debt = newDebt
      order.releaseByAdmin = true
    }
  }
  r.status = act === 'release' ? 'released' : 'continue'
  r.confirmedAt = t
  logAdmin(db, 'wash.reminder.' + act, `洗车超时提醒：${r.bayName || r.bayId || ''} 订单 ${r.orderId || ''} → ${act === 'release' ? '释放工位' : '确认继续'}`)
  write(db)
  return clone({ reminderId: rid, action: act })
}

/* ---------- 订单 ---------- */

/**
 * 订单查询（全量，不限用户）
 * @param {object} p { status, keyword }
 */
function adminOrders(p) {
  const db = read()
  const status = (p && p.status) || 'all'
  const kw = ((p && p.keyword) || '').trim().toUpperCase()

  let list = db.orders.slice().sort((a, b) => b.createdAt - a.createdAt)
  if (status !== 'all') list = list.filter((o) => o.status === status)
  if (kw) {
    list = list.filter((o) => {
      const hay = [o.id, o.carNo, o.serviceName].join(' ').toUpperCase()
      return hay.indexOf(kw) >= 0
    })
  }

  // 口径统计：只算未取消
  const valid = list.filter((o) => o.status !== 'cancelled')
  return {
    list: list.map((o) => decorateOrder(db, o)),
    stats: {
      count: list.length,
      amount: sumAmount(valid),
    },
  }
}

/**
 * 门店退款（2026-12-28：老板要求退款需填写「退款金额 + 原因」）。
 * amount 默认 = 订单金额（全额）；传了就按该金额退（0 < amount ≤ 订单金额）。
 * - 未完成订单：取消并释放工位，按金额退回余额
 * - 已完成订单：订单不能取消（已提供服务），只标记 refunded + refundAmount 并退款
 * - 微信支付订单：需调商户退款接口，这里标记待退款，由 pay-notify 或人工处理
 */
function refundOrder(orderId, reason, amount) {
  const db = read()
  const order = db.orders.find((o) => o.id === orderId)
  if (!order) fail('ORDER_NOT_FOUND', '订单不存在')
  if (order.refunded) fail('ORDER_REFUNDED', '该订单已退款，请勿重复操作')
  if (['paid', 'in_progress', 'done'].indexOf(order.status) < 0) {
    fail('ORDER_STATUS_INVALID', '该订单当前状态不可退款')
  }

  const total = Number(order.price || 0)
  const rawAmount = amount === undefined || amount === null || amount === '' ? total : Number(amount)
  const refundAmount = Math.round(rawAmount * 100) / 100
  if (!isFinite(refundAmount) || refundAmount <= 0) fail('AMOUNT_INVALID', '退款金额需大于 0')
  if (refundAmount > total + 0.001) {
    fail('AMOUNT_INVALID', `退款金额不能超过订单金额 ¥${total.toFixed(2)}`)
  }

  const isBalance = order.payMethod === 'balance'
  const wasDone = order.status === 'done'
  // 该单当时用掉的赠送余额：按「先退本金、再退赠送」拆分退回，退不超原支付构成
  const giftUsed = Math.min(Math.max(Number(order.giftUsed || 0), 0), total)
  const backPrincipal = Math.min(refundAmount, Math.round((total - giftUsed) * 100) / 100)
  const backGift = Math.round((refundAmount - backPrincipal) * 100) / 100

  if (wasDone) {
    // 已完成的订单保留状态，避免财务口径里「完成的单消失」
    order.refunded = true
    order.refundAt = now()
    order.refundReason = reason || '门店退款'
    order.refundAmount = refundAmount
  } else {
    // 未完成：取消订单 + 释放工位（余额按本次金额退回，不再走 cancelOrder 的全额退回）
    order.status = 'cancelled'
    order.cancelReason = reason || '门店退款'
    order.cancelledAt = now()
    order.refunded = true
    order.refundAt = now()
    order.refundReason = reason || '门店退款'
    order.refundAmount = refundAmount
    const bay = db.bays.find((b) => b.orderId === orderId)
    if (bay) {
      bay.status = 'idle'
      bay.orderId = null
    }
  }

  logAdmin(
    db,
    'order.refund',
    `订单退款 ${order.id}（¥${refundAmount}${Math.abs(refundAmount - total) > 0.001 ? ' / 原单 ¥' + total.toFixed(2) : ''}${reason ? '，' + reason : ''}）`
  )
  write(db)

  if (isBalance) {
    changeBalance(order.userId, refundAmount, `门店退款 · ${order.serviceName}`, order.id, backGift)
  }

  return clone(
    Object.assign({}, getOrder(orderId), {
      refundAmount,
      refundChannel: isBalance ? '储值余额' : '微信支付（需调商户退款接口）',
    })
  )
}

/* ---------- 会员 ---------- */

/**
 * 会员查询
 * @param {string} keyword 手机号 / 昵称 / 车牌，留空返回最近注册的 20 位
 */
/**
 * 会员查询。
 * @param {string} keyword 手机号 / 昵称 / 车牌
 * @param {{from?:string,to?:string}} range 可选时间区间（YYYY-MM-DD，按订单创建时间的北京时间自然日）
 *   传了区间 → 只返回区间内有消费的会员，orderCount/totalSpent 也按区间内订单统计
 */
function searchMembers(keyword, range) {
  const db = read()
  const kw = (keyword || '').trim().toUpperCase()
  let users = Object.keys(db.users || {}).map((k) => db.users[k])

  if (kw) {
    const hit = {}
    users.forEach((u) => {
      const hay = [u.phone, u.nickName, u.carNo].join(' ').toUpperCase()
      if (hay.indexOf(kw) >= 0) hit[u.id] = true
    })
    // 兜底：用户档案没绑车牌时，用历史订单里的车牌找——
    // 店员最常用的搜索方式就是「按车牌找人」，搜不到等于功能失效
    db.orders.forEach((o) => {
      if (o.carNo && String(o.carNo).toUpperCase().indexOf(kw) >= 0) hit[o.userId] = true
    })
    users = users.filter((u) => hit[u.id])
  }

  const from = util.dayStart(range && range.from)
  const to = util.dayEnd(range && range.to)
  const hasRange = !!(from || to)

  users.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))

  let rows = users.map((u) => {
    const all = db.orders.filter((o) => o.userId === u.id && o.status !== 'cancelled')
    const mine = hasRange
      ? all.filter((o) => {
          const t = o.createdAt || 0
          if (from && t < from) return false
          if (to && t > to) return false
          return true
        })
      : all
    const logs = db.balanceLogs.filter((l) => l.userId === u.id)
    return clone(
      Object.assign({}, u, {
        orderCount: mine.length,
        totalSpent: sumAmount(mine),
        lastOrderAt: mine.length ? Math.max.apply(null, mine.map((o) => o.createdAt)) : 0,
        logCount: logs.length,
        giftBalance: Number(u.giftBalance || 0),
        totalBalance: Math.round((Number(u.balance || 0) + Number(u.giftBalance || 0)) * 100) / 100,
      })
    )
  })

  // 指定了时间区间：只保留区间内有消费的会员（没消费的不算）
  if (hasRange) rows = rows.filter((r) => r.orderCount > 0)

  return rows.slice(0, 30)
}

/**
 * 店员调整余额（补偿、赠送、纠错）。
 * 强制要求填写原因，且金额不能为 0——避免变成「随手改余额」的后门。
 */
function adjustBalance(userId, amount, reason, kind) {
  const db = read()
  const user = db.users[userId]
  if (!user) fail('USER_NOT_FOUND', '会员不存在')
  if (user.giftBalance === undefined) user.giftBalance = 0

  const val = Math.round(Number(amount) * 100) / 100
  if (!val) fail('AMOUNT_INVALID', '调整金额不能为 0')
  if (!reason || String(reason).trim().length < 2) fail('REASON_REQUIRED', '请填写调整原因')

  // kind: 'balance'（默认，储值本金）| 'gift'（赠送余额）
  const isGift = kind === 'gift'
  const next = Math.round((Number(isGift ? user.giftBalance : user.balance) + val) * 100) / 100
  if (next < 0) fail('BALANCE_NOT_ENOUGH', isGift ? '调整后赠送余额不能为负数' : '调整后余额不能为负数')

  if (isGift) user.giftBalance = next
  else user.balance = next

  db.balanceLogs.unshift({
    id: 'bl' + now() + Math.floor(Math.random() * 1000),
    userId,
    type: 'adjust',
    amount: val,
    balance: Number(user.balance || 0),
    giftBalance: Number(user.giftBalance || 0),
    title: isGift ? `门店调整（赠送余额）：${reason.trim()}` : `门店调整：${reason.trim()}`,
    time: now(),
    orderId: '',
  })
  logAdmin(db, 'member.adjust', `${user.nickName || userId} ${isGift ? '赠送余额' : '余额'} ${val > 0 ? '+' : ''}${val}（${reason.trim()}）`)
  write(db)
  return { balance: Number(user.balance || 0), giftBalance: Number(user.giftBalance || 0), amount: val }
}

/** 会员余额流水（管理端用，与用户端 getBalanceLogs 一致但带操作留痕） */
function memberLogs(userId) {
  const db = read()
  return clone(db.balanceLogs.filter((l) => l.userId === userId).slice(0, 30))
}

/** 管理操作日志，用于事后追溯 */
function adminLogs(limit) {
  const db = read()
  return clone((db.adminLogs || []).slice(0, limit || 30))
}

/* ---------------------------- 审计与运营分析（本地演示模式） ---------------------------- */

const VISIT_CONTINUOUS_MS = 120 * 1000
const VISIT_GAP_MS = 10 * 60 * 1000

/** 本地演示：每次写操作记一条审计（时间正序追加，读时倒序） */
function ensureAudit(db) {
  if (!Array.isArray(db.auditLogs)) db.auditLogs = []
  if (!db.deviceUsage) db.deviceUsage = {}
  if (!db.dauDaily) db.dauDaily = {}

  // 首次升级：把管理操作日志补进审计，避免演示数据里表是空的
  if (!db.auditSeeded) {
    db.auditSeeded = true
    ;(db.adminLogs || []).forEach((l) => {
      db.auditLogs.push({
        id: 'au_' + (l.id || now()),
        action: l.action,
        actorRole: 'staff',
        actorId: '',
        actorName: l.operator || 'staff',
        ok: true,
        errorCode: 0,
        errorMsg: '',
        summary: l.detail || '',
        time: l.time || now(),
      })
    })
  }
  return db
}

/** 当前本地用户角色（本地演示：默认 owner） */
function localRole() {
  try {
    const r = wx.getStorageSync('jingjie_staff_role')
    return r || 'owner'
  } catch (e) {
    return 'owner'
  }
}

function localActor() {
  return { id: 'u_demo_001', name: '本机演示', role: localRole() }
}

function recordAudit(action, okFlag, errorMsg, summary) {
  const db = ensureAudit(read())
  const a = localActor()
  db.auditLogs.unshift({
    id: 'au' + now() + Math.floor(Math.random() * 1000),
    action,
    actorRole: a.role,
    actorId: a.id,
    actorName: a.name,
    ok: !!okFlag,
    errorCode: okFlag ? 0 : 1,
    errorMsg: errorMsg || '',
    summary: summary || '',
    time: now(),
  })
  if (db.auditLogs.length > 500) db.auditLogs = db.auditLogs.slice(0, 500)
  write(db)
}

/** 记录一次本地访问（演示模式用） */
function recordVisitLocal() {
  const db = ensureAudit(read())
  const t = now()
  const day = localDayKey(t)
  const key = 'u_demo_001'
  const prev = db.deviceUsage[key] || null
  let sec = Number((prev && prev.activeSeconds) || 0)
  if (prev && prev.lastAt && t - prev.lastAt <= VISIT_CONTINUOUS_MS) {
    sec += Math.round((t - prev.lastAt) / 1000)
  }
  db.deviceUsage[key] = {
    openid: 'demo_openid',
    userId: key,
    role: localRole(),
    lastAt: t,
    firstAt: (prev && prev.firstAt) || t,
    activeSeconds: sec,
    visits: Number((prev && prev.visits) || 0) + 1,
  }
  const d = db.dauDaily[day] || { day, users: [], uniqueVisitors: 0, calls: 0 }
  d.calls += 1
  if (d.users.indexOf(key) < 0) d.users.push(key)
  d.uniqueVisitors = d.users.length
  d.updatedAt = t
  db.dauDaily[day] = d
  write(db)
}

function localDayKey(ts) {
  const d = new Date((ts || now()) + 8 * 3600 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`
}

function adminAuditList(payload) {
  const p = payload || {}
  const db = ensureAudit(read())
  let list = (db.auditLogs || []).slice()
  if (p.role) list = list.filter((a) => a.actorRole === p.role)
  if (p.action) list = list.filter((a) => a.action === p.action)
  if (p.ok === true || p.ok === 'true') list = list.filter((a) => a.ok)
  if (p.ok === false || p.ok === 'false') list = list.filter((a) => !a.ok)
  const kw = String(p.keyword || '').trim().toLowerCase()
  if (kw) {
    list = list.filter((a) =>
      [a.actorName, a.summary, a.errorMsg, a.action].join(' ').toLowerCase().indexOf(kw) > -1
    )
  }
  list.sort((a, b) => b.time - a.time)
  const skip = Math.max(Number(p.skip) || 0, 0)
  const limit = Math.min(Number(p.limit) || 30, 100)
  return {
    list: clone(list.slice(skip, skip + limit)),
    legacy: clone((db.adminLogs || []).slice(0, 30).map((l) => ({
      id: l.id,
      action: l.action,
      detail: l.detail,
      operatorName: l.operator || 'staff',
      time: l.time,
    }))),
    hasMore: list.length > skip + limit,
    total: list.length,
  }
}

function adminAnalytics(payload) {
  const p = payload || {}
  const range = Math.min(Math.max(Number(p.days) || 7, 1), 30)
  const db = ensureAudit(read())
  const t = now()
  const since = t - range * 86400 * 1000
  const users = Object.keys(db.users || {}).map((k) => db.users[k])
  const today = localDayKey(t)

  // 近 N 天补零
  const trend = []
  for (let i = range - 1; i >= 0; i--) {
    const d = localDayKey(t - i * 86400 * 1000)
    const row = db.dauDaily[d] || { uniqueVisitors: 0, calls: 0 }
    trend.push({ day: d, users: row.uniqueVisitors || 0, calls: row.calls || 0 })
  }

  const audits = (db.auditLogs || []).filter((a) => a.time >= since)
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

  const usage = Object.keys(db.deviceUsage || {}).map((k) => db.deviceUsage[k])
  const totalSeconds = usage.reduce((s, u) => s + Number(u.activeSeconds || 0), 0)
  const avgSeconds = usage.length ? Math.round(totalSeconds / usage.length) : 0
  const activeSet = new Set(usage.filter((u) => u.lastAt && u.lastAt >= t - 7 * 86400 * 1000).map((u) => u.openid || u.userId))

  // 演示种子：用户账号数按 users 表，今天访问数按 dauDaily
  const todayRow = db.dauDaily[today] || { uniqueVisitors: 0, calls: 0 }
  const roleCount = { owner: 0, staff: 0, user: 0 }
  users.forEach((u) => {
    const r = u.role === 'owner' ? 'owner' : u.role === 'staff' ? 'staff' : 'user'
    roleCount[r] += 1
  })
  return {
    generatedAt: t,
    range,
    users: {
      total: users.length,
      todayNew: users.filter((u) => u.createdAt && localDayKey(u.createdAt) === today).length,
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
      trend,
    },
    audit: {
      total: audits.length,
      ok: okCount,
      fail: audits.length - okCount,
      successRate: audits.length ? Math.round((okCount / audits.length) * 100) : 0,
      actionTop,
    },
  }
}

function memberAnalytics(userId) {
  const db = ensureAudit(read())
  const row = db.deviceUsage['u_demo_001'] || db.deviceUsage[userId] || null
  return {
    userId: userId || 'u_demo_001',
    lastAt: row ? row.lastAt : 0,
    firstAt: row ? row.firstAt : 0,
    activeSeconds: row ? Number(row.activeSeconds || 0) : 0,
    visits: row ? Number(row.visits || 0) : 0,
    lastPage: '',
  }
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
  adminNoticeList,
  saveNotice,
  pinNotice,
  deleteNotice,
  adminServiceList,
  saveService,
  deleteService,
  saveShop,
  getUser,
  getProfile,
  savePlates,
  saveAvatar,
  saveNickname,
  getBalance,
  getGiftBalance,
  getTotalBalance,
  upsertUser,
  changeBalance,
  getBalanceLogs,
  getOrders,
  getOrder,
  createOrder,
  finishOrder,
  cancelOrder,
  orderPayDebt,
  unpaidBrief,
  findUserUnpaidOrder,
  openDoor,
  gateScan,
  gateOpen,
  gateFinish,
  gateCheckout,
  gatePayConfirm,
  addOrderItem,
  createBooking,
  bookingSlots,
  adminBookings,
  adminBookingConfirm,
  adminBookingCancel,
  adminBookingStart,
  adminBookingFinish,
  adminBookingBlockSet,
  adminBookingBlockClear,
  adminBookingDelete,
  getBookings,
  cancelBooking,
  getQueue,
  takeQueueNumber,
  recharge,
  getGift,
  getRechargePlans,
  adminRechargePlans,
  saveRechargePlans,
  getMessages,
  markMessagesRead,
  getPhotos,

  // 门店管理端
  adminSummary,
  adminBays,
  toggleBay,
  releaseBay,
  adminBayOpen,
  adminQueue,
  callQueue,
  skipQueue,
  startQueueService,
  finishQueueService,
  adminOrders,
  adminRevenue,
  adminWashReminders,
  adminWashReminderHandle,
  scanWashReminders,
  refundOrder,
  searchMembers,
  adjustBalance,
  memberLogs,
  adminLogs,
  adminAuditList,
  adminAnalytics,
  memberAnalytics,
  recordAudit,
  recordVisitLocal,
}
