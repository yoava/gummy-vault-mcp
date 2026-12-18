# DES-002 — Request limits

**Status:** draft

## Requirements

PRD-001 R31 (rate limits), R52 (bounds), and what they constrain: R10
(denied looks missing), R19 (every call audited), R51 (one caller view),
R54 (over-limit requests end with the documented error; the documented
workload completes within the default bounds), R64 (`diff` lists every
widening), and the PRD's Failure and recovery rule that oversize and
malformed requests are audited. Governing: ADR-001 (stateless MCP per POST,
no index), ADR-002 (writes run one at a time, uploads checked before
commit), ADR-003 (fact cache, glob selectors, `diff` and the ack).
Proposed: ADR-006 (`docs/work/adr/ADR-006-request-limits.md`), needed
because this design adds configuration keys, an HTTP answer, audit event
and reasons (public contract), a dependency and a worker thread
(structural).

Closes plan backlog item 5: concurrency limit and refusal auditing, cache
growth and enumeration bounds, rate limits, cancellation (F28, A4), `diff`
pairing (F21), the shared glob-cache budget (N2), and TASK-003's N2 (per
call held bytes, accepted until a concurrency limit exists).

## Context and constraints

- One HTTP request carries one JSON-RPC message; each gets a fresh MCP
  server and transport (`src/http/handler.ts:105-122`). The handler checks
  Origin, authentication and grant (`handler.ts:46-63`), then path and
  method (`65-74`), sends `100 Continue` (`76`), and buffers the body up to
  `bounds.requestBytes` (`77`, `146-181`). Node ends a request still
  incomplete after `requestTimeout`, here 30 s (`src/server.ts:49`).
- 404, 405, 413, parse and batch refusals are answered but not audited
  (`handler.ts:66-101`), against the PRD's Failure and recovery rule.
- Every refusal awaits its audit append before answering
  (`handler.ts:124-143`); appends are serialized on one unbounded promise
  chain (`src/audit/file-audit.ts:65-78`). Nothing bounds connections,
  pending authentications or pending appends. Node runs the handler for
  each pipelined request on a socket without waiting for the previous
  response (checked locally: three pipelined requests on one socket ran
  at once), so a socket count does not bound requests.
- A `tools/call` naming an unknown or disabled tool is answered by the SDK
  before input validation (`@modelcontextprotocol/sdk` 1.32.2,
  `dist/esm/server/mcp.js:152-157`, validation at `175`), so the audit
  wrapper (`src/mcp/tools.ts:147-161`) never sees it, and it skips names
  outside the tool set anyway (`tools.ts:129`): such calls are unaudited.
- Before dispatch the SDK transport answers 406 for a bad `Accept`, 415 for
  a bad `Content-Type`, and 400 for a body that is not a JSON-RPC message
  or an unsupported `MCP-Protocol-Version`
  (`server/webStandardStreamableHttp.js:463-520`, `559-562`, `774-781`);
  these are unaudited today. Each message that passes is handed to
  `transport.onmessage` (`576`, `605`, `681`), a public property that
  `Protocol.connect` chains (`shared/protocol.js:234-236`); a response
  sent with `transport.send` is matched to its request by id (`825-829`).
- Nothing limits requests in flight or per caller. A list or search may
  hold 64 MiB in one facts batch (`src/write/writer.ts:55`,
  `src/view/held.ts:15-38`) plus 16 opened files ahead of it
  (`src/view/ahead.ts:6`), each up to 8 MiB raw plus 16 MiB of decoded text
  at the default `fileBytes`: about 448 MiB (TASK-003 N2). N concurrent
  calls hold N times that.
- The deadline is `AbortSignal.timeout(bounds.timeMs)` made in the tool
  layer (`src/view/tools.ts:94`), after the body is read and, for writes,
  after the write waited in the serial queue (`tools.ts:129-139`).
  `beforeDeadline` only races it (`src/view/deadline.ts:9-27`): the answer
  returns on time, the work goes on. `untilDeadline`'s `return()` waits
  behind a pending `next()` and is not awaited (`deadline.ts:41-44`). A
  client that disconnects aborts nothing.
- The SDK aborts `extra.signal` when the transport closes
  (`protocol.js:252-266`); the handler closes it when the response closes
  (`handler.ts:116-119`). That signal exists only once the body is read and
  the SDK dispatches. A `notifications/cancelled` arrives in another POST,
  at another server instance (`protocol.js:173-179` looks the id up in its
  own map), so only a disconnect can cancel.
- Writes: `create` and `edit` get no signal (`tools.ts:136-137`). The
  writer's `beforeCommit` is a test-only hook (`writer.ts:89`) that runs
  before the commit's re-verification I/O: `#stillHeld`, `lstat`, `exists`
  (`writer.ts:215-217`, `274-276`, `583-590`). The irreversible steps are
  `link` (`217`), `rename` (`276`) and the `mv` spawn (`590`).
- On abort, `execFile` calls back with `AbortError` as soon as the kill
  signal is sent, before the child's `close` (Node 26.15.0
  `lib/child_process.js`: `abortChildProcess` emits `error`, whose handler
  runs the callback; the later `close` is ignored).
- `IncomingMessage.destroy()` destroys the socket: a 408 written after it
  never reaches the client; written first, with the socket destroyed once
  the answer ends, it arrives (both checked locally).
- Shutdown closes the HTTP server and its connections
  (`src/server.ts:54-61`), then the tools and the audit log
  (`src/cli.ts:340-349`), without waiting for request work: a write still
  running can append after the log closed. `audit.close()` awaits the
  append chain's tail (`src/audit/file-audit.ts:85-88`), and a file
  handle's `close()` waits for any pending operation on it (Node fs
  docs), so a stalled append stalls shutdown.
- On a disconnect after dispatch, `transport.close()` (run on response
  close, `handler.ts:116-119`) clears the JSON response resolver
  (`webStandardStreamableHttp.js:590-597`, `783-797`) without resolving
  it, so `handleRequest()` never settles; checked locally: the tool
  finished and the promise stayed pending.
- A `tools/call` whose params carry `task` is refused by the SDK before
  the handler runs, since this server declares no tasks capability
  (`shared/protocol.js:340`, `389-393`; `server/index.js:251-257`;
  `src/mcp/tools.ts:34-37`): neither the tool nor the audit wrapper sees
  it.
- Upload checks are synchronous (`src/upload/check.ts:22-38`), called
  inside the write (`src/view/write-view.ts:115`, `277`, `346-350`). While
  one runs, the event loop is blocked; CPU tests keep each check under 5 s
  (`pdf-hostile.test.ts`, `office-hostile.test.ts`). Inflated output is
  bounded at 4 x min(`uploadBytes`, `fileBytes`), 8 MiB by default
  (`write-view.ts:24`, `348`).
- git runs through `execFile` with a fixed 30 s timeout
  (`src/policy/facts.ts:70`, `686-703`). Repository discovery is one
  promise shared by all requests (`facts.ts:536-539`); any error in
  `coverage`, whatever its cause, clears it and becomes unknown coverage
  (`facts.ts:515-518`).
- Search collects every candidate path under the folder, then sorts
  (`src/view/caller-view.ts:233-237`), probes coverage in chunks that double
  without limit (`275`), and keeps every probed coverage answer for the
  request (`244`, `287`). List keeps every visible entry until it sorts and
  pages (`111`, `198-199`), one state per child folder (`122`, `169`), and
  every not-yet-opened path of an unconfirmed folder (`172-175`). Both walk
  the whole vault and filter by prefix (`180-182`, `234`). The walk reads
  and sorts a whole directory before yielding its first entry
  (`src/resolver/fd.ts:152-158`).
- Long-lived caches: content facts LRU, 50,000 paths and 256 MiB
  (`facts.ts:65-66`, `214-260`); coverage LRU, 50,000 paths; attribute
  keys up to 50,000 (`facts.ts:654-660`); four glob matchers per `path` or
  `name` selector, each rebuilt at 1 MiB of estimated cache
  (`src/policy/selectors.ts:40`, `288-304`, `325-332`), with no total. The
  selector count is bounded only by the 1 MiB configuration file.
- `diff` evaluates every subject alone, every email alone, and every
  subject and email pair of an issuer (`src/policy/diff.ts:398-404`),
  every rule per caller (`220-258`); a caller no allow names is skipped
  (`220`), so a half no allow names is reported only through its pairs.
  `serve` runs it at every start (`src/cli.ts:289-316`). Measured on this
  branch (Node 26.15.0, scratch build, one allow naming all principals,
  one limit naming one subject and one email): 100 subjects by 100 emails
  0.39 s, 200 by 200 2.9 s, 400 by 400 22.3 s.
- The ack hash binds the widenings and both normalized documents
  (`diff.ts:147-151`); after a start, `stateDir` records the new
  configuration as the accepted one (`cli.ts:336-337`).
- Node: worker `resourceLimits` "only affect the JS engine, and no external
  data, including no `ArrayBuffer`s"; `worker.terminate()` returns "a
  Promise for the exit code that is fulfilled when the `'exit'` event is
  emitted" (worker_threads docs). `setTimeout` with a delay "larger than
  `2147483647`" uses 1 ms (timers docs). `server.maxConnections`: past it,
  outside cluster mode, "Node.js will close the connection" (net docs;
  `http.Server` extends `net.Server`).
- Bench, 10,000 notes (`docs/records/verification/TASK-003-bench.md`):
  walk 148 ms; open and judge 118 us per note at 16 concurrent; full-scan
  search p95 2.9 to 3.6 s, CPU bound on one thread.

## Proposed design

One request lease and signal made at admission, a fixed order of checks,
one rate limiter at the message boundary, an isolated upload check, and
bounded memory for enumeration and selector caches. Requests over a bound
fail whole, never with partial results (ADR-001).

### 1. Order of checks

Each step runs only if the one before passed:

1. Connection: at most `MAX_CONNECTIONS` (128, internal) open
   connections (`server.maxConnections`); Node closes any past it.
2. Ingress slot: at most `MAX_PENDING` (64, internal) requests not yet
   admitted. A request holds its slot from arrival until its handler has
   settled, its refusal record included, whatever happens to its socket,
   so pipelined requests and reconnects cannot add pending
   authentications or refusal appends past it. Past it: 503 `busy`,
   `Connection: close`, no authentication and no record; the operator log
   counts them.
3. Origin, authentication, grant (unchanged, `handler.ts:46-63`).
4. Path and method (unchanged, `65-74`), so a saturated server still
   answers 404 and 405.
5. Admission (section 2): takes a lease, releasing the ingress slot, or
   answers 503.
6. The request signal starts (section 4); then `100 Continue` and the body
   read, both under the signal.
7. Size, JSON parse and batch (unchanged, `77-101`).
8. The SDK transport's envelope checks: `Accept`, `Content-Type`,
   JSON-RPC shape, protocol version (unchanged).
9. Intake (section 3), on each message the transport delivers: a
   `tools/call` whose params the SDK's `CallToolRequestSchema` refuses is
   recorded `invalid-message`, and one whose params carry `task`
   (`isTaskAugmentedRequestParams`) is recorded `unsupported-task`, both
   uncounted and left to the SDK to answer; any other `tools/call` is
   counted against the rate window, and an unknown tool name is recorded
   `unknown-tool`.
10. MCP dispatch.

Each refusal at steps 3 to 9 writes exactly one audit record. Steps 1 and
2 write none: no identity is known yet (narrowed claim, risk 5, W62).

### 2. Admission gate (concurrency limit)

- Bound: leases held, `bounds.activeCalls` for all callers (default 8) and
  `bounds.activeCallsPerCaller` per identity (default 4). Over either the
  request is refused at once; there is no queue.
- A lease is released when the response has closed and every piece of
  work the request started has settled: the body read, the tool call,
  queued or running writes, each git child's `close` event (not only
  `execFile`'s callback), each open's close, the walk iterator's
  `return()` (also when a search completes early), the upload worker's
  exit, a write's post-commit cleanup and the audit append. The handler,
  tool layer and `FactStore` register these promises with the lease; none
  is left floating. A disconnect therefore frees no slot while its work
  still holds memory, a process or a handle.
- The lease never waits on `transport.handleRequest()`: the handler races
  it against the response's `close`, and the lease waits for that close
  and the registered work only, since the SDK leaves the promise pending
  after a disconnect.
- Shutdown: the server stops accepting, aborts every lease's signal, and
  waits until every lease and every ingress slot (pending
  authentications and refusal appends) is released, then closes the tools
  and the audit log. One deadline, `timeMs` + 30 s, covers the whole
  sequence, `audit.close()` included: past it, the operator log names the
  leases, slots and appends still held and the process exits with code 1
  without awaiting them, since a stalled append also stalls the log's
  close. A hung operation's record is then lost (risk 8, W65).
- Caller sees: HTTP 503, `Retry-After: 1`, `Connection: close`, body
  `{"error":"busy"}`. No `100 Continue` is sent and the body reader never
  starts. Before admission, the ingress bound (step 2) gives the same
  answer, unaudited.
- Audited: `{event: "request", identity, outcome: "limit", reason: "busy",
  bytes: 0}`.
- The same `request` event audits the refusals 0.1 left unaudited, outcome
  `invalid`: `unknown-path` (404), `method` (405), `too-large` (413, by
  declared length or by bytes read), `parse-error` and `batch` (400),
  `envelope` (the SDK transport's 406, 415 or 400 at step 8: recorded once
  when the request reached no message handler and was answered 4xx),
  `invalid-message` (a `tools/call` whose params the SDK refuses),
  `unsupported-task` (a task-augmented `tools/call`), and `unknown-tool`
  (a `tools/call` naming no registered tool, including a write tool while
  writes are off); the SDK still answers each.
- Backstop: intake also wraps `transport.send`; a `tools/call` answered
  with a JSON-RPC error while no record was written for it (the request
  context carries a recorded flag that the tool audit wrapper and intake
  set) gets one record, reason `sdk-error`, so an SDK refusal added in a
  later version is still audited once.
- Pending authentications and refusal appends before admission hold an
  ingress slot until settled, so `MAX_PENDING` bounds them; after
  admission they hold the lease. When the audit log falls behind, slots
  and leases stay held, and new requests get 503 `busy` at step 2,
  unaudited: backpressure, no unbounded queue. When the log has failed
  (`file-audit.ts:68`),
  refusals are still answered and the failure is logged (unchanged, R19);
  writes stop and reads answer the internal error (ADR-002, unchanged).
- Cost, 10,000 notes: two counter updates per request. Peak memory falls
  from unbounded to `activeCalls` times one call's peak: 8 x (3 MiB body +
  448 MiB worst case) = 3,608 MiB, about 3.5 GiB; under 100 MiB per call with the
  bench's notes (13.6 MiB in all; inferred from the 64 MiB batch cap). CPU:
  four concurrent full scans take about 4 x 3 to 3.6 s on one thread, near
  the 15 s deadline (inferred from the bench). These defaults are
  provisional: S7 measures them (Verification) and the task lowers them if
  the documented workload misses its deadline or peak RSS exceeds 1 GiB.
- Identity is issuer and subject (R27): every client signed in as the same
  person shares its four leases and its rate window.

### 3. Rate limit (R31)

- Bound: per identity, fixed window: at most `bounds.callsPerWindow` tool
  calls (default 600) per `bounds.windowMs` (default 60,000).
- Counted at step 9 by `src/mcp/intake.ts`, which wraps
  `transport.onmessage` once `connect` has set it: every SDK envelope
  check has passed, and no tool lookup, permission check, input
  validation, write queue or vault access has run. Every `tools/call`
  from a granted identity whose params `CallToolRequestSchema` accepts
  counts: known, unknown or disabled tools, invalid arguments, tools the
  caller is not granted.
- Precedence, first match wins, one record in all: our HTTP refusals
  (404, 405, 413, parse, batch) and the SDK's envelope refusals (406, 415,
  400), none counted; a `tools/call` with malformed params,
  `invalid-message`, then one carrying `task`, `unsupported-task`, neither
  counted; over the quota, the rate-limit answer
  and one `rate-limit` record, whatever else is wrong with the call; under
  it, the one record the call gets today (tool, `forbidden`,
  `invalid-arguments`) or `unknown-tool`.
- Protocol messages (`initialize`, `tools/list`, `ping`, notifications) are
  outside R31, which counts calls; the admission gate and ingress bound
  limit them (W61).
- Implementation: `rate-limiter-flexible` 11.7.1 `RateLimiterMemory` with
  `points` = `callsPerWindow`, `duration` = `windowMs / 1000` (the pinned
  setter accepts any finite non-negative number,
  `lib/RateLimiterAbstract.js:38-44`; a 250 ms window works, checked
  locally), key = the audit identity label. Its store deletes a key with
  one unref'd timer per window
  (`lib/component/MemoryStorage/MemoryStorage.js:43-66`), so state is
  bounded by identities active in one window, and only granted identities
  reach step 9. A timer past 2,147,483,647 ms fires after 1 ms (Node
  timers), which deletes the key at once and silently lifts the limit
  (checked locally: a 3,000,000 s window admitted a second call after
  20 ms), so `windowMs` is capped at 2,147,483,647.
- Quota state is per process: a restart resets every window.
- Caller sees: a JSON-RPC result with `isError: true` and the text `rate
  limit reached; retry in N s`, N = ceil(msBeforeNext / 1000), at least 1,
  sent by intake with `transport.send` for the request's id; the message
  never reaches the server. The model reads tool results; an HTTP status it
  would not see (inferred).
- Audited: `{event: <tool, or "request" for an unknown tool>, identity,
  outcome: "limit", reason: "rate-limit", bytes: 0}`, one record per
  rejected call (R31 as written).
- Cost: a refused call still had its body buffered (at most `requestBytes`)
  and parsed, under its lease. One map lookup per call; unrelated to vault
  size.
- Test: `vi.useFakeTimers()` fakes `Date` and `setTimeout`, which the
  memory store reads (`MemoryStorage.js:29`, `53`, `58`).

### 4. Request signal and what it cancels (F28, A4)

- Signal: made by the handler at admission, `AbortSignal.any` of the
  deadline (`AbortSignal.timeout(timeMs)`, injectable) and a disconnect
  controller aborted when the response closes before it finished. It
  governs the body read, is passed to the MCP server for this request
  (replacing `tools.ts:94`), and reaches the write queue, walk, opens, git
  and the upload worker. `timeMs` now counts from admission: body upload
  and time queued behind another write count.
- Body read: on the deadline it stops reading, answers 408
  `{"error":"request timeout"}` with `Connection: close`, and destroys the
  socket only once that answer has ended (destroying first would lose it);
  audited `request`, `limit`, `time-limit`. On disconnect it stops and
  answers nothing; audited `request`, `error`, `cancelled`.
- Outcomes of a call: deadline, `time limit reached`, outcome `limit`,
  reason `time-limit` (unchanged); disconnect, no answer, audited outcome
  `error`, reason `cancelled`.
- Write queue: an abortable FIFO. A queued write whose signal aborts is
  removed at once, settles with its outcome and record, and drops its
  arguments; it never runs.
- Commit point: the writer checks the signal (`throwIfAborted`) once,
  immediately before `link`, `rename` and the `mv` spawn, after every
  re-verification. Before it, an abort unwinds through the existing paths:
  the temporary file is unlinked and folders made for the call are removed
  (`writer.ts:222-225`, `236-238`, `278-280`, `309-312`). After it, nothing
  consults the signal: the write, its post-commit cleanup (`#settle`) and
  its audit record complete, and the `mv` child never receives the signal.
  ADR-002's atomicity is untouched. A new test hook `atCommit` runs
  immediately before the check; `beforeCommit` keeps its place.
- Vault walk: `Vault.candidates` takes the signal, checked before each
  directory read and each yielded entry in `heldEntries` (`fd.ts:147-186`),
  so the walk ends within one entry of the abort and closes its folder
  handles; its `return()` is awaited under the lease, also when a search
  stops early at its limit. Opens: `Vault.get` checks the signal before
  opening; at most `OPEN_CONCURRENCY` (16) opens already in the kernel
  complete, are closed and dropped, under the lease.
- git: `#runGit` passes `AbortSignal.any([request, timeout(30 s)])` to
  `execFile` (Node child_process: `signal` "allows aborting the child
  process using an AbortSignal"). `#runGit` settles only after both the
  callback and the child's `close`, since the callback comes first on
  abort. Shared discovery runs with its own 30 s
  timeout only; each caller waits for it through an abort-aware race, so a
  cancelled caller stops waiting at once and discovery continues for the
  others. In `coverage`, an abort is rethrown before the catch that clears
  the shared discovery (`facts.ts:515-516`); it never becomes unknown
  coverage, which would decide the rest of a batch (`513-518`).
- Upload checks: one worker thread, started on first use, reused for every
  check, one check at a time. On abort the tool layer calls
  `worker.terminate()` and awaits its exit before any new worker starts,
  so two workers never hold memory at once. Heap: `resourceLimits`
  `maxOldGenerationSizeMb` 128 (measured in S2); a worker that dies
  refuses the upload. External memory is outside that cap (Node docs) and
  is estimated, not enforced: the copy of the checked bytes (at most
  `uploadBytes` for create, `fileBytes` for move's content check), the PDF
  check's copy of each stream before inflating it (`pdf.ts:164`; streams
  are disjoint, so at most the file plus the inflated output), the
  inflated output, at most 4 x min(`uploadBytes`, `fileBytes`)
  (`write-view.ts:348`), and zlib's per-call state: about 2 x file + 2 x
  inflate, 20 MiB for create and 32 MiB for move by default (inferred). S2
  records the worker's peak `external` and `arrayBuffers` on the hostile
  fixtures (risk 7). Both move's content check (`write-view.ts:277`) and
  create's (`write-view.ts:115`) go through it; text writes keep the
  in-thread `activeContent` scan, bounded by `requestBytes`.
- Caller sees for a check past the deadline: `time limit reached`; for a
  check the worker could not finish within its heap: upload refused, code
  `check-limit`, message `upload refused: its content check went over its
  bounds`, audited reason `upload-check-limit`.
- Cost, 10,000 notes: one property read per walked entry; one
  `AbortSignal.any` per request. Uploads: a worker starts in 6 ms on this
  host (Node 26.15.0, measured once per worker) plus one copy per check;
  the event loop is no longer blocked for up to 5 s by a check.
- Measured on this host (Node 26.15.0): `execFile("sleep", ["5"], {signal})`
  aborted at 50 ms rejected with `AbortError` at 53 ms; a worker spinning
  `for(;;){}` resolved `terminate()` 2 ms after the call. These are
  performance evidence; tests assert outcomes and closure, not latency.

### 5. Cache growth (N2)

- Inventory, all bounded except the selector matchers: content facts,
  coverage and attribute keys (above); the rate limiter's per-window state
  (section 3); JWKS keys inside `jose`; compiled selectors, bounded by the
  configuration size.
- Bound: one shared estimated-bytes budget over every glob matcher of a
  loaded rule set, `MATCHERS_BYTES` = 64 MiB, internal. Each test charges
  its `cacheCost` to its matcher (cap 1 MiB, unchanged) and to the shared
  total. When the total reaches the budget, every matcher drops its
  compiled instance at once (eager release, idle matchers included) and
  compiles again on its next test; the total restarts at zero. Retained
  bytes stay under 64 MiB plus one test's cost, across any number of
  resets.
- Not a configuration key: the budget changes speed only, never a
  decision.
- Caller sees: nothing. Audited: nothing.
- Cost, 10,000 notes: a typical path (3 segments, 30 characters) costs 756
  estimated bytes, so each matcher reaches 1 MiB every 1,387 tests today.
  The shared budget binds only with more than 64 matchers (16 glob
  selectors); `examples/config.example.yaml` has 5. Above that, a full scan
  recompiles each matcher it tests once per 64 MiB of charges (inferred).

### 6. Enumeration bounds

- Search streams candidates in walk order instead of collecting and
  sorting them. `heldEntries` sorts siblings by name with `/` appended to
  folders (`fd.ts:153-158`), which yields full paths in code-unit order,
  the order `comparePaths` gives (`src/view/path.ts:47-49`; a test asserts
  it on names around `.`, `-`, space and `/`). Coverage chunks still double
  from `FACTS_BATCH` (256) but stop at `SEARCH_CHUNK` = 4,096 paths
  (internal), and the coverage map is cleared after each chunk. Retained
  per search: one chunk of paths and coverage answers, the held batch (64
  MiB) and 16 opens.
- List: keeps only the first `listEntries + 1` visible entries after the
  cursor, in `comparePaths` order (sorted insertion, the last dropped when
  full); pages are therefore the same as today's sort-then-slice. An
  unconfirmed folder keeps its waiting paths as today (W64 A), and its
  state is dropped once its entry sorts after the kept page. A resume
  point instead would re-walk the folder each round, adding walk time for
  a folder whose files are denied by content, a difference the
  path-denied comparison does not catch.
- Narrowed claim: search memory is independent of vault size; walk and
  list memory are not. The walk holds the sorted listing of every folder
  on the current path at once (`fd.ts:152-158`), so it grows with the sum
  of those listings; list holds one state per child folder of the listed
  folder and the waiting paths of unconfirmed ones, at most every path
  under it. S5 measures a 100,000-entry folder, a chain of nested wide
  folders and a folder of content-denied files, and records the figures
  (risk 6).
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
  search, at the price of two or three more coverage probes per full scan;
  list walks as today.

### 7. `diff` caller pairs (F21)

- Which pairs can report something no single does. A pair's own principals
  are the union of its halves'. Allows and denies combine by union, so a
  pair's gain there is the union of its halves' gains; but a half no allow
  names is skipped alone (`diff.ts:220`), so its deny and limit gains reach
  the output only through pairs. Checked on a scratch build: a subject
  allowed to read with a deny naming only an email that stops denying
  read, and an email-only limit that starts keeping read, are both
  reported only as the pair (risk 2). Limits combine by intersection, so a
  pair can gain where neither half does only through a limit naming a
  principal of each half.
- Bound: (1) a single no allow names is still evaluated when its issuer
  has a principal of the other kind that an allow names, and its gain is
  reported once as a possible widening, `may grant ... for <ids> combined
  with a subject` (or `email`) `of its issuer`; (2) pairs are formed only
  from limits naming, before or after, a principal of each half, through
  roles and case-folded emails as `own` resolves them
  (`diff.ts:351-357`). Together these report every caller's gain the
  exhaustive comparison finds (sound). They are exact except the possible
  widenings in (1), which over-report: when the other half's every
  allowed principal is still denied the action by a rule, no real pair
  gains it, yet the single is reported. Making (1) exact means pairing
  the half with each allowed principal of the other kind, the pair
  enumeration the cap exists to avoid; an over-report costs one ack,
  fail-closed (W66).
- Work cap: `MAX_PAIRS` = 100,000 candidate pairs, counted as generated,
  before deduplication, and `MAX_TESTS` = 10,000,000 work units per
  comparison: each candidate pair generated, each rule visited for a
  caller whether or not an entry names it (`changes`, `known`, `cause`,
  `diff.ts:259-310`, `340-343`), each entry examined, each role member or
  principal scanned while resolving whom an entry names (`naming`,
  `diff.ts:314-320`), and each action compared (internal; S6 measures the
  capped worst case and lowers them if it exceeds 10 s). The counters are
  charged before the work they count. Work outside the counters is linear
  in the configuration: `indexOf` appends in place instead of copying the
  list on each push (`diff.ts:359-377`, today quadratic when many
  principals share one subject or email), and `model` reads each rule and
  role once. Over either, `diff` stops and
  reports the widening `principals: too many subject and email pairs to
  compare; the comparison is incomplete`.
- Over the cap, fail closed: `serve` refuses to start without the ack. The
  ack hash binds that widening and both normalized documents
  (`diff.ts:147-151`), so it accepts this exact transition only: any
  change to either configuration needs a new ack. Once started with
  `stateDir`, the new configuration is the accepted baseline
  (`cli.ts:336-337`) and later starts compare from it. When the two
  normalized rule documents are equal, the rule comparison is skipped (no
  rule can widen), so an unchanged restart, or a change to settings only,
  never meets the cap again; every change to the rules of an over-cap
  configuration needs its own ack. Acking an incomplete comparison
  accepts pair widenings it did not list (risk 3, W60).
- Caller sees: nothing (operator CLI). `diff` and `serve` print the
  widening; exit 3 as for any widening.
- Cost: start time for the 400 by 400 case above falls from 22.3 s to the
  singles' cost (inferred; S6 measures it).

### Configuration

| Key | Default | Meaning | Widening? |
| --- | --- | --- | --- |
| `bounds.activeCalls` | 8 | requests holding a lease, all callers | no |
| `bounds.activeCallsPerCaller` | 4 | requests holding a lease, one identity | no |
| `bounds.callsPerWindow` | 600 | tool calls per identity per window | no |
| `bounds.windowMs` | 60000 | rate window, at most 2147483647 | no |

Each is a positive integer, validated as the other bounds
(`src/config/config.ts:132-141`); `activeCallsPerCaller` above
`activeCalls` and `windowMs` above 2,147,483,647 are refused at load. None
widens what a caller can reach, so `diff` does not list them (ADR-003 lists
the bounds that do). Internal constants: `MAX_CONNECTIONS` 128,
`MAX_PENDING` 64,
`MATCHERS_BYTES` 64 MiB, `SEARCH_CHUNK` 4,096, `MAX_PAIRS` 100,000,
`MAX_TESTS` 10,000,000.

## Architecture rules

- `src/limits/` holds `gate.ts` (admit or refuse a request; hands out and
  releases leases) and `rate.ts` (admit or refuse a tool call by its
  caller's window). It imports only `contracts.ts` and the rate library.
- `src/mcp/intake.ts` wraps one transport's `onmessage` and `send`: it
  classifies each delivered message, counts tool calls through `rate`,
  records `unknown-tool`, `invalid-message`, `unsupported-task` and
  `sdk-error`, and answers a rate refusal; it
  imports `rate`, `contracts.ts` and the SDK's types and schemas.
- `src/http/handler.ts` runs the order in section 1; it alone imports
  `gate` and `intake`, and only `intake` imports `rate`.
- Only `src/upload/isolated.ts` creates a `Worker`; ESLint
  `no-restricted-imports` of `node:worker_threads` elsewhere.
- Only `src/policy/facts.ts` and `src/write/writer.ts` spawn processes
  (unchanged); every `execFile` in `facts.ts` takes a signal; the `mv`
  spawn never does.
- Every async step that reaches the file system or a process from
  `caller-view.ts`, `write-view.ts` or `facts.ts` takes the request
  signal; a test fails when `candidates`, `get` or `#runGit` is called
  without one.

## Data and security

- No new data stored. The rate limiter holds identity labels in memory for
  one window. Audit records gain the `request` event and the reasons above;
  no path, argument or content.
- Refused requests are audited one record each (R31, R19). Volume: about
  200 bytes per refusal; a caller sustaining 100 refusals a second writes
  about 1.7 GB a day. The server bounds pending appends (section 2), not
  their rate. Upstream controls: README recommends an Access-protected
  hostname as the only ingress and a Cloudflare rate-limiting rule in
  front of it; rotation and retention stay operator configuration (PRD-001
  Retention). Access stops unauthenticated callers only where the tunnel
  is the only way in (risk 5).
- Timing: no walk bound counts hidden files (section 6).
- The worker runs the same check code with no file, network or process
  access added; it receives the bytes the caller sent.

## Residual risks

Impact and probability 1 to 5, score their product; inherent without this
design's mitigations, residual with them.

| # | Risk | Inherent I x P | Mitigation | Residual I x P |
| --- | --- | --- | --- | --- |
| 1 | Concurrent calls exhaust memory and the process is killed | 4 x 3 = 12 | gate, leases held until work settles, chunk cap, S7 measurement | 4 x 1 = 4 |
| 2 | `diff` misses a pair widening and `serve` starts without an ack | 5 x 3 = 15 (draft pruning) | unknown-half singles, limit pairs, differential test against the exhaustive oracle | 5 x 1 = 5 |
| 3 | An over-cap comparison is acked and hides a widening (the same exposure as risk 2, so the same impact) | 5 x 1 = 5 | widening text says incomplete; hash binds both documents; equal rules skip the comparison; W60 | 5 x 1 = 5 |
| 4 | Refusal records of one authenticated caller fill the disk | 3 x 2 = 6 | ingress and admission bounds, edge rate rule, operator rotation, revocable identity | 3 x 1 = 3 |
| 5 | Unauthenticated clients exhaust `MAX_CONNECTIONS` or `MAX_PENDING` where the origin is reachable outside the tunnel; dropped connections and step-2 refusals are unaudited | 3 x 2 = 6 | `headersTimeout` 10 s, `requestTimeout` 30 s, Access-only ingress documented, log counter; W62 | 3 x 1 = 3 |
| 6 | Wide or deeply nested wide folders make walk or list hold memory in proportion to them | 2 x 2 = 4 | narrowed claim, three shapes measured and recorded (S5) | 2 x 2 = 4 |
| 7 | Upload check memory outside the worker heap cap is only estimated | 2 x 2 = 4 | copy and inflate bounds, one worker at a time, exit awaited, peak recorded (S2) | 2 x 1 = 2 |
| 8 | An operation the signal cannot stop (a hung kernel open) holds a lease until restart, or past the shutdown bound | 3 x 1 = 3 | lease accounting shows it as `busy`; shutdown logs held leases; W65 | 3 x 1 = 3 |
| 9 | A write commits after its client left | 1 x 2 = 2 | by design past the commit point; audited `ok` | 1 x 2 = 2 |
| 10 | Fixed window admits up to twice the quota across a boundary; restart resets windows | 1 x 3 = 3 | the gate bounds what runs at once | 1 x 3 = 3 |
| 11 | Possible widenings over-report, so operators learn to ack without reading | 2 x 2 = 4 | labeled `may grant`; only for halves no allow names; W66 | 2 x 1 = 2 |

Highest residual score: 5 (risks 2 and 3). Impact-4+ risks: 1, 2 and 3, each
probability 1 after mitigation, so any impact-4+ event is rare (inferred).

## Rollout and rollback

- New keys default on; an existing configuration needs no change and no
  ack. A deployment that needs more parallelism raises the keys.
- Rollback: revert the commits; no stored state changes format. The audit
  log keeps `request` records, which older readers ignore as an unknown
  event (inferred: the log is JSON lines read by `jq`-style tools).

## Alternatives

### Rate limiting

- **Fixed window, `rate-limiter-flexible`, at the message boundary
  (recommended, conditional on the screen).** Matches R31's "until the
  window resets". The design rules prefer a mature library that passes the
  screen: 11.7.1 (2026-12-05), ISC, no dependencies, no install script,
  registry signatures, about 6.1 million downloads a week (npm registry,
  2026-12-10 to 2026-12-16); 11.8.0 (2026-12-15) is under the 7-day rule.
  Cost: a 27-module package to screen, one maintainer, and the timer cap
  above still ours to enforce.
- **Fixed window, custom, at the same boundary.** About 40 lines: a map of
  identity to count and window start, swept on access; reading `Date.now`
  needs no timer, so no timer-range limit. No screen, no lockfile change.
  Rejected by design rule 3 while a library fits; the fallback if the
  screen fails or the owner chooses it (W42).
- **Token bucket (`limiter` 4.1.0, MIT, or custom).** Smooth, no boundary
  burst. R31 speaks of a window; a bucket refills continuously, so R31
  would need rewording.
- **In the HTTP handler before the SDK.** Counts before the body reaches
  the SDK, but answers a rate result where the SDK would refuse the
  envelope (406, 415, 400) (`webStandardStreamableHttp.js:463-520`).
- **Inside the tool layer.** Unknown and disabled tools bypass it
  (`mcp.js:152-157`), and writes wait in the queue before it runs
  (`tools.ts:136-139`).
- **At the edge only.** Access or a WAF rule; no server code. Fails R31:
  the server neither rejects nor audits.

### Cancellation

- **One request signal from admission, threaded to body read, queue, walk,
  opens, git and the upload worker (recommended).** Work stops within one
  walked entry, 16 opens and one process kill; measured above. Cost: a
  signal parameter on `Vault`, `FactStore` and the write path; a worker
  module and its packaging.
- **Race only, hold the lease until the work settles.** No plumbing; but a
  hung git holds a lease for 30 s, abandoned scans burn CPU other callers
  need, and a synchronous upload check still blocks the event loop for up
  to 5 s.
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

### List rounds

- **Keep waiting paths (recommended, W64 A).** No new walk; list memory
  grows with the paths under an unconfirmed folder (about 100 bytes each,
  inferred).
- **Resume points.** List memory independent of folder size; each round
  re-walks the folder, so a folder of content-denied files takes longer
  than today, a new timing difference.

### `diff` pairs

- **Unknown-half singles plus limit pairs, capped (recommended).** Linear
  in principals except limits naming both kinds; checked against the
  exhaustive oracle on small fixtures.
- **Limit pairs only.** Misses the deny and limit gains of a half no allow
  names (checked above).
- **Unknown halves paired exactly.** No possible widenings, but each
  unknown half pairs with every allowed principal of the other kind,
  spending the pair cap on configurations with many unknown emails.
- **Exhaustive pairs with a cap.** Exact under the cap, but a 400 by 400
  configuration already takes 22.3 s, so the cap would bind real
  configurations.

## Verification

| Goal | Evidence |
| --- | --- |
| R52 requests in progress bounded, refusal audited | barrier tests per cap; order of checks; lease held through cleanup (AC-1) |
| Every refusal audited once by reason | table test, stalled and failed audit fakes (AC-2) |
| R31 rate limit, each rejection audited | fake-timer tests at the handler, real HTTP calls (AC-3, AC-4) |
| Deadline and disconnect stop body read, queue, walk, opens, git, upload checks | AC-5 to AC-8 |
| A write past its commit point completes; one before it leaves nothing | barriers on both sides of the checkpoint, four write tools (AC-9) |
| Selector caches bounded in total | retained-bytes test across resets with idle matchers (AC-10) |
| Search and list memory independent of vault size | retained-state counters, pagination equivalence (AC-11) |
| No new timing or answer difference from enumeration | missing versus path-denied: same caller-visible results; R54 timing test (AC-11) |
| `diff` reports every widening the exhaustive comparison does; work capped | regressions, differential oracle, cap tests (AC-12) |
| R54 over-limit requests end with the documented error; default workload fits | e2e on the wire; measured workload (AC-13) |
| Shutdown waits for request work | lease drain test (AC-5) |
| Each bound's scope documented | manual artifact check (AC-14) |

Independent boundary: another model family reviews the request signal
plumbing, the worker, the gate and the `diff` pruning; the implementer is
not the only verifier.

## Open questions

Owner decisions, each with a default the design assumes: the default
values in the configuration table, provisional until S7 measures them
(W43); the rate library versus custom code (W42); refusing over the
concurrency limit versus queuing (W45); the PRD-001 R52 delta adding
requests in progress (W46); whether an over-cap `diff` can be acknowledged
(W60); protocol messages outside R31 (W61); dropped connections and step-2
refusals unaudited (W62); the residual risks above (W63); waiting paths
versus resume points in list (W64); bounded versus unbounded shutdown
drain (W65); possible widenings versus exact pairing for unknown halves
(W66). Proposed R52 text:

- The server shall bound request size, file size, response size, search
  work, request time and the requests in progress, in all and per
  identity, each configurable.
- IF a request would exceed the requests in progress, THEN the server
  shall refuse it before reading its body and audit the refusal.
