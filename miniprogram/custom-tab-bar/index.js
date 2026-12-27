/**
 * 自定义 tabBar：4 个 tab（首页 / 服务 / 记录 / 我的）
 * fixed 固定在屏幕底部，不随页面滚动；扫码开门只在首页内容流中提供
 */
Component({
  data: {
    selected: 0,
    list: [
      { pagePath: '/pages/home/home', text: '首页' },
      { pagePath: '/pages/services/services', text: '服务' },
      { pagePath: '/pages/records/records', text: '记录' },
      { pagePath: '/pages/profile/profile', text: '我的' },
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
