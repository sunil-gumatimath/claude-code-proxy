# Proxy audit fixes (findings 1–8) — design

Date: 2026-12-13. Source: end-to-end audit of this repo (316 tests green at audit time).
Load assumed: single user, local, mostly streaming, upstream latency dominates.

## Intent

Close the correctness gaps the audit verified, remove the failure-waiting tax,
and try the one potentially large speed win (prompt-cache markers) behind a
live proof gate. No new dependencies, no new config surface.

## Approaches considered

- **A (chosen): findings 1–8.** Correctness first, then cheap wait-time wins,
  then the cache-marker spike kept only if a live Kilo request proves it.
- **B: correctness only (1–3).** Smallest diff; leaves the repeated-hang and
  cache costs in place.
- **C: speed only (3, 4, 8, 9).** Rejected: leaves sync clients dying on the
  first flaky model while healthy fallbacks idle.

## Changes

1. **Sync fallback on body-level failures** (`handlers/messages.ts`): loop the
   sync attempt over remaining candidates (like the stream retry). A
   200-with-error body, a body-read timeout, or malformed JSON cools the model,
   records the failure, and tries the next candidate. Final error shape when
   the chain exhausts stays as today (existing test at
   `tests/integration.test.ts:67` still expects 502).
2. **Wide events on early rejections** (`handlers/messages.ts`): track the
   outcome/status at each return; emit once in `finally` (idempotent, so the
   sync/stream emit sites are unchanged).
3. **Health penalty cap** (`runtime.ts`): `Math.min(successes, 50)` in
   `healthPenalty`; regression test beside the existing decay test.
4. **Cooldown backoff** (`runtime.ts` `ModelCooldowns`): consecutive failures
   multiply the cooldown (×2 per failure, capped ~15 min), reset on success;
   an explicit Retry-After hint still wins when larger.
5. **Lazy evlog import** (`wide.ts`): no static `evlog` imports; dynamic import
   inside `initWideEvents` only when a switch is on. Default path then matches
   the README's zero-runtime-dependency claim.
6. **Bounded upstream body reads** (`handlers/upstream.ts`,
   `handlers/messages.ts`, `handlers/body.ts`): extract a stream-reader helper
   from `readBodyLimited` and cap error-body and sync-success reads at
   `MAX_BODY_BYTES`; overflow is an upstream failure.
7. **`/ready` with a request-supplied key** (`handlers/ready.ts`,
   `server.ts`): pass the client key (only when no `PROXY_API_KEY` is set) to
   the probe for the default provider; cancel unread probe bodies.
8. **Prompt-cache markers beyond system — spike-gated** (`translate.ts`):
   first a standalone live Kilo request with `cache_control` on a text part and
   a tool definition. Only if it returns 200 with `cached_tokens` in usage do
   we forward markers under the existing all-Kilo gate; a 400 or no
   `cached_tokens` drops the change entirely.

## Non-goals

Findings 9–12 (routing micro-scans, log ANSI/forging, config range clamps,
per-hit operational strings) are deferred. No request hedging, no new settings.

## Verification

One regression test per finding (sync fallback via fetch stub counting calls,
wide-event file contents, penalty cap, backoff sequence, ready with request
key, body-cap overflow). `bun run check` green, plus re-running the audit
reproductions. Finding 8 additionally requires the live spike result.
