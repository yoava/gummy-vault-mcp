---
status: closed
release: r01-http-read
number: 001
size: L
prd: PRD-001.R1-R4, R9, R13-R17, R19-R25, R27, R29, R30, R32, R44, R45, R47, R52, R55
---

# TASK-001 — Read path over HTTP behind Cloudflare Access

## Spec

Implements ADR-001 and the P1 read requirements of PRD-001 for 0.1; TASK-002
owns R33-R38 and R57-R60. No deny policy (P2).

- AC-1: Every file access goes through one descriptor-anchored resolver
  beneath the pinned root; a symlink, a file with several hard links, a
  special file, a path leaving the root and a folder swapped during the walk
  are denied, and every file or folder starting with `.` is skipped (R1, R2,
  R3, R4, R55).
- AC-2: Only files whose extension is in the configured allowlist are
  served, text types as strict UTF-8 text and the others as bytes, and a
  policy rule that errors denies the file (R3, R9).
- AC-3: One YAML file configures the server; an invalid file, a missing
  root, a non-loopback host without the explicit option, or an audit log or
  key inside the root refuses the start; the shipped example loads and
  documents every option (R9, R22, R47).
- AC-4: `list`, `search` and `read` return only servable entries, sorted,
  with bounded snippets and base64 or MCP image and blob content for bytes;
  two vaults differing only in denied files give byte-identical output (R13,
  R14, R15, R45).
- AC-5: The dry-run command lists servable files and counts denials per rule
  without naming a denied file, and is not an MCP tool (R16).
- AC-6: The MCP surface offers list, search and read marked read-only, and
  no resources, templates or subscriptions (R17).
- AC-7: Every call appends one JSON line (time, identity, tool, path or
  HMAC, bytes, outcome, fixed reason) before its result is returned; a failed
  append returns no result; the log holds no credential, arguments or
  content; the configuration load and start are audited (R19, R20, R32).
- AC-8: The server accepts MCP only as stateless Streamable HTTP on a Unix
  socket or loopback, answers 403 to a configured-out `Origin`, and answers
  401 unless exactly one `Cf-Access-Jwt-Assertion` verifies (signature,
  issuer, audience, time claims, subject); identity is issuer plus subject;
  its only outbound call is the team key fetch without redirects (R22, R25,
  R27, R29).
- AC-9: A caller with no grant gets 403 before any file is read; a grant
  limits tools and paths, an exclusion beats every allow, and a grant never
  overrides a denial (R30).
- AC-10: Request, file, response, search work and time bounds are
  configurable and enforced with fixed errors (R52).
- AC-11: The documentation states what the server reads, stores, logs and
  sends, and the Cloudflare deploy example covers the Unix-socket tunnel,
  Access managed OAuth, the open discovery endpoints, the 401 challenge and
  connector setup (R21, R23, R24, R44).
- AC-12: The release gate runs the paired-vault leak test, the
  authentication negative tests and an end-to-end read path over the socket;
  a connector signs in through the deployment and reads the vault (R45).

## Scope

Expected: `src/resolver/`, `src/policy/`, `src/config/`, `src/dryrun/`,
`src/audit/`, `src/auth/`, `src/http/`, `src/mcp/`, `src/view/`,
`src/wiring.ts`, `src/server.ts`, `src/cli.ts`, `src/contracts.ts`, tests
beside each, `test/fixtures/`, `examples/config.example.yaml`, `README.md`,
`docs/current/runbooks/deploy-cloudflare.md`.
Not in scope: writes (TASK-002), deny policy, link scrubbing, stdio, other
token issuers, rate limits, `openat2` helper, anything under protected
governance paths.

## Plan

- Build four slices in parallel against the contracts in `src/contracts.ts`
  (resolver and policy, view and audit, HTTP edge, integration), each with
  its own tests (ADR-001, Decision).
- Use the MCP SDK and a descriptor-anchored resolver, with `openat2`
  deferred to P2, on Node `node:http` with Access assertion validation at
  the origin (ADR-001, options A).
- Review each slice with Codex before integration; integrate with real
  components, run the end-to-end test, then `make verify` on Linux.

## Run log

- 2026-12-16: four slices built in parallel (vault, view, edge, integrate);
  vault cut to the P1 subset: git-crypt, frontmatter, tags and include or
  exclude patterns are P2, so the config refuses any non-empty value for
  them.
- `make verify` on macOS stops at `scripts/test_agentic_gates.py`
  (`setrlimit(RLIMIT_AS)` in `bounds()`); the Linux run is the gate. Orphaned
  `gate-slot.sh` processes from that test held the pipe open and hid make's
  tail once.
- The view slice found that a pure gitignore matcher cannot re-include
  beneath an excluded parent; grants now treat `!` as always winning.
- Integration: the real components replaced four stubs. The view returned a
  tool error inside a 200 for a caller with no grant; R30 needs 403, so the
  handler refuses that caller right after authentication.
- Linux `make verify` on a fresh clone of the integration head: exit 0,
  184 passed, 1 skipped.
- Review findings fixed after the first integration: grant exclusions that
  silently never matched, an audit log or key inside the root, a listener
  left open after a failed start record, a damaged audit tail, and audit
  coverage of SDK-rejected calls.
- Not done, recorded for 0.2: link scrubbing (R8), `openat2`, pinned
  directory anchors for the root and the audit files, cancelling deadlines
  and a concurrency limit, audit records for 404, 405, 413 and parse
  refusals, `fsync` before releasing a result, scope-aware enumeration
  bounds, authenticated cursors.

## Independent review

Reviewer: Codex (OpenAI, another model family), seven read-only sessions, the plan review included
Verdict: accepted

Each review's findings are resolved by the commit named; the rest are
recorded in the Run log as 0.2 work.

- `codex-plan.md`: plan review; its slicing and critical path were adopted.
- `codex-review-view.md` (view slice): grant exclusions that silently fail,
  fixed in 4769602; cache growth and enumeration bounds deferred.
- `edge-codex.md` (edge slice): header truncation, future `iat`, non-finite
  time claims, socket and 100 Continue gaps, fixed in 91621cd and 0ab0186;
  concurrency limit and refusal auditing deferred.
- `resolver-codex.md` (integrated head): exclusion precedence fixed in
  8104641 and pattern validity in 4769602 and d39729d; audit placement in
  b10a1f0; `openat2` and directory anchors deferred.
- `integrate-codex.md` (integration): audit log or key inside the root fixed
  in 3aca124, the open listener in f1a1950, the weak end-to-end assertion in
  fd06ce1; link scrubbing deferred to P2.
- `grants-fix-codex.md` (8104641): POSIX class brackets fixed in d39729d.
- `integration-fixes-codex.md` (4769602, b10a1f0): character classes and
  escaped slashes fixed in f6e5d9b, the damaged audit tail in 875c50c, audit
  of SDK-rejected calls in e209776.

## Outcome

- [x] AC-1: `src/resolver/resolver.test.ts` "PRD-001.R2: denies a symlink in an intermediate component", "PRD-001.R2: denies a folder swapped for a symlink between segments", "PRD-001.R3: denies a symlink as the last component, even to a file inside the root", "PRD-001.R3: denies a file with more than one hard link", "PRD-001.R3: denies a FIFO without blocking", "PRD-001.R3: denies a socket", "PRD-001.R1: walks regular files in path order without following symlinks or entering dot folders"; `src/policy/vault.test.ts` "PRD-001.R4: judges the bytes the resolver opened, denying symlinks", "PRD-001.R46: denies every path with a dot segment" (the test name cites R46; it proves R55).
- [x] AC-2: `src/policy/vault.test.ts` "PRD-001.R3: denies an extension outside config.types, matched case-insensitively", "PRD-001.R3: serves text types as strict UTF-8 text and others as bytes", "PRD-001.R9: passes resolver denials through and denies on any thrown error".
- [x] AC-3: `src/config/config.test.ts` "PRD-001.R9: refuses a file missing a required section", "PRD-001.R9: accepts a non-loopback host only with allowNonLoopback", "PRD-001.R9: refuses a missing root, a missing file and invalid UTF-8", "PRD-001.R19: refuses an audit log or key inside the root, also through a symlinked folder", "PRD-001.R47: the shipped example loads and documents every option"; `src/http/listen.test.ts` describe "PRD-001.R22 listen address".
- [x] AC-4: `src/view/tools.test.ts` "PRD-001.R13: lists servable files and folders holding one, sorted", "PRD-001.R14: literal case-insensitive matches in servable text, sorted by path then line", "PRD-001.R15: returns text, or bytes as base64", "PRD-001.R45: list, search, read and errors are byte-identical"; `src/e2e.test.ts` "lists servable entries only", "reads a note as text, an image as image content and a PDF as a blob".
- [x] AC-5: `src/dryrun/dryrun.test.ts` "PRD-001.R16: lists servable files and counts denials per rule without naming them"; the tool list in `src/server.test.ts` "answers initialize and tools/list with read-only tools" has no dry-run tool.
- [x] AC-6: `src/server.test.ts` "answers initialize and tools/list with read-only tools"; `src/mcp/tools.test.ts` "PRD-001.R17: write tools change data; move and delete are destructive; none is read-only" (read-only side asserted with writes off in "PRD-001.R33: with writes off, no write tool is listed and a write call is refused"). The server declares `capabilities: { tools: {} }` only (`src/mcp/tools.ts`), so it offers no resources, templates or subscriptions.
- [x] AC-7: `src/view/tools.test.ts` "PRD-001.R19: records path for servable, hash and rule for denied, neither for invalid input", "PRD-001.R19: returns no result when the audit append fails", "PRD-001.R19: audits a call refused for invalid arguments, without the arguments"; `src/audit/file-audit.test.ts` "PRD-001.R19: appends one JSON line per record with the contract fields only", "PRD-001.R19: hashes the root id and the rel path with HMAC-SHA256"; `src/cli.ts` appends the `config` and `start` records (R32); the config record has no named test, only the manual smoke run on the Linux test host (config, start, auth lines).
- [x] AC-8: `src/server.test.ts` "answers 403 to an Origin not configured, and audits it", "PRD-001.R25: answers 401 without an assertion, and audits it", "PRD-001.R25: answers 401 to two assertion headers"; `src/auth/access.test.ts` "PRD-001.R27: accepts a valid assertion as issuer plus subject", "PRD-001.R45: rejects %s" (19 cases), "fetches only the team certs URL and refuses redirects"; `src/http/listen.test.ts` describes "PRD-001.R22 listen address" and "PRD-001.R22 Unix socket".
- [x] AC-9: `src/e2e.test.ts` "PRD-001.R30: answers 403 to a caller with no grant, writing one audit line"; `src/view/tools.test.ts` "PRD-001.R30: an identity with no grant is forbidden without touching the vault", "PRD-001.R30: an exclusion wins over every allow, earlier or later, in list, search and read", "PRD-001.R12: a grant never overrides a denial".
- [x] AC-10: `src/config/config.test.ts` "PRD-001.R52: every bound is configurable"; `src/view/tools.test.ts` describe "PRD-001.R52: bounds" (search files, bytes, hit limit, file bytes, response bytes, time); `src/server.test.ts` "PRD-001.R52: refuses a body over bounds.requestBytes with 413".
- [x] AC-11: `README.md` section "What the server reads, stores, logs and sends"; `docs/current/runbooks/deploy-cloudflare.md` sections 1 to 6 (open endpoints and the 401 and resource-metadata check in section 5). Reviewed against the code: the listed reads, writes, log fields and the single outbound call match `src/wiring.ts` and `src/auth/access.ts`.
- [x] AC-12: `src/view/tools.test.ts` "PRD-001.R45: list, search, read and errors are byte-identical"; `src/auth/access.test.ts` "PRD-001.R45: rejects %s"; `src/e2e.test.ts` describe "PRD-001.R45 end to end over a Unix socket"; connector sign-in is manual evidence in `docs/records/verification/release-0.1.0.md`.

Accepted. To move into automated gates: a test asserting the `config` audit record (R32), and a name-to-ID check so a test cited for R55 does not carry R46.
