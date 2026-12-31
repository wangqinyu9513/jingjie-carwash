/**
 * 支付结果回调云函数：pay-notify
 *
 * ⚠️ 这是唯一可以给用户加余额的地方。安全要点（2026-12-31 加固）：
 *   1. 不信任回调/调用参数里的 resultCode、totalFee —— 任何已登录用户都能直接 wx.cloud.callFunction
 *      调用本函数伪造「支付成功」。一律调用 cloud.cloudPay.queryOrder 向微信查单：
 *      必须 tradeState=SUCCESS 且实付金额（分）与本地订单/充值单金额一致，才入账或核销。
 *   2. 幂等处理：同一单号重复回调不得重复加余额 / 重复核销。
 *   3. 只处理本地真实存在且处于 pending/unpaid 状态的记录，不信任前端传参。
 *
 * 支持三类单：
 *   - 储值充值：balance_logs（rechargeId=outTradeNo，type=recharge_pending）→ 加余额/赠送
 *   - 结束洗车微信支付结算：settings/wxpay_<settleOrderId>（type=gate_settle）→ pending → paid
 *   - 普通服务订单微信支付：orders/<outTradeNo>（payMethod=wxpay，status=unpaid）→ paid
 *
 * 官方文档：云开发微信支付「支付回调」
 *   https://developers.weixin.qq.com/miniprogram/dev/wxcloud/guide/wechatpay.html
 */

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command

const C = {
  USERS: 'users',
  ORDERS: 'orders',
  BALANCE_LOGS: 'balance_logs',
  SETTINGS: 'settings',
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100
}

function nonceStr32() {
  return (Math.random().toString(36).slice(2) + Date.now().toString(36) + Math.random().toString(36).slice(2)).slice(0, 32)
}

/**
 * 向微信支付查单核验订单是否真的已付款，并核对金额。
 * 返回 { state: 'paid'|'unpaid'|'error'|'unconfigured', totalFee, transactionId, reason }
 *   error = 查单请求本身失败（可让微信重试回调）；unpaid = 确定未付款/金额不符（忽略本次通知）
 */
async function queryPaid(outTradeNo, expectFen) {
  const mchId = process.env.WX_MCH_ID
  if (!mchId) return { state: 'unconfigured', reason: '未配置 WX_MCH_ID' }
  if (!outTradeNo) return { state: 'unpaid', reason: '缺少商户订单号' }
  if (!cloud.cloudPay || typeof cloud.cloudPay.queryOrder !== 'function') {
    return { state: 'error', reason: '当前 SDK 不支持 cloudPay.queryOrder' }
  }
  let res = null
  try {
    res = await cloud.cloudPay.queryOrder({ subMchId: mchId, outTradeNo, nonceStr: nonceStr32() })
  } catch (e) {
    return { state: 'error', reason: (e && e.message) || '查单请求失败' }
  }
  const data = (res && (res.respdata || res.data)) || res || {}
  const pick = (a, b) => (data[a] !== undefined ? data[a] : data[b])
  const returnCode = String(pick('returnCode', 'return_code') || '')
  const resultCode = String(pick('resultCode', 'result_code') || '')
  const tradeState = String(pick('tradeState', 'trade_state') || '')
  const totalFee = Number(pick('totalFee', 'total_fee'))
  const transactionId = String(pick('transactionId', 'transaction_id') || '')
  if ((returnCode && returnCode !== 'SUCCESS') || (resultCode && resultCode !== 'SUCCESS')) {
    return {
      state: 'unpaid', totalFee, transactionId,
      reason: String(pick('errCodeDes', 'err_code_des') || pick('returnMsg', 'return_msg') || '查单失败'),
    }
  }
  if (tradeState !== 'SUCCESS') {
    return { state: 'unpaid', totalFee, transactionId, reason: '交易状态 ' + (tradeState || '未知') }
  }
  if (totalFee !== Number(expectFen)) {
    return { state: 'unpaid', totalFee, transactionId, reason: `实付 ${totalFee} 分与应收 ${expectFen} 分不一致` }
  }
  return { state: 'paid', totalFee, transactionId, reason: '' }
}

exports.main = async (event = {}) => {
  const outTradeNo = event.outTradeNo || event.out_trade_no || ''
  console.log('[pay-notify] 收到支付通知', {
    outTradeNo,
    resultCode: event.resultCode,
    returnCode: event.returnCode,
    totalFee: event.totalFee,
  })

  if (!outTradeNo) {
    console.error('[pay-notify] 缺少商户订单号')
    return { errcode: 0, errmsg: 'ignored' }
  }

  // ---- 1) 结束洗车微信支付结算单核销（gate.finish payMethod:'wxpay' 预下单）----
  // 记录 key：settings / wxpay_<settleOrderId>，status: pending → paid
  // 金额以本地下单记录为准，并再向微信查单核对实付金额；用户/工位由下单时记录，不信任通知传参
  const settleRef = db.collection(C.SETTINGS).doc('wxpay_' + outTradeNo)
  const settleRes = await settleRef.get().catch(() => null)
  const settleDoc = settleRes && settleRes.data ? settleRes.data : null
  if (settleDoc && settleDoc.type === 'gate_settle') {
    if (settleDoc.status === 'paid' || settleDoc.status === 'done') {
      console.log('[pay-notify] 洗车结算单已处理，幂等跳过', { outTradeNo, status: settleDoc.status })
      return { errcode: 0, errmsg: 'ok' }
    }
    const expectSettle = Math.round(Number(settleDoc.amount || 0) * 100)
    const v = await queryPaid(outTradeNo, expectSettle)
    if (v.state === 'error') {
      console.error('[pay-notify] 洗车结算查单失败，稍后由微信重试', { outTradeNo, reason: v.reason })
      return { errcode: -1, errmsg: 'query failed' }
    }
    if (v.state !== 'paid') {
      console.warn('[pay-notify] 洗车结算未查到已付款，忽略本次通知（不核销）', { outTradeNo, reason: v.reason })
      return { errcode: 0, errmsg: 'not paid' }
    }
    const lock = await db.collection(C.SETTINGS).where({ _id: 'wxpay_' + outTradeNo, status: 'pending' }).update({
      data: { status: 'paid', transactionId: v.transactionId || '', paidAt: Date.now(), paidBy: 'notify' },
    })
    if (lock && lock.stats && lock.stats.updated > 0) {
      console.log('[pay-notify] 洗车结算支付成功（已查单核验）', { outTradeNo, amount: settleDoc.amount })
    } else {
      console.log('[pay-notify] 洗车结算支付回调已处理（并发/重复）', outTradeNo)
    }
    return { errcode: 0, errmsg: 'ok' }
  }

  // ---- 2) 普通服务订单微信支付（order.create payMethod:'wxpay' 下单）----
  // 下单时 status=unpaid；只有微信查单确认已付、金额等于订单金额，才置为 paid
  const orderRef = db.collection(C.ORDERS).doc(outTradeNo)
  const orderRes = await orderRef.get().catch(() => null)
  const orderDoc = orderRes && orderRes.data ? orderRes.data : null
  if (orderDoc && orderDoc.payMethod === 'wxpay') {
    if (orderDoc.status !== 'unpaid') {
      console.log('[pay-notify] 订单非待支付状态，幂等跳过', { outTradeNo, status: orderDoc.status })
      return { errcode: 0, errmsg: 'ok' }
    }
    const expectOrderFee = Math.round(Number(orderDoc.price || orderDoc.totalPrice || 0) * 100)
    const v = await queryPaid(outTradeNo, expectOrderFee)
    if (v.state === 'error') {
      console.error('[pay-notify] 订单查单失败，稍后由微信重试', { outTradeNo, reason: v.reason })
      return { errcode: -1, errmsg: 'query failed' }
    }
    if (v.state !== 'paid') {
      console.warn('[pay-notify] 订单未查到已付款，忽略本次通知', { outTradeNo, reason: v.reason })
      return { errcode: 0, errmsg: 'not paid' }
    }
    const lock = await db.collection(C.ORDERS).where({ _id: outTradeNo, status: 'unpaid' }).update({
      data: {
        status: 'paid',
        paidAt: Date.now(),
        transactionId: v.transactionId || '',
        wxpayOrderId: outTradeNo,
        wxpayPaid: round2(expectOrderFee / 100),
      },
    })
    if (lock && lock.stats && lock.stats.updated > 0) {
      console.log('[pay-notify] 普通订单微信支付成功（已查单核验）', { outTradeNo, amount: round2(expectOrderFee / 100) })
    } else {
      console.log('[pay-notify] 订单支付通知已处理（并发/重复）', outTradeNo)
    }
    return { errcode: 0, errmsg: 'ok' }
  }

  // ---- 3) 储值充值 ----
  const logs = await db
    .collection(C.BALANCE_LOGS)
    .where({ rechargeId: outTradeNo, status: 'pending' })
    .limit(1)
    .get()

  if (!logs.data.length) {
    // 已处理过（幂等）或不是充值单
    console.log('[pay-notify] 无待处理记录，可能已处理或非本系统单号', outTradeNo)
    return { errcode: 0, errmsg: 'ok' }
  }

  const record = logs.data[0]
  // 金额校验：本地充值单金额 vs 微信查单实付金额，单位分
  const expectFee = Math.round(Number(record.amount) * 100)
  const v = await queryPaid(outTradeNo, expectFee)
  if (v.state === 'error') {
    console.error('[pay-notify] 充值查单失败，稍后由微信重试', { outTradeNo, reason: v.reason })
    return { errcode: -1, errmsg: 'query failed' }
  }
  if (v.state !== 'paid') {
    console.warn('[pay-notify] 充值未查到已付款/金额不符，拒绝加余额', { outTradeNo, reason: v.reason })
    return { errcode: 0, errmsg: 'not paid' }
  }

  const total = Number(record.amount) + Number(record.gift || 0)

  // 先更新状态为成功（利用 status: 'pending' 条件做幂等锁）
  const lock = await db
    .collection(C.BALANCE_LOGS)
    .where({ _id: record._id, status: 'pending' })
    .update({
      data: {
        status: 'success',
        amount: total,
        transactionId: v.transactionId || '',
        paidAt: Date.now(),
      },
    })

  if (!lock.stats || lock.stats.updated === 0) {
    console.log('[pay-notify] 并发回调，本单已被其他实例处理')
    return { errcode: 0, errmsg: 'ok' }
  }

  // 原子加余额：充值本金进储值余额，赠送金额单独进赠送余额
  await db.collection(C.USERS).doc(record.userId).update({
    data: {
      balance: _.inc(Number(record.amount)),
      giftBalance: _.inc(Number(record.gift || 0)),
    },
  })

  console.log('[pay-notify] 充值成功（已查单核验）', { outTradeNo, total, principal: Number(record.amount), gift: Number(record.gift || 0) })
  return { errcode: 0, errmsg: 'ok' }
}
