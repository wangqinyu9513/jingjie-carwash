const db = require('../../../utils/db')
const staff = require('../../../utils/staff')
const util = require('../../../utils/util')

let uid = 0
const nextKey = () => 'p' + ++uid

Page({
  data: {
    ready: false,
    canEdit: false,
    loading: false,
    saving: false,
    plans: [],
    preview: [],
  },

  async onLoad() {
    const allowed = await staff.guard()
    if (!allowed) return
    this.setData({ ready: true, canEdit: staff.isOwner() })
    this.load()
  },

  onShow() {
    if (this.data.ready && this.loadedOnce) this.load()
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },

  async load() {
    if (this.data.loading) return
    this.setData({ loading: true })
    try {
      const list = await db.adminRechargePlans()
      this.loadedOnce = true
      this.setData(
        {
          plans: (list || []).map((p) => ({
            key: nextKey(),
            amount: p.amount === undefined || p.amount === null ? '' : String(p.amount),
            gift: p.gift === undefined || p.gift === null ? '0' : String(p.gift),
          })),
        },
        () => this.refreshPreview()
      )
    } catch (e) {
      util.toast(e.message || '加载失败')
    } finally {
      this.setData({ loading: false })
    }
  },

  /** 用户端效果预览（按金额从小到大，过滤掉没填金额的行） */
  refreshPreview() {
    const preview = this.data.plans
      .map((p) => ({
        key: p.key,
        amount: Number(p.amount) || 0,
        gift: Number(p.gift) || 0,
        amountText: util.money(Number(p.amount) || 0),
        giftText: util.money(Number(p.gift) || 0),
      }))
      .filter((x) => x.amount > 0)
      .sort((a, b) => a.amount - b.amount)
    this.setData({ preview })
  },

  onInput(e) {
    if (!this.data.canEdit) return
    const { index, key } = e.currentTarget.dataset
    if (!key) return
    this.setData({ ['plans[' + index + '].' + key]: e.detail.value }, () => this.refreshPreview())
  },

  onAdd() {
    if (!this.data.canEdit || this.data.plans.length >= 9) return
    const plans = this.data.plans.concat([{ key: nextKey(), amount: '', gift: '0' }])
    this.setData({ plans }, () => this.refreshPreview())
  },

  onRemove(e) {
    if (!this.data.canEdit) return
    const index = Number(e.currentTarget.dataset.index)
    const plans = this.data.plans.slice()
    plans.splice(index, 1)
    this.setData({ plans }, () => this.refreshPreview())
  },

  async onSave() {
    if (!this.data.canEdit || this.data.saving) return
    const raw = this.data.plans || []
    if (!raw.length) {
      util.toast('至少设置 1 个充值档位')
      return
    }
    // 先在本地把每档校验清楚，避免保存后才发现哪一档不对
    const plans = []
    const seen = {}
    for (let i = 0; i < raw.length; i++) {
      const no = i + 1
      const amount = Math.round(Number(String(raw[i].amount || '').trim()) * 100) / 100
      const gift = Math.round(Number(String(raw[i].gift || '').trim() || 0) * 100) / 100
      if (!Number.isFinite(amount) || amount < 10 || amount > 5000) {
        util.toast(`第 ${no} 档：充值金额需在 10~5000 元之间`)
        return
      }
      if (!Number.isFinite(gift) || gift < 0 || gift > amount) {
        util.toast(`第 ${no} 档：赠送金额需在 0~${amount} 元之间`)
        return
      }
      if (seen[amount]) {
        util.toast(`第 ${no} 档：充值金额 ¥${amount} 与前面档位重复`)
        return
      }
      seen[amount] = 1
      plans.push({ amount, gift })
    }

    this.setData({ saving: true })
    try {
      const saved = await db.saveRechargePlans(plans)
      const list = Array.isArray(saved) && saved.length ? saved : plans
      this.setData(
        {
          saving: false,
          plans: list.map((p) => ({
            key: nextKey(),
            amount: String(p.amount),
            gift: String(p.gift),
          })),
        },
        () => this.refreshPreview()
      )
      util.toast('已保存，用户端充值页即时生效')
    } catch (e) {
      this.setData({ saving: false })
      util.toast((e && e.message) || '保存失败')
    }
  },
})
