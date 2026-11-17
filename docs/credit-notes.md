# WorkBuddy 积分：标定证据与口径

本文件记录「WorkBuddy 接入的模型消耗多少积分」这件事**是怎么知道的**、**证据有多硬**、
以及**哪些地方只能是估算**。与 `pricing-notes.md` 同一套可信度分级：

| 级别 | 含义 |
|---|---|
| **A · 真机取证** | 在本机跑出来的实测数字 / 上游原文 |
| **B · 代码核对** | 对着 `dsh-connect-workbuddy` 的已发布产物读出来的行为 |
| **C · 约定推导** | 由 A/B 推出、但没有直接观测 |
| **D · 未验证** | 明确写着「不知道」 |

---

## 1. 为什么「每轮积分」只能估算（A）

真实扣费只出现在上游 SSE 最后一帧的 `usage.credit` 里。`dsh-connect-workbuddy`
自己读它的方式就是把整条流扫一遍找 `"credit": <数字>`
（`lib/index.js` 的 `creditOfStream`，B 级）。

**那个字段不落进 DSH 的会话日志。** 2026-11-17 在本机全量扫过：

```
会话文件          168
assistant/message 15912
其中 usage 的键组合：
  cacheReadTokens,cacheWriteTokens,inputTokens,outputTokens,totalTokens   15168
  cacheReadTokens,inputTokens,outputTokens,reasoningTokens,totalTokens      642
  cacheReadTokens,inputTokens,outputTokens,totalTokens                     102
出现 "credit" 键的事件：0（在全部 15912 条里）
```

所以：**账本里拿不到精确积分**。能拿到的是 token 三档 + provider + model，
必须靠倍率折算。

---

## 2. 倍率不是绝对单价（A）

`dsh-connect-workbuddy` 的 `/probe` 路由会发一条真实请求（默认 25,023 输入 token、
`max_tokens: 1`、流式），把上游回的 `credit` 原样报出来。这就是唯一的标定入口。

2026-11-17 实测（本机，国内区）：

| 模型 | 目录倍率 | probe 输入 | 缓存 | 上游 `credit` | 反推 积分/(倍率×百万) |
|---|---|---|---|---|---|
| `deepseek-v4.1-flash` | 0.11 | 25,023 | 否 | **0.78** | **283.4** |
| `deepseek-v4.1-flash` | 0.11 | ~25,000 | 命中 | **0.02** | 7.3 |
| `hy4std` | 0.29 | ~25,000 | 否 | **0.17** | 23.4 |
| `hy4flash` | 0.03 | ~25,000 | 否 | **0.02** | 26.7 |

反推算式：`credit / (倍率 × 输入 token / 1e6)`。

**结论一（重要）**：同样是「倍率 0.11」，DeepSeek 系算出来的绝对单价是腾讯系的
约 11 倍（283 vs 23）。**倍率只是同族内相对系数，跨族不能直接比价。**
默认系数因此按本机主力模型（DeepSeek 系）标定，别的族会偏 —— 这件事写进面板，
而不是假装统一。

**结论二**：命中档是未命中档的 **1/39**（7.3 / 283.4）。官方 DeepSeek 价目表
是 1/50，量级一致，所以默认取实测的 1/39。

置信度：A（数字）+ C（跨族推断只基于两个族，样本小）。

---

## 3. 默认折算系数（C）

```js
CREDIT_RATE_DEFAULTS = {
  missPerMultiplierMillion: 283.4,  // A：deepseek-v4.1-flash 实测
  hitToMissRatio: 1 / 39,           // A：缓存命中实测
  outToMissRatio: 4                 // C：对齐 DeepSeek 官方价目表的输出/未命中比
};
```

`outToMissRatio = 4` 是 **C 级**：probe 用 `max_tokens: 1`，输出只有 1 token，
测不出输出档的单价。取 4 是因为 DeepSeek 官方价目表里输出价恰好是未命中输入价的
4 倍（Flash：1 → 4；Pro：4.5 → 13.5），而本机 99% 的 workbuddy 调用都是 DeepSeek
系模型。**换模型族时需要重新标定这一项。**

---

## 4. 余额差校准（A，带边界）

宿主每 2 分钟读一次：

| 路由 | 内容 | 上游调用成本 |
|---|---|---|
| `/plugins/dsh-connect-workbuddy/usage?region=cn&detail=fast` | 模型目录 + 倍率（`detail=fast` 只读本地状态，**不碰上游**） | 0 |
| `/plugins/dsh-connect-workbuddy/account-credits?region=cn` | 每个账号的真实余额 | 一次上游读（只读，不消耗积分） |

第一次读到余额时记基线，之后每次相减 = 「观测窗口内真实扣了多少」。
与窗口内估算相比得到系数：

```
factor = (基线余额 - 最新余额) / 窗口内估算积分
direction = factor ≥ 1.15 ? "实际扣得更多"
          : factor ≤ 0.87 ? "实际扣得更少"
          : "估算误差很小"
```

**三条都不成立就不给系数**（返回 `null`，面板上不出现那一行）：

1. 没有基线或没有最新读数；
2. 余额没有减少（`spent <= 0`）；
3. 估算为 0。

**边界（必须承认）**：观测窗口内用户在 **WorkBuddy 客户端或别的工具**里用同一账号，
那部分花费也扣积分，会混进差额。这是日志层面**无法区分**的 —— 面板里明写了这句，
不假装精确。

另：账号切换时基线会重建（换了一本账，旧差额不可比）。

---

## 5. 促销折扣（A + B）

目录里 `promos[]` 可以带 `discount.multiplier`。它与「倍率」是**同一个数字的两种写法**：
折扣直接**替换**倍率，不是再乘一次。判定口径与 `dsh-connect-workbuddy` 的
`selectPromoMultiplier` 一致（B 级，读已发布产物）：

- `discount.displayMode` 必须是 `replace` 或 `strikethrough`；
- 绝对窗口（`validFrom` / `validUntil`）与每日时段（`schedule.daily`，按时区换算）
  **都要成立**；
- 按 `priority` 降序取第一个命中的；同级优先 `source: "promotion"`。

**只有角标没有 `discount` 的促销不折价。** 真实目录里 DeepSeek 系的
「夜间折扣」就是这种（只有 `badge` + `hover`，没有 `discount`），所以它的倍率
在任何时刻都是 0.11 —— 这一点很容易搞错，写进测试了。

`schedule.dailyUnusable === true`（上游声明了时段但读不出来）时**不生效**，
不猜「全天有效」。

---

## 6. 分流判据（B）

`provider` 以 `workbuddy` 开头 → 积分；其余 → 人民币。

判据用**前缀**而不是白名单：`dsh-connect-workbuddy` 注册的是 `workbuddy` 与
`workbuddy-global`，将来多一个区域不该静默掉回人民币计价。

历史日志里 provider 可能为空（本机观察到 `(none)` 274 条）。那时按**裸模型名**
兜底查倍率（目录同时登记了 `provider:model` 与 `model` 两个键）；查不到就记
`creditUnpriced`，面板显示「N 次调用未计入」，**不按 0 算**。

---

## 7. 已知未知（D）

| 事项 | 状态 |
|---|---|
| 非 DeepSeek 系模型的输出档系数 | **未标定**（probe 的 `max_tokens: 1` 测不出） |
| 图像 / 视频生成的积分 | **不覆盖**（`workbuddy_draw_image` / `workbuddy_draw_video` 是工具调用，不走 `assistant/message`） |
| 上游内部重试的重复扣费 | 不可见 |
| 客户端压缩/摘要等隐式请求 | 会作为正常 `assistant/message` 记账，但用户看不到它们，可能觉得「凭空多了」 |
| 汇率 / 积分价值 | **未定义**，所以本插件从不做「积分 ↔ 人民币」换算 |

---

## 8. 怎么复核

```powershell
# 端到端：读本机 WorkBuddy 的目录与余额，跑真实会话日志
node test/credit-live.mjs

# 只跑离线账本，手工给一份倍率表
node test/live-ledger.mjs --limit 5 --rates '{"workbuddy:deepseek-v4.1-flash":0.11}'
```

宿主侧的实际数字看 `/faremeter/summary` 的 `credits` 块
（`ratesSource` / `balance` / `calibration` / `error`）。
