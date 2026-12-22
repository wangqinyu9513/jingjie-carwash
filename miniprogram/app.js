const store = require('./utils/store')
const auth = require('./utils/auth')

App({
  globalData: {
    /**
     * 数据源开关（核心配置）
     *   'local' —— 本机 storage，零配置即可跑通全部流程，适合开发与演示
     *   'cloud' —— 微信云开发（云函数 api + 云数据库 + 云存储），需正式 AppID 并开通环境
     * 切换前请先阅读 docs/04-云开发部署指南.md
     */
    dataSource: 'cloud',

    /**
     * 云开发环境 ID（形如 jingjie-prod-3gk2abcd，不是环境名称）
     * 留空则使用当前账号的默认环境——单环境没事，多环境会连错，建议显式填写。
     * 在哪拿：开发者工具 → 云开发 → 设置 → 环境设置 → 环境 ID
     */
    /**
     * 云开发环境 ID（2026-12-21 由用户提供的完整环境 ID）
     * 控制台：云开发 → 设置 → 环境设置 → 环境 ID
     */
    cloudEnv: 'typical-elephant-d6el8i5dd205766',

    shopName: '净界自助洗车 · 城东旗舰店',

    /**
     * 订阅消息模板 ID（留空则不弹订阅授权，功能自动降级为轮询）
     * 获取方式：微信公众平台 → 订阅消息 → 选用模板 → 复制模板 ID
     * 三个模板都不填也能正常跑，只是用户收不到微信通知。
     */
    tplQueueCalled: '',   // 排队叫号提醒
    tplOrderDone: '',     // 服务完成通知
    tplRechargeOk: '',    // 充值到账通知

    // 当前用户。未登录时为空，登录后由 auth.save() 写入
    userId: '',
    isLoggedIn: false,

    // 「记录」页默认 tab：orders | bookings | balance
    recordsTab: 'orders',

    // 门店信息：上线前请把地址、电话、经纬度换成真实值，
    // 之后「联系门店 / 导航到店」会自动生效，无需改页面代码。
    shopInfo: {
      address: '城东旗舰店 · 详细门牌号待配置',
      hours: '08:00 - 21:00（全年无休）',
      bays: '3 个工位 · 2 自助 / 1 人工',
      phone: '',
      latitude: null,
      longitude: null,
    },
  },

  onLaunch() {
    // 本地模式：首次启动播种演示数据
    if (this.globalData.dataSource === 'local') {
      try {
        store.read()
      } catch (e) {
        console.warn('[净界] 初始化本地数据失败', e)
      }
    } else if (wx.cloud) {
      try {
        const opt = { traceUser: true }
        // 显式指定环境：多环境下不指定会连到默认环境，排查起来很费时间
        if (this.globalData.cloudEnv) {
          opt.env = this.globalData.cloudEnv
        } else {
          console.warn('[净界] 未配置 cloudEnv，将使用默认云环境；多环境时请显式填写')
        }
        wx.cloud.init(opt)
      } catch (e) {
        console.error('[净界] 云开发初始化失败，请检查是否已在开发者工具中开通云开发环境', e)
      }
    }

    // cloud 模式预取门店角色：「我的」页据此决定是否展示管理入口。
    // 未配置店员时返回空角色，入口不显示——权限只在服务端授予。
    if (this.globalData.dataSource === 'cloud') {
      try {
        require('./utils/staff').fetchRole().catch(() => {})
      } catch (e) {
        console.warn('[净界] 预取门店角色失败', e)
      }
    }

    // 恢复登录态。cloud 模式下这里应改为向服务端校验 token 是否仍有效
    const session = auth.current()
    if (session && session.userId) {
      this.globalData.userId = session.userId
      this.globalData.isLoggedIn = true
    } else if (this.globalData.dataSource === 'cloud') {
      // 首次进入自动静默登录：只换取微信身份，不读取昵称/头像/手机号（合规，不弹窗）
      auth
        .silentLogin()
        .then((s) => {
          this.globalData.userId = s.userId
          this.globalData.isLoggedIn = true
        })
        .catch((e) => console.warn('[净界] 静默登录失败（可手动进「我的」登录）', e))
    }
  },

  onShow(options) {
    // 审计/运营：每次进入小程序上报一次访问（云开发由云函数统一计数，本地演示走 storage）
    this.reportVisit(options || {})
  },

  onError(err) {
    console.error('[净界] 未捕获异常', err)
  },

  /** 记录访问（fire-and-forget，失败不打扰用户） */
  reportVisit(options) {
    const g = this.globalData
    try {
      if (g.dataSource === 'cloud') {
        // 选一个确定存在的 action 携带 visit 标记：云函数会在审计里顺带做 DAU 统计。
        // onShow 可能被反复触发（切后台回来），5 分钟内不重复上报，避免刷高访问量。
        const dbMod = require('./utils/db')
        if (Date.now() - dbMod.lastVisitAt() < 5 * 60 * 1000) return
        dbMod
          .call('api', { action: 'catalog.get', payload: { visit: true, scene: (options && options.scene) || '' } })
          .catch(() => {})
      } else {
        require('./utils/store').recordVisitLocal()
      }
    } catch (e) {
      console.warn('[净界] 访问上报失败', e)
    }
  },
})
