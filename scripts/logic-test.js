/**
 * 业务逻辑自测
 *
 * 目的：把 miniprogram/utils 里的核心逻辑（数据层、金额、状态流转）在 Node 里真实跑一遍，
 * 验证下单扣款、余额不足拦截、取消退款、开门、排队、核销这些关键路径是否真的正确。
 *
 * 做法：用一个极简的 wx 全局对象模拟 wx.setStorageSync / wx.getStorageSync，
 * 这样不用进小程序也能验证业务代码。
 *
 * 用法：node scripts/logic-test.js
 */

const path = require('path')
const Module = require('module')

/* ------------------ 1. 模拟 wx 运行环境 ------------------ */
const storage = new Map()
global.wx = {
  setStorageSync(k, v) {
    storage.set(k, JSON.parse(JSON.stringify(v)))
  },
  getStorageSync(k) {
    return storage.has(k) ? JSON.parse(JSON.stringify(storage.get(k))) : ''
  },
  removeStorageSync(k) {
    storage.delete(k)
  },
  showToast() {},
  showModal() {},
  vibrateShort() {},
}
global.getApp = () => ({ globalData: { dataSource: 'local', userId: 'u_demo_001' } })

/* ------------------ 2. 加载被测模块 ------------------ */
const utilsDir = path.resolve(__dirname, '../miniprogram/utils')
const store = require(path.join(utilsDir, 'store.js'))
const util = require(path.join(utilsDir, 'util.js'))

/* ------------------ 3. 极简断言 ------------------ */
let pass = 0
let fail = 0
const failures = []

function assert(cond, name, extra) {
  if (cond) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    failures.push(name)
    console.log(`  ✕ ${name}${extra ? ' — ' + JSON.stringify(extra) : ''}`)
  }
}

function assertEqual(actual, expect, name) {
  assert(actual === expect, name, { actual, expect })
}

function expectThrow(fn, codeOrMsg, name) {
  try {
    fn()
    assert(false, name, '预期抛错但没有抛')
  } catch (e) {
    assert(
      e.code === codeOrMsg || (e.message && e.message.includes(codeOrMsg)),
      name,
      { code: e.code, message: e.message }
    )
  }
}

/* ------------------ 4. 测试用例 ------------------ */
console.log('\n【1】工具函数')
assertEqual(util.money(12), '12.00', '金额格式化 12 → 12.00')
assertEqual(util.money(12.5), '12.50', '金额格式化 12.5 → 12.50')
assertEqual(util.formatClock(65), '01:05', '倒计时 65 秒 → 01:05')
assertEqual(util.formatClock(3725), '01:02:05', '倒计时 3725 秒 → 01:02:05')
assertEqual(util.formatClock(-5), '00:00', '负秒数归零')
assertEqual(util.orderStatus('in_progress').label, '洗车中', '订单状态文案')
assertEqual(util.maskCarNo('苏A·8D6K2'), '苏A·8**K2', '车牌脱敏')
assert(util.nextDays(7).length === 7, '生成未来 7 天')
assert(util.timeSlots().length === 27, '营业时段 08:00-21:00 共 27 档', { actual: util.timeSlots().length })

console.log('\n【2】数据初始化')
const db = store.read()
assert(db.version === 1, '数据库版本号正确')
assert(db.services.length === 7, '服务项目 7 个（汽车 5 + 摩托车 2）')
assert(db.services.filter((s) => s.category === 'moto').length === 2, '含摩托车项目 2 个')
assert(db.bays.length === 3, '工位 3 个')
assertEqual(store.getBalance('u_demo_001'), 168.5, '初始余额 168.5')
assert(store.getServices().every((s) => s.status === 'on'), '只返回上架服务')

console.log('\n【3】下单与扣款')
// 演示数据里有一笔 u_demo_001 的进行中订单（2 号工位）：新规则「一个账号同一时间只有一笔未完成订单」下，
// 先把它标记为 done（保留 2 号工位占用状态，供后面 BAY_BUSY 用例使用）；【10】会 reset 还原
{
  const seedDb = store.read()
  seedDb.orders.find((o) => o.id === 'JJDEMO0001').status = 'done'
  store.write(seedDb)
}
const before = store.getBalance('u_demo_001')
const order = store.createOrder({
  userId: 'u_demo_001',
  serviceId: 'svc_self',
  bayId: 'bay_1',
  carNo: '苏A·TEST1',
  payMethod: 'balance',
})
assert(!!order.id, '下单成功返回订单号')
assertEqual(order.status, 'paid', '储值支付后状态为 paid')
assertEqual(store.getBalance('u_demo_001'), before - 12, '余额扣除 12 元')
assertEqual(store.getBays().find((b) => b.id === 'bay_1').status, 'busy', '工位被占用')

console.log('\n【4】异常拦截')
expectThrow(
  () =>
    store.createOrder({
      userId: 'u_demo_001',
      serviceId: 'svc_self',
      bayId: 'bay_2',
      carNo: '苏A·TEST1',
      payMethod: 'balance',
    }),
  'BAY_BUSY',
  '占用中的工位拒绝下单'
)
expectThrow(
  () =>
    store.createOrder({
      userId: 'u_demo_001',
      serviceId: 'svc_not_exist',
      bayId: 'bay_3',
      carNo: '苏A·TEST1',
    }),
  'SERVICE_NOT_FOUND',
  '不存在的服务被拒绝'
)

// 一个账号同一时间只能有一笔未完成订单 / 只开一个门（2026-12-29）：
// 已在 1 号工位有待开始订单，不能再下 3 号工位（3 号是空闲的）
expectThrow(
  () =>
    store.createOrder({
      userId: 'u_demo_001',
      serviceId: 'svc_manual_basic',
      bayId: 'bay_3',
      carNo: '苏A·TEST1',
      payMethod: 'balance',
    }),
  'OTHER_BAY_BUSY',
  '已有待开始订单时不能再下别的工位（一个账号只能开一个门）'
)
assertEqual(store.getBays().find((b) => b.id === 'bay_3').status, 'idle', '被拒的下单不占用 3 号工位')
// 预约/人工服务订单（非自助计时单）不能自己开门：点工位 / 扫码都拦截
{
  const sc = store.gateScan({ userId: 'u_demo_001', bayId: 'bay_1' })
  assertEqual(sc.canOpen, false, '预约/人工服务订单不能自己开门（gateScan canOpen=false）')
  assertEqual(sc.reason, 'not_gate', 'reason=not_gate')
  expectThrow(() => store.gateOpen({ userId: 'u_demo_001', bayId: 'bay_1' }), 'NOT_GATE_ORDER', '预约/人工服务订单 gateOpen 被拒')
  // 空闲工位也不能绕开：有待开始订单时不能开门（一个账号只开一个门）
  expectThrow(() => store.gateOpen({ userId: 'u_demo_001', bayId: 'bay_3' }), 'OTHER_BAY_BUSY', '有待开始订单时不能再开门')
}

// 余额不足
store.upsertUser({ id: 'u_poor', balance: 5 })
expectThrow(
  () =>
    store.createOrder({
      userId: 'u_poor',
      serviceId: 'svc_manual_wax',
      bayId: 'bay_3',
      carNo: '苏A·POOR1',
      payMethod: 'balance',
    }),
  'BALANCE_NOT_ENOUGH',
  '余额不足拒绝下单'
)
assertEqual(store.getBays().find((b) => b.id === 'bay_3').status, 'idle', '失败下单不占用工位')

console.log('\n【5】开门')
// 2026-12-27：旧 4 位开门口令已下线（设备扫码即开门、无门禁键盘），所有开门统一走 gateOpen / gateFinish（云端 MQTT）
expectThrow(() => store.openDoor({ orderId: order.id }), 'DOOR_CODE_DISABLED', '旧口令开门接口已下线并被拒')
assertEqual(store.getOrder(order.id).status, 'paid', '旧口令被拒后订单状态不变')
// 统一流程：已支付的老式服务单在该工位（bay_1）上走 gateOpen 再次开门（本人使用中 → reopened）
store.finishOrder(order.id)
assertEqual(store.getBays().find((b) => b.id === 'bay_1').status, 'idle', '清理老式演示单占用的工位')

// 取车码核销功能已按需求下线（2026-12-27），不再校验该接口

console.log('\n【7】完成与取消')
store.finishOrder(order.id)
assertEqual(store.getOrder(order.id).status, 'done', '完成洗车状态为 done')
assertEqual(store.getBays().find((b) => b.id === 'bay_1').status, 'idle', '完成后释放工位')

const balBeforeCancel = store.getBalance('u_demo_001')
const order2 = store.createOrder({
  userId: 'u_demo_001',
  serviceId: 'svc_manual_basic',
  bayId: 'bay_3',
  carNo: '苏A·TEST1',
})
assertEqual(store.getBalance('u_demo_001'), balBeforeCancel - 39, '第二单扣款 39')
store.cancelOrder(order2.id, '测试取消')
assertEqual(store.getBalance('u_demo_001'), balBeforeCancel, '取消后金额原路退回')
assertEqual(store.getBays().find((b) => b.id === 'bay_3').status, 'idle', '取消后释放工位')

console.log('\n【8】充值')
const giftCases = [
  [100, 0],
  [500, 80],
  [1000, 200],
  [2000, 500],
]
giftCases.forEach(([amt, gift]) => {
  assertEqual(store.getGift(amt), gift, `充值 ${amt} 赠送 ${gift}`)
})
const balBeforeRecharge = store.getBalance('u_demo_001')
const giftBeforeRecharge = store.getGiftBalance('u_demo_001')
const rc = store.recharge({ userId: 'u_demo_001', amount: 500 })
assertEqual(rc.gift, 80, '充值 500 送 80')
assertEqual(store.getBalance('u_demo_001'), balBeforeRecharge + 500, '本金到账 500 进储值余额')
assertEqual(store.getGiftBalance('u_demo_001'), giftBeforeRecharge + 80, '赠送 80 单独进赠送余额')
assertEqual(store.getBalance('u_demo_001') + store.getGiftBalance('u_demo_001'), balBeforeRecharge + giftBeforeRecharge + 580, '到账合计 580')
expectThrow(() => store.recharge({ userId: 'u_demo_001', amount: -10 }), 'AMOUNT_INVALID', '负数充值被拒绝')

// 门店自定义充值档位（2026-12-29）：改档位后赠送按新档位算，非法档位被拒
const savedPlans = store.saveRechargePlans([{ amount: 800, gift: 150 }, { amount: 300, gift: 50 }])
assert(savedPlans.length === 2 && savedPlans[0].amount === 300 && savedPlans[0].gift === 50, '保存充值档位成功并按金额升序')
assertEqual(store.getGift(300), 50, '自定义档位：充 300 送 50')
assertEqual(store.getGift(800), 150, '自定义档位：充 800 送 150')
assertEqual(store.getGift(100), 0, '低于最低档位不赠送')
assert(store.adminRechargePlans().length === 2, 'adminRechargePlans 返回已保存档位')
// 2026-12-29 晚：全部由店主自定义，不再限 10~5000、赠送不超本金、金额不可重复、最多 9 档
const freePlans = store.saveRechargePlans([
  { amount: 5, gift: 0 },
  { amount: 100, gift: 200 },
  { amount: 100, gift: 10 },
  { amount: 8888, gift: 999 },
])
assert(freePlans.length === 4 && freePlans[0].amount === 5 && freePlans[3].amount === 8888, '自定义档位：小额、赠送超本金、金额重复、大额均允许')
expectThrow(() => store.saveRechargePlans([{ amount: 0, gift: 0 }]), 'PLANS_INVALID', '充值金额为 0 被拒')
expectThrow(() => store.saveRechargePlans([{ amount: 100, gift: -1 }]), 'PLANS_INVALID', '赠送金额为负被拒')
expectThrow(() => store.saveRechargePlans([]), 'PLANS_INVALID', '空档位被拒')
// 恢复默认档位，避免影响后续「充 500 送 80」等用例
store.saveRechargePlans([
  { amount: 100, gift: 0 },
  { amount: 200, gift: 0 },
  { amount: 300, gift: 0 },
  { amount: 500, gift: 80 },
  { amount: 1000, gift: 200 },
  { amount: 2000, gift: 500 },
])
assertEqual(store.getGift(500), 80, '恢复默认档位后充 500 送 80')

console.log('\n【9】预约与排队')
// 预约现在要求绑定手机号：先不给手机号 → 应被拒绝
expectThrow(
  () => store.createBooking({ userId: 'u_demo_001', serviceId: 'svc_manual_basic', date: '2027-01-05', time: '10:00' }),
  'PHONE_REQUIRED',
  '未绑定手机号不能预约'
)
store.upsertUser({ id: 'u_demo_001', phone: '13800001111' })
expectThrow(
  () => store.createBooking({ userId: 'u_demo_001', serviceId: 'svc_manual_basic', date: '2027-01-05', time: '10:00' }),
  'PARAM',
  '非固定时段（10:00）被拒（只允许 08:00 / 12:00 / 16:00）'
)
const booking = store.createBooking({
  userId: 'u_demo_001',
  serviceId: 'svc_manual_basic',
  date: '2027-01-05',
  time: '08:00',
  carNo: '苏A·TEST1',
})
assert(!!booking.id, '预约创建成功')
assert(/^YY[0-9A-Z]{11}$/.test(booking.no), '预约号 13 位短号（YY + 11 位，与订单号等长）', { no: booking.no })
assertEqual(booking.no.length, 13, '预约号长度 = 13（与订单号 JJ… 一致）')
assert(/^JJ[0-9A-Z]{11}$/.test('JJ' + booking.no.slice(2)), '预约号换 JJ 前缀即为等长订单号格式')
assertEqual(booking.status, 'pending', '新建预约状态为「门店待确认」')
assertEqual(booking.timeLabel, '08:00-12:00', '时段显示为 08:00-12:00')
// 2026-12-30：预约记录服务分类（管理端「完成」弹层按分类展示该分类全部服务）
assertEqual(booking.category, 'car', '预约记录服务分类 category=car（汽车服务）')
assertEqual(booking.items[0].category, 'car', '预约项目带 category 字段')
assertEqual(store.getBookings('u_demo_001').length, 2, '预约列表 2 条（含演示数据）')

// 管理端预约列表：六态文案 + 员工确认后 → confirmed
const abList0 = store.adminBookings({ keyword: '13800001111' })
assertEqual(abList0.list[0].statusText, '门店待确认', '管理端预约列表状态文案为「门店待确认」')
const abPending = store.adminBookings({ status: 'pending' })
assertEqual(abPending.total, 1, '「门店待确认」筛选命中新预约')
const bkConfirmed = store.adminBookingConfirm(booking.id)
assertEqual(bkConfirmed.status, 'confirmed', '店员确认预约后状态变 confirmed')
assertEqual(store.adminBookings({ status: 'pending' }).total, 0, '确认后「门店待确认」数量 -1')
assertEqual(store.getBookings('u_demo_001').find((b) => b.id === booking.id).status, 'confirmed', '用户端我的预约显示已确认')
expectThrow(() => store.adminBookingConfirm(booking.id), 'BOOKING_STATUS_INVALID', '重复确认预约被拒绝')
expectThrow(() => store.adminBookingConfirm('bk_not_exist'), 'BOOKING_NOT_FOUND', '确认不存在的预约返回 BOOKING_NOT_FOUND')

// 六态流转：开始服务 → 进行中 + 生成订单；完成后 → 已完成 + 余额优先扣 + 现场实付
const startRes = store.adminBookingStart(booking.id)
assertEqual(startRes.status, 'serving', '「开始」后预约状态变进行中（serving）')
assert(!!startRes.orderId, '「开始」同时生成一笔订单', { orderId: startRes.orderId })
assertEqual(!!store.getOrder(startRes.orderId).gateBilling, false, '预约生成的订单不计洗车时长（无 gateBilling）')
assertEqual(store.getBookings('u_demo_001').find((b) => b.id === booking.id).status, 'serving', '用户端我的预约显示进行中')
expectThrow(() => store.adminBookingStart(booking.id), 'BOOKING_STATUS_INVALID', '重复「开始」被拒')

// 完成服务：补录项目 + 现场实付
const finishRes = store.adminBookingFinish({ bookingId: booking.id, cashAmount: 999 })
assertEqual(finishRes.status, 'done', '「完成」后预约状态变已完成（done）')
assertEqual(finishRes.bookingId, booking.id, '完成接口返回预约号')
assertEqual(store.getBookings('u_demo_001').find((b) => b.id === booking.id).status, 'done', '用户端我的预约显示已完成')
expectThrow(() => store.adminBookingFinish({ bookingId: booking.id }), 'BOOKING_STATUS_INVALID', '已完成预约不能再次完成')

// 完成时按分类改项目（2026-12-30）：默认按预约项目，可增删/更换同分类服务项目
const finDate = '2027-01-20'
store.upsertUser({ id: 'u_fin', phone: '13800009999', balance: 200, giftBalance: 0 })
const finBk = store.createBooking({ userId: 'u_fin', serviceId: 'svc_moto_self', date: finDate, time: '08:00' })
assertEqual(finBk.category, 'moto', '摩托车预约分类 moto')
store.adminBookingConfirm(finBk.id)
store.adminBookingStart(finBk.id)
// 电话沟通后：删掉原项目，改做「摩托车人工精洗」(35) + 2 次「摩托车自助精洗」(15*2)
const finEdit = store.adminBookingFinish({
  bookingId: finBk.id,
  items: [
    { serviceId: 'svc_moto_manual', qty: 1 },
    { serviceId: 'svc_moto_self', qty: 2 },
  ],
  cashAmount: 0,
})
assertEqual(finEdit.amount, 65, '完成时改项目后合计 65（35 + 15×2）')
assertEqual(finEdit.serviceName, '摩托车人工精洗 + 摩托车自助精洗×2', '完成时改项目的服务名拼接正确')
const finOrder = store.getOrder(store.getBookings('u_fin').find((b) => b.id === finBk.id).orderId)
assertEqual(finOrder.items.length, 2, '订单 items 记录实际做的 2 个项目')
assertEqual(finOrder.items[0].serviceId, 'svc_moto_manual', '订单第一项为更换后的摩托车人工精洗')
assertEqual(store.getBalance('u_fin'), 135, '余额优先扣 65 → 135')

// 预约取消：用户取消 → cancelled；门店取消 → shop_cancelled
const bkForUserCancel = store.createBooking({ userId: 'u_demo_001', serviceId: 'svc_self', date: '2027-01-05', time: '12:00' })
store.cancelBooking(bkForUserCancel.id)
assertEqual(
  store.getBookings('u_demo_001').find((b) => b.id === bkForUserCancel.id).status,
  'cancelled',
  '用户取消预约 → cancelled（已取消）'
)
const bkForAdminCancel = store.createBooking({ userId: 'u_demo_001', serviceId: 'svc_self', date: '2027-01-05', time: '16:00' })
const acRes = store.adminBookingCancel(bkForAdminCancel.id)
assertEqual(acRes.status, 'shop_cancelled', 'adminBookingCancel 门店取消预约 → shop_cancelled（门店已取消）')
assertEqual(
  store.getBookings('u_demo_001').find((b) => b.id === bkForAdminCancel.id).status,
  'shop_cancelled',
  '门店取消后用户端预约状态为 shop_cancelled（前端显示门店已取消）'
)
expectThrow(() => store.adminBookingCancel(bkForAdminCancel.id), 'BOOKING_STATUS_INVALID', '重复取消预约被拒')
expectThrow(() => store.adminBookingCancel('bk_not_exist'), 'BOOKING_NOT_FOUND', '取消不存在的预约返回 BOOKING_NOT_FOUND')

// —— 固定三时段 + 门店确认后占用（置灰），取消后释放（2026-12-30）——
const capDate = '2027-01-06'
;['u_cap1', 'u_cap2', 'u_cap3', 'u_cap4', 'u_cap5'].forEach((id, i) =>
  store.upsertUser({ id, phone: `1380000222${i + 1}` })
)
const capBook = (uid, time) =>
  store.createBooking({ userId: uid, serviceId: 'svc_self', date: capDate, time })

// 同一用户同一时段不能重复约；别人可以提交（待确认不占名额）
const c1 = capBook('u_cap1', '08:00')
expectThrow(() => capBook('u_cap1', '08:00'), 'BOOKING_DUP', '同一用户同一时段重复预约被拒')
const c2 = capBook('u_cap2', '08:00')
assert(!!c2.id, '门店未确认前，别人也可以提交该时段预约（待确认不占名额）')

// 门店确认 c1 后该时段不可再约（置灰）
store.adminBookingConfirm(c1.id)
const slotsCap0 = store.bookingSlots(capDate)
const slotAt0 = (t) => slotsCap0.slots.find((x) => x.time === t)
assertEqual(slotsCap0.capacity, 1, 'bookingSlots 容量 = 1（同一时段只认一单）')
assertEqual(slotsCap0.slots.length, 3, 'bookingSlots 只返回 3 个固定时段')
assertEqual(slotAt0('08:00').full, true, 'bookingSlots：08:00 已被门店确认占用（置灰）')
assertEqual(slotAt0('08:00').label, '08:00-12:00', '时段文案 08:00-12:00')
assertEqual(slotAt0('12:00').full, false, 'bookingSlots：12:00 可约')
expectThrow(() => capBook('u_cap3', '08:00'), 'SLOT_FULL', '门店已确认的时段不可再约')

// 取消后释放：c1 用户取消 → 门店已取消？c1 是 confirmed，用户取消 → cancelled，释放
store.cancelBooking(c1.id)
assertEqual(store.bookingSlots(capDate).slots.find((x) => x.time === '08:00').full, false, '用户取消后时段恢复可约')
const c3 = capBook('u_cap3', '08:00')
assert(!!c3.id, '释放后可再预约 08:00')

// 门店取消 shop_cancelled 后也释放
store.adminBookingCancel(c3.id)
assertEqual(store.bookingSlots(capDate).slots.find((x) => x.time === '08:00').full, false, '门店取消后时段也可约')

// 进行中 / 已完成也占用
const c4 = capBook('u_cap4', '12:00')
store.adminBookingConfirm(c4.id)
store.adminBookingStart(c4.id)
assertEqual(store.bookingSlots(capDate).slots.find((x) => x.time === '12:00').full, true, '进行中的预约也占用该时段')
store.upsertUser({ id: 'u_cap4', phone: '13800002224', balance: 100 })
store.adminBookingFinish({ bookingId: c4.id, cashAmount: 0 })
assertEqual(store.bookingSlots(capDate).slots.find((x) => x.time === '12:00').full, false, '已完成的预约释放时段（不再置灰，可继续预约）')

// 旧 30 分钟刻度（08:30）归属 08:00 时段
const c5 = capBook('u_cap5', '16:00')
assert(!!c5.id, '16:00 可约')

// 删除预约（清理无手机号旧预约）
const delRes = store.adminBookingDelete(c4.id)
assert(delRes.deleted === true, 'adminBookingDelete 删除预约成功')
expectThrow(() => store.adminBookingDelete(c4.id), 'BOOKING_NOT_FOUND', '重复删除预约被拒')

// 门店取消预约（2026-12-29）：门店取消后用户端「我的预约」显示已取消
const bkForAdminCancel2 = store.createBooking({ userId: 'u_demo_001', serviceId: 'svc_self', date: '2027-01-07', time: '12:00' })
const acRes2 = store.adminBookingCancel(bkForAdminCancel2.id)
assertEqual(acRes2.status, 'shop_cancelled', 'adminBookingCancel 门店取消预约成功')

store.upsertUser({ id: 'u_q1' })
const q = store.takeQueueNumber('u_q1')
assert(/^A\d{3}$/.test(q.no), '排队号码格式正确', { no: q.no })
expectThrow(() => store.takeQueueNumber('u_q1'), 'QUEUE_EXISTS', '重复取号被拒绝')

console.log('\n【10】门店管理端 · 工位与看板')
store.reset()

const sum0 = store.adminSummary()
assertEqual(sum0.today.revenue, 12, '今日营业额只算未取消订单（12 元）')
assertEqual(sum0.today.orderCount, 1, '今日订单 1 单')
assertEqual(sum0.bays.total, 3, '工位总数 3')
assertEqual(sum0.bays.busy, 1, '使用中工位 1 个')
assertEqual(sum0.trend.length, 7, '趋势数据 7 天')

const bays0 = store.adminBays()
assertEqual(bays0.length, 3, '工位列表返回 3 条')
const bay2 = bays0.find((b) => b.id === 'bay_2')
assert(!!bay2.order && bay2.order.carNo === '苏A·8D6K2', '占用工位带出当前订单车牌')

const toggled = store.toggleBay('bay_1')
assertEqual(toggled.status, 'disabled', '空闲工位可停用')
assertEqual(store.toggleBay('bay_1').status, 'idle', '停用后可恢复启用')
expectThrow(() => store.toggleBay('bay_2'), 'BAY_BUSY', '使用中的工位不允许直接停用')

console.log('\n【10.1】门店管理端 · 手动开门（不计费、不占工位）')
const balBeforeManual = store.getBalance('u_demo_001')
const ordersBeforeManual = store.read().orders.length
const manualRes = store.adminBayOpen('bay_3')
assertEqual(manualRes.opened, true, '店主在工位管理手动开门成功')
assertEqual(manualRes.manual, true, '返标记 manual（区别于用户扫码开门）')
assertEqual(manualRes.gateId, '3', '按工位门号下发（bay_3 → 3 号门）')
assertEqual(store.adminBays().find((b) => b.id === 'bay_3').status, 'idle', '手动开门不占用工位')
assertEqual(store.read().orders.length, ordersBeforeManual, '手动开门不建订单')
assertEqual(store.getBalance('u_demo_001'), balBeforeManual, '手动开门不扣任何人余额（不计费）')
const manualLog = store.read().doorLogs.find((l) => l.mode === 'manual')
assert(!!manualLog && manualLog.source === 'admin' && manualLog.ok === true && manualLog.timeFee === 0, '写一条 doorLogs：mode=manual / source=admin / timeFee=0')
expectThrow(() => store.adminBayOpen('bay_3'), 'TOO_FAST', '3 秒内重复点开门被拦（防连发）')
store.toggleBay('bay_3')
expectThrow(() => store.adminBayOpen('bay_3'), 'BAY_DISABLED', '已停用的工位不能开门')
store.toggleBay('bay_3')
assert(!!store.read().adminLogs.find((l) => l.action === 'bay.open'), '手动开门记入操作日志（可追溯）')

console.log('\n【11】门店管理端 · 强制释放与退款')
// bay_2 上挂着 JJDEMO0001（in_progress，12 元，储值支付）
store.releaseBay('bay_2', '设备故障')
assertEqual(store.getOrder('JJDEMO0001').status, 'cancelled', '强制释放连带取消未完成订单')
assertEqual(store.getBalance('u_demo_001'), 180.5, '储值支付原路退回（168.5 + 12）')
assertEqual(store.adminBays().find((b) => b.id === 'bay_2').status, 'idle', '工位已释放为空闲')

// 已完成订单退款：状态保留 done，只标记 refunded
const r1 = store.refundOrder('JJDEMO0002', '重复支付')
assertEqual(r1.refunded, true, '已完成订单可退款并标记 refunded')
assertEqual(store.getOrder('JJDEMO0002').status, 'done', '退款不改变已完成状态（财务口径一致）')
assertEqual(store.getBalance('u_demo_001'), 219.5, '退款金额回到余额（180.5 + 39）')
expectThrow(() => store.refundOrder('JJDEMO0002', '再退一次'), 'ORDER_REFUNDED', '重复退款被拒绝')

// 退款需填金额（2026-12-28）：金额校验 + 部分退款
expectThrow(() => store.refundOrder('JJDEMO0003', '意思一下', 0), 'AMOUNT_INVALID', '退款金额 0 被拒')
expectThrow(() => store.refundOrder('JJDEMO0003', '填多了', 100), 'AMOUNT_INVALID', '退款金额超过订单金额被拒')
const r2 = store.refundOrder('JJDEMO0003', '客户投诉少洗了一遍', 20)
assertEqual(r2.refundAmount, 20, '部分退款记录退款金额 20')
assertEqual(store.getBalance('u_demo_001'), 239.5, '部分退款只退填写金额（219.5 + 20）')
assertEqual(store.getOrder('JJDEMO0003').refunded, true, '部分退款也标记 refunded')
assertEqual(store.getOrder('JJDEMO0003').refundReason, '客户投诉少洗了一遍', '退款原因落库')
assertEqual(store.getOrder('JJDEMO0003').status, 'done', '部分退款不改变已完成状态')
expectThrow(() => store.refundOrder('JJDEMO0003', '再退', 10), 'ORDER_REFUNDED', '部分退款后不可再退')

console.log('\n【12】门店管理端 · 排号叫号')
const q0 = store.adminQueue()
assertEqual(q0.waiting.length, 2, '等待队列 2 位')
assert(q0.idleBays.length > 0, '返回空闲工位供选择')

store.callQueue('q1', 'bay_1')
const q1 = store.adminQueue()
assertEqual(q1.called.length, 1, '叫号后进入「已叫号」')
assertEqual(q1.waiting.length, 1, '等待队列减少 1 位')
assertEqual(q1.called[0].bayName, '1号工位', '叫号带出指定工位名')
expectThrow(() => store.callQueue('q1', 'bay_1'), 'QUEUE_STATUS_INVALID', '重复叫号被拒绝')

store.startQueueService('q1')
assertEqual(store.adminQueue().serving.length, 1, '开始服务后进入「服务中」')
assertEqual(store.adminBays().find((b) => b.id === 'bay_1').status, 'busy', '开始服务占用工位')

store.finishQueueService('q1')
assertEqual(store.adminQueue().serving.length, 0, '完成后离开服务中')
assertEqual(store.adminBays().find((b) => b.id === 'bay_1').status, 'idle', '完成后释放工位')

store.callQueue('q2', '')
store.skipQueue('q2', '超时未到')
assertEqual(store.adminQueue().called.length, 0, '过号后不再停在已叫号')
expectThrow(() => store.startQueueService('q2'), 'QUEUE_STATUS_INVALID', '过号后不能开始服务')

// 用户被叫号后不能再取新号
store.upsertUser({ id: 'u_q2' })
const qq = store.takeQueueNumber('u_q2')
store.callQueue(qq.id, '')
expectThrow(() => store.takeQueueNumber('u_q2'), 'QUEUE_EXISTS', '已叫号状态下不可重复取号')

console.log('\n【13】门店管理端 · 订单查询与会员')
const found = store.adminOrders({ keyword: 'JJDEMO0003' })
assertEqual(found.list.length, 1, '按订单号搜索命中 1 条')
assertEqual(found.stats.amount, 89, '搜索结果金额合计正确')

const byStatus = store.adminOrders({ status: 'done' })
assert(byStatus.list.every((o) => o.status === 'done'), '按状态筛选只返回已完成订单')

const members = store.searchMembers('8D6K2')
assertEqual(members.length, 1, '按车牌搜索命中会员')
assertEqual(members[0].orderCount >= 1, true, '会员带出消费次数')

const adj = store.adjustBalance('u_demo_001', 10.5, '服务补偿')
assertEqual(adj.balance, 250, '余额增加正确（239.5 + 10.5）')
assertEqual(store.adjustBalance('u_demo_001', -0.5, '抹零').balance, 249.5, '余额扣减正确')
expectThrow(() => store.adjustBalance('u_demo_001', 0, '零元'), 'AMOUNT_INVALID', '调整金额为 0 被拒绝')
expectThrow(() => store.adjustBalance('u_demo_001', 10, ''), 'REASON_REQUIRED', '未填原因被拒绝')
expectThrow(() => store.adjustBalance('u_demo_001', -10000, '扣爆'), 'BALANCE_NOT_ENOUGH', '扣成负数被拒绝')

const logs = store.adminLogs()
assert(logs.length > 0, '管理操作已写入日志')
assert(logs.some((l) => l.action === 'order.refund'), '退款操作留痕')

store.reset()
assertEqual(store.getBalance('u_demo_001'), 168.5, '管理端测试后重置，数据可恢复')

console.log('\n【14】数据持久化与重置')
const reloaded = store.read()
assert(reloaded.orders.length > 0, '数据已持久化到 storage')
store.reset()
assertEqual(store.getBalance('u_demo_001'), 168.5, '重置后余额恢复初始值')

console.log('\n【15】车牌管理（多车）')
const p0 = store.getProfile('u_demo_001')
assertEqual(p0.plates.length, 0, '初始未绑定车牌')
const p1 = store.savePlates('u_demo_001', ['苏a·8d6k2', ' 苏A·12345 ', '苏A·8D6K2'], '苏A·12345')
assertEqual(p1.plates.length, 2, '车牌大写去空格并去重')
assertEqual(p1.carNo, '苏A·12345', '默认车牌取传入值')
const p2 = store.savePlates('u_demo_001', p1.plates, '不存在的车牌')
assertEqual(p2.carNo, p1.plates[0], '默认车牌不在列表内时回退到第一个')
expectThrow(() => store.savePlates('u_demo_001', [], ''), 'PLATES_EMPTY', '清空车牌被拒绝')
assertEqual(store.getShop().phone, '13451877452', '门店电话已配置')
assertEqual(store.getProfile('u_demo_001').avatarUrl, '', '初始无头像')
assertEqual(store.saveAvatar('u_demo_001', 'cloud://tmp/a.png').avatarUrl, 'cloud://tmp/a.png', '保存头像后资料返回头像地址')
expectThrow(() => store.saveAvatar('u_demo_001', ''), 'VALIDATION', '空头像地址被拒绝')
assertEqual(store.saveNickname('u_demo_001', '  阿明  ').nickName, '阿明', '保存昵称：去首尾空格并写入资料')
assertEqual(store.saveNickname('u_demo_001', '车神   小王').nickName, '车神 小王', '保存昵称：合并连续空白')
expectThrow(() => store.saveNickname('u_demo_001', '   '), 'VALIDATION', '空昵称被拒')
expectThrow(() => store.saveNickname('u_demo_001', '一二三四五六七八九十一二三四五六七八九十一'), 'VALIDATION', '昵称超过 20 字被拒')
assertEqual(store.saveNickname('u_demo_001', '🚗'.repeat(20)).nickName, '🚗'.repeat(20), '20 个 emoji 昵称按码点计允许保存')
expectThrow(() => store.saveNickname('u_demo_001', '🚗'.repeat(21)), 'VALIDATION', '21 个 emoji 昵称被拒')
store.reset()
assertEqual(store.getProfile('u_demo_001').plates.length, 0, '重置后车牌恢复为空')

console.log('\n【16】审计与运营分析（本地演示模式）')
store.recordVisitLocal()
store.recordAudit('order.create', true, '', 'orderId=JJTEST1 bayId=bay_1')
store.recordAudit('order.create', false, '余额不足', 'orderId=JJTEST2')
const auditList = store.adminAuditList({ limit: 10 })
assert(auditList.total >= 2, '审计列表记录了审计日志')
assertEqual(auditList.list[0].action, 'order.create', '最新一条在最前')
const failedList = store.adminAuditList({ ok: false })
assert(failedList.list.length >= 1, '按失败筛选可用')
assertEqual(failedList.list[0].errorMsg, '余额不足', '失败原因被记录')
const rkw = store.adminAuditList({ keyword: 'JJTEST1' })
assert(rkw.list.length >= 1, '关键词筛选匹配摘要')
const ana = store.adminAnalytics({ days: 7 })
assertEqual(ana.visits.trend.length, 7, '运营趋势补齐 7 天')
assert(ana.users.total >= 1, '用户数统计存在')
assert(ana.audit.total >= 2, '审计聚合记录了调用次数')
assert(ana.audit.actionTop.some((x) => x.action === 'order.create'), '接口排行包含 order.create')
assert(store.memberAnalytics('u_demo_001').visits >= 1, '会员访问报告有访问次数')

console.log('\n【17】公告管理（本地演示模式）')
store.reset()
const n0 = store.adminNoticeList()
assert(n0.total >= 2, '默认有公告数据', n0.total)
expectThrow(() => store.saveNotice({ type: 'notice', title: '短', content: '足够正文' }), '标题至少 2 个字', '标题过短被拒')
expectThrow(() => store.saveNotice({ type: 'notice', title: '正常标题', content: '' }), '正文至少 2 个字', '正文为空被拒')
const saved = store.saveNotice({ type: 'activity', title: '周末抽奖', content: '到店洗车即可参与', pinned: true, sort: 3 })
assert(saved.id, '新增公告返回 id')
const afterSave = store.adminNoticeList()
assert(afterSave.list[0].id === saved.id, '置顶公告排列表第一')
assertEqual(afterSave.list[0].pinned, true, '置顶字段为 true')
const edited = store.saveNotice({ id: saved.id, type: 'notice', title: '周末抽奖改', content: '内容已改', pinned: true, sort: 1 })
assert(edited.id === saved.id, '编辑返回同一 id')
const afterEdit = store.adminNoticeList()
assertEqual(afterEdit.list[0].title, '周末抽奖改', '编辑后标题更新')
assertEqual(afterEdit.list[0].type, 'notice', '编辑后类型更新')
store.pinNotice(saved.id, false)
assert(!store.adminNoticeList().list.find((x) => x.id === saved.id).pinned, '取消置顶生效')
expectThrow(() => store.pinNotice('not_exist', true), '公告不存在', '置顶不存在公告报错')
expectThrow(() => store.deleteNotice('not_exist'), '公告不存在', '删除不存在公告报错')
store.deleteNotice(saved.id)
assert(!store.adminNoticeList().list.some((x) => x.id === saved.id), '删除后列表不再包含该公告')
const noticesNow = store.getNotices()
assert(noticesNow.length >= 2, 'getNotices 返回公告')
store.reset()

console.log('\n【18】会员管理 · 时间区间筛选（本地演示模式）')
{
  const bjDay = (ts) => new Date(ts + 8 * 3600000).toISOString().slice(0, 10)
  store.reset()
  const nowTs = Date.now()
  const today = bjDay(nowTs)
  const day3 = bjDay(nowTs - 3 * 86400000)

  const allM = store.searchMembers('')
  assertEqual(allM.length, 1, '不传区间返回全部会员')
  assertEqual(allM[0].orderCount, 3, '不传区间按全部订单统计（种子 3 单）')
  assertEqual(allM[0].totalSpent, 140, '不传区间累计消费 12+39+89=140')

  const todayM = store.searchMembers('', { from: today, to: today })
  assertEqual(todayM.length, 1, '今天有消费的会员被筛出')
  assertEqual(todayM[0].orderCount, 1, '今天区间只算今天 1 单')
  assertEqual(todayM[0].totalSpent, 12, '今天区间消费合计 12 元')

  const last3 = store.searchMembers('', { from: day3, to: today })
  assertEqual(last3[0].orderCount, 2, '近 3 天区间 2 单（3 天前 + 今天）')
  assertEqual(last3[0].totalSpent, 51, '近 3 天区间消费合计 12+39=51')

  const farM = store.searchMembers('', { from: '2020-01-01', to: '2020-01-02' })
  assertEqual(farM.length, 0, '区间内没有消费记录时不返回会员')

  const combo = store.searchMembers('8D6K2', { from: today, to: today })
  assertEqual(combo.length, 1, '关键词 + 时间区间可组合（车牌兜底命中）')

  const noRange = store.searchMembers('', { from: '', to: '' })
  assertEqual(noRange.length, 1, '空区间视为不限')

  // 只传开始或只传结束
  const onlyFrom = store.searchMembers('', { from: day3 })
  assertEqual(onlyFrom[0].orderCount, 2, '只传开始日期：统计从现在起（含今天）')
  const onlyTo = store.searchMembers('', { to: day3 })
  assertEqual(onlyTo[0].orderCount, 2, '只传结束日期：统计到该日为止（3 天前 + 12 天前）')
  store.reset()
}

console.log('\n【19】余额扣款顺序：先储值余额（本金）、不足再扣赠送余额')
store.reset()
{
  // 新用户零余额
  store.upsertUser({ id: 'u_gift', nickName: '赠送测试', balance: 0, giftBalance: 0 })
  assertEqual(store.getGiftBalance('u_gift'), 0, '新用户赠送余额为 0')

  // 充值 500 → 本金 500 / 赠送 80
  const r = store.recharge({ userId: 'u_gift', amount: 500 })
  assertEqual(store.getBalance('u_gift'), 500, '充值后储值本金 500')
  assertEqual(store.getGiftBalance('u_gift'), 80, '充值后赠送余额 80')
  assertEqual(r.giftBalance, 80, '充值返回值带 giftBalance')

  // 下单 12 元：先扣储值余额 → 本金 488，赠送余额不动
  store.upsertUser({ id: 'u_gift', carNo: '苏A·GIFT1' })
  const o1 = store.createOrder({ userId: 'u_gift', serviceId: 'svc_self', bayId: 'bay_1', carNo: '苏A·GIFT1' })
  assertEqual(store.getBalance('u_gift'), 488, '消费 12 先扣储值余额 → 488')
  assertEqual(store.getGiftBalance('u_gift'), 80, '赠送余额未动')
  assertEqual(o1.balanceUsed, 12, '订单记录本次用了 12 储值余额')
  assertEqual(o1.giftUsed, 0, '订单 giftUsed=0')

  // 储值余额不足时，差额从赠送余额扣
  store.cancelOrder(o1.id, '释放工位')
  store.upsertUser({ id: 'u_gift', balance: 7, giftBalance: 20 })
  const o2 = store.createOrder({ userId: 'u_gift', serviceId: 'svc_self', bayId: 'bay_1', carNo: '苏A·GIFT1' })
  assertEqual(store.getBalance('u_gift'), 0, '储值余额不足时清零')
  assertEqual(store.getGiftBalance('u_gift'), 15, '差 5 元从赠送余额扣（20-5）')
  assertEqual(o2.balanceUsed, 7, '订单记录用了 7 储值余额')
  assertEqual(o2.giftUsed, 5, '订单记录用了 5 赠送余额')

  // 取消订单：按来源退回 → 7 回本金、5 回赠送
  store.cancelOrder(o2.id, '测试取消')
  assertEqual(store.getBalance('u_gift'), 7, '取消订单退回 7 到储值余额')
  assertEqual(store.getGiftBalance('u_gift'), 20, '取消订单退回 5 到赠送余额')

  // 合计不足校验：先释放 o1 占用的工位
  store.upsertUser({ id: 'u_gift', balance: 10, giftBalance: 5 })
  expectThrow(() => store.createOrder({ userId: 'u_gift', serviceId: 'svc_manual_basic', bayId: 'bay_3', carNo: '苏A·GIFT1' }), 'BALANCE_NOT_ENOUGH', '总余额 15 元买 39 元服务被拦')

  // 调整余额可以指定赠送类型
  store.upsertUser({ id: 'u_gift', balance: 100, giftBalance: 0 })
  store.adjustBalance('u_gift', 20, '赠送体验金', 'gift')
  assertEqual(store.getGiftBalance('u_gift'), 20, '门店可单独调整赠送余额')
  assertEqual(store.getBalance('u_gift'), 100, '调整赠送不影响储值本金')
  expectThrow(() => store.adjustBalance('u_gift', -50, '扣爆', 'gift'), 'BALANCE_NOT_ENOUGH', '赠送余额扣成负数被拒')

  // 会员列表带出两个余额
  const m = store.searchMembers('GIFT1').find((x) => x.id === 'u_gift')
  assertEqual(m.giftBalance, 20, '会员列表返回赠送余额')
  assertEqual(m.totalBalance, 120, '会员列表返回可用合计 120')
  store.reset()
}

console.log('\n【20】扫码/点工位开门：起步价 5 元（含 5 分钟）+ 0.5 元/分钟、一人一工位、结束洗车结算')
store.reset()
{
  const realNow = Date.now
  let offset = 0
  Date.now = () => realNow() + offset

  // 1) 开门不再需要绑定车牌
  store.upsertUser({ id: 'u_noplate', nickName: '无牌', balance: 0, giftBalance: 0, carNo: '', plates: [] })
  let s = store.gateScan({ userId: 'u_noplate', bayId: 'bay_1' })
  assertEqual(s.canOpen, false, '余额 0 不能开门')
  assertEqual(s.reason, 'balance', '未绑车牌但余额不足 → reason=balance（不再校验车牌）')
  assertEqual(s.needRecharge, 5, '还需充值起步价 5 元')

  store.upsertUser({ id: 'u_gate', nickName: '开门用户', balance: 0, giftBalance: 0, carNo: '', plates: [] })
  s = store.gateScan({ userId: 'u_gate', bayId: 'bay_1' })
  assertEqual(s.reason, 'balance', '余额 0 未充值：不能开门')
  expectThrow(() => store.gateOpen({ userId: 'u_gate', bayId: 'bay_1' }), 'BALANCE_NOT_ENOUGH', '未充值开门被拒')
  assertEqual(store.getBays().find((b) => b.id === 'bay_1').status, 'idle', '余额不足不占用工位')

  // 2) 充值 50 → 开门（未绑车牌也能开）：扣起步价 5 元、开始正计时
  store.recharge({ userId: 'u_gate', amount: 50 })
  assertEqual(store.getBalance('u_gate'), 50, '充值 50 到账')
  s = store.gateScan({ userId: 'u_gate', bayId: 'bay_1' })
  assertEqual(s.canOpen, true, '余额充足且未绑车牌也能开门')
  assertEqual(s.mode, 'start', '空闲工位 mode=start')
  assertEqual(s.startFee, 5, '起步价 5 元')
  assertEqual(s.freeSeconds, 300, '含 5 分钟（300 秒）')
  assertEqual(s.ratePerMin, 0.5, '超出 0.5 元/分钟')

  const g1 = store.gateOpen({ userId: 'u_gate', bayId: 'bay_1', source: 'scan' })
  assertEqual(g1.mode, 'start', '空闲开门 mode=start')
  assertEqual(g1.opened, true, '开门成功')
  assertEqual(store.getBalance('u_gate'), 45, '开门即收起步价 5 元 → 45')
  const o1 = store.getOrder(g1.orderId)
  assertEqual(o1.status, 'in_progress', '开门即生成进行中订单')
  assertEqual(o1.startFee, 5, '订单记录起步价 5')
  assertEqual(o1.price, 5, '订单初始金额 5')
  assertEqual(store.getBays().find((b) => b.id === 'bay_1').status, 'busy', '开门后工位占用')

  // 3) 他人使用中：不可开门
  store.upsertUser({ id: 'u_other', nickName: '别人', balance: 50, giftBalance: 0 })
  s = store.gateScan({ userId: 'u_other', bayId: 'bay_1' })
  assertEqual(s.canOpen, false, '他人使用中不可开门')
  assertEqual(s.reason, 'busy', '他人使用中 reason=busy')
  expectThrow(() => store.gateOpen({ userId: 'u_other', bayId: 'bay_1' }), 'BAY_BUSY', '他人使用中开门被拒')

  // 4) 一个人只可占用一个工位
  s = store.gateScan({ userId: 'u_gate', bayId: 'bay_3' })
  assertEqual(s.canOpen, false, '已占用 1 号工位时不能再开 3 号工位')
  assertEqual(s.reason, 'other_bay', 'reason=other_bay')
  assertEqual(s.otherBayName, '1号工位', '返回已在使用的工位名')
  expectThrow(() => store.gateOpen({ userId: 'u_gate', bayId: 'bay_3' }), 'OTHER_BAY_BUSY', '一人一工位被拦')

  // 4.1) 统一订单：洗车中下单（画个不同工位）不能占用别的工位 → 追加到当前订单，结束时统一结算
  expectThrow(
    () => store.createOrder({ userId: 'u_gate', serviceId: 'svc_interior', bayId: 'bay_3', carNo: '苏A·GATE1' }),
    'OTHER_BAY_BUSY',
    '已在 1 号工位洗车时，普通下单不能占用 3 号工位'
  )
  assertEqual(store.getBays().find((b) => b.id === 'bay_3').status, 'idle', '被拒的下单不占用 3 号工位')
  store.upsertUser({ id: 'u_gate', nickName: '门禁用户', balance: 150, giftBalance: 0 })
  const beforeAdd = 150
  const add1 = store.addOrderItem({ userId: 'u_gate', serviceId: 'svc_self_plus', qty: 1 })
  assertEqual(add1.mode, 'addon', '追加服务 mode=addon')
  assertEqual(add1.orderId, o1.id, '追加到进行中的同一张订单')
  assertEqual(store.getBalance('u_gate'), beforeAdd - 18, '追加服务立即扣款 18 元')
  assertEqual(store.getOrder(o1.id).extras.length, 1, '订单 extras 记录 1 条附加服务')
  assertEqual(store.getOrder(o1.id).extrasAmount, 18, '订单 extrasAmount=18')
  const add2 = store.addOrderItem({ userId: 'u_gate', serviceId: 'svc_self_plus', qty: 2 })
  assertEqual(add2.extras.length, 2, '可重复追加（数量 2）')
  assertEqual(add2.extrasAmount, 54, '附加服务累计 18 + 36 = 54')
  assertEqual(add2.totalPrice, 59, '当前合计 = 起步价 5 + 附加服务 54（未超时）')
  assertEqual(store.getBays().find((b) => b.id === 'bay_3').status, 'idle', '追加服务不占用别的工位')

  // 5) 20 秒：正计时；5 分钟内无超时费
  offset += 20000
  s = store.gateScan({ userId: 'u_gate', bayId: 'bay_1' })
  assertEqual(s.mode, 'reopen', '本人使用中 → 再次开门（不再停止计费）')
  assertEqual(s.usedSeconds, 20, '已用 20 秒')
  assertEqual(s.timeFee, 0, '5 分钟内超时费 0')
  assertEqual(s.extrasAmount, 54, '当前订单附加服务 54')
  assertEqual(s.currentFee, 59, '当前合计 = 起步价 5 + 附加服务 54')

  // 6) 再次开门：只开门，不重置计时、不扣费
  const g2 = store.gateOpen({ userId: 'u_gate', bayId: 'bay_1', source: 'click' })
  assertEqual(g2.mode, 'reopen', '再次开门 mode=reopen')
  assertEqual(store.getBalance('u_gate'), 96, '再次开门不扣费（重置为 150 后只扣追加 18 + 36 = 54 → 96）')
  assertEqual(store.getBays().find((b) => b.id === 'bay_1').startedAt, g1.startedAt, '不重置计时起点')
  assertEqual(g2.usedSeconds, 20, '返回已用 20 秒')

  // 7) 超过 5 分钟：0.5 元/分钟（不足 1 分钟按 1 分钟）
  offset += 300000 // 共 320 秒 → 超出 20 秒 → 按 1 分钟
  s = store.gateScan({ userId: 'u_gate', bayId: 'bay_1' })
  assertEqual(s.usedSeconds, 320, '已用 320 秒')
  assertEqual(s.timeFee, 0.5, '超出 20 秒按 1 分钟 → 0.5 元')
  // 距上次开门已超过 40 秒：不可再次开门（老板要求 1：超过 40 秒按钮不可用）
  assertEqual(s.canOpen, false, '超过 40 秒后不可再次开门')
  assertEqual(s.reason, 'reopen_expired', 'reason=reopen_expired')
  assertEqual(s.reopenRemainMs, 0, '剩余再次开门时间 0')
  assertEqual(s.reopenExpired, true, 'reopenExpired=true')
  assertEqual(s.currentFee, 0, '过期后不返回可开合计')
  offset += 400000 // 共 720 秒 → 超出 420 秒 → 7 分钟
  s = store.gateScan({ userId: 'u_gate', bayId: 'bay_1' })
  assertEqual(s.usedSeconds, 720, '已用 720 秒')
  assertEqual(s.timeFee, 3.5, '超出 7 分钟 → 3.5 元')
  assertEqual(s.reason, 'reopen_expired', '720 秒仍为已过期（不可再次开门）')

  // 8) 结束洗车：统一结算「起步价（已扣）+ 超时费 + 附加服务」、订单完成、释放工位
  const balBeforeFinish = store.getBalance('u_gate')
  const gf = store.gateFinish({ userId: 'u_gate', bayId: 'bay_1' })
  assertEqual(gf.mode, 'finish', '结束洗车 mode=finish')
  assertEqual(gf.usedSeconds, 720, '返回本次用时 720 秒')
  assertEqual(gf.timeFee, 3.5, '超时费 3.5 元')
  assertEqual(gf.extrasAmount, 54, '返回附加服务 54 元')
  assertEqual(gf.settleFee, 57.5, '本次扣款 = 超时费 3.5 + 附加服务 54 = 57.5')
  assertEqual(gf.totalPrice, 62.5, '合计 5 + 3.5 + 54 = 62.5 元')
  assertEqual(store.getBalance('u_gate'), Math.round((balBeforeFinish - 57.5) * 100) / 100, '只扣本次新增（超时费 + 附加服务），起步价开门时已扣')
  const o1d = store.getOrder(o1.id)
  assertEqual(o1d.status, 'done', '结束后订单 done')
  assertEqual(o1d.price, 62.5, '订单价格更新为合计 62.5')
  assertEqual(o1d.timeFee, 3.5, '订单记超时费 3.5')
  assertEqual(o1d.extrasAmount, 54, '订单保留附加服务 54')
  assertEqual(store.getBays().find((b) => b.id === 'bay_1').status, 'idle', '结束后工位空闲')
  assertEqual(store.getBays().find((b) => b.id === 'bay_1').startedAt, null, '结束后清空 startedAt')
  const gateLogs = store.read().doorLogs.filter((l) => l.type === 'gate' && l.mode !== 'manual')
  assertEqual(gateLogs.length, 5, '开/再开/追加×2/结束 都写 doorLogs（5 条）')
  assertEqual(gateLogs.filter((l) => l.mode === 'addon').length, 2, '追加服务写 doorLogs mode=addon')
  assertEqual(gateLogs.filter((l) => l.mode === 'finish').length, 1, '结束写 doorLogs mode=finish（含 extrasAmount/totalPrice）')

  // 9) 余额不足扣超时费：扣成欠费 → 订单变按待支付（unpaid）；未补缴不能扫码开门（2026-12-30）
  store.upsertUser({ id: 'u_debt', nickName: '欠费用户', balance: 5, giftBalance: 0 })
  const dg = store.gateOpen({ userId: 'u_debt', bayId: 'bay_1', source: 'click' })
  assertEqual(store.getBalance('u_debt'), 0, '刚好扣完起步价 5 → 0')
  offset += 600000 // 10 分钟 → 超出 5 分钟 → 2.5 元
  const dfin = store.gateFinish({ userId: 'u_debt', bayId: 'bay_1' })
  assertEqual(dfin.timeFee, 2.5, '超出 5 分钟 → 2.5 元')
  assertEqual(store.getBalance('u_debt'), -2.5, '余额不足 → 扣成欠费 -2.5')
  assertEqual(dfin.debt, 2.5, 'gateFinish 返回欠费 2.5')
  const debtOrder = store.getOrder(dg.orderId)
  assertEqual(debtOrder.debt, 2.5, '订单记录欠费 2.5')
  assertEqual(debtOrder.status, 'unpaid', '余额不足：订单转待支付 unpaid（不直接 done）')
  s = store.gateScan({ userId: 'u_debt', bayId: 'bay_1' })
  assertEqual(s.canOpen, false, '待支付订单未补缴：不能扫码开门')
  assertEqual(s.reason, 'unpaid_order', 'reason=unpaid_order（优先于 other_bay/balance）')
  assert(!!s.unpaid && s.unpaid.orderId === dg.orderId, 'gateScan 返回待支付订单摘要')
  assertEqual(s.unpaid.debt, 2.5, '待支付部分 = 2.5')
  assertEqual(s.unpaid.balancePaid, 5, '已扣除部分 = 起步价 5')
  expectThrow(
    () => store.gateOpen({ userId: 'u_debt', bayId: 'bay_1', source: 'scan' }),
    'UNPAID_ORDER',
    '待支付订单未补缴：gateOpen 被拒（UNPAID_ORDER）'
  )
  expectThrow(
    () => store.orderPayDebt({ userId: 'u_debt', orderId: 'JJ_NOT_EXIST', cashAmount: 10 }),
    'ORDER_NOT_FOUND',
    '补缴不存在的订单被拒'
  )
  expectThrow(
    () => store.orderPayDebt({ userId: 'u_debt', orderId: dg.orderId, cashAmount: 1 }),
    'PAY_REQUIRED',
    '补缴现场实付不足被拒（余额 0，欠 2.5）'
  )
  const payDebt = store.orderPayDebt({ userId: 'u_debt', orderId: dg.orderId, cashAmount: 2.5 })
  assertEqual(payDebt.status, 'done', '现场扫码补缴后订单 → done')
  assertEqual(payDebt.paid.cashPaid, 2.5, '补缴现场实付 2.5')
  assertEqual(payDebt.paid.balancePaid, 0, '余额不足部分未动余额（余额为负）')
  assertEqual(store.getOrder(dg.orderId).debt, 0, '补缴后订单欠费清零')
  expectThrow(
    () => store.orderPayDebt({ userId: 'u_debt', orderId: dg.orderId, cashAmount: 2.5 }),
    'ORDER_NOT_UNPAID',
    '已补缴订单不能重复补缴'
  )
  store.recharge({ userId: 'u_debt', amount: 7.5 })
  s = store.gateScan({ userId: 'u_debt', bayId: 'bay_1' })
  assertEqual(s.canOpen, true, '补缴 + 充值补足后可再开')

  // 10) 扣款顺序：先储值余额（本金），不足再赠送余额
  store.upsertUser({ id: 'u_gift2', nickName: '赠金用户', balance: 3, giftBalance: 10 })
  const gx = store.gateOpen({ userId: 'u_gift2', bayId: 'bay_3', source: 'scan' })
  assertEqual(store.getBalance('u_gift2'), 0, '起步价 5：先扣本金 3 → 0')
  assertEqual(store.getGiftBalance('u_gift2'), 8, '不足 2 再从赠送余额扣 → 8')
  assertEqual(store.getOrder(gx.orderId).balanceUsed, 3, '订单记本金 3')
  assertEqual(store.getOrder(gx.orderId).giftUsed, 2, '订单记赠金 2')

  // 11) 结束洗车权限与状态校验；统一入口 gateOpen(mode:'finish' / 'addon')
  expectThrow(() => store.gateFinish({ userId: 'u_other', bayId: 'bay_3' }), 'FORBIDDEN', '他人不能结束')
  expectThrow(() => store.gateFinish({ userId: 'u_gate', bayId: 'bay_1' }), 'NO_ACTIVE', '空闲工位不能结束')
  expectThrow(() => store.gateOpen({ userId: 'u_gate', bayId: 'bay_1', mode: 'addon', serviceId: 'svc_self_plus' }), 'NO_ACTIVE', '不在洗车时追加服务被拒')
  const addViaOpen = store.gateOpen({ userId: 'u_gift2', bayId: 'bay_3', mode: 'addon', serviceId: 'svc_interior', qty: 1 })
  assertEqual(addViaOpen.mode, 'addon', 'gateOpen(mode=addon) 统一入口追加服务')
  assertEqual(addViaOpen.extrasAmount, 129, '附加服务 129 元')
  const finViaOpen = store.gateOpen({ userId: 'u_gift2', bayId: 'bay_3', mode: 'finish' })
  assertEqual(finViaOpen.mode, 'finish', 'gateOpen(mode=finish) 统一入口结束洗车')
  assertEqual(finViaOpen.totalPrice, 5 + 129, '未超时：合计 = 起步价 5 + 附加服务 129')
  assertEqual(store.getBays().find((b) => b.id === 'bay_3').status, 'idle', '统一入口结束后释放工位')

  // 12) 结束洗车结算页数据 gateCheckout（隔离子表）
  store.upsertUser({ id: 'u_ck', nickName: '结算页用户', balance: 30, giftBalance: 5 })
  const ckOpen = store.gateOpen({ userId: 'u_ck', bayId: 'bay_3', source: 'click' })
  offset += 320000
  store.gateOpen({ userId: 'u_ck', bayId: 'bay_3', mode: 'addon', serviceId: 'svc_self_plus' })
  const ck = store.gateCheckout({ userId: 'u_ck', bayId: 'bay_3' })
  assertEqual(ck.bayId, 'bay_3', 'gateCheckout 返回工位')
  assertEqual(ck.usedSeconds, 320, 'gateCheckout 已用 320 秒')
  assertEqual(ck.timeFee, 0.5, 'gateCheckout 超时费 0.5')
  assertEqual(ck.extrasAmount, 18, 'gateCheckout 附加服务 18')
  assertEqual(ck.settleFee, 18.5, 'gateCheckout 本次应付 = 超时 0.5 + 附加 18')
  assertEqual(ck.totalPrice, 23.5, 'gateCheckout 合计 = 起步价 5 + 0.5 + 18')
  assertEqual(ck.extras.length, 1, 'gateCheckout 返回附注明细')
  assertEqual(ck.balance, 7, 'gateCheckout 余额（30 - 5 起步 - 18 追加 = 7）')
  assertEqual(ck.totalBalance, 12, 'gateCheckout 总余额（含赠金 5）')
  assertEqual(ck.wxpayEnabled, false, '本地演示 wxpayEnabled=false')
  assertEqual(ck.orderId, ckOpen.orderId, 'gateCheckout orderId 与本次开门订单一致')
  expectThrow(() => store.gateCheckout({ userId: 'u_other', bayId: 'bay_3' }), 'FORBIDDEN', 'gateCheckout 他人不可查看')
  expectThrow(() => store.gateFinish({ userId: 'u_ck', bayId: 'bay_3', payMethod: 'wxpay' }), 'PAY_NOT_CONFIGURED', '本地演示微信支付不可用')
  store.gateFinish({ userId: 'u_ck', bayId: 'bay_3' })
  expectThrow(() => store.gateCheckout({ userId: 'u_ck', bayId: 'bay_3' }), 'NO_ACTIVE', '结束后 gateCheckout 被拒')

console.log('\n【12】多服务项目预约与金额合计（左分类 + 右加号）')
store.upsertUser({ id: 'u_multi', phone: '13800001112' })
const multi = store.createBooking({
  userId: 'u_multi',
  items: [{ serviceId: 'svc_self', qty: 2 }, { serviceId: 'svc_manual_basic', qty: 1 }],
  date: '2027-02-01',
  time: '08:00',
  carNo: '苏A12345',
})
const pSelf = store.getServices().find((x) => x.id === 'svc_self')
const pManual = store.getServices().find((x) => x.id === 'svc_manual_basic')
assertEqual(multi.items.length, 2, '支持一次预约多个服务项目')
assertEqual(multi.amount, Math.round((pSelf.price * 2 + pManual.price) * 100) / 100, '合计金额 = 各项单价 × 数量之和')
assertEqual(multi.duration, pSelf.duration * 2 + pManual.duration, '合计时长 = 各项时长 × 数量之和')
assert(/×2/.test(multi.serviceName) && /\+/.test(multi.serviceName), 'serviceName 拼接多项并标出数量')
assertEqual(multi.status, 'pending', '提交后为待门店确认')
expectThrow(() => store.createBooking({ userId: 'u_multi', items: [], date: '2027-02-01', time: '12:00' }), 'PARAM', '未添加服务项目被拒')

console.log('\n【13】服务说明图文块（店主编辑 + 客户详情）')
const rich = store.saveService({
  id: 'svc_self', name: '自助精洗', category: 'car', price: 12, unit: '15 分钟', duration: 15,
  desc: '旧摘要',
  descBlocks: [
    { type: 'text', text: '含高压水枪与泡沫' },
    { type: 'image', url: 'https://example.com/a.jpg' },
    { type: 'text', text: '' },
  ],
  status: 'on', sort: 1,
})
const richSvc = store.getServices().find((x) => x.id === rich.id)
assertEqual(richSvc.descBlocks.length, 2, '图文块按序保存并过滤空文字')
assertEqual(richSvc.desc, '含高压水枪与泡沫', 'desc 摘要由文字块自动生成')
const toggleOff = Object.assign({}, richSvc, { status: 'off' })
delete toggleOff.descBlocks
store.saveService(toggleOff)
const toggleOn = Object.assign({}, richSvc, { status: 'on' })
delete toggleOn.descBlocks
store.saveService(toggleOn)
assertEqual(store.getServices().find((x) => x.id === rich.id).descBlocks.length, 2, '仅上下架不丢失已保存的图文说明')

  Date.now = realNow
  store.reset()
}

console.log('\n【14】营业额查询 + 预约状态计数（2026-12-30）')
store.reset()
// 预约计数：待确认/已确认/进行中各自计数，active = 三者之和；已取消含门店取消
{
  const dbu = store.read()
  dbu.users.u_demo_001.phone = '13800001111'
  store.write(dbu)
  const b0 = store.adminBookings({})
  assertEqual(b0.counts.confirmed, 1, '演示数据 1 条已确认预约')
  assertEqual(b0.counts.pending, 0, '演示数据无待确认预约')
  assertEqual(b0.counts.active, b0.counts.pending + b0.counts.confirmed + b0.counts.serving, '待处理总数 = 待确认 + 已确认 + 进行中')
  const nb = store.createBooking({ userId: 'u_demo_001', serviceId: 'svc_self', date: '2027-05-01', time: '08:00' })
  const b1 = store.adminBookings({})
  assertEqual(b1.counts.pending, 1, '新建预约后待确认 +1')
  assertEqual(b1.counts.active, 2, '待处理总数变为 2')
  store.adminBookingConfirm(nb.id)
  const b2 = store.adminBookings({})
  assertEqual(b2.counts.pending, 0, '确认后待确认 -1')
  assertEqual(b2.counts.confirmed, 2, '确认后已确认 +1')
  assertEqual(b2.counts.active, 2, '确认后待处理总数不变（不会在第一步就清零）')
  store.adminBookingStart(nb.id)
  const b3 = store.adminBookings({})
  assertEqual(b3.counts.confirmed, 1, '开始后已确认 -1')
  assertEqual(b3.counts.serving, 1, '开始后进行中 +1')
  assertEqual(b3.counts.active, 2, '开始后待处理总数仍为 2')
  const nb2 = store.createBooking({ userId: 'u_demo_001', serviceId: 'svc_self', date: '2027-05-02', time: '08:00' })
  store.adminBookingCancel(nb2.id)
  const b4 = store.adminBookings({})
  assertEqual(b4.counts.cancelled, 1, '门店取消计入已取消计数')
  assertEqual(b4.counts.pending, 0, '门店取消后待确认为 0')
  assertEqual(b4.counts.active, 2, '取消单不计入待处理总数')
  const c1 = store.adminBookings({ status: 'cancelled' })
  assertEqual(c1.total, 1, '已取消筛选能查到 shop_cancelled 预约')
  const s1 = store.adminSummary()
  assertEqual(s1.bookings.active, 2, 'adminSummary.bookings.active = 待确认 + 已确认 + 进行中')
  assertEqual(s1.bookings.serving, 1, 'adminSummary.bookings.serving 单独计数')
}

// 营业额查询：默认近 30 天（先重置，避免上面预约开始生成的订单影响口径）
store.reset()
{
  const r0 = store.adminRevenue({})
  assertEqual(r0.days, 30, '默认查询近 30 天')
  assertEqual(r0.summary.orderCount, 3, '演示数据 3 笔有效订单')
  assertEqual(r0.summary.revenue, 140, '营业额 = 12 + 39 + 89 = 140')
  assertEqual(r0.summary.avgTicket, 46.67, '客单价 140 / 3 = 46.67')
  assertEqual(r0.summary.netRevenue, 140, '未退款时净营业额 = 营业额')
  assertEqual(r0.list.length, 3, '明细返回 3 单')
  expectThrow(() => store.adminRevenue({ start: '2025-01-01', end: '2026-12-31' }), 'DATE_RANGE_TOO_LONG', '超过 1 年（366 天）被拒')
  expectThrow(() => store.adminRevenue({ start: '2026-12-30', end: '2026-12-01' }), 'DATE_INVALID', '开始日期晚于结束日期被拒')
  expectThrow(() => store.adminRevenue({ start: '2026/12/01', end: '2026-12-30' }), 'DATE_INVALID', '日期格式错误被拒')
  // 退款：净营业额扣减退款金额
  const dbR = store.read()
  const rf = dbR.orders.find((o) => o.id === 'JJDEMO0002')
  rf.refunded = true
  rf.refundAmount = 39
  store.write(dbR)
  const r1 = store.adminRevenue({})
  assertEqual(r1.summary.revenue, 140, '退款不改营业总额（毛额）')
  assertEqual(r1.summary.refundCount, 1, '退款笔数 1')
  assertEqual(r1.summary.refundAmount, 39, '退款金额 39')
  assertEqual(r1.summary.netRevenue, 101, '净营业额 = 140 - 39 = 101')
}
/* ------------------ 15. 预约服务单只读 + 完成支持自定义项目（2026-12-30 晚） ------------------ */
console.log('\n【15】预约服务单只读（不能自行结束/取消）+ 完成支持自定义项目、订单完成按项目结算')
store.reset()
{
  // 预约 → 确认 → 开始（生成 source=booking 订单）
  store.upsertUser({ id: 'u_fin2', phone: '13800008888', balance: 100, giftBalance: 0 })
  const bk = store.createBooking({ userId: 'u_fin2', serviceId: 'svc_self', date: '2027-03-01', time: '08:00' })
  store.adminBookingConfirm(bk.id)
  const st = store.adminBookingStart(bk.id)
  const ord = store.getOrder(st.orderId)
  assertEqual(ord.source, 'booking', '预约开始生成的订单带 source=booking')
  expectThrow(() => store.finishOrder(ord.id), 'ORDER_BOOKING_LOCKED', '预约服务单不能走 order.finish（须门店在预约管理完成）')
  expectThrow(() => store.cancelOrder(ord.id), 'ORDER_BOOKING_LOCKED', '预约服务单用户不能自行取消')
  expectThrow(() => store.cancelBooking(bk.id), 'BOOKING_STATUS_INVALID', '已开始服务的预约用户不能取消')

  // 完成弹层：目录项目 + 多个自定义项目
  const fin = store.adminBookingFinish({
    bookingId: bk.id,
    items: [{ serviceId: 'svc_self', qty: 1 }],
    customItems: [{ name: '内饰清洁', amount: 20 }, { name: '轮胎上光', amount: 10 }],
    cashAmount: 0,
  })
  assertEqual(fin.amount, 42, '完成合计 = 目录项目 12 + 自定义 20 + 10 = 42')
  assertEqual(fin.serviceName, '自助精洗 + 内饰清洁 + 轮胎上光', '服务名包含自定义项目')
  const finOrd = store.getOrder(ord.id)
  assertEqual(finOrd.items.length, 3, '订单 items 含 2 个自定义项目')
  assert(finOrd.items.some((x) => x.custom === true && x.name === '内饰清洁' && x.price === 20), '自定义项目标记 custom 且按填写金额计费')
  assertEqual(store.getBalance('u_fin2'), 58, '余额优先扣 42 → 100 - 42 = 58')
  assertEqual(store.getBookings('u_fin2').find((b) => b.id === bk.id).status, 'done', '预约完成 → done')

  // 只保留自定义项目（目录项目全删）也能完成，余额不足部分现场实付
  const bk2 = store.createBooking({ userId: 'u_fin2', serviceId: 'svc_self', date: '2027-03-02', time: '08:00' })
  store.adminBookingConfirm(bk2.id)
  store.adminBookingStart(bk2.id)
  const fin2 = store.adminBookingFinish({
    bookingId: bk2.id,
    items: [],
    customItems: [{ name: '现场打蜡', amount: 66 }],
    cashAmount: 66,
  })
  assertEqual(fin2.amount, 66, 'items 为空数组 + 自定义项目 66 → 合计 66（不回落预约项目）')
  assertEqual(fin2.balancePaid, 58, '余额 58 先扣')
  assertEqual(fin2.cashPaid, 8, '余额不足部分 8 现场实付')
  assertEqual(store.getBalance('u_fin2'), 0, '余额扣至 0')

  // 人工服务单：管理端完成时选项目 + 自定义加项 → 按差额补收（余额优先 + 现场实付）
  store.upsertUser({ id: 'u_fin3', phone: '13800007777', balance: 100, giftBalance: 0 })
  const man = store.createOrder({ userId: 'u_fin3', serviceId: 'svc_manual_basic', bayId: 'bay_3', payMethod: 'balance' })
  assertEqual(man.status, 'paid', '人工服务单下单即已支付（39 元已扣）')
  assertEqual(store.getBalance('u_fin3'), 61, '下单扣 39 → 61')
  const finMan = store.finishOrder(man.id, {
    items: [{ serviceId: 'svc_manual_basic', qty: 1 }],
    customItems: [{ name: '发动机舱清洗', amount: 30 }],
    cashAmount: 0,
  })
  assertEqual(finMan.amount, 69, '完成合计 = 原项目 39 + 自定义 30 = 69')
  assertEqual(store.getBalance('u_fin3'), 31, '补收差额 30（余额 61 → 31）')
  assertEqual(finMan.paidByCash, 0, '无现金补收时 paidByCash=0')
  assertEqual(finMan.status, 'done', '人工服务单完成 → done')
  assert(finMan.items.some((x) => x.custom === true && x.name === '发动机舱清洗'), '人工单 order.items 含自定义项目')

  // 加项金额超过余额且未填实付 → PAY_REQUIRED（并提示需现场收取金额）
  const man2 = store.createOrder({ userId: 'u_fin3', serviceId: 'svc_self', bayId: 'bay_1', payMethod: 'balance' })
  let payErr = null
  try {
    store.finishOrder(man2.id, { items: [{ serviceId: 'svc_manual_wax', qty: 1 }], cashAmount: 0 })
  } catch (e) {
    payErr = e
  }
  assert(!!payErr && payErr.code === 'PAY_REQUIRED', '加项金额远超余额且未填实付 → PAY_REQUIRED')
  assert(payErr && /还需现场收取/.test(payErr.message), 'PAY_REQUIRED 提示还需现场收取的金额：' + (payErr && payErr.message))
  // 填足实付后完成
  const finMan2 = store.finishOrder(man2.id, { items: [{ serviceId: 'svc_manual_wax', qty: 1 }], cashAmount: 200 })
  assertEqual(finMan2.amount, 89, '换成人工普洗+打蜡 89 → 合计 89')
  assert(finMan2.paidByCash > 0, '余额不足部分记现场实付：' + finMan2.paidByCash)
  assertEqual(finMan2.status, 'done', '补足实付后完成成功')
}

store.reset()

/* ------------------ 16. 预约选工位占用 + 完成释放 + 禁止预约（2026-12-31） ------------------ */
console.log('\n【16】预约开始选工位占用、完成释放时段、禁止预约日期范围（最长 7 天、唯一有效范围）')
store.reset()
{
  store.upsertUser({ id: 'u_bk_bay', phone: '13800006666', balance: 200, giftBalance: 0 })
  store.upsertUser({ id: 'u_other_x' })
  // 工位：bay_1 空闲，bay_3 停用保养中（演示数据 bay_2 使用中）
  const db0 = store.read()
  db0.bays.find((b) => b.id === 'bay_3').status = 'disabled'
  store.write(db0)

  const b = store.createBooking({ userId: 'u_bk_bay', serviceId: 'svc_self', date: '2027-06-01', time: '08:00' })
  store.adminBookingConfirm(b.id)
  // 选择停用保养中的 3 号工位开始 → 占用 busy、停用前状态记录 disabled
  const st = store.adminBookingStart({ bookingId: b.id, bayId: 'bay_3' })
  assertEqual(st.bayId, 'bay_3', '预约开始选择工位 bay_3 成功')
  assertEqual(store.adminBays().find((x) => x.id === 'bay_3').status, 'busy', '开始后所选工位变为使用中（被占用）')
  const db1 = store.read()
  assertEqual(db1.bays.find((x) => x.id === 'bay_3').occupiedBy, 'u_bk_bay', '工位 occupiedBy 记录预约用户')
  assertEqual(db1.bays.find((x) => x.id === 'bay_3').orderId, st.orderId, '工位挂上预约生成的订单')
  expectThrow(
    () => store.gateOpen({ userId: 'u_other_x', bayId: 'bay_3' }),
    'BAY_BUSY',
    '他人不能扫码打开被预约占用的工位'
  )
  expectThrow(
    () => store.gateOpen({ userId: 'u_bk_bay', bayId: 'bay_3' }),
    'NOT_GATE_ORDER',
    '预约本人也不能自行开门（预约单由门店安排）'
  )
  // 使用中的工位不能选
  const b2 = store.createBooking({ userId: 'u_bk_bay', serviceId: 'svc_self', date: '2027-06-02', time: '08:00' })
  store.adminBookingConfirm(b2.id)
  expectThrow(() => store.adminBookingStart({ bookingId: b2.id, bayId: 'bay_2' }), 'BAY_BUSY', '使用中的工位不能安排预约')
  // 未指定工位时自动挑空闲工位
  const st2 = store.adminBookingStart({ bookingId: b2.id })
  assertEqual(st2.bayId, 'bay_1', '未指定工位时自动占用空闲工位 bay_1')
  store.adminBookingFinish({ bookingId: b2.id, cashAmount: 0 })
  assertEqual(store.adminBays().find((x) => x.id === 'bay_1').status, 'idle', '空闲工位上的预约完成后释放为空闲')

  // 完成 3 号工位上的预约：时段释放，工位恢复停用保养
  store.adminBookingFinish({ bookingId: b.id, cashAmount: 0 })
  assertEqual(store.adminBays().find((x) => x.id === 'bay_3').status, 'disabled', '停用保养中的工位被预约完成后恢复「已停用」')
  const slotsAfter = store.bookingSlots('2027-06-01')
  assertEqual(slotsAfter.slots.find((x) => x.time === '08:00').full, false, '预约完成后 08:00 时段立即释放（可再约）')
  // 其他用户可再约同日期同时段
  store.upsertUser({ id: 'u_bk_bay2', phone: '13800007777' })
  const b3 = store.createBooking({ userId: 'u_bk_bay2', serviceId: 'svc_self', date: '2027-06-01', time: '08:00' })
  assert(!!b3.id, '已完成释放后其他用户可预约同一时段')

  // 禁止预约：最长 7 天、仅一个有效范围、恢复后可重新设置
  const blk = store.adminBookingBlockSet({ start: '2027-06-10', end: '2027-06-16' })
  assertEqual(blk.block.days, 7, '禁止预约日期范围 7 天（最长 7 天）')
  const slB = store.bookingSlots('2027-06-12')
  assertEqual(slB.blocked, true, '禁止预约范围内日期 blocked=true')
  assert(slB.slots.every((x) => x.full === true), '禁止预约范围内所有时段置灰')
  expectThrow(
    () => store.createBooking({ userId: 'u_bk_bay', serviceId: 'svc_self', date: '2027-06-12', time: '08:00' }),
    'DATE_BLOCKED',
    '禁止预约范围内不可提交预约'
  )
  expectThrow(
    () => store.adminBookingBlockSet({ start: '2027-06-20', end: '2027-06-21' }),
    'BOOKING_BLOCK_EXISTS',
    '已有有效禁止范围时不能直接再设置（必须先恢复预约）'
  )
  expectThrow(
    () => store.adminBookingBlockSet({ start: '2027-07-01', end: '2027-07-08' }),
    'DATE_RANGE_TOO_LONG',
    '超过 7 天被拒'
  )
  assertEqual(store.bookingSlots('2027-06-09').blocked, false, '范围外日期不受影响')
  store.adminBookingBlockClear()
  assertEqual(store.bookingSlots('2027-06-12').blocked, false, '恢复预约后日期不再禁止')
  const b4 = store.createBooking({ userId: 'u_bk_bay', serviceId: 'svc_self', date: '2027-06-12', time: '08:00' })
  assert(!!b4.id, '恢复预约后该日期可正常预约')
  const blk2 = store.adminBookingBlockSet({ start: '2027-08-01', end: '2027-08-02' })
  assertEqual(blk2.block.days, 2, '恢复预约后可以重新选择新的禁止预约日期范围')
  store.adminBookingBlockClear()
  expectThrow(() => store.adminBookingBlockClear(), 'BOOKING_BLOCK_NOT_FOUND', '没有禁止范围时恢复预约被拒')
}

/* ---------- 4.x 已过预约时段：置灰 + 提交拦截（2026-12-31） ---------- */
{
  const realNowPast = Date.now
  const bjTs = (y, m, d, h, mi) => Date.UTC(y, m - 1, d, h - 8, mi, 0)
  // 北京时间 2026-12-31 21:00：今天三个时段全部已过
  Date.now = () => bjTs(2026, 12, 31, 21, 0)
  const slNight = store.bookingSlots('2026-12-31')
  assertEqual(slNight.today, '2026-12-31', 'bookingSlots 返回 today=2026-12-31')
  assertEqual(slNight.dayPast, true, '21:00 时今天全部时段已过（dayPast=true）')
  assert(slNight.slots.every((x) => x.past === true && x.full === true && x.remain === 0), '21:00 时今天 3 个时段全部 past/full/remain=0', JSON.stringify(slNight.slots))
  expectThrow(
    () => store.createBooking({ userId: 'u_bk_bay', serviceId: 'svc_self', date: '2026-12-31', time: '08:00' }),
    'SLOT_PAST',
    '21:00 提交今天 08:00-12:00 被拒（SLOT_PAST）'
  )
  expectThrow(
    () => store.createBooking({ userId: 'u_bk_bay', serviceId: 'svc_self', date: '2026-12-30', time: '16:00' }),
    'SLOT_PAST',
    '提交昨天时段被拒（SLOT_PAST）'
  )
  const slTomorrow = store.bookingSlots('2027-01-01')
  assert(slTomorrow.dayPast === false && slTomorrow.slots.every((x) => x.past === false), '明天各时段不受影响（past=false）', JSON.stringify(slTomorrow.slots))

  // 北京时间 2026-12-31 12:00 整：08:00-12:00 刚结束 → 已过；12:00 / 16:00 可约
  Date.now = () => bjTs(2026, 12, 31, 12, 0)
  const slNoon = store.bookingSlots('2026-12-31')
  const noonPast = {}
  slNoon.slots.forEach((x) => { noonPast[x.time] = x.past })
  assert(noonPast['08:00'] === true && noonPast['12:00'] === false && noonPast['16:00'] === false && slNoon.dayPast === false, '12:00 整：今天 08:00-12:00 已过置灰，12:00 / 16:00 段仍可约', JSON.stringify(slNoon.slots))
  expectThrow(
    () => store.createBooking({ userId: 'u_bk_bay', serviceId: 'svc_self', date: '2026-12-31', time: '08:00' }),
    'SLOT_PAST',
    '12:00 后不能再约当天 08:00-12:00 时段'
  )

  // 北京时间 2026-12-31 09:00：08:00-12:00 仍在进行中 → 可约
  Date.now = () => bjTs(2026, 12, 31, 9, 0)
  const slMorning = store.bookingSlots('2026-12-31')
  assert(slMorning.slots.every((x) => x.past === false) && slMorning.dayPast === false, '09:00 时今天 08:00-12:00 仍在进行中，三个时段均可约', JSON.stringify(slMorning.slots))
  const bkMorning = store.createBooking({ userId: 'u_bk_bay', serviceId: 'svc_self', date: '2026-12-31', time: '08:00' })
  assert(!!bkMorning.id, '09:00 可正常预约当天 08:00-12:00 时段')
  Date.now = realNowPast
  store.reset()
}

/* ------------------ 5. 汇总 ------------------ */
console.log('\n' + '='.repeat(52))
console.log(`通过 ${pass} 项，失败 ${fail} 项`)
if (fail) {
  console.log('\n失败用例：')
  failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}`))
  console.log('='.repeat(52) + '\n')
  process.exit(1)
}
console.log('✓ 全部业务逻辑测试通过')
console.log('='.repeat(52) + '\n')
