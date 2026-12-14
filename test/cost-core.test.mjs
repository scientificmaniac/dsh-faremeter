/**
 * 计价核心一致性测试。
 *
 * 这个插件的费用逻辑存在两份实现：
 *   · `lib/cost-core.mjs`               —— 宿主侧（会话/工作区聚合）
 *   · `lib/client.js` 的 `computeTurnCost` —— 客户端侧（每轮胶囊）
 *
 * 客户端产物必须是单文件自包含（factory 里没有 ESM import），所以只能内联。
 * 本测试用**同一批独立基准向量**分别跑两份实现，断言它们给出**完全相同**的
 * 整数 units —— 任何一边改了价目、峰谷规则或舍入口径，这里都会立刻变红。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { createDocument, loadBundle } from "./harness.mjs";
import * as core from "../lib/cost-core.mjs";
import * as credit from "../lib/credit-core.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLIENT_BUNDLE = path.join(ROOT, "lib", "client.js");
const VECTORS_FILE = path.join(ROOT, "test", "vectors.json");

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (error) {
    failures.push(`${name}\n      ${error && error.message ? error.message : String(error)}`);
  }
}
function ok(condition, message) {
  if (!condition) throw new Error(message);
}
function eq(actual, expected, label) {
  if (!Object.is(actual, expected)) {
    throw new Error(`${label || "值"}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
  }
}

const doc = createDocument();
const client = loadBundle(CLIENT_BUNDLE, doc).plugin.__internals;
const vectors = JSON.parse(readFileSync(VECTORS_FILE, "utf8"));

test("价目表：两份实现完全一致", () => {
  eq(JSON.stringify(core.PRICING), JSON.stringify(client.PRICING), "PRICING");
  eq(JSON.stringify(core.PEAK_HOURS), JSON.stringify(client.PEAK_HOURS), "PEAK_HOURS");
  eq(JSON.stringify(core.HOLIDAY_VALLEY), JSON.stringify(client.HOLIDAY_VALLEY), "HOLIDAY_VALLEY");
});

test("Search/Fetch 计费：两份实现的常量与判定完全一致", () => {
  eq(core.WEB_REQUEST_UNITS, 500000, "每次成功请求 = ¥0.005 = 5e5 units");
  eq(client.WEB_REQUEST_UNITS, core.WEB_REQUEST_UNITS, "WEB_REQUEST_UNITS 两边一致");
  eq(client.WEB_BILLING_EFFECTIVE_MS, core.WEB_BILLING_EFFECTIVE_MS, "生效时刻两边一致");
  // 北京时间 2026-11-01 00:00 = UTC 2026-10-31 16:00
  eq(core.WEB_BILLING_EFFECTIVE_MS, Date.UTC(2026, 9, 31, 16, 0, 0), "生效时刻换算");
  for (const at of [
    Date.UTC(2026, 9, 31, 15, 59, 59, 999),
    Date.UTC(2026, 9, 31, 16, 0, 0),
    Date.UTC(2026, 10, 1, 0, 0, 0),
    Date.parse("2026-11-01T00:00:00+08:00"),
    Date.parse("2026-10-31T23:59:59+08:00")
  ]) {
    eq(core.isWebBillableAt(at), client.isWebBillableAt(at), `isWebBillableAt(${at}) 两边一致`);
  }
  eq(core.isWebBillableAt(Date.parse("2026-10-31T23:59:59.999+08:00")), false, "生效前一毫秒不计费");
  eq(core.isWebBillableAt(Date.parse("2026-11-01T00:00:00+08:00")), true, "生效时刻起计费");
  eq(core.isWebBillableAt(undefined), false, "无效时刻不计费");
});

test("Search/Fetch 计费：次数 × 单价（整数定标，不分峰谷）", () => {
  eq(core.webRequestUnits(1), 500000, "1 次 = ¥0.005");
  eq(core.webRequestUnits(1000), 5 * core.UNITS_PER_YUAN, "1000 次 = ¥5");
  eq(core.webRequestUnits(0), 0);
  eq(core.webRequestUnits(-3), 0, "负数按 0");
  eq(core.webRequestUnits(2.4), core.webRequestUnits(2), "小数次数四舍五入");
  eq(client.webRequestUnits(7), core.webRequestUnits(7), "两份实现一致");
  // 不分峰谷：高峰时段发起的搜索与空闲同价
  const peak = Date.parse("2026-11-02T10:00:00+08:00");
  const valley = Date.parse("2026-11-02T12:31:00+08:00");
  ok(core.isPeakAt(peak) && !core.isPeakAt(valley), "前提：一峰一谷");
  eq(core.webRequestUnits(3), 3 * 500000, "按次单价与峰谷无关");
});

test("峰谷判定：42 个向量上的每一刻两份实现都一致", () => {
  for (const vector of vectors) {
    const at = Date.parse(vector.at);
    eq(core.isPeakAt(at), client.isPeakAt(at), `${vector.name}: 峰谷`);
    eq(core.isPeakAt(at), vector.expected.peak, `${vector.name}: 与基准`);
  }
});

test("费用：两份实现逐例给出同一个整数 units", () => {
  ok(vectors.length >= 24, "向量数量");
  let checked = 0;
  for (const vector of vectors) {
    const at = Date.parse(vector.at);
    const hostSide = core.computeCost(vector.usage, vector.model, at);
    const clientSide = client.computeTurnCost(vector.usage, vector.model, at);
    const clientUnits = Math.round(clientSide.cost * core.UNITS_PER_YUAN);
    eq(hostSide.units, clientUnits, `${vector.name}: 两份实现 units`);
    // 与独立 Python 基准比：基准是四舍五入到 1e-9 的元
    const expectedUnits = Math.round((vector.expected.cost * core.UNITS_PER_YUAN) / 100) * 100;
    ok(
      Math.abs(hostSide.units - vector.expected.cost * core.UNITS_PER_YUAN) <= 1,
      `${vector.name}: 与独立基准差 ${hostSide.units - vector.expected.cost * core.UNITS_PER_YUAN} units（应 ≤1）`
    );
    checked += 1;
  }
  ok(checked === vectors.length, "应跑完全部向量");
});

test("事件 usage 归一化：inputTokens 映射到 uncachedInputTokens", () => {
  const normalized = core.normalizeEventUsage({
    inputTokens: 1000,
    cacheReadTokens: 500,
    outputTokens: 200
  });
  eq(normalized.uncachedInputTokens, 1000);
  eq(normalized.cacheReadTokens, 500);
  eq(normalized.outputTokens, 200);
  const bucket = core.billableOf(normalized);
  eq(bucket.miss, 1000);
  eq(bucket.hit, 500);
  eq(bucket.out, 200);
});

test("缓���写入不计费；reasoning 不另计", () => {
  const cost = core.computeCost({ cacheWriteTokens: 9_999_999 }, "deepseek-flash", Date.parse("2026-10-20T12:31:00+08:00"));
  eq(cost.units, 0, "仅缓存写入应为 0");
  const withReasoning = core.computeCost(
    { outputTokens: 1000, reasoningTokens: 900 },
    "deepseek-flash",
    Date.parse("2026-10-20T12:31:00+08:00")
  );
  eq(withReasoning.units, 1000 * 400, "只按 outputTokens 计一次");
});

test("整数定标：大数累加无浮点漂移", () => {
  const usage = { uncachedInputTokens: 1_234_567, cacheReadTokens: 8_888_888, outputTokens: 456_789 };
  const one = core.computeCost(usage, "deepseek-v4-pro", Date.parse("2026-10-20T10:00:00+08:00"));
  let sum = 0;
  for (let i = 0; i < 1000; i += 1) sum += one.units;
  eq(sum, one.units * 1000, "整数累加应精确");
  eq(Number.isSafeInteger(sum), true, "结果为安全整数");
});

test("金额格式化：与客户端展示规则一致", () => {
  eq(core.formatYuan(0), "¥0");
  eq(core.formatYuan(0.5), "¥0.500");
  eq(core.formatYuan(1234), "¥1,234");
  eq(core.formatUnits(50_000_000), "¥0.500");
  eq(core.formatUnits(0), "¥0");
});

test("未知模型回落 Flash 并标记不精确", () => {
  const row = core.priceRowFor("totally-unknown-model");
  eq(row.key, "deepseek-flash");
  eq(row.exact, false);
  const cost = core.computeCost({ outputTokens: 1_000_000 }, "totally-unknown-model", Date.parse("2026-10-20T12:31:00+08:00"));
  eq(cost.priceExact, false);
  eq(cost.units, 4 * core.UNITS_PER_YUAN, "按 Flash 谷价 4 元/M");
});

/* ══════════════════ WorkBuddy 积分：两份实现一致性 ══════════════════ */

test("积分：默认折算系数两份实现逐位一致", () => {
  eq(JSON.stringify(credit.CREDIT_RATE_DEFAULTS), JSON.stringify(client.CREDIT_RATE_DEFAULTS), "CREDIT_RATE_DEFAULTS");
  eq(credit.CREDIT_UNITS_PER_CREDIT, client.CREDIT_UNITS_PER_CREDIT, "定标单位");
  eq(credit.CREDIT_UNITS_PER_CREDIT, 1e6);
  eq(credit.WORKBUDDY_PROVIDER_PREFIX, client.WORKBUDDY_PROVIDER_PREFIX, "provider 前缀");
});

test("积分：provider 判定两份实现一致（含大小写、空白、变体）", () => {
  const cases = [
    "workbuddy", "workbuddy-global", "WorkBuddy", " WORKBUDDY-GLOBAL ",
    "workbuddy-cn", "deepseek-official", "deepseek-account", "", null, undefined, "work", "xworkbuddy"
  ];
  for (const value of cases) {
    eq(
      credit.isWorkbuddyProvider(value),
      client.isWorkbuddyProvider(value),
      `isWorkbuddyProvider(${JSON.stringify(value)})`
    );
  }
  eq(credit.isWorkbuddyProvider("workbuddy"), true);
  eq(credit.isWorkbuddyProvider("workbuddy-global"), true);
  eq(credit.isWorkbuddyProvider("deepseek-official"), false);
  eq(credit.isWorkbuddyProvider(""), false);
  eq(credit.isWorkbuddyProvider(null), false);
});

test("积分：同一批向量上两份实现给出同一个整数 units", () => {
  const usages = [
    { cacheReadTokens: 1_000_000, uncachedInputTokens: 0, outputTokens: 0 },
    { cacheReadTokens: 0, uncachedInputTokens: 1_000_000, outputTokens: 0 },
    { cacheReadTokens: 0, uncachedInputTokens: 0, outputTokens: 1_000_000 },
    { cacheReadTokens: 297_069, uncachedInputTokens: 13_251_584, outputTokens: 79_318 },
    { cacheReadTokens: 0, uncachedInputTokens: 0, outputTokens: 0 },
    { totalTokens: 5000, outputTokens: 1000 }
  ];
  const multipliers = [0, 0.03, 0.11, 0.29, 0.69, 1.62, 6.67];
  for (const usage of usages) {
    for (const multiplier of multipliers) {
      const host = credit.creditUnitsOf(usage, multiplier);
      const clientSide = client.computeCreditCost(usage, multiplier);
      eq(host.units, clientSide.units, `usage=${JSON.stringify(usage)} × ${multiplier}`);
    }
  }
});

test("积分：倍率为 0 的免费模型算出 0，但仍标记为已定价", () => {
  const host = credit.creditUnitsOf({ uncachedInputTokens: 1_000_000 }, 0);
  const free = client.computeCreditCost({ uncachedInputTokens: 1_000_000 }, 0);
  eq(host.units, 0, "免费模型不花积分");
  eq(host.priced, true, "但这是「确实是 0」，不是「算不出」");
  eq(free.units, 0);
  eq(free.priced, true);
});

test("积分：倍率未知 → priced:false、units:0（不猜）", () => {
  for (const bad of [null, undefined, NaN, -1, "abc"]) {
    const host = credit.creditUnitsOf({ uncachedInputTokens: 1_000_000 }, bad);
    const side = client.computeCreditCost({ uncachedInputTokens: 1_000_000 }, bad);
    eq(host.priced, false, `倍率 ${String(bad)} 应判为未定价`);
    eq(host.units, 0);
    eq(side.units, 0);
    eq(side.priced, false);
    eq(side.multiplier, null);
  }
});

test("积分：三档 token 同价 —— WorkBuddy 不区分缓存命中", () => {
  // 这是 2026-12-14 重新标定后最重要的断言。
  // 旧实现照搬 DeepSeek 官方人民币价目表的「命中 ¥0.02 vs 未命中 ¥1」，
  // 让每轮积分系统性低估 21%~46% —— 因为 WorkBuddy 的积分是另一套计价体系。
  const miss = credit.creditUnitsOf({ uncachedInputTokens: 1_000_000 }, 1);
  const hit = credit.creditUnitsOf({ cacheReadTokens: 1_000_000 }, 1);
  const out = credit.creditUnitsOf({ outputTokens: 1_000_000 }, 1);
  eq(hit.units, miss.units, "命中与未命中同价");
  eq(out.units, miss.units, "输出与未命中同价");
  eq(miss.units, 13_500_000, "1M × 倍率1 × 13.5 = 13.5 积分");
  // 默认值本身就是这个契约
  eq(credit.CREDIT_RATE_DEFAULTS.hitToMissRatio, 1, "默认命中比 = 1");
  eq(credit.CREDIT_RATE_DEFAULTS.outToMissRatio, 1, "默认输出比 = 1");
  eq(credit.CREDIT_RATE_DEFAULTS.missPerMultiplierMillion, 13.5, "默认基准 = 13.5");
});

test("积分：标定样本回算 —— 单会话真值 131.69 必须对得上", () => {
  // 用户从 WorkBuddy 看到的真实消耗：session-e8b4bb10 = 131.69 积分
  const usage = {
    uncachedInputTokens: 352_956,
    cacheReadTokens: 88_202_496,
    outputTokens: 183_923
  };
  const got = credit.creditUnitsOf(usage, 0.11);
  const expected = 131.69;
  const deviation = Math.abs(got.credits / expected - 1);
  ok(
    deviation < 0.01,
    `回算偏差 ${(deviation * 100).toFixed(2)}% 应 < 1%（真实 ${expected}，估算 ${got.credits.toFixed(4)}）`
  );
  // 旧系数对同一会话低估约 21% —— 用它当反例，钉住「不能再退回旧值」
  const oldStyle = (352_956 * 283.4 * 0.11 / 1e6) +
    (88_202_496 * (283.4 / 39) * 0.11 / 1e6) +
    (183_923 * 283.4 * 4 * 0.11 / 1e6);
  ok(
    oldStyle < expected * 0.85,
    `旧口径确实低估 15% 以上（旧值 ${oldStyle.toFixed(1)} vs 真值 ${expected}）`
  );
});

test("积分：三个增量样本的偏差都在 8% 内", () => {
  // 这三个样本来自 turnCredits 两次读数之差，轮次数与日志调用数严格相等
  const samples = [
    { miss: 744, hit: 892_160, out: 267, real: 1.42 },
    { miss: 1_176, hit: 1_340_928, out: 436, real: 2.15 },
    { miss: 510, hit: 447_744, out: 104, real: 0.72 }
  ];
  for (const s of samples) {
    const got = credit.creditUnitsOf(
      { uncachedInputTokens: s.miss, cacheReadTokens: s.hit, outputTokens: s.out },
      0.11
    );
    const dev = Math.abs(got.credits / s.real - 1);
    ok(dev < 0.08, `样本 ${JSON.stringify(s)} 偏差 ${(dev * 100).toFixed(1)}% 应 < 8%`);
  }
});

test("积分：整数定标，累加无漂移", () => {
  const one = credit.creditUnitsOf({ cacheReadTokens: 1_234_567, uncachedInputTokens: 8_888_888, outputTokens: 456_789 }, 0.29);
  let sum = 0;
  for (let i = 0; i < 1000; i += 1) sum += one.units;
  eq(sum, one.units * 1000, "整数累加应精确");
  eq(Number.isSafeInteger(sum), true);
});

test("积分：格式化规则两份一致", () => {
  const cases = [0, 0.00001, 0.0001, 0.005, 0.02, 0.5, 1, 31.174, 1418.58, 12345.6];
  for (const value of cases) {
    eq(credit.formatCredits(value), client.formatCredits(value), `formatCredits(${value})`);
  }
  eq(credit.formatCredits(0), "0");
  eq(credit.formatCredits(0.00001), "<0.0001");
  eq(credit.formatCredits(0.005), "0.0050");
  eq(credit.formatCredits(0.02), "0.020");
  eq(credit.formatCredits(31.174), "31.17");
  eq(credit.formatCredits(1418.58), "1418.6", "100–10000 保留一位小数");
  eq(credit.formatCredits(12345.6), "12,346", "上万收回整数并加千分位");
  eq(credit.formatCredits(-5), "0", "负数按 0（不该出现，但不显示负积分）");
});

test("积分：促销倍率按「此刻生效」替换，不按角标猜", () => {
  // 真实目录里的形状：glm-5.2 的夜间折扣是 discount.multiplier = 0.5（**替换值**，不是系数）
  const nightPromo = {
    id: "glm-52-night-discount-202607",
    source: "promotion",
    priority: 100,
    badge: { label: "夜间折扣" },
    hover: { textZh: "每晚 23:00—次日 8:00 积分限时立减" },
    schedule: { timezone: "Asia/Shanghai", daily: [{ start: "23:00", end: "7:50" }] },
    discount: { multiplier: 0.5, displayMode: "strikethrough" }
  };
  const model = { id: "glm-5.2", creditMultiplier: 0.79, promos: [nightPromo] };

  const atNight = Date.parse("2026-11-17T02:00:00+08:00");   // 在 23:00–7:50 内
  const atNoon = Date.parse("2026-11-17T12:00:00+08:00");    // 不在窗口内
  eq(credit.creditRatesOfCatalog([model], "workbuddy", atNight)["workbuddy:glm-5.2"], 0.5, "窗口内用折后倍率");
  eq(credit.creditRatesOfCatalog([model], "workbuddy", atNoon)["workbuddy:glm-5.2"], 0.79, "窗口外回到原价");

  // 只有角标、没有 discount 的促销不改变倍率（真实目录里 deepseek 系就是这种）
  const badgeOnly = { id: "badge", source: "promotion", priority: 50, badge: { label: "夜间折扣" } };
  const dsModel = { id: "deepseek-v4.1-flash", creditMultiplier: 0.11, promos: [badgeOnly] };
  eq(credit.creditRatesOfCatalog([dsModel], "workbuddy", atNight)["workbuddy:deepseek-v4.1-flash"], 0.11, "角标不折价");

  // displayMode 不是 replace / strikethrough 的条目不参与
  eq(credit.promoMultiplierAt([{ ...nightPromo, discount: { multiplier: 0.1, displayMode: "badge" } }], atNight), null);

  // 绝对窗口之外一律不生效
  const expired = { ...nightPromo, schedule: { ...nightPromo.schedule, validUntil: Date.parse("2026-11-01T00:00:00+08:00") } };
  eq(credit.promoMultiplierAt([expired], atNight), null, "过期促销不折价");

  // 时段读不懂（dailyUnusable）时不猜「全天有效」
  const unusable = { ...nightPromo, schedule: { timezone: "Asia/Shanghai", dailyUnusable: true } };
  eq(credit.promoMultiplierAt([unusable], atNight), null);
});

test("积分：目录同时登记带 provider 与裸模型名的键（历史日志 provider 可能为空）", () => {
  const rates = credit.creditRatesOfCatalog(
    [{ id: "glm-5.3", creditMultiplier: 0.69 }, { id: "bad" }, { creditMultiplier: 1 }],
    "workbuddy",
    Date.now()
  );
  eq(rates["workbuddy:glm-5.3"], 0.69);
  eq(rates["glm-5.3"], 0.69, "裸模型名兜底");
  eq(rates["workbuddy:bad"], undefined, "没有倍率的模型不编一个出来");
  eq(Object.keys(rates).length, 2, "无效条目被跳过");
  // 非法输入不抛
  eq(JSON.stringify(credit.creditRatesOfCatalog(null, "workbuddy")), "{}");
  eq(JSON.stringify(credit.creditRatesOfCatalog([], "")), "{}");
});

test("积分：分钟解析与固定偏移兜底", () => {
  eq(credit.minutesOfClock("23:00"), 1380);
  eq(credit.minutesOfClock("07:50"), 470);
  eq(credit.minutesOfClock("24:00"), 1440);
  eq(credit.minutesOfClock("24:01"), null);
  eq(credit.minutesOfClock("9:5"), null, "分钟必须两位");
  eq(credit.minutesOfClock(1380), null, "数字不猜");
  eq(credit.minutesOfClock(null), null);
  // 时区读不懂时退化成北京时间，不抛
  const at = Date.parse("2026-11-17T02:00:00+08:00");
  eq(credit.minutesInZone(at, "Asia/Shanghai"), 120);
  eq(credit.minutesInZone(at, "Not/AZone"), 120, "非法时区退化成北京时间");
});


const total = passed + failures.length;
console.log(`\n计价核心一致性测试：${passed}/${total} 通过`);
if (failures.length > 0) {
  console.error("\n失败项：");
  for (const failure of failures) console.error(`  ✗ ${failure}`);
  process.exitCode = 1;
} else {
  console.log("全部通过 ✓\n");
}
