# Verification — release 0.1.0

**Verifier:** independent agents and Codex; owner for the live connector tests
**Subject:** e439a41
**Date:** 2026-12-16

## Scope

Every P1 requirement of PRD-001 (read path: TASK-001; writes and per-action
permissions: TASK-002) against ADR-001 and ADR-002, and the threat areas of
a vault server behind Cloudflare Access: path escape, grant bypass, denied
files leaking through any surface, audit loss, and write races.

The implementers could see the PRD, the ADRs and the tests they wrote. The
attack tests of TASK-002 were written by a separate agent. The live
connector runs were unavailable to the implementers. Deny policy (R5 to R8, R10, R11, R46, R49,
R51, R56) is P2 and absent; R37 therefore covers the P1 read view only.

## Evidence

Test names are in `src/` and run under `make test`; a test cited for an ID
it does not name is marked.

| Requirement | Evidence | Result | Notes |
| --- | --- | --- | --- |
| R1 | `src/resolver/resolver.test.ts` "PRD-001.R1: opens a regular file beneath the root and returns its bytes", "PRD-001.R1: walks regular files in path order without following symlinks or entering dot folders"; `src/wiring.ts` builds one `LinuxResolver` for every read; the writer reuses its descriptor helpers (`src/resolver/fd.ts`) | pass | |
| R2 | `src/resolver/resolver.test.ts` "PRD-001.R2: denies a symlink in an intermediate component", "PRD-001.R2: denies a folder swapped for a symlink between segments", "PRD-001.R2: rejects a path that is not NFC"; `src/policy/vault.test.ts` "PRD-001.R2: treats an invalid path as outside the root" | pass | residual: the nlink and read-back checks are separate observations; `openat2` is P2 |
| R3 | `src/resolver/resolver.test.ts` symlink, hard link, FIFO and socket tests named "PRD-001.R3: ..."; `src/policy/vault.test.ts` "PRD-001.R3: denies an extension outside config.types, matched case-insensitively", "PRD-001.R3: serves text types as strict UTF-8 text and others as bytes"; `src/config/config.test.ts` "PRD-001.R3: types replace the default allowlist" | pass | |
| R4 | `src/policy/vault.test.ts` "PRD-001.R4: judges the bytes the resolver opened, denying symlinks" | pass | |
| R9 | `src/policy/vault.test.ts` "PRD-001.R9: passes resolver denials through and denies on any thrown error"; `src/config/config.test.ts` "PRD-001.R9: refuses a file missing a required section", "PRD-001.R9: refuses a missing root, a missing file and invalid UTF-8" | pass | |
| R13 | `src/view/tools.test.ts` "PRD-001.R13: lists servable files and folders holding one, sorted", "PRD-001.R13: a missing folder, a file and a folder with nothing servable are not found" | pass | |
| R14 | `src/view/tools.test.ts` "PRD-001.R14: literal case-insensitive matches in servable text, sorted by path then line", "PRD-001.R14: honors limit, defaulting to 50, and cuts snippets to 200 characters"; `src/e2e.test.ts` "searches text files only, never the dot folder, an unknown type, an image or a PDF" | pass | |
| R15 | `src/view/tools.test.ts` "PRD-001.R15: returns text, or bytes as base64"; `src/e2e.test.ts` "reads a note as text, an image as image content and a PDF as a blob" | pass | |
| R16 | `src/dryrun/dryrun.test.ts` "PRD-001.R16: lists servable files and counts denials per rule without naming them" | pass | no MCP tool: tool list in `src/server.test.ts` "answers initialize and tools/list with read-only tools" |
| R17 | `src/server.test.ts` "answers initialize and tools/list with read-only tools"; `src/mcp/tools.test.ts` "PRD-001.R17: write tools change data; move and delete are destructive; none is read-only" | pass | server declares only `tools` capability |
| R19 | `src/view/tools.test.ts` "PRD-001.R19: records path for servable, hash and rule for denied, neither for invalid input", "PRD-001.R19: returns no result when the audit append fails"; `src/audit/file-audit.test.ts` describe "PRD-001.R19: audit log" (append, interleave, mode, hard link, symlink, short write, damaged tail) and "PRD-001.R19: path hash key" | pass | |
| R20 | `src/audit/file-audit.test.ts` "PRD-001.R19: appends one JSON line per record with the contract fields only"; `src/view/tools.test.ts` "PRD-001.R19: audits a call refused for invalid arguments, without the arguments"; `src/view/write-view.test.ts` "PRD-001.R19: every write is audited with path, target, bytes and outcome, never content"; tool list in `src/server.test.ts` has no audit tool | pass | no test is named for R20; the four tests above prove it |
| R21 | `README.md` section "What the server reads, stores, logs and sends", read against `src/wiring.ts` and `src/auth/access.ts` | pass | document review |
| R22 | `src/http/listen.test.ts` describes "PRD-001.R22 listen address" and "PRD-001.R22 Unix socket"; `src/server.test.ts` "refuses a non-loopback host unless explicitly allowed", "answers 403 to an Origin not configured, and audits it" | pass | |
| R23 | `docs/current/runbooks/deploy-cloudflare.md` section 5; live: the owner signed Claude in through Cloudflare Access managed OAuth to the deployed endpoint | pass | manual |
| R24 | `docs/current/runbooks/deploy-cloudflare.md` section 5 "Verify before connecting a client" (curl for 401 and `WWW-Authenticate`, then the resource metadata whose `resource` equals the endpoint); live: the connector sign-in used that discovery | pass | manual; the curl output was not archived |
| R25 | `src/server.test.ts` "PRD-001.R25: answers 401 without an assertion, and audits it", "PRD-001.R25: answers 401 to two assertion headers", "PRD-001.R25: sees a duplicate assertion past 2000 other headers"; `src/auth/access.test.ts` describe "PRD-001.R25 Cloudflare Access assertion validation" | pass | |
| R27 | `src/auth/access.test.ts` "PRD-001.R27: accepts a valid assertion as issuer plus subject" | pass | |
| R29 | `src/auth/access.test.ts` describe "PRD-001.R29 key fetch": "fetches only the team certs URL and refuses redirects", "fails closed when the keys cannot be fetched" | pass | |
| R30 | `src/server.test.ts` and `src/e2e.test.ts` "PRD-001.R30: answers 403 to a caller with no grant ..."; `src/view/tools.test.ts` describe "PRD-001.R30: per-identity grants" | pass | |
| R32 | `src/cli.ts` appends the `config` and `start` records; `src/cli.test.ts` "closes the listener, the view and the audit when the start record fails" covers the failure path; smoke run on the Linux test host wrote config, start and auth lines | pass | manual for the config record; no test asserts it |
| R33 | `src/mcp/tools.test.ts` "PRD-001.R33: with writes off, no write tool is listed and a write call is refused"; `src/wiring.test.ts` "PRD-001.R33: writes: %s offers write tools: %s"; `src/config/config.test.ts` "PRD-001.R33: writes are off unless set to true" | pass | |
| R34 | `src/write/writer.test.ts` "PRD-001.R34: create refuses, unchanged, when anything exists at the path"; `src/view/write-view.test.ts` "PRD-001.R34: create writes a new text file and refuses, unchanged, when anything exists there"; `README.md` section "Writes" states the existence signal | pass | |
| R35 | `src/view/write-view.test.ts` "PRD-001.R35, R36, R57: edit replaces, replaces one passage or appends, at the caller's revision" | pass | |
| R36 | `src/write/writer.test.ts` "PRD-001.R36: update replaces the bytes only at the caller's revision, keeping the file's mode"; `src/write/writer.attack.test.ts` "PRD-001.R36: a stale or malformed revision refuses every edit mode before the change runs, nothing changed" | pass | |
| R37 | `src/view/write-view.test.ts` "PRD-001.R37: writes keep the read view: hidden segments, types, size bound, links and special files"; `src/write/writer.test.ts` "PRD-001.R37: symlinks, hard links and special files at any segment or target are refused, unchanged" | pass | deny-rule markers (name, frontmatter, tag) do not exist before P2 |
| R38 | `src/write/writer.attack.test.ts` "PRD-001.R38: two deletes of the same path at the same instant are both kept and each can be restored"; `src/write/writer.test.ts` "PRD-001.R58: move refuses, both paths unchanged, when anything exists at the target" | pass | the tool list has no tool that removes content |
| R44 | `docs/current/runbooks/deploy-cloudflare.md` sections 1 to 6 (Unix-socket tunnel, Access managed OAuth, connector setup, `example.com`); live: the owner's connector sign-in and file listing against the deployed endpoint | pass | document review and manual |
| R45 | `src/view/tools.test.ts` "PRD-001.R45: list, search, read and errors are byte-identical"; `src/auth/access.test.ts` "PRD-001.R45: rejects %s" (19 cases); `src/e2e.test.ts` describe "PRD-001.R45 end to end over a Unix socket"; live connector runs under Manual evidence | pass | |
| R47 | `src/config/config.test.ts` "PRD-001.R47: loads a minimal YAML file with default bounds and types", "PRD-001.R47: the shipped example loads and documents every option" | pass | |
| R52 | `src/config/config.test.ts` "PRD-001.R52: every bound is configurable"; `src/view/tools.test.ts` describe "PRD-001.R52: bounds"; `src/server.test.ts` "PRD-001.R52: refuses a body over bounds.requestBytes with 413", "PRD-001.R52: refuses a chunked body over the cap without Content-Length"; `src/resolver/resolver.test.ts` "PRD-001.R52: denies a file larger than maxBytes and serves one at the limit" | pass | |
| R55 | `src/policy/vault.test.ts` "PRD-001.R46: denies every path with a dot segment"; `src/resolver/resolver.test.ts` "PRD-001.R1: walks regular files in path order without following symlinks or entering dot folders"; `src/e2e.test.ts` "answers the same not found for a dot folder file, an unknown type and a missing file" | pass | the first test is named for R46 but proves R55 |
| R57 | `src/view/write-view.test.ts` "PRD-001.R36, R57: edit refuses, unchanged, on a stale revision, zero or several occurrences, or not one mode"; `src/write/writer.attack.test.ts` "PRD-001.R57: another writer's change during every edit mode refuses with a conflict, keeping their bytes" | pass | |
| R58 | `src/view/write-view.test.ts` "PRD-001.R58: move moves a file or folder where nothing exists, and refuses, both unchanged, onto anything"; `src/write/writer.attack.test.ts` "PRD-001.R58: a target that appears after the writer's own existence check is still never replaced"; strace on the Linux test host showed `renameat2(..., RENAME_NOREPLACE) = -1 EEXIST` (`src/write/writer.test.ts` "ADR-002: mv --update=none-fail refuses with renameat2(RENAME_NOREPLACE)") | pass | |
| R59 | `src/view/write-view.test.ts` "PRD-001.R59: delete moves a file or folder into .trash/<UTC time>-<random>/<path> and never removes content"; `src/write/writer.attack.test.ts` "PRD-001.R59: deleting a nested folder lands it intact in .trash, same inodes, and removes the source" | pass | live: delete landed under `.trash/` |
| R60 | `src/view/write-view.test.ts` "PRD-001.R60: an action needs a grant listing it or *, covering every touched path; exclusions win", "PRD-001.R60: a folder a create or move would make must be inside the same grant; refused, nothing is made"; `src/view/grants.test.ts` "PRD-001.R60: ..." (3 tests); `src/config/config.test.ts` "PRD-001.R60: ..." (2 tests); `src/auth/access.test.ts` "PRD-001.R60: carries the token's email claim for email grants" | pass | |

## Adversarial checks

- Attack tests for the writer (`src/write/writer.attack.test.ts`, written by
  an independent agent): symlinks at every walked segment and at the target,
  `.trash` as a symlink or file, moves onto symlinks, folders and hard links,
  targets created after the existence check, FIFOs and sockets, stale or
  malformed revisions, concurrent changes before the recheck, parent folders
  swapped mid-update, nested folder delete, simultaneous deletes, invalid
  paths at both ends of a move. 20 passed, 3 found real defects (an empty
  target folder left after a refused move, an untyped error and a leftover
  trash folder when a delete's source vanished); all three were fixed in
  9d91378 and their tests now pass unweakened. A bind-mount test is skipped
  because the test host refuses unprivileged user namespaces.
- Codex writer review (08b8b12, 3ebe1d2): three high findings (held folder
  relocation, replaced move source, `mv` copy fallback), fixed in 9d91378;
  ancestor `fsync` of new folders deferred.
- Codex wiring review (e1f5b4b): parent folders outside the grant check,
  media-type change on move, writes after an audit failure, unaudited schema
  rejections; fixed in 101c196 and e209776. The delete result keeps the trash
  path by design.
- Codex review of the grant matcher and audit (4769602, b10a1f0): silent
  never-match exclusions and a damaged audit tail; fixed in f6e5d9b and
  875c50c.
- Paired-vault leak test (R45): list, search, read and error output are
  byte-identical between two vaults differing only in denied files.
- Authentication negatives: missing, duplicate, wrong audience, wrong issuer
  (also trailing slash), expired, future `nbf` or `iat`, missing `exp`, `iat`
  or `sub`, empty or blank `sub`, other key with the same key id, unknown key
  id, `alg` none and HS256, garbage.

## Findings

- Deferred to 0.2, none blocking: link scrubbing (R8), `openat2` and pinned
  directory anchors for the root and audit files, a concurrency limit and
  cancelling deadlines, audit records for 404, 405, 413 and parse refusals,
  `fsync` before a result is released, ancestor `fsync` for new folders.
- Test naming: R55 is proven by a test named for R46; the `config` audit
  record has no test (R32). Both are recorded in the TASK-001 outcome.
- `scripts/test_agentic_gates.py` fails on macOS (known); the Linux run is
  the gate.

## Manual evidence

- The owner connected Claude through Cloudflare Access managed OAuth to the
  deployed endpoint, and listed and read files.
- ChatGPT connected through the same Access application and listed files.
- Claude and then ChatGPT each ran create, read, append, replace, move and
  delete on a test note against the deployed build e439a41; every step
  succeeded, each call was audited, revisions matched the SHA-256 of the
  content, and each delete landed under its own `.trash/<UTC time>-<random>/`
  folder.

## Full gate

`make verify` exit 0 on Linux from a fresh clone of e439a41.

## Disposition

accepted. Tasks: TASK-001 and TASK-002 (`docs/records/tasks/`).
