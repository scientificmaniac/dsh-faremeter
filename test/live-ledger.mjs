/**
 * 真实数据冒烟：用**本机已有的会话日志**跑一遍账本，打印人民币与积分两套结果。
 *
 * 这不是单元测试（结论依赖机器状态），用来回答三个问题：
 *   1. 扫描真实会话要多久？
 *   2. 算出来的人民币总额是否量级合理（能按工作区排出来）？
 *   3. WorkBuddy 的积分估算与本机真实余额差对上多少（校准系数）？
 *
 * 运行：node test/live-ledger.mjs [--limit 5] [--rates <json>]
 *   例：node test/live-ledger.mjs --limit 5 --rates "{\"workbuddy:deepseek-v4.1-flash\":0.11}"
 */
import { createLedger, defaultSessionsRoot } from "../lib/ledger.mjs";
import { costOfEvents, listSessionLogs, readSessionEvents } from "../lib/session-scan.mjs";
import { formatYuan, UNITS_PER_YUAN, WEB_BILLING_EFFECTIVE_MS } from "../lib/cost-core.mjs";
import { formatCredits } from "../lib/credit-core.mjs";

const args = process.argv.slice(2);
const limitIndex = args.indexOf("--limit");
const limit = limitIndex >= 0 ? Number(args[limitIndex + 1]) || 5 : 5;
const ratesIndex = args.indexOf("--rates");
let rates = {};
if (ratesIndex >= 0) {
  try {
    rates = JSON.parse(args[ratesIndex + 1] || "{}");
  } catch (error) {
    console.error("--rates 不是合法 JSON：", error.message);
    process.exit(2);
  }
}

const root = defaultSessionsRoot();
console.log("会话根目录:", root);
if (Object.keys(rates).length > 0) console.log("积分倍率表:", JSON.stringify(rates));

const started = Date.now();
const ledger = createLedger({ sessionsRoot: root, log: (message) => console.log("  [ledger]", message) });
ledger.setCreditRates(rates);
await ledger.refresh();
const elapsed = Date.now() - started;

const snapshot = ledger.snapshot();
console.log(`\n扫描耗时: ${elapsed}ms，会话文件: ${snapshot.files}，完成: ${snapshot.complete}`);
console.log(`全部会话累计: ${formatYuan(snapshot.total / UNITS_PER_YUAN)}`);
if (snapshot.error) console.log("错误:", snapshot.error);

const workspaces = Object.entries(snapshot.workspaces || {})
  .sort((a, b) => b[1].units - a[1].units);
console.log(`\n工作区（共 ${workspaces.length} 个，按金额降序前 ${limit}）：`);
for (const [workspacePath, bucket] of workspaces.slice(0, limit)) {
  const name = workspacePath.split(/[\\/]/).filter(Boolean).pop() || workspacePath;
  const credit = bucket.creditUnits > 0 ? `  ✦${formatCredits(bucket.creditUnits / 1e6)} 积分` : "";
  console.log(`  ${formatYuan(bucket.units / UNITS_PER_YUAN).padStart(10)}  ${String(bucket.sessions).padStart(3)} 会话  ${name}${credit}`);
}

const sessions = Object.entries(snapshot.sessions || {}).sort((a, b) => b[1].units - a[1].units);
console.log(`\n会话（共 ${sessions.length} 个，前 ${limit}）：`);
for (const [sessionId, entry] of sessions.slice(0, limit)) {
  const name = entry.cwd === null ? "(未知)" : entry.cwd.split(/[\\/]/).filter(Boolean).pop();
  const credit = entry.creditUnits > 0 ? `  ✦${formatCredits(entry.creditUnits / 1e6)} 积分` : "";
  console.log(`  ${formatYuan(entry.units / UNITS_PER_YUAN).padStart(10)}  ${String(entry.turns).padStart(3)} 轮  ${name}  ${sessionId.slice(0, 20)}${credit}`);
}

// 一致性：工作区之和应等于全部
const workspaceSum = workspaces.reduce((sum, [, bucket]) => sum + bucket.units, 0);
const sessionSum = sessions.reduce((sum, [, entry]) => sum + entry.units, 0);
console.log("\n一致性检查（人民币）:");
console.log(`  工作区求和 = ${workspaceSum}，全部 = ${snapshot.total}，差 ${workspaceSum - snapshot.total}`);
console.log(`  会话求和   = ${sessionSum}，全部 = ${snapshot.total}，差 ${sessionSum - snapshot.total}`);
if (workspaceSum !== snapshot.total || sessionSum !== snapshot.total) {
  console.error("  ✗ 聚合不自洽！");
  process.exitCode = 1;
} else {
  console.log("  ✓ 两种聚合口径与总额完全一致");
}

// ── 积分口径 ──────────────────────────────────────────────────────────────
{
  console.log("\n积分口径（WorkBuddy）：");
  const creditSum = sessions.reduce((sum, [, entry]) => sum + (entry.creditUnits || 0), 0);
  const unpricedCalls = sessions.reduce((sum, [, entry]) => sum + (entry.creditUnpriced || 0), 0);
  const creditCalls = sessions.reduce((sum, [, entry]) => sum + (entry.creditCalls || 0), 0);
  const wsCreditSum = workspaces.reduce((sum, [, bucket]) => sum + (bucket.creditUnits || 0), 0);
  console.log(`  workbuddy 调用      : ${creditCalls} 次`);
  console.log(`  未定价调用（无倍率）: ${unpricedCalls} 次`);
  console.log(`  估算积分合计        : ${formatCredits(snapshot.creditUnits / 1e6)} 积分`);
  console.log(`  会话求和 / 工作区求和: ${formatCredits(creditSum / 1e6)} / ${formatCredits(wsCreditSum / 1e6)}`);
  if (creditSum !== snapshot.creditUnits || wsCreditSum !== snapshot.creditUnits) {
    console.error("  ✗ 积分聚合不自洽！");
    process.exitCode = 1;
  } else {
    console.log("  ✓ 积分三种口径一致");
  }
  if (Object.keys(rates).length === 0) {
    console.log("  （没有倍率表：全部调用都是「未定价」。用 --rates 传一份再跑）");
  }

  // 按模型列积分明细（只列真的花过的）
  const byModel = {};
  for (const [, entry] of sessions) {
    for (const [model, units] of Object.entries(entry.creditModels || {})) {
      byModel[model] = (byModel[model] || 0) + units;
    }
  }
  const models = Object.entries(byModel).sort((a, b) => b[1] - a[1]);
  if (models.length > 0) {
    console.log("  按模型：");
    for (const [model, units] of models) {
      console.log(`    ${formatCredits(units / 1e6).padStart(10)}  ${model}`);
    }
  }
}

// Search / Fetch 口径核对。
//
// ⚠️ 这里有一个**曾经写错的断言**（2026-11-17 修）：早期版本要求「子查询数 == 请求
// 事件数」，但本机实测证明这两者本来就不该相等 —— `web_search` 有两条完全不同的
// 执行路径：
//   · **服务端搜索工具**（DeepSeek 官方在请求体里挂 `web_search_20250305`）：
//     搜索由服务端完成，**不产生** `web/deepseek-search-llm-request` 事件；
//   · **本地 LLM 代打**（Harness 自己调一次 LLM 去搜索）：每次子查询一条
//     `web/deepseek-search-llm-request` 事件。
// 两条路径都真的向 Search API 发了请求、都要按次付费，只是日志里只有后者能看见。
// 所以现在只做「能看到事件的那部分必须逐个对上」的核对，另一部分单独计数。
{
  const webSum = sessions.reduce((sum, [, entry]) => sum + (entry.webUnits || 0), 0);
  const searchBilled = sessions.reduce((sum, [, entry]) => sum + (entry.searchRequests || 0), 0);
  const fetchBilled = sessions.reduce((sum, [, entry]) => sum + (entry.fetchRequests || 0), 0);
  let searchApiEvents = 0;
  for (const log of listSessionLogs(root)) {
    // 与计费口径同一个闸门：只数**生效线之后**的请求事件。
    for (const event of readSessionEvents(log.filePath)) {
      if (!event || event.type !== "web/deepseek-search-llm-request") continue;
      if (!(typeof event.time === "number" && event.time >= WEB_BILLING_EFFECTIVE_MS)) continue;
      searchApiEvents += 1;
    }
  }
  const independent = webCallStats(root);
  console.log(`\nSearch/Fetch 口径（计费生效线 ${new Date(WEB_BILLING_EFFECTIVE_MS).toISOString()}）：`);
  console.log(`  Search 请求事件数（本地代打路径）: ${searchApiEvents}`);
  console.log(`  独立关联统计·子查询数            : ${independent.querySum}（${independent.searchCallsOk} 次成功调用）`);
  console.log(`  其中无请求事件（走服务端搜索工具）: ${independent.querySum - independent.matchedEventSum}`);
  console.log(`  独立关联统计·成功抓取            : ${independent.fetchOk} 次`);
  console.log(`  当前计费金额（只算生效线后）      : ${formatYuan(webSum / UNITS_PER_YUAN)}（搜索 ${searchBilled} 次 + 抓取 ${fetchBilled} 次计入）`);
  if (independent.matchedEventSum !== searchApiEvents) {
    console.error(`  ✗ 有请求事件的那部分子查询（${independent.matchedEventSum}）与请求事件数（${searchApiEvents}）不一致，计费口径需要复核！`);
    process.exitCode = 1;
  } else {
    console.log(`  ✓ 有请求事件的子查询数与请求事件数逐一对上（${searchApiEvents}）`);
  }
  if (searchBilled !== independent.querySum) {
    console.error(`  ✗ 计费搜索次数（${searchBilled}）与独立统计（${independent.querySum}）不一致`);
    process.exitCode = 1;
  }
}

/**
 * 独立的 tool/call ↔ tool/result 关联统计（不 import costOfEvents 的任何逻辑）。
 *
 * 同时按「±3 分钟附近是否存在请求事件」把成功调用分成两条执行路径，
 * 供上面的交叉核对使用。
 *
 * @param {string} root 会话根目录
 */
function webCallStats(root) {
  let querySum = 0;
  let matchedEventSum = 0;
  let searchCallsOk = 0;
  let fetchOk = 0;
  const WINDOW_MS = 180000;
  for (const log of listSessionLogs(root)) {
    const events = readSessionEvents(log.filePath);
    const pending = new Map();
    const requestTimes = [];
    for (const event of events) {
      if (!event || typeof event !== "object") continue;
      if (event.type === "web/deepseek-search-llm-request") {
        if (typeof event.time === "number") requestTimes.push(event.time);
        continue;
      }
      if (event.type === "tool/call" && event.data && (event.data.name === "web_search" || event.data.name === "web_fetch")) {
        let queries = 1;
        if (event.data.name === "web_search") {
          try {
            const parsed = JSON.parse(String(event.data.arguments ?? ""));
            if (Array.isArray(parsed.queries)) queries = parsed.queries.length;
          } catch { /* 按 1 兜底 */ }
        }
        pending.set(String(event.data.callId), { name: event.data.name, time: event.time, queries });
      } else if (event.type === "tool/result") {
        const data = event.data || {};
        const message = data.message && typeof data.message === "object" ? data.message : {};
        const callId = String(data.toolCallId ?? message.toolCallId ?? "");
        const entry = pending.get(callId);
        if (entry === undefined) continue;
        pending.delete(callId);
        const failed = data.isError === true || message.isError === true || data.error !== undefined;
        if (failed || !(entry.time >= WEB_BILLING_EFFECTIVE_MS)) continue;
        if (entry.name === "web_fetch") {
          fetchOk += 1;
        } else {
          searchCallsOk += 1;
          querySum += entry.queries;
          if (requestTimes.some((at) => Math.abs(at - entry.time) <= WINDOW_MS)) matchedEventSum += entry.queries;
        }
      }
    }
  }
  return { querySum, matchedEventSum, searchCallsOk, fetchOk };
}
