# ADR-006 — Request limits: admission, rate and cancellation

**Status:** proposed

## Context

PRD-001 R31 requires a per-identity rate limit whose rejections are
audited; R52 requires configurable bounds on request work and time. Today
nothing limits requests in flight or per caller, the request deadline only
races work that keeps running (`src/view/deadline.ts:9-27`), a client that
disconnects cancels nothing, upload checks run synchronously on the event
loop (`src/upload/check.ts:22-38`), and git runs with a fixed 30 s timeout
past the 15 s deadline (`src/policy/facts.ts:70`, `686-703`). Details,
per-concern bounds and costs: [DES-002](../design/DES-002-request-limits.md).

The choice adds configuration keys, an HTTP answer, an audit event and
reasons (public contract), a runtime dependency, and a worker thread
(load-bearing structure), so it needs an ADR (ADR-000).

Constraints: one MCP server per POST (ADR-001), so a client's
`notifications/cancelled` reaches a server that never saw the request
(`@modelcontextprotocol/sdk` 1.32.2 `dist/esm/shared/protocol.js:173-179`
looks the id up in its own map); writes commit atomically and one at a
time (ADR-002); no answer may depend on files the caller cannot list
(ADR-003 G10, constitution).

## Options considered

### A. Admission gate, tool-level fixed window from a library, one request signal, upload checks in a worker (recommended)

- Admission: after the grant check and before the body is read, refuse a
  request over `bounds.activeCalls` (all callers) or
  `bounds.activeCallsPerCaller` with HTTP 503 `{"error":"busy"}` and
  `Retry-After: 1`; audit event `request`, reason `busy`. The same event
  audits 404, 405, 413, parse and batch refusals.
- Rate: per identity, `bounds.callsPerWindow` tool calls per
  `bounds.windowMs`, counted in the tool layer with `rate-limiter-flexible`
  `RateLimiterMemory`; a rejected call returns the tool error `rate limit
  reached; retry in N s`, audited as its tool with reason `rate-limit`.
- Cancellation: one signal per call, `AbortSignal.any` of the SDK's
  `extra.signal` (aborted when the transport closes, `protocol.js:252-266`)
  and the deadline, passed to the walk, opens, `git` (`execFile`'s
  `signal`) and the write queue; upload checks run in one reused worker,
  terminated on abort. A write past its commit point finishes and is
  audited.
- Advantages: refused requests buffer no body; the audit record of a rate
  rejection names the tool and the model reads the reason; abandoned work
  stops; the event loop is never blocked by an upload check.
- Disadvantages: a dependency to screen and keep current; a signal
  parameter through `Vault`, `FactStore` and the write path; a worker entry
  module that must load from both the sources (tests) and `dist`; fixed
  windows admit up to twice the limit across a boundary.

### B. HTTP-level custom limits, race-only deadlines, cooperative upload checkpoints

- Rate and concurrency both at the HTTP handler, custom fixed window,
  answered 429 or 503; keep `beforeDeadline` and hold the admission slot
  until the abandoned work settles; add a checkpoint call to every loop of
  the upload checks.
- Advantages: no dependency; no signal plumbing; abandoned work is at least
  counted against the gate.
- Disadvantages: the rate audit cannot name the tool and counts protocol
  messages as calls; a hung git holds a slot for 30 s; abandoned scans
  burn the CPU other callers need; every loop in about 3,900 lines of
  `src/upload/` must call the checkpoint, one miss is unbounded, and the
  event loop stays blocked between checkpoints.

### C. Limits at the edge only

- An Access or WAF rate rule in front of the server; Node's
  `server.maxConnections` for concurrency; deadlines unchanged.
- Advantages: no server code; no dependency.
- Disadvantages: fails R31 (the server neither rejects nor audits), gives
  no per-identity concurrency limit, and leaves cancellation open.

## Decision

A, because:

- Over B on cancellation: work that is only raced keeps its resources, and
  aborting really stops it on Node 26.15.0. Measured on this host:
  `execFile("sleep", ["5"], {signal})` aborted at 50 ms rejected with
  `AbortError` at 53 ms; a worker spinning `for(;;){}` resolved
  `terminate()` 2 ms after the call, and a worker starts in 6 ms. Node
  documents both: `execFile` `signal` "allows aborting the child process
  using an AbortSignal" and remains appropriate "for cancellation,
  externally propagated aborts, and timeouts" (child_process, DEP0209);
  `worker.terminate()` "Stops all JavaScript execution in the worker thread
  as soon as possible" (worker_threads). A synchronous check cannot be
  preempted on the main thread at all: the timer that would abort it cannot
  fire while it runs (`check.ts:22-38` is synchronous) (inferred from the
  event-loop model).
- Over B on rate limiting: R31 counts calls and audits each rejection;
  only the tool layer knows the tool and already writes one record per call
  (`src/view/tools.ts:78-123`); the body cost B avoids is already avoided
  by the admission gate, which runs before `readBody`
  (`src/http/handler.ts:77`). The design rules prefer a mature library
  that passes the screen over new code (AGENTS.md section 4, rule 3), and
  `RateLimiterMemory` does exactly a per-key fixed window with the retry
  time (`msBeforeNext`, package README 11.7.1 lines 46-92), freeing a key
  when its window ends (`lib/component/MemoryStorage/MemoryStorage.js:53-62`).
- Over C: R31 says "the server shall reject ... and audit each rejection";
  an edge rule does neither in this server's log.

Changes from the options as written: none.

Components, one job each:

- `src/limits/gate.ts`: admit or refuse a request by requests in flight.
- `src/limits/rate.ts`: admit or refuse a tool call by its caller's window.
- `src/upload/isolated.ts`: run an upload check off the main thread and
  end it on abort; the only module that creates a `Worker`.
- `src/upload/worker.ts`: the worker entry; calls `checkUpload`.

Boundaries: `limits` imports only `contracts.ts` and the rate library;
`http` imports `gate`, `view/tools` imports `rate`; an ESLint rule keeps
`node:worker_threads` inside `isolated.ts`.

Dependency screen, `rate-limiter-flexible`, partial (2026-12-18; the task
completes it and the owner accepts it before it lands):

| Item | Result |
| --- | --- |
| Version | 11.7.1, published 2026-12-05; 11.8.0 (2026-12-15) fails the 7-day rule until 2026-12-22 |
| Maturity | major 11, about 6.1 million downloads a week (npm, 2026-12-10 to 2026-12-16); one maintainer |
| Dependencies | none, peer or optional none (npm registry) |
| Install scripts | none |
| Signatures | registry signatures present; no provenance attestation |
| License | ISC |
| Code reach | `lib/` (256 KiB; `index.js` requires 27 modules) requires no `child_process`, `net`, `http`, `https`, `fs` or `tls`; `RateLimiterCluster.js:27` requires `cluster`, not loaded through the `RateLimiterMemory` subpath; the only `eval` is a Redis client's Lua call in `RateLimiterRedis.js:159-163`, never constructed here |
| Pending | `npm audit` with it in the lockfile; reading `RateLimiterMemory`, `RateLimiterAbstract`, `RateLimiterRes` and `MemoryStorage` in full; risk table; lockfile review by the owner |

Validation: the tests named per concern in DES-002, Verification; an
end-to-end test that an over-limit request ends with the documented error
(R54); review by another model family of the signal plumbing, the worker
and the gate.

## Consequences

- Easier: an operator can bound memory and CPU per deployment; abandoned
  requests stop costing; 0.1's unaudited refusals are audited.
- Harder: every new file-system or process step must take the signal; the
  worker module is a second entry point to package and test.
- Locked in: the four `bounds` keys, HTTP 503 `busy`, the tool error text,
  audit event `request` and reasons `busy`, `rate-limit`, `cancelled`,
  `upload-check-limit`, `unknown-path`, `method`, `too-large`,
  `parse-error`, `batch`.
- Reversible: the rate library sits behind `rate.ts`; replacing it with
  custom code changes one file.
- Open: client cancellation over stateless HTTP (needs sessions, ADR-001);
  queuing instead of refusing; per-identity overrides of the limits.
