const db = require('../../utils/db')
const util = require('../../utils/util')
const staff = require('../../utils/staff')

Page({
  data: {
    code: '',
    result: null,
  },

  async onLoad() {
    // 核销属于门店操作，非店员直接退回（错误对照：前端隐藏入口不等于权限控制，
    // 云函数 staff.verify 里同样有角色校验）
    await staff.guard()
  },

  onInput(e) {
    // 仅保留数字，避免粘贴带空格导致核销失败
    const code = (e.detail.value || '').replace(/\D/g, '').slice(0, 4)
    this.setData({ code, result: null })
  },

  async onVerify() {
    if (this.data.code.length !== 4) {
      util.toast('请输入 4 位口令')
      return
    }
    wx.showLoading({ title: '核销中', mask: true })
    try {
      const res = await db.verifyPickupCode(this.data.code)
      wx.hideLoading()
      this.setData({
        result: res.ok
          ? {
              ok: true,
              order: res.order,
              timeText: util.formatDateTime(res.doorLog && res.doorLog.time),
            }
          : { ok: false },
      })
      if (!res.ok) {
        wx.vibrateShort && wx.vibrateShort({ type: 'heavy' })
      }
    } catch (e) {
      wx.hideLoading()
      util.toast(e.message || '核销失败')
    }
  },

  async onFinish() {
    const order = this.data.result && this.data.result.order
    if (!order) return
    const yes = await util.confirm(`确认 ${order.carNo || '该车辆'} 的洗车已完成？`, '完成洗车')
    if (!yes) return
    try {
      await db.finishOrder(order.id)
      util.toast('已完成，工位已释放')
      this.setData({ result: null, code: '' })
    } catch (e) {
      util.toast(e.message || '操作失败')
    }
  },
})
