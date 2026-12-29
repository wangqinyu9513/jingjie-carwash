/**
 * 自定义 tabBar：4 个 tab（首页 / 服务 / 记录 / 我的）
 * fixed 固定在屏幕底部，不随页面滚动；扫码开门只在首页内容流中提供
 * 2026-12-29：白底 152rpx，选中项深绿实心圆 + 白图标（与首页定稿一致）
 */
Component({
  data: {
    selected: 0,
    list: [
      { pagePath: '/pages/home/home', text: '首页', icon: 'home' },
      { pagePath: '/pages/services/services', text: '服务', icon: 'service' },
      { pagePath: '/pages/records/records', text: '记录', icon: 'record' },
      { pagePath: '/pages/profile/profile', text: '我的', icon: 'mine' },
    ],
  },

  methods: {
    onTabTap(e) {
      const idx = Number(e.currentTarget.dataset.index)
      const item = this.data.list[idx]
      if (!item || idx === this.data.selected) return
      wx.switchTab({ url: item.pagePath })
    },
  },
})
