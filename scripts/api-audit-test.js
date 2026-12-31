/**
 * 云函数 api 的「审计中间件」联调测试（纯内存，不连云、不花钱）
 *
 * 做法：用 Module._load 拦截 require('wx-server-sdk')，换成一个基于内存对象的假 SDK，
 * 然后把真实的 cloudfunctions/api/index.js 加载进来，按真实调用方式执行 exports.main。
 * 这样能验证：审计写入、角色标记、失败记录、访问统计、总览聚合这些逻辑在 Node 里真的跑得通，
 * 而不是只靠阅读代码推断。
 *
 * 用法：node scripts/api-audit-test.js
 */

const path = require('path')
const Module = require('module')

/* ------------------ 1. 内存数据库 ------------------ */
const store = {} // { collection: Map<_id, doc> }
let idSeq = 0

function coll(name) {
  if (!store[name]) store[name] = new Map()
  return store[name]
}

function clone(v) {
  if (v === undefined) return v
  if (typeof v === 'object' && v !== null && Object.getOwnPropertySymbols(v).length) return v
  return JSON.parse(JSON.stringify(v))
}

/** 命令对象：_.gte(n) / _.inc(n) / _.in(arr) / _.or(...) */
const CMD = Symbol('cmd')
const cmd = (op, val) => ({ [CMD]: op, val })
const command = {
  gte: (v) => cmd('gte', v),
  gt: (v) => cmd('gt', v),
  inc: (v) => cmd('inc', v),
  in: (v) => cmd('in', v),
  eq: (v) => cmd('eq', v),
  or: (...args) => cmd('or', args.length === 1 && Array.isArray(args[0]) ? args[0] : args),
  and: (...args) => cmd('and', args.length === 1 && Array.isArray(args[0]) ? args[0] : args),
  push: (...args) => cmd('push', args.flat()),
}
command.aggregate = {}

function matchValue(actual, expect) {
  if (expect instanceof RegExp) return typeof actual === 'string' && expect.test(actual)
  if (expect && typeof expect === 'object' && expect[CMD]) {
    const { [CMD]: op, val } = expect
    if (op === 'gte') return actual >= val
    if (op === 'gt') return actual > val
    if (op === 'in') return Array.isArray(val) && val.indexOf(actual) > -1
    if (op === 'eq') return actual === val
    const matchOne = (c) => (c && c[CMD] ? matchValue(actual, c) : matchDoc(actual, c))
    if (op === 'or') return Array.isArray(val) && val.some(matchOne)
    if (op === 'and') return Array.isArray(val) && val.every(matchOne)
    return false
  }
  return actual === expect
}

function matchDoc(doc, cond) {
  if (!cond) return true
  // 顶层命令对象：where(_.or([...])) 这类整条件式
  if (cond[CMD]) return matchValue(doc, cond)
  for (const k of Object.keys(cond)) {
    if (k === '$or') {
      if (!cond[k].some((c) => matchDoc(doc, c))) return false
    } else if (!matchValue(doc[k], cond[k])) return false
  }
  return true
}

function applyUpdate(doc, data) {
  for (const k of Object.keys(data || {})) {
    const v = data[k]
    if (v && typeof v === 'object' && v[CMD] === 'inc') {
      doc[k] = Number(doc[k] || 0) + Number(v.val)
    } else if (v && typeof v === 'object' && v[CMD] === 'push') {
      doc[k] = (Array.isArray(doc[k]) ? doc[k] : []).concat(clone(Array.isArray(v.val) ? v.val : [v.val]))
    } else {
      doc[k] = clone(v)
    }
  }
}

class Query {
  constructor(name, cond = {}) {
    this.name = name
    this.cond = cond
    this._order = null
    this._skip = 0
    this._limit = 100
  }
  where(c) {
    this.cond = Object.assign({}, this.cond, c)
    return this
  }
  orderBy(k, dir) {
    this._order = { k, dir }
    return this
  }
  skip(n) {
    this._skip = n
    return this
  }
  limit(n) {
    this._limit = n
    return this
  }
  field() {
    return this
  }
  _rows() {
    let rows = Array.from(coll(this.name).values()).filter((d) => matchDoc(d, this.cond))
    if (this._order) {
      const { k, dir } = this._order
      rows.sort((a, b) => (dir === 'desc' ? (b[k] || 0) - (a[k] || 0) : (a[k] || 0) - (b[k] || 0)))
    }
    return rows
  }
  async get() {
    const rows = this._rows().slice(this._skip, this._skip + this._limit)
    return { data: clone(rows) }
  }
  async count() {
    return { total: this._rows().length }
  }
  async update({ data }) {
    const rows = this._rows()
    rows.forEach((r) => applyUpdate(r, data))
    return { stats: { updated: rows.length } }
  }
  async remove() {
    const rows = this._rows()
    rows.forEach((r) => coll(this.name).delete(r._id))
    return { stats: { removed: rows.length } }
  }
}

class DocRef {
  constructor(name, id) {
    this.name = name
    this.id = id
  }
  async get() {
    const d = coll(this.name).get(this.id)
    if (!d) throw new Error(`document.get:fail document does not exist: ${this.name}/${this.id}`)
    return { data: clone(d) }
  }
  async set({ data }) {
    coll(this.name).set(this.id, Object.assign({ _id: this.id }, clone(data)))
    return { stats: { updated: 1 } }
  }
  async update({ data }) {
    const d = coll(this.name).get(this.id)
    if (!d) return { stats: { updated: 0 } }
    applyUpdate(d, data)
    return { stats: { updated: 1 } }
  }
  async remove() {
    coll(this.name).delete(this.id)
    return { stats: { removed: 1 } }
  }
}

class Collection extends Query {
  constructor(name) {
    super(name)
  }
  doc(id) {
    return new DocRef(this.name, id)
  }
  async add({ data }) {
    const _id = data._id || `auto_${++idSeq}`
    coll(this.name).set(_id, Object.assign({ _id }, clone(data)))
    return { _id }
  }
}

const fakeDb = {
  command,
  collection: (name) => new Collection(name),
  // 真实 SDK 的 db.RegExp({ regexp, options }) 在 where 里做正则匹配
  RegExp: ({ regexp, options }) => new RegExp(regexp, options || ''),
}

/* ------------------ 2. 假 wx-server-sdk ------------------ */
let currentOpenid = 'oid_tester'

const fakeCloud = {
  DYNAMIC_CURRENT_ENV: 'test-env',
  init() {},
  database: () => fakeDb,
  getWXContext: () => ({ OPENID: currentOpenid }),
  openapi: {
    phonenumber: { getPhoneNumber: async () => ({ phoneInfo: { purePhoneNumber: '13800000000' } }) },
    subscribeMessage: { send: async () => ({ errCode: 0 }) },
  },
}

const origLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'wx-server-sdk') return fakeCloud
  return origLoad.apply(this, arguments)
}

// 门禁桥接桩：记录调用参数并模拟成功；gateFetchFail=true 时模拟网络失败
let gateCalls = []
let gateFetchFail = false
global.fetch = async (url, opts) => {
  gateCalls.push({ url, opts })
  if (gateFetchFail) throw new Error('connect ETIMEDOUT')
  const body = JSON.parse((opts && opts.body) || '{}')
  return { json: async () => ({ code: 0, published: true, topic: `jingjie/gate/${body.gate}/cmd` }) }
}
process.env.GATE_TOKEN = 'test-gate-token'

const api = require(path.resolve(__dirname, '../cloudfunctions/api/index.js'))
const payNotify = require(path.resolve(__dirname, '../cloudfunctions/pay-notify/index.js'))
Module._load = origLoad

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
    console.log(`  ✗ ${name}${extra ? '  ← ' + extra : ''}`)
  }
}

function section(title) {
  console.log(`\n${title}`)
}

function auditRows() {
  return Array.from(coll('audit_logs').values())
}

function reset() {
  for (const k of Object.keys(store)) delete store[k]
}

/* ------------------ 4. 种子数据 ------------------ */
function seed() {
  reset()
  const t = Date.now()
  coll('users').set('u_owner', { _id: 'u_owner', _openid: 'oid_owner', nickName: '店主阿强', role: 'owner', balance: 0, createdAt: t - 86400000 * 30 })
  coll('users').set('u_staff', { _id: 'u_staff', _openid: 'oid_staff', nickName: '店员小美', role: 'staff', balance: 0, createdAt: t - 86400000 * 10 })
  coll('users').set('u_user', { _id: 'u_user', _openid: 'oid_user', nickName: '用户老王', role: '', balance: 100, plates: ['苏A12345'], createdAt: t - 86400000 })
  coll('bays').set('bay_1', { _id: 'bay_1', name: '1号工位', status: 'idle', sort: 1 })
  coll('bays').set('bay_2', { _id: 'bay_2', name: '2号工位', status: 'idle', sort: 2 })
  coll('bays').set('bay_3', { _id: 'bay_3', name: '3号工位', status: 'idle', sort: 3 })
  coll('services').set('svc_self', { _id: 'svc_self', name: '自助精洗', price: 12, duration: 15, status: 'on', sort: 1 })
  coll('services').set('svc_manual_basic', { _id: 'svc_manual_basic', name: '人工普洗', price: 39, duration: 40, status: 'on', sort: 2 })
  coll('queue').set('q1', { _id: 'q1', no: 'A01', status: 'waiting', userId: 'u_user', createdAt: t - 60000 })
  // 种子订单记为已完成：2026-12-29 起「一个账号同一时间只能有一笔未完成订单」，paid 单会挡住后面的下单用例
  coll('orders').set('o1', { _id: 'o1', no: 'JJ001', _openid: 'oid_user', userId: 'u_user', serviceId: 'svc_self', price: 12, status: 'done', bayId: 'bay_1', payMethod: 'balance', createdAt: t - 300000 })
}

/* ------------------ 5. 用例 ------------------ */
async function main() {
  console.log('========== 云函数 api 审计中间件联调测试 ==========')

  seed()

  section('【1】审计中间件：角色识别与成功记录')
  currentOpenid = 'oid_user'
  await api.main({ action: 'order.create', payload: { serviceId: 'svc_self', bayId: 'bay_1' } })
  let rows = auditRows()
  const created = rows.find((r) => r.action === 'order.create')
  assert(!!created, '下单会写入一条 audit_logs')
  assert(created && created.actorRole === 'user', '普通用户下单 → actorRole=user', created && created.actorRole)
  assert(created && created.ok === true, '成功操作记 ok=true')
  assert(created && created.summary.indexOf('serviceId=svc_self') > -1, '摘要里带上 serviceId 便于看懂')

  section('【2】店员 / 店主操作分别标记角色')
  currentOpenid = 'oid_staff'
  await api.main({ action: 'admin.queue.call', payload: { queueId: 'q1' } })
  currentOpenid = 'oid_owner'
  await api.main({ action: 'admin.bay.toggle', payload: { bayId: 'bay_2' } })
  rows = auditRows()
  const staffRow = rows.find((r) => r.action === 'admin.queue.call')
  const ownerRow = rows.find((r) => r.action === 'admin.bay.toggle')
  assert(staffRow && staffRow.actorRole === 'staff', '店员操作记 actorRole=staff', staffRow && staffRow.actorRole)
  assert(staffRow && staffRow.actorName === '店员小美', '店员操作带操作人昵称', staffRow && staffRow.actorName)
  assert(ownerRow && ownerRow.actorRole === 'owner', '店主操作记 actorRole=owner', ownerRow && ownerRow.actorRole)
  assert(ownerRow && ownerRow.ok === true, '店主启用/停用工位取得成功记录')
  assert(ownerRow && ownerRow.summary.indexOf('bayId=bay_2') > -1, '摘要带 bayId')

  section('【3】失败操作也要记录（例如无权限 / 参数错误）')
  currentOpenid = 'oid_user'
  const denied = await api.main({ action: 'admin.bay.toggle', payload: { bayId: 'bay_1' } })
  rows = auditRows()
  const failRow = rows.filter((r) => r.action === 'admin.bay.toggle').pop()
  assert(denied.code !== 0, '普通用户调管理接口被拒')
  assert(failRow && failRow.ok === false, '被拒的调用记 ok=false')
  assert(failRow && failRow.errorMsg && failRow.errorMsg.length > 0, '失败记录带 errorMsg：' + (failRow && failRow.errorMsg))

  section('【4】只读接口不写审计，避免噪音与递归')
  const before = auditRows().length
  await api.main({ action: 'catalog.get', payload: {} })
  await api.main({ action: 'admin.audit.list', payload: {} })
  await api.main({ action: 'admin.analytics.overview', payload: {} })
  assert(auditRows().length === before, 'catalog.get / admin.audit.list / admin.analytics.overview 不产生审计记录')

  section('【5】访问统计：device_usage 与 dau_daily')
  const usage = coll('device_usage').get('u_oid_user')
  assert(!!usage, '用户访问后生成 device_usage 记录')
  assert(usage && usage.activeSeconds >= 0, '记录活跃时长字段 activeSeconds')
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
  const dau = coll('dau_daily').get(today)
  assert(!!dau, '按天生成 dau_daily 记录，_id=' + today)
  assert(dau && dau.uniqueVisitors >= 1, '当天独立访客数 >= 1', dau && dau.uniqueVisitors)
  assert(dau && dau.calls >= 1, '当天调用次数已累加', dau && dau.calls)

  section('【6】管理员看总览：人数、日活、成功率、接口排行')
  currentOpenid = 'oid_owner'
  const overview = await api.main({ action: 'admin.analytics.overview', payload: { days: 7 } })
  const d = (overview && overview.data) || {}
  assert(overview.code === 0, '店主可调用 admin.analytics.overview')
  assert(d.users && d.users.total === 3, '用户总数=3', d.users && d.users.total)
  assert(d.users && d.users.roles.owner === 1 && d.users.roles.staff === 1, '角色分布：owner1 / staff1')
  assert(d.visits && d.visits.todayUsers >= 2, '今日访问用户数 >=2（至少 user + staff + owner）', d.visits && d.visits.todayUsers)
  assert(d.audit && d.audit.total >= 4, '审计总数覆盖本轮操作', d.audit && d.audit.total)
  assert(d.audit && d.audit.fail >= 1 && d.audit.successRate < 100, '总览里体现失败次数与成功率', d.audit && `${d.audit.ok}/${d.audit.total}`)
  assert(Array.isArray(d.audit && d.audit.actionTop) && d.audit.actionTop.length >= 2, '接口调用排行有数据')
  assert(Array.isArray(d.visits && d.visits.trend) && d.visits.trend.length === 7, '日活趋势补齐 7 天')

  section('【7】审计列表筛选：角色 / 结果 必须真的过滤（不是前端假筛）')
  const listStaff = await api.main({ action: 'admin.audit.list', payload: { role: 'staff', limit: 50 } })
  assert(listStaff.code === 0, 'admin.audit.list 可调用')
  const staffList = (listStaff.data && listStaff.data.list) || []
  assert(staffList.length === 1 && staffList.every((x) => x.actorRole === 'staff'), 'role=staff 只返回店员记录', staffList.length)

  const listFail = await api.main({ action: 'admin.audit.list', payload: { ok: false, limit: 50 } })
  const failList = (listFail.data && listFail.data.list) || []
  assert(failList.length >= 1 && failList.every((x) => x.ok === false), 'ok=false 只返回失败记录', failList.length)

  const listOk = await api.main({ action: 'admin.audit.list', payload: { ok: true, limit: 50 } })
  const okList = (listOk.data && listOk.data.list) || []
  assert(okList.every((x) => x.ok === true), 'ok=true 只返回成功记录')

  section('【8】审计列表分页 + 关键词过滤')
  const page1 = await api.main({ action: 'admin.audit.list', payload: { limit: 2, skip: 0 } })
  const p1 = page1.data.list
  const page2 = await api.main({ action: 'admin.audit.list', payload: { limit: 2, skip: 2 } })
  const p2 = page2.data.list
  assert(p1.length === 2, '每页 limit=2 生效', p1.length)
  assert(p1.length && p2.length && p1[0]._id !== p2[0]._id, '第二页返回不同记录')
  assert(p1[0].time >= p1[1].time, '按时间倒序')

  const kw = await api.main({ action: 'admin.audit.list', payload: { keyword: '老王', limit: 50 } })
  const kwList = kw.data.list
  assert(kwList.length >= 1 && kwList.every((x) => JSON.stringify(x).indexOf('老王') > -1), '关键词过滤命中操作人', kwList.length)

  section('【9】权限：普通用户不能看审计与总览')
  currentOpenid = 'oid_user'
  const noList = await api.main({ action: 'admin.audit.list', payload: {} })
  const noOverview = await api.main({ action: 'admin.analytics.overview', payload: {} })
  assert(noList.code !== 0, '普通用户调审计列表被拒', noList.code)
  assert(noOverview.code !== 0, '普通用户调运营总览被拒', noOverview.code)

  section('【10】系统异常也有记录（system.error，角色=system）')
  seed()
  currentOpenid = 'oid_user'
  const err = await api.main({ action: 'order.create', payload: { serviceId: 'NOT_EXIST' } })
  rows = auditRows()
  assert(err.code !== 0, '不存在的服务下单返回失败')
  const errRow = rows.find((r) => r.action === 'order.create')
  assert(errRow && errRow.ok === false, '业务失败也留痕')
  assert(rows.some((r) => r.actorRole === 'system') || rows.some((r) => r.actorRole === 'user'), '失败记录可用于排查')

  section('【11】公告管理：owner 增删改 / 置顶 / 排序，staff 只读')
  seed()
  coll('messages').set('m_sys', { _id: 'm_sys', scope: 'all', type: 'system', title: '系统维护', content: '今晚升级', time: 1000, read: false })
  coll('messages').set('m_act', { _id: 'm_act', scope: 'all', type: 'activity', title: '充值活动', content: '充500送80', time: 2000, read: false })
  currentOpenid = 'oid_user'
  const userList = await api.main({ action: 'admin.notice.list', payload: {} })
  assert(userList.code !== 0, '普通用户不能看公告管理列表', userList.code)

  currentOpenid = 'oid_staff'
  const staffNoticeList = await api.main({ action: 'admin.notice.list', payload: {} })
  assert(staffNoticeList.code === 0 && staffNoticeList.data.total === 2, '店员可只读公告列表', staffNoticeList.data && staffNoticeList.data.total)
  const staffSave = await api.main({ action: 'admin.notice.save', payload: { type: 'notice', title: '店员公告', content: '试试' } })
  assert(staffSave.code !== 0, '店员不能新增公告', staffSave.code)

  currentOpenid = 'oid_owner'
  const badTitle = await api.main({ action: 'admin.notice.save', payload: { type: 'notice', title: '短', content: '正文足够' } })
  assert(badTitle.code === 400, '标题少于2字被拒', badTitle.code)
  const badContent = await api.main({ action: 'admin.notice.save', payload: { type: 'notice', title: '合法标题', content: '' } })
  assert(badContent.code === 400, '正文为空被拒', badContent.code)

  const created2 = await api.main({ action: 'admin.notice.save', payload: { type: 'activity', title: '新活动公告', content: '周末到店送玻璃水', pinned: true, sort: 5 } })
  assert(created2.code === 0 && created2.data.created === true && created2.data.id, '店主新增公告成功并返回 id')
  const newId = created2.data.id
  const docs = Array.from(coll('messages').values())
  const doc = docs.find((x) => x._id === newId)
  assert(doc && doc.scope === 'all' && doc.pinned === true && doc.sort === 5 && doc.type === 'activity', '新公告写入 collections 字段正确')

  const listed = await api.main({ action: 'admin.notice.list', payload: {} })
  const order = listed.data.list.map((x) => x.id)
  assert(order[0] === newId, '置顶公告排在列表第一', order.join(','))
  assert(order.length === 3 && listed.data.total === 3, '列表返回全部 3 条')

  const edited = await api.main({ action: 'admin.notice.save', payload: { id: newId, type: 'notice', title: '改后的标题', content: '改后的正文', pinned: true, sort: 1 } })
  assert(edited.code === 0 && edited.data.created === false, '编辑公告成功')
  const doc2 = coll('messages').get(newId)
  assert(doc2.title === '改后的标题' && doc2.type === 'notice' && doc2.sort === 1, '编辑后字段已更新')
  const editMiss = await api.main({ action: 'admin.notice.save', payload: { id: 'no_such_id', title: '不存在', content: '正文' } })
  assert(editMiss.code === 404, '编辑不存在的公告返回 404', editMiss.code)

  const pinOff = await api.main({ action: 'admin.notice.pin', payload: { id: newId, pinned: false } })
  assert(pinOff.code === 0 && coll('messages').get(newId).pinned === false, '取消置顶生效')
  const pinOn = await api.main({ action: 'admin.notice.pin', payload: { id: 'm_sys', pinned: true } })
  assert(pinOn.code === 0, '置顶已有公告成功')
  const listed2 = await api.main({ action: 'admin.notice.list', payload: {} })
  assert(listed2.data.list[0].id === 'm_sys', '置顶后 m_sys 排第一', listed2.data.list.map((x) => x.id).join(','))

  currentOpenid = 'oid_user'
  const summary = await api.main({ action: 'home.summary', payload: {} })
  assert(summary.code === 0 && summary.data.notices[0]._id === 'm_sys', '首页摘要第一条是置顶公告', summary.data && summary.data.notices[0] && summary.data.notices[0]._id)
  assert(summary.data.notices.length <= 5, '首页公告最多返回 5 条')

  currentOpenid = 'oid_owner'
  const beforeDel = auditRows().length
  const del = await api.main({ action: 'admin.notice.delete', payload: { id: newId } })
  assert(del.code === 0 && !coll('messages').get(newId), '删除公告成功')
  const delMiss = await api.main({ action: 'admin.notice.delete', payload: { id: newId } })
  assert(delMiss.code === 404, '重复删除返回 404', delMiss.code)
  const adminLogs = Array.from(coll('admin_logs').values())
  assert(auditRows().length === beforeDel + 2, '删除成功 + 重复删除失败各写 1 条调用审计', auditRows().length - beforeDel)
  assert(auditRows().filter((r) => r.action === 'admin.notice.delete' && r.ok === false).length === 1, '删除失败的那次记 ok=false')
  assert(adminLogs.some((r) => r.action === 'notice.delete' && r.detail.indexOf('删除公告') > -1), '业务操作日志 admin_logs 记 notice.delete 及公告标题')
  assert(adminLogs.some((r) => r.action === 'notice.save' && r.detail.indexOf('新增公告') > -1), '新增公告也写入 admin_logs')
  assert(auditRows().some((r) => r.action === 'admin.notice.delete' && r.actorRole === 'owner' && r.ok === true), '调用审计 action=admin.notice.delete 且角色 owner')
  const noId = await api.main({ action: 'admin.notice.pin', payload: {} })
  assert(noId.code === 400, '缺少 id 置顶返回 400', noId.code)

  section('【12】会员查询时间区间：from/to 按北京时间自然日过滤并重算统计')
  seed()
  currentOpenid = 'oid_owner'
  coll('users').set('u_range', {
    _id: 'u_range', _openid: 'oid_range', nickName: '区间用户', role: '', balance: 30,
    createdAt: Date.parse('2025-12-01T00:00:00+08:00'),
  })
  coll('orders').set('o_r1', { _id: 'o_r1', userId: 'u_range', serviceId: 'svc_self', price: 20, status: 'done', createdAt: Date.parse('2026-01-10T12:00:00+08:00') })
  coll('orders').set('o_r2', { _id: 'o_r2', userId: 'u_range', serviceId: 'svc_self', price: 30, status: 'done', createdAt: Date.parse('2026-02-15T12:00:00+08:00') })
  coll('orders').set('o_r3', { _id: 'o_r3', userId: 'u_range', serviceId: 'svc_self', price: 99, status: 'cancelled', createdAt: Date.parse('2026-01-20T12:00:00+08:00') })

  const allMembers = await api.main({ action: 'admin.members', payload: {} })
  const ur = allMembers.data.find((m) => m.id === 'u_range')
  assert(!!ur, '不传区间也返回该会员')
  assert(ur && ur.orderCount === 2 && ur.totalSpent === 50, '不传区间统计全部非取消订单', ur && `${ur.orderCount}/${ur.totalSpent}`)
  assert(ur && ur.lastOrderAt === Date.parse('2026-02-15T12:00:00+08:00'), 'lastOrderAt 取最近一单时间')

  const jan = await api.main({ action: 'admin.members', payload: { from: '2026-01-01', to: '2026-01-31' } })
  assert(jan.code === 0 && jan.data.length === 1 && jan.data[0].id === 'u_range', '1 月区间只返回有消费的会员', jan.data && jan.data.length)
  assert(jan.data[0].orderCount === 1 && jan.data[0].totalSpent === 20, '1 月区间只统计 1 月订单（取消单不算）', `${jan.data[0].orderCount}/${jan.data[0].totalSpent}`)

  const jan10 = await api.main({ action: 'admin.members', payload: { from: '2026-01-10', to: '2026-01-10' } })
  assert(jan10.data.length === 1 && jan10.data[0].orderCount === 1, '按北京时间自然日边界：2026-01-10 当天订单包含在内', jan10.data && jan10.data.length)

  const feb = await api.main({ action: 'admin.members', payload: { from: '2026-02-01' } })
  const urFeb = feb.data.find((m) => m.id === 'u_range')
  assert(!!urFeb && urFeb.totalSpent === 30 && urFeb.orderCount === 1, '只传 from：从该日期起统计（只算 2 月那单）', urFeb && `${urFeb.orderCount}/${urFeb.totalSpent}`)
  assert(!feb.data.some((m) => m.id === 'u_owner'), '没消费的会员不出现在区间结果里')

  const toJan = await api.main({ action: 'admin.members', payload: { to: '2026-01-31' } })
  assert(toJan.data.length === 1 && toJan.data[0].orderCount === 1, '只传 to：统计到该日期为止', toJan.data && toJan.data.length)

  const none = await api.main({ action: 'admin.members', payload: { from: '2026-03-01', to: '2026-03-31' } })
  assert(none.code === 0 && none.data.length === 0, '区间内无消费返回空列表', none.data && none.data.length)

  const janKw = await api.main({ action: 'admin.members', payload: { keyword: '区间', from: '2026-01-01', to: '2026-01-31' } })
  assert(janKw.data.length === 1 && janKw.data[0].id === 'u_range', '关键词与时间区间可组合', janKw.data && janKw.data.length)

  currentOpenid = 'oid_user'
  const userMembers = await api.main({ action: 'admin.members', payload: { from: '2026-01-01', to: '2026-01-31' } })
  assert(userMembers.code !== 0, '普通用户不能查会员', userMembers.code)

  section('【13】余额扣款顺序：先扣储值余额、不足再扣赠送余额、退款按来源')
  seed()
  currentOpenid = 'oid_user'
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 100, giftBalance: 30 }))
  coll('bays').set('bay_1', { _id: 'bay_1', name: '1号工位', status: 'idle', sort: 1 })

  const hs = await api.main({ action: 'home.summary', payload: {} })
  assert(hs.data.balance === 100 && hs.data.giftBalance === 30 && hs.data.totalBalance === 130, 'home.summary 同时返回本金/赠送/合计', JSON.stringify([hs.data.balance, hs.data.giftBalance, hs.data.totalBalance]))

  // 买 39 元：先扣储值余额 39，赠送余额不动
  const ord = await api.main({ action: 'order.create', payload: { serviceId: 'svc_manual_basic', bayId: 'bay_1' } })
  assert(ord.code === 0, '余额支付下单成功', ord.code)
  const u1 = coll('users').get('u_user')
  assert(u1.giftBalance === 30 && u1.balance === 61, '先扣储值余额 39，赠送余额 30 不动', JSON.stringify([u1.balance, u1.giftBalance]))
  const oDoc = coll('orders').get(ord.data._id)
  assert(oDoc && oDoc.balanceUsed === 39 && oDoc.giftUsed === 0 && oDoc.price === 39, '订单记录 balanceUsed=39 / giftUsed=0', oDoc && JSON.stringify([oDoc.balanceUsed, oDoc.giftUsed]))

  // 一个账号同一时间只能有一笔未完成订单 / 只能开一个门（2026-12-29）
  const ordDup = await api.main({ action: 'order.create', payload: { serviceId: 'svc_self', bayId: 'bay_2' } })
  assert(ordDup.code === 409 && /未完成的订单/.test(ordDup.message || ''), '已有未完成订单时不能再下别的工位（409）', ordDup.code + ' ' + ordDup.message)
  assert(coll('bays').get('bay_2').status === 'idle', '被拒下单不占用 2 号工位')
  // 预约/人工服务订单不能自己开门：gate.scan reason=not_gate，gate.open 403
  const gsNg = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(gsNg.code === 0 && gsNg.data.canOpen === false && gsNg.data.reason === 'not_gate', '预约/人工服务订单不能自己开门（gate.scan reason=not_gate）', JSON.stringify(gsNg.data && { canOpen: gsNg.data.canOpen, reason: gsNg.data.reason }))
  const goNg = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1' } })
  assert(goNg.code === 403, '预约/人工服务订单 gate.open 被拒（403）', goNg.code + ' ' + goNg.message)
  // 空闲工位开门也受「一个账号一个门」限制：有待开始订单不能再开
  const goIdle = await api.main({ action: 'gate.open', payload: { bayId: 'bay_3' } })
  assert(goIdle.code === 409 && /未完成的订单|只能开一个门/.test(goIdle.message || ''), '有待开始订单时不能开别的工位（409）', goIdle.code + ' ' + goIdle.message)

  // 订单详情权限（2026-12-29）：本人可看；门店核销（店员/店主）也能看；别的普通用户不可看
  const ogSelf = await api.main({ action: 'order.get', payload: { orderId: ord.data._id } })
  assert(ogSelf.code === 0 && ogSelf.data._id === ord.data._id, '本人可查看订单详情', ogSelf.code)
  currentOpenid = 'oid_stranger'
  const ogStranger = await api.main({ action: 'order.get', payload: { orderId: ord.data._id } })
  assert(ogStranger.code === 403, '其他普通用户不能查看该订单详情（403）', ogStranger.code)
  currentOpenid = 'oid_staff'
  const ogStaff = await api.main({ action: 'order.get', payload: { orderId: ord.data._id } })
  assert(ogStaff.code === 0 && ogStaff.data._id === ord.data._id, '店员（订单核销）可查看用户订单详情', ogStaff.code + ' ' + ogStaff.message)
  currentOpenid = 'oid_owner'
  const ogOwner = await api.main({ action: 'order.get', payload: { orderId: ord.data._id } })
  assert(ogOwner.code === 0 && ogOwner.data._id === ord.data._id, '店主可查看用户订单详情', ogOwner.code + ' ' + ogOwner.message)
  currentOpenid = 'oid_user'

  // 取消订单：39 退回储值余额
  const cancel = await api.main({ action: 'order.cancel', payload: { orderId: ord.data._id } })
  assert(cancel.code === 0, '取消订单成功')
  const u2 = coll('users').get('u_user')
  assert(u2.giftBalance === 30 && u2.balance === 100, '取消订单退回储值余额 39', JSON.stringify([u2.balance, u2.giftBalance]))

  // 储值余额不足时，差额从赠送余额扣：本金 10 / 赠送 30 买 12 元
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 10, giftBalance: 30 }))
  coll('bays').set('bay_1', { _id: 'bay_1', name: '1号工位', status: 'idle', sort: 1 })
  const ord2 = await api.main({ action: 'order.create', payload: { serviceId: 'svc_self', bayId: 'bay_1' } })
  assert(ord2.code === 0, '12 元订单成功')
  const u3 = coll('users').get('u_user')
  assert(u3.balance === 0 && u3.giftBalance === 28, '本金 10 不够 12：本金清零 + 赠送扣 2', JSON.stringify([u3.balance, u3.giftBalance]))
  const oDoc2 = coll('orders').get(ord2.data._id)
  assert(oDoc2 && oDoc2.balanceUsed === 10 && oDoc2.giftUsed === 2, '订单记录 balanceUsed=10 / giftUsed=2', oDoc2 && JSON.stringify([oDoc2.balanceUsed, oDoc2.giftUsed]))

  // 取消 ord2：按来源退回 → 10 回本金、2 回赠送
  await api.main({ action: 'order.cancel', payload: { orderId: ord2.data._id } })
  const u3b = coll('users').get('u_user')
  assert(u3b.balance === 10 && u3b.giftBalance === 30, '取消订单按来源退回：本金 10 赠送 2', JSON.stringify([u3b.balance, u3b.giftBalance]))

  // 合计不足：本金 10 + 赠送 30 = 40 买 39 够 → 换 10+5=15 买 39 被拦并提示还需充值
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 10, giftBalance: 5 }))
  coll('bays').set('bay_1', { _id: 'bay_1', name: '1号工位', status: 'idle', sort: 1 })
  const poor = await api.main({ action: 'order.create', payload: { serviceId: 'svc_manual_basic', bayId: 'bay_1' } })
  assert(poor.code === 402 && /还需充值/.test(poor.message || ''), '余额不足提示还需充值', poor.code + ' ' + poor.message)
  assert(coll('bays').get('bay_1').status === 'idle', '余额不足回滚工位为空闲')

  // 会员列表返回 giftBalance / totalBalance
  currentOpenid = 'oid_owner'
  const ml = await api.main({ action: 'admin.members', payload: {} })
  const mu = ml.data.find((x) => x.id === 'u_user')
  assert(mu && mu.giftBalance === 5 && mu.totalBalance === 15, 'admin.members 返回 giftBalance 与 totalBalance', mu && JSON.stringify([mu.giftBalance, mu.totalBalance]))

  // 调整赠送余额
  const adjGift = await api.main({ action: 'admin.member.adjust', payload: { userId: 'u_user', amount: 20, reason: '活动赠送', kind: 'gift' } })
  assert(adjGift.code === 0 && adjGift.data.giftBalance === 25 && adjGift.data.balance === 10, '调整赠送余额不影响本金', adjGift.data && JSON.stringify(adjGift.data))
  const adjNeg = await api.main({ action: 'admin.member.adjust', payload: { userId: 'u_user', amount: -100, reason: '扣爆', kind: 'gift' } })
  assert(adjNeg.code !== 0, '赠送余额扣成负数被拒')

  // 管理员强制释放工位：订单退款也按来源（giftUsed=20 回赠金 / 19 回本金）
  coll('orders').set('o_gift', { _id: 'o_gift', _openid: 'oid_user', userId: 'u_user', serviceId: 'svc_manual_basic', serviceName: '人工普洗', price: 39, status: 'paid', bayId: 'bay_2', payMethod: 'balance', balanceUsed: 19, giftUsed: 20, createdAt: Date.now() })
  coll('bays').set('bay_2', { _id: 'bay_2', name: '2号工位', status: 'busy', orderId: 'o_gift', sort: 2 })
  const rel = await api.main({ action: 'admin.bay.release', payload: { bayId: 'bay_2', reason: '测试释放' } })
  assert(rel.code === 0, '强制释放工位成功', rel.code)
  const u4 = coll('users').get('u_user')
  assert(u4.giftBalance === 45 && u4.balance === 29, '强制释放退款：赠 20 回赠金、19 回本金', JSON.stringify([u4.balance, u4.giftBalance]))

  // 门店退款：必须填写退款金额 + 原因（2026-12-28）
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 100, giftBalance: 10 }))
  coll('orders').set('o_refund', { _id: 'o_refund', _openid: 'oid_user', userId: 'u_user', serviceId: 'svc_manual_basic', serviceName: '人工普洗', price: 39, status: 'done', payMethod: 'balance', balanceUsed: 39, giftUsed: 0, createdAt: Date.now() })
  const rfBad0 = await api.main({ action: 'admin.order.refund', payload: { orderId: 'o_refund', amount: 0, reason: '测试' } })
  assert(rfBad0.code === 400, '退款金额为 0 被拒（400）', rfBad0.code)
  const rfBadBig = await api.main({ action: 'admin.order.refund', payload: { orderId: 'o_refund', amount: 100, reason: '测试' } })
  assert(rfBadBig.code === 400 && /不能超过/.test(rfBadBig.message || ''), '退款金额超过订单金额被拒（400）', rfBadBig.code + ' ' + rfBadBig.message)
  const rfPart = await api.main({ action: 'admin.order.refund', payload: { orderId: 'o_refund', amount: 15.5, reason: '部分退款' } })
  assert(rfPart.code === 0 && rfPart.data.refundAmount === 15.5, '按填写的金额部分退款成功', JSON.stringify(rfPart))
  const uRf = coll('users').get('u_user')
  assert(uRf.balance === 115.5 && uRf.giftBalance === 10, '部分退款只把 15.5 退回储值余额', JSON.stringify([uRf.balance, uRf.giftBalance]))
  const oRf = coll('orders').get('o_refund')
  assert(oRf.refunded === true && oRf.refundAmount === 15.5 && oRf.refundReason === '部分退款' && oRf.status === 'done', '订单记录退款金额与原因，保留完成状态', JSON.stringify(oRf))
  const rfAgain = await api.main({ action: 'admin.order.refund', payload: { orderId: 'o_refund', amount: 5, reason: '再退' } })
  assert(rfAgain.code === 409, '已退款订单不可重复退款（409）', rfAgain.code)

  section('【14】扫码 / 点击开门：起步价 5 元含 5 分钟、超时 0.5 元/分钟、一人一工位、结束洗车结算')
  seed()
  currentOpenid = 'oid_user'
  const realNow14 = Date.now
  let offset14 = 0
  Date.now = () => realNow14() + offset14

  // 开门不要求绑定车牌；余额不足起步价 5 元不能开门
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { plates: [], carNo: '', balance: 0, giftBalance: 0 }))
  const s0 = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(s0.code === 0 && s0.data.hasPlate === false && s0.data.canOpen === false && s0.data.reason === 'balance' && s0.data.needRecharge === 5 && s0.data.startFee === 5, '未绑车牌：不再拦 no_plate，按余额判定（还需充值 5 元起步价）', JSON.stringify(s0.data))
  const g0 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1' } })
  assert(g0.code === 402 && /还需充值/.test(g0.message || ''), '未充值：开门被拒（402，提示还需充值）', g0.code + ' ' + g0.message)
  assert(coll('bays').get('bay_1').status === 'idle', '未充值不占用工位')

  // 充值 50：未绑车牌也能开门；起步价 5 元（含 5 分钟），超出 0.5 元/分钟
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 50, giftBalance: 0 }))
  const s1 = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(s1.code === 0 && s1.data.canOpen === true && s1.data.mode === 'start' && s1.data.hasPlate === false && s1.data.gateId === '1' && s1.data.startFee === 5 && s1.data.freeSeconds === 300 && s1.data.ratePerMin === 0.5, '空闲工位 canOpen + mode=start + 起步价 5 元含 300 秒 + 0.5 元/分钟', JSON.stringify(s1.data))

  gateCalls = []
  const g1 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', source: 'scan' } })
  assert(g1.code === 0 && g1.data.mode === 'start' && g1.data.opened === true && g1.data.startFee === 5 && g1.data.totalPrice === 5 && g1.data.currentFee === 5, 'gate.open 成功（start，开门即收起步价 5 元）', JSON.stringify(g1))
  assert(gateCalls.length === 1 && /\/api\/door\/open$/.test(gateCalls[0].url) && JSON.parse(gateCalls[0].opts.body).gate === '1', '桥接被调用且 gate=1（1 号门）', gateCalls.length)
  assert(gateCalls[0].opts.headers['X-Gate-Token'] === 'test-gate-token', '桥接请求带 X-Gate-Token')
  const uAfterStart = coll('users').get('u_user')
  assert(uAfterStart.balance === 45 && (uAfterStart.giftBalance || 0) === 0, '开门扣起步价 5 元 → 余额 45', JSON.stringify([uAfterStart.balance, uAfterStart.giftBalance]))
  const bay1 = coll('bays').get('bay_1')
  const orderId1 = g1.data.orderId
  assert(bay1.status === 'busy' && bay1.occupiedBy === 'u_user' && bay1.orderId === orderId1 && !!bay1.startedAt, '工位占用并挂单，开始正计时', JSON.stringify(bay1))
  const oDoc1 = coll('orders').get(orderId1)
  assert(oDoc1 && oDoc1.status === 'in_progress' && oDoc1.gateBilling === true && oDoc1.startFee === 5 && oDoc1.price === 5 && oDoc1.totalPrice === 5 && oDoc1.balanceUsed === 5 && oDoc1.giftUsed === 0 && oDoc1.freeSeconds === 300, '生成进行中订单：gateBilling + 起步价 5 元', oDoc1 && JSON.stringify(oDoc1))
  const dl1 = Array.from(coll('door_logs').values())
  assert(dl1.length === 1 && dl1[0].type === 'gate' && dl1[0].ok === true && dl1[0].mode === 'start', 'door_logs 写入 1 条成功记录', JSON.stringify(dl1[0]))

  // 他人使用中：不可开门
  currentOpenid = 'oid_other'
  const s3 = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(s3.data.canOpen === false && s3.data.reason === 'busy', '他人使用中 reason=busy（不予开门）', JSON.stringify(s3.data))
  const g3 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1' } })
  assert(g3.code === 403, '他人使用中开门被拒（403）', g3.code)

  // 一人一工位：自己在 1 号工位使用中，不能再开 2 号工位
  currentOpenid = 'oid_user'
  const sOther = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_2' } })
  assert(sOther.code === 0 && sOther.data.canOpen === false && sOther.data.reason === 'other_bay' && sOther.data.otherBayName === '1号工位', '一人一工位：扫其它空闲工位 → reason=other_bay 并报出占用工位名', JSON.stringify(sOther.data))
  const gOther = await api.main({ action: 'gate.open', payload: { bayId: 'bay_2' } })
  assert(gOther.code === 409, '一人一工位：开其它工位被拒（409）', gOther.code)

  // 使用 20 秒后本人再次开门：只开门，计费不停止、不重置计时、不扣费
  offset14 += 20000
  const s2 = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(s2.code === 0 && s2.data.canOpen === true && s2.data.mode === 'reopen' && s2.data.usedSeconds === 20 && s2.data.timeFee === 0 && s2.data.currentFee === 5, '再次扫码 mode=reopen：已用 20 秒、未超时、当前费用 5 元', JSON.stringify(s2.data))
  const startedBefore = coll('bays').get('bay_1').startedAt
  const g2 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', source: 'click' } })
  assert(g2.code === 0 && g2.data.mode === 'reopen' && g2.data.opened === true && g2.data.usedSeconds === 20 && g2.data.currentFee === 5, '再次开门成功（reopen，只开门）', JSON.stringify(g2))
  assert(coll('bays').get('bay_1').startedAt === startedBefore && coll('users').get('u_user').balance === 45, '再次开门：计费起点不动、不扣费', JSON.stringify([coll('bays').get('bay_1').startedAt, startedBefore]))
  assert(coll('orders').get(orderId1).status === 'in_progress', '再次开门时订单仍进行中')

  // 320 秒（超 20 秒 → 不足 1 分钟按 1 分钟 = 0.5 元）；但距上次开门已超 40 秒 → 不可再次开门
  offset14 += 300000
  const s4 = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(s4.data.canOpen === false && s4.data.reason === 'reopen_expired' && s4.data.reopenExpired === true && s4.data.reopenRemainMs === 0 && s4.data.usedSeconds === 320 && s4.data.timeFee === 0.5, '320 秒：超过 40 秒不可再次开门（reason=reopen_expired）、超时 0.5 元', JSON.stringify(s4.data))
  const gExp = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', source: 'click' } })
  assert(gExp.code === 400 && /已超过再次开门时间/.test(gExp.message || ''), '超过 40 秒后再次开门被拒（400 已超过再次开门时间）', gExp.code + ' ' + gExp.message)
  offset14 += 400000
  const s5 = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(s5.data.usedSeconds === 720 && s5.data.timeFee === 3.5 && s5.data.reason === 'reopen_expired', '720 秒：已过期仍不可再次开门、超时费 3.5 元', JSON.stringify(s5.data))

  // 只有本人能结束洗车
  currentOpenid = 'oid_other'
  const gfOther = await api.main({ action: 'gate.finish', payload: { bayId: 'bay_1' } })
  assert(gfOther.code === 403, '他人不能结束洗车（403）', gfOther.code)

  // 本人结束洗车：先开门 → 结算超时费 3.5 → 订单 done → 释放工位
  currentOpenid = 'oid_user'
  gateCalls = []
  const gf1 = await api.main({ action: 'gate.finish', payload: { bayId: 'bay_1' } })
  assert(gf1.code === 0 && gf1.data.mode === 'finish' && gf1.data.opened === true && gf1.data.usedSeconds === 720 && gf1.data.startFee === 5 && gf1.data.timeFee === 3.5 && gf1.data.totalPrice === 8.5, '结束洗车：已用 720 秒、超时费 3.5、合计 8.5 元', JSON.stringify(gf1))
  assert(gateCalls.length === 1 && /\/api\/door\/open$/.test(gateCalls[0].url) && JSON.parse(gateCalls[0].opts.body).source === 'finish', '结束洗车先下发开门（source=finish）', gateCalls.length)
  assert(coll('users').get('u_user').balance === 41.5, '结算扣超时费 3.5 → 余额 41.5', coll('users').get('u_user').balance)
  const oDone = coll('orders').get(orderId1)
  assert(oDone.status === 'done' && oDone.price === 8.5 && oDone.totalPrice === 8.5 && oDone.timeFee === 3.5 && oDone.usedSeconds === 720 && oDone.balanceUsed === 8.5 && oDone.debt === 0, '订单 done：price=8.5、timeFee=3.5、usedSeconds=720', JSON.stringify(oDone))
  const bay1After = coll('bays').get('bay_1')
  assert(bay1After.status === 'idle' && bay1After.occupiedBy === null && bay1After.orderId === null && bay1After.startedAt === null, '结束洗车释放工位')
  const dlAll = Array.from(coll('door_logs').values())
  assert(dlAll.length === 3 && dlAll.filter((x) => x.mode === 'finish' && x.ok === true).length === 1 && dlAll.some((x) => x.timeFee === 3.5), 'door_logs 3 条：start / reopen / finish（finish 记 3.5 元）', dlAll.length)
  const gf2 = await api.main({ action: 'gate.finish', payload: { bayId: 'bay_1' } })
  assert(gf2.code === 400, '没有进行中的洗车时结束被拒（400）', gf2.code)

  // 欠费：余额 5 刚好够起步价；360 秒（超 60 秒 → 1 分钟 → 0.5 元）扣成欠费 -0.5
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 2, giftBalance: 0 }))
  const sBal2 = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(sBal2.data.canOpen === false && sBal2.data.reason === 'balance' && sBal2.data.needRecharge === 3, '余额 2 元：还需充值 3 元才能开门', JSON.stringify(sBal2.data))
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 5, giftBalance: 0 }))
  const g5 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', source: 'click' } })
  assert(g5.code === 0 && coll('users').get('u_user').balance === 0, '余额刚好 5 元：扣完起步价后为 0', JSON.stringify(g5))
  offset14 += 360000
  const gf3 = await api.main({ action: 'gate.finish', payload: { bayId: 'bay_1' } })
  assert(gf3.code === 0 && gf3.data.timeFee === 0.5 && gf3.data.totalPrice === 5.5, '结束洗车：360 秒 → 超时 0.5 元、合计 5.5 元', JSON.stringify(gf3))
  assert(coll('users').get('u_user').balance === -0.5, '余额不足 → 扣成欠费 -0.5', coll('users').get('u_user').balance)
  const oDebt = coll('orders').get(gf3.data.orderId)
  assert(oDebt.debt === 0.5 && oDebt.price === 5.5 && oDebt.balanceUsed === 5.5, '订单记录欠费 0.5、price=5.5', JSON.stringify([oDebt.debt, oDebt.price, oDebt.balanceUsed]))
  assert(oDebt.status === 'unpaid', '余额不足：订单转待支付 unpaid（2026-12-30）', oDebt.status)
  const s6 = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(s6.data.canOpen === false && s6.data.reason === 'unpaid_order' && !!(s6.data.unpaid && s6.data.unpaid.orderId === gf3.data.orderId), '待支付订单未补缴：不能扫码开门，reason=unpaid_order 且返回待支付单摘要', JSON.stringify(s6.data))
  assert(s6.data.unpaid.debt === 0.5 && s6.data.unpaid.balancePaid === 5 && s6.data.unpaid.totalPrice === 5.5, '待支付摘要：合计 5.5、已扣 5、待付 0.5', JSON.stringify(s6.data.unpaid))
  const g7 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1' } })
  assert(g7.code === 409 && g7.data && g7.data.orderId === gf3.data.orderId, '待支付订单未补缴：gate.open 被拒（409 UNPAID_ORDER + orderId）', g7.code + ' ' + JSON.stringify(g7.data))
  // 补缴：余额为负（抵扣 0），现场二维码实付不足则应拒绝
  const s6pay = await api.main({ action: 'order.payDebt', payload: { orderId: gf3.data.orderId, cashAmount: 0.2 } })
  assert(s6pay.code === 402, '补缴现场实付金额不足（欠 0.5，只付 0.2）→ 402', s6pay.code + ' ' + s6pay.message)
  const pay6 = await api.main({ action: 'order.payDebt', payload: { orderId: gf3.data.orderId, cashAmount: 0.5 } })
  assert(pay6.code === 0 && pay6.data.status === 'done' && pay6.data.paid.cashPaid === 0.5, '现场扫码补缴 0.5 → 订单 done', JSON.stringify(pay6))
  assert(coll('orders').get(gf3.data.orderId).debt === 0 && coll('orders').get(gf3.data.orderId).status === 'done', '补缴后欠费清零、订单 done')
  const s6ok = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(s6ok.code === 0 && s6ok.data.reason !== 'unpaid_order', '补缴后不再提示待支付（余额不足 → balance）', JSON.stringify(s6ok.data))

  // 扣款顺序：先储值余额（本金）再赠送余额
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 3, giftBalance: 20 }))
  offset14 += 1000
  const g8 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', source: 'scan' } })
  assert(g8.code === 0, '赠金用户开门成功', g8.code)
  const uGift = coll('users').get('u_user')
  assert(uGift.balance === 0 && uGift.giftBalance === 18, '起步价 5 元：先扣本金 3、不足 2 扣赠送（20→18）', JSON.stringify([uGift.balance, uGift.giftBalance]))
  const oGift = coll('orders').get(g8.data.orderId)
  assert(oGift.balanceUsed === 3 && oGift.giftUsed === 2 && oGift.status === 'in_progress', '订单记录 balanceUsed=3 / giftUsed=2，进行中', JSON.stringify([oGift.balanceUsed, oGift.giftUsed, oGift.status]))
  const gf4 = await api.main({ action: 'gate.finish', payload: { bayId: 'bay_1' } })
  assert(gf4.code === 0 && gf4.data.timeFee === 0 && gf4.data.totalPrice === 5 && coll('users').get('u_user').giftBalance === 18, '未超时结束：不追加费用（合计 5 元）', JSON.stringify(gf4))

  // 桥接失败：开门回滚（退款、删单、释放工位、写失败日志）+ 返回 502
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 20, giftBalance: 18 }))
  const orderCountBefore = coll('orders').size
  const logCountBefore = coll('door_logs').size
  gateFetchFail = true
  const gFail = await api.main({ action: 'gate.open', payload: { bayId: 'bay_3', source: 'scan' } })
  assert(gFail.code === 502, '桥接失败返回 502', gFail.code)
  assert(coll('bays').get('bay_3').status === 'idle' && !coll('bays').get('bay_3').orderId, '下发失败回滚工位为空闲')
  const uFail = coll('users').get('u_user')
  assert(uFail.balance === 20 && uFail.giftBalance === 18, '下发失败退回起步价（余额恢复 20/18）', JSON.stringify([uFail.balance, uFail.giftBalance]))
  assert(coll('orders').size === orderCountBefore, '下发失败删除订单，不留僵尸单', coll('orders').size - orderCountBefore)
  assert(coll('door_logs').size === logCountBefore + 1 && Array.from(coll('door_logs').values()).some((x) => x.ok === false), '失败也写 door_logs 记录')
  gateFetchFail = false

  // 结束洗车时桥接失败：不扣超时费、订单仍进行中、工位仍占用（可重试）
  const gOpen3 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_3', source: 'scan' } })
  assert(gOpen3.code === 0 && coll('users').get('u_user').balance === 15, '3 号工位开门成功（扣起步价 5 → 余额 15）', JSON.stringify(gOpen3))
  offset14 += 400000
  gateFetchFail = true
  const gfFail = await api.main({ action: 'gate.finish', payload: { bayId: 'bay_3' } })
  assert(gfFail.code === 502, '结束洗车桥接失败返回 502', gfFail.code)
  assert(coll('users').get('u_user').balance === 15 && coll('orders').get(gOpen3.data.orderId).status === 'in_progress' && coll('bays').get('bay_3').status === 'busy', '门没开就不结算：不扣费、订单仍进行中、工位仍占用', JSON.stringify([coll('users').get('u_user').balance, coll('orders').get(gOpen3.data.orderId).status]))
  gateFetchFail = false
  const gfRetry = await api.main({ action: 'gate.finish', payload: { bayId: 'bay_3' } })
  assert(gfRetry.code === 0 && gfRetry.data.timeFee === 1 && gfRetry.data.totalPrice === 6 && coll('users').get('u_user').balance === 14, '重试结束洗车成功：400 秒 → 超时 1 元、合计 6 元、余额 14', JSON.stringify(gfRetry))
  assert(coll('bays').get('bay_3').status === 'idle' && coll('orders').get(gOpen3.data.orderId).status === 'done', '重试后工位释放、订单完成')

  // ---- 2026-12-27 统一订单：一人一工位、下单即追加、结束时统一结算、开回原来的门 ----
  section('【14b】统一订单：追加服务（order.addItem / gate.open mode=addon）、洗车中不能再下单占别的工位、结束统一结算')
  seed()
  currentOpenid = 'oid_user'
  const realNow14b = Date.now
  let offset14b = 0
  Date.now = () => realNow14b() + offset14b
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 200, giftBalance: 0 }))
  coll('services').set('svc_self_plus', { _id: 'svc_self_plus', name: '自助精洗（加时）', price: 18, duration: 25, status: 'on', sort: 3 })
  coll('services').set('svc_interior', { _id: 'svc_interior', name: '内饰深度清洁', price: 129, duration: 90, status: 'on', sort: 4 })
  gateCalls = []
  const ub1 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', source: 'click' } })
  assert(ub1.code === 0 && ub1.data.mode === 'start' && coll('users').get('u_user').balance === 195, '点工位开门：扣起步价 5 → 195', JSON.stringify([ub1.code, coll('users').get('u_user').balance]))
  assert(JSON.parse(gateCalls[0].opts.body).source === 'click' && JSON.parse(gateCalls[0].opts.body).userId === 'u_user', '点工位开门 MQTT payload 带 source=click 与下发用户', gateCalls[0].opts.body)

  // 已在洗车中：普通下单不能占用别的工位（一个微信用户同一时间只能开一个门）
  const oOther = await api.main({ action: 'order.create', payload: { serviceId: 'svc_interior', bayId: 'bay_3' } })
  assert(oOther.code === 409 && coll('bays').get('bay_3').status === 'idle', '已在 1 号工位洗车：order.create 占 3 号工位被拒（409），3 号仍空闲', oOther.code + ' ' + oOther.message)
  const oAddonFlagB = await api.main({ action: 'order.create', payload: { serviceId: 'svc_interior', bayId: 'bay_3', addon: true } })
  assert(oAddonFlagB.code === 0 && oAddonFlagB.data.mode === 'addon' && coll('bays').get('bay_3').status === 'idle', 'order.create(addon=true) 走追加到当前订单，不占 3 号工位', JSON.stringify([oAddonFlagB.code, oAddonFlagB.data && oAddonFlagB.data.mode]))

  // 追加服务：立即扣款、记到同一张订单 extras（前面 order.create(addon=true) 已把 129 元内饰清洁加进同一张订单）
  gateCalls = []
  const adb1 = await api.main({ action: 'order.addItem', payload: { serviceId: 'svc_self_plus', qty: 1 } })
  assert(adb1.code === 0 && adb1.data.mode === 'addon' && adb1.data.orderId === ub1.data.orderId, 'order.addItem 追回到同一张进行中订单', JSON.stringify(adb1).slice(0, 200))
  assert(gateCalls.length === 0, '追加服务不触发开门（不发 MQTT）', gateCalls.length)
  assert(coll('users').get('u_user').balance === 48, '追加 18 元立即扣款 → 195-129-18=48', coll('users').get('u_user').balance)
  const oAdd = coll('orders').get(ub1.data.orderId)
  assert(Array.isArray(oAdd.extras) && oAdd.extras.length === 2 && oAdd.extras[1].serviceId === 'svc_self_plus' && oAdd.extrasAmount === 147, '订单 extras 累计 2 条（内饰 129 + 加时 18）、extrasAmount=147', JSON.stringify([oAdd.extras && oAdd.extras.length, oAdd.extrasAmount]))
  assert(oAdd.totalPrice === 152, '订单 totalPrice = 起步价 5 + 附加 147 = 152（未超时）', oAdd.totalPrice)
  const adb2 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', mode: 'addon', serviceId: 'svc_self_plus', qty: 1 } })
  assert(adb2.code === 0 && adb2.data.mode === 'addon' && adb2.data.extrasAmount === 165, '统一入口 gate.open(mode=addon) 追加 18 → extrasAmount=165', JSON.stringify(adb2).slice(0, 200))
  assert(coll('users').get('u_user').balance === 30, '追加后余额 30', coll('users').get('u_user').balance)
  const adOtherB = await api.main({ action: 'order.addItem', payload: { bayId: 'bay_3', serviceId: 'svc_interior', qty: 1 } })
  assert(adOtherB.code === 0 && adOtherB.data.mode === 'addon' && adOtherB.data.bayId === 'bay_1' && adOtherB.data.extrasAmount === 294, '追加服务始终落在本人正在使用的工位订单（bay_3 参数被忽略）→ extrasAmount 294', JSON.stringify([adOtherB.code, adOtherB.data && adOtherB.data.mode, adOtherB.data && adOtherB.data.bayId, adOtherB.data && adOtherB.data.extrasAmount]))

  // 使用中的人再点别的工位：提示先结束原订单
  const sOtherBay = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_2' } })
  assert(sOtherBay.data.canOpen === false && sOtherBay.data.reason === 'other_bay' && sOtherBay.data.otherBayName === '1号工位' && sOtherBay.data.otherOrderId === ub1.data.orderId, '点其它工位：reason=other_bay 且给出原订单号（提示先结束）', JSON.stringify(sOtherBay.data))
  const sMine = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(sMine.data.mode === 'reopen' && sMine.data.orderId === ub1.data.orderId && sMine.data.extrasAmount === 294 && sMine.data.totalPrice === 299, '扫本人工位：mode=reopen，含附加服务合计 5 + 294 = 299', JSON.stringify(sMine.data))

  // 结束洗车：统一结算 起步价 5 + 超时费（600 秒 → 5 分钟超时 → 2.5）+ 附加服务 147 = 154.5；本次扣 149.5；先开回原门
  offset14b += 600000
  gateCalls = []
  const finB = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', mode: 'finish' } })
  assert(finB.code === 0 && finB.data.mode === 'finish' && finB.data.opened === true, 'gate.open(mode=finish) 结束洗车成功', JSON.stringify(finB).slice(0, 200))
  assert(gateCalls.length === 1 && JSON.parse(gateCalls[0].opts.body).gate === '1' && JSON.parse(gateCalls[0].opts.body).source === 'finish', '结束洗车先开回原来的门（gate=1，source=finish）', gateCalls.length)
  assert(finB.data.timeFee === 2.5 && finB.data.extrasAmount === 294 && finB.data.settleFee === 296.5 && finB.data.totalPrice === 301.5, '结束结算：超时费 2.5 + 附加 294 = 本次扣 296.5，合计 301.5', JSON.stringify(finB.data))
  assert(coll('users').get('u_user').balance === -395.5, '余额 -99 不够 296.5 → 扣成欠费 -395.5（allowNegative）', coll('users').get('u_user').balance)
  const oFinB = coll('orders').get(ub1.data.orderId)
  assert(oFinB.status === 'unpaid' && oFinB.totalPrice === 301.5 && oFinB.price === 301.5 && oFinB.timeFee === 2.5 && oFinB.usedSeconds === 600 && oFinB.debt > 0, '余额不足：订单转待支付 unpaid：合计 301.5、超时费 2.5、用时 600 秒、欠费 395.5', JSON.stringify([oFinB.status, oFinB.totalPrice, oFinB.timeFee, oFinB.usedSeconds, oFinB.debt]))
  assert(coll('bays').get('bay_1').status === 'idle' && coll('bays').get('bay_1').occupiedBy === null && coll('bays').get('bay_1').orderId === null, '结束后工位释放')

  // 旧口令接口已停用
  const legacyB = await api.main({ action: 'door.open', payload: { orderId: ub1.data.orderId } })
  assert(legacyB.code === 410, 'door.open 旧口令接口已下线（410）', legacyB.code)
  // 待支付订单拦路：未补缴前不能开新工位
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 30, giftBalance: 0 }))
  const gUnpaid = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1' } })
  assert(gUnpaid.code === 409 && /待支付/.test(gUnpaid.message || ''), '待支付订单未补缴：不能开新工位（409 提示先补缴）', gUnpaid.code + ' ' + gUnpaid.message)
  // 补缴 296.5（结算后未清欠费，新的“不重复累加旧 debt”语义）：先扣储值 30 → 0，剩余 266.5 现场扫码
  const payBig = await api.main({ action: 'order.payDebt', payload: { orderId: ub1.data.orderId, cashAmount: 266.5 } })
  assert(payBig.code === 0 && payBig.data.status === 'done' && payBig.data.paid.balancePaid === 30 && payBig.data.paid.cashPaid === 266.5, '补缴 296.5：余额先扣 30 + 现场扫码 266.5 → 待支付单结清', JSON.stringify(payBig).slice(0, 200))
  assert(coll('orders').get(ub1.data.orderId).status === 'done' && coll('orders').get(ub1.data.orderId).debt === 0, '补缴后订单 done、欠费清零')
  // 充值后继续测后续流程（补缴把余额扣光了）
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 30, giftBalance: 0 }))
  // 进行中的自助单不能走 order.finish / order.cancel 跳过「开回原门 + 结算」
  const ub2 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1' } })
  const of2B = await api.main({ action: 'order.finish', payload: { orderId: ub2.data.orderId } })
  assert(of2B.code === 409, '进行中的自助单 order.finish 被拒（409，须走结束洗车）', of2B.code)
  const oc2B = await api.main({ action: 'order.cancel', payload: { orderId: ub2.data.orderId } })
  assert(oc2B.code === 409, '进行中的自助单 order.cancel 被拒（409，须结束洗车开门结算）', oc2B.code)
  const fin2B = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', mode: 'finish' } })
  assert(fin2B.code === 0 && fin2B.data.totalPrice === 5 && coll('users').get('u_user').balance === 25, '未超时未追加：合计 5 元（起步价开门已扣，结束不再扣）', JSON.stringify([fin2B.code, fin2B.data && fin2B.data.totalPrice, coll('users').get('u_user').balance]))

  // 3 个门都支持：gateId 来自 bays.gateId / bay_N
  gateCalls = []
  const g2B = await api.main({ action: 'gate.open', payload: { bayId: 'bay_2', source: 'scan' } })
  assert(g2B.code === 0 && JSON.parse(gateCalls[0].opts.body).gate === '2', '2 号工位 → MQTT gate=2（3 个门都支持）', JSON.stringify(g2B.code))
  await api.main({ action: 'gate.finish', payload: { bayId: 'bay_2' } })
  const g3B = await api.main({ action: 'gate.open', payload: { bayId: 'bay_3', source: 'click' } })
  assert(g3B.code === 0 && JSON.parse(gateCalls[gateCalls.length - 1].opts.body).gate === '3', '3 号工位 → MQTT gate=3', JSON.stringify(g3B.code))
  await api.main({ action: 'gate.finish', payload: { bayId: 'bay_3' } })
  Date.now = realNow14b

  // ---- 2026-12-27 结束洗车结算页：gate.checkout 明细 + 微信支付两段式（prepay / payConfirm / 已付确认） ----
  section('【14c】结束洗车结算页：gate.checkout 明细、微信支付两段式（prepay → 支付确认 → 开门结算）')
  seed()
  currentOpenid = 'oid_user'
  const realNow14c = Date.now
  let offset14c = 0
  Date.now = () => realNow14c() + offset14c
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 50, giftBalance: 0 }))
  coll('services').set('svc_self_plus', { _id: 'svc_self_plus', name: '自助精洗（加时）', price: 18, duration: 25, status: 'on', sort: 3 })
  coll('services').set('svc_interior', { _id: 'svc_interior', name: '内饰深度清洁', price: 129, duration: 90, status: 'on', sort: 4 })
  const gcOpen = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', source: 'click' } })
  assert(gcOpen.code === 0, '开门成功（起步价 5）', gcOpen.code)
  offset14c += 320000
  const gcAdd = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', mode: 'addon', serviceId: 'svc_interior' } })
  assert(gcAdd.code === 0, '洗车中追加服务成功', JSON.stringify(gcAdd))

  // gate.checkout：结算页明细（只读，不写审计）
  const auditBefore = auditRows().length
  const ck = await api.main({ action: 'gate.checkout', payload: { bayId: 'bay_1' } })
  assert(ck.code === 0 && ck.data.bayId === 'bay_1' && ck.data.timeFee === 0.5 && ck.data.extrasAmount === 129 && ck.data.settleFee === 129.5 && ck.data.totalPrice === 134.5, 'gate.checkout 返回明细：超时 0.5 + 附加 129 → 应付 129.5、合计 134.5', JSON.stringify(ck.data))
  assert(ck.data.startFee === 5 && ck.data.usedSeconds === 320 && Array.isArray(ck.data.extras) && ck.data.extras.length === 1, 'checkout 含起步价/用时/附注明细', JSON.stringify([ck.data.startFee, ck.data.usedSeconds]))
  assert(ck.data.balance === -84 && ck.data.giftBalance === 0 && ck.data.totalBalance === -84 && ck.data.wxpayEnabled === false, 'checkout 返回余额（50 - 起步价 5 - 追加 129 = -84 欠费）与 wxpayEnabled=false', JSON.stringify([ck.data.balance, ck.data.totalBalance, ck.data.wxpayEnabled]))
  assert(auditRows().length === auditBefore, 'gate.checkout 只读不写审计')
  const ckOther = await (async () => { currentOpenid = 'oid_other'; const r = await api.main({ action: 'gate.checkout', payload: { bayId: 'bay_1' } }); currentOpenid = 'oid_user'; return r })()
  assert(ckOther.code === 403, '他人不能查看我的结算单（403）', ckOther.code)
  const ckIdle = await api.main({ action: 'gate.checkout', payload: { bayId: 'bay_3' } })
  assert(ckIdle.code === 400, '空闲工位 checkout 被拒（400）', ckIdle.code)

  // 未配置 WX_MCH_ID：微信支付预下单被拒 503，不写 prepay、不动工位
  const preNoMch = await api.main({ action: 'gate.finish', payload: { bayId: 'bay_1', payMethod: 'wxpay' } })
  assert(preNoMch.code === 503, '未配置 WX_MCH_ID：微信支付预下单 503', preNoMch.code)
  assert(coll('bays').get('bay_1').status === 'busy' && coll('orders').get(gcOpen.data.orderId).status === 'in_progress', '预下单失败：工位仍占用、订单仍进行中、未开门')

  // 未付款的 settleOrderId 不允许开门结算（防不付款开门）
  const fakePay = await api.main({ action: 'gate.finish', payload: { bayId: 'bay_1', payMethod: 'wxpay', settleOrderId: 'GS_FAKE', paid: true } })
  assert(fakePay.code === 402, '无 prepay 记录的结算单不能开门结算（402）', fakePay.code)

  // 配置商户号（模拟）+ 桩统一支付下单：完整两段式
  process.env.WX_MCH_ID = 'test_mch_1900000001'
  let unifiedCalls = 0
  const wxPaidOrders = new Map() // outTradeNo -> { tradeState, totalFee, transactionId }（模拟微信侧支付结果）
  let wxRefundCalls = []
  fakeCloud.cloudPay = {
    unifiedOrder: async (a) => { unifiedCalls++; return { payment: { timeStamp: '1700000000', nonceStr: 'n', package: 'prepay_id=p_' + a.outTradeNo, signType: 'RSA', paySign: 'sig' } } },
    queryOrder: async (a) => {
      const r = wxPaidOrders.get(a.outTradeNo) || { tradeState: 'NOTPAY', totalFee: 0, transactionId: '' }
      return { returnCode: 'SUCCESS', resultCode: 'SUCCESS', tradeState: r.tradeState, totalFee: r.totalFee, transactionId: r.transactionId || '' }
    },
    refund: async (a) => { wxRefundCalls.push(a); return { returnCode: 'SUCCESS', resultCode: 'SUCCESS', refundId: 'WXR_' + a.outRefundNo } },
  }

  const pre1 = await api.main({ action: 'gate.finish', payload: { bayId: 'bay_1', payMethod: 'wxpay' } })
  assert(pre1.code === 0 && pre1.data.mode === 'prepay' && pre1.data.payMethod === 'wxpay' && pre1.data.payment && pre1.data.settleOrderId, '配置商户号后第一段：返回 prepay + payment 参数', JSON.stringify(pre1.data && { mode: pre1.data.mode, settleOrderId: pre1.data.settleOrderId }))
  assert(pre1.data.settleFee === 129.5 && pre1.data.totalPrice === 134.5 && pre1.data.timeFee === 0.5 && pre1.data.extrasAmount === 129, 'prepay 返回应付/合计明细', JSON.stringify([pre1.data.settleFee, pre1.data.totalPrice]))
  assert(unifiedCalls === 1, 'prepay 调一次统一下单（金额=分：12950）', unifiedCalls)
  assert(coll('bays').get('bay_1').status === 'busy' && coll('orders').get(gcOpen.data.orderId).status === 'in_progress' && coll('users').get('u_user').balance === -84, '第一段只下单：不扣款、不开门、工位订单不动（余额仍 -84）')

  // 第二段但未先核销（直接 paid:true，prepay 仍 pending）→ 拒绝
  const preClaim = await api.main({ action: 'gate.finish', payload: { bayId: 'bay_1', payMethod: 'wxpay', settleOrderId: pre1.data.settleOrderId, paid: true } })
  assert(preClaim.code === 402, 'prepay 未核销（pending）不能开门结算（402）', preClaim.code)

  // 2026-12-31 安全加固：payConfirm 也必须向微信查单——未付款（NOTPAY）不能核销，防前端伪造「支付成功」免费开门
  const confirmUnpaid = await api.main({ action: 'gate.payConfirm', payload: { bayId: 'bay_1', settleOrderId: pre1.data.settleOrderId } })
  assert(confirmUnpaid.code === 402 && coll('settings').get('wxpay_' + pre1.data.settleOrderId).status === 'pending', '未付款（微信查单 NOTPAY）：gate.payConfirm 拒绝核销（402，仍 pending）', JSON.stringify([confirmUnpaid.code, coll('settings').get('wxpay_' + pre1.data.settleOrderId).status]))

  // 模拟微信侧确认已付款（金额 129.50 → 12950 分）
  wxPaidOrders.set(pre1.data.settleOrderId, { tradeState: 'SUCCESS', totalFee: 12950, transactionId: 'wx_tx_001' })
  // 支付回调前先调 payConfirm 核销：记录 pending → paid
  const confirm = await api.main({ action: 'gate.payConfirm', payload: { bayId: 'bay_1', settleOrderId: pre1.data.settleOrderId } })
  assert(confirm.code === 0 && confirm.data.status === 'paid' && confirm.data.amount === 129.5, 'gate.payConfirm 查单确认后核销 prepay → paid', JSON.stringify(confirm.data))
  const sdocPaid = coll('settings').get('wxpay_' + pre1.data.settleOrderId)
  assert(sdocPaid.status === 'paid' && sdocPaid.amount === 129.5 && sdocPaid.userId === 'u_user' && sdocPaid.bayId === 'bay_1' && sdocPaid.paidBy === 'query' && sdocPaid.transactionId === 'wx_tx_001', 'settings 记录 prepay 核销为 paid（本人/工位/金额 + 查单核验标记）', JSON.stringify(sdocPaid && { status: sdocPaid.status, amount: sdocPaid.amount, paidBy: sdocPaid.paidBy }))
  const confirmOther = await (async () => { currentOpenid = 'oid_other'; const r = await api.main({ action: 'gate.payConfirm', payload: { bayId: 'bay_1', settleOrderId: pre1.data.settleOrderId } }); currentOpenid = 'oid_user'; return r })()
  assert(confirmOther.code === 403, '他人不能核销我的结算单（403）', confirmOther.code)

  // 第二段：已付款（paid）+ paid:true → 开门 + 结算（不扣储值）
  gateCalls = []
  const finPay = await api.main({ action: 'gate.finish', payload: { bayId: 'bay_1', payMethod: 'wxpay', settleOrderId: pre1.data.settleOrderId, paid: true } })
  assert(finPay.code === 0 && finPay.data.mode === 'finish' && finPay.data.payMethod === 'wxpay' && finPay.data.opened === true && finPay.data.settleFee === 129.5 && finPay.data.totalPrice === 134.5, '已付款第二段：开门 + 结算成功（mode=finish，payMethod=wxpay）', JSON.stringify(finPay.data && { mode: finPay.data.mode, payMethod: finPay.data.payMethod, totalPrice: finPay.data.totalPrice }))
  assert(gateCalls.length === 1 && JSON.parse(gateCalls[0].opts.body).source === 'finish', '第二段仍先下发开门（source=finish）')
  assert(coll('users').get('u_user').balance === -84, '微信支付结算不扣储值余额（仍 -84）', coll('users').get('u_user').balance)
  const oWx = coll('orders').get(gcOpen.data.orderId)
  assert(oWx.status === 'done' && oWx.totalPrice === 134.5 && oWx.settlePayMethod === 'wxpay' && oWx.wxpayPaid === 129.5 && oWx.wxpayOrderId === pre1.data.settleOrderId, '订单记录 settlePayMethod=wxpay / wxpayPaid=129.5 / wxpayOrderId', JSON.stringify([oWx.settlePayMethod, oWx.wxpayPaid, oWx.wxpayOrderId]))
  assert(coll('bays').get('bay_1').status === 'idle', '第二段后工位释放')
  assert(coll('settings').get('wxpay_' + pre1.data.settleOrderId).status === 'done', '已结算的 prepay 记录标记 done（防重用）')
  const reuse = await api.main({ action: 'gate.payConfirm', payload: { bayId: 'bay_1', settleOrderId: pre1.data.settleOrderId } })
  assert(reuse.code === 0 && reuse.data.status === 'done', '已 done 的结算单 payConfirm 幂等返回 done')

  // ---- 2026-12-31 微信支付安全加固：伪造回调不入账 / 普通订单回调 / 退款原路退回 ----
  section('【14d】微信支付安全加固：查单核验防伪造回调、普通订单支付回调、微信原路退款')
  seed()
  currentOpenid = 'oid_user'
  process.env.WX_MCH_ID = 'test_mch_1900000001'
  wxPaidOrders.clear()
  wxRefundCalls = []

  // 1) 充值：伪造回调（微信侧 NOTPAY）不能加余额
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 100, giftBalance: 0 }))
  const rcCreate = await api.main({ action: 'recharge.create', payload: { amount: 100 } })
  assert(rcCreate.code === 0 && rcCreate.data.rechargeId && rcCreate.data.payment, '充值下单返回 rechargeId + payment', JSON.stringify(rcCreate.code))
  const rcId = rcCreate.data.rechargeId
  const rcLog = () => Array.from(coll('balance_logs').values()).find((x) => x.rechargeId === rcId)
  await payNotify.main({ outTradeNo: rcId, returnCode: 'SUCCESS', resultCode: 'SUCCESS', totalFee: 10000, transactionId: 'fake' })
  assert(coll('users').get('u_user').balance === 100 && rcLog().status === 'pending', '伪造充值回调（微信查单 NOTPAY）：不加余额，记录仍 pending', JSON.stringify([coll('users').get('u_user').balance, rcLog().status]))

  // 微信实付金额与下单金额不一致：拒绝入账
  wxPaidOrders.set(rcId, { tradeState: 'SUCCESS', totalFee: 9999, transactionId: 'wx_rc_bad' })
  await payNotify.main({ outTradeNo: rcId, returnCode: 'SUCCESS', resultCode: 'SUCCESS', totalFee: 9999, transactionId: 'wx_rc_bad' })
  assert(coll('users').get('u_user').balance === 100 && rcLog().status === 'pending', '微信实付金额与充值单不一致：拒绝入账', JSON.stringify([coll('users').get('u_user').balance, rcLog().status]))

  // 查单确认已付且金额一致：才加余额
  wxPaidOrders.set(rcId, { tradeState: 'SUCCESS', totalFee: 10000, transactionId: 'wx_rc_ok' })
  await payNotify.main({ outTradeNo: rcId, returnCode: 'SUCCESS', resultCode: 'SUCCESS', totalFee: 10000, transactionId: 'wx_rc_ok' })
  assert(coll('users').get('u_user').balance === 200 && rcLog().status === 'success' && rcLog().transactionId === 'wx_rc_ok', '查单确认已付：充值到账 ¥100（余额 100 → 200）', JSON.stringify([coll('users').get('u_user').balance, rcLog().status, rcLog().transactionId]))
  await payNotify.main({ outTradeNo: rcId, returnCode: 'SUCCESS', resultCode: 'SUCCESS', totalFee: 10000 })
  assert(coll('users').get('u_user').balance === 200, '重复充值回调幂等：不重复加余额', coll('users').get('u_user').balance)

  // 2) 洗车结算单：伪造回调不核销；查单确认后才核销
  coll('settings').set('wxpay_GS_NOTIFY', { _id: 'wxpay_GS_NOTIFY', type: 'gate_settle', settleOrderId: 'GS_NOTIFY', bayId: 'bay_1', orderId: '', userId: 'u_user', amount: 0.5, status: 'pending', createdAt: Date.now() })
  await payNotify.main({ outTradeNo: 'GS_NOTIFY', returnCode: 'SUCCESS', resultCode: 'SUCCESS', totalFee: 50, transactionId: 'fake' })
  assert(coll('settings').get('wxpay_GS_NOTIFY').status === 'pending', '洗车结算伪造回调：不核销（仍 pending）')
  wxPaidOrders.set('GS_NOTIFY', { tradeState: 'SUCCESS', totalFee: 50, transactionId: 'wx_gs_1' })
  await payNotify.main({ outTradeNo: 'GS_NOTIFY', returnCode: 'SUCCESS', resultCode: 'SUCCESS', totalFee: 50, transactionId: 'wx_gs_1' })
  const gsDoc = coll('settings').get('wxpay_GS_NOTIFY')
  assert(gsDoc.status === 'paid' && gsDoc.transactionId === 'wx_gs_1', '洗车结算回调查单确认后：pending → paid', JSON.stringify([gsDoc.status, gsDoc.transactionId]))

  // 3) 普通服务订单微信支付：下单 unpaid，回调查单确认后 paid
  const ordWx = await api.main({ action: 'order.create', payload: { serviceId: 'svc_self', bayId: 'bay_1', payMethod: 'wxpay' } })
  assert(ordWx.code === 0 && ordWx.data.status === 'unpaid' && ordWx.data.payment, '普通订单微信支付：下单 unpaid + 返回 payment', JSON.stringify([ordWx.code, ordWx.data && ordWx.data.status]))
  const oidWx = ordWx.data._id
  await payNotify.main({ outTradeNo: oidWx, returnCode: 'SUCCESS', resultCode: 'SUCCESS', totalFee: 1200, transactionId: 'fake' })
  assert(coll('orders').get(oidWx).status === 'unpaid', '普通订单伪造回调（未付款）：仍 unpaid')
  wxPaidOrders.set(oidWx, { tradeState: 'SUCCESS', totalFee: 1200, transactionId: 'wx_o_1' })
  await payNotify.main({ outTradeNo: oidWx, returnCode: 'SUCCESS', resultCode: 'SUCCESS', totalFee: 1200, transactionId: 'wx_o_1' })
  const oWxPaid = coll('orders').get(oidWx)
  assert(oWxPaid.status === 'paid' && oWxPaid.wxpayPaid === 12 && oWxPaid.wxpayOrderId === oidWx && oWxPaid.transactionId === 'wx_o_1', '普通订单回调查单确认：unpaid → paid 并记录 wxpayPaid=12', JSON.stringify([oWxPaid.status, oWxPaid.wxpayPaid]))

  // 4) 管理端退款：微信支付订单必须走商户退款接口原路退回（不再只写本地标记）
  currentOpenid = 'oid_owner'
  const rfWx = await api.main({ action: 'admin.order.refund', payload: { orderId: oidWx, amount: 12, reason: '测试退款' } })
  assert(rfWx.code === 0 && rfWx.data.refundChannel === '微信支付原路退回' && rfWx.data.wxRefundFee === 12, '微信支付订单退款：调用商户退款接口原路退回', JSON.stringify(rfWx.data || rfWx))
  assert(wxRefundCalls.length === 1 && wxRefundCalls[0].outTradeNo === oidWx && wxRefundCalls[0].totalFee === 1200 && wxRefundCalls[0].refundFee === 1200 && wxRefundCalls[0].outRefundNo === 'RF' + oidWx, '退款参数正确（原支付 1200 分、退款 1200 分、固定退款单号幂等）', JSON.stringify(wxRefundCalls[0]))
  const oRefunded = coll('orders').get(oidWx)
  assert(oRefunded.refunded === true && oRefunded.refundChannel === 'wxpay' && oRefunded.wxRefundFee === 12 && oRefunded.wxRefundId === 'WXR_RF' + oidWx, '订单记录微信退款金额与退款单号', JSON.stringify([oRefunded.refunded, oRefunded.wxRefundFee, oRefunded.wxRefundId]))

  // 退款接口失败：订单不能标记已退款、余额不能动
  currentOpenid = 'oid_user'
  const ordWx2 = await api.main({ action: 'order.create', payload: { serviceId: 'svc_self', bayId: 'bay_1', payMethod: 'wxpay' } })
  wxPaidOrders.set(ordWx2.data._id, { tradeState: 'SUCCESS', totalFee: 1200, transactionId: 'wx_o_2' })
  await payNotify.main({ outTradeNo: ordWx2.data._id, returnCode: 'SUCCESS', resultCode: 'SUCCESS', totalFee: 1200, transactionId: 'wx_o_2' })
  const okRefund = fakeCloud.cloudPay.refund
  fakeCloud.cloudPay.refund = async () => ({ returnCode: 'SUCCESS', resultCode: 'FAIL', errCodeDes: '余额不足' })
  currentOpenid = 'oid_owner'
  const rfFail = await api.main({ action: 'admin.order.refund', payload: { orderId: ordWx2.data._id, amount: 12, reason: '测试失败' } })
  assert(rfFail.code === 502 && coll('orders').get(ordWx2.data._id).refunded !== true && coll('users').get('u_user').balance === 200, '微信退款失败：返回 502，订单不标记已退款、余额不变', JSON.stringify([rfFail.code, coll('orders').get(ordWx2.data._id).refunded, coll('users').get('u_user').balance]))
  fakeCloud.cloudPay.refund = okRefund

  // 清理：恢复商户号与 clock
  delete process.env.WX_MCH_ID
  delete fakeCloud.cloudPay
  Date.now = realNow14c

  // 诊断接口 gate.ping：配置了令牌且桥接可达
  const gp = await api.main({ action: 'gate.ping', payload: {} })
  assert(gp.code === 0 && gp.data.configured === true && gp.data.bridgeOk === true, 'gate.ping 报告已配置且桥接可达', JSON.stringify(gp.data))

  Date.now = realNow14

  section('【15】预约到店：必须绑定手机号；后台预约管理可见预约与手机号')
  seed()
  currentOpenid = 'oid_user'
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { phone: '', nickName: '用户老王', carNo: '苏A12345' }))

  const bkNoPhone = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: '2027-03-01', time: '08:00' } })
  assert(bkNoPhone.code === 400 && /手机号/.test(bkNoPhone.message || ''), '未绑定手机号不能预约（400 提示先绑定手机号）', bkNoPhone.code + ' ' + bkNoPhone.message)
  assert(coll('bookings').size === 0, '未绑定手机号不落预约记录')

  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { phone: '13800001234' }))
  const bk1 = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: '2027-03-01', time: '08:00', remark: '上午到店' } })
  assert(bk1.code === 0 && bk1.data.phone === '13800001234' && bk1.data.nickName === '用户老王' && bk1.data.status === 'pending', '绑定手机号后预约成功，初始状态 pending（待员工确认），预约记录带上手机号', JSON.stringify(bk1.data))
  assert(/^YY[0-9A-Z]{11}$/.test(bk1.data.no || ''), '预约号 13 位短号（YY + 11 位，与订单号 JJ… 等长）', bk1.data.no)
  const bkDup = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: '2027-03-01', time: '08:00' } })
  assert(bkDup.code === 409, '同一时段重复预约被拒（409）', bkDup.code)
  const bkBadTime = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: '2027-03-01', time: '10:00' } })
  assert(bkBadTime.code === 400 && /时段/.test(bkBadTime.message || ''), '非固定时段（10:00）被拒（只允许 08:00 / 12:00 / 16:00）', bkBadTime.code + ' ' + bkBadTime.message)
  assert(bk1.data.timeLabel === '08:00-12:00', '预约时段带时段标签 08:00-12:00', bk1.data.timeLabel)


  // 门店取消预约（2026-12-29）：pending → cancelled，用户端「我的预约」同步变「已取消」
  currentOpenid = 'oid_user'
  const bkForCancel = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: '2027-03-01', time: '12:00' } })
  assert(bkForCancel.code === 0 && bkForCancel.data.status === 'pending', '再约一单用于测试门店取消', bkForCancel.code + ' ' + bkForCancel.message)
  const bkCancelId = bkForCancel.data._id
  currentOpenid = 'oid_staff'
  const acStaff = await api.main({ action: 'admin.booking.cancel', payload: { bookingId: bkCancelId } })
  assert(acStaff.code === 0 && acStaff.data.status === 'shop_cancelled' && coll('bookings').get(bkCancelId).status === 'shop_cancelled', '店员取消预约 → 门店已取消 shop_cancelled', JSON.stringify(acStaff))
  const acAgain = await api.main({ action: 'admin.booking.cancel', payload: { bookingId: bkCancelId } })
  assert(acAgain.code === 400 && /取消/.test(acAgain.message || ''), '重复取消预约被拒（400）', acAgain.code + ' ' + acAgain.message)
  const acNo = await api.main({ action: 'admin.booking.cancel', payload: { bookingId: 'bk_not_exist' } })
  assert(acNo.code === 404, '取消不存在的预约返回 404', acNo.code)
  currentOpenid = 'oid_user'
  const acUser = await api.main({ action: 'admin.booking.cancel', payload: { bookingId: bkCancelId } })
  assert(acUser.code === 403, '普通用户不能调用管理端取消预约（403）', acUser.code)
  const myBk = await api.main({ action: 'booking.list', payload: {} })
  assert(myBk.code === 0 && myBk.data.some((x) => x._id === bkCancelId && x.status === 'shop_cancelled'), '用户端预约列表里该单状态变 shop_cancelled（前端显示门店已取消）', JSON.stringify(myBk.data && myBk.data.map((x) => x.status)))
  coll('bookings').delete(bkCancelId)

  // 普通用户不能查后台预约
  const bkUser = await api.main({ action: 'admin.bookings', payload: {} })
  assert(bkUser.code === 403, '普通用户不能查后台预约管理（403）', bkUser.code)

  // 店员可查：看到预约 + 用户手机号 + 状态文案
  currentOpenid = 'oid_staff'
  const ab1 = await api.main({ action: 'admin.bookings', payload: {} })
  assert(ab1.code === 0 && ab1.data.total === 1 && ab1.data.list[0].phone === '13800001234' && ab1.data.list[0].nickName === '用户老王' && ab1.data.list[0].serviceName === '自助精洗' && ab1.data.list[0].date === '2027-03-01' && ab1.data.list[0].statusText === '门店待确认', 'admin.bookings 返回预约列表 + 手机号 + 状态文案（门店待确认）', JSON.stringify(ab1.data && ab1.data.list && ab1.data.list[0]))

  // 关键字搜索（手机号 / 姓名 / 车牌 / 服务名）
  const abPhone = await api.main({ action: 'admin.bookings', payload: { keyword: '1234' } })
  assert(abPhone.data.total === 1, '按手机号片段搜索命中')
  const abName = await api.main({ action: 'admin.bookings', payload: { keyword: '老王' } })
  assert(abName.data.total === 1, '按姓名搜索命中')
  const abNone = await api.main({ action: 'admin.bookings', payload: { keyword: '不存在的关键字' } })
  assert(abNone.data.total === 0, '关键字无命中返回空列表')

  // 状态 / 日期筛选
  const abDate = await api.main({ action: 'admin.bookings', payload: { date: '2027-03-01' } })
  assert(abDate.data.total === 1, '按日期筛选命中')
  const abDateNone = await api.main({ action: 'admin.bookings', payload: { date: '2027-03-02' } })
  assert(abDateNone.data.total === 0, '其它日期筛选为空')

  // 员工确认预约：pending → confirmed（2026-12-28）
  currentOpenid = 'oid_staff'
  const cf1 = await api.main({ action: 'admin.booking.confirm', payload: { bookingId: bk1.data._id } })
  assert(cf1.code === 0 && cf1.data.status === 'confirmed', '员工确认预约成功（pending → confirmed）', JSON.stringify(cf1))
  const cfAgain = await api.main({ action: 'admin.booking.confirm', payload: { bookingId: bk1.data._id } })
  assert(cfAgain.code === 400 && /已确认/.test(cfAgain.message || ''), '重复确认预约被拒（400）', cfAgain.code + ' ' + cfAgain.message)
  const cfNo = await api.main({ action: 'admin.booking.confirm', payload: { bookingId: 'bk_not_exist' } })
  assert(cfNo.code === 404, '确认不存在的预约返回 404', cfNo.code)
  currentOpenid = 'oid_user'
  const bkUserTry = await api.main({ action: 'admin.booking.confirm', payload: { bookingId: bk1.data._id } })
  assert(bkUserTry.code === 403, '普通用户不能确认预约（403）', bkUserTry.code)
  currentOpenid = 'oid_user'

  // 用户取消后：已取消筛选可见，已预约筛选不再包含
  currentOpenid = 'oid_user'
  const cancelBk = await api.main({ action: 'booking.cancel', payload: { bookingId: bk1.data._id } })
  assert(cancelBk.code === 0 && cancelBk.data.status === 'cancelled', '用户取消预约成功', JSON.stringify(cancelBk))
  currentOpenid = 'oid_staff'
  const abConfirmed = await api.main({ action: 'admin.bookings', payload: { status: 'confirmed' } })
  assert(abConfirmed.data.total === 0, '已取消的预约不出现在「已确认」筛选')
  const abPending = await api.main({ action: 'admin.bookings', payload: { status: 'pending' } })
  assert(abPending.data.total === 0, '已取消的预约也不在「待确认」筛选')
  const abCancelled = await api.main({ action: 'admin.bookings', payload: { status: 'cancelled' } })
  assert(abCancelled.data.total === 1 && abCancelled.data.list[0].statusText === '已取消', '用户取消的预约在「已取消」筛选可见且状态文案为已取消', JSON.stringify(abCancelled.data.list && abCancelled.data.list[0]))

  // 删除预约：staff 不可删（403 OnlyOwner），owner 可删（清理无手机号旧预约）
  currentOpenid = 'oid_staff'
  const delStaff = await api.main({ action: 'admin.booking.delete', payload: { bookingId: bk1.data._id } })
  assert(delStaff.code === 403, '店员不能删除预约（403 仅店主）', delStaff.code)
  currentOpenid = 'oid_owner'
  const delOwner = await api.main({ action: 'admin.booking.delete', payload: { bookingId: bk1.data._id } })
  assert(delOwner.code === 0 && delOwner.data.deleted === true, '店主可删除预约', JSON.stringify(delOwner))
  const delAgain = await api.main({ action: 'admin.booking.delete', payload: { bookingId: bk1.data._id } })
  assert(delAgain.code === 404, '重复删除不存在的预约返回 404', delAgain.code)

  // 预约固定三时段 + 门店确认后占用（置灰），取消后释放（2026-12-30）
  const capDate = '2027-01-07'
  const mkBk = (id, time, owner, status) =>
    coll('bookings').set(id, {
      _id: id,
      _openid: owner,
      userId: owner === 'oid_user' ? 'u_user' : 'u_' + id,
      serviceId: 'svc_self',
      serviceName: '自助精洗',
      date: capDate,
      time,
      status: status || 'confirmed',
      createdAt: Date.now(),
    })
  // 08:00 段：已被门店确认占用（cap_1 / cap_2）
  mkBk('cap_1', '08:00', 'oid_c1')
  mkBk('cap_2', '08:00', 'oid_user') // 本人（可自己取消）
  mkBk('cap_3', '08:00', 'oid_c3')
  currentOpenid = 'oid_user'
  const sl1 = await api.main({ action: 'booking.slots', payload: { date: capDate } })
  const slAt = (t) => ((sl1.data && sl1.data.slots) || []).find((x) => x.time === t) || {}
  assert(
    sl1.code === 0 && sl1.data.capacity === 1 && (sl1.data.slots || []).length === 3 &&
      slAt('08:00').full === true && slAt('08:00').label === '08:00-12:00' && slAt('12:00').full === false && slAt('16:00').full === false,
    'booking.slots：固定 3 个时段（08:00-12:00 / 12:00-16:00 / 16:00-20:00），门店已确认的 08:00 段置灰',
    JSON.stringify(sl1.data)
  )
  // 换个用户来约 08:00：应命中「已被门店确认占用」而不是「该时段你已有预约」
  coll('users').set('oid_c8', { _id: 'oid_c8', _openid: 'oid_c8', nickName: '另一个用户', phone: '13800008888', balance: 100, giftBalance: 0 })
  currentOpenid = 'oid_c8'
  const bkFull = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: capDate, time: '08:00' } })
  assert(bkFull.code === 409 && /占用/.test(bkFull.message || ''), '08:00 已被门店确认占用 → 不可预约（409）', bkFull.code + ' ' + bkFull.message)
  currentOpenid = 'oid_user'
  const bkFullSelf = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: capDate, time: '08:00' } })
  assert(bkFullSelf.code === 409, '同一用户已占 08:00 → 重复预约被拒（409）', bkFullSelf.code + ' ' + bkFullSelf.message)
  const bk12 = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: capDate, time: '12:00' } })
  assert(bk12.code === 0 && /^YY[0-9A-Z]{11}$/.test(bk12.data.no || '') && bk12.data.timeLabel === '12:00-16:00', '12:00 还可约：下单成功并生成 13 位预约号 + 时段标签', JSON.stringify(bk12.data && [bk12.data.no, bk12.data.timeLabel]))
  // 本人取消 cap_2（08:00 段仍有 cap_1、cap_3 两单 confirmed 占用 → 仍置灰）
  const capCancel = await api.main({ action: 'booking.cancel', payload: { bookingId: 'cap_2' } })
  assert(capCancel.code === 0 && capCancel.data.status === 'cancelled', '本人取消 cap_2 成功', capCancel.code)
  const sl2 = await api.main({ action: 'booking.slots', payload: { date: capDate } })
  assert(((sl2.data && sl2.data.slots) || []).find((x) => x.time === '08:00').full === true, '仍有已确认单占用：08:00 段仍置灰')
  currentOpenid = 'oid_owner'
  const capDel = await api.main({ action: 'admin.booking.delete', payload: { bookingId: 'cap_1' } })
  assert(capDel.code === 0 && capDel.data.deleted === true, '店主删除 cap_1', capDel.code)
  currentOpenid = 'oid_user'
  const sl3 = await api.main({ action: 'booking.slots', payload: { date: capDate } })
  assert(((sl3.data && sl3.data.slots) || []).find((x) => x.time === '08:00').full === true, 'cap_3 仍 confirmed 占用：08:00 段依旧置灰')
  currentOpenid = 'oid_owner'
  // 店主取消剩余占用（cap_3）→ 释放置灰，可再约
  const capShopCancel = await api.main({ action: 'admin.booking.cancel', payload: { bookingId: 'cap_3' } })
  assert(capShopCancel.code === 0 && capShopCancel.data.status === 'shop_cancelled', '店主取消 cap_3 → 门店已取消', capShopCancel.code)
  currentOpenid = 'oid_user'
  const sl4 = await api.main({ action: 'booking.slots', payload: { date: capDate } })
  assert(((sl4.data && sl4.data.slots) || []).find((x) => x.time === '08:00').full === false, '门店取消释放占用后 08:00 恢复可约')
  const bk8Again = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: capDate, time: '08:00' } })
  assert(bk8Again.code === 0 && !!bk8Again.data._id, '08:00 释放后可再预约', bk8Again.code + ' ' + bk8Again.message)
  // 待确认（pending）不占名额：其他用户可以继续提交同一时段
  coll('users').set('oid_c9', { _id: 'oid_c9', _openid: 'oid_c9', nickName: '别人', phone: '13800009999', balance: 100, giftBalance: 0 })
  currentOpenid = 'oid_c9'
  const bkOtherPending = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: capDate, time: '08:00' } })
  assert(bkOtherPending.code === 0 && bkOtherPending.data.status === 'pending', '待确认（pending）不占名额：别人仍可提交该时段', bkOtherPending.code + ' ' + bkOtherPending.message)
  currentOpenid = 'oid_staff'
  // 清理容量测试数据，避免影响后面的 admin.summary 计数断言
  ;['cap_2', 'cap_3'].forEach((id) => coll('bookings').delete(id))
  coll('bookings').delete(bk12.data._id)
  coll('bookings').delete(bk8Again.data._id)
  coll('bookings').delete(bkOtherPending.data._id)

  // 六态 + 开始/完成（admin.booking.start / admin.booking.finish）、余额优先 + 现场实付（2026-12-30）
  currentOpenid = 'oid_user'
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { phone: '13800001234', balance: 0, giftBalance: 0 }))
  coll('services').set('svc_self', { _id: 'svc_self', name: '自助精洗', price: 12, duration: 15, status: 'on', sort: 1 })
  const bFlow = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: '2027-01-08', time: '08:00' } })
  assert(bFlow.code === 0 && bFlow.data.status === 'pending', '第 1 态：门店待确认 pending', bFlow.code + ' ' + bFlow.message)
  currentOpenid = 'oid_staff'
  const cfFlow = await api.main({ action: 'admin.booking.confirm', payload: { bookingId: bFlow.data._id } })
  assert(cfFlow.code === 0 && cfFlow.data.status === 'confirmed', '第 2 态：门店已确认 confirmed', JSON.stringify(cfFlow))
  const stFlow = await api.main({ action: 'admin.booking.start', payload: { bookingId: bFlow.data._id } })
  assert(stFlow.code === 0 && stFlow.data.status === 'serving' && /^JJ/.test(stFlow.data.orderId || ''), '第 5 态：点开始 → 进行中 serving + 生成订单', JSON.stringify(stFlow).slice(0, 200))
  const oFlow = coll('orders').get(stFlow.data.orderId)
  assert(oFlow && oFlow.source === 'booking' && oFlow.status === 'in_progress' && oFlow.bookingId === bFlow.data._id, '开始服务生成 source=booking / in_progress 订单')
  const finNoCash = await api.main({ action: 'admin.booking.finish', payload: { bookingId: bFlow.data._id } })
  assert(finNoCash.code === 402 && /现场收取/.test(finNoCash.message || ''), '余额 0 未填现场实付 → 402 提示还需现场收取', finNoCash.code + ' ' + finNoCash.message)
  const finFlow = await api.main({ action: 'admin.booking.finish', payload: { bookingId: bFlow.data._id, cashAmount: 12 } })
  assert(finFlow.code === 0 && finFlow.data.status === 'done', '第 6 态：点完成（现场实付 12）→ 已完成 done', JSON.stringify(finFlow).slice(0, 200))
  const oFlow2 = coll('orders').get(stFlow.data.orderId)
  assert(oFlow2.status === 'done' && oFlow2.paidByCash === 12 && coll('bookings').get(bFlow.data._id).status === 'done', '订单记 paidByCash=12、预约 done', JSON.stringify([oFlow2.status, oFlow2.paidByCash]))
  // 余额优先扣：再走一单，余额 10 + 现场 2 = 12
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 10, giftBalance: 0 }))
  currentOpenid = 'oid_user'
  const bFlow2 = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: '2027-01-08', time: '12:00' } })
  currentOpenid = 'oid_staff'
  await api.main({ action: 'admin.booking.confirm', payload: { bookingId: bFlow2.data._id } })
  const stFlow2 = await api.main({ action: 'admin.booking.start', payload: { bookingId: bFlow2.data._id } })
  const finFlow2 = await api.main({ action: 'admin.booking.finish', payload: { bookingId: bFlow2.data._id, cashAmount: 2 } })
  assert(finFlow2.code === 0 && finFlow2.data.balancePaid === 10 && finFlow2.data.cashPaid === 2, '余额优先扣：余额 10 + 现场实付 2 → 付清', JSON.stringify(finFlow2).slice(0, 200))
  assert(coll('users').get('u_user').balance === 0, '余额 10 已扣完')
  coll('orders').delete(stFlow.data.orderId)
  coll('orders').delete(stFlow2.data.orderId)
  coll('bookings').delete(bFlow.data._id)
  coll('bookings').delete(bFlow2.data._id)

  // 预约分类（2026-12-30）：预约记录服务分类，完成时可按分类改项目（默认预约项目，可增删）
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 300, giftBalance: 0 }))
  coll('services').set('svc_moto_self', { _id: 'svc_moto_self', name: '摩托车自助精洗', category: 'moto', price: 15, duration: 15, status: 'on', sort: 6 })
  coll('services').set('svc_moto_manual', { _id: 'svc_moto_manual', name: '摩托车人工精洗', category: 'moto', price: 35, duration: 25, status: 'on', sort: 7 })
  currentOpenid = 'oid_user'
  const bkMoto = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_moto_self', date: '2027-01-21', time: '08:00' } })
  assert(bkMoto.code === 0 && bkMoto.data.category === 'moto', '摩托车预约记录 category=moto（弹层展示全部摩托车服务）', JSON.stringify(bkMoto.data && { category: bkMoto.data.category, items: bkMoto.data.items }))
  currentOpenid = 'oid_staff'
  await api.main({ action: 'admin.booking.confirm', payload: { bookingId: bkMoto.data._id } })
  const stMoto = await api.main({ action: 'admin.booking.start', payload: { bookingId: bkMoto.data._id } })
  assert(stMoto.code === 0 && !coll('orders').get(stMoto.data.orderId).gateBilling, '预约生成的订单不计洗车时长（无 gateBilling）')
  // 电话沟通后改项目：删掉原项目，改做人工精洗 + 2 次自助精洗 = 65
  const finMoto = await api.main({
    action: 'admin.booking.finish',
    payload: { bookingId: bkMoto.data._id, items: [{ serviceId: 'svc_moto_manual', qty: 1 }, { serviceId: 'svc_moto_self', qty: 2 }], cashAmount: 0 },
  })
  assert(finMoto.code === 0 && finMoto.data.amount === 65 && finMoto.data.serviceName === '摩托车人工精洗 + 摩托车自助精洗×2', '完成时按分类改项目：合计 65、服务名拼接正确', JSON.stringify(finMoto).slice(0, 250))
  assert(finMoto.data.balancePaid === 65 && coll('users').get('u_user').balance === 235, '改项目后余额优先扣 65（300 → 235）', JSON.stringify([finMoto.data.balancePaid, coll('users').get('u_user').balance]))
  const oMoto = coll('orders').get(stMoto.data.orderId)
  assert(oMoto.items.length === 2 && oMoto.items[0].serviceId === 'svc_moto_manual', '订单 items 记录实际做的 2 个项目（原自助项目被替换）', JSON.stringify(oMoto.items))
  coll('orders').delete(stMoto.data.orderId)
  coll('bookings').delete(bkMoto.data._id)
  coll('services').delete('svc_moto_self')
  coll('services').delete('svc_moto_manual')
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { phone: '13800001234', balance: 0, giftBalance: 0 }))

  // 老数据（预约记录里没存 phone）：回查 users 补手机号；admin.summary 带预约计数
  const d0 = new Date()
  d0.setHours(0, 0, 0, 0)
  const p15 = (n) => String(n).padStart(2, '0')
  const dd = new Date(d0.getTime() + 8 * 3600 * 1000)
  const todayKey = `${dd.getUTCFullYear()}-${p15(dd.getUTCMonth() + 1)}-${p15(dd.getUTCDate())}`
  coll('bookings').set('b_old', { _id: 'b_old', _openid: 'oid_user', userId: 'u_user', serviceId: 'svc_self', serviceName: '自助精洗', date: todayKey, time: '15:00', status: 'confirmed', createdAt: Date.now() })
  coll('bookings').set('b_new', { _id: 'b_new', _openid: 'oid_user', userId: 'u_user', serviceId: 'svc_self', serviceName: '自助精洗', date: todayKey, time: '16:00', status: 'pending', createdAt: Date.now() })
  const abOld = await api.main({ action: 'admin.bookings', payload: { date: todayKey } })
  const oldRow = abOld.data.list.find((x) => x.id === 'b_old')
  assert(oldRow && oldRow.phone === '13800001234' && oldRow.nickName === '用户老王', '老预约没存手机号：回查 users 补齐手机号与昵称', oldRow && JSON.stringify(oldRow))
  assert(/^YY[0-9A-Z]{11}$/.test(oldRow.no || ''), '老预约没有 no：展示时补 13 位同长度预约号', oldRow.no)
  const sm = await api.main({ action: 'admin.summary', payload: {} })
  assert(sm.code === 0 && sm.data.bookings && sm.data.bookings.total === 2 && sm.data.bookings.today === 2 && sm.data.bookings.pending === 1, 'admin.summary.bookings：待服务总数/今日到店/待确认数（pending=1）', JSON.stringify(sm.data && sm.data.bookings))

  section('【15b】用户头像：user.profile 带回 avatarUrl、user.avatar.set 白名单校验')
  currentOpenid = 'oid_user'
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { avatarUrl: '' }))
  const avBad = await api.main({ action: 'user.avatar.set', payload: { avatarUrl: 'javascript:alert(1)' } })
  assert(avBad.code === 400, '头像地址非 cloud:// 或 https:// 被拒')
  const avEmpty = await api.main({ action: 'user.avatar.set', payload: { avatarUrl: '' } })
  assert(avEmpty.code === 400, '空头像地址被拒')
  const avOk = await api.main({ action: 'user.avatar.set', payload: { avatarUrl: 'cloud://env-1/avatar/1.png' } })
  assert(avOk.code === 0 && avOk.data.avatarUrl === 'cloud://env-1/avatar/1.png', '头像保存成功并返回资料')
  const profAfter = await api.main({ action: 'user.profile', payload: {} })
  assert(profAfter.code === 0 && profAfter.data.avatarUrl === 'cloud://env-1/avatar/1.png', 'user.profile 返回 avatarUrl')
  assert(coll('users').get('u_user').avatarUrl === 'cloud://env-1/avatar/1.png', '头像地址写入 users.avatarUrl')

  section('【15c】用户昵称：user.nickname.set 保存、去空白、长度校验（2027-01-01）')
  currentOpenid = 'oid_user'
  const nkEmpty = await api.main({ action: 'user.nickname.set', payload: { nickName: '   ' } })
  assert(nkEmpty.code === 400 && /不能为空/.test(nkEmpty.message || ''), '空昵称被拒（400）', nkEmpty.code + ' ' + nkEmpty.message)
  const nkLong = await api.main({ action: 'user.nickname.set', payload: { nickName: '一二三四五六七八九十一二三四五六七八九十一' } })
  assert(nkLong.code === 400 && /20/.test(nkLong.message || ''), '超过 20 个字的昵称被拒（400）', nkLong.code + ' ' + nkLong.message)
  const nkOk = await api.main({ action: 'user.nickname.set', payload: { nickName: '  车神   小王  ' } })
  assert(nkOk.code === 0 && nkOk.data.nickName === '车神 小王', '昵称保存成功：合并连续空白并去首尾空格', JSON.stringify(nkOk).slice(0, 160))
  const nkProf = await api.main({ action: 'user.profile', payload: {} })
  assert(nkProf.code === 0 && nkProf.data.nickName === '车神 小王', 'user.profile 返回新昵称', JSON.stringify(nkProf.data))
  assert(coll('users').get('u_user').nickName === '车神 小王', '昵称写入 users.nickName')
  const nkEmoji = await api.main({ action: 'user.nickname.set', payload: { nickName: '🚗'.repeat(20) } })
  assert(nkEmoji.code === 0, '20 个 emoji 昵称按码点计长度允许保存', nkEmoji.code + ' ' + nkEmoji.message)
  const nkEmojiLong = await api.main({ action: 'user.nickname.set', payload: { nickName: '🚗'.repeat(21) } })
  assert(nkEmojiLong.code === 400, '21 个 emoji 昵称被拒（按码点计 21 字）', nkEmojiLong.code + ' ' + nkEmojiLong.message)
  // 恢复原昵称，避免影响后续用例（随后 seed() 也会重置）
  await api.main({ action: 'user.nickname.set', payload: { nickName: '用户老王' } })

  section('【15d】头像上传自建 OSS：user.avatar.upload 中转 MinIO（签名请求、类型识别、大小限制、失败处理）')
  const httpMod = require('http')
  const cryptoMod = require('crypto')
  const realHttpRequest = httpMod.request
  const realOssEnv = {
    OSS_ENDPOINT: process.env.OSS_ENDPOINT,
    OSS_BUCKET: process.env.OSS_BUCKET,
    OSS_ACCESS_KEY: process.env.OSS_ACCESS_KEY,
    OSS_SECRET_KEY: process.env.OSS_SECRET_KEY,
    OSS_PUBLIC_BASE: process.env.OSS_PUBLIC_BASE,
  }
  Object.keys(realOssEnv).forEach((k) => { delete process.env[k] })
  currentOpenid = 'oid_user'
  const jpegHead = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]), Buffer.alloc(64, 7)])
  const avNoOss = await api.main({ action: 'user.avatar.upload', payload: { fileBase64: jpegHead.toString('base64') } })
  assert(avNoOss.code === 503 && /未配置/.test(avNoOss.message || ''), '未配置 OSS 环境变量时返回 503（对象存储未配置）', avNoOss.code + ' ' + avNoOss.message)

  process.env.OSS_ENDPOINT = 'http://oss.test:9000'
  process.env.OSS_BUCKET = 'tatache'
  process.env.OSS_ACCESS_KEY = 'test-ak'
  process.env.OSS_SECRET_KEY = 'test-sk'
  const ossCalls = []
  let ossStatus = 200
  httpMod.request = (options, cb) => {
    const rec = { options, chunks: [] }
    const req = {
      on(ev, fn) { if (ev === 'error') req._onerr = fn; if (ev === 'timeout') req._ontimeout = fn; return req },
      write(buf) { rec.chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(buf)) },
      destroy(err) { if (req._onerr) req._onerr(err || new Error('destroyed')) },
      end() {
        rec.body = Buffer.concat(rec.chunks)
        ossCalls.push(rec)
        process.nextTick(() => {
          const res = {
            statusCode: ossStatus,
            headers: { etag: '"etag-test"' },
            on(ev, fn) {
              if (ev === 'data') fn(Buffer.from(ossStatus >= 300 ? '<Error><Code>InternalError</Code></Error>' : ''))
              if (ev === 'end') fn()
            },
          }
          cb(res)
        })
      },
    }
    return req
  }

  const avUpOkBadB64 = await api.main({ action: 'user.avatar.upload', payload: { fileBase64: 'not-base64!!' } })
  assert(avUpOkBadB64.code === 400 && /图片数据不合法/.test(avUpOkBadB64.message || ''), '非法 base64 被拒（400）', avUpOkBadB64.code + ' ' + avUpOkBadB64.message)
  const avUpOkNotImg = await api.main({ action: 'user.avatar.upload', payload: { fileBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64') } })
  assert(avUpOkNotImg.code === 400 && /仅支持 JPG/.test(avUpOkNotImg.message || ''), '非 JPG/PNG/WEBP 文件头被拒（400，挡掉 SVG/HTML）', avUpOkNotImg.code + ' ' + avUpOkNotImg.message)
  const avUpOkEmpty = await api.main({ action: 'user.avatar.upload', payload: {} })
  assert(avUpOkEmpty.code === 400, '缺少图片数据被拒（400）', avUpOkEmpty.code + ' ' + avUpOkEmpty.message)
  const avUpOkBig = await api.main({ action: 'user.avatar.upload', payload: { fileBase64: jpegHead.toString('base64') + 'A'.repeat(1600 * 1024) } })
  assert(avUpOkBig.code === 413, '超大图片被拒（413）', avUpOkBig.code + ' ' + avUpOkBig.message)

  ossCalls.length = 0
  ossStatus = 200
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { avatarUrl: 'http://oss.test:9000/tatache/avatars/old.jpg' }))
  const avUpOk = await api.main({ action: 'user.avatar.upload', payload: { fileBase64: jpegHead.toString('base64') } })
  const avUrl = avUpOk.data.avatarUrl || ''
  assert(avUpOk.code === 0 && avUrl.indexOf('http://oss.test:9000/tatache/avatars/') === 0 && /^[0-9a-f]{12}_[0-9a-z]+\.jpg$/.test(avUrl.slice('http://oss.test:9000/tatache/avatars/'.length)), '上传成功返回自建 OSS 公网 URL（用户哈希前缀 + .jpg）', JSON.stringify(avUpOk).slice(0, 200))
  assert(coll('users').get('u_user').avatarUrl === avUpOk.data.avatarUrl, 'users.avatarUrl 写入 OSS 地址')
  const putCall = ossCalls.find((c) => c.options.method === 'PUT')
  assert(putCall && putCall.options.hostname === 'oss.test' && putCall.options.port === 9000 && putCall.options.path.indexOf('/tatache/avatars/') === 0 && /\.jpg$/.test(putCall.options.path), '向 MinIO 发起 path-style PUT（/tatache/avatars/xxx.jpg）', putCall && JSON.stringify(putCall.options.path))
  const hdrs = (putCall && putCall.options.headers) || {}
  assert(/^AWS4-HMAC-SHA256 Credential=test-ak\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=/.test(hdrs.Authorization || ''), '请求带 AWS SigV4 签名 Authorization', (hdrs.Authorization || '').slice(0, 90))
  assert(hdrs['content-type'] === 'image/jpeg' && hdrs['content-length'] === String(jpegHead.length) && hdrs['x-amz-content-sha256'] === cryptoMod.createHash('sha256').update(jpegHead).digest('hex'), 'Content-Type / Content-Length / x-amz-content-sha256 正确', JSON.stringify({ ct: hdrs['content-type'], cl: hdrs['content-length'] }))
  assert(putCall && Buffer.compare(putCall.body, jpegHead) === 0, 'PUT 请求体与图片字节一致')

  await new Promise((r) => setTimeout(r, 15))
  const delCall = ossCalls.find((c) => c.options.method === 'DELETE')
  assert(delCall && delCall.options.path === '/tatache/avatars/old.jpg', '旧头像对象异步 DELETE 清理', delCall && delCall.options.path)

  const avUpSetOss = await api.main({ action: 'user.avatar.set', payload: { avatarUrl: avUpOk.data.avatarUrl } })
  assert(avUpSetOss.code === 0, 'user.avatar.set 接受本站 OSS 头像地址', avUpSetOss.code + ' ' + avUpSetOss.message)
  const avUpSetOther = await api.main({ action: 'user.avatar.set', payload: { avatarUrl: 'http://evil.test/x.jpg' } })
  assert(avUpSetOther.code === 400, 'user.avatar.set 拒绝非本站 http 地址', avUpSetOther.code + ' ' + avUpSetOther.message)

  ossStatus = 500
  const avFail = await api.main({ action: 'user.avatar.upload', payload: { fileBase64: jpegHead.toString('base64') } })
  assert(avFail.code === 502 && /上传失败/.test(avFail.message || ''), 'OSS 返回 500 时上传失败返回 502', avFail.code + ' ' + avFail.message)

  ossStatus = 200
  const pngHead = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]), Buffer.alloc(32, 1)])
  const avPng = await api.main({ action: 'user.avatar.upload', payload: { fileBase64: 'data:image/png;base64,' + pngHead.toString('base64') } })
  assert(avPng.code === 0 && /\.png$/.test(avPng.data.avatarUrl || ''), 'PNG 按文件头识别并带 data:image 前缀也能上传', JSON.stringify(avPng).slice(0, 160))
  const putPng = ossCalls.filter((c) => c.options.method === 'PUT').pop()
  assert(putPng && putPng.options.headers['content-type'] === 'image/png', 'PNG 上传 Content-Type=image/png')

  httpMod.request = realHttpRequest
  Object.keys(realOssEnv).forEach((k) => { if (realOssEnv[k] === undefined) delete process.env[k]; else process.env[k] = realOssEnv[k] })
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { avatarUrl: 'cloud://env-1/avatar/1.png' }))

  section('【16】备份导出接口 backup.export：令牌校验、分页、增量、集合白名单、不产生审计/访问记录')
  seed()
  process.env.BACKUP_TOKEN = 'test-backup-token'
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { phone: '13800001234' }))
  coll('orders').set('o2', { _id: 'o2', _openid: 'oid_user', userId: 'u_user', serviceId: 'svc_self', price: 12, status: 'done', bayId: 'bay_1', payMethod: 'balance', createdAt: Date.now() + 1000 })
  coll('balance_logs').set('bl1', { _id: 'bl1', _openid: 'oid_user', userId: 'u_user', type: 'consume', amount: -12, title: '消费', time: Date.now() })
  coll('audit_logs').set('a1', { _id: 'a1', action: 'order.create', actorRole: 'user', ok: true, time: Date.now() })

  const bx0 = await api.main({ action: 'backup.export', payload: { collection: 'orders' } })
  assert(bx0.code === 401, '缺令牌被拒（401）', bx0.code)
  const bx1 = await api.main({ action: 'backup.export', payload: { collection: 'orders', token: 'wrong' } })
  assert(bx1.code === 401, '错误令牌被拒（401）', bx1.code)
  const bx2 = await api.main({ action: 'backup.export', payload: { collection: 'nope', token: 'test-backup-token' } })
  assert(bx2.code === 400, '不支持的集合被拒（400）', bx2.code)

  const audBefore = auditRows().length
  const bx3 = await api.main({ action: 'backup.export', payload: { collection: 'orders', token: 'test-backup-token' } })
  assert(bx3.code === 0 && bx3.data.collection === 'orders' && bx3.data.rows.length >= 2 && bx3.data.done === true, 'orders 全量导出成功', JSON.stringify({ code: bx3.code, n: bx3.data && bx3.data.rows && bx3.data.rows.length }))
  assert(bx3.data.rows.some((r) => r._id === 'o2' && r.price === 12), '导出行含订单金额字段')
  const bx4 = await api.main({ action: 'backup.export', payload: { collection: 'users', token: 'test-backup-token' } })
  assert(bx4.code === 0 && bx4.data.rows.some((r) => r._id === 'u_user' && r.phone === '13800001234'), 'users 导出含手机号等用户信息')
  const bx5 = await api.main({ action: 'backup.export', payload: { collection: 'balance_logs', token: 'test-backup-token' } })
  assert(bx5.code === 0 && bx5.data.rows.some((r) => r._id === 'bl1' && r.amount === -12), 'balance_logs 导出资金流水')
  const bx6 = await api.main({ action: 'backup.export', payload: { collection: 'audit_logs', token: 'test-backup-token' } })
  assert(bx6.code === 0 && bx6.data.rows.some((r) => r._id === 'a1'), 'audit_logs 导出审计记录')

  // 分页：limit=1 两页拉完
  const px1 = await api.main({ action: 'backup.export', payload: { collection: 'orders', token: 'test-backup-token', limit: 1, skip: 0 } })
  assert(px1.code === 0 && px1.data.rows.length === 1 && px1.data.done === false && px1.data.nextSkip === 1, '分页：limit=1 第 1 页未完成 nextSkip=1', JSON.stringify(px1.data && { n: px1.data.rows.length, done: px1.data.done, nextSkip: px1.data.nextSkip }))
  const px2 = await api.main({ action: 'backup.export', payload: { collection: 'orders', token: 'test-backup-token', limit: 1, skip: 1 } })
  assert(px2.code === 0 && px2.data.rows.length === 1 && px2.data.nextSkip === 2 && px2.data.done === false, '分页：第 2 页 nextSkip=2 仍未完成（还有下一页）', JSON.stringify(px2.data && { n: px2.data.rows.length, done: px2.data.done, nextSkip: px2.data.nextSkip }))

  // 增量：since 之后只返回更新的
  const since = Date.now() + 500
  const inc = await api.main({ action: 'backup.export', payload: { collection: 'orders', token: 'test-backup-token', since } })
  assert(inc.code === 0 && inc.data.rows.length === 1 && inc.data.rows[0]._id === 'o2', '增量导出：只返回 since 之后的新数据', JSON.stringify({ n: inc.data && inc.data.rows && inc.data.rows.length }))

  // 备份接口不写审计、不算访问
  assert(auditRows().length === audBefore, 'backup.export 不产生审计记录')
  assert(!Array.from(coll('device_usage').values()).some((u) => u._id === 'u_'), 'backup.export 不计入用户访问统计')
  const dauRow = Array.from(coll('dau_daily').values())[0]
  assert(!dauRow || dauRow.calls === 0, 'backup.export 不写入 DAU 调用数', dauRow && dauRow.calls)

  delete process.env.BACKUP_TOKEN
  const bUnconf = await api.main({ action: 'backup.export', payload: { collection: 'orders', token: 'x' } })
  assert(bUnconf.code === 503, '云端未配置 BACKUP_TOKEN 时返回 503（接口未启用）', bUnconf.code)

  section('【16b】HTTP 网关事件体兼容（event.body 字符串 + httpMethod）')
  seed()
  process.env.BACKUP_TOKEN = 'test-backup-token'
  const gwRes = await api.main({ httpMethod: 'POST', path: '/jitubackup', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'backup.export', payload: { collection: 'orders', token: 'test-backup-token', ping: true } }), isBase64Encoded: false })
  assert(gwRes.code === 0 && gwRes.data.service === 'backup.export' && Array.isArray(gwRes.data.collections), 'HTTP 网关事件体（event.body 字符串）可解包调用 backup.export', JSON.stringify(gwRes).slice(0, 160))
  const gwBad = await api.main({ httpMethod: 'POST', path: '/jitubackup', body: '{not json', isBase64Encoded: false })
  assert(gwBad.code === 400 && /JSON/.test(gwBad.message || ''), 'HTTP 网关请求体不是合法 JSON 时返回 400', gwBad.code + ' ' + gwBad.message)
  const gwB64 = await api.main({ httpMethod: 'POST', path: '/jitubackup', body: Buffer.from(JSON.stringify({ action: 'backup.export', payload: { collection: 'orders', token: 'test-backup-token', ping: true } })).toString('base64'), isBase64Encoded: true })
  assert(gwB64.code === 0 && gwB64.data.service === 'backup.export', 'base64 编码的 HTTP 网关事件体也能解包')
  delete process.env.BACKUP_TOKEN

  section('【17】服务管理 CRUD、软删除标记与备份白名单')
  seed()
  currentOpenid = 'oid_staff'
  const svcListStaff = await api.main({ action: 'admin.service.list', payload: {} })
  assert(svcListStaff.code === 0 && svcListStaff.data.list.length >= 2, '店员可查看服务列表')
  const svcDenySave = await api.main({ action: 'admin.service.save', payload: { name: '越权服务', price: 10 } })
  const svcDenyDel = await api.main({ action: 'admin.service.delete', payload: { id: 'svc_self' } })
  assert(svcDenySave.code === 403 && svcDenyDel.code === 403, '店员不能新增/删除服务')

  currentOpenid = 'oid_owner'
  const svcCreated = await api.main({ action: 'admin.service.save', payload: {
    name: '轮胎深度养护', price: 58.5, unit: '次', duration: 30, desc: '轮胎清洁 + 上光',
    category: 'addon', features: ['轮胎清洁', '轮胎上光'], tags: ['推荐'], status: 'on', sort: 9,
  } })
  assert(svcCreated.code === 0 && svcCreated.data.created && /^svc_[0-9a-z_]+$/.test(svcCreated.data.id), '店主新增服务自动生成唯一 id', JSON.stringify(svcCreated))
  const newSvcId = svcCreated.data.id
  const svcDoc = coll('services').get(newSvcId)
  assert(svcDoc && svcDoc.price === 58.5 && svcDoc.desc === '轮胎清洁 + 上光' && svcDoc.tags[0] === '推荐', '服务名称/价格/注释/标签正确落库')
  const cat1 = await api.main({ action: 'catalog.get', payload: {} })
  assert(cat1.data.services.some((s) => s._id === newSvcId), '新增服务在前端目录可见')

  const svcEdited = await api.main({ action: 'admin.service.save', payload: {
    id: newSvcId, name: '轮胎养护升级', price: 66, unit: '次', duration: 35, desc: '升级配方',
    category: 'addon', features: ['轮胎清洁'], tags: [], status: 'on', sort: 3,
  } })
  assert(svcEdited.code === 0 && !svcEdited.data.created && coll('services').get(newSvcId).price === 66, '编辑服务更新名称/价格/注释')

  const svcRich = await api.main({ action: 'admin.service.save', payload: {
    id: newSvcId, name: '轮胎养护升级', price: 66, unit: '次', duration: 35,
    desc: '升级配方',
    descBlocks: [
      { type: 'text', text: '含轮胎深度清洁与养护' },
      { type: 'image', url: 'cloud://jingjie-prod.1234/service-desc/tire.jpg' },
      { type: 'image', url: 'http://evil.example.com/a.png' },
    ],
    category: 'addon', features: ['轮胎清洁'], tags: [], status: 'on', sort: 3,
  } })
  assert(svcRich.code === 0 && coll('services').get(newSvcId).descBlocks.length === 2, '服务说明图文块落库并过滤非法图片地址', JSON.stringify(coll('services').get(newSvcId).descBlocks))
  assert(coll('services').get(newSvcId).desc === '含轮胎深度清洁与养护', 'desc 摘要由文字块自动生成')
  const catRich = await api.main({ action: 'catalog.get', payload: {} })
  assert(catRich.data.services.find((s) => s._id === newSvcId).descBlocks.length === 2, '图文说明随 catalog.get 下发客户端')
  const svcOff = await api.main({ action: 'admin.service.save', payload: {
    id: newSvcId, name: '轮胎养护升级', price: 66, unit: '次', duration: 35,
    category: 'addon', features: ['轮胎清洁'], tags: [], status: 'off', sort: 3,
  } })
  assert(svcOff.code === 0 && coll('services').get(newSvcId).descBlocks.length === 2, '仅上下架不丢失已保存的图文说明')

  const svcDel = await api.main({ action: 'admin.service.delete', payload: { id: newSvcId } })
  assert(svcDel.code === 0 && svcDel.data.deleted === true, '软删除服务返回 deleted=true')
  assert(coll('services').get(newSvcId) && coll('services').get(newSvcId).deleted === true, '软删除不删除服务数据，仅打 deleted 标记')
  const cat2 = await api.main({ action: 'catalog.get', payload: {} })
  assert(!cat2.data.services.some((s) => s._id === newSvcId), '被标记删除的服务前端目录不展示')
  currentOpenid = 'oid_user'
  coll('users').get('u_user').phone = '13800000000'
  const svcOrder = await api.main({ action: 'order.create', payload: { serviceId: newSvcId, bayId: 'bay_1', payMethod: 'balance' } })
  const svcBook = await api.main({ action: 'booking.create', payload: { serviceId: newSvcId, date: '2026-12-28', time: '08:00', carNo: '苏A12345' } })
  assert(svcOrder.code === 404 && svcBook.code === 404, '被标记删除的服务无法下单或预约', JSON.stringify({ order: svcOrder, book: svcBook }))
  currentOpenid = 'oid_owner'

  const svcRestore = await api.main({ action: 'admin.service.delete', payload: { id: newSvcId, restore: true } })
  assert(svcRestore.code === 0 && svcRestore.data.deleted === false, '服务可恢复上架')
  const cat3 = await api.main({ action: 'catalog.get', payload: {} })
  assert(cat3.data.services.some((s) => s._id === newSvcId), '恢复后前端目录重新可见')

  process.env.BACKUP_TOKEN = 'test-backup-token'
  const svcPing = await api.main({ action: 'backup.export', payload: { ping: true, token: 'test-backup-token' } })
  assert(svcPing.code === 0 && svcPing.data.collections.includes('services'), '备份白名单包含 services')
  const svcBx = await api.main({ action: 'backup.export', payload: { collection: 'services', token: 'test-backup-token' } })
  assert(svcBx.code === 0 && svcBx.data.rows.some((r) => r._id === newSvcId), 'backup.export 可导出 services 集合')
  delete process.env.BACKUP_TOKEN

  /* ========== 【18】门店信息（店主可改首页门店卡内容） ========== */
  section('【18】门店信息：店员只读、店主可改、白名单字段、首页 catalog 同步')
  coll('settings').set('shop', { _id: 'shop', name: '塔塔车', branch: '测试分店', hours: '08:00 - 21:00', address: '旧地址', phone: '13400000000', notice: '旧公告', bays: 3 })

  // 店员可读、不可写
  currentOpenid = 'oid_staff'
  const shopGetStaff = await api.main({ action: 'admin.shop.get', payload: {} })
  assert(shopGetStaff.code === 0 && shopGetStaff.data.shop.name === '塔塔车', '店员可读取门店信息')
  const shopSaveStaff = await api.main({ action: 'admin.shop.save', payload: { name: '店员改名', hours: '09:00 - 20:00' } })
  assert(shopSaveStaff.code === 403, '店员不能修改门店信息')

  // 普通用户不可读
  currentOpenid = 'oid_user'
  const shopGetUser = await api.main({ action: 'admin.shop.get', payload: {} })
  assert(shopGetUser.code === 403, '普通用户不能读取管理端门店信息')

  // 店主可写
  currentOpenid = 'oid_owner'
  const shopSaveOwner = await api.main({ action: 'admin.shop.save', payload: {
    name: '塔塔车（新店）', branch: '城西店', hours: '09:00 - 22:00',
    address: '上海市浦东新区某某路 1 号', phone: '13811112222', notice: '今日全场 8 折',
    ticker: '本店 24 小时营业 · 充值满 200 送 20', feeText: '前10分钟5元，超过10分钟0.5元每分钟计费',
    latitude: 31.23, longitude: 121.47, locationName: '塔塔车（城西店）',
  } })
  assert(shopSaveOwner.code === 0 && shopSaveOwner.data.shop.name === '塔塔车（新店）', '店主可修改门店信息')
  assert(shopSaveOwner.code === 0 && shopSaveOwner.data.shop._id === undefined, '保存结果不带 _id（云端 set 带 _id 会报服务异常）')
  const shopDoc = coll('settings').get('shop')
  assert(shopDoc.name === '塔塔车（新店）' && shopDoc.branch === '城西店' && shopDoc.hours === '09:00 - 22:00', '门店名称/分店/营业时间正确落库')
  assert(shopDoc.address === '上海市浦东新区某某路 1 号' && shopDoc.phone === '13811112222' && shopDoc.notice === '今日全场 8 折', '地址/电话/公告正确落库')
  assert(shopDoc.latitude === 31.23 && shopDoc.longitude === 121.47, '经纬度正确落库')
  assert(shopDoc.locationName === '塔塔车（城西店）', '门店位置名称（地图选点）正确落库')
  assert(shopDoc.ticker === '本店 24 小时营业 · 充值满 200 送 20', '首页滚动公告正确落库')
  assert(shopDoc.feeText === '前10分钟5元，超过10分钟0.5元每分钟计费', '首页收费标准正确落库')
  assert(shopDoc.bays === 3, '未在表单内的旧字段（工位数）保留不被覆盖')

  // 首页目录同步返回新门店信息
  const catShop = await api.main({ action: 'catalog.get', payload: {} })
  assert(catShop.code === 0 && catShop.data.shop.name === '塔塔车（新店）' && catShop.data.shop.hours === '09:00 - 22:00', 'catalog.get 返回首页门店卡的新内容')

  // 非法名称被拒
  const shopBad = await api.main({ action: 'admin.shop.save', payload: { name: 'X' } })
  assert(shopBad.code === 400, '门店名称过短（<2 字）被拒')

  // 经纬度留空可为 null
  const shopClear = await api.main({ action: 'admin.shop.save', payload: { name: '塔塔车（新店）', latitude: '', longitude: '' } })
  assert(shopClear.code === 0 && coll('settings').get('shop').latitude === null && coll('settings').get('shop').longitude === null, '经纬度留空写为 null')

  /* ========== 【19】充值档位（2026-12-29：店主在「门店管理 → 充值管理」设置固定金额 + 赠送） ========== */
  section('【19】充值档位：用户端读取、店主保存、店员/用户无权改、非法档位被拒')
  currentOpenid = 'oid_user'
  const rpDefault = await api.main({ action: 'recharge.plans', payload: {} })
  assert(rpDefault.code === 0 && rpDefault.data.plans.length === 6 && rpDefault.data.plans[3].amount === 500 && rpDefault.data.plans[3].gift === 80, '未配置时返回默认 6 档（500 送 80）', JSON.stringify(rpDefault.data))

  currentOpenid = 'oid_staff'
  const rpStaffSave = await api.main({ action: 'admin.recharge.plans.save', payload: { plans: [{ amount: 100, gift: 10 }] } })
  assert(rpStaffSave.code === 403, '店员不能修改充值档位（403 仅店主）', rpStaffSave.code)
  currentOpenid = 'oid_user'
  const rpUserSave = await api.main({ action: 'admin.recharge.plans.save', payload: { plans: [{ amount: 100, gift: 10 }] } })
  assert(rpUserSave.code === 403, '普通用户不能修改充值档位（403）', rpUserSave.code)

  currentOpenid = 'oid_owner'
  const rpSave = await api.main({ action: 'admin.recharge.plans.save', payload: { plans: [{ amount: 200, gift: 20 }, { amount: 100, gift: 0 }, { amount: 500, gift: 88 }] } })
  assert(rpSave.code === 0 && rpSave.data.plans.length === 3 && rpSave.data.plans[0].amount === 100 && rpSave.data.plans[1].gift === 20 && rpSave.data.plans[2].gift === 88, '店主保存充值档位成功并按金额升序返回', JSON.stringify(rpSave.data))
  assert(coll('settings').get('recharge_plans').plans.length === 3, '档位写入 settings.recharge_plans')

  const rpGet = await api.main({ action: 'recharge.plans', payload: {} })
  assert(rpGet.code === 0 && rpGet.data.plans.length === 3 && rpGet.data.plans[2].amount === 500 && rpGet.data.plans[2].gift === 88, '用户端读到新档位（充值页按此展示固定金额）', JSON.stringify(rpGet.data))
  const rpAdminGet = await api.main({ action: 'admin.recharge.plans', payload: {} })
  assert(rpAdminGet.code === 0 && rpAdminGet.data.plans.length === 3, '管理端读到新档位')

  // 2026-12-29 晚：金额/赠送/档数全部由店主自定义，去掉所有区间与重复限制
  const rpFree = await api.main({ action: 'admin.recharge.plans.save', payload: { plans: [{ amount: 5, gift: 0 }, { amount: 100, gift: 200 }, { amount: 100, gift: 10 }, { amount: 8888, gift: 999 }] } })
  assert(rpFree.code === 0 && rpFree.data.plans.length === 4 && rpFree.data.plans[0].amount === 5 && rpFree.data.plans[3].amount === 8888, '自定义：小额、赠送超本金、重复金额、大额档位均允许', JSON.stringify(rpFree.data))
  const rpZero = await api.main({ action: 'admin.recharge.plans.save', payload: { plans: [{ amount: 0, gift: 0 }] } })
  assert(rpZero.code === 400, '充值金额为 0 被拒（400）', rpZero.code + ' ' + rpZero.message)
  const rpNeg = await api.main({ action: 'admin.recharge.plans.save', payload: { plans: [{ amount: 100, gift: -1 }] } })
  assert(rpNeg.code === 400, '赠送金额为负被拒（400）', rpNeg.code + ' ' + rpNeg.message)
  const rpEmpty = await api.main({ action: 'admin.recharge.plans.save', payload: { plans: [] } })
  assert(rpEmpty.code === 400, '一个档位都不留被拒（400）', rpEmpty.code)
  // 恢复 3 档，避免影响后续用例
  await api.main({ action: 'admin.recharge.plans.save', payload: { plans: [{ amount: 200, gift: 20 }, { amount: 100, gift: 0 }, { amount: 500, gift: 88 }] } })
  assert(coll('settings').get('recharge_plans').plans.length === 3, '非法档位不覆盖已保存配置')

  /* ========== 【20】门店手动开门（2026-12-29：工位管理「开门」按钮，店主/店员控制门禁，不计费） ========== */
  section('【20】门店手动开门：只下发门禁、不计费不占工位、用户不可调、停用不开、3 秒防连点')
  coll('bays').set('bay_1', { _id: 'bay_1', name: '1号工位', status: 'idle', sort: 1, gateId: '1', occupiedBy: null, orderId: null, startedAt: null })
  coll('bays').set('bay_2', { _id: 'bay_2', name: '2号工位', status: 'busy', sort: 2, gateId: '2', occupiedBy: 'u_user', orderId: 'o_gate_busy', startedAt: Date.now() - 60000 })
  coll('bays').set('bay_3', { _id: 'bay_3', name: '3号工位', status: 'disabled', sort: 3, gateId: '3' })
  coll('orders').set('o_gate_busy', { _id: 'o_gate_busy', no: 'JJ900', _openid: 'oid_user', userId: 'u_user', serviceId: 'svc_self', serviceName: '自助洗车', price: 5, status: 'in_progress', gateBilling: true, bayId: 'bay_2', createdAt: Date.now() - 60000 })
  const uBalBeforeOpen = JSON.parse(JSON.stringify(coll('users').get('u_user')))
  const mOrderCountBefore = coll('orders').size
  const mLogsBefore = coll('door_logs').size
  gateCalls = []

  currentOpenid = 'oid_user'
  const mOpenDenied = await api.main({ action: 'admin.bay.open', payload: { bayId: 'bay_1' } })
  assert(mOpenDenied.code === 403, '普通用户不能调用门店手动开门（403）', mOpenDenied.code)
  assert(gateCalls.length === 0, '被拒时不向门禁发指令')

  currentOpenid = 'oid_staff'
  const mOpenIdle = await api.main({ action: 'admin.bay.open', payload: { bayId: 'bay_1' } })
  assert(mOpenIdle.code === 0 && mOpenIdle.data.opened === true && mOpenIdle.data.manual === true && mOpenIdle.data.gateId === '1', '空闲工位手动开门成功，按 gateId 下发', JSON.stringify(mOpenIdle))
  assert(gateCalls.length === 1 && /\/api\/door\/open$/.test(gateCalls[0].url), '走门禁桥接 /api/door/open', gateCalls.length)
  const mBody = JSON.parse(gateCalls[0].opts.body)
  assert(mBody.gate === '1' && mBody.action === 'open' && mBody.source === 'admin' && !!mBody.reqId, '下发 payload：gate=1 / source=admin / 带 reqId', gateCalls[0].opts.body)
  const b1After = coll('bays').get('bay_1')
  assert(b1After.status === 'idle' && !b1After.occupiedBy && !b1After.orderId, '手动开门不占工位、不建订单')
  assert(coll('orders').size === mOrderCountBefore, '不产生新订单')
  const uAfterOpen = coll('users').get('u_user')
  assert(uAfterOpen.balance === uBalBeforeOpen.balance && uAfterOpen.giftBalance === uBalBeforeOpen.giftBalance, '不计费：不动任何人余额', JSON.stringify([uAfterOpen.balance, uAfterOpen.giftBalance]))
  assert(coll('door_logs').size === mLogsBefore + 1, '写 1 条 door_logs')
  const mLogs = Array.from(coll('door_logs').values()).filter((x) => x.mode === 'manual')
  assert(mLogs.length === 1 && mLogs[0].ok === true && mLogs[0].source === 'admin' && mLogs[0].gateId === '1' && mLogs[0].timeFee === 0, 'door_logs：mode=manual / source=admin / timeFee=0', JSON.stringify(mLogs[0]))

  // 使用中的工位也能开门，且不动计时与占用
  const b2Before = JSON.parse(JSON.stringify(coll('bays').get('bay_2')))
  currentOpenid = 'oid_owner'
  const mOpenBusy = await api.main({ action: 'admin.bay.open', payload: { bayId: 'bay_2' } })
  assert(mOpenBusy.code === 0 && mOpenBusy.data.opened === true, '使用中的工位店主也能手动开门', JSON.stringify(mOpenBusy))
  const b2After = coll('bays').get('bay_2')
  assert(b2After.status === 'busy' && b2After.startedAt === b2Before.startedAt && b2After.occupiedBy === b2Before.occupiedBy && b2After.orderId === b2Before.orderId, '开门不改工位状态/占用，不动 startedAt（计时照旧）')

  // 3 秒防连点
  currentOpenid = 'oid_owner'
  const mOpenFast = await api.main({ action: 'admin.bay.open', payload: { bayId: 'bay_1' } })
  assert(mOpenFast.code === 429, '3 秒内同工位重复点开门被拦（429）', mOpenFast.code + ' ' + mOpenFast.message)

  // 停用的工位不能开门
  const mOpenDisabled = await api.main({ action: 'admin.bay.open', payload: { bayId: 'bay_3' } })
  assert(mOpenDisabled.code === 400 && /停用/.test(mOpenDisabled.message || ''), '已停用的工位不能开门（400）', mOpenDisabled.code + ' ' + mOpenDisabled.message)

  // 桥接失败：502、不写 lastManualOpenAt、记失败日志
  gateFetchFail = true
  coll('bays').set('bay_4', { _id: 'bay_4', name: '4号工位', status: 'idle', gateId: '4' })
  const mOpenFail = await api.main({ action: 'admin.bay.open', payload: { bayId: 'bay_4' } })
  assert(mOpenFail.code === 502, '门禁下发失败返回 502', mOpenFail.code)
  assert(!coll('bays').get('bay_4').lastManualOpenAt, '下发失败不写 lastManualOpenAt（可立即重试）')
  const mFailLogs = Array.from(coll('door_logs').values()).filter((x) => x.mode === 'manual' && x.ok === false)
  assert(mFailLogs.length === 1 && mFailLogs[0].bayId === 'bay_4', '失败也写 door_logs（ok=false）', mFailLogs.length)
  gateFetchFail = false

  // 审计：接口调用记 audit_logs（按角色），业务留痕记 admin_logs（带工位与门号）
  const mAudits = auditRows().filter((r) => r.action === 'admin.bay.open' && r.ok === true)
  assert(mAudits.length === 2 && mAudits.some((r) => r.actorRole === 'staff') && mAudits.some((r) => r.actorRole === 'owner'), 'admin.bay.open 记入审计，店员/店主角色分别标记', JSON.stringify(mAudits.map((r) => r.actorRole)))
  const mOps = Array.from(coll('admin_logs').values()).filter((r) => r.action === 'bay.open')
  assert(mOps.length === 2 && mOps.some((r) => /1号工位/.test(r.detail) && /不计费/.test(r.detail)), 'admin_logs 记 bay.open（工位名 + 不计费 + 门号）', JSON.stringify(mOps.map((r) => r.detail)))

  /* ========== 【21】云函数版本探针 + 多服务项目预约（2026-12-29 晚：左分类 + 右加号） ========== */
  section('【21】sys.version 版本探针、admin.booking.cancel 路由、一次预约多服务并汇总金额')
  seed()
  currentOpenid = 'oid_user'
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { phone: '13800001234' }))
  const ver = await api.main({ action: 'sys.version', payload: {} })
  assert(ver.code === 0 && ver.data.version === '20270101.2' && ver.data.routes >= 60, 'sys.version 返回线上云函数版本与路由数', JSON.stringify(ver.data))
  const cancelRoute = await api.main({ action: 'admin.booking.cancel', payload: { bookingId: 'no_such' } })
  assert(cancelRoute.code === 403, 'admin.booking.cancel 路由存在（普通用户 403，而非未知接口）', cancelRoute.code + ' ' + cancelRoute.message)
  const rpSaveRoute = await api.main({ action: 'admin.recharge.plans.save', payload: { plans: [{ amount: 100, gift: 10 }] } })
  assert(rpSaveRoute.code === 403, 'admin.recharge.plans.save 路由存在（普通用户 403，而非未知接口）', rpSaveRoute.code + ' ' + rpSaveRoute.message)
  const bayOpenRoute = await api.main({ action: 'admin.bay.open', payload: { bayId: 'bay_1' } })
  assert(bayOpenRoute.code === 403, 'admin.bay.open 路由存在（普通用户 403，而非未知接口）', bayOpenRoute.code + ' ' + bayOpenRoute.message)

  const pSelf = coll('services').get('svc_self')
  const pManual = coll('services').get('svc_manual_basic')
  const multiBk = await api.main({
    action: 'booking.create',
    payload: {
      items: [{ serviceId: 'svc_self', qty: 2 }, { serviceId: 'svc_manual_basic', qty: 1 }],
      date: '2027-02-10',
      time: '08:00',
      carNo: '苏A12345',
    },
  })
  const expectAmount = Math.round((Number(pSelf.price) * 2 + Number(pManual.price)) * 100) / 100
  assert(multiBk.code === 0 && multiBk.data.items.length === 2 && multiBk.data.amount === expectAmount, '一次提交多个服务，按单价×数量汇总金额', JSON.stringify(multiBk.data && { amount: multiBk.data.amount, items: multiBk.data.items }))
  assert(multiBk.data.duration === Number(pSelf.duration) * 2 + Number(pManual.duration), '汇总总时长')
  assert(/×2/.test(multiBk.data.serviceName) && /\+/.test(multiBk.data.serviceName), 'serviceName 拼接多项并标数量', multiBk.data.serviceName)
  assert(multiBk.data.status === 'pending', '提交后为待门店确认（店主端可见待确认提示）')
  currentOpenid = 'oid_owner'
  const adminBk = await api.main({ action: 'admin.bookings', payload: { status: 'pending' } })
  assert(adminBk.code === 0 && adminBk.data.list.some((b) => b._id === multiBk.data._id), '店主端预约管理能查到该多服务预约单')
  const bkCancel = await api.main({ action: 'admin.booking.cancel', payload: { bookingId: multiBk.data._id } })
  assert(bkCancel.code === 0 && bkCancel.data.status === 'shop_cancelled', '店主取消该预约 → 门店已取消', JSON.stringify(bkCancel))
  currentOpenid = 'oid_user'
  const bkEmpty = await api.main({ action: 'booking.create', payload: { items: [], date: '2027-02-10', time: '12:00' } })
  assert(bkEmpty.code === 400, '未添加任何服务项目被拒（400）', bkEmpty.code + ' ' + bkEmpty.message)

  section('【22】人工服务订单：店员可在管理端代完成（用户到店后由门店开门/核销）')
  seed()
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { phone: '13800001234', balance: 100, giftBalance: 0 }))
  currentOpenid = 'oid_user'
  const manualOrder = await api.main({ action: 'order.create', payload: { serviceId: 'svc_manual_basic', bayId: 'bay_1', carNo: '苏A12345', payMethod: 'balance' } })
  assert(manualOrder.code === 0 && manualOrder.data.status === 'paid' && !manualOrder.data.gateBilling, '人工服务下单成功：paid 待开始、非自助单（gateBilling 空）', JSON.stringify(manualOrder.data && { status: manualOrder.data.status, gateBilling: manualOrder.data.gateBilling }))
  // 用户不能自己扫码开人工服务单的门
  const selfScan = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(selfScan.data.canOpen === false && selfScan.data.reason === 'not_gate', '人工服务订单不能自己扫码开门（reason=not_gate）', JSON.stringify(selfScan.data))
  // 别的普通用户不能代完成
  currentOpenid = 'oid_other'
  const otherFinish = await api.main({ action: 'order.finish', payload: { orderId: manualOrder.data._id } })
  assert(otherFinish.code === 403, '普通用户不能完成别人的订单（403）', otherFinish.code)
  // 店员可在管理端代完成（人工服务：到店后由门店核销）
  currentOpenid = 'oid_staff'
  const staffFinish = await api.main({ action: 'order.finish', payload: { orderId: manualOrder.data._id } })
  assert(staffFinish.code === 0 && staffFinish.data.status === 'done', '店员可在管理端代完成人工服务订单（order.finish 放行 staff）', JSON.stringify(staffFinish))
  assert(coll('orders').get(manualOrder.data._id).status === 'done' && coll('bays').get('bay_1').status === 'idle', '代完成后订单 done、工位释放')
  const finishAudit = auditRows().filter((r) => r.action === 'order.finish')
  assert(finishAudit.length >= 1, '店员代完成写审计 order.finish', finishAudit.length)
  currentOpenid = 'oid_user'

  section('【23】营业额查询 admin.revenue + 预约状态计数 counts（2026-12-30）')
  seed()
  currentOpenid = 'oid_user'
  const revDeny = await api.main({ action: 'admin.revenue', payload: {} })
  assert(revDeny.code === 403, '普通用户不能查营业额（403）', revDeny.code)
  currentOpenid = 'oid_staff'
  const rev0 = await api.main({ action: 'admin.revenue', payload: {} })
  assert(rev0.code === 0 && rev0.data.days === 30 && rev0.data.summary.orderCount === 1 && rev0.data.summary.revenue === 12, 'admin.revenue 默认近 30 天：1 单 12 元', JSON.stringify(rev0.data && rev0.data.summary))
  const todayK = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
  const revToday = await api.main({ action: 'admin.revenue', payload: { start: todayK, end: todayK } })
  assert(revToday.code === 0 && revToday.data.days === 1 && revToday.data.summary.orderCount === 1 && revToday.data.list.length === 1, '按单日查询：days=1、返回 1 单明细', JSON.stringify(revToday.data && { days: revToday.data.days, n: revToday.data.list && revToday.data.list.length }))
  const kOff = (delta) => new Date(Date.now() + 8 * 3600000 + delta * 86400000).toISOString().slice(0, 10)
  coll('orders').set('o_old', { _id: 'o_old', userId: 'u_user', serviceName: '人工普洗', price: 50, status: 'done', payMethod: 'balance', createdAt: Date.now() - 40 * 86400000 })
  coll('orders').set('o_ref', { _id: 'o_ref', userId: 'u_user', serviceName: '自助精洗', price: 30, status: 'done', payMethod: 'balance', refunded: true, refundAmount: 30, createdAt: Date.now() - 10 * 86400000 })
  coll('orders').set('o_cancel', { _id: 'o_cancel', userId: 'u_user', serviceName: '自助精洗', price: 99, status: 'cancelled', payMethod: 'balance', createdAt: Date.now() - 12 * 3600000 })
  const rev60 = await api.main({ action: 'admin.revenue', payload: { start: kOff(-59), end: todayK } })
  const s60 = (rev60.data && rev60.data.summary) || {}
  assert(rev60.code === 0 && s60.orderCount === 3 && s60.revenue === 92 && s60.refundCount === 1 && s60.refundAmount === 30 && s60.netRevenue === 62 && s60.avgTicket === 30.67 && s60.cancelledCount === 1, '60 天汇总：有效 3 单 92 元、退款 30、净额 62、客单 30.67、取消 1', JSON.stringify(s60))
  assert(rev60.data.list.length === 3 && rev60.data.list.every((o) => o.nickName && o.serviceName && typeof o.price === 'number'), '明细带用户昵称/服务名/金额', JSON.stringify(rev60.data.list && rev60.data.list[0]))
  assert(!rev60.data.list.some((o) => o.id === 'o_cancel'), '取消单不出现在明细与营业额里')
  const revLong = await api.main({ action: 'admin.revenue', payload: { start: '2025-01-01', end: '2026-12-31' } })
  assert(revLong.code === 400 && /1 年/.test(revLong.message || ''), '区间超过 1 年（366 天）被拒（400）', revLong.code + ' ' + revLong.message)
  const revRev = await api.main({ action: 'admin.revenue', payload: { start: todayK, end: '2026-01-01' } })
  assert(revRev.code === 400 && /不能晚于/.test(revRev.message || ''), '开始日期晚于结束日期被拒（400）', revRev.code + ' ' + revRev.message)
  const revBad = await api.main({ action: 'admin.revenue', payload: { start: '2026-02-30', end: todayK } })
  assert(revBad.code === 400, '不存在的日期（2026-02-30）被拒（400）', revBad.code)

  // 预约状态计数：确认后待处理总数不变（不能第一步就清零），开始/完成逐步流转
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { phone: '13800001234' }))
  currentOpenid = 'oid_user'
  const bkCnt = await api.main({ action: 'booking.create', payload: { items: [{ serviceId: 'svc_self', qty: 1 }], date: '2027-06-01', time: '08:00' } })
  assert(bkCnt.code === 0, '创建计数测试预约成功', JSON.stringify(bkCnt))
  currentOpenid = 'oid_staff'
  const cnt0 = await api.main({ action: 'admin.bookings', payload: {} })
  assert(cnt0.code === 0 && cnt0.data.counts.pending === 1 && cnt0.data.counts.confirmed === 0 && cnt0.data.counts.serving === 0 && cnt0.data.counts.active === 1, '预约计数：待确认 1、active 1', JSON.stringify(cnt0.data && cnt0.data.counts))
  await api.main({ action: 'admin.booking.confirm', payload: { bookingId: bkCnt.data._id } })
  const cnt1 = await api.main({ action: 'admin.bookings', payload: {} })
  assert(cnt1.data.counts.pending === 0 && cnt1.data.counts.confirmed === 1 && cnt1.data.counts.active === 1, '确认后：待确认 0、已确认 1，待处理总数仍为 1', JSON.stringify(cnt1.data && cnt1.data.counts))
  await api.main({ action: 'admin.booking.start', payload: { bookingId: bkCnt.data._id } })
  const cnt2 = await api.main({ action: 'admin.bookings', payload: {} })
  assert(cnt2.data.counts.confirmed === 0 && cnt2.data.counts.serving === 1 && cnt2.data.counts.active === 1, '开始后：进行中 1，待处理总数仍为 1', JSON.stringify(cnt2.data && cnt2.data.counts))
  const sm2 = await api.main({ action: 'admin.summary', payload: {} })
  assert(sm2.code === 0 && sm2.data.bookings.active === 1 && sm2.data.bookings.serving === 1, 'admin.summary.bookings：active=1、serving=1（首页角标不再在确认时清零）', JSON.stringify(sm2.data && sm2.data.bookings))
  // 另一条预约门店取消 → 计入已取消计数，不占待处理总数
  coll('users').set('u_other', { _id: 'u_other', _openid: 'oid_other', nickName: '其他用户', role: '', phone: '13800002222', balance: 0, createdAt: Date.now() })
  currentOpenid = 'oid_other'
  const bk2 = await api.main({ action: 'booking.create', payload: { items: [{ serviceId: 'svc_self', qty: 1 }], date: '2027-06-02', time: '08:00' } })
  assert(bk2.code === 0, '另一用户创建预约成功（用于取消计数）', JSON.stringify(bk2))
  currentOpenid = 'oid_staff'
  await api.main({ action: 'admin.booking.cancel', payload: { bookingId: bk2.data._id } })
  const cnt3 = await api.main({ action: 'admin.bookings', payload: {} })
  assert(cnt3.data.counts.cancelled === 1 && cnt3.data.counts.active === 1, '门店取消 1 条：cancelled=1 且不计入 active', JSON.stringify(cnt3.data && cnt3.data.counts))
  const cancelTab = await api.main({ action: 'admin.bookings', payload: { status: 'cancelled' } })
  assert(cancelTab.data.total === 1 && cancelTab.data.list[0].status === 'shop_cancelled', '「已取消」筛选包含门店取消 shop_cancelled')
  // 完成预约 → 进行中 -1、已完成 +1、active 归 0
  currentOpenid = 'oid_owner'
  const finBk = await api.main({ action: 'admin.booking.finish', payload: { bookingId: bkCnt.data._id, items: [{ serviceId: 'svc_self', qty: 1 }], cashAmount: 0 } })
  assert(finBk.code === 0 && finBk.data.status === 'done', '预约完成成功（余额扣 12）', JSON.stringify(finBk))
  const cnt4 = await api.main({ action: 'admin.bookings', payload: {} })
  assert(cnt4.data.counts.serving === 0 && cnt4.data.counts.done === 1 && cnt4.data.counts.active === 0, '完成后：进行中 0、已完成 1、待处理总数 0', JSON.stringify(cnt4.data && cnt4.data.counts))

  section('【24】预约服务单只读 + 完成支持自定义项目 / 订单完成按项目结算（2026-12-30 晚）')
  seed()
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { phone: '13800001234', balance: 100, giftBalance: 0 }))
  currentOpenid = 'oid_user'
  const bkR = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: '2027-04-01', time: '08:00' } })
  assert(bkR.code === 0, '创建只读测试预约成功', bkR.code + ' ' + bkR.message)
  currentOpenid = 'oid_staff'
  await api.main({ action: 'admin.booking.confirm', payload: { bookingId: bkR.data._id } })
  const stR = await api.main({ action: 'admin.booking.start', payload: { bookingId: bkR.data._id } })
  assert(stR.code === 0 && stR.data.orderId, '开始服务生成预约订单', JSON.stringify(stR).slice(0, 160))
  // 用户端只读：不能完成 / 不能取消（订单 + 预约都不可）
  currentOpenid = 'oid_user'
  const uFin = await api.main({ action: 'order.finish', payload: { orderId: stR.data.orderId } })
  assert(uFin.code === 409 && /预约管理/.test(uFin.message || ''), '用户端不能自行完成预约服务单（409，须门店在预约管理完成）', uFin.code + ' ' + uFin.message)
  const uCancel = await api.main({ action: 'order.cancel', payload: { orderId: stR.data.orderId } })
  assert(uCancel.code === 409, '用户端不能自行取消预约服务单（409）', uCancel.code + ' ' + uCancel.message)
  const uCancelBk = await api.main({ action: 'booking.cancel', payload: { bookingId: bkR.data._id } })
  assert(uCancelBk.code === 409, '已开始服务的预约用户不能取消（409）', uCancelBk.code + ' ' + uCancelBk.message)
  // 店员在订单页也不能直接 finish 预约单（必须走预约完成以同步预约状态与收款）
  currentOpenid = 'oid_staff'
  const sFin = await api.main({ action: 'order.finish', payload: { orderId: stR.data.orderId } })
  assert(sFin.code === 409, '店员在订单页对预约单调 order.finish 也被拦截（409）', sFin.code)

  // 预约完成：目录项目 + 多个自定义项目（线下加项）
  const finC = await api.main({
    action: 'admin.booking.finish',
    payload: {
      bookingId: bkR.data._id,
      items: [{ serviceId: 'svc_self', qty: 1 }],
      customItems: [{ name: '内饰清洁', amount: 20 }, { name: '轮胎上光', amount: 10 }],
      cashAmount: 0,
    },
  })
  assert(finC.code === 0 && finC.data.amount === 42 && finC.data.serviceName === '自助精洗 + 内饰清洁 + 轮胎上光', '完成支持自定义项目：合计 42、服务名含自定义项', JSON.stringify(finC).slice(0, 260))
  assert(coll('users').get('u_user').balance === 58 && finC.data.balancePaid === 42, '余额优先扣 42（100 → 58）', JSON.stringify([coll('users').get('u_user').balance, finC.data.balancePaid]))
  const oFinC = coll('orders').get(stR.data.orderId)
  assert(oFinC.items.length === 3 && oFinC.items.some((x) => x.custom === true && x.name === '内饰清洁' && x.price === 20), '订单 items 含自定义项目（custom=true、按填写金额）', JSON.stringify(oFinC.items))
  assert(coll('bookings').get(bkR.data._id).status === 'done', '预约状态同步 done')

  // 只保留自定义项目（items 传空数组）→ 不回落预约项目
  currentOpenid = 'oid_user'
  const bkR2 = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: '2027-04-01', time: '12:00' } })
  currentOpenid = 'oid_staff'
  await api.main({ action: 'admin.booking.confirm', payload: { bookingId: bkR2.data._id } })
  await api.main({ action: 'admin.booking.start', payload: { bookingId: bkR2.data._id } })
  const finOnlyCustom = await api.main({
    action: 'admin.booking.finish',
    payload: { bookingId: bkR2.data._id, items: [], customItems: [{ name: '现场打蜡', amount: 30 }], cashAmount: 30 },
  })
  assert(finOnlyCustom.code === 0 && finOnlyCustom.data.amount === 30, 'items 空数组 + 自定义 30 → 合计 30（不回落预约项目）', JSON.stringify(finOnlyCustom).slice(0, 220))

  // 人工服务单：管理端完成时选项目 + 自定义加项 → 差额补收（余额优先，不足现场实付）
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 100, giftBalance: 0 }))
  currentOpenid = 'oid_user'
  const mOrder = await api.main({ action: 'order.create', payload: { serviceId: 'svc_manual_basic', bayId: 'bay_3', carNo: '苏A12345', payMethod: 'balance' } })
  assert(mOrder.code === 0 && mOrder.data.status === 'paid' && coll('users').get('u_user').balance === 61, '人工服务单下单成功（39 已扣，100 → 61）', JSON.stringify(mOrder).slice(0, 160))
  currentOpenid = 'oid_staff'
  const mFinNoCash = await api.main({
    action: 'order.finish',
    payload: { orderId: mOrder.data._id, items: [{ serviceId: 'svc_manual_basic', qty: 1 }], customItems: [{ name: '发动机舱清洗', amount: 66 }], cashAmount: 0 },
  })
  assert(mFinNoCash.code === 402 && /还需现场收取/.test(mFinNoCash.message || ''), '加项后余额不足未填实付 → 402 提示现场收取', mFinNoCash.code + ' ' + mFinNoCash.message)
  const mFin = await api.main({
    action: 'order.finish',
    payload: { orderId: mOrder.data._id, items: [{ serviceId: 'svc_manual_basic', qty: 1 }], customItems: [{ name: '发动机舱清洗', amount: 66 }], cashAmount: 5 },
  })
  assert(mFin.code === 0 && mFin.data.amount === 105 && mFin.data.balancePaid === 61 && mFin.data.cashPaid === 5, '完成结算：合计 105，余额 61 + 现场 5 结清', JSON.stringify(mFin).slice(0, 240))
  assert(coll('users').get('u_user').balance === 0 && coll('orders').get(mOrder.data._id).status === 'done', '余额扣至 0、订单 done')
  const oMan = coll('orders').get(mOrder.data._id)
  assert(oMan.items.length === 2 && oMan.items.some((x) => x.custom === true && x.name === '发动机舱清洗'), '人工单 items 含自定义加项')
  const finAudit2 = auditRows().filter((r) => r.action === 'order.finish' && r.ok !== false)
  assert(!!finAudit2.length, '店员完成人工单写审计 order.finish')

  // ========== 【25】预约选工位占用/完成释放 + 禁止预约 + 自助洗车不依赖服务目录（2026-12-31） ==========
  section('【25】预约选工位占用/完成释放、禁止预约日期范围、自助洗车下架仍可开门')
  coll('users').set('u_off', { _id: 'u_off', _openid: 'oid_off', nickName: '新用户', phone: '13800005555', carNo: '苏A00001', plates: ['苏A00001'], balance: 100, giftBalance: 0, createdAt: Date.now() })
  coll('bays').set('bay_1', { _id: 'bay_1', name: '1号工位', status: 'idle', sort: 1, gateId: '1', occupiedBy: null, orderId: null, startedAt: null })
  coll('bays').set('bay_2', { _id: 'bay_2', name: '2号工位', status: 'disabled', sort: 2, gateId: '2', occupiedBy: null, orderId: null, startedAt: null })
  coll('bays').set('bay_3', { _id: 'bay_3', name: '3号工位', status: 'busy', sort: 3, gateId: '3', occupiedBy: 'u_x', orderId: 'o_x', startedAt: Date.now() })
  // 自助精洗项目被下架（status=off）时，扫码/点工位开门仍可用，订单按固定起步价 5 元
  coll('services').set('svc_self', { _id: 'svc_self', name: '自助精洗', price: 12, duration: 15, status: 'off', sort: 1 })
  currentOpenid = 'oid_off'
  const gOff = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', source: 'click' } })
  assert(gOff.code === 0 && gOff.data.opened === true && gOff.data.mode === 'start', '自助精洗项目下架后仍可正常开门（固定计费不依赖服务目录状态）', JSON.stringify(gOff).slice(0, 200))
  const oOff = coll('orders').get(gOff.data.orderId)
  assert(oOff && oOff.serviceName === '自助洗车' && oOff.price === 5 && oOff.gateBilling === true, '下架场景开门订单仍按自助洗车固定起步价 5 元计费', oOff && JSON.stringify([oOff.serviceName, oOff.price]))
  coll('orders').delete(gOff.data.orderId)
  coll('bays').set('bay_1', { _id: 'bay_1', name: '1号工位', status: 'idle', sort: 1, gateId: '1', occupiedBy: null, orderId: null, startedAt: null })
  coll('users').set('u_off', Object.assign({}, coll('users').get('u_off'), { balance: 100 }))

  // 禁止预约日期范围：最长 7 天 / 仅一个有效范围 / 恢复后可重设
  currentOpenid = 'oid_staff'
  const blkSet = await api.main({ action: 'admin.booking.block.set', payload: { start: '2027-05-01', end: '2027-05-07' } })
  assert(blkSet.code === 0 && blkSet.data.block.days === 7, '设置禁止预约 7 天成功（2027-05-01 至 2027-05-07）', JSON.stringify(blkSet).slice(0, 160))
  const blkDup = await api.main({ action: 'admin.booking.block.set', payload: { start: '2027-05-10', end: '2027-05-11' } })
  assert(blkDup.code === 409 && /已有禁止预约/.test(blkDup.message || ''), '已有有效禁止范围时不能设置第二个（必须先恢复预约）', blkDup.code + ' ' + blkDup.message)
  const blkLong = await api.main({ action: 'admin.booking.block.set', payload: { start: '2027-05-01', end: '2027-05-08' } })
  assert(blkLong.code === 400 && /最长 7 天/.test(blkLong.message || ''), '禁止预约超过 7 天被拒（400）', blkLong.code + ' ' + blkLong.message)
  const slBlocked = await api.main({ action: 'booking.slots', payload: { date: '2027-05-03' } })
  assert(slBlocked.code === 0 && slBlocked.data.blocked === true && slBlocked.data.slots.every((x) => x.full === true), '禁止预约范围内 booking.slots 返回 blocked 且所有时段置灰', JSON.stringify(slBlocked.data).slice(0, 200))
  currentOpenid = 'oid_user'
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { phone: '13800001234' }))
  const bkBlocked = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: '2027-05-03', time: '08:00' } })
  assert(bkBlocked.code === 409 && /暂停预约/.test(bkBlocked.message || ''), '禁止预约范围内用户无法提交预约（409）', bkBlocked.code + ' ' + bkBlocked.message)
  currentOpenid = 'oid_staff'
  const blkClear = await api.main({ action: 'admin.booking.block.clear', payload: {} })
  assert(blkClear.code === 0 && blkClear.data.cleared === true, '恢复预约成功（清除禁止范围）', JSON.stringify(blkClear).slice(0, 160))
  const slAfterClear = await api.main({ action: 'booking.slots', payload: { date: '2027-05-03' } })
  assert(slAfterClear.code === 0 && slAfterClear.data.blocked === false && slAfterClear.data.slots.every((x) => x.full === false), '恢复预约后日期与时段恢复可约', JSON.stringify(slAfterClear.data).slice(0, 200))

  // 预约开始选工位：停用保养中的 2 号工位可安排，选中后占用 busy；使用中工位不可选；完成后释放并恢复原状态
  coll('services').set('svc_self', { _id: 'svc_self', name: '自助精洗', price: 12, duration: 15, status: 'on', sort: 1 })
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { phone: '13800001234', balance: 100, giftBalance: 0 }))
  currentOpenid = 'oid_user'
  const bBay = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: '2027-05-03', time: '08:00' } })
  currentOpenid = 'oid_staff'
  await api.main({ action: 'admin.booking.confirm', payload: { bookingId: bBay.data._id } })
  const stBay = await api.main({ action: 'admin.booking.start', payload: { bookingId: bBay.data._id, bayId: 'bay_2' } })
  assert(stBay.code === 0 && stBay.data.bayId === 'bay_2' && stBay.data.bayName === '2号工位', '开始服务可选择停用保养中的工位（bay_2）', JSON.stringify(stBay).slice(0, 220))
  const bay2Busy = coll('bays').get('bay_2')
  assert(bay2Busy.status === 'busy' && bay2Busy.orderId === stBay.data.orderId && bay2Busy.occupiedBy === 'u_user' && bay2Busy.bookingPrevStatus === 'disabled', '所选工位立即占用：busy + 挂订单 + occupiedBy=预约用户，记录原状态 disabled', JSON.stringify(bay2Busy))
  assert(coll('bookings').get(bBay.data._id).bayId === 'bay_2' && coll('bookings').get(bBay.data._id).status === 'serving', '预约记录写入所选工位并进入 serving')
  currentOpenid = 'oid_off'
  const gBookedBay = await api.main({ action: 'gate.open', payload: { bayId: 'bay_2', source: 'scan' } })
  assert(gBookedBay.code === 403, '他人不能扫码打开被预约占用的工位（403）', gBookedBay.code + ' ' + gBookedBay.message)
  currentOpenid = 'oid_user'
  const b2 = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: '2027-05-03', time: '12:00' } })
  currentOpenid = 'oid_staff'
  await api.main({ action: 'admin.booking.confirm', payload: { bookingId: b2.data._id } })
  const stBusy = await api.main({ action: 'admin.booking.start', payload: { bookingId: b2.data._id, bayId: 'bay_3' } })
  assert(stBusy.code === 409 && /正在使用中/.test(stBusy.message || ''), '使用中的工位（bay_3）不能安排预约（409）', stBusy.code + ' ' + stBusy.message)
  const stOccupied = await api.main({ action: 'admin.booking.start', payload: { bookingId: b2.data._id, bayId: 'bay_2' } })
  assert(stOccupied.code === 409, '已被本次预约占用的工位不能重复安排给另一单（409）', stOccupied.code + ' ' + stOccupied.message)
  // 完成 bBay：释放工位恢复停用，且时段释放可再约
  const finBay = await api.main({ action: 'admin.booking.finish', payload: { bookingId: bBay.data._id, cashAmount: 0 } })
  assert(finBay.code === 0, '预约完成成功', JSON.stringify(finBay).slice(0, 160))
  const bay2After = coll('bays').get('bay_2')
  assert(bay2After.status === 'disabled' && (!bay2After.orderId || bay2After.orderId === null) && bay2After.occupiedBy === null, '预约完成后工位释放并恢复原状态（停用保养 → disabled）', JSON.stringify(bay2After))
  const slReleased = await api.main({ action: 'booking.slots', payload: { date: '2027-05-03' } })
  assert(slReleased.code === 0 && slReleased.data.slots.find((x) => x.time === '08:00').full === false, '预约完成后原时段立即释放（08:00 不再置灰）', JSON.stringify(slReleased.data).slice(0, 200))
  currentOpenid = 'oid_off'
  const bkAgain = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: '2027-05-03', time: '08:00' } })
  assert(bkAgain.code === 0 && !!bkAgain.data._id, '释放后其他用户可预约同一日期同一时段', bkAgain.code + ' ' + bkAgain.message)
  currentOpenid = 'oid_staff'

  // ========== 【26】已过预约时段置灰与拦截（2026-12-31） ==========
  section('【26】已过预约时段置灰与拦截（当天已结束时段 / 历史日期不可预约）')
  // 固定「北京时间 2026-12-31 21:00」（UTC 13:00）：当天三个时段全部已过
  const realNow26 = Date.now
  const bjTs = (y, m, d, h, mi) => Date.UTC(y, m - 1, d, h - 8, mi, 0)
  Date.now = () => bjTs(2026, 12, 31, 21, 0)
  coll('services').set('svc_self', { _id: 'svc_self', name: '自助精洗', price: 12, duration: 15, status: 'on', sort: 1 })
  coll('users').set('u_off', Object.assign({}, coll('users').get('u_off'), { phone: '13800005555' }))
  currentOpenid = 'oid_off'
  const slNightToday = await api.main({ action: 'booking.slots', payload: { date: '2026-12-31' } })
  assert(slNightToday.code === 0 && slNightToday.data.today === '2026-12-31' && slNightToday.data.dayPast === true, '21:00 查询今天：返回 today=2026-12-31 且 dayPast=true', JSON.stringify(slNightToday.data).slice(0, 200))
  assert(slNightToday.data.slots.every((x) => x.past === true && x.full === true && x.remain === 0 && x.used === 0), '21:00 时今天 3 个时段全部 past=true、full=true、remain=0', JSON.stringify(slNightToday.data.slots))
  const bkNightToday = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: '2026-12-31', time: '08:00' } })
  assert(bkNightToday.code === 409 && /已过/.test(bkNightToday.message || ''), '21:00 提交今天 08:00-12:00 被拒（409 已过）', bkNightToday.code + ' ' + bkNightToday.message)
  const bkYesterday = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: '2026-12-30', time: '16:00' } })
  assert(bkYesterday.code === 409 && /已过/.test(bkYesterday.message || ''), '提交历史日期（昨天 16:00）被拒（409 已过）', bkYesterday.code + ' ' + bkYesterday.message)
  const slTomorrow = await api.main({ action: 'booking.slots', payload: { date: '2027-01-01' } })
  assert(slTomorrow.code === 0 && slTomorrow.data.dayPast === false && slTomorrow.data.slots.every((x) => x.past === false), '明天各时段不受影响（past=false）', JSON.stringify(slTomorrow.data).slice(0, 200))

  // 北京时间 2026-12-31 12:00 整：08:00-12:00 时段刚结束 → 已过；12:00-16:00 / 16:00-20:00 仍可约
  Date.now = () => bjTs(2026, 12, 31, 12, 0)
  const slNoon = await api.main({ action: 'booking.slots', payload: { date: '2026-12-31' } })
  const noonPast = {}
  slNoon.data.slots.forEach((x) => { noonPast[x.time] = x.past })
  assert(slNoon.code === 0 && noonPast['08:00'] === true && noonPast['12:00'] === false && noonPast['16:00'] === false && slNoon.data.dayPast === false, '12:00 整：今天 08:00-12:00 已过置灰，12:00 / 16:00 段仍可约', JSON.stringify(slNoon.data.slots))
  const bkNoonPast = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: '2026-12-31', time: '08:00' } })
  assert(bkNoonPast.code === 409 && /已过/.test(bkNoonPast.message || ''), '12:00 后不能再约当天 08:00-12:00 时段', bkNoonPast.code + ' ' + bkNoonPast.message)

  // 北京时间 2026-12-31 09:00：08:00-12:00 仍在进行中（12:00 结束）→ 可约；当天可正常提交
  Date.now = () => bjTs(2026, 12, 31, 9, 0)
  const slMorning = await api.main({ action: 'booking.slots', payload: { date: '2026-12-31' } })
  assert(slMorning.code === 0 && slMorning.data.slots.every((x) => x.past === false) && slMorning.data.dayPast === false, '09:00 时今天 08:00-12:00 仍在进行中，三个时段均可约', JSON.stringify(slMorning.data.slots))
  currentOpenid = 'oid_off'
  const bkMorning = await api.main({ action: 'booking.create', payload: { serviceId: 'svc_self', date: '2026-12-31', time: '08:00' } })
  assert(bkMorning.code === 0 && !!bkMorning.data._id, '09:00 可正常预约当天 08:00-12:00 时段', bkMorning.code + ' ' + bkMorning.message)
  if (bkMorning.code === 0) coll('bookings').delete(bkMorning.data._id)
  currentOpenid = 'oid_staff'
  Date.now = realNow26

  console.log('\n====================================================')
  console.log(`通过 ${pass} 项，失败 ${fail} 项`)
  if (failures.length) {
    console.log('失败项：')
    failures.forEach((f) => console.log(' - ' + f))
    process.exit(1)
  }
  console.log('✓ 云函数审计中间件测试全部通过')
  console.log('====================================================')
}

main().catch((e) => {
  console.error('测试执行异常：', e)
  process.exit(1)
})
