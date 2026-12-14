/**
 * 增量标定：利用「当前会话本身就在消耗 workbuddy 积分」做受控实验。
 *
 * 原理：turnCredits 是内存累加器，两次读数之差 = 这段时间内所有 workbuddy 流的
 * 真实扣费。同时从会话日志读出这段时间的 token（也取两次读数的差），两者相除
 * 即得折算系数。窗口越短，「其他会话混进来」的概率越低。
 *
 * 用法：
 *   node test/_incremental.mjs start    # 记下起点快照
 *   node test/_incremental.mjs stop     # 记下终点并计算
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listSessionLogs, readSessionEvents } from "../lib/session-scan.mjs";
import { defaultSessionsRoot } from "../lib/ledger.mjs";
import { isWorkbuddyProvider } from "../lib/credit-core.mjs";

const STATE = path.join(os.homedir(), ".dsh", ".faremeter-calib-state.json");
const ORIGIN = process.env.DSH_ORIGIN || "http://127.0.0.1:50096";
const HIT = 1 / 39, OUT = 4;

async function snapshot() {
  // 只读本地状态的 fast 会省略 turnCredits，必须用 full
  const st = await (await fetch(`${ORIGIN}/plugins/dsh-connect-workbuddy/usage?region=cn&detail=full`, {
    headers: { accept: "application/json" }
  })).json();
  const rates = {};
  for (const m of st.models || []) if (typeof m.creditMultiplier === "number") rates[m.id] = m.creditMultiplier;
  return { at: Date.now(), turnCredits: st.turnCredits, rates, balance: st.credits?.total };
}

/** 把窗口内所有 workbuddy 调用按模型汇总 */
function collect(fromMs) {
  const byModel = new Map();
  const perSession = new Map();
  let calls = 0;
  for (const entry of listSessionLogs(defaultSessionsRoot())) {
    const events = readSessionEvents(entry.filePath);
    const indexByStep = new Map();
    const samples = [];
    for (const ev of events) {
      if (!ev || typeof ev !== "object") continue;
      if (ev.type === "llm/retry-started") { indexByStep.delete(`${ev.data?.turn}:${ev.data?.step}`); continue; }
      if (ev.type !== "assistant/message" && ev.type !== "assistant/attempt") continue;
      if (typeof ev.time !== "number" || ev.time < fromMs) continue;
      if (!isWorkbuddyProvider(ev.data?.message?.source?.provider)) continue;
      const rec = {
        model: String(ev.data.message.source.model ?? ""),
        miss: Number(ev.data.usage?.inputTokens) || 0,
        hit: Number(ev.data.usage?.cacheReadTokens) || 0,
        out: Number(ev.data.usage?.outputTokens) || 0
      };
      const k = `${ev.data.turn}:${ev.data.step}`;
      const p = indexByStep.get(k);
      if (p !== undefined) samples[p] = rec; else { indexByStep.set(k, samples.length); samples.push(rec); }
    }
    let sessWeight = 0;
    for (const s of samples) {
      calls += 1;
      const acc = byModel.get(s.model) || { miss: 0, hit: 0, out: 0, calls: 0 };
      acc.miss += s.miss; acc.hit += s.hit; acc.out += s.out; acc.calls += 1;
      byModel.set(s.model, acc);
    }
    void sessWeight;
    if (samples.length > 0) perSession.set(entry.sessionDir, samples.length);
  }
  return { byModel, perSession, calls };
}

const cmd = process.argv[2];

if (cmd === "start") {
  const snap = await snapshot();
  fs.writeFileSync(STATE, JSON.stringify(snap), "utf8");
  console.log(`起点已记录 ${new Date(snap.at + 8 * 3600000).toISOString().slice(11, 19)}`);
  console.log(`  turnCredits.total = ${snap.turnCredits.total}`);
  console.log(`  turns             = ${snap.turnCredits.turns}`);
  console.log(`  balance           = ${snap.balance}`);
  console.log(`\n状态文件: ${STATE}`);
} else if (cmd === "stop") {
  if (!fs.existsSync(STATE)) { console.error("没有起点快照，先跑 start"); process.exit(2); }
  const start = JSON.parse(fs.readFileSync(STATE, "utf8"));
  // 给日志落盘留一点缓冲：DSH 实时写，但最后几个事件可能还在缓冲里
  await new Promise((r) => setTimeout(r, 2500));
  const end = await snapshot();
  const fromMs = start.at;

  const { byModel, perSession, calls } = collect(fromMs);
  const dt = (end.at - start.at) / 1000;
  const dCredit = end.turnCredits.total - start.turnCredits.total;
  const dTurns = end.turnCredits.turns - start.turnCredits.turns;

  console.log(`=== 增量窗口 ${new Date(fromMs + 8 * 3600000).toISOString().slice(11, 19)} → ${new Date(end.at + 8 * 3600000).toISOString().slice(11, 19)}（${dt.toFixed(0)}s）===`);
  console.log(`turnCredits: total ${start.turnCredits.total} → ${end.turnCredits.total}  (Δ${dCredit.toFixed(4)})`);
  console.log(`             turns ${start.turnCredits.turns} → ${end.turnCredits.turns}  (Δ${dTurns})`);
  console.log(`日志里的 workbuddy 调用: ${calls} 次\n`);

  let weighted = 0;
  for (const [model, a] of byModel) {
    const mult = end.rates[model];
    const eq = a.miss + a.hit * HIT + a.out * OUT;
    const w = Number.isFinite(mult) ? (eq * mult) / 1e6 : 0;
    weighted += w;
    console.log(
      `  ${model.padEnd(22)} ×${String(mult).padEnd(5)} ${String(a.calls).padStart(4)} 次  ` +
      `未命中 ${String(a.miss).padStart(8)}  命中 ${String(a.hit).padStart(9)}  输出 ${String(a.out).padStart(6)}  ` +
      `→ 倍率·百万 ${w.toFixed(5)}`
    );
  }
  console.log(`\n等价「倍率 × 百万未命中 token」 = ${weighted.toFixed(6)}`);

  if (weighted > 0 && dCredit > 0) {
    const X = dCredit / weighted;
    console.log(`\n反推 missPerMultiplierMillion = ${X.toFixed(2)}`);
    console.log(`  现用 283.4 → 比值 ${(X / 283.4).toFixed(3)}`);
    const gap = dTurns - calls;
    if (gap > 0) {
      console.log(`\n⚠️ 有 ${gap} 次上游流未出现在会话日志里（标题生成等），它们也扣了积分`);
      console.log(`   → 真实系数略低于 ${X.toFixed(2)}；差额越大，需要越保守`);
    } else if (gap === 0) {
      console.log(`\n✓ 轮次数与日志调用数完全对上，这个系数是干净的`);
    }
  } else if (dCredit === 0 && weighted === 0) {
    console.log(`\n窗口内没有活动，无法标定`);
  } else if (dCredit === 0) {
    console.log(`\n窗口内有 ${calls} 次调用但 turnCredits 没增加 —— 上游没回 credit 字段（unknownTurns 会增加）`);
  }

  console.log(`\n各会话调用数:`);
  for (const [dir, n] of [...perSession].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(n).padStart(4)}  ${dir.slice(0, 50)}`);
  }
  fs.unlinkSync(STATE);
} else {
  console.error("用法: node test/_incremental.mjs start|stop");
  process.exit(2);
}
