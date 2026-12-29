const db = require('../../../utils/db')
const staff = require('../../../utils/staff')
const util = require('../../../utils/util')

/** action → 中文说明（未列出的显示原 action，方便排错） */
const ACTION_LABEL = {
  'auth.login': '登录（微信静默）',
  'auth.phone': '手机号授权登录',
  'auth.bindPhone': '手机号登录',
  'user.plates.set': '保存车牌',
  'order.create': '创建订单',
  'order.finish': '结束洗车',
  'order.cancel': '取消订单',
  'door.open': '开门核验',
  'gate.open': '扫码/点击开门',
  'booking.create': '创建预约',
  'booking.cancel': '取消预约',
  'booking.confirm': '确认预约',
  'queue.take': '现场取号',
  'recharge.create': '创建充值',
  'message.read': '标记消息已读',
  'admin.bay.toggle': '启用/停用工位',
  'admin.bay.release': '强制释放工位',
  'admin.bay.open': '手动开门（不计费）',
  'admin.queue.call': '叫号',
  'admin.queue.skip': '过号',
  'admin.queue.start': '开始服务',
  'admin.queue.finish': '完成服务',
  'admin.order.refund': '订单退款',
  'admin.member.adjust': '调整会员余额',
  'notice.save': '发布/编辑公告',
  'notice.pin': '置顶/取消置顶公告',
  'notice.delete': '删除公告',
  'system.error': '系统异常',
}

Page({
  data: {
    ready: false,
    loading: false,
    range: 7,

    ana: {
      users: { total: 0, todayNew: 0, withPhone: 0, withPlates: 0, roles: { owner: 0, staff: 0, user: 0 } },
      visits: { todayUsers: 0, todayCalls: 0, weekActiveUsers: 0, avgSessionSeconds: 0, totalActiveSeconds: 0, trend: [] },
      audit: { total: 0, ok: 0, fail: 0, successRate: 0, actionTop: [] },
    },
    trend: [],
    actionTop: [],

    role: '',
    ok: '',
    keyword: '',
    roleTabs: [
      { value: '', label: '全部角色' },
      { value: 'user', label: '用户' },
      { value: 'staff', label: '店员' },
      { value: 'owner', label: '店主' },
      { value: 'system', label: '系统' },
    ],
    okTabs: [
      { value: '', label: '全部结果' },
      { value: 'true', label: '成功' },
      { value: 'false', label: '失败' },
    ],

    list: [],
    hasMore: false,
    skip: 0,
    pageSize: 30,
  },

  async onLoad() {
    const allowed = await staff.guard()
    if (!allowed) return
    this.setData({ ready: true })
    this.load()
  },

  onShow() {
    if (this.data.ready && this.loadedOnce) this.load(true)
  },

  onPullDownRefresh() {
    this.load(true).then(() => wx.stopPullDownRefresh())
  },

  /** 加载：总览指标 + 首页审计列表 */
  async load(silent) {
    if (this.data.loading) return
    this.setData({ loading: true })
    try {
      const [ana, audit] = await Promise.all([
        db.adminAnalytics({ days: this.data.range }),
        db.adminAuditList({
          role: this.data.role || undefined,
          ok: this.data.ok === '' ? undefined : this.data.ok === 'true',
          keyword: this.data.keyword || undefined,
          limit: this.data.pageSize,
          skip: 0,
        }),
      ])
      this.loadedOnce = true
      this.applyAnalytics(ana)
      this.applyList(audit, true)
    } catch (e) {
      if (!silent) util.toast(e.message || '加载失败')
    } finally {
      this.setData({ loading: false })
    }
  },

  applyAnalytics(ana) {
    const a = ana || {}
    const visits = a.visits || {}
    const trendRaw = visits.trend || []
    const max = Math.max(1, ...trendRaw.map((x) => x.users || 0))
    const trend = trendRaw.map((x) => ({
      day: x.day,
      users: x.users || 0,
      calls: x.calls || 0,
      percent: Math.round(((x.users || 0) / max) * 100),
      label: String(x.day || '').slice(5),
    }))

    const topRaw = (a.audit && a.audit.actionTop) || []
    const maxTop = Math.max(1, ...topRaw.map((x) => x.total || 0))
    const actionTop = topRaw.map((x) => ({
      action: x.action,
      label: ACTION_LABEL[x.action] || x.action,
      total: x.total || 0,
      fail: x.fail || 0,
      percent: Math.round(((x.total || 0) / maxTop) * 100),
    }))

    this.setData({
      ana: {
        users: a.users || this.data.ana.users,
        visits: Object.assign({}, this.data.ana.visits, visits),
        audit: a.audit || this.data.ana.audit,
      },
      trend,
      actionTop,
    })
  },

  applyList(res, reset) {
    const r = res || {}
    const rows = (r.list || []).map((a) => this.decorate(a))
    const list = reset ? rows : this.data.list.concat(rows)
    this.setData({
      list,
      hasMore: !!r.hasMore,
      skip: list.length,
    })
  },

  decorate(a) {
    const roleMap = { owner: '店主', staff: '店员', user: '用户', system: '系统', visitor: '访客' }
    const roleClassMap = { owner: 'owner', staff: 'staff', user: 'user', system: 'system', visitor: 'visitor' }
    const role = a.actorRole || 'user'
    return {
      id: a.id || a._id || '',
      action: a.action || '',
      actionText: ACTION_LABEL[a.action] || a.action || '未知操作',
      roleText: roleMap[role] || '用户',
      roleClass: roleClassMap[role] || 'user',
      actorName: a.actorName || a.operatorName || '未识别',
      ok: a.ok !== false,
      errorCode: a.errorCode || 0,
      errorMsg: a.errorMsg || '',
      summary: a.summary || a.detail || '',
      timeText: a.time ? util.formatDateTime(a.time) : '',
      time: a.time || 0,
    }
  },

  /* ---------------- 筛选 ---------------- */

  onRole(e) {
    this.setData({ role: e.currentTarget.dataset.value }, () => this.load(true))
  },

  onOk(e) {
    const v = e.currentTarget.dataset.value
    this.setData({ ok: v === '' ? '' : String(v) }, () => this.load(true))
  },

  onRefresh() {
    this.load(true)
  },

  /* ---------------- 分页 ---------------- */

  async onMore() {
    if (this.data.loading || !this.data.hasMore) return
    this.setData({ loading: true })
    try {
      const res = await db.adminAuditList({
        role: this.data.role || undefined,
        ok: this.data.ok === '' ? undefined : this.data.ok === 'true',
        keyword: this.data.keyword || undefined,
        limit: this.data.pageSize,
        skip: this.data.skip,
      })
      this.applyList(res, false)
    } catch (e) {
      util.toast(e.message || '加载失败')
    } finally {
      this.setData({ loading: false })
    }
  },
})
