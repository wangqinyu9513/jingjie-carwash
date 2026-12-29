const db = require('../../../utils/db')
const staff = require('../../../utils/staff')
const util = require('../../../utils/util')

const TABS = [
  { label: '待确认', value: 'pending' },
  { label: '已确认继续', value: 'continue' },
  { label: '已释放工位', value: 'released' },
  { label: '全部', value: 'all' },
]

/**
 * 洗车提醒（2026-12-30）
 *   定时任务每 3 小时扫描：自助洗车（gateBilling）开始超过 3 小时仍未结束 → 生成一条待确认提醒
 *   （预约单 / 人工服务单不参与）。洗车员工看监控后点「继续使用」或「释放工位」。
 */
Page({
  data: {
    ready: false,
    tabs: TABS,
    status: 'pending',
    list: [],
    total: 0,
  },

  async onLoad() {
    const allowed = await staff.guard()
    if (!allowed) return
    this.setData({ ready: true })
    this.load()
  },

  onShow() {
    if (this.data.ready && this.loadedOnce) this.load()
  },

  async load() {
    try {
      const res = await db.adminWashReminders({ status: this.data.status })
      this.loadedOnce = true
      const list = (res.list || []).map((x) => ({
        id: x.id,
        orderId: x.orderId || '',
        bayName: x.bayName || '未知工位',
        serviceName: x.serviceName || '自助洗车',
        nickName: x.nickName || '微信用户',
        phone: x.phone || '',
        carNo: x.carNo || '',
        hours: x.hours || 0,
        startedText: x.startedText || util.formatDateTime(x.startedAt || 0),
        createdText: x.createdText || util.formatDateTime(x.createdAt || 0),
        status: x.status || 'pending',
        statusText: x.statusText || '待确认',
        confirmedText: x.confirmedText || '',
      }))
      this.setData({ list, total: res.total || list.length })
    } catch (e) {
      util.toast(e.message || '加载失败')
    }
  },

  onTab(e) {
    const value = e.currentTarget.dataset.value
    if (value === this.data.status) return
    this.setData({ status: value }, () => this.load())
  },

  /** 看订单详情（监控确认） */
  goOrder(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    wx.navigateTo({ url: `/pages/detail/detail?id=${id}&admin=1` })
  },

  /** 查看工位（去工位管理看监控/门状态） */
  goBay() {
    wx.navigateTo({ url: '/pages/admin/bays/bays' })
  },

  /** 确认继续使用（保留工位与计时，仅把提醒置为已确认） */
  async onContinue(e) {
    const id = e.currentTarget.dataset.id
    if (!id || this.handling) return
    const yes = await util.confirm('确认该订单仍在正常洗车（继续计费，不释放工位）？', '确认继续')
    if (!yes) return
    this.handling = true
    try {
      await db.adminWashReminderHandle(id, 'continue')
      util.toast('已确认继续使用')
      this.load()
    } catch (err) {
      if (err && err.isOutdatedCloud) {
        util.showDeployGuide(err.rawMessage || 'admin.wash.reminder.handle')
        return
      }
      util.toast((err && err.message) || '操作失败')
    } finally {
      this.handling = false
    }
  },

  /** 释放工位（按当前费用结算该订单，余额不足记欠费，订单转待支付） */
  async onRelease(e) {
    const id = e.currentTarget.dataset.id
    if (!id || this.handling) return
    const yes = await util.confirm('确定释放该工位吗？会按当前用时结算该订单并结束洗车（余额不足部分记为待支付）。', '释放工位')
    if (!yes) return
    this.handling = true
    try {
      await db.adminWashReminderHandle(id, 'release')
      util.toast('已释放工位，订单已结算')
      this.load()
    } catch (err) {
      if (err && err.isOutdatedCloud) {
        util.showDeployGuide(err.rawMessage || 'admin.wash.reminder.handle')
        return
      }
      util.toast((err && err.message) || '操作失败')
    } finally {
      this.handling = false
    }
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },
})
