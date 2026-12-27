/**
 * 自定义 tabBar
 * 结构：上方「扫码开门」悬浮胶囊 + 下方 4 个 tab（首页 / 服务 / 记录 / 我的）
 * 说明：fixed 固定在屏幕底部，不随页面滚动；「扫码开门」在任何 tab 页都能一键呼起扫码
 */
const util = require('../utils/util')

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

    /** 扫码开门：与首页 onScanDoor 同一套二维码解析规则 */
    onScanDoor() {
      wx.scanCode({
        onlyFromCamera: true,
        scanType: ['qrCode'],
        success: (res) => this.handleScanResult((res && res.result) || ''),
        fail: (err) => {
          const msg = (err && err.errMsg) || ''
          if (msg.indexOf('cancel') > -1) return // 用户主动取消，不提示
          util.toast('未获得相机权限，请在设置中允许使用摄像头')
        },
      })
    },

    handleScanResult(raw) {
      const text = String(raw || '').trim()
      if (!text) {
        util.toast('二维码内容为空')
        return
      }
      // 门码：bay=bay_1 / bayId=bay_1 / bay:bay_1 / 纯 bay_1 → 统一进扫码开门页（MQTT 开门）
      const b = text.match(/[?&]bay(?:Id)?=([^&#]+)/) || text.match(/^bay[:=](.+)$/) || text.match(/^bay_\w+$/)
      if (b) {
        const bayId = b[1] ? decodeURIComponent(b[1]) : text
        wx.navigateTo({ url: `/pages/gate/gate?bay=${bayId}` })
        return
      }
      // 订单码：URL 参数 orderId= 或纯订单号 → 按订单状态跳转（与首页保持一致）
      const m = text.match(/[?&]orderId=([^&#]+)/)
      const orderId = m ? decodeURIComponent(m[1]) : (/^JJ[0-9A-Za-z]+$/.test(text) ? text : '')
      if (orderId) {
        wx.navigateTo({ url: `/pages/door/door?orderId=${orderId}` })
        return
      }
      util.toast('未识别的二维码，请扫工位门码')
    },
  },
})
