/**
 * 门店角色与权限
 *
 * 角色说明：
 *   owner —— 店主，可看全部数据、可退款、可调整余额
 *   staff —— 店员，可叫号、核销、开工位，不能退款
 *   空    —— 普通用户，看不到管理端入口
 *
 * ⚠️ 前端角色只用于「隐藏入口、少走弯路」，绝不是安全边界。
 *    真正的权限校验必须在云函数里做（见 cloudfunctions/api/index.js 的 requireStaff）。
 */

const auth = require('./auth')

const KEY_ROLE = 'jingjie_staff_role'

/** 本地演示模式：默认授予店主权限，方便零配置体验管理端 */
const DEMO_ROLE = 'owner'

function isCloud() {
  const g = getApp()
  return !!(g && g.globalData && g.globalData.dataSource === 'cloud')
}

/** 当前角色：本地演示默认 owner；云端以 fetchRole() 拉取结果为准 */
function role() {
  try {
    const cached = wx.getStorageSync(KEY_ROLE)
    if (cached) return cached
  } catch (e) {
    // storage 异常时降级，不阻断页面
  }
  return isCloud() ? '' : DEMO_ROLE
}

function saveRole(r) {
  try {
    wx.setStorageSync(KEY_ROLE, r || '')
  } catch (e) {
    // 忽略
  }
  return r || ''
}

function clearRole() {
  try {
    wx.removeStorageSync(KEY_ROLE)
  } catch (e) {
    // 忽略
  }
}

function isStaff() {
  const r = role()
  return r === 'owner' || r === 'staff'
}

function isOwner() {
  return role() === 'owner'
}

function roleLabel() {
  const r = role()
  if (r === 'owner') return '店主'
  if (r === 'staff') return '店员'
  return '普通用户'
}

/**
 * 从云端拉取角色并缓存。
 * 云端未配置任何店员时，第一个调用者不会自动获得权限——必须由店主在后台分配，
 * 这是为了避免「谁先打开谁就是管理员」的越权漏洞。
 */
async function fetchRole() {
  if (!isCloud()) {
    saveRole(DEMO_ROLE)
    return DEMO_ROLE
  }
  try {
    const db = require('./db')
    const res = await db.staffWhoAmI()
    saveRole((res && res.role) || '')
    return (res && res.role) || ''
  } catch (e) {
    return role()
  }
}

/**
 * 管理端页面统一入口校验。
 * 非店员直接拦下并退回上一页，避免通过分享链接直达管理页。
 */
async function guard() {
  await fetchRole()
  if (isStaff()) return true
  wx.showModal({
    title: '无访问权限',
    content: '门店管理仅对店员开放，如需开通请联系店长。',
    showCancel: false,
    confirmText: '知道了',
    confirmColor: '#0B6E8F',
    complete: () => {
      const pages = getCurrentPages()
      if (pages.length > 1) {
        wx.navigateBack()
      } else {
        wx.switchTab({ url: '/pages/home/home' })
      }
    },
  })
  return false
}

module.exports = {
  role,
  roleLabel,
  saveRole,
  clearRole,
  isStaff,
  isOwner,
  fetchRole,
  guard,
  isCloud,
}
