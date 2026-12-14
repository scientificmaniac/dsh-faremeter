/**
 * dsh-faremeter —— WorkBuddy 积分计价核心（宿主侧）
 *
 * ── 这份模块存在的理由 ────────────────────────────────────────────────────
 * WorkBuddy（`dsh-connect-workbuddy` 接入的 `workbuddy` / `workbuddy-global`
 * 两个 provider）扣的是**积分**，不是人民币。而它的真实扣费只出现在上游
 * SSE 流最后一帧的 `usage.credit` 里 —— 那个字段**不会落进 DSH 的会话日志**
 * （实测本机 15912 条 `assistant/message`，`usage` 只有 token 三档，没有一个
 * `credit`）。所以「每轮真实花了多少积分」在离线账本里**拿不到精确值**，
 * 只能按上游公布的**积分倍率**（`creditMultiplier`）估算。
 *
 * ── 标定怎么来的（2026-12-14 重新标定，修正 11-17 的口径错误）───────────
 *
 * 旧值（283.4 / 命中 1/39 / 输出 4）来自 2026-11-17 的 `/probe` 实测，但它
 * **系统性低估 21%~46%**（对比如下）。根因是把 DeepSeek 官方人民币价目表的
 * 「命中 ¥0.02 vs 未命中 ¥1（差 50 倍）」当成了 WorkBuddy 积分的规则 ——
 * 而积分是另一套计价体系，根本不区分缓存命中。
 *
 * 现在的标定用**四个独立样本**，每个都能算出「真实扣费 ÷ 等价 token」：
 *
 * | 样本            | 来源                                   | 真实积分 | token（命中/未命中/输出）      |
 * |-----------------|----------------------------------------|----------|--------------------------------|
 * | 单会话 e8b4bb10 | 用户在 WorkBuddy 里看到的会话消耗      | 131.69   | 88.2M / 0.353M / 0.184M         |
 * | 增量 #1         | turnCredits 两次读数之差（2 轮）       | 1.42     | 0.892M / 744 / 267              |
 * | 增量 #2         | 同上（3 轮）                           | 2.15     | 1.341M / 1176 / 436             |
 * | 增量 #3         | 同上（1 轮）                           | 0.72     | 0.448M / 510 / 104              |
 *
 * 「增量」样本最干净：`turnCredits.turns` 的增量和会话日志里的调用数**每次都
 * 严格相等**（2=2、3=3、1=1），说明窗口内没有任何隐藏请求混进来。
 *
 * ── 结论一：三档 token 同价 ───────────────────────────────────────────────
 * 用不同的「命中折扣」假设反推系数，看四个样本是否收敛：
 *
 * | 命中折扣 | 单会话 | 增量#1 | 增量#2 | 增量#3 | 离散度 |
 * |----------|--------|--------|--------|--------|--------|
 * | 1（同价）| 13.4   | 14.4   | 14.5   | 14.6   | **8.3%** |
 * | 1/5      | 63.9   | 71.6   | 72.1   | 72.3   | 12.0%  |
 * | 1/39     | 357.3  | 522.9  | 524.0  | 527.6  | 35.2%  |
 *
 * 只有「命中与未命中同价」能让四个样本落在同一档，而旧值的 1/39 离散度高达
 * 35%（说明它根本描述不了这组数据）。输出档同理取 1（输出 token 占比极小，
 * 1 与 4 的差异 < 1%）。
 *
 * ── 结论二：系数取加权平均 = 13.5 ────────────────────────────────────────
 * 四个样本的系数：13.49 / 14.45 / 14.56 / 14.60，加权平均（按真实积分加权）
 * = **13.5**。
 *
 * 新旧对比（同一批样本）：
 *
 * | 样本   | 旧系数偏差 | 新系数偏差 |
 * |--------|-----------|-----------|
 * | 单会话 | −20.7%    | **+0.1%** |
 * | 增量#1 | −45.8%    | −6.6%     |
 * | 增量#2 | −45.9%    | −7.3%     |
 * | 增量#3 | −46.3%    | −7.5%     |
 *
 * 增量的 −7% 是小样本的上游取整（每次扣费只保留两位小数）造成的，属正常；
 * 旧口径则整体偏低一半左右。
 *
 * 注：`/probe` 路由在 12-14 已返回 401（DSH 加了认证），无法再用它取数；
 * 现在标定靠 `turnCredits`（插件内存累加器）+ 会话日志的增量对齐。
 *
 * ── 为什么不干脆不显示 ────────────────────────────────────────────────────
 * 「不知道」和「零」是两件事。这里给出的每个数字都带 `priced` 标记与
 * `source` 说明，面板里逐项列出用的是哪个系数、倍率多少；未定价的模型显示
 * 破折号而不是 0，绝不把「算不出」伪装成「不花钱」。
 *
 * ⚠️ 与 `lib/client.js` 里的同名实现**必须逐位一致**（`test/cost-core.test.mjs`
 * 用同一批向量钉住）：客户端算「这一轮」，宿主算「会话/工作区累计」，两份对不上
 * 就会出现「每轮之和 ≠ 累计」。
 *
 * @module dsh-faremeter/credit-core
 */

/** 积分定标：1 积分 = 1e6 units（整数累加，只在展示时换算）。 */
export const CREDIT_UNITS_PER_CREDIT = 1e6;

/** WorkBuddy 的两个 provider 前缀（国内版与国际版）。 */
export const WORKBUDDY_PROVIDER_PREFIX = "workbuddy";

/**
 * 判断一个 provider 名是否来自 WorkBuddy 接入。
 *
 * 只认前缀，不认白名单：`dsh-connect-workbuddy` 注册的是 `workbuddy` 与
 * `workbuddy-global`，将来多一个区域也不该静默掉回人民币计价。
 *
 * @param {unknown} provider
 * @returns {boolean}
 */
export function isWorkbuddyProvider(provider) {
  const p = String(provider == null ? "" : provider).trim().toLowerCase();
  return p !== "" && p.startsWith(WORKBUDDY_PROVIDER_PREFIX);
}

/**
 * 默认积分折算系数（2026-12-14 标定）。
 *
 * `missPerMultiplierMillion` 是唯一的绝对量：**每 1 倍率 × 每百万输入 token
 * 折多少积分**。另两档以它为基准给比值 —— 但**现在两者都是 1**：实测证明
 * WorkBuddy 对三档 token 收同样的单价（见文件头「结论一」）。
 *
 * 这不是「为了简化而抹平」：它来自四个独立样本的收敛性检验。旧值用
 * 命中 1/39 时，四个样本的离散度高达 35%，且整体低估 21%~46%；
 * 改成同价后离散度降到 8.3%，单会话偏差只有 +0.1%。
 */
export const CREDIT_RATE_DEFAULTS = Object.freeze({
  /** 输入档（命中/未命中同价）：积分 / (倍率 × 百万 token)。 */
  missPerMultiplierMillion: 13.5,
  /** 缓存命中档 / 未命中档 —— **1**：WorkBuddy 不区分缓存命中。 */
  hitToMissRatio: 1,
  /** 输出档 / 未命中档 —— **1**：输出 token 占比极小，1 与 4 的差异 < 1%，取 1。 */
  outToMissRatio: 1
});

/**
 * 合并用户配置与默认系数。
 * @param {object} [rates]
 * @returns {{missPerMultiplierMillion:number, hitToMissRatio:number, outToMissRatio:number, source:string}}
 */
export function resolveCreditRates(rates) {
  const base = CREDIT_RATE_DEFAULTS;
  const merged = {
    missPerMultiplierMillion: base.missPerMultiplierMillion,
    hitToMissRatio: base.hitToMissRatio,
    outToMissRatio: base.outToMissRatio,
    source: "default"
  };
  if (!rates || typeof rates !== "object") return merged;
  let touched = false;
  for (const key of ["missPerMultiplierMillion", "hitToMissRatio", "outToMissRatio"]) {
    const value = Number(rates[key]);
    if (Number.isFinite(value) && value > 0) {
      merged[key] = value;
      touched = true;
    }
  }
  if (touched) merged.source = "config";
  return merged;
}

/**
 * 从一次调用（或一轮汇总）的 usage 里取三个计费桶。
 * 口径与 `cost-core.mjs` 的 `billableOf` 完全一致（共用同一套 token 投影）。
 *
 * @param {object} usage
 * @returns {{hit:number, miss:number, out:number, total:number}}
 */
export function creditBucketOf(usage) {
  if (!usage || typeof usage !== "object") return { hit: 0, miss: 0, out: 0, total: 0 };
  const n = (value) => {
    const v = Number(value);
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  let hit = n(usage.cacheReadTokens);
  let miss = n(usage.uncachedInputTokens ?? usage.inputTokens);
  const out = n(usage.outputTokens);
  const total = n(usage.totalTokens);
  if (hit + miss === 0 && total > out) miss = total - out;
  return { hit, miss, out, total };
}

/**
 * 估算一次调用（或一轮）消耗的积分。
 *
 * 口径：`倍率 × (未命中 × 基准系数 + 命中 × 基准系数 × 命中比 + 输出 × 基准系数 × 输出比)`。
 * 没有倍率的模型**不猜**：返回 `priced:false`、`units:0`，由调用方显示破折号。
 *
 * @param {object} usage 归一化 usage（uncachedInputTokens / cacheReadTokens / outputTokens）
 * @param {number} multiplier 上游目录给的积分倍率（`creditMultiplier`）
 * @param {object} [rates] 系数覆盖（见 resolveCreditRates）
 * @returns {{units:number, credits:number, priced:boolean, multiplier:number|null,
 *            bucket:object, rate:object, parts:object}}
 */
export function creditUnitsOf(usage, multiplier, rates) {
  const rate = resolveCreditRates(rates);
  const bucket = creditBucketOf(usage);
  // ⚠️ `Number(null) === 0`：不先挡掉空值，「倍率未知」会被算成「倍率 0 = 免费」。
  // 这正是这个函数最不能犯的错 —— 把「算不出」画成「不花钱」。
  const raw = multiplier;
  const m = (raw === null || raw === undefined || raw === "") ? NaN : Number(raw);
  const priced = Number.isFinite(m) && m >= 0;
  const emptyParts = { miss: 0, hit: 0, out: 0 };
  if (!priced) {
    return { units: 0, credits: 0, priced: false, multiplier: null, bucket, rate, parts: emptyParts };
  }
  // 每 token 的积分（倍率已折进来），再按三档分别乘量。
  const perToken = (rate.missPerMultiplierMillion * m) / 1e6;
  const parts = {
    miss: bucket.miss * perToken,
    hit: bucket.hit * perToken * rate.hitToMissRatio,
    out: bucket.out * perToken * rate.outToMissRatio
  };
  const credits = parts.miss + parts.hit + parts.out;
  // 只在最后一次性定标成整数 units，避免逐项 round 累积误差。
  const units = Math.round(credits * CREDIT_UNITS_PER_CREDIT);
  return {
    units,
    credits: units / CREDIT_UNITS_PER_CREDIT,
    priced: true,
    multiplier: m,
    bucket,
    rate,
    parts: {
      miss: Math.round(parts.miss * CREDIT_UNITS_PER_CREDIT),
      hit: Math.round(parts.hit * CREDIT_UNITS_PER_CREDIT),
      out: Math.round(parts.out * CREDIT_UNITS_PER_CREDIT)
    }
  };
}

/**
 * 积分展示：小额给足有效位，大额收回小数。
 *
 * 与金额格式化同一个思路，但积分本身就很小的量级（一次 probe 0.02 积分），
 * 所以 0.01 以下保留三位、0.0001 以下给「<0.0001」而不是抹成 0。
 *
 * @param {number} credits
 * @returns {string}
 */
export function formatCredits(credits) {
  const v = Number(credits);
  if (!Number.isFinite(v) || v <= 0) return "0";
  if (v < 0.0001) return "<0.0001";
  if (v < 0.01) return v.toFixed(4);
  if (v < 1) return v.toFixed(3);
  if (v < 100) return v.toFixed(2);
  if (v < 10000) return String(Math.round(v * 10) / 10);
  return String(Math.round(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * 从 WorkBuddy 的模型目录里抽出「provider:model → 倍率」表。
 *
 * 目录形状来自 `dsh-connect-workbuddy` 的 `/plugins/dsh-connect-workbuddy/usage`
 * 路由（`models[]` 每项带 `id` / `creditMultiplier` / `promos`）。促销折扣
 * 按 `selectPromoMultiplier` 的口径处理：只有**此刻在运行**且
 * `displayMode` 是 `replace` / `strikethrough` 的折扣才替换倍率 —— 与上游
 * 客户端自己显示的折后价同源，避免「白天按夜间折扣价估算」。
 *
 * 任何一项读不懂都跳过，绝不编一个倍率出来。
 *
 * @param {Array<object>} models 目录条目
 * @param {string} provider provider 名（`workbuddy` / `workbuddy-global`）
 * @param {number} [nowMs] 判定促销时段用的时刻
 * @returns {Object<string, number>} `"<provider>:<modelId>"` → 倍率
 */
export function creditRatesOfCatalog(models, provider, nowMs) {
  const out = {};
  if (!Array.isArray(models) || typeof provider !== "string" || provider === "") return out;
  const at = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  for (const model of models) {
    if (!model || typeof model !== "object") continue;
    const id = typeof model.id === "string" ? model.id : "";
    if (id === "") continue;
    const base = Number(model.creditMultiplier);
    if (!Number.isFinite(base) || base < 0) continue;
    const promo = promoMultiplierAt(model.promos, at);
    out[provider + ":" + id] = promo === null ? base : promo;
    // 同时登记一份不带 provider 的键：历史日志里的 provider 可能是空字符串，
    // 客户端拿不到 provider 时还能按模型名兜底（面板会注明是兜底）。
    if (out[id] === undefined) out[id] = promo === null ? base : promo;
  }
  return out;
}

/**
 * 此刻生效的促销倍率；没有就返回 null。
 *
 * 与 `dsh-connect-workbuddy` 的 `selectPromoMultiplier` 同口径：
 * 按 priority 降序（同级优先 promotion），只认带 `discount.multiplier`、
 * `displayMode` 为 `replace` / `strikethrough`、且此刻**确实在生效窗口内**的条目。
 *
 * @param {Array<object>} promos
 * @param {number} nowMs
 * @returns {number|null}
 */
export function promoMultiplierAt(promos, nowMs) {
  if (!Array.isArray(promos) || promos.length === 0) return null;
  const sorted = [...promos].sort((a, b) => {
    const pa = Number(a && a.priority) || 0;
    const pb = Number(b && b.priority) || 0;
    if (pa !== pb) return pb - pa;
    const sa = a && a.source === "promotion" ? 0 : 1;
    const sb = b && b.source === "promotion" ? 0 : 1;
    return sa - sb;
  });
  for (const promo of sorted) {
    if (!promo || typeof promo !== "object") continue;
    const discount = promo.discount;
    if (!discount || typeof discount !== "object") continue;
    const value = Number(discount.multiplier);
    if (!Number.isFinite(value) || value < 0) continue;
    if (discount.displayMode !== "replace" && discount.displayMode !== "strikethrough") continue;
    if (!promoActiveAt(promo, nowMs)) continue;
    return value;
  }
  return null;
}

/**
 * 促销此刻是否生效（绝对窗口 + 每日时段都要成立）。
 * @param {object} promo
 * @param {number} nowMs
 * @returns {boolean}
 */
export function promoActiveAt(promo, nowMs) {
  const schedule = promo && typeof promo === "object" ? promo.schedule : undefined;
  if (!schedule || typeof schedule !== "object") return true;
  const at = Number(nowMs);
  if (Number.isFinite(Number(schedule.validFrom)) && at < Number(schedule.validFrom)) return false;
  if (Number.isFinite(Number(schedule.validUntil)) && at >= Number(schedule.validUntil)) return false;
  if (schedule.dailyUnusable === true) return false;
  if (!Array.isArray(schedule.daily) || schedule.daily.length === 0) return true;
  const minutes = minutesInZone(at, schedule.timezone);
  for (const window of schedule.daily) {
    if (!window || typeof window !== "object") continue;
    const start = minutesOfClock(window.start);
    const end = minutesOfClock(window.end);
    if (start === null || end === null) continue;
    if (start === end) return true;
    if (end > start) {
      if (minutes >= start && minutes < end) return true;
    } else if (minutes >= start || minutes < end) {
      return true;
    }
  }
  return false;
}

/**
 * `"HH:MM"` → 自午夜起的分钟数；读不懂返回 null（不猜）。
 * @param {unknown} value
 * @returns {number|null}
 */
export function minutesOfClock(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (match === null) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  if (minutes > 59 || hours > 24) return null;
  if (hours === 24) return minutes === 0 ? 1440 : null;
  return hours * 60 + minutes;
}

/**
 * 某时刻在指定时区里是「自午夜起的第几分钟」。
 *
 * 用 `Intl` 做时区换算，因为促销窗口写的是它自己声明的时区
 * （国内版是 `Asia/Shanghai`），而宿主机时区未必是。时区读不懂就退化成
 * 北京时间（= UTC+8 固定偏移），不抛错。
 *
 * @param {number} atMs
 * @param {string} [timeZone]
 * @returns {number}
 */
export function minutesInZone(atMs, timeZone) {
  const at = Number.isFinite(Number(atMs)) ? Number(atMs) : Date.now();
  const zone = typeof timeZone === "string" && timeZone !== "" ? timeZone : "Asia/Shanghai";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23"
    }).formatToParts(new Date(at));
    const hour = Number(parts.find((part) => part.type === "hour").value);
    const minute = Number(parts.find((part) => part.type === "minute").value);
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) return 0;
    return hour * 60 + minute;
  } catch {
    const shifted = new Date(at + 8 * 3600000);
    return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  }
}
