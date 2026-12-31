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
    avatarUrl: '',
    totalBalanceText: '0.00',
    orderCount: 0,
    bookingCount: 0,
    unreadCount: 0,
    hasGift: true,
    shop: {},
    showDebug: false,
    dataSourceText: '本机演示数据',
    isStaff: false,
    roleText: '',
    plates: [],
    plateSummary: '未绑定',
  },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().setData({ selected: 3 })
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
      const [summary, orders, bookings, notices, profile, catalog] = await Promise.all([
        db.getHomeSummary(userId),
        db.listOrders(userId),
        db.listBookings(userId),
        db.listMessages(userId),
        db.getProfile(userId),
        db.getCatalog(),
      ])

      const plates = (profile && profile.plates) || []
      const carNo = (profile && profile.carNo) || plates[0] || ''
      const user = {
        nickName: (profile && profile.nickName) || '',
        phone: (profile && profile.phone) || '',
        carNo,
      }
      const avatarUrl = (profile && profile.avatarUrl) ? await db.fileUrl(profile.avatarUrl) : ''

      this.setData({
        isLoggedIn: auth.isLoggedIn(),
        user,
        plates,
        plateSummary: plates.length > 1 ? `${carNo} 等 ${plates.length} 辆` : (carNo || '未绑定'),
        avatarText: (user.nickName || '净').slice(0, 1),
        avatarUrl,
        totalBalanceText: util.money(
          summary.totalBalance != null
            ? summary.totalBalance
            : Number(summary.balance || 0) + Number(summary.giftBalance || 0)
        ),
        orderCount: (orders || []).filter((o) => o.status === 'done').length,
        bookingCount: (bookings || []).filter((b) => b.status === 'pending' || b.status === 'confirmed').length,
        unreadCount: (notices || []).filter((n) => !n.read).length,
        shop: (catalog && catalog.shop) || {},
        showDebug: !isCloud,
        dataSourceText: isCloud ? '云端数据' : '本机演示数据',
        isStaff: staff.isStaff(),
        roleText: staff.roleLabel(),
      })
    } catch (e) {
      util.toast(e.message || '加载失败')
    }
  },


  /** 点头像换头像（与首页会员卡同一套：wx.chooseAvatar → 上传 → 存档案） */
  onAvatarTap() {
    if (!this.data.isLoggedIn) {
      this.onLogin()
      return
    }
    if (this.avatarPicking) return
    this.avatarPicking = true
    if (!wx.chooseAvatar) {
      this.avatarPicking = false
      util.toast('当前版本暂不支持更换头像')
      return
    }
    wx.chooseAvatar({
      success: async (res) => {
        const path = (res && res.avatarUrl) || ''
        if (!path) {
          this.avatarPicking = false
          return
        }
        wx.showLoading({ title: '正在保存头像', mask: true })
        try {
          await db.saveAvatar(path)
          const url = await db.fileUrl(path)
          this.setData({ avatarUrl: url })
          util.toast('头像已更新')
        } catch (e) {
          util.toast((e && e.message) || '头像保存失败')
        } finally {
          this.avatarPicking = false
          wx.hideLoading()
        }
      },
      fail: () => {
        this.avatarPicking = false
      },
    })
  },

  onLogin() {
    wx.navigateTo({ url: '/pages/login/login' })
  },

  goRecharge() {
    wx.navigateTo({ url: '/pages/recharge/recharge' })
  },

  /** 我的钱包：总余额（储值 + 赠送）、充值与明细入口 */
  goWallet() {
    wx.navigateTo({ url: '/pages/wallet/wallet' })
  },

  /** 跳记录页并指定 tab：orders 洗车订单 / bookings 我的预约 */

  goRecords(e) {
    const tab = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.tab) || 'orders'
    const app = getApp()
    if (app && app.globalData) app.globalData.recordsTab = tab
    wx.switchTab({ url: '/pages/records/records' })
  },

  goMessages() {
    wx.navigateTo({ url: '/pages/messages/messages' })
  },

  /** 门店管理后台（独立分包，首次进入会自动下载） */
  goAdmin() {
    wx.navigateTo({ url: '/pages/admin/index/index' })
  },

  /** 车牌是否合法：5-10 位，只允许汉字 / 字母 / 数字 / · */
  isValidPlate(p) {
    const v = String(p || '')
    return v.length >= 5 && v.length <= 10 && /^[0-9A-Z\u4e00-\u9fa5·]+$/.test(v)
  },

  /** 保存车牌列表与默认车牌 */
  async savePlates(plates, carNo) {
    try {
      await db.savePlates(plates, carNo)
      util.toast('车牌已保存')
      this.load()
    } catch (e) {
      util.toast(e.message || '保存失败')
    }
  },

  /** 车牌管理：切换默认车牌 / 添加车辆 / 删除车辆（最多 4 辆） */
  async onEditCar() {
    const plates = this.data.plates || []
    if (!plates.length) {
      this.addPlate()
      return
    }
    const items = plates.map((p) => `设为默认：${p}`)
    items.push('＋ 添加车牌')
    if (plates.length > 1) items.push('删除车牌')
    wx.showActionSheet({
      itemList: items,
      success: (res) => {
        const idx = res.tapIndex
        if (idx < plates.length) {
          if (plates[idx] === this.data.user.carNo) {
            util.toast('当前已是默认车牌')
            return
          }
          this.savePlates(plates, plates[idx])
        } else if (idx === plates.length) {
          this.addPlate()
        } else {
          this.chooseDeletePlate()
        }
      },
    })
  },

  /** 添加一辆车并设为默认车牌 */
  addPlate() {
    if ((this.data.plates || []).length >= 4) {
      util.toast('最多绑定 4 辆车')
      return
    }
    wx.showModal({
      title: '添加车牌',
      editable: true,
      placeholderText: '例如 苏A·8D6K2',
      confirmColor: '#79933D',
      success: (res) => {
        if (!res.confirm) return
        const plate = String(res.content || '').trim().toUpperCase().replace(/\s+/g, '')
        if (!this.isValidPlate(plate)) {
          util.toast('请输入 5-10 位车牌号，如 苏A·8D6K2')
          return
        }
        const plates = (this.data.plates || []).slice()
        if (plates.indexOf(plate) >= 0) {
          util.toast('这个车牌已经添加过了')
          return
        }
        plates.push(plate)
        this.savePlates(plates, plate)
      },
    })
  },

  /** 选择要删除的车牌 */
  chooseDeletePlate() {
    const plates = this.data.plates || []
    wx.showActionSheet({
      itemList: plates.map((p) => `删除 ${p}`),
      success: (res) => {
        const plate = plates[res.tapIndex]
        wx.showModal({
          title: '删除车牌',
          content: `确定删除车牌 ${plate} 吗？`,
          confirmColor: '#C2402A',
          success: (m) => {
            if (!m.confirm) return
            const rest = plates.filter((p) => p !== plate)
            const carNo = this.data.user.carNo === plate ? (rest[0] || '') : this.data.user.carNo
            this.savePlates(rest, carNo)
          },
        })
      },
    })
  },

  onCall() {
    const phone = (this.data.shop && this.data.shop.phone) || ''
    if (!phone) {
      util.toast(staff.isCloud()
        ? '门店电话待配置，请在云开发控制台 settings.shop 中填写'
        : '门店电话待配置，请在 utils/store.js 的 shop 中填写')
      return
    }
    wx.makePhoneCall({ phoneNumber: phone })
  },

  onNavigate() {
    const shop = this.data.shop || {}
    if (!shop.latitude || !shop.longitude) {
      util.toast(staff.isCloud()
        ? '门店坐标待配置，请在云开发控制台 settings.shop 中填写经纬度'
        : '门店坐标待配置，请在 utils/store.js 的 shop 中填写经纬度')
      return
    }
    wx.openLocation({
      latitude: Number(shop.latitude),
      longitude: Number(shop.longitude),
      name: [shop.name, shop.branch].filter(Boolean).join(' '),
      address: shop.address,
      scale: 18,
    })
  },

  onAbout() {
    wx.showModal({
      title: '关于与规则',
      content:
        '塔塔车 v1.0.0\n\n· 储值为预付消费，赠送金额不可提现、不可开票\n· 自助工位按次计费，超时自动结束\n· 洗车过程中如遇设备故障，请及时联系门店退还本次费用',
      showCancel: false,
      confirmColor: '#79933D',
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
