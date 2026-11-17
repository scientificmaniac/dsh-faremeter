/**
 * 端到端验证（需要本机 DSH 正在运行）：
 *   · 读 WorkBuddy 的只读目录路由，用 credit-core 抽出倍率表；
 *   · 读账号余额路由，建立基线；
 *   · 用真实的会话日志跑一遍账本，看估算积分与「真实扣费」的比值。
 *
 * 这是**人工核对工具**，不是单元测试：它依赖本机登录态与上游余额，
 * 结论会随时间变化。运行：node test/credit-live.mjs
 */
import { createLedger, defaultSessionsRoot } from "../lib/ledger.mjs";
import { creditRatesOfCatalog, formatCredits, CREDIT_UNITS_PER_CREDIT } from "../lib/credit-core.mjs";

const ORIGIN = process.env.DSH_ORIGIN || "http://127.0.0.1:25358";
const REGION = "cn";

async function readJson(path) {
  const response = await fetch(ORIGIN + path, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`HTTP ${response.status} @ ${path}`);
  return response.json();
}

console.log("DSH 地址:", ORIGIN);

// ① 倍率表
let rates = {};
try {
  const catalog = await readJson(`/plugins/dsh-connect-workbuddy/usage?region=${REGION}&detail=fast`);
  const models = Array.isArray(catalog.models) ? catalog.models : [];
  rates = creditRatesOfCatalog(models, "workbuddy", Date.now());
  console.log(`倍率表：${models.length} 个模型 → ${Object.keys(rates).filter((k) => k.includes(":")).length} 条 provider 键`);
  const sample = Object.entries(rates).filter(([key]) => key.includes(":")).slice(0, 6);
  for (const [key, value] of sample) console.log(`  ×${value}  ${key}`);
} catch (error) {
  console.log("读不到 WorkBuddy 目录（可能没装/没登录）：", error.message);
}

// ② 余额
let balance = null;
try {
  const answer = await readJson(`/plugins/dsh-connect-workbuddy/account-credits?region=${REGION}`);
  const selected = (answer.accounts || []).find((a) => a && a.selected === true) || (answer.accounts || [])[0];
  if (selected && typeof selected.credits === "number") {
    balance = { credits: selected.credits, accountId: selected.id };
    console.log(`\n真实余额：${formatCredits(selected.credits)} 积分（账号 ${String(selected.id).slice(0, 8)}…）`);
  }
} catch (error) {
  console.log("读不到余额：", error.message);
}

// ③ 账本
const ledger = createLedger({ sessionsRoot: defaultSessionsRoot(), log: () => {} });
ledger.setCreditRates(rates);
const started = Date.now();
await ledger.refresh();
const snapshot = ledger.snapshot();
const estimated = snapshot.creditUnits / CREDIT_UNITS_PER_CREDIT;
console.log(`\n账本：${snapshot.files} 个会话，扫描 ${Date.now() - started}ms`);
console.log(`  人民币合计      : ¥${(snapshot.total / 1e8).toFixed(2)}`);
console.log(`  workbuddy 调用  : ${Object.values(snapshot.sessions).reduce((n, s) => n + (s.creditCalls || 0), 0)} 次`);
console.log(`  未定价调用      : ${Object.values(snapshot.sessions).reduce((n, s) => n + (s.creditUnpriced || 0), 0)} 次`);
console.log(`  估算积分合计    : ${formatCredits(estimated)} 积分`);

// ④ 逐模型
const byModel = {};
for (const entry of Object.values(snapshot.sessions)) {
  for (const [model, units] of Object.entries(entry.creditModels || {})) {
    byModel[model] = (byModel[model] || 0) + units;
  }
}
const models = Object.entries(byModel).sort((a, b) => b[1] - a[1]);
if (models.length > 0) {
  console.log("  按模型：");
  for (const [model, units] of models) {
    console.log(`    ${formatCredits(units / CREDIT_UNITS_PER_CREDIT).padStart(10)}  ${model}`);
  }
}

// ⑤ 与真实余额的对照：只做「量级是否合理」的说明，不下结论。
// 余额差包含了本插件观测窗口之外的花费（WorkBuddy 客户端、其他工具），
// 所以这里刻意**不算**校准系数 —— 那必须由宿主在它自己的观测窗口里算。
if (balance !== null && models.length > 0) {
  console.log(`\n真实余额 ${formatCredits(balance.credits)} 积分。`);
  console.log("  注意：余额是「现在还剩多少」，不区分谁花的；");
  console.log("  校准系数只能由宿主在它自己的观测窗口内（基线 → 最新）计算，见 /faremeter/summary 的 credits.calibration。");
}

// ⑥ 自洽
const sessionSum = Object.values(snapshot.sessions).reduce((n, s) => n + (s.creditUnits || 0), 0);
const workspaceSum = Object.values(snapshot.workspaces).reduce((n, s) => n + (s.creditUnits || 0), 0);
if (sessionSum === snapshot.creditUnits && workspaceSum === snapshot.creditUnits) {
  console.log("\n✓ 积分三种口径一致");
} else {
  console.error(`\n✗ 积分口径不自洽：会话 ${sessionSum} / 工作区 ${workspaceSum} / 总额 ${snapshot.creditUnits}`);
  process.exitCode = 1;
}
