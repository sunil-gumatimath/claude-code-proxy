# Proxy Audit Fixes (Findings 1–8) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix verified audit findings 1–8: sync fallback on body failures, wide events on early rejections, health-penalty cap, cooldown backoff, lazy evlog import, bounded upstream body reads, `/ready` in client-key mode, and prompt-cache markers beyond system behind a live-proof gate.

**Architecture:** Small, surgical changes inside the existing module boundaries. `runtime.ts` gains a capped penalty and consecutive-failure backoff; `handlers/body.ts` gains a general bounded stream reader reused by the sync and error paths; `handlers/messages.ts` loops sync attempts over remaining candidates and emits wide events from one guarded place; `wide.ts` loads evlog lazily; `translate.ts` forwards cache markers only if a live Kilo spike proves the gateway accepts them.

**Tech Stack:** Bun (TypeScript, ESM), `bun test`, Biome. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-13-proxy-audit-fixes-design.md`

## Global Constraints

- No new dependencies and no new configuration settings.
- Do not commit; leave the working tree for user review.
- Preserve existing Anthropic error shapes and the final-error behaviour when a fallback chain exhausts (existing test `tests/integration.test.ts:67` must stay green).
- Preserve the exported signatures used by existing tests unless a task says otherwise.
- Verification per task: the task's named tests, then `bun run check` at the end.

## Review Focus

- Sync request where every candidate returns a 200-with-error body: client still gets the current 502 shape after the chain exhausts, not a hang or a 500.
- Client disconnects mid-sync-body-read: no fallback spin, no model cooldown (client aborts are not upstream failures).
- Streaming turn with wide events on: exactly one event per turn (the new finally-emit must not double-emit or emit early).
- A `Retry-After` hint larger than the computed backoff: the hint wins.
- `/ready` called with a request key while `PROXY_API_KEY` is set: the proxy secret is never probed upstream.

---

### Task 1: Prompt-cache spike (decision gate for Task 9)

**Files:**
- Create (temporary, not committed): spike script under the OS temp dir.

**Interfaces:**
- Produces: a decision — which placements (content-part `cache_control`, tool-level `cache_control`) Kilo accepts (200 vs 400) and whether a repeat request reports `cached_tokens > 0` in usage. Task 9 implements only placements that passed.

- [ ] **Step 1: Write the spike** — Script loads config via `loadConfig()` (Bun.env picks up `.env`), posts twice to `{kiloBaseUrl}/chat/completions` with the default free model: a stable prefix (system text repeated past ~6000 tokens) marked with `cache_control` on (a) a user text content part, (b) a tool object as `{"type":"function","cache_control":{...},"function":{...}}`. Print status and `usage` of both calls; print no keys.
- [ ] **Step 2: Run it** — Run: `bun run <spike>`. Decision: a placement is "proven" only if both calls return 200 and the second shows `prompt_tokens_details.cached_tokens > 0` (or an equivalent cached field). If no `.env` key or no network, record "inconclusive" and Task 9 is skipped entirely.

### Task 2: Cap lifetime successes in `healthPenalty`

**Files:**
- Modify: `src/runtime.ts:133-151`
- Test: `tests/runtime.test.ts` (extend `describe("healthPenalty")` at line 265)

**Interfaces:**
- Produces: unchanged exported signature `healthPenalty({failures, successes, latencyMs, ageMs?}): number`.

- [ ] **Step 1: Write the failing test** — `expect(healthPenalty({failures:100, successes:100_000, latencyMs:0, ageMs:0})).toBeGreaterThan(healthPenalty({failures:0, successes:10, latencyMs:0, ageMs:0}))` (today the veteran scores ≈ −99699 vs −9).
- [ ] **Step 2: Run it** — Run: `bun test tests/runtime.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** — In the return expression replace `- args.successes` with `- Math.min(args.successes, 50)`.
- [ ] **Step 4: Run it** — Run: `bun test tests/runtime.test.ts`. Expected: PASS (existing penalty tests unaffected: they use successes ≤ 2).

### Task 3: Exponential cooldown backoff on consecutive failures

**Files:**
- Modify: `src/runtime.ts:338-378` (`ModelCooldowns`)
- Test: `tests/runtime.test.ts` (existing cooldown describe)

**Interfaces:**
- Produces: unchanged public API (`isCooling`, `fail(model, cooldownMs?)`, `succeed(model)`). Behaviour: the n-th consecutive failure (no success between) cools for `min(15min, cooldownMs * 2^(n-1))`; first failure still cools exactly `cooldownMs`; an explicit `cooldownMs` hint (Retry-After) is honoured as `max(hint, computed)`; `succeed()` resets the count.

- [ ] **Step 1: Write failing tests** — With `new ModelCooldowns(1000)`: after one `fail("m")`, `isCooling` true and a manual check via a second failure that expiry lengthens (assert by expiring: use short real cooldowns like existing tests do, or expose nothing new — assert second consecutive `fail` keeps the model cooling past the first duration using the same timing style as the existing cooldown tests). Plus: `succeed("m")` then `fail("m")` cools for the base duration only. Plus hint wins: `fail("m", 60_000)` with base 1000 stays cooling at 2s.
- [ ] **Step 2: Run it** — Expected: FAIL on the backoff-length assertion.
- [ ] **Step 3: Implement** — Add `private failures = new Map<string, number>()`. In `fail`: increment the model's consecutive count (re-insert for recency; evict oldest beyond 100 entries, mirroring `lastFailureAt`); compute `base * 2**min(count-1, 20)` capped at `15 * 60_000`; if an explicit finite `cooldownMs` argument was passed use `Math.max(hint, computed)`. In `succeed`: delete the count. Do NOT delete the count when `isCooling` finds an entry expired (that would reset the backoff before the next attempt).
- [ ] **Step 4: Run it** — Run: `bun test tests/runtime.test.ts tests/integration.test.ts`. Expected: PASS.

### Task 4: General bounded stream reader in `handlers/body.ts`

**Files:**
- Modify: `src/handlers/body.ts:40-92`
- Create: `tests/body.test.ts` (no existing direct tests for `readBodyLimited` — grep confirms)

**Interfaces:**
- Produces: `readStreamLimited(body: ReadableStream<Uint8Array> | null, maxBytes: number, readTimeoutMs?: number): Promise<string>` — same semantics as `readBodyLimited` minus the `content-length` precheck (throws `BODY_TOO_LARGE` / `BODY_ABORTED` via existing constants). `readBodyLimited(req, maxBytes, readTimeoutMs?)` keeps its signature and delegates after the declared-length check.

- [ ] **Step 1: Write the failing test** — A stream of two chunks exceeding `maxBytes` rejects with `BODY_TOO_LARGE`; a stalled stream rejects with `BODY_ABORTED` after `readTimeoutMs`.
- [ ] **Step 2: Run it** — Expected: FAIL (function missing).
- [ ] **Step 3: Implement** — Move the reader loop into `readStreamLimited`; cancel the reader quietly on error (existing behaviour); keep the per-read deadline race.
- [ ] **Step 4: Run it** — Run: `bun test`. Expected: PASS, no regressions in body-limit paths.

### Task 5: Cap upstream error-body reads

**Files:**
- Modify: `src/handlers/upstream.ts:235` (consume `readStreamLimited(response.body, config.maxBodyBytes)`; on non-abort error use `""` as errText)
- Test: `tests/integration.test.ts` upstream-error describe (add one case)

**Interfaces:**
- Consumes: `readStreamLimited` from Task 4.
- Produces: unchanged `callUpstream` contract. The header timer stays armed during this read exactly as today (a stall aborts into the existing timeout/fallback path); clear it right after the read attempt, before status handling.

- [ ] **Step 1: Write the failing test** — Stub upstream returns 500 with a body larger than a small `maxBodyBytes` override; assert client gets the mapped status response and the proxy returns (today it also returns, so assert on memory-shape indirectly: the returned error message must not contain the oversized tail — truncate placeholder behaviour). Acceptable assertion: response status equals upstream status and message does not include a sentinel string placed past the cap.
- [ ] **Step 2: Run it** — Expected: FAIL (sentinel present in message).
- [ ] **Step 3: Implement** as per Interfaces.
- [ ] **Step 4: Run it** — Run: `bun test tests/integration.test.ts`. Expected: PASS.

### Task 6: Sync path falls back on body-level failures

**Files:**
- Modify: `src/handlers/messages.ts:194-208` (sync branch + loop), `:357-467` (`handleSync`, `SyncArgs` gains `maxBodyBytes: number`)
- Test: `tests/integration.test.ts` sync describe

**Interfaces:**
- Consumes: `callUpstream` (unchanged), `readStreamLimited` (Task 4), `recordModelFailure` from `runtime.ts`.
- Produces: `handleSync` returns `{ response: Response; retryable: boolean }` (internal only). Retryable = upstream-side body failure: `parsed.error`, body-read timeout (`BODY_ABORTED` from the bounded reader), body too large, malformed JSON. Each retryable outcome: `runtime.cooldowns.fail(target)`, `recordModelFailure(target)`, wide fields set but NOT emitted (Task 7's finally emits the final one); loop in `handleMessages` then calls `callUpstream` with the remaining untried targets and `recordFallback()`. Client-abort errors still propagate (no retry, no cooldown). Success and final-failure responses are emitted by `handleSync` as today.
- Sync body read: replace `upstream.json()` + manual deadline race with `readStreamLimited(upstream.body, maxBodyBytes, timeoutMs)` then `JSON.parse`; map `BODY_TOO_LARGE` → retryable 502, `BODY_ABORTED` → retryable 504 (existing messages), `SyntaxError` → retryable 502 "Upstream returned malformed JSON".

- [ ] **Step 1: Write failing tests** — (a) Counting stub: first model → 200 `{error:{message:"model overloaded"}}`, fallback model → valid completion; assert client 200 with fallback text and ≥2 upstream calls. (b) All candidates → 200-error: assert final 502 (existing test already covers shape; keep green). (c) Sync body stall with tiny `upstreamTimeoutMs` and a healthy fallback: assert 200 from fallback. (d) Malformed JSON body from primary, valid from fallback: assert 200. (e) Client aborts mid-sync-body-read (stub body that rejects on abort, request signal aborted): assert exactly 1 upstream call and `getRuntime(cfg).cooldowns.isCooling(primary)` is false.
- [ ] **Step 2: Run it** — Expected: FAIL on (a), (c), (d) (single call, 502/504 today — (a) verified by audit reproduction).
- [ ] **Step 3: Implement** the loop + `handleSync` changes per Interfaces. `remaining` excludes already-tried display ids (same `tried` set pattern as the stream retry at `messages.ts:139-188`). `detach()` runs per attempt in a `finally` around each `handleSync` call.
- [ ] **Step 4: Run it** — Run: `bun test tests/integration.test.ts`. Expected: PASS.

### Task 7: Emit wide events for early rejections

**Files:**
- Modify: `src/handlers/messages.ts:36-215`
- Test: `tests/integration.test.ts` (new wide describe) or `tests/wide.test.ts` cross-import — prefer integration test beside handleMessages tests; must call `resetWideEventsForTests()` in `afterEach` of that block to avoid leaking drain state into other tests.

**Interfaces:**
- Produces: every `POST /v1/messages` turn emits exactly one wide event when enabled. Implementation: outer-scope `let wideMarked = false` + `markWide(status, outcome)` that sets fields; call it before each early return (401 auth, parse-body `Response` via its `.status`, allowlist 400, no-candidates 400, busy 429 / client-gone 499, `!outcome.ok` via `outcome.response.status`); `let handedOff = false` set in the stream branch before `return handleStream(...)`; in the existing `finally`, `if (!handedOff) wide?.emit()` after `releaseSlot/finishRequest` handling. In `catch`, mark 500/`error` before `proxyFailure`. `emit()` is idempotent so sync-emitted events are unaffected.

- [ ] **Step 1: Write the failing test** — Enable file drain to a temp dir; call `handleMessages` with a not-permitted model; after a short sleep assert exactly one NDJSON line with `status: 400`. (Audit reproduced today: 0 lines.) Add a streaming case: stub `sseResponse` completion with `stream: true`, collect the stream, assert exactly one line total (guards the `handedOff` finally-emit).
- [ ] **Step 2: Run it** — Expected: FAIL (no file).
- [ ] **Step 3: Implement** per Interfaces.
- [ ] **Step 4: Run it** — Run: `bun test tests/integration.test.ts tests/wide.test.ts`. Expected: PASS; also assert a normal sync turn still yields exactly one line (add to the same test block if cheap).

### Task 8: `/ready` honours a request-supplied key; cancel probe bodies

**Files:**
- Modify: `src/handlers/ready.ts:42-102`, `src/server.ts:79-84`
- Test: `tests/integration.test.ts` `describe("handleReady")` (line 1075)

**Interfaces:**
- Produces: `handleReady(config, now?, requestApiKey?)` (existing two-arg calls keep working). Effective probe key per provider: config key, else — only for the default model's provider and only when `config.proxyApiKey` is empty — the request key. Cache key gains a short hash of any request key used (never the raw key beyond the in-memory cache key). Every probe response body is cancelled after classification.

- [ ] **Step 1: Write failing tests** — (a) Config keys empty + request key + stub fetch 200 → 200 `ready`, stub saw `Authorization: Bearer <request-key>`. (b) Same but `proxyApiKey` set in config → still 503 `skipped`, fetch not called with the proxy secret. (c) Existing tests keep passing.
- [ ] **Step 2: Run it** — Expected: FAIL on (a).
- [ ] **Step 3: Implement** per Interfaces; server route passes `cfg.proxyApiKey ? "" : extractApiKey(req)` (import `extractApiKey` in `server.ts`).
- [ ] **Step 4: Run it** — Run: `bun test tests/integration.test.ts`. Expected: PASS.

### Task 9: Lazy evlog import

**Files:**
- Modify: `src/wide.ts:17-18, 40-60, 75-105`
- Test: `tests/wide.test.ts`

**Interfaces:**
- Produces: no static `evlog`/`evlog/fs` imports. `initWideEvents(config)` returns immediately when disabled; when enabled it kicks off `import("evlog")` (and `import("evlog/fs")` for file drain) fire-and-forget, guarded by a generation counter so `resetWideEventsForTests()` invalidates a pending import. `startWide` returns `undefined` until loading finishes (early requests may miss wide events — accepted, documented in the file header comment), then behaves exactly as today via stored `createLogger`/`initLogger` function references typed as `typeof import("evlog").createLogger` etc.

- [ ] **Step 1: Write the failing test** — Update `tests/wide.test.ts` enabled case: after `initWideEvents(...)`, poll `wideEventsEnabled()` with a bounded wait (e.g. up to 1s of `Bun.sleep(10)`) until true, then proceed. Today's implementation passes instantly; this test instead guards the new async contract plus a reset-during-load case: init → reset → wait → still disabled.
- [ ] **Step 2: Run it** — Expected: both cases pass against today's synchronous loader (they pin the async contract); the reset-during-load case exists to fail if Step 3 omits the generation guard — verify by temporarily removing the guard once, then restore.
- [ ] **Step 3: Implement** per Interfaces; delete static imports; keep `createFsDrain` options identical.
- [ ] **Step 4: Run it** — Run: `bun test tests/wide.test.ts && bun test`. Expected: PASS.

### Task 10: Forward cache markers beyond system (only if Task 1 proved a placement)

**Files:**
- Modify: `src/translate.ts:114-123` (tools), `:283-284` (user text parts), `:402-412` (`simplifyContent`)
- Test: `tests/translate.test.ts` (extend cache_control describe at line 1687)

**Interfaces:**
- Consumes: Task 1 decision. Under existing `options.promptCaching` only:
  - User text parts copy `cache_control` from the Anthropic block.
  - `simplifyContent` collapses a single text part to a string ONLY when it has no `cache_control`.
  - Tool definitions gain `cache_control` at exactly the placement Task 1 proved.
- Produces: unchanged signatures; `promptCaching: false` output byte-identical to today.

- [ ] **Step 1: Write failing tests** — With `{ promptCaching: true }`: user text block with `cache_control` yields a parts array whose part carries the marker (not a plain string); tool with `cache_control` yields the proved placement. With `{}`: both absent (existing behaviour).
- [ ] **Step 2: Run it** — Expected: FAIL.
- [ ] **Step 3: Implement** per Interfaces. Assistant messages unchanged (string content stays).
- [ ] **Step 4: Run it** — Run: `bun test tests/translate.test.ts`. Expected: PASS.

### Task 11: Final verification

- [ ] **Step 1:** Run `bun run check` — format, lint, typecheck, full suite green.
- [ ] **Step 2:** Re-run the audit reproductions (sync 200-error fallback now 200 with 2 calls; wide early-reject now 1 event; healthPenalty veteran vs newcomer ordering flipped).
- [ ] **Step 3:** `git status` review — only intended files changed; spike script stays out of the repo; no commits made.
