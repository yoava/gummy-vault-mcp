---
status: planned
release: r04-limits
number: 010
size: L
prd: PRD-001.R31, R52, R54
---

# TASK-010 — Request limits

## Spec

Closes plan backlog item 5. Governing: PRD-001 R31 (rate limits), R52
(bounds), R54 (over-limit requests end with the documented error), R10 and
R19; ADR-001 (stateless MCP per POST), ADR-002 (atomic serial writes,
upload checks), ADR-003 (fact cache, selectors, `diff`). Design:
[DES-002](../../design/DES-002-request-limits.md). Decision:
[ADR-006](../../adr/ADR-006-request-limits.md).

Gates before code: ADR-006 and DES-002 accepted (`make approve`); the
PRD-001 R52 delta in DES-002, Open questions, approved as a change delta
before S3 lands.

Each acceptance item names its test; test names start with the requirement
ID.

- AC-1: A request over `bounds.activeCalls` in progress, or over
  `bounds.activeCallsPerCaller` for its identity, is refused after the
  grant check without its body being read: HTTP 503, `Retry-After: 1`,
  body `{"error":"busy"}`, audited `{event: "request", outcome: "limit",
  reason: "busy"}`; a slot frees when the response closes. Test:
  `server.test.ts`, "PRD-001.R52: refuses a request over the active
  limits", a hanging fake tool holding the slots.
- AC-2: 404, 405, 413, parse-error and batch refusals of an authenticated
  caller are audited as event `request`, outcome `invalid`, reasons
  `unknown-path`, `method`, `too-large`, `parse-error`, `batch`. Test:
  `server.test.ts`, one case per status.
- AC-3: An identity's tool call past `bounds.callsPerWindow` within
  `bounds.windowMs` returns the tool error `rate limit reached; retry in N
  s` and writes one audit record per rejected call, event = the tool,
  outcome `limit`, reason `rate-limit`; calls the SDK refuses for invalid
  arguments count; the next window admits calls again; other identities
  are unaffected. Test: `src/limits/rate.test.ts` and `tools.test.ts`
  under `vi.useFakeTimers()`.
- AC-4: The four keys load with defaults 8, 4, 600 and 60000, accept
  positive integers only, refuse `activeCallsPerCaller` above
  `activeCalls`, and are not listed by `diff` as widenings. Test:
  `config.test.ts`, `diff.test.ts`.
- AC-5: Each tool call gets one signal combining disconnect (`extra.signal`)
  and the deadline; the deadline starts at admission, so a write's time in
  the write queue counts; a disconnect is audited outcome `error`, reason
  `cancelled`. Test: `tools.test.ts` with an injected deadline signal;
  `server.test.ts` destroying the socket mid-call.
- AC-6: After abort, the vault walk pulls at most one more entry, starts no
  new open, and closes its folder handles. Test: `resolver.test.ts`
  counting entries and open descriptors (`/proc/self/fd`), `tools.test.ts`
  with a hanging fake vault.
- AC-7: An aborted `git check-attr` is killed and leaves no child process
  within 1 s; repository discovery shared by other requests is not aborted
  by one request; an aborted probe rethrows the abort instead of returning
  unknown coverage. Test: `facts.test.ts` with a fake `git` first on PATH
  that sleeps.
- AC-8: Upload checks run in one reused worker: an abort terminates it
  within 1 s and answers `time limit reached`; a check over the worker's
  heap cap refuses the upload with code `check-limit`, audited
  `upload-check-limit`; a `list` completes while a check runs; create's and
  move's content checks both use it; every existing upload test gives the
  same verdict through the worker. Test: `src/upload/isolated.test.ts`,
  `write-view.test.ts`, the upload suites run through `isolated.ts`.
- AC-9: A write aborted after its `beforeCommit` hook completes and is
  audited `ok`; one aborted before it leaves the vault unchanged. Test:
  `write-view.test.ts` aborting from the hook.
- AC-10: The estimated bytes retained by all glob matchers of a rule set
  stay under one shared budget (64 MiB, injectable), and decisions equal
  those of unbounded matchers. Test: `selectors.test.ts`.
- AC-11: Search streams candidates (a search that reaches its limit
  returns while the fake vault's tail hangs); the walk yields paths in
  `comparePaths` order; list keeps a resume point per unconfirmed folder,
  not its paths; a missing folder and a folder whose files are all denied
  by path walk the same entries. Test: `tools.test.ts`,
  `resolver.test.ts`.
- AC-12: `diff` forms subject and email pairs only from limits naming a
  principal of each half, before or after; over 100,000 pairs it reports
  `principals: too many subject and email pairs to compare`. Test:
  `diff.test.ts`: 3,000 subjects and 3,000 emails, one limit naming one of
  each, yields 6,000 singles and 1 pair; the cap case; existing pair
  tests unchanged.
- AC-13: Over-limit requests end with the documented errors end to end:
  `busy`, the rate-limit text, `time limit reached`. Test: `e2e.test.ts`,
  "PRD-001.R54".
- AC-14: README (bounds, answers, audit event and reasons, what runs in a
  worker), `examples/config.example.yaml` (the four keys), PRD-001 R52 as
  approved, and the Dependency screen section below are complete; plan
  backlog item 5 is removed.

## Scope

Expected files: `src/limits/gate.ts`, `src/limits/rate.ts` (new, with
tests); `src/upload/isolated.ts`, `src/upload/worker.ts` (new, with
tests); `src/http/handler.ts`, `src/server.ts`, `src/mcp/tools.ts`,
`src/view/tools.ts`, `src/view/deadline.ts`, `src/view/caller-view.ts`,
`src/view/write-view.ts`, `src/policy/vault.ts`, `src/resolver/resolver.ts`,
`src/resolver/fd.ts`, `src/policy/facts.ts`, `src/policy/selectors.ts`,
`src/policy/diff.ts`, `src/config/config.ts`, `src/contracts.ts`,
`src/wiring.ts`, their tests, `src/e2e.test.ts`, `eslint.config.mjs`,
`package.json`, `package-lock.json`, `README.md`,
`examples/config.example.yaml`, PRD-001 (R52 text), `docs/current/plan.md`.

Negative scope: no request queue; no per-identity overrides of the limits;
no scoped (folder-only) walk; no MCP sessions or client-sent cancellation;
no change to what an upload check accepts or refuses; no fix of the timing
signals in plan backlog item 7; no stdio transport; no change to
`bounds.timeMs`, `searchFiles` or `listEntries` semantics; protected paths
untouched.

## Plan

- Order: S1 (signal) first, as every later slice passes it on; S2's first
  commit is the worker's walking skeleton (a check round trip through
  `dist` and through the test sources) before any routing; S3 and S4 after
  the R52 change delta is approved; S5 is independent.
- Reuse: `LimitError` and `failure` mapping (`tools.ts:162-169`),
  `auditRefusal` (`handler.ts:124-143`), `boundedMatcher`
  (`selectors.ts:288-305`), the writer's `checkpoint` (`writer.ts:516-547`),
  `InOrder` and `HeldBatch` unchanged.
- Library: `rate-limiter-flexible` 11.7.1 (or 11.8.0 once 7 days public),
  imported as `rate-limiter-flexible/lib/RateLimiterMemory.js` (README
  line 49); `p-limit` rejected for the gate (no per-task removal, not
  needed without a queue; DES-002 Alternatives).
- Verification per slice: targeted Vitest files through `make test`
  filters, `make docs`, then one `make verify` on each slice's final tree.
- Risks: the worker entry must resolve under Vitest and from `dist`
  (skeleton first); `AbortSignal.timeout` is not faked by Vitest timers
  (inferred), so deadlines are injected, never waited on; a signal check
  missed in a new code path, caught by the architecture test that `get`,
  `candidates` and `#runGit` reject a call without a signal.
- Rejected: DES-002 and ADR-006 list the alternatives.

## Slices

No tracker, so the keys are plan labels; every commit carries `Task: 010`.

| Key | Scope | Status |
| --- | --- | --- |
| S1 signal | `feat`: AC-5, AC-6, AC-7, AC-9; deadline, walk, opens, git, write queue (about 350 lines) | planned |
| S2 worker | `feat`: AC-8; `isolated.ts`, `worker.ts`, ESLint rule, routing (about 300 lines) | planned |
| S3 admission | `feat`: AC-1, AC-2, AC-4 (`activeCalls*`); gate, refusal audit, keys, R52 text (about 300 lines) | planned |
| S4 rate | `feat`: AC-3, AC-4 (window keys); limiter, dependency screen, lockfile (about 200 lines) | planned |
| S5 memory | `fix`: AC-10, AC-11, AC-12; matcher budget, streaming, `diff` pairs (about 300 lines) | planned |
| S6 evidence | `test` and `docs`: AC-13, AC-14; e2e, README, example, plan; close this task | planned |

## Dependency screen

`rate-limiter-flexible`: partial screen in ADR-006, Decision. S4 completes
it here (advisories, code read, risk table) and the owner reviews the
lockfile before it lands.

## Run log

## Independent review

Pending.

## Outcome

Pending.
