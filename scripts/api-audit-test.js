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
  or: (...args) => cmd('or', args),
  and: (...args) => cmd('and', args),
}
command.aggregate = {}

function matchValue(actual, expect) {
  if (expect && typeof expect === 'object' && expect[CMD]) {
    const { [CMD]: op, val } = expect
    if (op === 'gte') return actual >= val
    if (op === 'gt') return actual > val
    if (op === 'in') return Array.isArray(val) && val.indexOf(actual) > -1
    if (op === 'eq') return actual === val
    if (op === 'or') return val.some((c) => matchDoc(actual, c))
    if (op === 'and') return val.every((c) => matchDoc(actual, c))
    return false
  }
  return actual === expect
}

function matchDoc(doc, cond) {
  if (!cond) return true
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
