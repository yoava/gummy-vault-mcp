# DES-002 — Request limits

**Status:** draft

## Requirements

PRD-001 R31 (rate limits), R52 (bounds), and what they constrain: R10
(denied looks missing), R19 (every call audited), R51 (one caller view),
R54 (over-limit requests end with the documented error), and the PRD's
Failure and recovery rule that oversize and malformed requests are audited.
Governing: ADR-001 (stateless MCP per POST, no index), ADR-002 (writes run
one at a time, uploads checked before commit), ADR-003 (fact cache, glob
selectors, `diff` and the ack). Proposed:
ADR-006 (`docs/work/adr/ADR-006-request-limits.md`), needed because this design
adds configuration keys, an HTTP answer, audit event and reasons (public
contract), a dependency and a worker thread (structural).

Closes plan backlog item 5: concurrency limit and refusal auditing, cache
growth and enumeration bounds, rate limits, cancellation (F28, A4), `diff`
pairing (F21), the shared glob-cache budget (N2), and TASK-003's N2 (per
call held bytes, accepted until a concurrency limit exists).

## Context and constraints

- One HTTP request carries one JSON-RPC message; each gets a fresh MCP
  server and transport (`src/http/handler.ts:105-122`). Origin,
  authentication and grant are checked before the body is read
  (`handler.ts:46-63`); the body is buffered up to `bounds.requestBytes`
  (`handler.ts:77`, `146-181`).
- 404, 405, 413, parse and batch refusals are answered but not audited
  (`handler.ts:66-101`), against the PRD's Failure and recovery rule.
- Nothing limits requests in flight or per caller. A list or search may
  hold 64 MiB in one facts batch (`src/write/writer.ts:55`,
  `src/view/held.ts:15-38`) plus 16 opened files ahead of it
  (`src/view/ahead.ts:6`), about 448 MiB at the default `fileBytes`
  (TASK-003 N2); N concurrent calls hold N times that.
- The deadline is `AbortSignal.timeout(bounds.timeMs)` made inside the tool
  layer (`src/view/tools.ts:94`). `beforeDeadline` only races it
  (`src/view/deadline.ts:9-27`): the answer returns on time, the work goes
  on. `untilDeadline`'s `return()` waits behind a pending `next()`
  (`deadline.ts:41-44`). A client that disconnects aborts nothing.
- The SDK gives each request handler `extra.signal`, aborted on
  `notifications/cancelled` and when the transport closes
  (`@modelcontextprotocol/sdk` 1.32.2, `dist/esm/shared/protocol.js:173-179`,
  `252-266`, `338-343`); the handler closes the transport when the response
  closes (`handler.ts:116-119`). The tool handlers ignore `extra`
  (`src/mcp/tools.ts:260-273`). A cancel notification arrives in another
  POST, at another server instance, so only a disconnect can cancel.
- `create` and `edit` get no signal at all (`tools.ts:136-137`); writes
  queue behind each other before their deadline starts (`tools.ts:129-134`).
- Upload checks are synchronous (`src/upload/check.ts:22-38`), called
  inside the write (`src/view/write-view.ts:115`, `277`, `346-350`). While
  one runs, the event loop is blocked: no other request progresses and no
  timer fires. CPU tests keep each check under 5 s (`pdf-hostile.test.ts`,
  `office-hostile.test.ts`); the deadline cannot end one.
- `git rev-parse`, `git config` and `git check-attr` run through
  `execFile` with a fixed 30 s timeout (`src/policy/facts.ts:70`,
  `686-703`), longer than the 15 s request deadline; repository discovery
  is one promise shared by all requests (`facts.ts:537`).
- Search collects every candidate path under the folder, then sorts
  (`src/view/caller-view.ts:233-237`); list keeps every not-yet-opened path
  of an unconfirmed folder (`caller-view.ts:121-122`, `172-175`). Both walk
  the whole vault and filter by prefix (`caller-view.ts:180-182`, `234`).
- Long-lived caches: content facts LRU, 50,000 paths and 256 MiB
  (`facts.ts:65-66`, `214-260`); coverage LRU, 50,000 paths; attribute
  keys up to 50,000 (`facts.ts:654-660`); four glob matchers per `path` or
  `name` selector, each rebuilt at 1 MiB of estimated cache
  (`src/policy/selectors.ts:40`, `288-305`, `325-332`), with no total.
  The selector count is bounded only by the 1 MiB configuration file.
- `diff` pairs every subject with every email of an issuer
  (`src/policy/diff.ts:398-404`) and evaluates every rule per pair
  (`diff.ts:220-258`); `serve` runs it at every start (`src/cli.ts:289-316`).
  Measured on this branch (Node 26.15.0, scratch build, one allow naming all
  principals, one limit naming one subject and one email): 100 subjects by
  100 emails 0.39 s, 200 by 200 2.9 s, 400 by 400 22.3 s; about 8x per
  doubling.
- Bench, 10,000 notes (`docs/records/verification/TASK-003-bench.md`):
  walk 148 ms; open and judge 118 us per note at 16 concurrent; full-scan
  search p95 2.9 to 3.6 s, CPU bound on one thread.

## Proposed design

One request signal, one admission gate, one rate limiter, an isolated
upload check, and bounded memory for enumeration and selector caches.
Requests over a bound fail whole, never with partial results (ADR-001).

### 1. Admission gate (concurrency limit)

- Current: no limit (above).
- Bound: requests in progress, counted from admission to response close:
  `bounds.activeCalls` for all callers (default 8) and
  `bounds.activeCallsPerCaller` per identity (default 4). Admission runs
  after the grant check and before the body is read, so a refused request
  never buffers its body. Over either limit the request is refused at once;
  there is no queue.
- Caller sees: HTTP 503, `Retry-After: 1`, `Connection: close`, body
  `{"error":"busy"}`.
- Audited: `{event: "request", identity, outcome: "limit", reason: "busy",
  bytes: 0}`.
- The same `request` event audits the refusals 0.1 left unaudited:
  `unknown-path` (404), `method` (405), `too-large` (413), `parse-error`
  and `batch` (400), each with outcome `invalid`.
- Cost, 10,000 notes: two counter updates per request. Peak memory falls
  from unbounded to `activeCalls` times one call's peak: 8 x (3 MiB body +
  448 MiB worst case) about 3.5 GiB; with the bench's notes (13.6 MiB in
  all) under 100 MiB per call (inferred from the 64 MiB batch cap). CPU:
  four concurrent full scans take about 4 x 3 s on one thread, so a fifth
  concurrent scan can reach `timeMs` and answer the time limit (inferred
  from the bench).
- Test: a hanging fake tool holds N requests open; request N+1 gets 503
  with the audit record; closing one admits the next. No timing.

### 2. Rate limit (R31)

- Current: none.
- Bound: per identity, fixed window: at most `bounds.callsPerWindow` tool
  calls (default 600) per `bounds.windowMs` (default 60,000). Counted in
  the tool layer, where caller and tool are known and one audit record per
  call is already written (`tools.ts:78-123`); a call the SDK refuses for
  invalid arguments counts too (`tools.ts:148-153`). Protocol messages
  (`initialize`, `tools/list`) are not counted; the admission gate bounds
  them.
- Implementation: `rate-limiter-flexible` `RateLimiterMemory`, `points` and
  `duration` from the two keys, key = the audit identity label; its
  rejection carries `msBeforeNext` (package README 11.7.1, lines 46-92). Its
  memory store drops a key's record when the window ends (one unref'd timer
  per key, `lib/component/MemoryStorage/MemoryStorage.js:53-62`), so state
  is bounded by identities active in one window, and only granted
  identities reach the tool layer (`handler.ts:59-63`).
- Caller sees: tool result `isError`, text `rate limit reached; retry in N
  s` (N = ceil(msBeforeNext / 1000)). The text reaches the model, which an
  HTTP status would not (inferred).
- Audited: `{event: <tool>, identity, outcome: "limit", reason:
  "rate-limit", bytes: 0}`, one record per rejected call, as R31 requires.
- Cost, 10,000 notes: one map lookup per call; unrelated to vault size.
- Test: `vi.useFakeTimers()` fakes `Date` and `setTimeout`, which the
  limiter reads (Vitest `vi.useFakeTimers`: "wrap all further calls to
  timers ... and Date"); call 601 in a window is refused, and allowed after
  advancing past the window. Raising or lowering a key changes the count.

### 3. One request signal, and what it cancels (F28, A4)

- Signal: the tool layer combines the SDK's `extra.signal` (disconnect) and
  the deadline with `AbortSignal.any` (Node globals: "aborted if any of the
  provided signals are aborted", reason from the one that fired). The
  deadline starts at admission, so time spent queued behind another write
  counts. Tests inject the deadline signal and abort it by hand.
- Outcomes: deadline, `time limit reached`, outcome `limit`, reason
  `time-limit` (unchanged); disconnect, no answer (the client is gone),
  audited outcome `error`, reason `cancelled`.
- Commit point: a write stops only before its commit. Past the writer's
  `beforeCommit` hook (`writer.ts:215`, `274`, `583`) it finishes and is
  audited as written, whatever the signal; ADR-002's atomicity is
  untouched.
- Vault walk: the signal is passed to `Vault.candidates` and checked before
  each directory read and each yielded entry in `heldEntries`
  (`src/resolver/fd.ts:147-186`), so the walk ends within one entry of the
  abort and closes its folder handles. Opens: `Vault.get` checks the
  signal before opening; at most `OPEN_CONCURRENCY` (16) opens already in
  the kernel complete and are dropped.
- git: `#runGit` passes `AbortSignal.any([request, timeout(30 s)])` to
  `execFile` (Node child_process: `signal` "allows aborting the child
  process using an AbortSignal", and stays appropriate "for cancellation,
  externally propagated aborts, and timeouts", DEP0209). Shared discovery
  (`facts.ts:537`) keeps only its own 30 s timeout: one request's abort
  must not fail another request's facts. An aborted `check-attr` rethrows
  the abort; it never turns into a probe error, which would make facts
  unknown and decide the rest of the batch (`facts.ts:513-518`).
- Upload checks: run in one worker thread, started on first use, reused,
  and replaced after it is terminated. On abort the tool layer calls
  `worker.terminate()` (Node worker_threads: "Stops all JavaScript
  execution in the worker thread as soon as possible"). The worker has a
  `resourceLimits` heap cap; a worker that dies refuses the upload. Both
  move's content check (`write-view.ts:277`) and create's
  (`write-view.ts:115`) go through it; text writes keep the in-thread
  `activeContent` scan, bounded by `requestBytes`.
- Caller sees for a check past the deadline: `time limit reached`; for a
  check the worker could not finish within its heap: upload refused, code
  `check-limit`, message `upload refused: its content check went over its
  bounds`, audited reason `upload-check-limit`.
- Cost, 10,000 notes: one property read per walked entry (10,000 reads,
  well under 1 ms, inferred); one `AbortSignal.any` per call. Uploads: a
  worker starts in 6 ms on this host (Node 26.15.0, measured once per
  worker), plus one copy of at most 2 MiB per check; the event loop is no
  longer blocked for up to 5 s by a check.
- Measured on this host (Node 26.15.0): `execFile("sleep", ["5"], {signal})`
  aborted at 50 ms rejected with `AbortError` at 53 ms; a worker spinning
  `for(;;){}` resolved `terminate()` 2 ms after the call.
- Tests: a fake vault whose candidates hang records how many entries were
  pulled after abort (at most one); a fake git first on PATH that sleeps
  30 s is killed within 1 s of abort and leaves no child (`ps` by pid); a
  test-only check that never returns is terminated within 1 s; an HTTP
  test destroys the socket mid-call and finds the `cancelled` record and an
  aborted signal at the fake vault. No assertion depends on a timing margin
  except "within 1 s".

### 4. Cache growth (N2)

- Inventory, all bounded except the selector matchers: content facts,
  coverage and attribute keys (above); the rate limiter's per-window state
  (section 2); JWKS keys inside `jose`; compiled selectors, bounded by the
  configuration size.
- Bound: one shared estimated-bytes budget over every glob matcher of a
  loaded rule set, `MATCHERS_BYTES` = 64 MiB, internal. Each test charges
  its `cacheCost` to its matcher (cap 1 MiB, unchanged) and to the shared
  total; when the total reaches the budget, a generation counter is bumped
  and every matcher rebuilds on its next test. Retained bytes stay under
  64 MiB plus one test's cost.
- Not a configuration key: the budget changes speed only, never a
  decision; R52 lists request, file, response, search and time bounds,
  which are caller-visible.
- Caller sees: nothing. Audited: nothing.
- Cost, 10,000 notes: a typical path (3 segments, 30 characters) costs
  756 estimated bytes, so each matcher reaches 1 MiB every 1,387 tests
  today. The shared budget binds only with more than 64 matchers (16 glob
  selectors); `examples/config.example.yaml` has 5. Above that, a full scan rebuilds
  every matcher once per 64 MiB of charges (inferred cost: one `ignore`
  compile per matcher per rebuild).
- Test: with an injected budget, many matchers tested on unique paths keep
  the sum of estimated retained bytes under the budget (extends
  `selectors.test.ts:338`), and decisions equal those of unbounded
  matchers.

### 5. Enumeration bounds

- Search streams candidates in walk order instead of collecting and
  sorting them (`caller-view.ts:233-237`). `heldEntries` sorts siblings by
  name with `/` appended to folders (`fd.ts:153-157`), which yields full
  paths in code-unit order, the order `comparePaths` gives (inferred; a test
  asserts it on names around `.`, `-`, space and `/`). Memory per search
  becomes one chunk instead of every path under the folder.
- List: an unconfirmed folder keeps a resume point (the last path handed
  out) instead of its waiting paths; the next round walks that folder's
  subtree after it. Only folders that already showed a candidate are
  re-walked, so no new timing difference between a missing folder and a
  hidden one appears.
- No caller-visible bound on walked entries: any count that includes hidden
  files would let a hidden file change an answer, against R10 and the
  constitution. A vault too large to walk in `timeMs` answers the time
  limit, as today.
- Scoped walks (walk only the named folder) stay out: they would make a
  missing folder answer faster than one whose files are all denied by path,
  a timing signal today's whole-vault walk does not give. Plan backlog
  item 7 decides timing signals.
- Caller sees: nothing new. Audited: nothing new.
- Cost, 10,000 notes: saves an array of 10,000 paths and its sort per
  search; list re-walks only folders needing a second round (none in the
  bench fixture, inferred from its 50 notes per leaf folder).
- Test: a fake vault yielding 100 candidates and then hanging; a search
  whose limit is reached within them returns without waiting (proves
  streaming); a list over a folder of 10,000 hidden files then one visible
  holds at most one resume point (counting fake).

### 6. `diff` caller pairs (F21)

- Bound: a subject and email pair can add a widening only through a limit
  that names, before or after, a principal of each half; allows and denies
  are unions, so a pair's gain there is always a half's gain. Pairs are
  enumerated per limit id from the subjects and emails it names, old and
  new, and capped at `MAX_PAIRS` = 100,000 (internal). Over the cap,
  `diff` reports the widening `principals: too many subject and email
  pairs to compare` so a start needs the ack: fail closed.
- Caller sees: nothing (operator CLI). `diff` and `serve` print the
  widening; exit 3 as for any widening.
- Cost: start time for the 400 by 400 case above falls from 22.3 s to the
  singles' cost (inferred; the test measures it).
- Test: 3,000 subjects and 3,000 emails, one limit naming one of each:
  `callers` yields 6,000 singles and 1 pair; a configuration over the cap
  reports the fail-closed widening; the existing pair tests pass unchanged.

### Configuration

| Key | Default | Meaning | Widening? |
| --- | --- | --- | --- |
| `bounds.activeCalls` | 8 | requests in progress, all callers | no |
| `bounds.activeCallsPerCaller` | 4 | requests in progress, one identity | no |
| `bounds.callsPerWindow` | 600 | tool calls per identity per window | no |
| `bounds.windowMs` | 60000 | rate window | no |

Each is a positive integer, validated as the other bounds
(`src/config/config.ts:132-141`); `activeCallsPerCaller` above
`activeCalls` is refused at load. None widens what a caller can reach, so
`diff` does not list them (ADR-003 lists the bounds that do).

## Architecture rules

- `src/limits/` holds `gate.ts` (admit or refuse a request: counts in
  flight) and `rate.ts` (admit or refuse a tool call: the window). It
  imports only `contracts.ts` and the rate library; `http` imports `gate`,
  `view/tools` imports `rate`.
- Only `src/upload/isolated.ts` creates a `Worker`; ESLint
  `no-restricted-imports` of `node:worker_threads` elsewhere.
- Only `src/policy/facts.ts` and `src/write/writer.ts` spawn processes
  (unchanged); every `execFile` in `facts.ts` takes a signal.
- Every async step that reaches the file system or a process from
  `caller-view.ts`, `write-view.ts` or `facts.ts` takes the request
  signal; a test fails when `candidates`, `get` or `#runGit` is called
  without one.

## Data and security

- No new data stored. The rate limiter holds identity labels in memory for
  one window. Audit records gain the `request` event and the reasons above;
  no path, argument or content.
- Refused requests are audited one record each (R31, R19). Volume: an
  authenticated caller over its limits writes one line, about 200 bytes,
  per refused request. Unauthenticated floods are already audited per
  request (`handler.ts:124-143`) and stopped at the edge by Access.
- Timing: no walk bound counts hidden files (section 5).
- The worker runs the same check code with no file, network or process
  access added; it receives the bytes the caller sent.

## Rollout and rollback

- New keys default on; an existing configuration needs no change and no
  ack. A deployment that needs more parallelism raises the keys.
- Rollback: revert the commits; no stored state changes format. The audit
  log keeps `request` records, which older readers ignore as an unknown
  event (inferred: the log is JSON lines read by `jq`-style tools).

## Alternatives

### Rate limiting

- **Fixed window, `rate-limiter-flexible` (recommended).** Matches R31's
  "until the window resets" as written. The design rules prefer a mature
  library that passes the screen: 11.7.1 (2026-12-05), ISC, no
  dependencies, no install script, registry signatures, about 6.1 million
  downloads a week (npm registry, 2026-12-10 to 2026-12-16); 11.8.0
  (2026-12-15) is under the 7-day rule. Cost: a 27-module package (stores
  for Redis, Mongo and others it never loads with `RateLimiterMemory`) to
  screen; one maintainer. Bursts up to twice the limit across a window
  boundary; the admission gate bounds what a burst runs at once.
- **Fixed window, custom.** About 30 lines and a sweep; no screen. Rejected
  by design rule 3 while a library fits; the fallback if the screen fails.
- **Token bucket (`limiter` 4.1.0, MIT, or custom).** Smooth, no boundary
  burst. R31 speaks of a window; a bucket refills continuously, so R31
  would need rewording. Two keys either way.
- **At the HTTP layer (429) instead of the tool layer.** Refuses before the
  body is read and counts every POST. But the audit record could not name
  the tool, the model would not see the reason, and R31 counts calls. The
  admission gate already refuses before the body.
- **At the edge only.** Access or a WAF rule; no server code. Fails R31:
  the server neither rejects nor audits.

### Cancellation

- **One request signal threaded to walk, opens, git and the upload worker
  (recommended).** Work stops within one walked entry, 16 opens and one
  process kill; measured above. Cost: a signal parameter on `Vault`,
  `FactStore` and the write path; a worker module and its packaging.
- **Race only, hold the slot until the work settles.** Keep `beforeDeadline`
  and release the admission slot only when the underlying promise settles,
  so abandoned work is counted. No plumbing; but a hung git holds a slot
  for 30 s, abandoned scans burn CPU other callers need, and a synchronous
  upload check still blocks the event loop for up to 5 s.
- **Cooperative checkpoints in the upload checks.** No worker; but every
  loop across about 3,900 lines of `src/upload/` must call the checkpoint
  (one missed loop is unbounded), and the event loop stays blocked between
  checkpoints.
- **Every call in a worker or child process.** Kill on abort cancels
  anything. The resolver's pinned root, the fact caches and the writer's
  serial queue live in the main thread; each worker would rebuild them.

### Concurrency

- **Refuse at once (recommended).** No queue state; the client retries
  after `Retry-After`. Parallel tool calls past the per-caller limit are
  refused (four by default).
- **Bounded queue.** Absorbs parallel bursts; needs a queue bound per
  caller and in all, a wait bound, and removal of a queued request whose
  client leaves; `p-limit` 7.3.3 has no per-task removal (its README lists
  only `clearQueue` for all pending tasks).

## Verification

| Goal | Evidence |
| --- | --- |
| R52 concurrent calls bounded, refusal audited | gate unit tests; HTTP test with a hanging tool (section 1) |
| R31 rate limit, each rejection audited | fake-timer tests over the window (section 2) |
| Deadline and disconnect stop walk, opens, git, upload checks | section 3 tests |
| A write past its commit completes and is audited | writer test aborting in `beforeCommit` |
| 404, 405, 413, parse, batch refusals audited | `server.test.ts` per status |
| Selector caches bounded in total | section 4 test |
| Search and list memory independent of vault size | section 5 tests |
| `diff` pairs bounded, fail closed over the cap | section 6 tests |
| R54 over-limit request ends with the documented error | e2e: 503 busy, rate-limit text, time limit |
| No new timing signal from enumeration | paired-vault test: missing folder versus path-denied folder walk the same entries (counting fake) |

Independent boundary: another model family reviews the request signal
plumbing, the worker and the gate; the implementer is not the only
verifier.

## Open questions

Owner decisions, each with a default the design assumes: the default
values in the configuration table; the rate library versus custom code;
one audit record per rate-limit rejection versus one per window; refusing
over the concurrency limit versus queuing; the PRD-001 R52 delta adding
concurrent calls. Proposed R52 text:

- The server shall bound request size, file size, response size, search
  work, request time and the requests in progress, in all and per
  identity, each configurable.
- IF a request would exceed the requests in progress, THEN the server
  shall refuse it before reading its body and audit the refusal.
