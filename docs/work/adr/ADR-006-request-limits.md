# ADR-006 — Request limits: admission, rate and cancellation

**Status:** proposed

## Context

PRD-001 R31 requires a per-identity rate limit whose rejections are
audited; R52 requires configurable bounds on request work and time. Today
nothing limits connections, requests in flight or per caller; the request
deadline starts after the body is read and only races work that keeps
running (`src/view/tools.ts:94`, `src/view/deadline.ts:9-27`); a client
that disconnects cancels nothing; upload checks run synchronously on the
event loop (`src/upload/check.ts:22-38`); git runs with a fixed 30 s
timeout past the 15 s deadline (`src/policy/facts.ts:70`, `686-703`); and a
`tools/call` naming an unknown or disabled tool is answered by the SDK
before any hook of ours (`@modelcontextprotocol/sdk` 1.32.2
`dist/esm/server/mcp.js:152-157`). Details, per-concern bounds, costs and
residual risks: [DES-002](../design/DES-002-request-limits.md).

The choice adds configuration keys, an HTTP answer, an audit event and
reasons (public contract), a runtime dependency, and a worker thread
(load-bearing structure), so it needs an ADR (ADR-000).

Constraints: one MCP server per POST (ADR-001), so a client's
`notifications/cancelled` reaches a server that never saw the request
(`protocol.js:173-179` looks the id up in its own map); writes commit
atomically and one at a time (ADR-002); no answer may depend on files the
caller cannot list (ADR-003 G10, constitution).

## Options considered

### A. Lease at admission, rate at the message boundary from a library, one request signal, upload checks in a worker (recommended)

- Order: connections capped (`server.maxConnections`); requests not yet
  admitted capped, each counted until its handler and refusal record
  settle (pipelining runs several at once per socket); Origin,
  authentication, grant; path and method; admission; then the body read.
  Admission refuses a request over `bounds.activeCalls` or
  `bounds.activeCallsPerCaller` with HTTP 503 `{"error":"busy"}`,
  `Retry-After: 1`, before `100 Continue` or any body byte is read. The
  lease is released only when the response has closed and all work the
  request started has settled, git children's `close` and iterator
  cleanup included, never on the SDK's `handleRequest()` promise, which a
  disconnect leaves pending; shutdown drains leases and pending ingress
  work before closing the log, within one deadline after which the
  process exits. One
  `request` audit record per refusal after authentication starts,
  including the 404, 405, 413, parse, batch, SDK envelope,
  malformed-call, task-augmented-call and unknown-tool refusals, with a
  backstop record for any other SDK error answer to a call.
- Rate: per identity, `bounds.callsPerWindow` tool calls per
  `bounds.windowMs`, counted by wrapping the transport's public
  `onmessage` after the SDK's envelope checks and before MCP dispatch, so
  every well-formed `tools/call` counts before any tool lookup,
  permission check, validation, write queue or vault access.
  `rate-limiter-flexible` `RateLimiterMemory`, `duration` =
  `windowMs / 1000`, `windowMs` capped at 2,147,483,647. A rejected call
  gets a JSON-RPC tool result `rate limit reached; retry in N s` and one
  record with reason `rate-limit`.
- Cancellation: the handler makes one signal at admission from the
  deadline and response close; it governs the body read and reaches the
  write queue (aborted queued writes are removed), the walk, opens, `git`
  (`execFile`'s `signal`; shared discovery keeps its own lifetime) and the
  upload worker. The writer checks it once, immediately before `link`,
  `rename` or the `mv` spawn; past that a write finishes and is audited.
  Upload checks run in one reused worker, terminated on abort, its exit
  awaited before a replacement starts.
- Advantages: refused requests buffer no body; saturation keeps 404 and
  405; no request's work outlives its slot; every call counts once and the
  model reads the reason; abandoned work stops; the event loop is never
  blocked by an upload check.
- Disadvantages: a dependency to screen and keep current; a signal and a
  lease through the handler, `Vault`, `FactStore` and the write path; a
  worker entry module that must load from both the sources (tests) and
  `dist`; fixed windows admit up to twice the limit across a boundary; a
  rate-refused call still had its body read.

### B. As A, with a custom fixed window

- The same order, lease, signal and worker; the window is about 40 lines
  in `rate.ts`: a map of identity to count and window start, read from
  `Date.now` and swept on access.
- Advantages: no dependency, no screen, no lockfile change; no timer, so
  no timer-range limit.
- Disadvantages: new code where a mature library fits (AGENTS.md section
  4, rule 3); its boundary, rounding and sweep need their own tests.

### C. HTTP-level custom limits, race-only deadlines, cooperative upload checkpoints

- Rate and concurrency both at the HTTP handler before the body is read,
  custom fixed window, answered 429 or 503; keep `beforeDeadline` and hold
  the slot until the abandoned work settles; add a checkpoint call to
  every loop of the upload checks.
- Advantages: no dependency; no signal plumbing; refused requests read no
  body.
- Disadvantages: the rate audit cannot name the tool and counts protocol
  messages as calls; the model sees an HTTP status, not the reason; a hung
  git holds a slot for 30 s; abandoned scans burn the CPU other callers
  need; every loop in about 3,900 lines of `src/upload/` must call the
  checkpoint, one miss is unbounded, and the event loop stays blocked
  between checkpoints.

### D. Limits at the edge only

- An Access or WAF rate rule in front of the server; Node's
  `server.maxConnections` for concurrency; deadlines unchanged.
- Advantages: no server code; no dependency.
- Disadvantages: fails R31 (the server neither rejects nor audits), gives
  no per-identity concurrency limit, and leaves cancellation open.

## Decision

A, because:

- Over B: the design rules prefer a mature library that passes the screen
  over new code (AGENTS.md section 4, rule 3; constitution, Dependency
  policy), and `RateLimiterMemory` does a per-key fixed window with the
  retry time (`msBeforeNext`, package README 11.7.1 lines 46-92), freeing
  a key when its window ends
  (`lib/component/MemoryStorage/MemoryStorage.js:43-66`). The choice is
  conditional: if the screen fails or the owner prefers no dependency, B
  replaces `rate.ts` alone. The library's one hazard found so far is ours
  to guard either way: its store sets a timer for the whole window, and a
  timer past 2,147,483,647 ms fires after 1 ms (Node timers docs);
  checked locally, a 3,000,000 s window admitted a second call after
  20 ms. Hence the cap on `windowMs`; `duration` accepts fractions
  (`lib/RateLimiterAbstract.js:38-44`; a 250 ms window checked locally).
- Over C on cancellation: work that is only raced keeps its resources, and
  aborting really stops it on Node 26.15.0. Measured on this host:
  `execFile("sleep", ["5"], {signal})` aborted at 50 ms rejected with
  `AbortError` at 53 ms, before the child's `close` (Node 26.15.0
  `lib/child_process.js`, `abortChildProcess`), so the lease also waits
  for `close`; a worker spinning `for(;;){}` resolved
  `terminate()` 2 ms after the call, and a worker starts in 6 ms. Node
  documents both: `execFile` `signal` "allows aborting the child process
  using an AbortSignal" (child_process); `worker.terminate()` "Stop[s] all
  JavaScript execution in the worker thread as soon as possible" and
  returns a promise fulfilled on `'exit'` (worker_threads). A synchronous
  check cannot be preempted on the main thread: no timer fires while it
  runs (`check.ts:22-38` is synchronous) (inferred from the event-loop
  model).
- Over C on rate limiting: R31 counts calls and audits each rejection. At
  `transport.onmessage` the identity, the call and the tool's name are
  known, the SDK has already answered any bad envelope (406, 415, 400;
  `server/webStandardStreamableHttp.js:463-520`), and nothing has been
  dispatched (`onmessage` is a public property `Protocol.connect` chains,
  `shared/protocol.js:234-236`). Counting in the HTTP handler before the
  SDK would answer a rate result where the SDK refuses the envelope;
  counting inside the tool layer would miss unknown and disabled tools
  (`mcp.js:152-157`) and count writes only after they waited in the serial
  queue (`src/view/tools.ts:129-139`). The body cost C avoids is bounded
  by the admission lease and `requestBytes`.
- Over D: R31 says "the server shall reject ... and audit each rejection";
  an edge rule does neither in this server's log.

Changes from the options as written: none.

Components, one job each:

- `src/limits/gate.ts`: admit or refuse a request; hand out and release
  leases.
- `src/limits/rate.ts`: admit or refuse a tool call by its caller's
  window.
- `src/mcp/intake.ts`: admit or refuse each message one transport
  delivers (counts calls through `rate`, records unknown tools and
  malformed calls).
- `src/upload/isolated.ts`: run an upload check off the main thread and
  end it on abort; the only module that creates a `Worker`.
- `src/upload/worker.ts`: the worker entry; calls `checkUpload`.

Boundaries: `limits` imports only `contracts.ts` and the rate library;
only `src/http/handler.ts` imports `gate` and `intake`, and only `intake`
imports `rate`; an ESLint
rule keeps `node:worker_threads` inside `isolated.ts`.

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
| Behavior | per process; a restart resets every window; window timers overflow past 2,147,483,647 ms (guarded by the config cap) |
| Pending | `npm audit` and advisory search with it in the lockfile; registry signature verification (`npm audit signatures`); reading `RateLimiterMemory`, `RateLimiterAbstract`, `RateLimiterRes` and `MemoryStorage` in full; risk table against B; license notice; lockfile review by the owner |

Validation: the tests named per concern in DES-002, Verification; an
end-to-end test that an over-limit request ends with the documented error
and a measured run of the documented workload under the defaults (R54);
review by another model family of the signal plumbing, the lease, the
worker and the gate.

## Consequences

- Easier: an operator can bound memory and CPU per deployment; abandoned
  requests stop costing; 0.1's unaudited refusals are audited.
- Harder: every new file-system or process step must take the signal and
  register with the lease; intake wraps a public SDK transport property,
  so an SDK upgrade must keep `onmessage` called after its envelope
  checks (guarded by the AC-3 tests); the worker module is a second entry point to
  package and test.
- Locked in: the four `bounds` keys, HTTP 503 `busy`, HTTP 408 for a body
  not received in time, the tool error text, audit event `request` and
  reasons `busy`, `rate-limit`, `cancelled`, `upload-check-limit`,
  `unknown-path`, `method`, `too-large`, `parse-error`, `batch`,
  `envelope`, `invalid-message`, `unsupported-task`, `unknown-tool`,
  `sdk-error`; `timeMs` counted from admission.
- Reversible: the rate library sits behind `rate.ts`; replacing it with
  option B changes one file.
- Open: client cancellation over stateless HTTP (needs sessions, ADR-001);
  queuing instead of refusing; per-identity overrides of the limits.
