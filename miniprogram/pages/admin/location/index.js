const util = require('../../../utils/util')

const DEFAULT_LAT = 22.5431
const DEFAULT_LNG = 114.0579

Page({
  data: {
    latitude: DEFAULT_LAT,
    longitude: DEFAULT_LNG,
    scale: 15,
    markers: [],
    name: '',
    address: '',
  },

  onLoad(options) {
    const lat = Number(options && options.lat)
    const lng = Number(options && options.lng)
    const latitude = Number.isFinite(lat) && lat !== 0 ? lat : DEFAULT_LAT
    const longitude = Number.isFinite(lng) && lng !== 0 ? lng : DEFAULT_LNG
    this.setData(
      {
        latitude,
        longitude,
        name: (options && options.name) || '',
        address: (options && options.address) || '',
      },
      () => this.refreshMarker()
    )
  },

  refreshMarker() {
    const { latitude, longitude } = this.data
    this.setData({
      markers: [
        {
          id: 1,
          latitude,
          longitude,
          width: 36,
          height: 36,
          callout: {
            content: this.data.name || '门店位置',
            color: '#1F2A22',
            fontSize: 12,
            borderRadius: 8,
            bgColor: '#FFFFFF',
            padding: 6,
            display: 'ALWAYS',
          },
        },
      ],
    })
  },

  /** 点地图任意位置直接选点（map 的 bindtap 会带回经纬度，不需要定位权限） */
  onMapTap(e) {
    const lat = e && e.detail && e.detail.latitude
    const lng = e && e.detail && e.detail.longitude
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return
    this.setData({ latitude: lat, longitude: lng }, () => this.refreshMarker())
  },

  /** 尝试定位到当前位置；没有权限也不阻塞手动点地图 */
  onLocate() {
    wx.getLocation({
      type: 'gcj02',
      success: (res) => {
        this.setData({ latitude: res.latitude, longitude: res.longitude, scale: 17 }, () =>
          this.refreshMarker()
        )
        util.toast('已定位到当前位置')
      },
      fail: () => {
        util.toast('无法获取当前定位，请直接在地图上点选')
      },
    })
  },

  onName(e) {
    this.setData({ name: e.detail.value })
  },

  onAddress(e) {
    this.setData({ address: e.detail.value })
  },

  onConfirm() {
    const { latitude, longitude, name, address } = this.data
    const pages = getCurrentPages()
    const prev = pages.length >= 2 ? pages[pages.length - 2] : null
    if (prev && typeof prev.setShopLocation === 'function') {
      prev.setShopLocation({
        latitude,
        longitude,
        locationName: name || '门店位置',
        address,
      })
    }
    wx.navigateBack()
  },
})
