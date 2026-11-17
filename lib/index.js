/**
 * dsh-faremeter —— 宿主半边
 *
 * 两种职责：
 *   1. **让本包成为 cordis 树上的一行** —— `dsh.client` 的客户端 bundle 是靠
 *      「宿主 Loader 的条目里有这个包」被 `dsh-client-modules` 扫出来、编进
 *      `window.__DSH_BOOT__` 的。没有宿主条目，客户端产物永远不会被加载。
 *   2. **提供费用账本** —— 扫描 `~/.dsh/sessions` 下所有会话日志，算出
 *      「每个会话 / 每个工作区 / 全部」花了多少钱，通过只读路由
 *      `GET /faremeter/summary` 交给客户端。
 *
 * 为什么账本放宿主：客户端只能看到当前打开的会话，而「每个工作区用了多少钱」
 * 要跨会话；会话日志还是 zstd 多帧压缩的，只有宿主侧（Node）能解。
 *
 * 三条纪律：
 *   1. **apply() 绝不抛错**：同步抛错会让条目 fiber 失败，启动审计会报
 *      「Failed to load plugins」。外部依赖全走可选注入 + try/catch。
 *   2. **不阻塞启动**：首次全量扫描在 `setTimeout` 之后异步分片进行，扫描完成前
 *      API 返回已扫到的部分并标 `complete: false`。
 *   3. **只读 + 仅回环**：路由只回 JSON，不接受写入，非回环 Host 一律 403。
 *
 * @module dsh-faremeter
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { createLedger, defaultSessionsRoot } from "./ledger.mjs";
import { CREDIT_UNITS_PER_CREDIT, creditRatesOfCatalog } from "./credit-core.mjs";

/** 包标识（与 `package.json` 的 name、客户端 bundle 的 id 必须一致）。 */
const PACKAGE_ID = "dsh-faremeter";

/** 账本快照路由。 */
const SUMMARY_PATH = "/faremeter/summary";

/** 首次扫描延迟：让 DSH 启动先完成，别抢 IO。 */
const FIRST_SCAN_DELAY_MS = 1200;

/** 周期刷新：活跃会话的日志文件一直在增长，需要定期增量重扫。 */
const REFRESH_INTERVAL_MS = 15000;

/**
 * WorkBuddy 的只读路由（由 `dsh-connect-workbuddy` 自己注册）。
 * 两者都在回环上、都是 GET、都只读：`usage` 给模型目录与积分倍率，
 * `account-credits` 给每个账号的真实余额。本插件**只读它们，绝不写**。
 */
const WORKBUDDY_USAGE_PATH = "/plugins/dsh-connect-workbuddy/usage";
const WORKBUDDY_CREDITS_PATH = "/plugins/dsh-connect-workbuddy/account-credits";

/** 积分倍率/余额的拉取节拍：目录变得慢，余额也不想太勤（每次是一次上游读）。 */
const CREDIT_SYNC_INTERVAL_MS = 120000;
/** 首次同步延迟：等 WorkBuddy 插件自己先就绪。 */
const CREDIT_SYNC_DELAY_MS = 4000;
/** 单次回环请求超时。 */
const CREDIT_FETCH_TIMEOUT_MS = 8000;
/** 读哪个区域（国内版）；国际版没有账号时读它只会拿到 signed-out。 */
const CREDIT_REGION = "cn";

/** 客户端产物的静态标记审计里要看的两个插槽名（见 auditClientBundle）。 */

/**
 * 静态核对客户端产物：只读文件、查关键标志，**不执行**产物。
 * 任何问题只告警，绝不阻断启动（产物坏了，坏的也只是那几个胶囊）。
 *
 * @param log 告警用的日志函数。
 */
function auditClientBundle(log) {
  try {
    const bundle = readFileSync(fileURLToPath(new URL("./client.js", import.meta.url)), "utf8");
    const problems = [];
    if (!bundle.includes(`id: "${PACKAGE_ID}"`) && !bundle.includes(`id:"${PACKAGE_ID}"`)) {
      problems.push("bundle id 不匹配");
    }
    if (!bundle.includes("__ModuleLoader__.load")) problems.push("不是模块加载器 bundle");
    if (!bundle.includes("return module.exports")) problems.push("工厂没有交出 exports");
    if (!bundle.includes("conversation.chat.assistant-actions")) problems.push("没有声明每轮插槽");
    if (!bundle.includes("conversation.composer.dock")) problems.push("没有声明输入框底部插槽");
    if (!bundle.includes(SUMMARY_PATH)) problems.push("没有引用账本路由");
    if (!bundle.includes("isWorkbuddyProvider")) problems.push("没有积分分流（WorkBuddy 积分不会显示）");
    if (!/exports\.apply\s*=/.test(bundle)) problems.push("没有导出 apply");
    if (problems.length > 0) {
      log(`客户端产物 lib/client.js 检查未通过（费用显示可能不会出现）：${problems.join("；")}`);
      return;
    }
    log(`客户端产物 lib/client.js 就绪（${Buffer.byteLength(bundle, "utf8")} 字节，静态检查通过）`);
  } catch (error) {
    log(`客户端产物 lib/client.js 不可读（费用显示不会出现）：${String(error)}`);
  }
}

/**
 * 判断请求是否来自本机回环。
 * @param {object} req node:http 请求
 * @returns {boolean}
 */
function isLoopbackRequest(req) {
  try {
    const hostHeader = String((req && req.headers && req.headers.host) || "");
    const hostname = hostHeader.replace(/^\[/, "").replace(/\]:?(\d+)?$/, "").replace(/:\d+$/, "");
    if (hostname === "localhost" || hostname === "::1") return true;
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
  } catch {
    return false;
  }
}

/**
 * 宿主插件入口。
 *
 * @param ctx 宿主 cordis 上下文
 */
export function apply(ctx) {
  const candidate = ctx?.logger;
  const sink = typeof candidate === "function" ? candidate(PACKAGE_ID) : candidate;
  const log = (message) => {
    try {
      if (sink && typeof sink.info === "function") sink.info(`[${PACKAGE_ID}] ${message}`);
      else console.info(`[${PACKAGE_ID}] ${message}`);
    } catch {
      /* 连日志都不能抛 */
    }
  };

  try {
    auditClientBundle(log);
  } catch {
    /* 审计失败也要静默成功 */
  }

  // ── 账本 ──────────────────────────────────────────────────────────────────
  let ledger = null;
  let refreshTimer = null;

  function ensureLedger() {
    if (ledger !== null) return ledger;
    try {
      ledger = createLedger({ sessionsRoot: defaultSessionsRoot(), log });
      // 倍率表可能已经先到了（插件重载）：账本第一次扫就用它，免得白扫一遍。
      if (Object.keys(creditSync.rates).length > 0) ledger.setCreditRates(creditSync.rates);
      const first = setTimeout(() => {
        void ledger.refresh();
      }, FIRST_SCAN_DELAY_MS);
      if (typeof first.unref === "function") first.unref();
      refreshTimer = setInterval(() => {
        void ledger.refresh();
      }, REFRESH_INTERVAL_MS);
      if (refreshTimer && typeof refreshTimer.unref === "function") refreshTimer.unref();
      log(`账本已启动：扫描 ${defaultSessionsRoot()}，每 ${REFRESH_INTERVAL_MS / 1000}s 增量刷新`);
    } catch (error) {
      log(`账本启动失败（客户端只会看到空数据）：${String(error)}`);
      ledger = null;
    }
    return ledger;
  }

  function disposeLedger() {
    try {
      if (refreshTimer !== null) clearInterval(refreshTimer);
      refreshTimer = null;
      ledger = null;
    } catch {
      /* 忽略 */
    }
  }

  // ── WorkBuddy 积分：倍率目录 + 真实余额校准 ───────────────────────────────
  /**
   * 为什么要有这一块：
   *
   * 会话日志里**没有** `credit` 字段（实测 15912 条 `assistant/message`，`usage`
   * 只有 token 三档），所以「每轮花了多少积分」只能按上游公布的倍率估算。而
   * 「一共花了多少积分」有**更硬的事实来源**：WorkBuddy 自己报的账号余额。
   *
   * 于是两块拼起来：
   *   · `rates`  → 每轮/每会话/每工作区的**分布**（按倍率估算）；
   *   · `balance`→ 一段窗口内的**总量真值**（余额差），用来算校准系数。
   *
   * 校准系数 = 真实扣费 / 估算扣费。它只在本插件观测窗口内有效（窗口起点时
   * 记一个余额基线），并且**只在两边都非零时**才算 —— 不拿 0 去除，也不拿
   * 「别人也在用这个账号」的差额冒充纯 DSH 消耗。
   */
  const creditSync = {
    /** 倍率表：`"<provider>:<model>"` / `"<model>"` → 倍率。 */
    rates: {},
    ratesSource: "none",
    ratesAt: 0,
    /** 模型目录里的模型数（诊断用）。 */
    catalogModels: 0,
    /** 余额基线：{ at, credits, accountId }。 */
    baseline: null,
    /** 最近一次读到的余额。 */
    latest: null,
    /** 账本里 workbuddy 积分合计的镜像（每轮同步时刷新，用于算偏差）。 */
    estimatedUnits: 0,
    lastError: null,
    syncing: false,
    timer: null
  };

  /**
   * 读一条本机回环只读路由，返回解析后的 JSON。
   *
   * 用全局 `fetch`（Node 22 自带）。超时用 AbortController，绝不因为
   * WorkBuddy 那边卡住把本插件的定时器拖死。
   *
   * @param {string} path 路由路径
   * @returns {Promise<object|null>}
   */
  async function readLoopbackJson(path) {
    if (typeof fetch !== "function") return null;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller === null
      ? null
      : setTimeout(() => {
        try { controller.abort(); } catch { /* 忽略 */ }
      }, CREDIT_FETCH_TIMEOUT_MS);
    if (timer !== null && typeof timer.unref === "function") timer.unref();
    try {
      const origin = loopbackOrigin();
      const response = await fetch(origin + path, {
        headers: { accept: "application/json" },
        signal: controller === null ? undefined : controller.signal
      });
      if (!response || !response.ok) {
        creditSync.lastError = `HTTP ${response ? response.status : "?"} @ ${path}`;
        return null;
      }
      return await response.json();
    } catch (error) {
      creditSync.lastError = String((error && error.message) || error);
      return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /**
   * 本机回环的 origin。优先问 `webServer.getOrigin()`（宿主的真实监听地址），
   * 拿不到就退回 127.0.0.1:80 —— 那条路几乎一定失败，但绝不抛。
   * @returns {string}
   */
  function loopbackOrigin() {
    try {
      const server = typeof ctx.get === "function" ? ctx.get("webServer") : ctx.webServer;
      if (server && typeof server.getOrigin === "function") {
        const origin = server.getOrigin();
        if (typeof origin === "string" && origin.startsWith("http")) return origin.replace(/\/$/, "");
      }
    } catch {
      /* 忽略 */
    }
    return "http://127.0.0.1";
  }

  /**
   * 从 WorkBuddy 的目录里取倍率表；取不到就保持上一次的表（或者空表）。
   * @returns {Promise<boolean>} 是否更新了倍率表
   */
  async function syncCreditRates() {
    const catalog = await readLoopbackJson(
      `${WORKBUDDY_USAGE_PATH}?region=${CREDIT_REGION}&detail=fast`
    );
    if (!catalog || typeof catalog !== "object") return false;
    const models = Array.isArray(catalog.models) ? catalog.models : [];
    const next = { ...creditRatesOfCatalog(models, "workbuddy", Date.now()) };
    // 国际版区域没账号时目录为空，不影响国内版的表。
    const globalModels = Array.isArray(catalog.globalModels) ? catalog.globalModels : [];
    if (globalModels.length > 0) {
      Object.assign(next, creditRatesOfCatalog(globalModels, "workbuddy-global", Date.now()));
    }
    creditSync.catalogModels = models.length + globalModels.length;
    if (Object.keys(next).length === 0) {
      // 目录还没就绪（比如 WorkBuddy 正在启动）：别把已有的表清空
      if (creditSync.ratesSource === "none") creditSync.ratesSource = "empty";
      return false;
    }
    creditSync.rates = next;
    creditSync.ratesSource = "catalog";
    creditSync.ratesAt = Date.now();
    return true;
  }

  /**
   * 读一次真实余额，并维护「观测窗口基线」。
   *
   * 基线只在**第一次拿到余额**时建立；之后每次同步只更新 `latest`。
   * 想重新建立基线（例如用户换了账号、或者中途在 WorkBuddy 客户端里花过积分），
   * 客户端面板上有一个「重置基线」的说明，靠的就是重启插件 / 换基线时刻。
   *
   * @returns {Promise<void>}
   */
  async function syncCreditBalance() {
    const answer = await readLoopbackJson(`${WORKBUDDY_CREDITS_PATH}?region=${CREDIT_REGION}`);
    if (!answer || !Array.isArray(answer.accounts)) return;
    const selected = answer.accounts.find((account) => account && account.selected === true)
      || answer.accounts[0];
    if (!selected || typeof selected.credits !== "number" || !Number.isFinite(selected.credits)) return;
    const reading = {
      at: Date.now(),
      credits: selected.credits,
      accountId: typeof selected.id === "string" ? selected.id : null
    };
    // 换了账号 = 换了一本账：旧基线不再可比，重新建。
    const switched = creditSync.latest !== null &&
      reading.accountId !== null &&
      creditSync.latest.accountId !== null &&
      reading.accountId !== creditSync.latest.accountId;
    if (creditSync.baseline === null || switched) creditSync.baseline = reading;
    creditSync.latest = reading;
  }

  /**
   * 一次完整同步：倍率 + 余额。失败只记日志，绝不影响账本路由。
   * @returns {Promise<void>}
   */
  async function syncCredits() {
    if (creditSync.syncing) return;
    creditSync.syncing = true;
    try {
      const changed = await syncCreditRates();
      if (changed && ledger !== null) {
        // 倍率是「历史调用值多少」的输入：变了就要让账本重算
        ledger.setCreditRates(creditSync.rates);
        void ledger.refresh();
      }
      await syncCreditBalance();
    } catch (error) {
      creditSync.lastError = String((error && error.message) || error);
    } finally {
      creditSync.syncing = false;
    }
  }

  /**
   * 启动积分同步（首次延迟 + 周期）。
   */
  function startCreditSync() {
    try {
      const first = setTimeout(() => { void syncCredits(); }, CREDIT_SYNC_DELAY_MS);
      if (typeof first.unref === "function") first.unref();
      creditSync.timer = setInterval(() => { void syncCredits(); }, CREDIT_SYNC_INTERVAL_MS);
      if (creditSync.timer && typeof creditSync.timer.unref === "function") creditSync.timer.unref();
      log(`积分同步已启动：每 ${CREDIT_SYNC_INTERVAL_MS / 1000}s 读一次 WorkBuddy 倍率与余额`);
    } catch (error) {
      log(`积分同步启动失败（只影响积分显示）：${String(error)}`);
    }
  }

  function stopCreditSync() {
    try {
      if (creditSync.timer !== null) clearInterval(creditSync.timer);
      creditSync.timer = null;
    } catch {
      /* 忽略 */
    }
  }

  /**
   * 校准结果：把「估算积分」与「余额差」对齐。
   *
   * 三条都不成立时返回 `null` —— 拿不出证据就别编一个系数。
   *   1. 有基线、有最新读数；
   *   2. 余额真的减少了（`spent > 0`）；
   *   3. 估算也是正的。
   *
   * `factor` = 真实 / 估算。用户在两次同步之间也在 WorkBuddy 客户端里花过积分，
   * 差额会混进来 —— 这点写进面板提示里，不假装精确。
   *
   * @param {number} estimatedUnits 账本里 workbuddy 积分合计（units）
   * @returns {{spent:number, estimated:number, factor:number, sinceAt:number, untilAt:number,
   *            accountId:string|null, direction:string}|null}
   */
  function calibrationOf(estimatedUnits) {
    const base = creditSync.baseline;
    const last = creditSync.latest;
    if (base === null || last === null) return null;
    const spent = base.credits - last.credits;
    const estimated = Number(estimatedUnits) / CREDIT_UNITS_PER_CREDIT;
    if (!(spent > 0) || !(estimated > 0)) return null;
    const factor = spent / estimated;
    return {
      spent: Math.round(spent * 1e6) / 1e6,
      estimated: Math.round(estimated * 1e6) / 1e6,
      factor: Math.round(factor * 1e4) / 1e4,
      // 偏差方向只给三种说法，别让用户读一串数字去猜
      direction: factor >= 1.15 ? "under" : (factor <= 0.87 ? "over" : "close"),
      sinceAt: base.at,
      untilAt: last.at,
      accountId: last.accountId
    };
  }

  // ── 工作区 id ↔ 路径 映射 ─────────────────────────────────────────────────
  /**
   * 账本按 `cwd` 聚合；侧边栏 DOM 上的 `data-row-key` 是 `workspace:<workspaceId>`。
   * 这里用宿主的 workspaces 服务把两者对上，让快照里能直接给 `byWorkspaceId`。
   * 服务不可用时就只给 `workspaces`（按 cwd），客户端会自己再映射一次。
   */
  function workspaceIdMap() {
    const map = {};
    try {
      // 官方服务名是 `workspaceRegistry`（在 web-app 层，不在 base 层，所以只能用
      // ctx.get 可选读，绝不能写进 inject —— 否则老宿主会把整条 fiber 挂成 PENDING）。
      const service = typeof ctx.get === "function"
        ? (ctx.get("workspaceRegistry") || ctx.get("workspaces"))
        : (ctx.workspaceRegistry || ctx.workspaces);
      if (!service) return map;
      const list = typeof service.list === "function" ? service.list() : service.workspaces;
      const entries = Array.isArray(list) ? list : (list && typeof list === "object" ? Object.values(list) : []);
      for (const entry of entries) {
        if (!entry || typeof entry !== "object") continue;
        // Workspace = { id, path, title, ... }；也兼容 { workspaceId, cwd }
        const id = entry.id ?? entry.workspaceId;
        const workspacePath = entry.path ?? entry.cwd;
        if (typeof id === "string" && typeof workspacePath === "string") map[id] = workspacePath;
      }
    } catch {
      /* 拿不到映射不影响按路径聚合的部分 */
    }
    return map;
  }

  /**
   * 生成给客户端的快照：在账本快照上补一份按 workspaceId 索引的费用，
   * 再补上 WorkBuddy 的积分块（倍率表 / 余额 / 校准偏差）。
   * @returns {object}
   */
  function clientSnapshot() {
    const base = ledger === null ? null : ledger.snapshot();
    if (base === null) {
      return {
        version: 1, total: 0, creditUnits: 0, sessions: {}, workspaces: {}, byWorkspaceId: {},
        credits: creditSnapshot(0), complete: false, error: "ledger unavailable"
      };
    }
    const byWorkspaceId = {};
    try {
      const map = workspaceIdMap();
      for (const [workspaceId, workspacePath] of Object.entries(map)) {
        const bucket = base.workspaces[workspacePath];
        if (bucket) {
          byWorkspaceId[workspaceId] = {
            units: bucket.units,
            webUnits: bucket.webUnits,
            creditUnits: bucket.creditUnits,
            creditCalls: bucket.creditCalls,
            creditUnpriced: bucket.creditUnpriced,
            sessions: bucket.sessions,
            turns: bucket.turns
          };
        }
      }
    } catch {
      /* 映射失败就返回空的 byWorkspaceId，客户端会退回按 path 匹配 */
    }
    const totalCreditUnits = typeof base.creditUnits === "number" ? base.creditUnits : 0;
    creditSync.estimatedUnits = totalCreditUnits;
    return { ...base, byWorkspaceId, credits: creditSnapshot(totalCreditUnits) };
  }

  /**
   * 给客户端的积分块。
   *
   * 字段分三类，客户端的展示逻辑按这三类分工：
   *   · `rates` / `ratesSource` —— 每轮估算用的倍率表；
   *   · `balance` —— 最近一次真实余额；
   *   · `calibration` —— 观测窗口内的「真实 / 估算」比对（拿不出证据时是 null）。
   *
   * @param {number} estimatedUnits 账本里的积分合计（units）
   * @returns {object}
   */
  function creditSnapshot(estimatedUnits) {
    return {
      available: creditSync.ratesSource === "catalog" || creditSync.latest !== null,
      rates: creditSync.rates,
      ratesSource: creditSync.ratesSource,
      ratesAt: creditSync.ratesAt,
      catalogModels: creditSync.catalogModels,
      balance: creditSync.latest === null
        ? null
        : {
          credits: creditSync.latest.credits,
          at: creditSync.latest.at,
          accountId: creditSync.latest.accountId
        },
      baseline: creditSync.baseline === null
        ? null
        : { credits: creditSync.baseline.credits, at: creditSync.baseline.at },
      estimatedCredits: Math.round((Number(estimatedUnits) / CREDIT_UNITS_PER_CREDIT) * 1e6) / 1e6,
      calibration: calibrationOf(estimatedUnits),
      error: creditSync.lastError
    };
  }

  // ── 只读路由 ──────────────────────────────────────────────────────────────
  /**
   * @param {{webServer: {register: Function}}} scope 注入后的上下文
   */
  function mountRoute(scope) {
    try {
      ensureLedger();
      scope.webServer.register({
        kind: "exact",
        path: SUMMARY_PATH,
        handler: async (req, res) => {
          const respond = (status, body) => {
            try {
              res.writeHead(status, {
                "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": "no-store"
              });
              res.end(typeof body === "string" ? body : JSON.stringify(body));
            } catch {
              /* 连接已断 */
            }
          };
          if (!isLoopbackRequest(req)) {
            respond(403, { error: "loopback only" });
            return;
          }
          const method = String((req && req.method) || "GET").toUpperCase();
          if (method !== "GET" && method !== "HEAD") {
            respond(405, { error: "method not allowed" });
            return;
          }
          try {
            respond(200, clientSnapshot());
          } catch (error) {
            respond(500, { error: String((error && error.message) || error) });
          }
        }
      });
      log(`账本路由已挂载：GET ${SUMMARY_PATH}`);
      startCreditSync();
    } catch (error) {
      log(`账本路由挂载失败（客户端读不到累计费用）：${String(error)}`);
    }
  }

  // 可选注入：webServer 不存在时本插件只是没有 HTTP 面，不应拖住整棵插件树
  try {
    if (typeof ctx.inject === "function") {
      ctx.inject(["webServer"], (scope) => {
        mountRoute(scope);
      });
    } else {
      const webServer = typeof ctx.get === "function" ? ctx.get("webServer") : ctx.webServer;
      if (webServer) mountRoute({ webServer });
    }
  } catch (error) {
    log(`注入 webServer 失败：${String(error)}`);
  }

  // 卸载清理
  try {
    const disposeAll = () => {
      disposeLedger();
      stopCreditSync();
    };
    if (typeof ctx.effect === "function") {
      ctx.effect(() => disposeAll, `${PACKAGE_ID}: ledger timer`);
    } else if (typeof ctx.on === "function") {
      ctx.on("dispose", disposeAll);
    }
  } catch {
    /* 清理注册失败不影响功能 */
  }
}

export default { apply };
