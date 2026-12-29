/**
 * 初始化云数据库：一键建集合 + 灌入门店基础数据
 *
 * 使用方式（两种任选）：
 *   1. 在开发者工具「云开发 - 云函数」中右键本目录 → 上传并部署，
 *      然后在云开发控制台「云函数 - init-db - 测试」中执行，入参写 {}
 *   2. 命令行：tcb fn invoke init-db
 *
 * ⚠️ 幂等：重复执行不会产生重复数据（按 _id upsert）。
 */

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()

const COLLECTIONS = [
  'users',
  'orders',
  'bookings',
  'balance_logs',
  'messages',
  'services',
  'bays',
  'queue',
  'door_logs',
  'photos',
  'settings',
  // 门店管理操作日志（谁在什么时候改了工位/订单/余额）
  'admin_logs',
  // 审计与运营统计（2026-12-22 新增）
  'audit_logs',
  'device_usage',
  'dau_daily',
  // 自助洗车超时提醒（2026-12-30）：每 3 小时扫描一次，门店后台弹出待确认提醒
  'wash_reminders',
]

const SHOP = {
  name: '净界自助洗车',
  branch: '城东旗舰店',
  address: '请在此填写门店真实地址',
  hours: '08:00 - 21:00',
  phone: '13451877452',
  latitude: null,
  longitude: null,
  bays: 3,
  notice: '首次到店请在「我的」绑定车牌，开门更顺畅',
}

const SERVICES = [
  {
    _id: 'svc_self',
    name: '自助精洗',
    category: 'car',
    price: 12,
    unit: '15 分钟',
    duration: 15,
    desc: '高压水枪 + 泡沫 + 吸尘，自己动手最划算',
    features: ['高压水枪', '泡沫枪', '车载吸尘器'],
    tags: ['热门'],
    status: 'on',
    sort: 1,
  },
  {
    _id: 'svc_self_plus',
    name: '自助精洗（加时）',
    category: 'car',
    price: 18,
    unit: '25 分钟',
    duration: 25,
    desc: '在 15 分钟基础上增加 10 分钟，适合 SUV / 商务车',
    features: ['高压水枪', '泡沫枪', '车载吸尘器', '加时 10 分钟'],
    tags: [],
    status: 'on',
    sort: 2,
  },
  {
    _id: 'svc_manual_basic',
    name: '人工普洗',
    category: 'car',
    price: 39,
    unit: '次',
    duration: 40,
    desc: '内外精洗，师傅全程操作，洗完直接开走',
    features: ['车身清洗', '轮毂清洁', '内饰吸尘', '玻璃擦拭'],
    tags: [],
    status: 'on',
    sort: 3,
  },
  {
    _id: 'svc_manual_wax',
    name: '人工普洗 + 打蜡',
    category: 'car',
    price: 89,
    unit: '次',
    duration: 60,
    desc: '含普洗全部项目，附赠车身上蜡养护',
    features: ['车身清洗', '轮毂清洁', '内饰吸尘', '玻璃擦拭', '车身上蜡'],
    tags: ['推荐'],
    status: 'on',
    sort: 4,
  },
  {
    _id: 'svc_interior',
    name: '内饰深度清洁',
    category: 'car',
    price: 129,
    unit: '次',
    duration: 90,
    desc: '座椅、地毯、顶棚深度清洗，除味养护',
    features: ['座椅清洗', '地毯清洗', '顶棚清洁', '除味杀菌'],
    tags: [],
    status: 'on',
    sort: 5,
  },
  /* 摩托车项目（2026-12-29：预约页按「汽车 / 摩托车」分开选择） */
  {
    _id: 'svc_moto_self',
    name: '摩托车自助精洗',
    category: 'moto',
    price: 15,
    unit: '15 分钟',
    duration: 15,
    desc: '摩托车工位高压水枪 + 泡沫，自己动手冲干净',
    features: ['高压水枪', '泡沫枪', '毛巾擦干'],
    tags: [],
    status: 'on',
    sort: 6,
  },
  {
    _id: 'svc_moto_manual',
    name: '摩托车人工精洗',
    category: 'moto',
    price: 35,
    unit: '次',
    duration: 25,
    desc: '师傅手工清洗车身、轮毂与链条，擦干交付',
    features: ['车身清洗', '轮毂清洁', '链条清洁', '毛巾擦干'],
    tags: [],
    status: 'on',
    sort: 7,
  },
]

const BAYS = [
  { _id: 'bay_1', name: '1号工位', type: 'self', status: 'idle', orderId: null, sort: 1, gateId: '1', occupiedBy: null, startedAt: null, lastOpenAt: null, lastOpenBy: null },
  { _id: 'bay_2', name: '2号工位', type: 'self', status: 'idle', orderId: null, sort: 2, gateId: '2', occupiedBy: null, startedAt: null, lastOpenAt: null, lastOpenBy: null },
  { _id: 'bay_3', name: '3号工位', type: 'manual', status: 'idle', orderId: null, sort: 3, gateId: '3', occupiedBy: null, startedAt: null, lastOpenAt: null, lastOpenBy: null },
]

const MESSAGES = [
  {
    _id: 'msg_welcome',
    scope: 'all',
    type: 'notice',
    title: '欢迎使用净界自助洗车',
    content: '绑定车牌后可一键开门、下单。储值充值享赠送，自助洗车低至 12 元。',
    time: Date.now(),
    read: false,
  },
  {
    _id: 'msg_activity',
    scope: 'all',
    type: 'activity',
    title: '储值 500 送 80',
    content: '活动期间充值 500 元赠送 80 元，赠送金额即时到账，不可提现、不可开票。',
    time: Date.now() - 86400000,
    read: false,
  },
]

exports.main = async () => {
  const result = { collections: [], seeded: [], errors: [] }

  // 1. 建集合（已存在会报错，忽略即可）
  for (const name of COLLECTIONS) {
    try {
      await db.createCollection(name)
      result.collections.push(name)
    } catch (e) {
      // -501001 集合已存在
      if (String(e.errCode) !== '-501001' && !/already exist/i.test(e.message || '')) {
        result.errors.push(`${name}: ${e.message}`)
      }
    }
  }

  // 2. 灌基础数据（upsert，可重复执行）
  async function upsert(collection, id, data) {
    try {
      // pgdoc 不允许 set 时 data 里带 _id（文档 id 由 doc(id) 指定），这里剥离掉
      const { _id, ...doc } = data
      await db.collection(collection).doc(id).set({ data: doc })
      result.seeded.push(`${collection}/${id}`)
    } catch (e) {
      result.errors.push(`${collection}/${id}: ${e.message}`)
    }
  }

  await upsert('settings', 'shop', SHOP)
  for (const s of SERVICES) await upsert('services', s._id, s)
  for (const b of BAYS) await upsert('bays', b._id, b)
  for (const m of MESSAGES) await upsert('messages', m._id, m)

  // 3. 排队计数器初始化（只在不存在时创建，避免覆盖已有号码）
  try {
    await db.collection('settings').doc('queue_seq').get()
  } catch (e) {
    await db.collection('settings').doc('queue_seq').set({ data: { value: 0 } })
  }

  result.ok = result.errors.length === 0
  console.log('[init-db] 完成', JSON.stringify(result, null, 2))
  return result
}
