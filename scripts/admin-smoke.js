/**
 * 管理端页面冒烟测试
 *
 * 目的：在 Node 里真实加载 5 个管理端页面，执行 onLoad + load()，
 * 验证页面逻辑不会在运行时抛错、setData 的数据结构符合模板预期。
 *
 * 这比静态检查更接近真实：能抓到「方法名拼错」「字段取不到」
 * 「异步流程里 this 丢失」这类只有跑起来才暴露的问题。
 *
 * 用法：node scripts/admin-smoke.js
 */

const path = require('path')

/* ------------------ 1. 模拟小程序运行环境 ------------------ */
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
  hideToast() {},
  showModal(opts) {
    // 默认点「取消」，避免测试里误触发写操作
    if (opts && opts.success) opts.success({ confirm: false, cancel: true, content: '' })
    if (opts && opts.complete) opts.complete()
  },
  showLoading() {},
  hideLoading() {},
  showActionSheet(opts) {
    if (opts && opts.fail) opts.fail({ errMsg: 'cancel' })
  },
  navigateTo() {},
  navigateBack() {},
  switchTab() {},
  stopPullDownRefresh() {},
  vibrateShort() {},
  setNavigationBarTitle() {},
  makePhoneCall() {},
  openLocation() {},
}

// 必须是同一个对象引用：代码里会读 getApp().globalData.dataSource 判断数据源，
// 每次返回新对象会导致测试里改了状态却读不到
const APP = {
  globalData: {
    dataSource: 'local',
    userId: 'u_demo_001',
    shopName: '净界自助洗车 · 城东旗舰店',
  },
}
global.getApp = () => APP

global.getCurrentPages = () => [{ route: 'pages/admin/index/index' }]

/* ------------------ 2. 简易 setData（支持 a.b 路径） ------------------ */
function setPath(obj, key, val) {
  if (key.indexOf('.') < 0) {
    obj[key] = val
    return
  }
  const parts = key.split('.')
  let cur = obj
  for (let i = 0; i < parts.length - 1; i++) {
    if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) cur[parts[i]] = {}
    cur = cur[parts[i]]
  }
  cur[parts[parts.length - 1]] = val
}

function instantiate(conf) {
  const inst = Object.assign({}, conf)
  inst.data = JSON.parse(JSON.stringify(conf.data || {}))
  inst.setData = function (patch, cb) {
    Object.keys(patch || {}).forEach((k) => setPath(inst.data, k, patch[k]))
    if (typeof cb === 'function') cb()
  }
  return inst
}

/* ------------------ 3. 加载页面 ------------------ */
let currentPageConf = null
global.Page = (conf) => {
  currentPageConf = conf
}

function loadPage(rel) {
  const abs = path.resolve(__dirname, '../miniprogram/pages/admin', rel)
  delete require.cache[require.resolve(abs)]
  currentPageConf = null
  require(abs)
  if (!currentPageConf) throw new Error(`${rel} 未调用 Page()`)
  return instantiate(currentPageConf)
}

/* ------------------ 4. 断言 ------------------ */
let pass = 0
let fail = 0
const failures = []

function check(cond, name, extra) {
  if (cond) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    failures.push(name)
    console.log(`  ✕ ${name}${extra ? ' — ' + JSON.stringify(extra).slice(0, 200) : ''}`)
  }
}

/* ------------------ 5. 逐页执行 ------------------ */
async function run() {
  console.log('\n【1】经营看板 pages/admin/index')
  {
    const p = loadPage('index/index.js')
    await p.onLoad()
    await p.load()
    check(p.data.ready === true, '权限校验通过，页面进入可渲染状态')
    check(typeof p.data.today.revenueText === 'string', '今日营业额已格式化为字符串')
    check(p.data.trend.length === 7, '近 7 日趋势 7 条')
    check(p.data.bays.total === 3, '工位统计为 3 个')
    check(Array.isArray(p.data.logs), '操作日志为数组')
    check(typeof p.data.today.avgTicket === 'string', '客单价已计算')
    // 模拟下拉刷新
    await p.load(true)
    check(true, '二次刷新（静默）不抛错')
    p.onUnload()
    check(p.pollTimer === null || p.pollTimer === undefined, 'onUnload 清理了轮询定时器')
  }

  console.log('\n【2】排号叫号 pages/admin/queue')
  {
    const p = loadPage('queue/queue.js')
    await p.onLoad()
    await p.load()
    check(p.data.waiting.length === 2, '等待队列 2 位（演示数据）')
    check(Array.isArray(p.data.called), '已叫号列表存在')
    check(Array.isArray(p.data.serving), '服务中列表存在')
    check(p.data.idleBays.length > 0, '返回空闲工位供叫号选择')
    p.onUnload()
    check(p.pollTimer === null || p.pollTimer === undefined, 'onUnload 清理了轮询定时器')
  }

  console.log('\n【3】工位管理 pages/admin/bays')
  {
    const p = loadPage('bays/bays.js')
    await p.onLoad()
    await p.load()
    check(p.data.bays.length === 3, '工位列表 3 条')
    const busy = p.data.bays.filter((b) => b.status === 'busy')
    check(busy.length === 1, '使用中工位 1 个')
    check(
      p.data.bays.every((b) => !!b.statusText && !!b.tagClass && !!b.typeText),
      '每个工位都补齐了展示字段'
    )
    check(p.data.stats.idle + p.data.stats.busy + p.data.stats.disabled === 3, '状态统计自洽')
  }

  console.log('\n【3.1】洗车提醒 pages/admin/reminders')
  {
    const staff = require(path.resolve(__dirname, '../miniprogram/utils/staff.js'))
    staff.saveRole('owner')
    const p = loadPage('reminders/reminders.js')
    await p.onLoad()
    check(p.data.ready === true, '店主进入洗车提醒页可渲染')
    check(Array.isArray(p.data.list), '提醒列表为数组')
    check(p.data.tabs.length === 4 && p.data.tabs[0].value === 'pending', '4 个筛选 Tab（待确认/已确认继续/已释放工位/全部）')
    await p.load()
    check(typeof p.data.total === 'number', '加载后 total 为数字')
    // 生成一条超时提醒（自助洗车开始 > 3 小时）
    const store = require(path.resolve(__dirname, '../miniprogram/utils/store.js'))
    const db0 = store.read()
    if (!Array.isArray(db0.washReminders)) db0.washReminders = []
    db0.washReminders.unshift({
      id: 'rm_smoke', orderId: 'JJSMOKE', bayId: 'bay_1', bayName: '1号工位',
      serviceName: '自助洗车', userId: 'u_demo_001', nickName: '访客', phone: '13800001111', carNo: '苏A12345',
      startedAt: Date.now() - 4 * 3600 * 1000, createdAt: Date.now(), status: 'pending',
    })
    store.write(db0)
    await p.load()
    check(p.data.list.some((x) => x.id === 'rm_smoke' && x.statusText === '待确认' && x.hours > 0), '待确认提醒带状态文案与超时小时数')
    p.onTab({ currentTarget: { dataset: { value: 'all' } } })
    await new Promise((r) => setTimeout(r, 20))
    check(p.data.status === 'all' && p.data.list.length >= 1, '切到「全部」可看到提醒')
  }

  console.log('\n【3.2】预约管理 pages/admin/bookings')
  {
    const p = loadPage('bookings/bookings.js')
    await p.onLoad()
    await p.load()
    check(p.data.ready === true, '店主进入预约管理页可渲染')
    check(Array.isArray(p.data.list) && p.data.tabs.length === 6, '预约页 6 个状态 Tab（含进行中/已完成）')
    check(p.data.list.every((b) => typeof b.category === 'string'), '列表每项带预约分类 category')
    check(
      p.data.tabs.filter((t) => t.showCount).map((t) => t.value).join(',') === 'pending,confirmed,serving',
      '待确认 / 已确认 / 进行中 三个 Tab 显示数量角标，已完成 / 已取消不标'
    )
    check(
      p.data.total === p.data.counts.active &&
        p.data.counts.active === p.data.counts.pending + p.data.counts.confirmed + p.data.counts.serving,
      '顶部总数 = 待确认 + 已确认 + 进行中（三者之和）'
    )
    // 完成弹层：catalog 按分类展示该分类全部服务，预约项目默认已选
    const store = require(path.resolve(__dirname, '../miniprogram/utils/store.js'))
    const db0 = store.read()
    db0.users['u_demo_001'] = Object.assign({}, db0.users['u_demo_001'], { phone: '13800001111' })
    store.write(db0)
    let bk = store.createBooking({ userId: 'u_demo_001', serviceId: 'svc_moto_self', date: '2027-02-01', time: '08:00' })
    store.adminBookingConfirm(bk.id)
    store.adminBookingStart(bk.id)
    await p.load()
    const item = p.data.list.find((x) => x.category === 'moto')
    check(!!item && item.status === 'serving', '摩托车预约显示为进行中（serving）')
    await p.onFinish({ currentTarget: { dataset: { id: item.id } } })
    await new Promise((r) => setTimeout(r, 30))
    check(!!p.data.finish && Array.isArray(p.data.finish.catalog), '点完成弹出弹层并带同分类服务清单 catalog')
    check(p.data.finish.catalog.length === 2 && p.data.finish.catalog.every((s) => s.name.indexOf('摩托') >= 0), '弹层展示该分类全部摩托车服务（2 个）')
    check(p.data.finish.catalog.find((s) => s.serviceId === 'svc_moto_self').qtySelected === 1, '预约项目默认已添加（qty=1）')
    check(p.data.finish.catalog.find((s) => s.serviceId === 'svc_moto_manual').qtySelected === 0, '同分类其它项目默认未选（可点 + 添加）')
    // 点 + 添加人工精洗 → 合计 15 + 35 = 50
    p.onFinishQty({ currentTarget: { dataset: { id: 'svc_moto_manual', delta: 1 } } })
    check(p.data.finish.amount === 50 && p.data.finish.catalog.find((s) => s.serviceId === 'svc_moto_manual').qtySelected === 1, '点 + 添加同分类服务 → 合计更新为 50')
    // 点 − 移掉原项目 → 只剩人工精洗 35
    p.onFinishQty({ currentTarget: { dataset: { id: 'svc_moto_self', delta: -1 } } })
    check(p.data.finish.amount === 35 && p.data.finish.catalog.find((s) => s.serviceId === 'svc_moto_self').qtySelected === 0, '点 − 移除预约原项目 → 合计 35')
    // 自定义项目（2026-12-30 晚）：名称 + 金额，可添加多个，合计并入
    p.onCustomName({ detail: { value: '内饰清洁' } })
    p.onCustomAmount({ detail: { value: '20' } })
    p.onAddCustom()
    check(
      p.data.finish.customs.length === 1 && p.data.finish.amount === 55,
      '添加自定义项目「内饰清洁 20」→ 合计 35 + 20 = 55'
    )
    p.onCustomName({ detail: { value: '轮胎上光' } })
    p.onCustomAmount({ detail: { value: '10' } })
    p.onAddCustom()
    check(p.data.finish.customs.length === 2 && p.data.finish.amount === 65, '支持添加多个自定义项目 → 合计 65')
    check(p.data.finish.customName === '' && p.data.finish.customAmount === '', '添加后清空名称与金额输入框')
    p.onRemoveCustom({ currentTarget: { dataset: { index: 0 } } })
    check(p.data.finish.customs.length === 1 && p.data.finish.amount === 45, '删除一个自定义项目 → 合计 45')
    // 提交完成：目录项目（人工精洗 35）+ 自定义（轮胎上光 10）→ 45
    await p.onFinishSubmit()
    await new Promise((r) => setTimeout(r, 20))
    check(p.data.finish === null, '提交后关闭弹层')
    const dbDone = store.read()
    const doneBk = (dbDone.bookings || []).find((x) => x.id === bk.id)
    check(doneBk && doneBk.status === 'done' && doneBk.amount === 45, '提交完成：预约 done、合计 45（含自定义项目）', doneBk && doneBk.amount)
    const doneOrd = (dbDone.orders || []).find((o) => o.bookingId === bk.id)
    check(
      !!doneOrd && (doneOrd.items || []).some((x) => x.custom === true && x.name === '轮胎上光' && x.price === 10),
      '订单 items 记录自定义项目（custom=true、金额 10）'
    )
    // 清理本段造的预约与订单（避免影响后面订单页的金额统计）
    const db1 = store.read()
    db1.orders = (db1.orders || []).filter((o) => o.bookingId !== bk.id)
    db1.bookings = (db1.bookings || []).filter((x) => x.id !== bk.id)
    store.write(db1)

    // 开始前选择工位弹层 + 禁止预约弹层（2026-12-31）
    const dbPick = store.read()
    dbPick.bays.forEach((b) => {
      if (b.id === 'bay_1') b.status = 'idle'
      if (b.id === 'bay_2') b.status = 'busy'
      if (b.id === 'bay_3') b.status = 'disabled'
    })
    store.write(dbPick)
    const bkPick = store.createBooking({ userId: 'u_demo_001', serviceId: 'svc_self', date: '2027-02-03', time: '08:00' })
    store.adminBookingConfirm(bkPick.id)
    await p.load()
    await p.onStart({ currentTarget: { dataset: { id: bkPick.id } } })
    check(!!p.data.startPick && p.data.startPick.bookingId === bkPick.id, '点「开始」先弹出工位选择弹层')
    check(
      p.data.startPick.bays.some((b) => b.id === 'bay_1' && b.status === 'idle') &&
        p.data.startPick.bays.some((b) => b.id === 'bay_3' && b.status === 'disabled'),
      '可选工位包含空闲工位与停用保养中的工位'
    )
    check(!p.data.startPick.bays.some((b) => b.status === 'busy'), '使用中的工位不在可选列表')
    await p.onPickBay({ currentTarget: { dataset: { id: 'bay_3' } } })
    await new Promise((r) => setTimeout(r, 20))
    const dbPick2 = store.read()
    check(!p.data.startPick, '点选工位后关闭弹层并自动开始')
    check(dbPick2.bays.find((b) => b.id === 'bay_3').status === 'busy', '选中的停用保养工位被占用（busy）')
    check(dbPick2.bookings.find((b) => b.id === bkPick.id).status === 'serving', '预约进入进行中（serving）')

    // 恢复弹窗为「确定」，测试禁止预约 / 恢复预约
    const origModal = global.wx.showModal
    global.wx.showModal = (opts) => {
      if (opts && opts.success) opts.success({ confirm: true, cancel: false, content: '' })
      if (opts && opts.complete) opts.complete()
    }
    await p.onBlockAction()
    check(p.data.showBlockModal === true && p.data.blockForm.days === 1, '点「禁止预约」弹出日期范围弹层')
    p.onBlockStartChange({ detail: { value: '2027-02-10' } })
    p.onBlockEndChange({ detail: { value: '2027-02-16' } })
    check(p.data.blockForm.days === 7 && p.data.blockForm.maxEnd === '2027-02-16', '选择 2027-02-10 至 2027-02-16 共 7 天（最多可选到开始后 6 天）')
    await p.onBlockSubmit()
    await new Promise((r) => setTimeout(r, 20))
    check(
      !p.data.showBlockModal && !!p.data.block && p.data.block.start === '2027-02-10' && p.data.block.end === '2027-02-16',
      '设置后顶部显示已禁止预约的日期范围'
    )
    await p.onBlockAction()
    await new Promise((r) => setTimeout(r, 20))
    check(p.data.block === null, '点「恢复预约」后禁止范围被清除')
    global.wx.showModal = origModal
    // 清理本段测试数据
    store.adminBookingFinish({ bookingId: bkPick.id, cashAmount: 12 })
    const dbClean = store.read()
    dbClean.orders = (dbClean.orders || []).filter((o) => o.bookingId !== bkPick.id)
    dbClean.bookings = (dbClean.bookings || []).filter((x) => x.id !== bkPick.id)
    store.write(dbClean)
  }

  console.log('\n【3.3】营业额查询 pages/admin/revenue')
  {
    const p = loadPage('revenue/revenue.js')
    await p.onLoad()
    await new Promise((r) => setTimeout(r, 30))
    check(p.data.ready === true, '店主进入营业额查询页可渲染')
    check(p.data.days === 30, '默认查询近 30 天')
    check(Array.isArray(p.data.preview) && p.data.preview.length > 0, '默认区间返回订单明细预览')
    check(typeof p.data.summary.revenueText === 'string' && p.data.summary.revenueText !== '', '汇总带营业额（两位小数文本）')
    check(p.data.total >= p.data.preview.length, '预览条数不超过总单数')
    // 区间校验：最长 1 年、开始不晚于结束
    p.setData({ start: '2025-01-01', end: '2026-12-31' })
    check(!!p.checkRange(p.data.start, p.data.end), '超过 1 年（366 天）被校验拦截')
    p.setData({ start: '2026-12-30', end: '2026-12-01' })
    check(!!p.checkRange(p.data.start, p.data.end), '开始日期晚于结束日期被校验拦截')
    // 预设：近 7 天
    p.onPreset({ currentTarget: { dataset: { key: '7d' } } })
    await new Promise((r) => setTimeout(r, 30))
    check(p.data.preset === '7d' && p.data.end === p.data.today && p.data.start < p.data.end, '近 7 天预设自动带出起止日期并查询')
    check(p.data.days === 7, '近 7 天区间天数 = 7')
    // CSV 导出内容：营业总额 + 订单明细表头
    const csv = p.buildCsv()
    check(csv.indexOf('\ufeff') === 0 && csv.indexOf('营业总额（元）') >= 0, '导出 CSV 以 UTF-8 BOM 开头并含营业总额')
    check(csv.indexOf('订单号,下单时间,完成时间,服务项目') >= 0, '导出 CSV 含订单明细表头')
    check(csv.indexOf('统计区间') >= 0 && csv.indexOf(p.data.start + ' ~ ' + p.data.end) >= 0, '导出 CSV 带上查询区间')
    // 日历选择（2026-12-30 晚）：点日期框弹出月历，点日期直接选中（不再手填/滚轮）
    p.openCal({ currentTarget: { dataset: { which: 'start' } } })
    check(!!p.data.cal && p.data.cal.which === 'start' && p.data.cal.cells.length >= 28, '点开始日期弹出日历（月历格子生成）')
    const startCell = p.data.cal.cells.find((c) => c.key === p.data.start)
    check(!!startCell && startCell.selected === true, '日历中当前开始日期标记为已选')
    const futureCell = p.data.cal.cells.find((c) => !c.blank && c.key > p.data.today)
    check(!futureCell || futureCell.disabled === true, '未来日期不可选')
    const pickCell = p.data.cal.cells.filter((c) => !c.blank && !c.disabled && c.key !== p.data.start)[0]
    p.onCalPick({ currentTarget: { dataset: { key: pickCell.key } } })
    check(p.data.start === pickCell.key && p.data.cal === null, '点日期即可选中开始日期，日历自动收起')
    // 结束日期：早于开始日期的格子不可选；默认在当月时可验证今天可选与翻月规则
    p.openCal({ currentTarget: { dataset: { which: 'end' } } })
    check(!!p.data.cal && p.data.cal.which === 'end' && p.data.cal.title === '选择结束日期', '点结束日期弹出「选择结束日期」日历')
    const earlyCell = p.data.cal.cells.find((c) => !c.blank && c.key < p.data.start)
    check(!earlyCell || earlyCell.disabled === true, '结束日期不能选早于开始日期的日子')
    const todayCell = p.data.cal.cells.find((c) => c.isToday)
    if (todayCell) {
      check(todayCell.disabled === false, '日历中今天可选（标记 isToday）')
      const label0 = p.data.cal.label
      p.onCalNext()
      check(p.data.cal.label === label0, '已是当前月时不能翻到下月')
      p.onCalPrev()
      check(p.data.cal.label !== label0, '可翻到上一月')
    }
    p.closeCal()
    check(p.data.cal === null, '关闭日历弹层')
  }

  console.log('\n【4】订单核销 pages/admin/orders')
  {
    const p = loadPage('orders/orders.js')
    await p.onLoad({ status: 'all' })
    await p.load()
    check(p.data.list.length > 0, '订单列表非空')
    check(
      p.data.list.every((o) => !!o.statusText && !!o.priceText && !!o.timeText && !!o.payText),
      '订单展示字段齐全'
    )
    check(typeof p.data.stats.amountText === 'string', '金额合计已格式化')

    // 切换状态筛选
    p.onTab({ currentTarget: { dataset: { value: 'done' } } })
    await new Promise((r) => setTimeout(r, 10))
    check(true, '切换状态筛选不抛错')

    // 关键词搜索（无结果也不该崩）
    p.setData({ keyword: '不存在的车牌' })
    await p.load()
    check(p.data.list.length === 0, '无匹配时列表为空而非报错')
    check(p.data.stats.count === 0, '无匹配时统计归零')

    // 完成订单弹层（2026-12-30 晚）：选本次服务项目 + 自定义加项，按项目结算
    const store = require(path.resolve(__dirname, '../miniprogram/utils/store.js'))
    const d0 = store.read()
    if (!d0.orders) d0.orders = []
    d0.users['u_demo_001'] = Object.assign({}, d0.users['u_demo_001'], { balance: 200, giftBalance: 0 })
    d0.orders.unshift({
      id: 'JJSMOKEMAN1', userId: 'u_demo_001', serviceId: 'svc_manual_basic', serviceName: '人工普洗',
      price: 39, totalPrice: 39, amount: 39, qty: 1, bayId: 'bay_3', bayName: '3号工位', carNo: '苏A88888',
      payMethod: 'balance', status: 'paid', createdAt: Date.now(), startedAt: null, finishedAt: null,
      items: [{ serviceId: 'svc_manual_basic', name: '人工普洗', category: 'car', price: 39, duration: 40, qty: 1 }],
      photos: [], balanceUsed: 39, giftUsed: 0,
    })
    d0.orders.unshift({
      id: 'JJSMOKEGATE1', userId: 'u_demo_001', serviceId: 'svc_self', serviceName: '自助精洗',
      price: 5, totalPrice: 5, bayId: 'bay_1', bayName: '1号工位', payMethod: 'balance',
      status: 'in_progress', gateBilling: true, startFee: 5, createdAt: Date.now(), startedAt: Date.now(), photos: [],
    })
    store.write(d0)
    p.setData({ keyword: '', status: 'all' })
    await p.load()
    const manRow = p.data.list.find((o) => o.id === 'JJSMOKEMAN1')
    check(!!manRow && manRow.canFinish === true, '人工服务单可点「完成洗车」（canFinish=true）')
    const gateRow = p.data.list.find((o) => o.id === 'JJSMOKEGATE1')
    check(!!gateRow && gateRow.canFinish === false, '自助计时进行中的订单不能在这里完成（走洗车页结束洗车）')
    p.onFinish({ currentTarget: { dataset: { id: 'JJSMOKEMAN1' } } })
    await new Promise((r) => setTimeout(r, 20))
    check(!!p.data.finish && Array.isArray(p.data.finish.catalog) && p.data.finish.catalog.length > 0, '点「完成洗车」弹出项目选择弹层')
    check(
      p.data.finish.catalog.some((s) => s.serviceId === 'svc_manual_basic' && s.qtySelected === 1),
      '原订单项目默认已添加（qty=1）'
    )
    const beforeAmt = p.data.finish.amount
    p.onCustomName({ detail: { value: '内饰清洁' } })
    p.onCustomAmount({ detail: { value: '20' } })
    p.onAddCustom()
    check(
      p.data.finish.customs.length === 1 && p.data.finish.amount === beforeAmt + 20,
      '订单完成弹层支持自定义项目（合计 +20）'
    )
    p.onFinishQty({ currentTarget: { dataset: { id: 'svc_self_plus', delta: 1 } } })
    check(p.data.finish.amount === beforeAmt + 20 + 18, '点 + 追加目录内服务（自助精洗加时 18）')
    p.onFinishQty({ currentTarget: { dataset: { id: 'svc_self_plus', delta: -1 } } })
    await p.onFinishSubmit()
    await new Promise((r) => setTimeout(r, 20))
    const d1 = store.read()
    const manDone = d1.orders.find((o) => o.id === 'JJSMOKEMAN1')
    check(manDone && manDone.status === 'done' && manDone.price === beforeAmt + 20, '提交完成：订单 done、金额按所选项目+自定义结算', manDone && manDone.price)
    check(p.data.finish === null, '提交后关闭完成弹层')
    // 清理造的订单
    const d2 = store.read()
    d2.orders = (d2.orders || []).filter((o) => o.id !== 'JJSMOKEMAN1' && o.id !== 'JJSMOKEGATE1')
    store.write(d2)
  }

  console.log('\n【5】会员管理 pages/admin/members')
  {
    const p = loadPage('members/members.js')
    await p.onLoad()
    await p.load()
    check(p.data.members.length > 0, '会员列表非空')
    check(typeof p.data.totalBalance === 'string', '余额合计已格式化')
    const m = p.data.members[0]
    check(!!m.balanceText && !!m.contactText && !!m.carText, '会员展示字段齐全')
    check(typeof m.giftText === 'string' && typeof m.totalText === 'string', '会员卡带出赠送余额与可用合计')
    check(typeof p.data.totalGift === 'string', '汇总栏有赠送余额合计')

    // 打开详情弹层
    await p.onOpen({ currentTarget: { dataset: { index: 0 } } })
    check(!!p.data.current, '点击会员可打开详情弹层')
    check(Array.isArray(p.data.logs), '详情内加载了余额流水')

    // 余额调整：金额为空时应被拦下，不写库
    const before = p.data.current.balance
    p.setData({ adjAmount: '', adjReason: '测试' })
    await p.onSubmitAdjust()
    check(p.data.current.balance === before, '金额为空时不写库')

    // 调整赠送余额：受 wx.showModal 默认取消 影响不会真的写库，这里只验证模式切换文案
    p.onMode({ currentTarget: { dataset: { mode: 'gift' } } })
    check(p.data.adjMode === 'gift' && p.data.adjSubmitText === '确认赠送', '切到「赠送余额」模式按钮文案变化')
    p.closeSheet()
    check(p.data.current === null, '关闭弹层正常')

    // 时间区间筛选：合计随区间重算
    p.onQuickRange({ currentTarget: { dataset: { quick: '7d' } } })
    await new Promise((r) => setTimeout(r, 30))
    check(p.data.hasRange === true && !!p.data.fromDate && p.data.toDate === p.data.today, '点「近 7 天」自动写入起止日期')
    check(p.data.members.length === 1 && p.data.members[0].orderCount === 2, '近 7 天只统计区间内 2 单', p.data.members[0] && p.data.members[0].orderCount)
    check(p.data.totalSpent === '51.00', '区间消费合计随区间更新为 51.00', p.data.totalSpent)

    p.onQuickRange({ currentTarget: { dataset: { quick: 'today' } } })
    await new Promise((r) => setTimeout(r, 30))
    check(p.data.members[0].orderCount === 1 && p.data.totalSpent === '12.00', '切到「今天」合计变为 12.00 / 1 单', p.data.totalSpent)

    p.onClearDate()
    await new Promise((r) => setTimeout(r, 30))
    check(p.data.hasRange === false && p.data.fromDate === '' && p.data.toDate === '', '清除后恢复不限时间')
    check(p.data.members[0].orderCount === 3 && p.data.totalSpent === '140.00', '清除后合计恢复全量 140.00', p.data.totalSpent)

    // 手动改日期：开始日期晚于结束日期时自动清掉结束日期
    p.setData({ fromDate: '2026-12-10', toDate: '2026-12-20' })
    p.onFromChange({ detail: { value: '2026-12-25' } })
    await new Promise((r) => setTimeout(r, 30))
    check(p.data.fromDate === '2026-12-25' && p.data.toDate === '', '开始日期晚于结束日期时自动清空结束日期')

    // 空区间：列表为空、合计归零
    p.setData({ fromDate: '2020-01-01', toDate: '2020-01-02' })
    await p.load()
    check(p.data.members.length === 0 && p.data.totalSpent === '0.00', '区间内无消费时列表为空、合计归零')
    p.setData({ fromDate: '', toDate: '', quick: '' })
    await p.load()
  }

  console.log('\n【5.1】公告管理 pages/admin/notices')
  {
    const staff = require(path.resolve(__dirname, '../miniprogram/utils/staff.js'))
    staff.saveRole('owner')
    const p = loadPage('notices/notices.js')
    await p.onLoad()
    await p.load()
    check(p.data.ready === true, '店主进入公告管理页可渲染')
    check(p.data.canEdit === true, '店主可编辑（canEdit=true）')
    check(p.data.list.length >= 2, '公告列表非空')
    check(p.data.list.every((n) => !!n.typeText && typeof n.pinned === 'boolean'), '每条公告补齐展示字段')

    // 打开新建弹层：空表单提交应被拦下，列表长度不变
    const beforeLen = p.data.list.length
    p.onCreate()
    check(p.data.sheet === true, '点「新建公告」打开弹层')
    p.onTitle({ detail: { value: '' } })
    p.onContent({ detail: { value: '' } })
    await p.onSubmit()
    check(p.data.list.length === beforeLen && p.data.sheet === true, '标题/正文为空时不写库、弹层不关闭')

    // 填完整表单提交：新增成功
    p.onType({ currentTarget: { dataset: { type: 'activity' } } })
    p.onTitle({ detail: { value: '冒烟测试公告' } })
    p.onContent({ detail: { value: '这是一条冒烟测试正文' } })
    p.onPinned({ detail: { value: true } })
    p.onSort({ detail: { value: '2' } })
    await p.onSubmit()
    await new Promise((r) => setTimeout(r, 20))
    check(p.data.sheet === false, '提交成功后关闭弹层')
    check(p.data.list.some((n) => n.title === '冒烟测试公告' && n.pinned === true && n.type === 'activity'), '新增公告写入并置顶')

    // 置顶按钮：对新增那条取消置顶
    const added = p.data.list.find((n) => n.title === '冒烟测试公告')
    await p.onPin({ currentTarget: { dataset: { id: added.id, pinned: true } } })
    await new Promise((r) => setTimeout(r, 20))
    check(!p.data.list.find((n) => n.id === added.id).pinned, '点击置顶按钮可取消置顶')

    // 删除：默认 modal 返回取消，不应真的删
    await p.onDelete({ currentTarget: { dataset: { id: added.id, index: p.data.list.findIndex((n) => n.id === added.id) } } })
    check(p.data.list.some((n) => n.id === added.id), '弹窗点取消时不删除公告')
  }

  console.log('\n【5.2】服务管理 pages/admin/services')
  {
    const staff = require(path.resolve(__dirname, '../miniprogram/utils/staff.js'))
    staff.saveRole('owner')
    const store = require(path.resolve(__dirname, '../miniprogram/utils/store.js'))
    const p = loadPage('services/services.js')
    await p.onLoad()
    await p.load()
    check(p.data.ready === true && p.data.canEdit === true && p.data.activeCount >= 5, '店主进入服务管理并加载服务列表')

    p.onCreate()
    p.onFormInput({ currentTarget: { dataset: { key: 'name' } }, detail: { value: '冒烟测试服务' } })
    p.onFormInput({ currentTarget: { dataset: { key: 'price' } }, detail: { value: '66.5' } })
    p.onFormInput({ currentTarget: { dataset: { key: 'unit' } }, detail: { value: '次' } })
    p.onFormInput({ currentTarget: { dataset: { key: 'duration' } }, detail: { value: '30' } })
    p.onFormInput({ currentTarget: { dataset: { key: 'desc' } }, detail: { value: '服务说明测试' } })
    p.onFormInput({ currentTarget: { dataset: { key: 'tags' } }, detail: { value: '推荐、热门' } })
    p.onFormInput({ currentTarget: { dataset: { key: 'features' } }, detail: { value: '项目A、项目B' } })
    await p.onSubmit()
    await new Promise((r) => setTimeout(r, 20))
    const created = p.data.list.find((s) => s.name === '冒烟测试服务')
    check(!!created && created.price === 66.5 && created.tags.length === 2 && created.features.length === 2, '新建服务含名称/价格/注释/标签/项目且自动生成 id')
    check(store.getServices().some((s) => s.id === created.id), '新建服务在前端目录可见')

    const idx = p.data.list.findIndex((s) => s.id === created.id)
    p.onEdit({ currentTarget: { dataset: { index: idx } } })
    p.onFormInput({ currentTarget: { dataset: { key: 'price' } }, detail: { value: '88' } })
    await p.onSubmit()
    await new Promise((r) => setTimeout(r, 20))
    check(p.data.list.find((s) => s.id === created.id).price === 88, '编辑服务更新价格')

    const origModal = global.wx.showModal
    global.wx.showModal = (opts) => { if (opts && opts.success) opts.success({ confirm: true, content: '' }); if (opts && opts.complete) opts.complete() }
    const delIdx = p.data.list.findIndex((s) => s.id === created.id)
    await p.onDelete({ currentTarget: { dataset: { id: created.id, index: delIdx } } })
    await new Promise((r) => setTimeout(r, 20))
    check(!p.data.list.some((s) => s.id === created.id), '软删除后默认列表不展示')
    check(!store.getServices().some((s) => s.id === created.id), '软删除后前端目录不展示')
    check(store.adminServiceList().list.some((s) => s.id === created.id && s.deleted === true), '软删除仅打标记，服务数据仍留档')
    await p.onToggleDeleted({ detail: { value: true } })
    await new Promise((r) => setTimeout(r, 20))
    check(p.data.list.some((s) => s.id === created.id && s.deleted === true), '管理端可查看已标记删除的服务')
    const resIdx = p.data.list.findIndex((s) => s.id === created.id)
    await p.onRestore({ currentTarget: { dataset: { id: created.id, index: resIdx } } })
    await new Promise((r) => setTimeout(r, 20))
    check(store.getServices().some((s) => s.id === created.id), '恢复后前端目录重新可见')
    global.wx.showModal = origModal
  }

  console.log('\n【6】权限拦截')
  {
    // 模拟云端模式且角色为空 —— 应当直接拒绝进入
    const app = APP
    app.globalData.dataSource = 'cloud'
    const staff = require(path.resolve(__dirname, '../miniprogram/utils/staff.js'))
    staff.clearRole()
    check(staff.isStaff() === false, '云端模式未授予角色时 isStaff 为 false')

    let modalShown = false
    global.wx.showModal = (opts) => {
      modalShown = true
      if (opts.complete) opts.complete()
    }
    const allowed = await staff.guard()
    check(allowed === false, '非店员调用 guard 被拒绝')
    check(modalShown === true, '拒绝时给出明确提示')
    app.globalData.dataSource = 'local'
    staff.saveRole('owner')
  }

  /* ------------------ 汇总 ------------------ */
  console.log('\n' + '='.repeat(52))
  console.log(`通过 ${pass} 项，失败 ${fail} 项`)
  if (fail) {
    console.log('\n失败用例：')
    failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}`))
    console.log('='.repeat(52) + '\n')
    process.exit(1)
  }
  console.log('✓ 管理端页面冒烟测试全部通过')
  console.log('='.repeat(52) + '\n')
}

run().catch((e) => {
  console.error('\n✕ 冒烟测试异常终止：', e)
  process.exit(1)
})
