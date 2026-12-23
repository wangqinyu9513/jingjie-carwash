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
assert(db.services.length === 5, '服务项目 5 个')
assert(db.bays.length === 3, '工位 3 个')
assertEqual(store.getBalance('u_demo_001'), 168.5, '初始余额 168.5')
assert(store.getServices().every((s) => s.status === 'on'), '只返回上架服务')

console.log('\n【3】下单与扣款')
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
const door = store.openDoor({ orderId: order.id })
assert(/^\d{4}$/.test(door.code), '开门口令为 4 位数字', { code: door.code })
assertEqual(door.expiresIn, 30, '口令有效期 30 秒')
assertEqual(store.getOrder(order.id).status, 'in_progress', '开门后状态变为洗车中')
assert(!!store.getOrder(order.id).startedAt, '记录开始时间')

console.log('\n【6】核销')
const verified = store.verifyPickupCode(door.code)
assertEqual(verified.ok, true, '正确口令核销成功')
assertEqual(store.verifyPickupCode('0000').ok, false, '错误口令核销失败')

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

console.log('\n【9】预约与排队')
const booking = store.createBooking({
  userId: 'u_demo_001',
  serviceId: 'svc_manual_basic',
  date: '明天',
  time: '10:00',
  carNo: '苏A·TEST1',
})
assert(!!booking.id, '预约创建成功')
assertEqual(store.getBookings('u_demo_001').length, 2, '预约列表 2 条（含演示数据）')
store.cancelBooking(booking.id)
assertEqual(
  store.getBookings('u_demo_001').find((b) => b.id === booking.id).status,
  'cancelled',
  '预约取消成功'
)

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
assertEqual(adj.balance, 230, '余额增加正确（219.5 + 10.5）')
assertEqual(store.adjustBalance('u_demo_001', -0.5, '抹零').balance, 229.5, '余额扣减正确')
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

console.log('\n【20】扫码 / 点击开门：方案A计费（基础价 + 0.3 元/分钟）、60 秒重开、未充值不开门')
store.reset()
{
  const realNow = Date.now
  let offset = 0
  Date.now = () => realNow() + offset

  // 未绑车牌 → 先引导绑车牌
  store.upsertUser({ id: 'u_noplate', nickName: '无牌', balance: 100, giftBalance: 0, carNo: '', plates: [] })
  let s = store.gateScan({ userId: 'u_noplate', bayId: 'bay_1' })
  assertEqual(s.hasPlate, false, '未绑定车牌 hasPlate=false')
  assertEqual(s.reason, 'no_plate', '未绑车牌 reason=no_plate')
  expectThrow(() => store.gateOpen({ userId: 'u_noplate', bayId: 'bay_1' }), 'PLATE_REQUIRED', '未绑车牌不能开门')

  // 已绑车牌但余额 0（未充值）：只能看，不能开门
  store.upsertUser({ id: 'u_gate', nickName: '开门用户', balance: 0, giftBalance: 0, carNo: '苏A·G8T01', plates: ['苏A·G8T01'] })
  s = store.gateScan({ userId: 'u_gate', bayId: 'bay_1' })
  assertEqual(s.hasPlate, true, '已绑车牌 hasPlate=true')
  assertEqual(s.canOpen, false, '余额 0 未充值：不能开门')
  assertEqual(s.reason, 'balance', '未充值 reason=balance')
  assertEqual(s.needRecharge, 12, '还需充值 = 基础价 12 元')
  expectThrow(() => store.gateOpen({ userId: 'u_gate', bayId: 'bay_1' }), 'BALANCE_NOT_ENOUGH', '未充值开门被拒')
  assertEqual(store.getBays().find((b) => b.id === 'bay_1').status, 'idle', '余额不足不占用工位')

  // 充值 50 → 扫空闲工位：扣基础价 12，生成订单并开始计费
  store.recharge({ userId: 'u_gate', amount: 50 })
  assertEqual(store.getBalance('u_gate'), 50, '充值 50 到账')
  s = store.gateScan({ userId: 'u_gate', bayId: 'bay_1' })
  assertEqual(s.canOpen, true, '余额充足可开门')
  assertEqual(s.mode, 'start', '空闲工位 mode=start')
  assertEqual(s.gateId, '1', 'bay_1 对应 1 号门')
  assertEqual(s.basePrice, 12, '基础价取「自助精洗」12 元')

  const g1 = store.gateOpen({ userId: 'u_gate', bayId: 'bay_1', source: 'scan' })
  assertEqual(g1.mode, 'start', '空闲开门 mode=start')
  assertEqual(g1.opened, true, '开门成功')
  assertEqual(store.getBalance('u_gate'), 38, '开门扣基础价 12 → 38')
  const o1 = store.getOrder(g1.orderId)
  assertEqual(o1.status, 'in_progress', '开门即生成进行中订单')
  assertEqual(o1.gateBilling, true, '订单标记门禁计费')
  assertEqual(o1.basePrice, 12, '订单记录基础价 12')
  const b1 = store.getBays().find((b) => b.id === 'bay_1')
  assertEqual(b1.status, 'busy', '开门后工位占用')
  assertEqual(b1.startedAt, g1.startedAt, '开门即开始计时')
  assertEqual(b1.reopenUsed, false, '免确认重开机会初始未用')

  // 他人使用中：不可开门
  store.upsertUser({ id: 'u_other', nickName: '别人', balance: 50, giftBalance: 0, carNo: '苏A·OTHER', plates: ['苏A·OTHER'] })
  s = store.gateScan({ userId: 'u_other', bayId: 'bay_1' })
  assertEqual(s.canOpen, false, '他人使用中不可开门')
  assertEqual(s.reason, 'busy', '他人使用中 reason=busy')
  expectThrow(() => store.gateOpen({ userId: 'u_other', bayId: 'bay_1' }), 'BAY_BUSY', '他人使用中开门被拒')

  // 使用 20 秒后同一人同一门再次扫码（60 秒内）：免确认直接开门，计费不停止，重新开始计费（仅一次）
  offset += 20000
  s = store.gateScan({ userId: 'u_gate', bayId: 'bay_1' })
  assertEqual(s.withinMinute, true, '60 秒内 withinMinute=true')
  assertEqual(s.mode, 'reopen', '60 秒内本人 mode=reopen（不停止计费）')
  assertEqual(s.noConfirm, true, '首次 60 秒内重开免确认')
  assertEqual(s.resetBilling, true, '重开重新开始计费')
  assertEqual(s.usedSeconds, 20, '重开前已用 20 秒')

  const g2 = store.gateOpen({ userId: 'u_gate', bayId: 'bay_1', source: 'scan' })
  assertEqual(g2.mode, 'reopen', '重开模式 reopen')
  assertEqual(g2.resetBilling, true, '第一次重开重置计费起点')
  assertEqual(store.getBalance('u_gate'), 38, '重开不加收费用')
  assertEqual(store.getOrder(o1.id).status, 'in_progress', '重开时订单仍在进行中（计费不停止）')
  const b2 = store.getBays().find((b) => b.id === 'bay_1')
  assertEqual(b2.reopenUsed, true, '免确认重开机会已用掉')
  assertEqual(b2.startedAt, g2.startedAt, '计费起点重置为本次开门时间')

  // 再过 10 秒（仍在 60 秒内，但免确认已用）：还需确认；只开门，计费不停止、不重置计时
  offset += 10000
  s = store.gateScan({ userId: 'u_gate', bayId: 'bay_1' })
  assertEqual(s.mode, 'reopen', '已用免确认后 60 秒内仍为 reopen')
  assertEqual(s.noConfirm, false, '免确认仅一次，之后需确认')
  assertEqual(s.resetBilling, false, '之后不再重新计时')
  const startedBefore = b2.startedAt
  const g3 = store.gateOpen({ userId: 'u_gate', bayId: 'bay_1', source: 'click' })
  assertEqual(g3.mode, 'reopen', '点击再次开门 mode=reopen')
  assertEqual(g3.resetBilling, false, '只开门不重置计费')
  assertEqual(store.getBays().find((b) => b.id === 'bay_1').startedAt, startedBefore, '计费起点保持不变')
  assertEqual(store.getBalance('u_gate'), 38, '只开门不扣费')

  // 超过 60 秒（距上次开门 61 秒，距计费起点 71 秒）：确认后停止计费并开门，时长费 0.3 元/分钟（不足 1 分钟按 1 分钟）
  offset += 61000
  s = store.gateScan({ userId: 'u_gate', bayId: 'bay_1' })
  assertEqual(s.withinMinute, false, '超过 60 秒 withinMinute=false')
  assertEqual(s.mode, 'finish', '超过 60 秒 mode=finish（停止计费）')
  assertEqual(s.usedSeconds, 71, '已用 71 秒（从最后计费起点算）')
  assertEqual(s.timeFee, 0.6, '时长费 0.6 元（71 秒按 2 分钟）')

  const g4 = store.gateOpen({ userId: 'u_gate', bayId: 'bay_1', source: 'scan' })
  assertEqual(g4.mode, 'finish', '停止计费并开门 mode=finish')
  assertEqual(g4.usedSeconds, 71, '返回本次使用 71 秒')
  assertEqual(g4.timeFee, 0.6, '时长费 0.6 元')
  assertEqual(g4.totalPrice, 12.6, '本单合计 = 基础 12 + 时长 0.6 = 12.6')
  assertEqual(store.getBalance('u_gate'), 37.4, '追加扣时长费 0.6 → 37.4')
  const o1d = store.getOrder(o1.id)
  assertEqual(o1d.status, 'done', '停止计费后订单 done')
  assertEqual(o1d.price, 12.6, '订单价格更新为合计 12.6')
  assertEqual(o1d.finishedAt, store.getBays().find((b) => b.id === 'bay_1').lastOpenAt, '订单记录结束时间')
  const bIdle = store.getBays().find((b) => b.id === 'bay_1')
  assertEqual(bIdle.status, 'idle', '停止计费后工位空闲')
  assertEqual(bIdle.startedAt, null, '停止计时清空 startedAt')
  assertEqual(store.read().doorLogs.filter((l) => l.type === 'gate').length, 4, '4 次开门都写 doorLogs')

  // 余额不足扣时长费：扣成负（记欠费），下次开门前需充值补足（欠费 + 基础价）
  store.upsertUser({ id: 'u_gate', balance: 12, giftBalance: 0 })
  const g5 = store.gateOpen({ userId: 'u_gate', bayId: 'bay_1', source: 'click' })
  assertEqual(g5.mode, 'start', '调整余额为 12 后可再次开门')
  assertEqual(store.getBalance('u_gate'), 0, '刚好扣完基础价 12 → 0')
  offset += 300000 // 5 分钟
  s = store.gateScan({ userId: 'u_gate', bayId: 'bay_1' })
  assertEqual(s.timeFee, 1.5, '5 分钟时长费 1.5 元')
  const g6 = store.gateOpen({ userId: 'u_gate', bayId: 'bay_1', source: 'click' })
  assertEqual(g6.timeFee, 1.5, '停止计费扣 1.5 元')
  assertEqual(store.getBalance('u_gate'), -1.5, '余额不足 → 扣成欠费 -1.5')
  assertEqual(store.getOrder(g6.orderId).debt, 1.5, '订单记录欠费 1.5')
  s = store.gateScan({ userId: 'u_gate', bayId: 'bay_1' })
  assertEqual(s.reason, 'balance', '欠费未补：不能再次开门')
  assertEqual(s.needRecharge, 13.5, '还需充值 = 欠费 1.5 + 基础价 12 = 13.5')
  expectThrow(() => store.gateOpen({ userId: 'u_gate', bayId: 'bay_1' }), 'BALANCE_NOT_ENOUGH', '欠费未补开门被拒')
  store.recharge({ userId: 'u_gate', amount: 13.5 })
  s = store.gateScan({ userId: 'u_gate', bayId: 'bay_1' })
  assertEqual(s.canOpen, true, '充值补足欠费 + 基础价后可开门')

  // 扣款顺序：先储值余额（本金）再赠送余额
  store.upsertUser({ id: 'u_gift_gate', nickName: '赠金用户', balance: 5, giftBalance: 20, carNo: '苏A·GG01', plates: ['苏A·GG01'] })
  const gg = store.gateOpen({ userId: 'u_gift_gate', bayId: 'bay_1', source: 'scan' })
  assertEqual(gg.mode, 'start', '赠金用户可开门')
  assertEqual(store.getBalance('u_gift_gate'), 0, '基础价 12：先扣本金 5 → 0')
  assertEqual(store.getGiftBalance('u_gift_gate'), 13, '不足 7 再从赠送余额扣（20-7=13）')

  // 原订单流程占用的工位（demo 单 JJDEMO0001，非门禁计费）：本人扫码停止计费并释放，不追加时长费
  store.upsertUser({ id: 'u_demo_001', carNo: '苏A·8D6K2', plates: ['苏A·8D6K2'] })
  s = store.gateScan({ userId: 'u_demo_001', bayId: 'bay_2' })
  assertEqual(s.mode, 'finish', '订单使用中的工位：本人扫码 mode=finish')
  const legacyBal = store.getBalance('u_demo_001')
  const g7 = store.gateOpen({ userId: 'u_demo_001', bayId: 'bay_2', source: 'scan' })
  assertEqual(g7.mode, 'finish', '订单工位扫码开门=停止计费')
  assertEqual(g7.timeFee, 0, '普通订单不额外收时长费')
  assertEqual(store.getBalance('u_demo_001'), legacyBal, '普通订单停止不追加扣款')
  assertEqual(store.getOrder('JJDEMO0001').status, 'done', '停止计费后订单置为完成')
  assertEqual(store.getBays().find((b) => b.id === 'bay_2').status, 'idle', '订单工位释放为空闲')

  Date.now = realNow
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
