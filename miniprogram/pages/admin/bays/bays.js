const db = require('../../../utils/db')
const staff = require('../../../utils/staff')
const util = require('../../../utils/util')

const STATUS_MAP = {
  idle: { text: '空闲', tag: 'ok', cls: 'idle' },
  busy: { text: '使用中', tag: 'accent', cls: 'busy' },
  disabled: { text: '已停用', tag: 'gray', cls: 'disabled' },
}

Page({
  data: {
    ready: false,
    bays: [],
    stats: { idle: 0, busy: 0, disabled: 0 },
  },

  async onLoad() {
    const allowed = await staff.guard()
    if (!allowed) return
    this.setData({ ready: true })
    this.load()
  },

  onShow() {
    if (this.data.ready && this.loadedOnce) this.load()
  },

  async load() {
    try {
      const list = await db.adminBays()
      this.loadedOnce = true
      const bays = (list || []).map((b) => {
        const s = STATUS_MAP[b.status] || { text: b.status, tag: 'gray', cls: 'idle' }
        return Object.assign({}, b, {
          statusText: s.text,
          tagClass: s.tag,
          statusClass: s.cls,
          typeText: b.type === 'self' ? '自助' : '人工',
        })
      })
      this.setData({
        bays,
        stats: {
          idle: bays.filter((b) => b.status === 'idle').length,
          busy: bays.filter((b) => b.status === 'busy').length,
          disabled: bays.filter((b) => b.status === 'disabled').length,
        },
      })
    } catch (e) {
      util.toast(e.message || '加载失败')
    }
  },

  async onToggle(e) {
    const { id, status, name } = e.currentTarget.dataset
    const toDisable = status !== 'disabled'
    const yes = await util.confirm(
      toDisable
        ? `${name} 停用后用户端将无法选择，确认停用？（保养、维修时使用）`
        : `确认恢复启用 ${name}？`,
      toDisable ? '停用工位' : '恢复工位'
    )
    if (!yes) return
    try {
      await db.toggleBay(id)
      util.toast(toDisable ? '已停用' : '已恢复')
      this.load()
    } catch (err) {
      util.toast(err.message || '操作失败')
    }
  },

  /** 强制释放：必须填原因，方便事后追责 */
  onRelease(e) {
    const { id, name, order } = e.currentTarget.dataset
    wx.showModal({
      title: `强制释放 ${name}`,
      editable: true,
      placeholderText: '填写原因，例如：设备故障、用户离场未结束',
      confirmText: '确认释放',
      confirmColor: '#C2402A',
      success: async (res) => {
        if (!res.confirm) return
        const reason = (res.content || '').trim()
        if (reason.length < 2) {
          util.toast('请填写释放原因')
          return
        }
        try {
          await db.releaseBay(id, reason)
          util.toast(order ? '已释放，订单已取消并退款' : '已释放')
          this.load()
        } catch (err) {
          util.toast(err.message || '操作失败')
        }
      },
    })
  },

  /** 手动开门：店主/店员控制门禁，只开门一次，不计费、不占工位（停用的工位不开） */
  async onOpenDoor(e) {
    const { id, name } = e.currentTarget.dataset
    const yes = await util.confirm(
      `确认打开 ${name} 的门？（只控制门禁，不计费、不占工位）`,
      '开门'
    )
    if (!yes) return
    try {
      await db.adminOpenBay(id)
      util.toast('已下发开门指令')
    } catch (err) {
      if (err && err.isOutdatedCloud) {
        util.showDeployGuide(err.rawMessage || 'admin.bay.open')
        return
      }
      util.toast(err.message || '开门失败')
    }
  },

  /** 空闲工位直接叫下一位：省掉「先去排号页找号码」这一步 */
  async onQueueHere(e) {
    const bayId = e.currentTarget.dataset.id
    try {
      const res = await db.adminQueue()
      const next = (res.waiting || [])[0]
      if (!next) {
        util.toast('当前无人排队')
        return
      }
      const bay = (this.data.bays || []).find((b) => b.id === bayId) || {}
      const yes = await util.confirm(
        `为 ${next.no}（${next.carNo || '未填车牌'}）叫号，并安排到 ${bay.name || '该工位'}？`,
        '叫号'
      )
      if (!yes) return
      await db.callQueue(next.id, bayId)
      util.toast(`${next.no} 已叫号`)
      this.load()
    } catch (err) {
      util.toast(err.message || '叫号失败')
    }
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },
})
