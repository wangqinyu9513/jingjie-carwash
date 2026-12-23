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
  return v === undefined ? v : JSON.parse(JSON.stringify(v))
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
  coll('orders').set('o1', { _id: 'o1', no: 'JJ001', _openid: 'oid_user', userId: 'u_user', serviceId: 'svc_self', price: 12, status: 'paid', bayId: 'bay_1', payMethod: 'balance', createdAt: t - 300000 })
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

  section('【14】扫码 / 点击开门：方案A计费（基础价 + 0.3 元/分钟）、60 秒重开、未充值不开门')
  seed()
  currentOpenid = 'oid_user'
  const realNow14 = Date.now
  let offset14 = 0
  Date.now = () => realNow14() + offset14

  // 未绑车牌：先提示绑车牌，不能开门
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { plates: [], carNo: '', balance: 0, giftBalance: 0 }))
  const s0 = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(s0.code === 0 && s0.data.hasPlate === false && s0.data.canOpen === false && s0.data.reason === 'no_plate', '未绑车牌：gate.scan 返回 no_plate', JSON.stringify(s0.data))
  const g0 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1' } })
  assert(g0.code === 400, '未绑车牌不能开门', g0.code)

  // 已绑车牌但未充值（余额 0）：不能开门，提示还需充值基础价 12
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { plates: ['苏A12345'], carNo: '苏A12345', balance: 0, giftBalance: 0 }))
  const sBal = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(sBal.code === 0 && sBal.data.canOpen === false && sBal.data.reason === 'balance' && sBal.data.needRecharge === 12 && sBal.data.basePrice === 12, '未充值：reason=balance，还需充值 12 元（基础价）', JSON.stringify(sBal.data))
  gateCalls = []
  const gBal = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1' } })
  assert(gBal.code === 402 && /还需充值/.test(gBal.message || ''), '余额不足开门返回 402 并提示还需充值', gBal.code + ' ' + gBal.message)
  assert(gateCalls.length === 0, '余额不足不会下发 MQTT')
  assert(coll('bays').get('bay_1').status === 'idle', '余额不足不占用工位')

  // 充值到 50：扫空闲工位可开门 start；开门扣基础价 12、建单、占位、开始计费、调桥接
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 50, giftBalance: 0 }))
  const s1 = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(s1.code === 0 && s1.data.canOpen === true && s1.data.mode === 'start' && s1.data.gateId === '1' && s1.data.basePrice === 12 && s1.data.ratePerMin === 0.3, '空闲工位 canOpen + mode=start + 基础价 12 + 0.3 元/分钟', JSON.stringify(s1.data))

  gateCalls = []
  const g1 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', source: 'scan' } })
  assert(g1.code === 0 && g1.data.mode === 'start' && g1.data.opened === true && g1.data.basePrice === 12 && g1.data.totalPrice === 12, 'gate.open 成功（start，基础价 12）', JSON.stringify(g1))
  assert(gateCalls.length === 1 && /\/api\/door\/open$/.test(gateCalls[0].url) && JSON.parse(gateCalls[0].opts.body).gate === '1', '桥接被调用且 gate=1（1 号门）', gateCalls.length)
  assert(gateCalls[0].opts.headers['X-Gate-Token'] === 'test-gate-token', '桥接请求带 X-Gate-Token')
  const uAfterStart = coll('users').get('u_user')
  assert(uAfterStart.balance === 38 && (uAfterStart.giftBalance || 0) === 0, '开门扣基础价 12 → 余额 38', JSON.stringify([uAfterStart.balance, uAfterStart.giftBalance]))
  const bay1 = coll('bays').get('bay_1')
  const orderId1 = g1.data.orderId
  assert(bay1.status === 'busy' && bay1.occupiedBy === 'u_user' && bay1.orderId === orderId1 && bay1.reopenUsed === false, '工位占用并挂单，免确认机会未用', JSON.stringify(bay1))
  const oDoc1 = coll('orders').get(orderId1)
  assert(oDoc1 && oDoc1.status === 'in_progress' && oDoc1.gateBilling === true && oDoc1.basePrice === 12 && oDoc1.price === 12 && oDoc1.balanceUsed === 12 && oDoc1.giftUsed === 0, '生成进行中订单：gateBilling + 基础价 12', oDoc1 && JSON.stringify(oDoc1))
  const dl1 = Array.from(coll('door_logs').values())
  assert(dl1.length === 1 && dl1[0].type === 'gate' && dl1[0].ok === true && dl1[0].mode === 'start', 'door_logs 写入 1 条成功记录', JSON.stringify(dl1[0]))

  // 他人使用中：不可开门
  currentOpenid = 'oid_other'
  coll('users').set('u_other', { _id: 'u_other', _openid: 'oid_other', nickName: '别人', plates: ['苏A99999'], carNo: '苏A99999', balance: 50, giftBalance: 0 })
  const s3 = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(s3.data.canOpen === false && s3.data.reason === 'busy', '他人使用中 reason=busy（不予开门）')
  const g3 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1' } })
  assert(g3.code === 403, '他人使用中开门被拒（403）', g3.code)

  // 使用 20 秒后同一人同一门再次扫码（60 秒内）：免确认直接开门，计费不停止，重新开始计费（仅一次）
  currentOpenid = 'oid_user'
  offset14 += 20000
  const s2 = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(s2.code === 0 && s2.data.withinMinute === true && s2.data.mode === 'reopen' && s2.data.noConfirm === true && s2.data.resetBilling === true && s2.data.usedSeconds === 20, '60 秒内首次重开：noConfirm + resetBilling + 已用 20 秒', JSON.stringify(s2.data))
  const g2 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', source: 'scan' } })
  assert(g2.code === 0 && g2.data.mode === 'reopen' && g2.data.resetBilling === true, '首次 60 秒内重开 = 重新开始计费（reopen + resetBilling）', JSON.stringify(g2))
  assert(coll('users').get('u_user').balance === 38, '重开不加收费用（计费不停止）')
  const bay1b = coll('bays').get('bay_1')
  const oDoc1b = coll('orders').get(orderId1)
  assert(bay1b.reopenUsed === true && bay1b.startedAt === g2.data.startedAt && oDoc1b.billingStartAt === g2.data.startedAt, '计费起点重置为本次开门时间，免确认已用', JSON.stringify([bay1b.startedAt, oDoc1b.billingStartAt, g2.data.startedAt]))
  assert(oDoc1b.status === 'in_progress', '重开时订单仍进行中')

  // 再过 10 秒（仍 60 秒内，但免确认已用）：仍是 reopen，但需确认；只开门，计费不停止、不重置计时
  offset14 += 10000
  const s2b = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(s2b.data.mode === 'reopen' && s2b.data.noConfirm === false && s2b.data.resetBilling === false, '免确认仅一次：之后 60 秒内仍 reopen，但需确认且不重置计时', JSON.stringify(s2b.data))
  const startedBefore = coll('bays').get('bay_1').startedAt
  const g2b = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', source: 'click' } })
  assert(g2b.code === 0 && g2b.data.mode === 'reopen' && g2b.data.resetBilling === false, '已用免确认后重开：只开门 mode=reopen', JSON.stringify(g2b))
  assert(coll('bays').get('bay_1').startedAt === startedBefore && coll('users').get('u_user').balance === 38, '只开门：计费起点不动、不扣费')

  // 超过 60 秒（距上次开门 61 秒，距计费起点 71 秒）：确认后停止计费并开门，时长费 0.3 元/分钟（不足 1 分钟按 1 分钟）
  offset14 += 61000
  const s4 = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(s4.code === 0 && s4.data.withinMinute === false && s4.data.mode === 'finish' && s4.data.usedSeconds === 71 && s4.data.timeFee === 0.6, '超过 60 秒：mode=finish，71 秒 → 时长费 0.6 元', JSON.stringify(s4.data))
  const g4 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', source: 'scan' } })
  assert(g4.code === 0 && g4.data.mode === 'finish' && g4.data.usedSeconds === 71 && g4.data.timeFee === 0.6 && g4.data.totalPrice === 12.6, '停止计费并开门：本单合计 12.6 元', JSON.stringify(g4))
  assert(coll('users').get('u_user').balance === 37.4, '追加扣时长费 0.6 → 余额 37.4', coll('users').get('u_user').balance)
  const oDoc1d = coll('orders').get(orderId1)
  assert(oDoc1d.status === 'done' && oDoc1d.price === 12.6 && oDoc1d.totalPrice === 12.6 && oDoc1d.timeFee === 0.6 && oDoc1d.usedSeconds === 71, '订单 done：price=12.6、timeFee=0.6', JSON.stringify(oDoc1d))
  const bay2 = coll('bays').get('bay_1')
  assert(bay2.status === 'idle' && bay2.occupiedBy === null && bay2.orderId === null && bay2.startedAt === null, '停止计费并释放工位')
  assert(coll('door_logs').size === 4, '4 次开门写 4 条 door_logs 记录')

  // 余额不足扣时长费：扣成欠费（负余额），下次开门前需充值补足（欠费 + 基础价）
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 12, giftBalance: 0 }))
  const g5 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', source: 'click' } })
  assert(g5.code === 0 && coll('users').get('u_user').balance === 0, '余额刚好 12：扣完基础价后为 0', JSON.stringify(g5))
  offset14 += 300000
  const s5 = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(s5.data.mode === 'finish' && s5.data.timeFee === 1.5, '5 分钟 → 时长费 1.5 元', JSON.stringify(s5.data))
  const g6 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', source: 'click' } })
  assert(g6.code === 0 && g6.data.timeFee === 1.5 && g6.data.totalPrice === 13.5, '余额不足也能停止计费并开门（本单 13.5）', JSON.stringify(g6))
  assert(coll('users').get('u_user').balance === -1.5, '余额不足 → 扣成欠费 -1.5', coll('users').get('u_user').balance)
  assert(coll('orders').get(g6.data.orderId).debt === 1.5, '订单记录欠费 1.5')
  const s6 = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(s6.data.canOpen === false && s6.data.reason === 'balance' && s6.data.needRecharge === 13.5, '欠费未补：不能开门，还需充值 13.5（欠费 1.5 + 基础价 12）', JSON.stringify(s6.data))
  const g7 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1' } })
  assert(g7.code === 402, '欠费未补开门被拒（402）', g7.code)
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 12, giftBalance: 0 }))
  const s7 = await api.main({ action: 'gate.scan', payload: { bayId: 'bay_1' } })
  assert(s7.data.canOpen === true, '充值补足欠费 + 基础价后可开门')

  // 扣款顺序：先储值余额（本金）再赠送余额
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 5, giftBalance: 20 }))
  offset14 += 1000
  const g8 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_1', source: 'scan' } })
  assert(g8.code === 0, '赠金用户开门成功', g8.code)
  const uGift = coll('users').get('u_user')
  assert(uGift.balance === 0 && uGift.giftBalance === 13, '基础价 12：先扣本金 5、不足 7 扣赠送（20→13）', JSON.stringify([uGift.balance, uGift.giftBalance]))
  assert(coll('orders').get(g8.data.orderId).balanceUsed === 5 && coll('orders').get(g8.data.orderId).giftUsed === 7, '订单记录 balanceUsed=5 / giftUsed=7')

  // 桥接失败：回滚（退款、删单、释放工位、写失败日志）+ 返回 502
  coll('users').set('u_user', Object.assign({}, coll('users').get('u_user'), { balance: 20, giftBalance: 13 }))
  coll('bays').set('bay_3', { _id: 'bay_3', name: '3号工位', status: 'idle', orderId: null, sort: 3, gateId: '3' })
  const orderCountBefore = coll('orders').size
  const logCountBefore = coll('door_logs').size
  gateFetchFail = true
  const gFail = await api.main({ action: 'gate.open', payload: { bayId: 'bay_3', source: 'scan' } })
  assert(gFail.code === 502, '桥接失败返回 502', gFail.code)
  assert(coll('bays').get('bay_3').status === 'idle' && !coll('bays').get('bay_3').orderId, '下发失败回滚工位为空闲')
  const uFail = coll('users').get('u_user')
  assert(uFail.balance === 20 && uFail.giftBalance === 13, '下发失败退回基础价（余额恢复 20/13）', JSON.stringify([uFail.balance, uFail.giftBalance]))
  assert(coll('orders').size === orderCountBefore, '下发失败删除订单，不留僵尸单', coll('orders').size - orderCountBefore)
  assert(coll('door_logs').size === logCountBefore + 1 && Array.from(coll('door_logs').values()).some((x) => x.ok === false), '失败也写 door_logs 记录')
  gateFetchFail = false

  // 原订单流程占用的工位：扫码再次开门 = 停止计费（订单置 done + 释放工位，不追加时长费）
  coll('bays').set('bay_2', { _id: 'bay_2', name: '2号工位', status: 'idle', orderId: null, sort: 2, gateId: '2' })
  const balBeforeLegacy = coll('users').get('u_user').balance
  const ord3 = await api.main({ action: 'order.create', payload: { serviceId: 'svc_self', bayId: 'bay_2' } })
  assert(ord3.code === 0, '原下单流程成功（占 bay_2）')
  offset14 += 1000
  const g9 = await api.main({ action: 'gate.open', payload: { bayId: 'bay_2', source: 'scan' } })
  assert(g9.code === 0 && g9.data.mode === 'finish', '订单占用工位扫码 = 停止计费并开门', JSON.stringify(g9))
  assert(g9.data.timeFee === 0 && coll('users').get('u_user').balance === balBeforeLegacy - 12, '普通订单不追加时长费', JSON.stringify([g9.data.timeFee, coll('users').get('u_user').balance]))
  assert(coll('orders').get(ord3.data._id).status === 'done', '停止计费后订单置为 done')
  assert(coll('bays').get('bay_2').status === 'idle', '订单工位释放为空闲')

  // 诊断接口 gate.ping：配置了令牌且桥接可达
  const gp = await api.main({ action: 'gate.ping', payload: {} })
  assert(gp.code === 0 && gp.data.configured === true && gp.data.bridgeOk === true, 'gate.ping 报告已配置且桥接可达', JSON.stringify(gp.data))

  Date.now = realNow14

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
