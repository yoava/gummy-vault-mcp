---
status: active
release: r05-path-bounds
number: 026
size: M
prd: PRD-001.R10
---

# TASK-026 — Bound path segments and depth; make write probes answer like missing

## Spec

A Claude-only security review of 0.4.0 (entry paths) found that `move` and
`delete` tell a hidden folder from a missing one (F1), that a deep folder
chain makes every `list` and `search` time out (F2), that a moved chain past
`PATH_MAX` turns off content writes in a vault outside git (F3), that the
entry bound of a folder move or delete gives the exact hidden-entry count
(F4), that mv's message is matched where a file name can reach (I1), and that
an error's audit record carries no path hash (I2). Governing: PRD-001 R10
(every unavailable reason answers the same), R19 (audit), R52 (bounds);
ADR-002 (writes through held descriptors, refusals leave the vault
unchanged).

- AC-1 (F1, I2): `move`/`delete` answers for a hidden folder and a missing
  one are byte-equal, including a 300-byte segment and a move target under a
  hidden folder. `validSegment` refuses a segment over 255 UTF-8 bytes (read
  and write sides); the folder and dot-segment rules run on `from` and `to`
  before the writer touches the filesystem; before the policy has allowed,
  any non-limit failure in the writer answers as missing, audited with the
  hashed path; every thrown error's audit record carries the path hash.
- AC-2 (F2): a request path deeper than 32 segments is refused; the vault
  walk treats a deeper on-disk folder as special, walks with an explicit
  stack, holds at most 32 folders open; a 1900-level fixture walks fast.
- AC-3 (F3): every path a write makes or moves (each entry of a moved
  folder, a delete's `.trash/` path) keeps
  `len(root) + 1 + len(rel) + len("/.gitattributes")` within 4095 bytes, else
  refused like an over-long path; a path a create or move makes also keeps
  the 33 bytes a delete adds (`.trash/<stamp>/`), so it stays deletable; the
  git-crypt mention scan skips a folder answering `ENAMETOOLONG`.
- AC-4 (F4): past the entry bound a folder move or delete answers "not
  found"; the README's write-refusal disclosures match.
- AC-5 (I1): mv's message is read only after the program name and after its
  last `': '`, so a caller's file name cannot change the mapped answer.

## Scope

Files: `src/view/path.ts`, `src/resolver/fd.ts`, `src/resolver/resolver.ts`,
`src/write/writer.ts`, `src/view/write-view.ts`, `src/view/tools.ts`,
`src/policy/facts.ts`, their tests, a new `src/view/write-bounds.test.ts`,
README, CHANGELOG, ADR-002, `docs/current/plan.md`.

Not in scope: I3 (TASK-025); new configuration keys; walk cancellation and
timing signals (backlog item 6).

## Plan

- Depth: `MAX_DEPTH = 32` in `parseRel` (the brief allowed up to 64; the
  more restrictive value the review proposed). `parsePath` keeps the old
  rule for paths the server makes but never serves (a delete's `.trash/`
  path, two segments deeper), used by the fact store's path checks. The
  4096-byte path bound is measured after NFC, as the 255-byte segment
  bound already was.
- Walk: `heldEntries` iterates an explicit stack of listed folders and takes
  the root-relative prefix of its start (`under`), so a writer walk of a
  source folder applies the same root-relative bound; one generator layer
  per entry instead of one per level.
- Writer: `#bounded` refuses `outside-root` after the inspection, before any
  target open; trash paths get the byte bound at any depth.
- Trash prefix (review M1): a trash path is exempt from the depth bound
  and 33 bytes longer than its source, so a note created within 33 bytes
  of the byte bound could not be deleted. Chosen: the served bound
  reserves `TRASH_PREFIX_BYTES = 33`, so a create or move makes at most
  `4046 - len(root)` bytes and its trash path never binds; the stamp is
  built by one helper whose 25-byte length a test asserts. Rejected:
  exempting trash paths from the byte bound, which would let a delete make
  a path past `PATH_MAX`, the state F3 removed. A note made outside the server,
  or before this release, within 33 bytes of the limit stays undeletable
  through the server (README).
- Guard on create and edit: `guarded` covers create and edit before the
  judge, not only move and delete, so every pre-approval failure answers
  alike.
- Crypt-guard failure during approval now answers "not found", audited as
  `error`; TASK-020 AC-5 and TASK-022 AC-3 assertions changed to match.
- Read failures carry path hashes in their audit records (I2 extended to
  reads).
- mv's message: a name holding `'` and no `"` is double-quoted by GNU mv,
  so either closing quote before ": No such file or directory" maps to
  missing (review L3).
- View: `guarded` maps a writer error before the policy's allow (create,
  edit before its judge, move, delete) to "not found", audited as `error`
  with the path hashes; `walkRefused` maps the entry bound to "not found",
  audited as `file-limit`.
- F4 options weighed: "not found" only when an entry inside the walked window
  is hidden lets a caller that names its notes to sort first learn where
  hidden names sort (a name oracle); counting only visible entries leaves the
  walk unbounded by hidden ones. Chosen: "not found" for every caller past
  the bound.
- Verification: the brief's gate (tsc, eslint, vitest whole suite once,
  `make docs`, `git diff --check`); Linux-only suites run on the
  orchestrator's Linux host.

## Run log

- Linux-only suites (writer, resolver, write view) are written but skip on
  the macOS development host; macOS-runnable tests cover the view's mapping
  with a fake writer and the fact store's scan past `PATH_MAX`.
- Review fixes (M1, L1-L4, N1, N2): the writer bound, the view-level
  create-then-delete at depth 32 and at the byte bound, and the resolver
  fixture are Linux-only; the NFC bound, trash stamp and mv message tests
  run on macOS. Not done: N3's descriptor-release test and N5.
- The first Linux run failed two tests: the PATH_MAX chain, as dash's
  logical `cd` fails past PATH_MAX (now `cd -P`), and a checkpoint count
  that still counted the dot-folder move refused before the writer.

## Independent review

Tier 1: changes requested (M1, L1-L4, N1-N5); fixed in the follow-up
commit except N3's descriptor test and N5. Linux gate pending.

## Outcome

Pending
