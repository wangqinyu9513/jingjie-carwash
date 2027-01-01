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
    avatarText: '塔',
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
    // 2027-01-01：修改昵称弹层 + 隐私授权提示
    editOpen: false,
    nickDraft: '',
    savingNick: false,
    needPrivacy: false,
  },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().setData({ selected: 3 })
    this.checkPrivacy()
    this.load()
  },

  /** 检查是否需要先同意《用户隐私保护指引》（头像/昵称等能力在未同意时会被微信拦截） */
  checkPrivacy() {
    if (!wx.getPrivacySetting) return
    try {
      wx.getPrivacySetting({
        success: (res) => this.setData({ needPrivacy: !!(res && res.needAuthorization) }),
      })
    } catch (e) {
      // 低版本基础库忽略
    }
  },

  /** 同意隐私保护指引（官方隐私授权弹窗） */
  onAgreePrivacy() {
    if (wx.requirePrivacyAuthorize) {
      wx.requirePrivacyAuthorize({
        success: () => {
          this.setData({ needPrivacy: false })
          util.toast('已同意，可更换头像和昵称')
        },
        fail: () => {
          util.toast('需要同意隐私保护指引后才能使用该功能')
        },
      })
      return
    }
    this.setData({ needPrivacy: false })
    util.toast('请重新点击头像或昵称重试')
  },

  noop() {},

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
        avatarText: (user.nickName || '塔').slice(0, 1),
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


  /**
   * 点头像时先处理登录与隐私授权（2027-01-01）：
   * 以前只在回调里拦截，用户点完没反应也不知道原因；这里同步检查，
   * 未同意隐私指引时直接调起官方授权弹窗，同意后再点头像即可选照片。
   */
  onAvatarTap() {
    if (!auth.isLoggedIn()) {
      this.onLogin()
      return
    }
    if (!this.data.needPrivacy) return
    if (wx.requirePrivacyAuthorize) {
      wx.requirePrivacyAuthorize({
        success: () => {
          this.setData({ needPrivacy: false })
          util.toast('已同意，请再点一次头像选择照片')
        },
        fail: () => util.toast('需要同意《用户隐私保护指引》后才能更换头像'),
      })
    } else {
      util.toast('请先点击上方「同意」后再换头像')
    }
  },

  /**
   * 更换头像（2027-01-01）：官方头像填写能力
   * WXML 用 button open-type="chooseAvatar" 触发，用户可选「微信头像 / 从相册选择 / 拍照」，
   * 回调 e.detail.avatarUrl 是临时文件 → db.saveAvatar 上传自建 MinIO 并写 users.avatarUrl。
   */
  async onChooseAvatar(e) {
    // 基础库 2.24.4 起：图片未通过微信内容安全检测时不会返回头像路径
    const path = (e && e.detail && e.detail.avatarUrl) || ''
    if (!auth.isLoggedIn()) {
      this.onLogin()
      return
    }
    if (this.data.needPrivacy) {
      util.toast('请先同意《用户隐私保护指引》（点上方「同意」）')
      return
    }
    if (!path) {
      util.toast('未获取到头像图片，请重试')
      return
    }
    if (this.avatarPicking) return
    this.avatarPicking = true
    wx.showLoading({ title: '正在保存头像', mask: true })
    let okMsg = ''
    let errMsg = ''
    try {
      const saved = await db.saveAvatar(path)
      const fileID = (saved && saved.avatarUrl) || ''
      const url = fileID ? await db.fileUrl(fileID) : path
      this.setData({ avatarUrl: url })
      okMsg = '头像已更新'
    } catch (err) {
      errMsg = (err && err.message) || '头像保存失败'
    }
    // 先关 loading 再 toast（hideLoading 会同时关闭 toast）
    wx.hideLoading()
    this.avatarPicking = false
    util.toast(okMsg || errMsg)
  },

  /** 打开修改昵称弹层 */
  onEditProfile() {
    if (!auth.isLoggedIn()) {
      this.onLogin()
      return
    }
    this.setData({ editOpen: true, nickDraft: (this.data.user && this.data.user.nickName) || '' })
  },

  onEditClose() {
    if (this.data.savingNick) return
    this.setData({ editOpen: false })
  },

  onNickInput(e) {
    this.setData({ nickDraft: (e && e.detail && e.detail.value) || '' })
  },

  /** 保存昵称：form submit 取 input type="nickname" 的值（兼容微信安全检测异步清空） */
  async onSaveNick(e) {
    const fromForm = e && e.detail && e.detail.value ? e.detail.value.nickName : undefined
    const raw = String(fromForm != null ? fromForm : (this.data.nickDraft || ''))
    const name = raw.replace(/\s+/g, ' ').trim()
    if (!name) {
      util.toast('请输入昵称')
      return
    }
    if (Array.from(name).length > 20) {
      util.toast('昵称最多 20 个字')
      return
    }
    if (name === ((this.data.user && this.data.user.nickName) || '')) {
      this.setData({ editOpen: false })
      return
    }
    if (this.data.savingNick) return
    this.setData({ savingNick: true })
    try {
      const res = await db.saveNickname(name)
      const finalName = (res && res.nickName) || name
      this.setData({
        'user.nickName': finalName,
        avatarText: Array.from(finalName)[0] || '塔',
        nickDraft: finalName,
        editOpen: false,
        savingNick: false,
      })
      util.toast('昵称已更新')
    } catch (err) {
      this.setData({ savingNick: false })
      util.toast((err && err.message) || '昵称保存失败')
    }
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
