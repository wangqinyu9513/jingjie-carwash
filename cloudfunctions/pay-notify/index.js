/**
 * 支付结果回调云函数：pay-notify
 *
 * ⚠️ 这是唯一可以给用户加余额的地方。安全要点：
 *   1. 校验 returnCode / resultCode 都为 SUCCESS
 *   2. 校验回传金额与本地订单金额一致（防止篡改金额）
 *   3. 幂等处理：同一单号重复回调不得重复加余额
 *   4. 只处理自己创建的充值单，不信任任何前端传参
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
  BALANCE_LOGS: 'balance_logs',
  SETTINGS: 'settings',
}

exports.main = async (event = {}) => {
  // 云开发支付回调会带上 outTradeNo / resultCode / totalFee 等字段
  const { outTradeNo, resultCode, returnCode, totalFee, transactionId } = event

  console.log('[pay-notify] 收到支付回调', { outTradeNo, resultCode, returnCode, totalFee })

  if (returnCode !== 'SUCCESS' || resultCode !== 'SUCCESS') {
    console.warn('[pay-notify] 支付未成功，忽略')
    return { errcode: 0, errmsg: 'ok' }
  }
  if (!outTradeNo) {
    console.error('[pay-notify] 缺少商户订单号')
    return { errcode: 0, errmsg: 'ignored' }
  }

  // ---- 结束洗车微信支付结算单核销（gate.finish payMethod:'wxpay' 预下单）----
  // 记录 key：settings / wxpay_<settleOrderId>，status: pending → paid（仅回调 SUCCESS 才写 paid，防未付款开门）
  // 金额必须与下单一致（单位：分），用户/工位由下单时记录，不信任回调传参
  const settleRef = db.collection(C.SETTINGS).doc('wxpay_' + outTradeNo)
  const settleRes = await settleRef.get().catch(() => null)
  const settleDoc = settleRes && settleRes.data ? settleRes.data : null
  if (settleDoc && settleDoc.type === 'gate_settle') {
    const expectSettle = Math.round(Number(settleDoc.amount || 0) * 100)
    if (Number(totalFee) !== expectSettle) {
      console.error('[pay-notify] 洗车结算金额不匹配', { totalFee, expectSettle, outTradeNo })
      await settleRef.update({ data: { status: 'amount_mismatch', note: `回调 ${totalFee} 分 ≠ 下单 ${expectSettle} 分` } }).catch(() => {})
      return { errcode: 0, errmsg: 'amount mismatch' }
    }
    // 幂等：只有 pending 才核销为 paid；重复回调不重复改状态
    const lock = await db.collection(C.SETTINGS).where({ _id: 'wxpay_' + outTradeNo, status: 'pending' }).update({
      data: { status: 'paid', transactionId: transactionId || '', paidAt: Date.now() },
    })
    if (lock && lock.stats && lock.stats.updated > 0) {
      console.log('[pay-notify] 洗车结算支付成功', { outTradeNo, amount: settleDoc.amount })
    } else {
      console.log('[pay-notify] 洗车结算支付回调已处理', outTradeNo)
    }
    return { errcode: 0, errmsg: 'ok' }
  }

  // 找到待处理的充值记录
  const logs = await db
    .collection(C.BALANCE_LOGS)
    .where({ rechargeId: outTradeNo, status: 'pending' })
    .limit(1)
    .get()

  if (!logs.data.length) {
    // 已处理过（幂等）或不是充值单
    console.log('[pay-notify] 无待处理记录，可能已处理', outTradeNo)
    return { errcode: 0, errmsg: 'ok' }
  }

  const record = logs.data[0]

  // 金额校验：回调金额必须与下单金额一致，单位分
  const expectFee = Math.round(Number(record.amount) * 100)
  if (Number(totalFee) !== expectFee) {
    console.error('[pay-notify] 金额不匹配，拒绝加余额', { totalFee, expectFee, outTradeNo })
    await db.collection(C.BALANCE_LOGS).doc(record._id).update({
      data: { status: 'amount_mismatch', note: `回调金额 ${totalFee} 分与下单 ${expectFee} 分不一致` },
    })
    return { errcode: 0, errmsg: 'amount mismatch' }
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
        transactionId: transactionId || '',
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

  console.log('[pay-notify] 充值成功', { outTradeNo, total, principal: Number(record.amount), gift: Number(record.gift || 0) })
  return { errcode: 0, errmsg: 'ok' }
}
