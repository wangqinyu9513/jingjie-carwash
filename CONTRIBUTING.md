# 协作规范

多人共同开发时按下面的约定来，减少冲突。

---

## 分支策略

```
main          ← 随时可发布，受保护，只能通过 PR 合入
└── feat/xxx  ← 新功能
└── fix/xxx   ← 修 bug
└── docs/xxx  ← 文档
```

```bash
git checkout -b feat/queue-notify
# 开发...
git add -A && git commit -m "feat: 排号叫号订阅消息"
git push -u origin feat/queue-notify
gh pr create --fill
```

---

## 提交信息格式

```
<类型>: <一句话说明>

<可选的详细说明>
```

| 类型 | 用途 |
|---|---|
| `feat` | 新功能 |
| `fix` | 修 bug |
| `docs` | 只改文档 |
| `style` | 只改样式/格式，不影响逻辑 |
| `refactor` | 重构，不改外部行为 |
| `test` | 加测试 |
| `chore` | 构建、依赖、配置 |

示例：

```
fix: 修复充值页 submitting 字段缺失导致按钮无法恢复
```

---

## 开工前必做

```bash
npm install     # 首次
npm run check   # 确认基线是绿的
```

**基线不绿不要开始写新代码**，否则分不清是谁的问题。

## 提交前必做

```bash
npm run check
```

三条命令一起跑：

| 命令 | 检查什么 |
|---|---|
| `npm run verify` | 页面四件套完整性、JSON 合法性、包体积、云函数结构 |
| `npm run check:template` | WXML 事件绑定是否都有对应方法、模板引用的字段是否存在 |
| `npm test` | 47 项业务逻辑用例（下单扣款、余额拦截、取消退款、开门、核销、排队） |

改了业务逻辑就要**同时补测试用例**，否则规则悄悄改了没人发现。

---

## 文件所有权建议

多人协作时按目录划分，减少冲突：

| 目录 | 负责内容 | 冲突风险 |
|---|---|---|
| `miniprogram/pages/*` | 各自负责的页面，一人一页最理想 | 低 |
| `miniprogram/utils/store.js` | 业务规则核心，**改之前先在群里说一声** | 高 |
| `miniprogram/app.wxss` | 全局样式，**新增类名前先搜索是否已存在** | 中 |
| `cloudfunctions/api/index.js` | 接口入口，多人同时改容易冲突 | 高 |
| `app.json` | 加页面时都要动，**加完立刻提交** | 高 |

> 高风险文件建议约定「同一时间只有一人改」。

---

## 加新页面的标准流程

1. `miniprogram/pages/xxx/` 建四件套
2. `app.json` 的 `pages` 加路径
3. `npm run verify` 确认没漏文件
4. `npm run check:template` 确认事件绑定正确
5. 提 PR

---

## 不要做的事

| 禁止 | 原因 |
|---|---|
| 提交 `.local/`、`*.key`、`project.private.config.json` | 密钥泄露，已有 `.gitignore` 保护，别用 `git add -f` 绕过 |
| 直接改 `main` 分支 | 先开分支提 PR |
| 在页面里直接 `wx.setStorageSync` 业务数据 | 必须走 `utils/db.js`，否则切云开发会失效 |
| 在页面里直接 `new Date()` 算倒计时 | 用订单的 `startedAt` 做基准，否则息屏后时间会歪 |
| 前端生成支付签名 | 密钥泄露，签名只能服务端做 |
| 在 `app.wxss` 里堆页面专用样式 | 页面样式放各自的 `.wxss` |

## 分支策略（2026-11-16 起生效）

| 分支 | 用途 | 谁能推 |
|---|---|---|
| `master` | 生产分支，对应提审/上线版本 | 仅合并 PR，不直接推 |
| `dev` | 日常开发的集成分支 | 开发提交先落到这里 |
| `feat/*` | 单个功能分支，从 `dev` 切出 | 开发本人 |
| `fix/*` | 缺陷修复分支，从 `dev` 切出 | 开发本人 |

### 日常流程

```bash
git checkout dev && git pull          # 先同步
git checkout -b feat/xxx              # 切功能分支
# ... 改代码 ...
git add -A && git commit -m "feat: xxx"
git push -u origin feat/xxx           # 推功能分支
# 在 GitHub 上开 PR：feat/xxx → dev
```

### 回滚

```bash
git checkout dev
git log --oneline                     # 找到要回退的目标提交
git revert <commit>                   # 推荐：生成反向提交，历史可追溯
# 或整条分支回退（谨慎）
git reset --hard <commit> && git push --force-with-lease
```
