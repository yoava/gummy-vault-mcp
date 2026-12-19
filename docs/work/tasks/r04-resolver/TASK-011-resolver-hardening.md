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
ADR-001, ADR-002 and ADR-003: one anchor module and one pinned root with
uniform refusal after root replacement, mount checks on reads (A5), the
git-crypt mention walk on the resolver (A8), `fsync` of every changed
folder (TASK-002 W5), staged folder moves and deletes compared with their
first pass (A1), a re-check after every commit with provable undo,
exchange-based updates, writes only on file systems with native
no-replace, and listed mounted folders (DES-003 item 5, W28 option C).
Slices S4 to S7 wait for ADR-007's acceptance; S4 also for the R60
change (W75); S5's AC-16 for W70 and W76; S6 and S7 for the owner's typed
W28 confirmation (W48) and W71, S6's slots for W77; S7 for the R59
change (W55). S1 to S3 implement R1, R2 and ADR-002 as
accepted: with no `mounts` key, S1's expected mount is the root's
everywhere, so it refuses every mount on reads as ADR-002 already does on
writes.

Acceptance (each test fails on today's tree; races run inside a hook at
the raced step, never on timing; hooks prove the order of states, not the
absence of a race inside one system call, nor survival of a power cut):

- AC-1: The wiring pins the root once; the resolver, the writer and the
  fact store use that descriptor. Tests: (a) two pins at start are
  impossible: `openRoot` runs once per start (spy); (b) a hook after the
  pin renames the root path away and puts another folder there: a read
  answers `outside-root`, a create answers `missing`, and a real `git`
  coverage probe in a scratch repository whose replacement tree carries
  a `.gitattributes` naming git-crypt answers unknown and is not cached;
  the other folder stays empty; (c) warm: a probe fills the cache, the
  root is then swapped, and the next probe for the same paths (no git
  run, spy) answers unknown and empties the cache; (d) an injected
  `mountOf` giving the root path a new mount ID with the same
  `(dev, ino)` (a bind over the root) makes a read, a create and a warm
  and a cold probe refuse as in (b) (R1, R2, R9).
- AC-2: The resolver refuses a folder or file not on its expected mount
  (the root's until S6): `openStatus` answers `special` (a caller sees
  missing, R10), and `entries` reports such a folder as special without
  entering it. Tests inject the anchor's `mountOf` for one folder and for
  one leaf; the real `fdinfo` parse keeps its test on fixed text. A path
  that the request's injected `mountinfo` text lists as a mount point is
  refused the same way, and `fsCallsDuring` records no open of it. Kernel
  behavior is proven by AC-15. `npm run bench` on the TASK-003 host: warm
  list and search p95 stay under 1 s and within 10% of the TASK-003
  record, recorded in `docs/records/verification/TASK-011-bench.md` (R2,
  R9).
- AC-3: With no repository, the git-crypt mention walk lists and reads
  only through the resolver. Tests: an `afterList` hook replaces a listed
  folder with a symlink to an outside folder whose `.gitattributes` names
  git-crypt: the probe reports no mention (the outcome) and
  `fsCallsDuring` records no outside path; a `.gitattributes` that is a
  folder, a FIFO, a two-link file, over 1 MiB, or changed while read (a
  hook) counts as a mention; one removed before its open marks the probe
  racy; dot folders stay skipped (R1, R2, R9).
- AC-4: After each commit every folder whose entries changed is synced,
  deepest first, per DES-003 item 4's table. Tests: a `syncOf` hook wraps
  the real `FileHandle.sync` and records each folder's kernel path:
  `create a/b/c.md` with `a` and `b` new records `a/b`, `a`, root; a
  move into a new target folder records both rename parents and the made
  chain; a delete that makes `.trash` records the source's parent and the
  stamp chain; an undo records both parents; a failing sync on the first,
  a middle and the last folder answers committed with `cleanupFailed`
  and still syncs the rest (R34, ADR-002).
- AC-5: A folder move or delete is staged, compared with its first pass,
  swept, then published or undone; a file move compares its stat key
  (ADR-007). Tests through the real write view and policy (no stub
  `approve`):
  - an `afterInspect` hook writes `inbox/hr/salary.md`: the move answers
    `conflict`, `inbox` with the file is back at its path, no target, no
    stamp folder; a retry is refused by the path rule;
  - an `afterStage` hook adds a file through a descriptor held on the
    staged folder: `conflict`, undone;
  - an `afterVerify` hook rewrites an already compared file: the sweep
    answers `conflict`;
  - a racy file the policy read, rewritten with the same stat key: its
    revision differs, `conflict`;
  - a `.gitattributes` inside the source rewritten between the passes:
    `conflict`; coverage is asked once, before the stage (spy on the fact
    store), never at staged names;
  - an `afterVerify` hook writing a `.gitattributes` in the target's
    parent, and one rewriting git's `info/attributes` in a scratch
    repository: the sweep answers `conflict`, the folder back at its
    source; the same for a file move;
  - an `afterVerify` hook adding a new name through a descriptor held on
    a staged subfolder: the sweep's listing answers `conflict`;
  - an `afterSweep` hook (after the sweep, before the publish) changing
    an entry through a held descriptor: the move publishes (the residual
    the design states, asserted so a later change to it is seen);
  - an unchanged folder: each file read once, the move succeeds;
  - `delete` behaves the same;
  - an `afterStage` hook remaking `inbox` plus a late file: the folder
    stays in `.trash`, the answer is `conflict` with its trash path;
  - a `checkpoint` that throws during verify undoes the stage;
  - a file move whose file is rewritten in place after its check answers
    `conflict`, nothing moved.
  `write-view`, the MCP tool and the audit record carry `conflict` and
  the trash path for move and delete (R58, R59, R60, R63, R38).
- AC-6: After each commit the writer re-checks every held folder; a
  moved one answers `conflict`, and the final state is asserted. Tests
  with an `afterCheck` hook (after the last check, before the system
  call) moving the held folder outside the root: a create leaves no file
  in the moved folder and no `.gvm-` name; a file move and a folder
  publish put the content back (in its source or stamp folder); a stage
  puts the folder back at its source; a delete is left in the trash.
  Undo races: a hook replacing the new name with another file between
  commit and undo leaves that file in place under its private name and
  answers `conflict` naming it; a hook that, before the claim, opens the
  new name and writes other bytes into the server's own inode leaves it
  under its private name, named, unlinking only the temporary name; an
  undo `mv` that fails leaves the content where it is and names it. With
  an `afterCommit` hook: an injected new mount ID at the root path, or at
  a ready listed path (S6), answers `conflict` (reason `mount-changed` for
  the listed path) and undoes the commit through the held descriptors
  (R2, R34, R38, R58).
- AC-7: `update` swaps with `mv --exchange --no-copy -T` (spawn arguments
  asserted), keeps the displaced version unless it is the re-checked inode
  with revision r, and never unlinks another writer's version. Tests, one
  per DES-003 item 3 step:
  - a hook after the re-check writing another version in place:
    `conflict`, the target holds that version, nothing in the trash, no
    `.gvm-` name left;
  - an `afterExchange` hook replacing the target while the displaced file
    is A with r: ok, the target holds that later version;
  - a change before the exchange plus an `afterExchange` hook replacing
    the target: `conflict`, no swap-back, the target holds the later
    version, the version found at the exchange is in
    `.trash/<stamp>/<rel>`, named; the same with the target removed;
  - a `beforeSwapBack` hook replacing the target: `conflict`, that version
    in the trash, named, the target holds the version found at the
    exchange (the residual, asserted);
  - a swap-back that fails (injected `mv` exit): `conflict` with
    `cleanupFailed`, naming the `.gvm-` path and which version it holds;
    nothing unlinked;
  - a target replaced by a folder: swapped back, folder intact;
  - an `mv` candidate that fails the exchange: error, target unchanged;
  - where `strace` is installed, `renameat2` with `RENAME_EXCHANGE`;
  - startup refuses an `mv` candidate without `--exchange` (R36 as
    narrowed by W50, R57).
- AC-8: README states `conflict` from move and delete, where a staged
  folder or displaced update version is after a crash or conflict (the
  trash of its mount, a hidden `.gvm-` name) and how to restore it,
  `cleanupFailed` as durability unconfirmed, and the remaining races
  (DES-003 "Residual risks"); `docs/current/plan.md` drops the "Resolver
  hardening" item and records where the `--prev-config` race, ADR-001's
  read race, git by path and the unique mount ID stay open.
- AC-16: With `writes: true`, start refuses a root whose `statfs` type is
  not ext4, btrfs, xfs or tmpfs, naming the type, or whose exchange probe
  fails; `writes: false` starts. Tests inject `statfsOf` (NFS 0x6969,
  FUSE 0x65735546) in `src/fs/root-type.test.ts` and `src/cli.test.ts`;
  an `mv` stub whose exchange exits non-zero, and one that exits 0
  without swapping (inode check), refuse the start, and the probe folder
  is gone afterwards; in S7 the same stubs make a listed ext4-typed entry
  `read-only-mount` (W70, W76).

Listed mounts (S6, S7; tests unprivileged: they inject the anchor's
`mountOf`, `mountInfoOf` (raw `mountinfo` text) and `statfsOf` on ordinary
temporary folders):

- AC-9: `mounts` shape. Each entry point refuses, naming the entry: start
  (`serve`), `diff`, `explain` and `dry-run` through `src/cli.ts`, for a
  non-list, a non-string, an absolute path, `.` or `..`, an invalid or
  non-NFC segment, a dot segment, the empty path, a duplicate after NFC or
  case folding, more than 32 entries. Absent means `[]`. Tests: table
  cases in `src/config/config.test.ts`, one CLI case per entry point in
  `src/cli.test.ts` (R9).
- AC-10: `diff` and the accepted state. An added entry prints
  `mount-added` and needs `ack`; a start with an unacknowledged added
  entry refuses as for any widening; a removed one prints nothing; an
  accepted state without `mounts` reads as `[]`. Tests:
  `src/policy/diff.test.ts`, `src/config/accepted.test.ts`,
  `src/cli.test.ts` (ADR-003 change safety).
- AC-11: Start state. Each entry is probed on the held root, outer first:
  ready, or closed as `absent`, `not-a-folder`, `not-a-mount` (same mount
  ID as the parent, or field 5 not `<root>/<entry>`), `stacked`,
  `under-unlisted`, `aliases` (extent overlap with the root or another
  entry, including a nested root and mount points with escaped spaces),
  `exposes-protected` (the configuration file, the audit log's or key's
  folder, `stateDir` or `--prev-config` inside its extent; and a
  protected file opened through a file bind mount, its own line's field
  5 the file, whose source lies in the entry's extent),
  `type-refused` (WSL allowlist). A ready entry's folder stays open
  until the server closes (W71). A closed entry prints one warning,
  writes one `start` audit line with the listed path, reason, type,
  source and root, and the server still starts; `explain` prints the
  state of the path's entry and `dry-run` every entry's. Tests: one case
  per state and the parser's separator and escape cases in
  `src/resolver/anchor.test.ts`; `src/cli.test.ts` for the warning, the
  audit line and `explain` (R9, R10).
- AC-12: Reads. At and below a ready entry, files are served under the
  rules; a nested unlisted mount ID, a bind-mounted leaf, a listed folder
  whose mount ID or `(dev, ino)` changed after start, and anything below
  a closed entry read as `special`, the walk not entering, audit reasons
  `unlisted-mount`, `mount-changed`, `mount-closed`; a changed entry stays
  closed when its first values return. A value changed by an
  `afterSegment` hook inside one request leaves that request's open
  descriptors reading (DES-003 residual) and the next request refuses.
  An I/O error on a listed folder marks it `special` and the walk goes on.
  `fsCallsDuring` records no open below a closed entry, and none of a
  path that the request's `mountinfo` text lists as an unlisted mount
  point. Slots: with a `slotCall` hook holding two calls on a FUSE-typed
  entry forever, a third call there answers unavailable after an
  injected 10 s, a search marks that folder `special` and finishes, and
  root reads proceed. Tests:
  `src/resolver/resolver.test.ts` (R2, R10).
- AC-13: Writes stay on one mount. Inside a ready ext4-typed entry,
  create, update and move succeed and each temporary file's kernel path
  is in the target's folder; delete lands in
  `<entry>/.trash/<stamp>/<path below the entry>` and answers that path
  from the root; a staged folder move (AC-5) stages there; made folders
  are synced up to the entry (AC-4). Tests: `src/write/writer.test.ts`
  (R34, R36, R58, R59 as changed).
- AC-14: Refusals, each with the tree unchanged (a snapshot of names,
  inodes and stat keys before and after) and no stamp folder left. A move
  between the root and an entry or between two entries, a move or delete
  of an entry's folder or of a folder holding one, and a move whose two
  parents differ in `st_dev` answer `invalid`, reason `cross-mount`; an
  `EXDEV` from a file move answers the same; an `EXDEV` injected at a
  folder publish, after the stage, answers `cross-mount` with the folder
  restored (tree unchanged), and with the restore also failing answers
  `conflict` with the trash path, the snapshot showing the folder there
  and nothing else changed; a write into an entry typed FUSE
  answers `read-only-mount`; a create under an absent entry makes no
  folder. The write view, the MCP tool text and the audit record carry
  both reasons. Tests: `src/write/writer.attack.test.ts`,
  `src/view/write-view.test.ts`, `src/mcp/tools.test.ts` (R38, R58, R60).
- AC-15: Privileged evidence, one run on an Ubuntu host with `sudo` (the
  owner, W57), recorded in `docs/records/verification/TASK-011-mounts.md`
  with kernel, coreutils and commands. A type the run cannot mount (its
  `mkfs` missing) is recorded as absent and leaves the write allowlist
  until a run passes (W76); nothing is skipped silently. In a scratch
  vault in a temporary folder: tmpfs, ext4, xfs and btrfs loop images
  listed, a btrfs subvolume inside the btrfs entry, an unlisted loop ext4
  nested in the tmpfs entry, a bind-mounted file.
  `src/resolver/mounts.privileged.test.ts`, skipped unless
  `GVM_PRIVILEGED_VAULT` names that vault, drives one server process
  throughout and shows:
  - each listed entry ready and served; the nested mount and the bound
    file refused;
  - under `strace -f -e trace=renameat2,renameat,rename,newfstatat,link`,
    in each entry and the root: `renameat2` with `RENAME_NOREPLACE` and
    with `RENAME_EXCHANGE` returning 0 or `EEXIST`, never followed by a
    fallback `renameat` or `rename`; the start probe passing on each;
  - a move from the root into an entry and a move across the btrfs
    subvolume answer `cross-mount`; `umount` of an entry fails `EBUSY`;
  - with an `afterSegment` barrier holding a read inside the tmpfs entry,
    `umount -l` runs, the read finishes, the next read below it answers
    missing and a create makes nothing; after remounting, the entry stays
    closed until a restart;
  - with an `afterCommit` barrier holding a create inside the ext4 entry,
    a tmpfs is mounted over the entry: the create answers `conflict`,
    reason `mount-changed`, and after that tmpfs is unmounted the ext4
    tree holds no new name.
  A separate `dry-run` with the audit key path bind-mounted from a vault
  file refuses, naming the field (AC-17). Not proven, and stated so in the
  record: `sshfs` reconnect, a dead share, durability across a power cut.
  The run tears down every mount and the scratch vault and lists
  `findmnt` before and after.
- AC-17: (W73) The extent check also runs for the root at start and in
  `dry-run`: a protected location under a bind mount of a vault folder,
  and a protected file that is itself a bind mount of a vault file
  (checked through the descriptor the server opens it with, including the
  audit log and key once made at start), refuse the start, naming the
  field. Tests: `src/config/config.test.ts`
  with injected `mountInfoOf`.

## Scope

Expected files:

- `src/resolver/anchor.ts`, `src/resolver/anchor.test.ts` (new); `src/resolver/fd.ts`,
  `src/resolver/resolver.ts`, `src/resolver/resolver.test.ts`,
  `src/resolver/testing.ts` (AC-1, AC-2, AC-11, AC-12).
- `src/wiring.ts`, `src/wiring.test.ts` (AC-1).
- `src/policy/facts.ts`, `src/policy/facts.test.ts` (AC-1, AC-3, AC-5, AC-12).
- `src/write/writer.ts`, `src/write/writer.test.ts`,
  `src/write/writer.attack.test.ts` (AC-1, AC-4 to AC-7, AC-13, AC-14).
- `src/view/write-view.ts` and its tests, `src/mcp/tools.ts`,
  `src/mcp/tools.test.ts` (AC-5 to AC-7, AC-14).
- `src/fs/root-type.ts`, `src/fs/root-type.test.ts` (AC-16).
- `README.md`, `docs/current/plan.md`,
  `docs/records/verification/TASK-011-bench.md` (AC-2, AC-8).
- `src/contracts.ts`, `src/config/config.ts`, `src/config/config.test.ts`,
  `src/config/accepted.ts`, `src/config/accepted.test.ts`,
  `src/policy/diff.ts`, `src/policy/diff.test.ts`, `src/cli.ts`,
  `src/cli.test.ts`, `src/dryrun/dryrun.ts`, `src/policy/explain.ts`
  and their tests (AC-9 to AC-11, AC-16, AC-17).
- `src/resolver/mounts.privileged.test.ts` (new),
  `docs/records/verification/TASK-011-mounts.md` (AC-15).

Negative scope:

- No native addon, `node:ffi`, `openat2`, `renameat2` or `statx` call
  (ADR-007; ADR-004 revision).
- No change to the `--prev-config` race or to the existing placement
  checks, except AC-17 when W73 says so (plan backlog item 1, TASK-005).
- No copy across mounts, no re-accepting a changed mount while serving,
  no per-entry options beyond the path, no pinning of a mount's source in
  the accepted state (W72).
- No CI workflow change (protected); AC-15 is an owner run.
- PRD-001.R59's text changes in its own CHG, not in a slice; R36 likewise
  if W50 asks for one.
- Git still runs by the root path (ADR-004 Breaks 7); only its result is
  bound to the root by the before-and-after check.
- No recovery sweep of `.gvm-` names or stamp folders at start; README
  documents them.
- macOS and Windows: unchanged refusal.
- ADR-001, ADR-002, ADR-003 and ADR-004 lines are rewritten in the
  owner's ADR-007 acceptance commit, not in a slice; no edit to protected
  paths.

## Plan

- Order: S1, then S2 and S3 in either order; S4 and S5 after ADR-007 is
  accepted, S4 first (both change `#rename`); S6 after S1, W48 and W71;
  S7 after S6, S4 and W55. S4 puts the trash location in one function
  (`trashOf(rel)`, the root's `.trash` until S7), so S7 changes one place.
- Each slice: fail-first tests through new hooks (`afterList`,
  `afterGit`, `afterCache`, `afterInspect`, `afterStage`, `afterVerify`,
  `afterSweep`, `afterCheck`, `afterCommit`, `afterPublish`,
  `afterExchange`, `beforeSwapBack`, `syncOf`, `slotCall`; existing
  `afterLink`, `afterSegment`, `mountOf`); then the change; `make test` for the
  slice's files; `make verify` once on the slice's final tree (Ubuntu CI
  authoritative, AGENTS.md section 11).
- S1 moves `#where`, `#stillHeld`, `#sameMount` and `#openFolders` from
  the writer into `anchor.ts` (design rule 2), adds `root in place`
  (kernel path, `(dev, ino)` and mount ID of the path) and the
  per-request `mountinfo` read that refuses a known mount point before
  opening it, and has the fact
  store call it on entry to and before the return of every `coverage()`
  call, cached or not.
- S2 replaces `gitCryptMention`'s `readdir`/`open` by path with
  `resolver.entries(rel => basename is .gitattributes)` and
  `resolver.openStatus(rel, 1 MiB)`.
- S4 records stat keys, revisions and folder listings in `#inspect`,
  keyed by logical path, takes the policy-input keys from the fact store
  (the set `#revalidate` keys), and adds the compare walk and the sweep
  (listings, keys, inputs) on physical paths under the stamp. S5 adds
  `--exchange` to `findMv`'s probe, the exchange probe per writable
  mount, the claim-then-check undo with its revision check, the
  post-commit re-check (held folders, root in place) and AC-16's start
  check.
- S6 adds `mountInfoOf` (parse `/proc/self/mountinfo` after the `-`
  separator, decode octal escapes), extents, the entry probe and the held
  descriptors to `anchor.ts`, reuses `segmentsOf` and the WSL `rootType`
  check, replaces the root mount ID by `expected mount of a path`, checks
  each existing protected file through its own descriptor, and adds the
  two slots for network and FUSE entries. S7 adds the listed mount's ID
  to the post-commit re-check, changes `trashOf`, adds the `st_dev`
  pre-check, the two refusals and the write type check, and has
  `#openFolders` refuse to make a listed folder.
- Risks: `fdinfo` and per-request `mountinfo` cost on search (AC-2 bench
  gates it); `mv --exchange`
  error texts differ by coreutils version (match on exit status and the
  `lstat` read-back, never on text, except the existing "not replacing");
  a held listed mount surprises an owner running `umount` (README,
  warning at start).
- Rejected: an addon now, `node:ffi`, keeping today's code; refusing
  every mount; serving any mount by path; re-approving the staged folder
  instead of comparing (ADR-007).
- Review: another model family per slice, security-focused for S1, S4,
  S5, S6 and S7.

## Slices

No tracker, so `S1` to `S7` are plan labels; each slice's commit carries
`Task: 011`. The last to land closes this task.

| Key | Scope | Status |
| --- | --- | --- |
| S1 anchors | `fix(resolver)`: AC-1, AC-2; `anchor.ts` (expected mount: the root's), resolver, writer, wiring, facts root check, bench record | planned |
| S2 attributes | `fix(policy)`: AC-3; `facts.ts` | planned |
| S3 durability | `fix(write)`: AC-4; `writer.ts` | planned |
| S4 staged moves | `fix(write)`: AC-5; writer, write view, tools, README | planned (after ADR-007) |
| S5 commit binding | `fix(write)`: AC-6, AC-7, AC-8, AC-16; writer, root type, cli, README, plan | planned (after ADR-007 and W70) |
| S6 listed mounts, reads | `feat(config)`: AC-9 to AC-12, AC-17; config, accepted state, diff, anchor, resolver, cli, dry run, explain, README | planned (after ADR-007, W48, W71; AC-17 after W73) |
| S7 listed mounts, writes | `feat(write)`: AC-13 to AC-15; writer, write view, tools, README, mounts record | planned (after S4, S6 and W55) |

## Run log

## Independent review

Pending

## Outcome

Pending
