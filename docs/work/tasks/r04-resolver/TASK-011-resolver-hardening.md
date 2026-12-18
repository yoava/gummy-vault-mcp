---
status: planned
release: r04-resolver
number: 011
size: L
prd: PRD-001.R1, R2, R4, R9, R10, R34, R36, R38, R55, R58, R59, R60, R63
---

# TASK-011 — Resolver hardening

## Spec

Implements DES-003 (`docs/work/design/DES-003-resolver-hardening.md`)
under ADR-007 (`docs/work/adr/ADR-007-resolver-hardening.md`, proposed),
ADR-001, ADR-002 and ADR-003: one anchor module and one pinned root, mount
checks on reads (A5), the git-crypt mention walk on the resolver (A8),
ancestor `fsync` (TASK-002 W5), staged folder moves and deletes (A1), a
re-check after every commit, exchange-based updates, and listed mounted
folders (DES-003 item 5, W28 option C). Slices S4 to S7 wait for ADR-007's
acceptance; S6 and S7 also wait for the owner's typed W28 confirmation
(W48), and S7 for the R59 change (W55). S1 to S3 implement R1, R2 and
ADR-002 as accepted: with no `mounts` key, S1's expected mount is the
root's everywhere, so it refuses every mount on reads as ADR-002 already
does on writes.

Acceptance (each test fails on today's tree; races run inside a hook at
the raced step, never on timing):

- AC-1: The wiring pins the root once; the resolver, the writer and the
  fact store use that descriptor. Test: a hook after the pin renames the
  root path away and puts another folder there; a read, a create and a
  coverage probe all act on the pinned tree, and the other folder stays
  empty (R1, R2).
- AC-2: The resolver refuses a folder or file not on its expected mount
  (the root's until S6): `openStatus` answers `special` (a caller sees
  missing, R10), and `entries` reports such a folder as special without
  entering it. Tests inject the anchor's `mountOf` for one folder and for
  one leaf; the real `fdinfo` parse keeps its test on fixed text. `npm run bench` on the TASK-003 host: warm list and
  search p95 stay under 1 s and within 10% of the TASK-003 record,
  recorded in `docs/records/verification/TASK-011-bench.md` (R2, R9).
- AC-3: With no repository, the git-crypt mention walk lists and reads
  only through the resolver. Test: an `afterList` hook replaces a listed
  folder with a symlink to an outside folder whose `.gitattributes` names
  git-crypt; the probe reports no mention and `fsCallsDuring` records no
  outside path. A `.gitattributes` over 1 MiB still counts as a mention;
  dot folders stay skipped (R1, R2).
- AC-4: Every folder a create, move or delete made is `fsync`ed, then its
  parent, deepest first, before the result returns. Test: a `syncOf` hook
  records each synced folder's kernel path; `create a/b/c.md` with `a` and
  `b` new records `a/b`, `a`, root after the link; a move into a new
  target folder and a delete that makes `.trash` record theirs; a failing
  sync answers committed with `cleanupFailed` (R34, ADR-002).
- AC-5: A folder move or delete is staged in its per-call trash folder,
  re-inspected and re-approved there, then published or undone (ADR-007).
  Tests with an `afterInspect` hook writing `inbox/hr/salary.md`:
  - an `approve` refusing `hr/salary.md` makes the move answer
    `conflict`; `inbox` with the new file is back at its path; no target,
    no stamp folder left;
  - an allowing `approve` is called twice, the second `Touched` lists the
    file, and the move succeeds with it;
  - a file whose stat key is unchanged and not racy is read once;
  - `delete` behaves the same, the late file staying with its folder;
  - with an `afterStage` hook remaking `inbox` and a refusing `approve`,
    the folder stays in `.trash` and the answer is `conflict` with its
    trash path;
  - a `checkpoint` that throws during the second pass undoes the move.
  `write-view`, the MCP tool and the audit record carry `conflict` for
  move and delete (R58, R59, R60, R63, R38).
- AC-6: After each commit the writer re-checks every held folder; a
  moved one undoes the commit and answers `conflict`. Tests with an
  `afterPublish` or `afterLink` hook renaming the held folder outside the
  root: a create leaves no file there; a move publish puts the folder
  back in its trash stamp, never leaving it outside; an update swaps back
  (R2, R34, R58).
- AC-7: `update` swaps with `mv --exchange`, checks the displaced inode
  and revision, and unlinks it only on a match. Tests: a `beforeCommit`
  hook writing another version after the re-check makes the update answer
  `conflict`, the target keeps that version and no `.gvm-` name is left;
  where `strace` is installed, the call is `renameat2` with
  `RENAME_EXCHANGE`; startup refuses an `mv` candidate without
  `--exchange` (R36, R57).
- AC-8: README states `conflict` from move and delete and where a staged
  folder is after a crash (the trash of its mount); `docs/current/plan.md`
  drops the "Resolver hardening" item and records the `--prev-config`
  race, ADR-001's out-and-back read race and the unique mount ID (addon)
  where they stay open.

Listed mounts (S6, S7; all tests unprivileged: they inject the anchor's
`mountOf`, `mountInfoOf` and `statfsOf` on ordinary temporary folders):

- AC-9: `mounts` shape. Load, `diff`, `explain`, `dry-run` and start
  refuse, naming the entry: a non-list, a non-string, an absolute path,
  `.` or `..`, an invalid or non-NFC segment, a dot segment, the empty
  path, a duplicate after NFC or case folding, more than 32 entries.
  Absent means `[]`. Test: table cases in `src/config/config.test.ts`
  (R9).
- AC-10: `diff` and the accepted state. An added entry prints
  `mount-added` and needs `ack`; a removed one prints nothing; an
  accepted state without `mounts` reads as `[]`. Tests:
  `src/policy/diff.test.ts`, `src/config/accepted.test.ts` (ADR-003
  change safety).
- AC-11: Start state. Each entry is probed on the held root, outer first:
  ready, or closed as `absent`, `not-a-folder`, `not-a-mount` (same mount
  ID as the parent, or `mountinfo` parent ID not the parent's),
  `under-unlisted`, `aliases` (same device and nested `mountinfo` root as
  the vault's or another entry's), `type-refused` (WSL allowlist). A
  closed entry prints one warning, writes one `start` audit line with the
  listed path and reason, and the server still starts; `explain` prints
  the state of the path's entry and `dry-run` every entry's. Tests: one
  case per state in `src/resolver/anchor.test.ts`; `src/cli.test.ts` for
  the warning, the audit line and `explain` (R9, R10).
- AC-12: Reads. At and below a ready entry, files are served under the
  rules; a nested unlisted mount ID, a bind-mounted leaf, a listed folder
  whose mount ID or `(dev, ino)` changed after start (the hook changes the
  injected values between two requests), and anything below a closed
  entry read as `special`, the walk not entering, audit reasons
  `unlisted-mount`, `mount-changed`, `mount-closed`; a changed entry stays
  closed when its first values return. `fsCallsDuring` records no open
  below a closed entry. Tests: `src/resolver/resolver.test.ts` (R2, R10).
- AC-13: Writes stay on one mount. Inside a ready ext4-typed entry,
  create, update and move succeed and each temporary file's kernel path
  is in the target's folder; delete lands in
  `<entry>/.trash/<stamp>/<path below the entry>` and answers that path
  from the root; a staged folder move (AC-5) stages there; made folders
  are synced up to the entry (AC-4). Tests: `src/write/writer.test.ts`
  (R34, R36, R58, R59 as changed).
- AC-14: Refusals. A move between the root and an entry or between two
  entries, a move or delete of an entry's folder, and a move or delete of
  a folder holding an entry answer `invalid`, reason `cross-mount`, with
  nothing changed and no stamp folder left; a write into an entry typed
  FUSE (0x65735546) answers `invalid`, reason `read-only-mount`; a create
  under an absent entry makes no folder. The write view, the MCP tool
  text and the audit record carry both reasons. Tests:
  `src/write/writer.attack.test.ts`, `src/view/write-view.test.ts`,
  `src/mcp/tools.test.ts` (R38, R58, R60).
- AC-15: Privileged evidence, one run on an Ubuntu host with `sudo` (the
  owner, W57), recorded in `docs/records/verification/TASK-011-mounts.md`
  with kernel, coreutils and commands: in a scratch vault in a temporary
  folder, a tmpfs on `shared` (listed), a loop ext4 on `shared/deep`
  (unlisted) and a bind-mounted file. `src/resolver/mounts.privileged.test.ts`,
  skipped unless `GVM_PRIVILEGED_VAULT` names that vault, shows: `shared`
  ready and served; `shared/deep` and the bound file refused; `strace -f
  -e trace=renameat2,link` shows `RENAME_NOREPLACE` and `RENAME_EXCHANGE`
  succeeding inside `shared`; a move from the root into `shared` answers
  `cross-mount`; after `umount -l shared` a read below it answers missing
  and a create makes nothing; after remounting, it stays closed until a
  restart. The run tears down every mount and the scratch vault and
  lists `findmnt` before and after.

## Scope

Expected files:

- `src/resolver/anchor.ts`, `src/resolver/anchor.test.ts` (new); `src/resolver/fd.ts`,
  `src/resolver/resolver.ts`, `src/resolver/resolver.test.ts`,
  `src/resolver/testing.ts` (AC-1, AC-2).
- `src/wiring.ts`, `src/wiring.test.ts` (AC-1).
- `src/policy/facts.ts`, `src/policy/facts.test.ts` (AC-1, AC-3).
- `src/write/writer.ts`, `src/write/writer.test.ts`,
  `src/write/writer.attack.test.ts` (AC-1, AC-4 to AC-7).
- `src/view/write-view.ts` and its tests, `src/mcp/tools.ts`,
  `src/mcp/tools.test.ts` (AC-5 `conflict`).
- `README.md`, `docs/current/plan.md`,
  `docs/records/verification/TASK-011-bench.md` (AC-2, AC-8).
- `src/contracts.ts`, `src/config/config.ts`, `src/config/config.test.ts`,
  `src/config/accepted.ts`, `src/config/accepted.test.ts`,
  `src/policy/diff.ts`, `src/policy/diff.test.ts`, `src/cli.ts`,
  `src/cli.test.ts`, `src/dryrun/dryrun.ts`, `src/policy/explain.ts`
  and their tests (AC-9 to AC-11).
- `src/resolver/mounts.privileged.test.ts` (new),
  `docs/records/verification/TASK-011-mounts.md` (AC-15).

Negative scope:

- No native addon, `node:ffi`, `openat2` or `renameat2` call (ADR-007;
  ADR-004 revision).
- No change to `--prev-config`, configuration or audit file placement
  (plan backlog item 1, TASK-005).
- No copy across mounts, no re-accepting a changed mount while serving,
  no per-entry options beyond the path, no unique mount ID (`statx`,
  addon).
- No CI workflow change (protected); AC-15 is an owner run.
- PRD-001.R59's text changes in its own CHG, not in a slice.
- Git still runs by the root path (ADR-004 Breaks 7).
- File-source moves keep today's inode check plus AC-6's re-check; no
  staging for them.
- macOS and Windows: unchanged refusal.
- ADR-001 and ADR-002 lines are rewritten in the owner's ADR-007
  acceptance commit, not in a slice; no edit to protected paths.

## Plan

- Order: S1, then S2 and S3 in either order; S4 and S5 after ADR-007 is
  accepted, S4 first (both change `#rename`); S6 after S1 and W48, S7
  after S6, S4 and W55. S4 puts the trash location in one function
  (`trashOf(rel)`, the root's `.trash` until S7), so S7 changes one
  place.
- Each slice: fail-first tests through new hooks (`afterList`,
  `afterInspect`, `afterStage`, `afterPublish`, `afterExchange`,
  `syncOf`; existing `afterLink`, `beforeCommit`, `mountOf`); then the
  change; `make test` for the slice's files; `make verify` once on the
  slice's final tree (Ubuntu CI authoritative, AGENTS.md section 11).
- S1 moves `#where`, `#stillHeld`, `#sameMount` and `#openFolders` from
  the writer into `anchor.ts` (design rule 2); the resolver's
  `openFolder` and leaf open call its mount check.
- S2 replaces `gitCryptMention`'s `readdir`/`open` by path with
  `resolver.entries(rel => basename is .gitattributes)` and
  `resolver.openStatus(rel, 1 MiB)`.
- S4 reuses `#inspect` for the second pass, keyed by stat; S5 adds
  `--exchange` to `findMv`'s probe.
- S6 adds `mountInfoOf` (parse `/proc/self/mountinfo`, fields 1 to 4 and
  9) and the entry probe to `anchor.ts`, reuses `segmentsOf` and the
  WSL `rootType` check, and replaces the root mount ID by `expected
  mount of a path`. S7 changes `trashOf`, adds the two refusals and the
  write type check, and has `#openFolders` refuse to make a listed
  folder.
- Risks: `fdinfo` cost on search (AC-2 bench gates it); `mv --exchange`
  error texts differ by coreutils version (match on exit status and the
  re-read, not on text, except the existing "not replacing"); `mountinfo`
  escapes spaces in paths (inferred), so the probe matches by mount ID
  and parent ID, never by the mount point text.
- Rejected: an addon now, `node:ffi`, keeping today's code; refusing
  every mount; serving any mount by path (ADR-007).
- Review: another model family per slice, security-focused for S1, S4,
  S5, S6 and S7.

## Slices

No tracker, so `S1` to `S5` are plan labels; each slice's commit carries
`Task: 011`. The last to land closes this task.

| Key | Scope | Status |
| --- | --- | --- |
| S1 anchors | `fix(resolver)`: AC-1, AC-2; `anchor.ts` (expected mount: the root's), resolver, writer, wiring, facts root, bench record | planned |
| S2 attributes | `fix(policy)`: AC-3; `facts.ts` | planned |
| S3 durability | `fix(write)`: AC-4; `writer.ts` | planned |
| S4 staged moves | `fix(write)`: AC-5; writer, write view, tools, README | planned (after ADR-007) |
| S5 commit binding | `fix(write)`: AC-6, AC-7, AC-8; writer, README, plan | planned (after ADR-007) |
| S6 listed mounts, reads | `feat(config)`: AC-9 to AC-12; config, accepted state, diff, anchor, resolver, cli, dry run, explain, README | planned (after ADR-007 and W48) |
| S7 listed mounts, writes | `feat(write)`: AC-13 to AC-15; writer, write view, tools, README, mounts record | planned (after S4, S6 and W55) |

## Run log

## Independent review

Pending

## Outcome

Pending
