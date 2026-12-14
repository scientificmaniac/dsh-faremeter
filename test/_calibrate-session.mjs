/**
 * 单会话校准：用「WorkBuddy 显示该会话消耗 N 积分」这个精确真值，
 * 反推折算系数 missPerMultiplierMillion。
 *
 * 用法：node test/_calibrate-session.mjs <sessionId> <真实积分>
 * 例：  node test/_calibrate-session.mjs session-e8b4bb10-28a8-4b7e-b9ec-9115452de875 131.69
 */
import { listSessionLogs, readSessionEvents } from "../lib/session-scan.mjs";
import { defaultSessionsRoot } from "../lib/ledger.mjs";
import { isWorkbuddyProvider } from "../lib/credit-core.mjs";

const [sessionId, realRaw] = process.argv.slice(2);
const realTotal = Number(realRaw);
if (!sessionId || !Number.isFinite(realTotal)) {
  console.error("用法: node test/_calibrate-session.mjs <sessionId> <真实积分>");
  process.exit(2);
}

const ORIGIN = process.env.DSH_ORIGIN || "http://127.0.0.1:50096";
let rates = {};
try {
  const st = await (await fetch(`${ORIGIN}/plugins/dsh-connect-workbuddy/usage?region=cn&detail=full`, {
    headers: { accept: "application/json" }
  })).json();
  for (const m of st.models || []) {
    if (typeof m.creditMultiplier === "number") {
      rates[`workbuddy:${m.id}`] = m.creditMultiplier;
      rates[m.id] = m.creditMultiplier;
    }
  }
} catch (e) {
  console.warn("取不到倍率表，将无法折算:", e.message);
  process.exit(3);
}

const HIT = 1 / 39;
const OUT = 4;

const logs = listSessionLogs(defaultSessionsRoot()).filter((l) => l.filePath.includes(sessionId));
if (logs.length === 0) {
  console.error("找不到该会话的日志文件");
  process.exit(4);
}
console.log(`会话文件: ${logs[0].filePath}`);
console.log(`真实积分: ${realTotal}\n`);

const samples = [];
const indexByStep = new Map();
let allCalls = 0;
const providerCount = new Map();
for (const ev of readSessionEvents(logs[0].filePath)) {
  if (!ev || typeof ev !== "object") continue;
  if (ev.type === "llm/retry-started") {
    const d = ev.data || {};
    indexByStep.delete(`${d.turn}:${d.step}`);
    continue;
  }
  if (ev.type !== "assistant/message" && ev.type !== "assistant/attempt") continue;
  const data = ev.data;
  if (!data || !data.usage) continue;
  const src = data.message?.source;
  allCalls += 1;
  const p = String(src?.provider ?? "(none)");
  providerCount.set(p, (providerCount.get(p) || 0) + 1);
  if (!isWorkbuddyProvider(p)) continue;
  const rec = {
    turn: data.turn,
    step: data.step,
    at: typeof ev.time === "number" ? ev.time : 0,
    model: String(src?.model ?? ""),
    miss: Number(data.usage.inputTokens) || 0,
    hit: Number(data.usage.cacheReadTokens) || 0,
    out: Number(data.usage.outputTokens) || 0
  };
  const key = `${data.turn}:${data.step}`;
  const prev = indexByStep.get(key);
  if (prev !== undefined) samples[prev] = rec;
  else { indexByStep.set(key, samples.length); samples.push(rec); }
}

console.log("provider 分布:", [...providerCount].map(([k, v]) => `${k}=${v}`).join(", "));
console.log(`workbuddy 调用（去重后）: ${samples.length}\n`);

const byModel = new Map();
let weighted = 0;
for (const s of samples) {
  const mult = rates[`workbuddy:${s.model}`];
  const acc = byModel.get(s.model) || { calls: 0, miss: 0, hit: 0, out: 0, mult: mult ?? NaN };
  acc.calls += 1; acc.miss += s.miss; acc.hit += s.hit; acc.out += s.out;
  byModel.set(s.model, acc);
  if (Number.isFinite(mult)) {
    weighted += ((s.miss + s.hit * HIT + s.out * OUT) * mult) / 1e6;
  }
}

console.log("按模型:");
for (const [model, a] of byModel) {
  const eq = a.miss + a.hit * HIT + a.out * OUT;
  console.log(
    `  ${model.padEnd(24)} 倍率 ×${a.mult}  调用 ${String(a.calls).padStart(4)}  ` +
    `未命中 ${String(a.miss).padStart(9)}  命中 ${String(a.hit).padStart(10)}  输出 ${String(a.out).padStart(7)}\n` +
    `  ${"".padEnd(24)} 等价未命中 ${Math.round(eq).toLocaleString()}  → 倍率·百万 ${((eq * a.mult) / 1e6).toFixed(3)}`
  );
}

console.log(`\n等价「倍率 × 百万未命中 token」 = ${weighted.toFixed(3)}`);
const factor = realTotal / weighted;
console.log(`反推 missPerMultiplierMillion = ${factor.toFixed(2)}`);
console.log(`现用 283.4 → 比值 ${(factor / 283.4).toFixed(4)}  (= 现在高估 ${(283.4 / factor).toFixed(2)} 倍)`);
console.log();
// 各档单价的提示（便于核对量级）
const avgMult = 0.11;
console.log(`参考：若按倍率 ${avgMult} 计，1 百万未命中 token ≈ ${(factor * avgMult).toFixed(2)} 积分`);
