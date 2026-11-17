/**
 * 宿主半边测试：路由注册、回环校验、方法限制、首次扫描后的 JSON 形状。
 *
 * 用假 ctx 驱动真实的 `lib/index.js`，不启动 http 服务器。
 */
import { apply } from "../lib/index.js";

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    const result = fn();
    if (result && typeof result.then === "function") throw new Error("请用 asyncTest");
    passed += 1;
  } catch (error) {
    failures.push(`${name}\n      ${error && error.message ? error.message : String(error)}`);
  }
}
const asyncTests = [];
function asyncTest(name, fn) {
  asyncTests.push([name, fn]);
}
function ok(condition, message) {
  if (!condition) throw new Error(message);
}
function eq(actual, expected, label) {
  if (!Object.is(actual, expected)) {
    throw new Error(`${label || "值"}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
  }
}

/** 造一个假 ctx，收集路由与清理函数。 */
function createFakeCtx() {
  const routes = [];
  const cleanups = [];
  const logs = [];
  const ctx = {
    logger: () => ({ info: (message) => logs.push(String(message)) }),
    inject: (deps, callback) => {
      ok(Array.isArray(deps), "inject 参数应是数组");
      callback({ webServer: { register: (route) => { routes.push(route); return { dispose() {} }; } } });
    },
    get: (name) => (name === "workspaceRegistry" ? null : undefined),
    effect: (fn) => {
      const cleanup = fn();
      if (typeof cleanup === "function") cleanups.push(cleanup);
      return () => {};
    }
  };
  return { ctx, routes, cleanups, logs };
}

/** 造一个假 req/res 对，返回 { status, headers, body }。 */
function callHandler(route, { method = "GET", host = "127.0.0.1:43120" } = {}) {
  return new Promise((resolve) => {
    const result = { status: 0, headers: {}, body: "" };
    const res = {
      writeHead(status, headers) {
        result.status = status;
        result.headers = headers || {};
      },
      end(chunk) {
        result.body = chunk === undefined ? "" : String(chunk);
        resolve(result);
      }
    };
    const req = { method, headers: { host } };
    Promise.resolve(route.handler(req, res)).catch((error) => {
      result.status = 500;
      result.body = String(error);
      resolve(result);
    });
  });
}

const fake = createFakeCtx();
apply(fake.ctx);

test("apply：注册 GET /faremeter/summary（exact）", () => {
  eq(fake.routes.length, 1, "应注册一条路由");
  eq(fake.routes[0].kind, "exact");
  eq(fake.routes[0].path, "/faremeter/summary");
  eq(typeof fake.routes[0].handler, "function");
  ok(fake.logs.some((line) => line.includes("账本路由已挂载")), "应有挂载日志");
});

test("apply：重复 apply / slots 异常都不抛错", () => {
  const original = console.error;
  console.error = () => {};
  try {
    apply({ inject: () => { throw new Error("boom"); }, get: () => undefined });
  } finally {
    console.error = original;
  }
});

asyncTest("路由：非回环 Host 一律 403", async () => {
  const response = await callHandler(fake.routes[0], { host: "evil.example.com" });
  eq(response.status, 403);
  ok(response.body.includes("loopback"), "应说明只允许回环");
});

asyncTest("路由：非 GET 方法 405", async () => {
  const response = await callHandler(fake.routes[0], { method: "POST" });
  eq(response.status, 405);
});

asyncTest("路由：回环 GET 返回 JSON 且首次扫描后形状完整", async () => {
  // 等首次扫描（apply 里延迟 1200ms 启动）
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const response = await callHandler(fake.routes[0], { host: "127.0.0.1:43120" });
  eq(response.status, 200);
  eq(response.headers["Content-Type"], "application/json; charset=utf-8");
  eq(response.headers["Cache-Control"], "no-store");
  const body = JSON.parse(response.body);
  ok(typeof body.total === "number", "应有 total");
  ok(body.sessions && typeof body.sessions === "object", "应有 sessions");
  ok(body.workspaces && typeof body.workspaces === "object", "应有 workspaces");
  ok(body.byWorkspaceId && typeof body.byWorkspaceId === "object", "应有 byWorkspaceId");
  ok(typeof body.updatedAt === "number", "应有 updatedAt");
  ok(typeof body.webUnits === "number", "应有 webUnits（Search/Fetch 汇总）");
  ok(body.files > 0, `应扫到本机会话（实际 ${body.files}），若本机没有会话日志这条可为 0`);
  // 三种口径自洽
  const workspaceSum = Object.values(body.workspaces).reduce((sum, bucket) => sum + bucket.units, 0);
  const sessionSum = Object.values(body.sessions).reduce((sum, entry) => sum + entry.units, 0);
  eq(workspaceSum, body.total, "工作区求和应等于 total");
  eq(sessionSum, body.total, "会话求和应等于 total");
  // Search/Fetch 口径自洽 + 分桶字段齐全
  const sessionWebSum = Object.values(body.sessions).reduce((sum, entry) => sum + (entry.webUnits || 0), 0);
  eq(sessionWebSum, body.webUnits, "会话 web 求和应等于 webUnits");
  for (const bucket of Object.values(body.workspaces)) {
    ok(typeof bucket.webUnits === "number", "工作区分桶应带 webUnits");
    ok(typeof bucket.searchRequests === "number" && typeof bucket.fetchRequests === "number", "工作区分桶应带 search/fetch 次数");
  }
});

asyncTest("路由：HEAD 也返回 200（不写 body）", async () => {
  const response = await callHandler(fake.routes[0], { method: "HEAD" });
  eq(response.status, 200);
});

asyncTest("路由：快照里带积分块（rates / balance / calibration / estimatedCredits）", async () => {
  await new Promise((resolve) => setTimeout(resolve, 100));
  const response = await callHandler(fake.routes[0], { host: "127.0.0.1:43120" });
  eq(response.status, 200);
  const body = JSON.parse(response.body);
  ok(typeof body.creditUnits === "number", "应有总的积分 units");
  ok(body.credits && typeof body.credits === "object", "应有 credits 块");
  const credits = body.credits;
  ok(typeof credits.rates === "object" && credits.rates !== null, "应有倍率表");
  ok(typeof credits.ratesSource === "string", "应说明倍率来源");
  ok(typeof credits.estimatedCredits === "number", "应给出估算积分");
  ok("balance" in credits, "应有余额字段（拿不到时是 null，不是缺失）");
  ok("calibration" in credits, "应有校准字段（拿不到证据时是 null）");
  ok("available" in credits, "应说明积分显示是否可用");
  // 积分与人民币各自独立：积分不出现在 total 里
  const creditInMoney = Object.values(body.sessions).reduce((sum, entry) => sum + (entry.creditUnits || 0), 0);
  eq(creditInMoney, body.creditUnits, "会话积分求和 = 总积分");
  ok(body.total >= 0, "人民币总额仍是纯人民币");
  // 工作区分桶也要带积分字段
  for (const bucket of Object.values(body.workspaces)) {
    ok(typeof bucket.creditUnits === "number", "工作区分桶应带 creditUnits");
    ok(typeof bucket.creditCalls === "number", "工作区分桶应带 creditCalls");
    ok(typeof bucket.creditUnpriced === "number", "工作区分桶应带 creditUnpriced");
  }
});

/* ══════════ 积分链路：WorkBuddy 目录 / 余额 / 校准（假 fetch） ══════════ */

/**
 * 造一个只认识本插件两条外部路由的假 fetch。
 *
 * 重点不是「值对不对」，而是这条链路的**失败姿态**：
 * 上游读不到时插件必须继续给出人民币账本、积分块降级为「不可用」，
 * 而不是整条路由 500 或者把「算不出」写成 0。
 *
 * @param {{usage?: object, credits?: object, fail?: boolean}} plan
 */
function installFakeWorkbuddy(plan) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    const target = String(url);
    calls.push(target);
    if (plan.fail === true) throw new Error("network down");
    if (target.includes("/plugins/dsh-connect-workbuddy/usage")) {
      return { ok: true, status: 200, json: async () => plan.usage || {} };
    }
    if (target.includes("/plugins/dsh-connect-workbuddy/account-credits")) {
      return { ok: true, status: 200, json: async () => plan.credits || { accounts: [] } };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

/** 造一个会把请求转发到已注册路由的假 ctx（webServer.getOrigin 指向它）。 */
function createLiveCtx(origin) {
  const routes = [];
  const cleanups = [];
  const ctx = {
    logger: () => ({ info: () => {} }),
    inject: (deps, callback) => {
      callback({
        webServer: {
          getOrigin: () => origin,
          register: (route) => { routes.push(route); return { dispose() {} }; }
        }
      });
    },
    get: (name) => (name === "webServer" ? { getOrigin: () => origin } : null),
    effect: (fn) => {
      const cleanup = fn();
      if (typeof cleanup === "function") cleanups.push(cleanup);
      return () => {};
    }
  };
  return { ctx, routes, cleanups };
}

asyncTest("积分链路：目录里的倍率被读进账本，余额被记成基线", async () => {
  const now = Date.now();
  const fakeWb = installFakeWorkbuddy({
    usage: {
      status: "signed-in",
      models: [
        { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash", creditMultiplier: 0.11 },
        { id: "glm-5.3", name: "GLM-5.3", creditMultiplier: 0.69 },
        // 夜间折扣：此刻生效就替换倍率（这里让它不生效，避免时钟依赖）
        {
          id: "glm-5.2", name: "GLM-5.2", creditMultiplier: 0.79,
          promos: [{
            id: "night", source: "promotion", priority: 100,
            schedule: { timezone: "Asia/Shanghai", daily: [{ start: "23:00", end: "23:01" }] },
            discount: { multiplier: 0.5, displayMode: "strikethrough" }
          }]
        },
        { id: "no-multiplier", name: "无倍率模型" }
      ]
    },
    credits: { accounts: [{ id: "acc-live", accountName: "test", selected: true, credits: 1000.5 }] }
  });
  const live = createLiveCtx("http://127.0.0.1:65000");
  try {
    apply(live.ctx);
    eq(live.routes.length, 1, "应注册路由");
    // 首次同步延迟 4s，首次扫描 1.2s
    await new Promise((resolve) => setTimeout(resolve, 5200));
    ok(fakeWb.calls.some((url) => url.includes("/usage")), "应该读过目录");
    ok(fakeWb.calls.some((url) => url.includes("account-credits")), "应该读过余额");

    const response = await callHandler(live.routes[0], { host: "127.0.0.1:43120" });
    eq(response.status, 200);
    const body = JSON.parse(response.body);
    eq(body.credits.ratesSource, "catalog", "倍率来自目录");
    ok(Object.keys(body.credits.rates).length > 0, "倍率表非空");
    eq(body.credits.rates["workbuddy:deepseek-v4.1-flash"], 0.11);
    eq(body.credits.rates["workbuddy:glm-5.3"], 0.69);
    eq(body.credits.rates["workbuddy:no-multiplier"], undefined, "没有倍率的模型不编一个");
    eq(body.credits.available, true);
    ok(body.credits.balance !== null, "应有余额");
    eq(body.credits.balance.credits, 1000.5);
    eq(body.credits.balance.accountId, "acc-live");
    ok(body.credits.baseline !== null, "第一次读到余额就建立基线");
    eq(body.credits.baseline.credits, 1000.5);
    // 余额还没动过 → 拿不出证据时 calibration 必须是 null，不能编一个 1.0
    eq(body.credits.calibration, null, "没有花费证据时不给校准系数");
    void now;
  } finally {
    fakeWb.restore();
    for (const cleanup of live.cleanups) {
      try { cleanup(); } catch (error) { /* 忽略 */ }
    }
  }
}, 15000);

asyncTest("积分链路：WorkBuddy 读不到时降级，不影响人民币账本", async () => {
  const fakeWb = installFakeWorkbuddy({ fail: true });
  const live = createLiveCtx("http://127.0.0.1:65001");
  try {
    apply(live.ctx);
    eq(live.routes.length, 1);
    await new Promise((resolve) => setTimeout(resolve, 5200));
    const response = await callHandler(live.routes[0], { host: "127.0.0.1:43120" });
    eq(response.status, 200, "上游全挂也必须是 200");
    const body = JSON.parse(response.body);
    ok(typeof body.total === "number", "人民币账本照常给出");
    ok(body.sessions && typeof body.sessions === "object");
    eq(body.credits.available, false, "积分不可用");
    eq(body.credits.balance, null, "没有余额");
    eq(body.credits.calibration, null, "没有校准");
    eq(typeof body.credits.error, "string", "应记录失败原因，便于排查");
    eq(body.creditUnits, 0, "没有倍率时积分为 0（而不是瞎猜）");
  } finally {
    fakeWb.restore();
    for (const cleanup of live.cleanups) {
      try { cleanup(); } catch (error) { /* 忽略 */ }
    }
  }
}, 15000);

asyncTest("积分链路：卸载时清掉积分同步定时器", async () => {
  const fakeWb = installFakeWorkbuddy({ usage: { models: [] }, credits: { accounts: [] } });
  const live = createLiveCtx("http://127.0.0.1:65002");
  try {
    apply(live.ctx);
    await new Promise((resolve) => setTimeout(resolve, 5200));
    eq(typeof live.cleanups[0], "function", "应注册清理函数");
    // 清理两次都不应抛（ctx.effect 的语义是可能被重复调用）
    live.cleanups[0]();
    live.cleanups[0]();
  } finally {
    fakeWb.restore();
  }
}, 15000);

await (async () => {
  for (const [name, fn] of asyncTests) {
    try {
      await fn();
      passed += 1;
    } catch (error) {
      failures.push(`${name}\n      ${error && error.message ? error.message : String(error)}`);
    }
  }
})();

for (const cleanup of fake.cleanups) {
  try { cleanup(); } catch (error) { /* 忽略 */ }
}

const total = passed + failures.length;
console.log(`\n宿主半边测试：${passed}/${total} 通过`);
if (failures.length > 0) {
  console.error("\n失败项：");
  for (const failure of failures) console.error(`  ✗ ${failure}`);
}
process.exit(failures.length > 0 ? 1 : 0);
