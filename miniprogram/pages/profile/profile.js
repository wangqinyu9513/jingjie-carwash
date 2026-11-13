const db = require('../../utils/db')
const auth = require('../../utils/auth')
const store = require('../../utils/store')
const staff = require('../../utils/staff')
const util = require('../../utils/util')

const CURRENT_USER = 'u_demo_001'

Page({
  data: {
    isLoggedIn: false,
    user: {},
    avatarText: '净',
    balanceText: '0.00',
    orderCount: 0,
    bookingCount: 0,
    unreadCount: 0,
    hasGift: true,
    shop: {},
    showDebug: false,
    dataSourceText: '本机演示数据',
    isStaff: false,
    roleText: '',
  },

  onShow() {
    this.load()
  },

  async load() {
    // 云端首次进入时角色缓存为空，拉一次再渲染，避免管理入口时隐时现
    if (staff.isCloud() && !staff.role()) {
      await staff.fetchRole().catch(() => '')
    }

    const app = getApp()
    const isCloud = app.globalData.dataSource === 'cloud'
    const userId = auth.userId() || CURRENT_USER

    try {
      const [summary, orders, bookings, notices] = await Promise.all([
        db.getHomeSummary(userId),
        db.listOrders(userId),
        db.listBookings(userId),
        db.listMessages(userId),
      ])

      const user = (store.getUser && store.getUser(userId)) || {}

      this.setData({
        isLoggedIn: auth.isLoggedIn(),
        user,
        avatarText: (user.nickName || '净').slice(0, 1),
        balanceText: util.money(summary.balance),
        orderCount: (orders || []).filter((o) => o.status === 'done').length,
        bookingCount: (bookings || []).filter((b) => b.status === 'confirmed').length,
        unreadCount: (notices || []).filter((n) => !n.read).length,
        shop: summary.notices ? store.getShop() : {},
        showDebug: !isCloud,
        dataSourceText: isCloud ? '云端数据' : '本机演示数据',
        isStaff: staff.isStaff(),
        roleText: staff.roleLabel(),
      })
    } catch (e) {
      util.toast(e.message || '加载失败')
    }
  },

  onLogin() {
    wx.navigateTo({ url: '/pages/login/login' })
  },

  goRecharge() {
    wx.navigateTo({ url: '/pages/recharge/recharge' })
  },

  goRecords() {
    wx.switchTab({ url: '/pages/records/records' })
  },

  goMessages() {
    wx.navigateTo({ url: '/pages/messages/messages' })
  },

  goStaff() {
    wx.navigateTo({ url: '/pages/staff/staff' })
  },

  /** 门店管理后台（独立分包，首次进入会自动下载） */
  goAdmin() {
    wx.navigateTo({ url: '/pages/admin/index/index' })
  },

  /** 绑定/修改车牌 */
  async onEditCar() {
    const user = this.data.user || {}
    wx.showModal({
      title: '绑定车牌',
      editable: true,
      placeholderText: '例如 苏A·8D6K2',
      content: user.carNo || '',
      confirmColor: '#0B6E8F',
      success: async (res) => {
        if (!res.confirm) return
        const carNo = (res.content || '').trim().toUpperCase()
        if (carNo.length < 5) {
          util.toast('请输入完整车牌号')
          return
        }
        try {
          const userId = auth.userId() || CURRENT_USER
          if (store.upsertUser) store.upsertUser({ id: userId, carNo })
          util.toast('车牌已保存')
          this.load()
        } catch (e) {
          util.toast(e.message || '保存失败')
        }
      },
    })
  },

  onCall() {
    const phone = (this.data.shop && this.data.shop.phone) || ''
    if (!phone) {
      util.toast('门店电话待配置，请在 app.js 的 shopInfo.phone 中填写')
      return
    }
    wx.makePhoneCall({ phoneNumber: phone })
  },

  onNavigate() {
    const shop = this.data.shop || {}
    if (!shop.latitude || !shop.longitude) {
      util.toast('门店坐标待配置，请在 utils/store.js 的 shop 中填写经纬度')
      return
    }
    wx.openLocation({
      latitude: Number(shop.latitude),
      longitude: Number(shop.longitude),
      name: shop.name + ' ' + shop.branch,
      address: shop.address,
      scale: 18,
    })
  },

  onAbout() {
    wx.showModal({
      title: '关于与规则',
      content:
        '净界自助洗车 v1.0.0\n\n· 储值为预付消费，赠送金额不可提现、不可开票\n· 自助工位按次计费，超时自动结束\n· 洗车过程中如遇设备故障，请及时联系门店退还本次费用',
      showCancel: false,
      confirmColor: '#0B6E8F',
    })
  },

  async onReset() {
    const yes = await util.confirm('将清空本机所有订单、余额与预约数据，恢复到初始演示状态。确定吗？', '重置演示数据')
    if (!yes) return
    try {
      store.reset()
      util.toast('已重置')
      this.load()
    } catch (e) {
      util.toast('重置失败')
    }
  },

  async onLogout() {
    const yes = await util.confirm('退出后需重新登录才能下单，确定吗？')
    if (!yes) return
    auth.clear()
    util.toast('已退出')
    this.load()
  },
})
