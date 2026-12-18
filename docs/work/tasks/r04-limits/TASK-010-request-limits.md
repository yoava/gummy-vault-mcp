---
status: planned
release: r04-limits
number: 010
size: L
prd: PRD-001.R31, R52, R54, R64
---

# TASK-010 — Request limits

## Spec

Closes plan backlog item 5. Governing: PRD-001 R31 (rate limits), R52
(bounds), R54 (over-limit requests end with the documented error; the
documented workload fits the defaults), R64 (`diff`), R10 and R19;
ADR-001 (stateless MCP per POST), ADR-002 (atomic serial writes, upload
checks), ADR-003 (fact cache, selectors, `diff`). Design:
[DES-002](../../design/DES-002-request-limits.md). Decision:
[ADR-006](../../adr/ADR-006-request-limits.md).

Gates before code: ADR-006 and DES-002 accepted (`make approve`); the
PRD-001 R52 delta in DES-002, Open questions, approved as a change delta
before S3 lands; the owner answers W60 and W66 before S6 lands and W64 before
S5 lands.

Each acceptance item names its test; test names start with the requirement
ID. Tests synchronize on barriers and explicit readiness, never on sleeps;
a watchdog fails a test that hangs. Latencies are recorded as performance
evidence, never asserted.

- AC-1: Order and admission. With barriers holding leases, each cap
  saturates on its own: over `bounds.activeCalls` in all, and over
  `bounds.activeCallsPerCaller` for one identity while another is
  admitted. A saturated server still answers a bad Origin 403, a missing
  or bad assertion 401, no grant 403, a wrong path 404 and a wrong method
  405. A busy request gets HTTP 503, `Retry-After: 1`, `{"error":"busy"}`,
  with no `100 Continue` and no call into the body reader, audited
  `{event: "request", outcome: "limit", reason: "busy"}`. A lease whose
  response has closed while its work is still held by a barrier stays
  taken; releasing the barrier frees it and the next request is admitted.
  Past `MAX_CONNECTIONS` open sockets Node closes the next one. Ingress:
  with authentication held at a barrier, `MAX_PENDING` requests pipelined
  on one socket, and as many again sent after the client closes and
  reconnects, leave at most `MAX_PENDING` authentications started (spy);
  the next request gets 503 `busy` with `Connection: close`, no
  authentication and no record; releasing the barrier frees the slots
  only as each handler settles. Test: `server.test.ts`, "PRD-001.R52:
  ...", and `src/limits/gate.test.ts`.
- AC-2: Every refusal writes exactly one record, table-tested by reason:
  `unknown-path`, `method`, `too-large` (declared length and streamed
  bytes), `parse-error`, `batch`, `envelope` (bad `Accept`, bad
  `Content-Type`, a non-JSON-RPC object, unsupported protocol version),
  `invalid-message` (a `tools/call` with malformed params),
  `unsupported-task` (a `tools/call` whose params carry `task`),
  `unknown-tool` (unknown name, and a write tool while writes are off),
  `sdk-error` (a call the SDK answers with an error and no other record,
  produced by an injected SDK handler that throws before the tool),
  `busy`, `time-limit` and `cancelled` during the body read,
  `rate-limit`. With a stalled audit fake, refusals wait for their
  records, and pipelined or reconnecting clients add no append past
  `MAX_PENDING` plus the leases (append counter); the client disconnecting
  frees no slot until the append settles. With a failed audit the refusal
  is still answered and the failure logged. Test: `server.test.ts`.
- AC-3: Rate. Every well-formed `tools/call` of a granted identity counts
  before MCP dispatch: known, unknown and disabled tools, invalid
  arguments and tools not granted, sent as real HTTP requests; protocol
  messages do not count. Precedence, each below and above the quota with
  exactly one record: bad `Accept`, bad `Content-Type`, unsupported
  protocol version and a non-JSON-RPC body get the SDK's answer and
  `envelope`, uncounted; a `tools/call` with malformed params gets the
  SDK's answer and `invalid-message`, uncounted; a task-augmented call
  to a known tool gets the SDK's error and `unsupported-task`, uncounted
  (the window's remaining count is unchanged), and the tool and its audit
  wrapper never run; an unknown tool gets the rate answer above the quota
  and `unknown-tool` below it. A guard test fails if the server declares a
  tasks capability.
  Under `vi.useFakeTimers()`: call `callsPerWindow + 1` is refused just
  before the reset and admitted at it; the text is `rate limit reached;
  retry in N s` with N = ceil(msBeforeNext / 1000), at least 1 (cases 1,
  999, 1000, 1001 ms); the key's state is gone after its window; a second
  identity is unaffected; a refused call writes exactly one record, event
  = the tool (or `request` for an unknown tool), outcome `limit`, reason
  `rate-limit`, and reaches neither the write queue nor the vault (spy).
  Test: `src/limits/rate.test.ts`, `server.test.ts`.
- AC-4: The four keys load with defaults 8, 4, 600 and 60000, accept
  positive integers only, refuse `activeCallsPerCaller` above
  `activeCalls` and `windowMs` above 2,147,483,647 (and accept exactly
  that), pass `windowMs / 1000` to the limiter (a 250 ms window works),
  and are not listed by `diff` as widenings. Test: `config.test.ts`,
  `rate.test.ts`, `diff.test.ts`.
- AC-5: One request signal from admission governs the call: an injected
  deadline aborted at a stalled body read sends, on a raw socket, a
  complete `HTTP/1.1 408` response with `Connection: close` and the body,
  then the socket closes; audited `time-limit`; a disconnect there is
  audited `cancelled`; an abort while
  a write is queued removes it at once (queue length drops, its promise
  settles, it never runs) with one record; aborts during a directory read
  and during a pending open give `time limit reached` or `cancelled`, one
  record each, every opened handle eventually closed (injected open and
  close counter), and the lease held until that cleanup ends. A search
  that completes early at its limit holds its lease until the walk
  iterator's `return()` settles (barrier on `return()`). Disconnect after
  dispatch, with the tool held at a barrier: the lease stays taken while
  the tool runs and is released once the tool and its record settle,
  although `handleRequest()` is still pending (lease counter, a flag on
  the promise). Shutdown, each with an injected deadline and exit: a
  write held at a barrier, an authentication held at a barrier on the
  ingress path, and an audit append held at a barrier; released before
  the deadline, the tools and audit log close only after the work and
  its records settle; held past it, the operator log names what is held
  and the exit is called with code 1 while `audit.close()` is still
  pending. Test: `server.test.ts`, `tools.test.ts`, `cli.test.ts`.
- AC-6: After abort, the vault walk pulls at most one more entry, starts
  no new open, and closes its folder handles, counted with an injected
  handle counter; a Linux-only check of `/proc/self/fd` is labeled as
  such. Test: `resolver.test.ts`.
- AC-7: git. A fake `git` that is a direct child (a Node script, no shell)
  writes a readiness file, then ignores `SIGTERM` until a barrier file
  appears; after abort, `#runGit` and the lease stay unsettled while the
  child lives (a lease counter) and settle only after the child's `close`.
  Shared discovery held by a barrier: one caller
  aborts and stops waiting at once; another caller still gets its facts;
  discovery is not restarted. An aborted `check-attr` rethrows the abort,
  the shared discovery is not cleared, and no unknown coverage is
  returned. Test: `facts.test.ts`.
- AC-8: Upload worker. After explicit readiness, an abort terminates the
  worker, its exit is awaited before the next check starts, and the call
  answers `time limit reached`; two checks in a row use the same worker
  (same thread id); a check after a termination succeeds on a new worker;
  a check over the heap cap refuses the upload with code `check-limit`,
  audited `upload-check-limit`; on the hostile PDF, ZIP and XLSX fixtures
  the worker's peak `external` and `arrayBuffers` (sampled in the worker)
  are recorded in the verification record against DES-002's estimate; a `list` completes while a check is held
  at a barrier; every existing upload fixture gives the same verdict
  through create and through move's content check as in-thread. Test:
  `src/upload/isolated.test.ts`, `write-view.test.ts`, the upload suites
  run through `isolated.ts`.
- AC-9: Commit point, for create, edit, move and delete, with barriers at
  `atCommit` and on the first post-commit step: an abort before the
  checkpoint leaves the vault unchanged, removes the temporary file and
  any folders made for the call, and writes one `time-limit` or
  `cancelled` record; an abort after it leaves the committed state and
  writes one `ok` record. Test: `writer.test.ts`, `write-view.test.ts`.
- AC-10: With an injected budget, many matchers tested on unique paths,
  some idle after their first tests, keep the estimated bytes retained by
  all matchers, idle ones included, under the budget across at least three
  resets; decisions equal those of unbounded matchers. Test:
  `selectors.test.ts`.
- AC-11: Enumeration. The walk yields paths in `comparePaths` order (names
  around `.`, `-`, space and `/`). A search that reaches its limit returns
  while the fake vault's tail hangs (early completion only). On a wide
  tree and on a folder of content-denied files, counters show at most
  `SEARCH_CHUNK` paths and coverage answers retained by a search and at
  most `listEntries + 1` entries retained by a list, plus the waiting
  paths of unconfirmed folders; each folder is walked once (directory
  read counter). Concatenated list pages equal the unbounded sorted list,
  also on nested wide folders. A missing folder and a folder whose files
  are all denied by path give the same caller-visible answers and walk
  the same entries; the R54 denied-versus-missing timing test runs on
  both. S5 records walk and list memory on a 100,000-entry folder, on a
  chain of five nested 20,000-entry folders, and on a folder of 100,000
  content-denied files. Test: `tools.test.ts`, `resolver.test.ts`.
- AC-12: `diff`. Regressions: a deny naming only an email that stops
  denying an action a subject is allowed, an email-only limit that starts
  keeping an action, the same through roles and through case-folded
  emails, each reported. Differential test: on every fixture of a fixed
  small generator (up to 3 subjects, 3 emails, roles, folded spellings,
  allow, limit and deny edits), the exhaustive comparison (today's
  `callers`, kept in the test as the oracle) yields each caller's gained
  actions, and each gain is covered by a reported widening for the same
  rule and action whose caller is that pair, its subject or email half,
  or an unknown-half single containing it (sound). Every report other
  than a possible widening has such a gain (exact); a possible widening
  has one for its half evaluated as if an allow named it, and the
  fixture where the only allowed subject stays denied the action is
  asserted to report it labeled `may grant` (the over-report DES-002
  section 7 states). Caps: a configuration over `MAX_PAIRS` and one over `MAX_TESTS`
  each stop and report `principals: too many subject and email pairs to
  compare; the comparison is incomplete`, including one whose candidates
  are mostly duplicates, one with a large role and a rule that names it
  per entry, and one with many rules naming no principal of the callers
  (counters show no work past the cap); building the principal index for
  50,000 principals sharing one email appends each once (counter); an ack of it starts
  `serve`, and changing either configuration needs a new ack; restarting
  the acked configuration unchanged, and with only a setting changed,
  needs no new ack. 3,000 subjects and 3,000 emails with one limit naming
  one of each form 1 pair. Test: `diff.test.ts`, `cli.test.ts`.
- AC-13: R54. On the wire, with barriers and injected deadlines: `busy`,
  the rate-limit text, `time limit reached`, 408. The documented agent
  workload (written in README by this task) runs under the defaults with
  one shared subject and with distinct subjects; peak RSS, deadline hits
  and refusals are recorded in
  `docs/records/verification/TASK-010-limits.md`. It passes only when
  every workload call completes with no `busy`, `rate-limit` or
  `time limit reached` answer and peak RSS stays under 1 GiB; if not, the
  defaults change and the run repeats until it passes, or the task stops
  and reports to the owner. Test: `e2e.test.ts`, "PRD-001.R54", plus the
  recorded run.
- AC-14: README states for each bound what it counts, its scope (per
  process, per identity, shared by every client of one identity), what it
  excludes (connections closed past `MAX_CONNECTIONS` and requests refused
  past `MAX_PENDING` are not audited; windows reset on restart), the answers, the audit event and reasons, the
  audit volume per refusal, the recommended edge rate rule and rotation,
  and what runs in a worker; `examples/config.example.yaml` has the four
  keys; PRD-001 R52 is as approved; the Dependency screen below is
  complete; plan backlog item 5 is removed. Manual check, recorded in the
  verification record.

## Scope

Expected files: `src/limits/gate.ts`, `src/limits/rate.ts`,
`src/mcp/intake.ts` (new, with tests); `src/upload/isolated.ts`,
`src/upload/worker.ts` (new, with tests); `src/http/handler.ts`,
`src/server.ts`, `src/mcp/tools.ts`, `src/view/tools.ts`,
`src/view/deadline.ts`, `src/view/caller-view.ts`,
`src/view/write-view.ts`, `src/write/writer.ts`, `src/policy/vault.ts`,
`src/resolver/resolver.ts`, `src/resolver/fd.ts`, `src/policy/facts.ts`,
`src/policy/selectors.ts`, `src/policy/diff.ts`, `src/cli.ts`,
`src/config/config.ts`, `src/contracts.ts`, `src/wiring.ts`, their tests,
`src/e2e.test.ts`, `eslint.config.mjs`, `package.json`,
`package-lock.json`, `README.md`, `examples/config.example.yaml`, PRD-001
(R52 text), `docs/current/plan.md`,
`docs/records/verification/TASK-010-limits.md`.

Negative scope: no request queue; no per-identity overrides of the limits;
no scoped (folder-only) walk; no MCP sessions or client-sent cancellation;
no change to what an upload check accepts or refuses; no fix of the timing
signals in plan backlog item 7; no stdio transport; no change to
`searchFiles` or `listEntries` semantics or to `timeMs`'s value (only its
start moves to admission); no shared rate state across processes; no
audit rotation; protected paths untouched.

## Plan

- Order: S1 (signal and lease plumbing) first, as every later slice uses
  them; S2's first commit is the worker's walking skeleton (a check round
  trip through `dist` and through the test sources) before any routing; S3
  and S4 after the R52 change delta is approved, S4 after S3 (it extends
  `intake.ts`); S5 and S6 are independent; S7 last.
- Reuse: `LimitError` and `failure` mapping (`tools.ts:162-169`),
  `auditRefusal` (`handler.ts:124-143`), `boundedMatcher`
  (`selectors.ts:288-304`), the writer's existing unwind paths
  (`writer.ts:222-225`, `236-238`, `278-280`, `309-312`), `InOrder` and
  `HeldBatch` unchanged; the SDK's `CallToolRequestSchema` for
  `intake.ts`.
- Library: `rate-limiter-flexible` 11.7.1 (or 11.8.0 once 7 days public),
  imported as `rate-limiter-flexible/lib/RateLimiterMemory.js` (README
  line 49); option B of ADR-006 if the screen fails or W42 chooses it.
  `p-limit` rejected for the gate (no per-task removal, not needed without
  a queue; DES-002 Alternatives).
- Verification per slice: targeted Vitest files through `make test`
  filters, `make docs`, then one `make verify` on each slice's final tree.
- Risks: DES-002, Residual risks. Also: the worker entry must resolve
  under Vitest and from `dist` (skeleton first); `AbortSignal.timeout` is
  not faked by Vitest timers (inferred), so deadlines are injected, never
  waited on; a signal check missed in a new code path, caught by the
  architecture test that `get`, `candidates` and `#runGit` reject a call
  without a signal.
- Rejected: DES-002 and ADR-006 list the alternatives.

## Slices

No tracker, so the keys are plan labels; every commit carries `Task: 010`.

| Key | Scope | Status |
| --- | --- | --- |
| S1 signal | `feat`: AC-5, AC-6, AC-7, AC-9; request signal and lease in the handler, body read and 408, abortable write queue, walk and its cleanup, opens, git child close, commit checkpoint, shutdown drain (about 500 lines; split S1a handler and shutdown, S1b vault and git if it grows past it) | planned |
| S2 worker | `feat`: AC-8; `isolated.ts`, `worker.ts`, ESLint rule, routing (about 300 lines) | planned |
| S3 admission | `feat`: AC-1, AC-2, AC-4 (`activeCalls*`); gate, connection and ingress caps, ingress slots in the shutdown drain (AC-5's stalled-authentication case), `intake.ts` classification and send backstop, refusal audit, keys, R52 text (about 480 lines) | planned |
| S4 rate | `feat`: AC-3, AC-4 (window keys); limiter in `intake.ts`, dependency screen, lockfile (about 250 lines) | planned |
| S5 memory | `fix`: AC-10, AC-11; matcher budget, streaming search, list paging, memory records (about 300 lines) | planned |
| S6 diff | `fix`: AC-12; unknown-half singles, limit pairs, charged caps, linear index, equal-rules skip, oracle test (about 320 lines) | planned |
| S7 evidence | `test` and `docs`: AC-13, AC-14; e2e, workload run, README, example, plan; close this task | planned |

## Dependency screen

`rate-limiter-flexible`: partial screen in ADR-006, Decision. S4 completes
it here (advisories, signatures, code read, risk table against ADR-006
option B, license notice) and the owner reviews the lockfile before it
lands.

## Run log

## Independent review

Planning documents reviewed by another model family (Codex, 2026-12-18)
and rechecked; recheck findings closed or narrowed in DES-002, the rest
are owner questions W60-W66. Codex's final check left three gaps (lease
and shutdown, `diff` cap and oracle, task-augmented calls), closed in
DES-002 for code review to confirm; no further Codex plan rounds.

## Outcome

Pending.
