const auth = require('../../utils/auth')
const util = require('../../utils/util')

Page({
  data: {
    isLoggedIn: false,
    session: null,
    phone: '',
    phoneValid: false,
    benefits: [
      '储值充值享赠送，自助洗车最低 12 元',
      '绑定车牌，到店开门、下单免重复输入',
      '洗车记录与储值流水随时可查',
      '预约到店免排队，优先使用空闲工位',
    ],
  },

  onShow() {
    this.setData({
      isLoggedIn: auth.isLoggedIn(),
      session: auth.current(),
      phone: '',
      phoneValid: false,
    })
  },

  /** 手动输入手机号 */
  onPhoneInput(e) {
    const phone = (e.detail.value || '').replace(/\D/g, '').slice(0, 11)
    this.setData({ phone, phoneValid: /^1[3-9]\d{9}$/.test(phone) })
  },

  /** 手动输入手机号登录：不依赖微信授权，任何环境都能用 */
  async onManualPhone() {
    if (!this.data.phoneValid) {
      util.toast('请输入正确的 11 位手机号')
      return
    }
    wx.showLoading({ title: '登录中', mask: true })
    try {
      await auth.manualPhoneLogin(this.data.phone)
      wx.hideLoading()
      wx.showToast({ title: '登录成功', icon: 'success' })
      this.onShow()
      setTimeout(() => this.goBack(), 700)
    } catch (err) {
      wx.hideLoading()
      util.toast(err.message || '登录失败')
    }
  },

  /** 微信授权手机号登录：用户主动点击按钮后触发 */
  async onPhoneLogin(e) {
    if (!e.detail || !e.detail.code) {
      // 用户拒绝授权或当前环境不支持（未认证/未开通手机号快速验证）
      util.toast('未获得手机号授权，可改用上方手动输入手机号')
      return
    }
    wx.showLoading({ title: '登录中', mask: true })
    try {
      await auth.phoneLogin(e.detail)
      wx.hideLoading()
      wx.showToast({ title: '登录成功', icon: 'success' })
      setTimeout(() => this.goBack(), 700)
    } catch (err) {
      wx.hideLoading()
      const msg = (err && err.message) || '登录失败'
      // 授权手机号依赖「已认证 + 手机号快速验证」能力，失败时引导用户改用手动输入
      if (msg.indexOf('手机号') > -1) {
        util.toast(msg + '；请改用上方手动输入手机号')
      } else {
        util.toast(msg)
      }
    }
  },

  /** 静默登录：只建立登录态，不索取任何个人信息 */
  async onSilentLogin() {
    wx.showLoading({ title: '登录中', mask: true })
    try {
      await auth.silentLogin()
      wx.hideLoading()
      wx.showToast({ title: '已登录', icon: 'success' })
      setTimeout(() => this.goBack(), 600)
    } catch (err) {
      wx.hideLoading()
      util.toast(err.message || '登录失败')
    }
  },

  /** 登录成功后返回：页面栈只有一页时回到首页（避免 navigateBack 失败） */
  goBack() {
    if (getCurrentPages().length > 1) {
      wx.navigateBack()
    } else {
      wx.switchTab({ url: '/pages/home/home' })
    }
  },

  async onLogout() {
    const yes = await util.confirm('退出后需重新登录才能下单，确定吗？')
    if (!yes) return
    auth.clear()
    util.toast('已退出')
    this.onShow()
  },
})
