<div align="center">

# dsh-faremeter — A Fare Meter for AI Chats

Token fares across the official tiers with peak/off-peak hours — from Nov 1, 2026, per-request web Search/Fetch billing (¥5 per 1,000) — and **WorkBuddy-attached models metered in credits (✦)**. Per turn · per session · per workspace, with CNY and credits side by side.

[简体中文](README.md) · **English**

[![npm](https://img.shields.io/npm/v/dsh-faremeter)](https://www.npmjs.com/package/dsh-faremeter)
![DSH Plugin](https://img.shields.io/badge/DSH-Plugin-3B82F6)
![DeepSeek API Pricing](https://img.shields.io/badge/DeepSeek-API_Pricing-4D6BFE)
![Peak/Off-peak](https://img.shields.io/badge/pricing-peak%2Foff--peak-F59E0B)
![Search·Fetch per-request](https://img.shields.io/badge/Search%C2%B7Fetch_per--request-22C55E)
![WorkBuddy credits](https://img.shields.io/badge/WorkBuddy-credits-8B5CF6)
![tests](https://img.shields.io/badge/tests-110_passed-2EA44F)
![License](https://img.shields.io/badge/license-MIT-8A8F98)

<img src="assets/banner.png" alt="dsh-faremeter promo: three display surfaces with CNY amounts" width="720">

</div>

It displays costs in three places:

| Location | What it shows |
|---|---|
| Action row of each assistant reply (next to the token-usage pill) | Cost of that turn (¥ or ✦ credits) |
| Composer dock (next to the official stats pill) | This session / all sessions cumulative (¥ and ✦ side by side) |
| End of each workspace row in the sidebar | Cumulative per workspace (¥ and ✦ side by side) |

**Two currencies side by side, never converted.** `¥` = DeepSeek's official CNY price; `✦` = WorkBuddy credits. One number, one meaning — folding credits into CNY would produce a quantity that is neither.

## ① DeepSeek official prices (CNY)

Amounts follow **DeepSeek's official API prices**, in two independent billing dimensions:

**① Token billing** (three token buckets, two day-part tiers):

| Billing bucket | Price tier |
|---|---|
| Cache-hit input (`cacheReadTokens`) | Cache-hit price |
| Cache-miss input (`uncachedInputTokens`) | Cache-miss price |
| Output (`outputTokens`, reasoning included) | Output price |

**Peak/off-peak**: peak hours = **Mon–Fri 9:00–12:00 and 14:00–18:00 Beijing time** (excluding Chinese public holidays); peak price = off-peak price × 2. Everything else — weekends, make-up workdays that fall on weekends, and public holidays all day — is off-peak.

Current token prices (CNY per million tokens, `[off-peak, peak]`):

| Model | Cache hit | Cache miss | Output |
|---|---|---|---|
| `deepseek-flash` | 0.02 / 0.04 | 1 / 2 | 4 / 8 |
| `deepseek-v4-pro` | 0.15 / 0.30 | 4.5 / 9 | 13.5 / 27 |

**② Search / Fetch per-request billing** (official announcement 2026-10-25; **effective 2026-11-01 00:00 Beijing time** — earlier calls are free; no peak/off-peak distinction):

| API | Billing unit | Price |
|---|---|---|
| Search (server-side `web_search`) | per 1,000 successful requests | ¥5 |
| Fetch (server-side `web_fetch`) | per 1,000 successful requests | ¥5 |

How "one successful request" is determined from session logs: a `web_fetch` whose `tool/result` has no `isError`/`error` counts as one; a single `web_search` call with N sub-queries counts as N requests. The effective-date gate uses the **request initiation time**.

> ⚠️ `web_search` has **two execution paths** (measured 2026-11-17): when DeepSeek's server-side search tool handles it, **no** `web/deepseek-search-llm-request` event is written; when the harness drives a local LLM to search, each sub-query writes one. Both really do hit the Search API and are billed per request — only the second is visible in logs, so "sub-queries == request events" is **not** an invariant (an older version of `live-ledger` asserted it and reported a false alarm; fixed).

> Price snapshot: token prices verified 2026-09-19; Search/Fetch prices from the official announcement of 2026-10-25. When DeepSeek adjusts prices again, update `FLASH_PRICE` / `PRO_PRICE` / `WEB_REQUEST_UNITS` in **both** `lib/client.js` and `lib/cost-core.mjs` (tests keep the two implementations bit-identical).

## ② WorkBuddy credits (✦)

Models attached through `dsh-connect-workbuddy` (provider `workbuddy` / `workbuddy-global`)
are billed in **credits**, not CNY. This plugin splits on the **provider prefix**: workbuddy
calls go to credits, everything else stays CNY — so a session that mixes both bills each
side correctly.

### Why it is an estimate, and how good the estimate is

The real charge only ever appears in the upstream SSE's final frame as `usage.credit`, and
**that field never lands in DSH's session logs** (measured here: 15,912 `assistant/message`
events, `usage` carries only the three token buckets — zero `credit` keys). Per-turn credits
therefore have to be derived from the upstream-published **credit multiplier**
(`creditMultiplier`) × tokens.

The conversion factor was calibrated from **four independent samples** (re-calibrated
2026-12-14, superseding the 11-17 value):

| Sample | Real credits | Derived factor |
|---|---|---|
| Single session (figure the user saw in WorkBuddy) | 131.69 | 13.49 |
| Increment #1 (`turnCredits` delta, 2 turns) | 1.42 | 14.45 |
| Increment #2 (same, 3 turns) | 2.15 | 14.56 |
| Increment #3 (same, 1 turn) | 0.72 | 14.60 |

The increments are the clean ones: in all three windows `turnCredits.turns` grew by
**exactly** the session log's call count (2=2, 3=3, 1=1), so no hidden requests slipped in.

**Key finding: WorkBuddy charges the same unit price for all three token buckets.**

| Cache-hit discount assumed | Spread across the four samples |
|---|---|
| **1 (same price)** | **8.3%** |
| 1/5 | 12.0% |
| 1/39 (old value) | 35.2% |

The old value copied DeepSeek's CNY table ("hit ¥0.02 vs miss ¥1", a 50× gap), but
**credits are a different metering system that does not distinguish cache hits**. That old
rule made every turn **understate by 21%–46%** (single session estimated 104.44 vs 131.69).

Defaults:

```js
// one copy in lib/credit-core.mjs, one inlined in lib/client.js — tests pin them bit-identical
CREDIT_RATE_DEFAULTS = {
  missPerMultiplierMillion: 13.5,  // credits / (multiplier × 1M tokens)
  hitToMissRatio: 1,               // all three buckets priced alike
  outToMissRatio: 1                // output share is tiny; 1 vs 4 differs by < 1%
};
```

Meaning: multiplier 0.11 (the DeepSeek family) = **1.485 credits per million tokens**.
Back-check: single session off by **+0.1%**, increments by −6.6% to −7.5% (upstream rounds
each charge to two decimals).

> The full evidence chain — including a wrong intermediate conclusion that was overturned,
> and an unexplained 400 hidden requests — is in [docs/credit-notes.md](docs/credit-notes.md).

### Calibration: proving the estimate against a real balance

Every 2 minutes the host reads two **read-only** routes of `dsh-connect-workbuddy`:
the model catalog (multipliers, including currently-active promo discounts) and the account
balance. The first balance reading becomes a **baseline**; each later reading is subtracted
from it, giving "what was really spent inside this observation window". Divided by the
window's estimated credits, that is the calibration factor, and the dock panel states the
direction plainly:

- `Estimate is close (real / estimated ≈ 0.97)`
- `Actually charged more (real / estimated ≈ 2.3)`
- `Actually charged less (real / estimated ≈ 0.5)`

**No factor is shown unless all three hold**: a baseline exists, the balance actually
dropped, and the estimate is non-zero. No evidence, no number — inventing a `1.0` would
read as "already calibrated".

> ⚠️ Known boundary: if you also used the **same account in the WorkBuddy client** during
> the window, that spend lands in the delta and inflates the factor. It is not separable from
> logs, so the panel says so instead of pretending otherwise.

### Failure posture

- Catalog unreadable → empty multiplier table → each turn shows `✦—` (**not** 0): "cannot
  compute" and "cost nothing" are different claims.
- Balance unreadable → no calibration row; estimation keeps working.
- WorkBuddy absent / signed out → credits block reports `available:false`; the CNY ledger is
  **completely unaffected**.
- Model missing from the catalog → counted in `creditUnpriced`, panel shows "N calls not
  included" rather than silently treating them as free.

---

## UI

```
Per turn (next to token usage):
  Copy  Feedback  Branch  1.6M tokens used  ¥0.920  21:50
                                     └─ this plugin

Composer dock (next to the official stats pill):
  … 12 turns · 3 steps · 42 tok/s   1.6M tokens · 92% cached   ¥3.84

Sidebar workspaces:
  ▼ price-display-plugin                ¥1.23
      session-9cc5451a…
  ▼ ssh-plugin                          ¥18.46
      session-3611dbc7…
```

- The per-turn pill shows a `▲` marker during peak hours; click it for the full breakdown (model, day-part, cache-hit ratio, the three unit prices, per-bucket amounts and total; turns with search/fetch get extra per-request rows).
- **WorkBuddy turns switch to a `✦` pill**: the panel lists the multiplier, the conversion factor and the three buckets, closing with "estimated from the upstream multiplier; the real charge is on your WorkBuddy bill".
- The dock pill opens: this session / this workspace / all sessions / **credit breakdown and WorkBuddy balance / calibration drift** / search & fetch breakdown / ledger scan status.
- Workspace amounts use `pointer-events:none`, so they never block the row's collapse/expand click.
- Uninstalling the plugin fully restores the DOM — no leftover nodes.

## Where the three numbers come from

| Number | Data source | Coverage |
|---|---|---|
| Per-turn amount / credits | Client: `useChat` → the `turn-tail` node's `tokenUsage` plus `routes[].provider`; multipliers come from the ledger snapshot | Turns currently loaded |
| Session / all-time / workspace | Host: scans every session log under `~/.dsh/sessions` | **Includes historical sessions from before the plugin was installed** |
| Credit calibration | Host: `dsh-connect-workbuddy`'s read-only catalog and balance routes | The observation window since this plugin started |

The host ledger treats **session log files as the single source of truth**: DSH persists events in real time, so file contents are always current. The plugin re-scans incrementally every 15 seconds (only files whose mtime/size changed); the initial full scan runs asynchronously in slices 1.2 s after startup (measured on this machine: 168 sessions / ~100 MB of compressed logs → **4.7 s**). When the multiplier table changes, every cached file is invalidated and re-scanned — the files did not change, but "what that call was worth" did.

Session logs are a multi-frame format — one JSON object per line, each line compressed into its own zstd frame — and `zstdDecompressSync` only inflates the first frame. `lib/session-scan.mjs` ports the frame-scanning logic from the official `dsh-session-persistence-jsonl` package (pure JS, no Node private APIs) to decompress frame by frame.

Workspace attribution: the `cwd` in the `session` header event; the host then maps `workspaceId ↔ path` via the `workspaceRegistry` service and publishes `byWorkspaceId`, which the client matches directly against `data-row-key="workspace:<id>"` rows.

## Billing details (matching the official rules)

- **Cache hits are priced separately**: hit input is charged at the hit price and missed input at the miss price, multiplied and summed — never blended into an average.
- **`cacheWriteTokens` is not billed separately**: DeepSeek has only hit / miss / output tiers; cache-write cost is already included in missed input. Copying Anthropic's `cacheWrite × 1.25` would overstate the cost.
- **`reasoningTokens` is not billed twice**: DSH's `outputTokens` already includes reasoning tokens.
- **Peak/off-peak is judged at the turn's request time** (the turn's ending time), converted to UTC+8 before comparison — so a different host timezone can never skew the result.
- **Search/Fetch is billed per successful request** (¥0.005 each, no peak/off-peak), gated by the effective date: the request initiation time is compared against Beijing 2026-11-01 00:00; earlier calls are free. Failed requests (results carrying `isError`/`error`) and calls without a result are not counted.
- **A Search's "request count" = its sub-query count**: a `web_search` call issues one Search API request per entry in its `queries` array (measured to match the `web/deepseek-search-llm-request` event count in host logs exactly). The client cannot see those events, so both sides count sub-queries; the raw event count is kept as a live-ledger cross-check.
- **Amounts accumulate in integer fixed-point**: internally everything sums as integers in units of 1e-8 CNY (`tokens × price × 100`), converted only for display — no floating-point drift, so "total = sum of parts" always holds. Search/Fetch uses the same scaling (500,000 units per request). Credits use their own scale (1e-6 credit, `creditUnits`); the two ledgers are **never added together**.
- **Unrecognized models are estimated at Flash prices**, clearly stated in the panel — never pretending to be exact.
- **Split on provider**: anything whose `provider` starts with `workbuddy` goes to credits, everything else to CNY; a session mixing both bills each side on its own. The test is a prefix rather than an allow-list, so a future region cannot silently fall back to CNY.
- **Promo discounts replace the multiplier only while active**: a catalog `promos[].discount.multiplier` counts only when `displayMode` is `replace`/`strikethrough` **and** both its absolute window and its daily hours hold — a "night discount" badge does not discount during the day (same rule the upstream client uses).

## Install

**Option 1: npm (recommended)** — published to npm; prebuilt installs skip the `allowBuilds` build-approval step:

```powershell
# Run inside the DSH desktop profile directory (~/.dsh/profiles/desktop)
cd $env:USERPROFILE\.dsh\profiles\desktop
npm install dsh-faremeter
# Then add "dsh-faremeter" to the dsh.profile.bundles array in package.json
```

**Option 2: source / Release** — clone this repo (or unzip the release bundle from [Releases](https://github.com/scientificmaniac/dsh-faremeter/releases)) and run inside the plugin directory:

```powershell
# Preview what will change (no writes)
pwsh -File install-profile.ps1 -WhatIf

# Install into the desktop profile (handles dependency, bundles and junction for you)
pwsh -File install-profile.ps1

# Uninstall
pwsh -File install-profile.ps1 -Uninstall
```

The script: backs up the profile's `package.json` → adds a `link:` dependency → appends `dsh-faremeter` to `dsh.profile.bundles` → creates a junction under the profile's `node_modules`.

**After installing you must fully quit and restart DSH Desktop** (closing the window is not enough — the process must exit) so the client bundle gets compiled into `window.__DSH_BOOT__`.

## Host shapes this plugin relies on

| Item | Value |
|---|---|
| Slots | `conversation.chat.assistant-actions` (list, session scope, `order: 20`) |
| Entry id | `faremeter` |
| Data source | slot standard props' `useChat` → `turn-tail` node's `data.tokenUsage` (including `routes[].provider`) / `data.closing.time` |
| Injected services | `slots` only |
| External read-only dependency | `dsh-connect-workbuddy`'s `/plugins/dsh-connect-workbuddy/{usage,account-credits}` (optional; without it there are simply no credits) |

Where the pill lands: it first renders an invisible anchor to learn its position inside the official action row, then walks up to `[data-clock="end"]` (the action row of a completed turn), takes that row's last child (the span holding the usage pill and clock), and portals the cost pill into a container inserted **after the usage pill, before the clock** via `ReactDOM.createPortal`.

**If placement fails the pill does not vanish — it falls back to its original slot position**: when the DOM shape changes or the row has no usage pill, the pill renders in the slot's own position (right of the copy button). That way "plugin not working" and "anchor not matched" never look identical.

**Data extraction**: in the real host, `snapshot.nodes` is a `MutableChatNodeStore` (has `get(key)` and `values()`, **no `forEach`**) — a trap we hit once: an early version iterated with `forEach`, silently found nothing, and the pill never appeared. `nodeListOf()` now accepts store / Map / plain-object shapes, pinned by a regression test.

## Packaging & distribution

```powershell
pwsh -File pack.ps1
```

Artifacts land in `dist\`:

| File | Purpose |
|---|---|
| `dsh-faremeter-<version>.tgz` | Standard npm package — this is what DSH plugin installation consumes. Contents strictly follow the `files` whitelist in `package.json`; **no tests or build scripts** |
| `dsh-faremeter-<version>.zip` | Source distribution: unzip to get the complete plugin directory and run `install-profile.ps1` directly; tests included for review |

The script runs **all four test groups first** — a failing test aborts the build. After packing it also: verifies the tgz entry list (required files present; no tests/deps/build scripts leaked in), unpacks the tgz into a temp directory and **really runs it** (loads `lib/index.js`, calls `apply()`, asserts routes register without throwing and client bundle markers are present), then produces the zip and prints its SHA256.

> Packing pins the npm cache to `.npm-cache\` (instead of the user's global cache) for reproducible builds without pollution.

## Troubleshooting

If the pill doesn't appear, open the browser console (Ctrl+Shift+I) and **type by hand**:

```js
__DSH_FAREMETER__
```

It returns a diagnostics object:

| Field | What to look at |
|---|---|
| `applies` | 0 = the client plugin was never applied (bundle not loaded) |
| `entries` | empty = entries never rendered; `hasUseChat:false` = host didn't provide `useChat`; `hasUsage:false` = no usage for this turn |
| `entries[].propKeys` | actual field list of the slot's standard props |
| `placements` | `endInfo:false` = the "after the usage pill" anchor wasn't found; the pill falls back to the action row's own position |
| `notes[0].nodeStore` | actual capabilities of the host's `snapshot.nodes` (`hasValues` / `hasForEach`…) |

When credits look wrong, check the `credits` block of `/faremeter/summary` first:

| Field | What to look at |
|---|---|
| `ratesSource` | `catalog` = multipliers were read from WorkBuddy; `none`/`empty` = not yet (not installed / not signed in / still starting) |
| `rates` | the multiplier table; a model absent from it shows `✦—` on that turn |
| `balance` | `null` = balance unreadable (estimation still works, calibration does not) |
| `calibration` | `null` = no evidence (no baseline / balance did not drop / estimate is zero) |
| `error` | why the upstream read failed |

Or run it offline once: `node test/credit-live.mjs` (reads this machine's two WorkBuddy routes plus real session logs).

Note: DevTools blocks *pasting*; typing is unaffected.

## Changing prices

Edit the price table at the top of `lib/client.js`:

```js
var FLASH_PRICE = { hit: [0.02, 0.04], miss: [1, 2], out: [4, 8] };  // [off-peak, peak]
var PRO_PRICE = { hit: [0.15, 0.3], miss: [4.5, 9], out: [13.5, 27] };
var PRICING = { "deepseek-flash": FLASH_PRICE, ... };
// Search / Fetch per-request billing (units per successful request; ¥5/1000 = 500,000)
var WEB_REQUEST_UNITS = 500000;
var WEB_BILLING_EFFECTIVE_MS = Date.UTC(2026, 10, 1) - 8 * 3600000;  // Beijing 2026-11-01 00:00
// WorkBuddy credit conversion (same values as lib/credit-core.mjs)
var CREDIT_RATE_DEFAULTS = { missPerMultiplierMillion: 13.5, hitToMissRatio: 1, outToMissRatio: 1 };
```

`lib/cost-core.mjs` contains the same constants — both copies must be updated together (`test/cost-core.test.mjs` will catch a mismatch). The same rule applies to the **credit conversion factor**: `CREDIT_RATE_DEFAULTS` in `lib/credit-core.mjs` must equal the constant in `lib/client.js`. Restart DSH Desktop to apply.

**To recalibrate the credit factor** (new model family, or the estimate no longer matches the balance):

```powershell
# Option 1 — single-session truth (most direct: paste the figure WorkBuddy shows you)
node test/_calibrate-session.mjs <sessionId> <real credits>

# Option 2 — incremental calibration (controlled experiment: start → run a few turns → stop)
node test/_incremental.mjs start
#   … send a few messages …
node test/_incremental.mjs stop
```

The incremental method is the reliable one: it uses the delta of `turnCredits` (the plugin's
in-memory accumulator, cleared on host restart) as ground truth, reads the token delta from
session logs over the same window, and divides them turn-for-turn.

> The `/probe` route returns **401** as of 2026-12-14 (DSH added auth to plugin routes), so it
> can no longer be used to sample a single `credit`.
```

**Every November**, once the State Council publishes next year's holiday schedule, add the new year's holidays to `HOLIDAY_VALLEY` — otherwise Chinese public holidays in the new year get billed at peak prices (double, all day). When out of date, the panel shows "holiday table not covering this year".

## Known limitations

- **Per-turn amounts judge peak/off-peak at the turn's end time** (a turn usually finishes within minutes, so boundary crossings are rare); **the host ledger prices each `assistant/message` individually by its own `time`**, making session/workspace totals more accurate than the per-turn figure.
- **When a turn switches models mid-flight**, the client's `tokenUsage` is only a turn-wide aggregate; the per-turn amount is estimated with the first model (noted in the panel). The host ledger prices each call by its actual model.
- **WorkBuddy credits are an estimate**: the real `credit` never reaches the logs (see above). Multipliers come from the upstream catalog and the factor is calibrated on the DeepSeek family; other families drift — balance-delta calibration *shows* the drift but **never rewrites the factor automatically**.
- **Calibration is polluted by other spend on the same account**: anything you did in the WorkBuddy client during the window also deducts credits and lands in the delta, indistinguishable from DSH's own spend.
- **A model missing from the multiplier catalog shows `✦—`**: withdrawn upstream, renamed, or referenced through an alias all look like this. The panel reports "N calls not included" rather than treating them as free.
- **Search/Fetch "success" is a log-level approximation**: the official wording bills successful requests, but logs don't record per-request outcomes — Fetch uses the `tool/result`'s `isError`/`error` (same failure semantics as the official client-ui-chat); a successful `web_search` counts all its sub-queries. Server-side retries of individual sub-queries are invisible, so the estimate may run slightly low.
- **`web_search` has two execution paths** (clarified 2026-11-17): the server-side DeepSeek search tool writes **no** `web/deepseek-search-llm-request` event, while the local-LLM path writes one per sub-query. Both really hit the Search API and are billed, but only the latter is visible — so "sub-queries == request events" was never a valid invariant (an older live-ledger asserted it and produced a false alarm; fixed).
- **web_search / web_fetch calls issued inside subagents** as sub-calls are not counted yet (sub-calls have a different log shape, and the client can't see other sessions' nodes either).
- **Workspace amounts depend on the official internal attribute `data-row-key="workspace:<id>"`** — the only stable anchor given there is no workspace-row slot. If an official update breaks the anchor, amounts **silently disappear** (fail-open) without breaking the sidebar.
- In **single-column / search / narrow-sidebar** modes the sidebar doesn't render workspace groups, so workspace amounts don't show — expected behavior.
- Amounts are **book values computed from the official price table** and credits are **estimates derived from upstream multipliers** — neither is an invoice; actual charges are whatever DeepSeek / WorkBuddy bills.

## Tests

```powershell
npm test                 # four groups: pricing-core parity / session scan & ledger / client / host routes
node test/live-ledger.mjs --limit 5 --rates '{"workbuddy:deepseek-v4.1-flash":0.11}'
                         # real local sessions: both ledgers, aggregation self-consistency, Search/Fetch cross-check
node test/credit-live.mjs # end-to-end: reads this machine's WorkBuddy catalog & balance against real sessions
python test/expected_cost.py --check  # 42 independent baseline vectors
```

| Test | What it pins down |
|---|---|
| `test/cost-core.test.mjs` | The **two pricing implementations** (host & client) agree bit-for-bit on the same vectors (prevents "per-turn sums ≠ session totals"), plus Search/Fetch constants, the effective-date gate, and per-request pricing; the **credit** implementations get the same treatment, including the easiest mistake of all: "unknown multiplier ≠ multiplier 0" |
| `test/session-scan.test.mjs` | zstd multi-frame scanning, torn-frame tolerance, same-(turn,step) replacement, `llm/retry-started` accumulation, Search/Fetch counting (success/failure/effective date/sub-queries), provider splitting (workbuddy only feeds credits), history re-pricing when multipliers change, ledger aggregation and incremental re-scan |
| `test/client.test.mjs` | DOM placement, real component execution, dock cumulative pill, workspace row injection, both slot registrations; **the credit pill uses ✦ not ¥, unknown multiplier shows —, the panel explains multiplier and factor, sidebar shows both currencies** |
| `test/host.test.mjs` | Route registration, loopback checks, method limits, JSON shape and cross-consistency of the three scopes; **the credit pipeline** (catalog/balance reads, baseline creation, graceful degradation with `available:false` while the CNY ledger stays intact) |
| `test/expected_cost.py` | An independent Python implementation generating the 42 baseline vectors |

The 42 vectors in `test/vectors.json` cover 8 peak-boundary moments, weekends / public holidays / make-up workdays, timezone conversion for UTC and other offsets, every token-bucket combination, and large/small magnitudes. The JS side compares with 1e-9 tolerance — two independent implementations reaching the same numbers is what makes them trustworthy.

`test/harness.mjs` is an offline test bench (fake DOM + stateful React stub + fake module loader) that actually executes `lib/client.js` and renders components, so "did the pill land next to the usage pill", "does clicking open the panel", and "did the workspace row get its amount" are all verified by real execution, not by reading code.

## Directory layout

```
lib/index.js        Host: cordis entry + read-only ledger route + workspace id mapping + credit sync & calibration
lib/ledger.mjs      Ledger: session scanning, incremental re-scan, per-session/workspace aggregation (two ledgers)
lib/session-scan.mjs Session logs: zstd multi-frame scanning & per-frame decompression, event folding, provider split
lib/cost-core.mjs   CNY pricing core (host side; kept identical to the client copy by tests)
lib/credit-core.mjs Credit pricing core: multiplier table, promo discounts, conversion factor, formatting (host side)
lib/client.js       Client: per-turn pill / dock cumulative / workspace amount injection (¥ and ✦)
cordis.patch.yml    bundle patch
install-profile.ps1 Installer
test/               Four test groups + offline test bench + independent baseline vectors (Python) + two real-data smoke scripts
docs/pricing-notes.md   Price & peak/off-peak verification notes (with credibility grading and sources)
docs/host-api-notes.md  Host API research (ledger/routes/workspace attribution)
docs/workspace-ui-notes.md  Workspace UI insertion-point research (anchors and fallback ladder)
docs/credit-notes.md    WorkBuddy credit calibration evidence: four-sample derivation, same-price proof, calibration limits
```
