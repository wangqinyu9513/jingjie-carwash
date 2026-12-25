/**
 * 订阅消息推送（叫号 / 服务完成 / 充值到账）
 *
 * 为什么单独一个文件：
 *   订阅消息的 send 接口在「用户未授权或授权次数已用完」时会返回 43101，
 *   这是正常业务状态，不该让主流程（比如叫号）跟着报错。
 *   所以这里所有函数都是「尽力而为」，失败只记日志 + 写 message_logs，绝不 throw。
 *
 * 前置配置（部署时必做，缺一不可）：
 *   1. 微信公众平台 → 订阅消息 → 选用「排队叫号提醒」类目模板，拿到模板 ID
 *   2. 把模板 ID 填到下面 TEMPLATE_IDS
 *   3. 云开发控制台 → 云函数 api → 配置 → 环境变量里不需要额外配置，
 *      但云函数需有 openapi 调用权限（wx-server-sdk 默认支持）
 *
 * 模板字段必须和你在公众平台选的一致，字段名写错会返回 47003（参数错误）。
 * 下方 KEY_MAP 是「业务字段 → 模板字段」的映射，改模板时只改这里。
 */

const TEMPLATE_IDS = {
  // 排队叫号提醒：适用于「您的前面还有 N 位」「请到 X 号工位」
  QUEUE_CALLED: process.env.TPL_QUEUE_CALLED || '',
  // 服务完成通知：适用于「订单完成」「欢迎取车」
  ORDER_DONE: process.env.TPL_ORDER_DONE || '',
  // 充值到账通知
  RECHARGE_OK: process.env.TPL_RECHARGE_OK || '',
}

/**
 * 模板字段映射
 *
 * ⚠️ 这里的 thing1 / time2 / phrase3 是微信公众平台模板里的字段名，
 * 每换一个模板就要改。建议选模板时优先选字段少的，命中率高。
 */
const KEY_MAP = {
  QUEUE_CALLED: {
    no: 'character_string1',   // 排队号码
    bay: 'thing2',             // 工位名称
    time: 'time3',             // 叫号时间
    tip: 'thing4',             // 温馨提示
  },
  ORDER_DONE: {
    orderNo: 'character_string1',
    service: 'thing2',
    amount: 'amount3',
    time: 'time4',
  },
  RECHARGE_OK: {
    amount: 'amount1',
    balance: 'amount2',
    time: 'time3',
  },
}

/**
 * 发送订阅消息
 *
 * @param {object} cloud  wx-server-sdk 实例
 * @param {string} openid 接收人
 * @param {string} key    TEMPLATE_IDS 的键名
 * @param {object} data   业务数据（按 KEY_MAP 映射到模板字段）
 * @returns {Promise<{ok:boolean, errCode?:number, msg?:string}>}
 */
async function send(cloud, openid, key, data) {
  const templateId = TEMPLATE_IDS[key]
  if (!templateId) {
    // 未配置模板：直接跳过，不影响主流程
    return { ok: false, msg: 'template-not-configured' }
  }
  if (!openid) return { ok: false, msg: 'no-openid' }

  // 把业务数据按映射表转成模板字段
  const map = KEY_MAP[key] || {}
  const payload = {}
  Object.keys(map).forEach((field) => {
    const value = data[field]
    if (value === undefined || value === null || value === '') return
    payload[map[field]] = { value: String(value).slice(0, 20) } // 微信限制 20 字符
  })
  if (!Object.keys(payload).length) return { ok: false, msg: 'empty-payload' }

  try {
    const res = await cloud.openapi.subscribeMessage.send({
      touser: openid,
      templateId,
      page: data.page || 'pages/queue/queue',
      data: payload,
      miniprogramState: process.env.MP_STATE || 'formal', // developer / trial / formal
    })
    return { ok: true, msgId: res.msgid }
  } catch (err) {
    // 43101：用户未订阅或订阅次数已用完——这是最常见的正常情况，不要报警
    // 47003：模板参数不匹配——配置错了，需要人工介入
    return { ok: false, errCode: err.errCode, msg: err.errMsg }
  }
}

/** 叫号提醒：门店点「叫号」时调 */
function queueCalled(cloud, openid, { no, bayName, time }) {
  return send(cloud, openid, 'QUEUE_CALLED', {
    no,
    bay: bayName ? `请到${bayName}` : '请到前台',
    time: time || formatNow(),
    tip: '请在 10 分钟内进场，超时顺延',
    page: 'pages/queue/queue',
  })
}

/** 服务完成：订单核销时调 */
function orderDone(cloud, openid, { orderNo, serviceName, amount }) {
  return send(cloud, openid, 'ORDER_DONE', {
    orderNo,
    service: serviceName,
    amount: `${amount}元`,
    time: formatNow(),
    page: `pages/order-detail/order-detail?id=${orderNo}`,
  })
}

/** 充值到账 */
function rechargeOk(cloud, openid, { amount, balance }) {
  return send(cloud, openid, 'RECHARGE_OK', {
    amount: `${amount}元`,
    balance: `${balance}元`,
    time: formatNow(),
    page: 'pages/profile/profile',
  })
}

function formatNow() {
  const d = new Date(Date.now() + 8 * 3600 * 1000) // 转北京时间
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
}

module.exports = { send, queueCalled, orderDone, rechargeOk, TEMPLATE_IDS }
