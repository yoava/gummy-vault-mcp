# ADR-007 — Resolver hardening before the native addon

**Status:** proposed

## Context

ADR-001 deferred `openat2` to P2; ADR-002 lists residual races that its
`openat2`/`renameat2` helper was to close; ADR-004 plans one N-API addon
for macOS and Windows, with Linux `openat2` as its step 7, built only
after a revision of ADR-004. Plan backlog "Resolver hardening" adds W5
(ancestor `fsync`), A1 (folder move or delete racing a sync), A5 (mounts
on the read side) and A8 (the `.gitattributes` walk following a swapped
folder). DES-003 (`docs/work/design/DES-003-resolver-hardening.md`) gives
each item's code, failure sequence, fix, guarantees (G-a to G-f) and
residual risks.

For A5 the owner chose W28 option C, "support mounted folders properly",
by voice; his typed confirmation (W48) is pending, and this ADR's mount
part waits on it.

The questions: which mechanism closes these on Linux now, and does Linux
need native code for it; and which mounts inside the vault the server
serves.

Facts (DES-003 N1-N8): Node 26 has no descriptor-relative file call and
no mount id in `fs.Stats`; libuv opens by path, `io_uring` included;
`node:ffi` is experimental, build-dependent and unsafe by its own page,
with no errno contract; glibc 2.43 has an `openat2` wrapper, older glibc
needs `syscall`; `openat2` refuses escapes and mount crossings during one
lookup but checks containment only once, at its end; GNU coreutils 9.5,
which ADR-002 requires, has `mv --exchange` with no copy fallback; a
directory entry needs the directory's own `fsync`; no package for
`openat2` or `renameat2` is 1.0 or later.

Mount facts (DES-003 N9-N17): mount IDs and anonymous devices are reused
lowest-free, so an identity read from `mountinfo` and `stat` cannot tell a
new `sshfs` from the old one; only a held descriptor or `statx`
`STATX_MNT_ID_UNIQUE`, absent from Node, prevents reuse; `rename` and
`link` fail `EXDEV` across mounts and across btrfs subvolumes;
`RENAME_NOREPLACE` and `RENAME_EXCHANGE` are native on ext4, btrfs, xfs and
tmpfs, and elsewhere `mv` emulates no-replace with a racy check
(`renameatu.c:100-170`) and refuses exchange; git falls back to the
index copy of a `.gitattributes` missing from the work tree.

No system call binds a commit to a path: a held folder moved after its
check takes the commit with it under `linkat` and `renameat2` as under
`/proc/self/fd` paths (DES-003 item 2). A1, W5 and A8 are protocol gaps,
not missing calls.

Scales are ADR-004's. Inherent: today's code; residual: after the
option's own mitigations. Options A, B and C below all include DES-003's
protocol (items 1-4, 6, 7), so their rows compare the mechanism only.

## Options considered

### A. N-API addon on Linux now: `openat2`, `renameat2`, `linkat`, `mkdirat`, `fsync`, `statx`

- Refuses a symlink or another mount during the lookup, before the leaf
  is opened, so an unlisted mount's file system never sees the open;
  `renameat2` no-replace fails closed on any file system; the unique
  mount ID without holding a descriptor; no `mv` processes.
- Closes ADR-001's out-and-back read race, which no other option closes.
- Pulls ADR-004 steps 3 and 7 forward: `node-gyp`, `node-addon-api`,
  prebuilt binaries per architecture, signing, ASan and fuzzing in CI, a
  compiler or prebuilt on every install host. ADR-004 forbids building
  the addon before its revision is accepted.

### B. `node:ffi` calling libc `openat2` (glibc 2.43) or `syscall`, and `renameat2`

- No build toolchain; same kernel guarantees as A.
- Stability 1, Experimental; present only in builds with FFI; the page
  warns invalid signatures "can crash the process or corrupt memory"
  (`doc/api/ffi.md:9-18`, `29-37`); no documented way to read errno;
  `struct open_how` is hand-written; under the permission model it needs
  `--allow-ffi`. ADR-004 rejected FFI (W3) for moving memory-safety risk
  out of the compiler's view.

### C. Pure Node on held `/proc/self/fd` anchors (recommended)

- One anchor module and one pinned root shared by resolver, writer and
  fact store; a root replaced after start refuses reads, writes and
  coverage alike; `mnt_id` checks on reads; folder moves and deletes
  staged in the per-call trash folder, compared with the first pass and
  swept, then published or undone; file moves compared by stat key; every
  commit followed by its anchor re-check, with undo that claims an entry
  under a private name before removing it; updates through
  `mv --exchange` with a displaced-version check that never unlinks
  another writer's version; `fsync` of every folder a step changed,
  deepest first; the `.gitattributes` walk on the resolver; writes only on
  file systems with native no-replace, proven by a start probe; listed
  mounts held by descriptor (M2 below).
- No new dependency or toolchain.
- Costs: a folder move runs three `mv` processes instead of one, an
  update one; every opened read entry costs one `fdinfo` read and every
  request one `mountinfo` read (benchmarked in TASK-011); the mount check
  runs after the open; start runs one exchange probe per writable mount.
- New public answers: `conflict` from `move` and `delete`, with a trash
  path when content could not be put back; a trash path in `update`'s
  `conflict` when another writer's version was displaced; a start refused
  for a writable root without native no-replace; with M2, `cross-mount`
  and `read-only-mount` and the `mounts` key.

### D. Keep today's code

- Nothing to build; every row below stays at its inherent score.

| Risk | I | Inh. P | Inh. | A res. | B res. | C res. |
| --- | --- | --- | --- | --- | --- | --- |
| Read through a mount inside the vault (A5, `mounts: []`) | 4 | 2 | 8 | 4 | 4 | 4 |
| Late descendant published by a folder move (A1) | 4 | 2 | 8 | 4 | 4 | 4: descriptor holder only |
| File move: content changed in place after its check | 4 | 2 | 8 | 4 | 4 | 4: descriptor holder only |
| Commit lands in a held folder moved out after its check | 4 | 1 | 4 | 4: crash before undo | 4 | 4 |
| Commit lands outside while a held folder is out, folder back before the post-check | 4 | 1 | 4 | 4 | 4 | 4 |
| A policy input outside a moved folder (`.gitattributes` above it, git config, index) changes between approval and publish | 4 | 1 | 4 | 4: re-stat to publish | 4 | 4: re-stat to publish |
| A protected file or folder is a bind mount of a vault path (a caller reads the audit key) | 4 | 1 | 4 | 4: bind after start | 4 | 4: bind after start (W73) |
| Ancestor moved out and back during a read (ADR-001) | 4 | 1 | 4 | closed | closed | 4 |
| Root replaced after start; git reads the new tree | 4 | 1 | 4 | 4: within one git run | 4 | 4: within one git run |
| Resolver and writer pin different roots at start | 4 | 1 | 4 | closed | closed | closed |
| No-replace emulated non-atomically on the root's file system | 4 | 1 | 4 | closed | closed | 4: a filter rejecting only no-replace after the start probe (W70) |
| `--prev-config` swapped after its read (DES-003 item 8) | 4 | 1 | 4 | 4 | 4 | 4 |
| Update overwrites a change after its re-check | 3 | 2 | 6 | 3: exchange window; the newest version can end in the trash, named | 3 | 3 |
| Committed folder lost on power failure (W5) | 3 | 1 | 3 | 3 | 3 | 3 |
| `.gitattributes` walk leaves the root (A8) | 3 | 1 | 3 | closed | closed | closed |
| Unlisted mount's file system sees or stalls the open | 3 | 2 | 6 | closed | closed | 3: only a mount placed during the request |
| Memory-safety bug in native code | 5 | — | — | 5 (ADR-004: P1 after ASan, fuzzing) | 10 (P2: no compiler check) | — |
| Experimental API changes or is disabled | 3 | — | — | — | 9 (P3) | — |
| Binary missing for a host | 3 | — | — | 3 (ADR-004) | — | — |
| Crash mid-stage leaves a folder in `.trash` | 3 | — | — | 3 | 3 | 3 (P1) |
| Stage moves a late entry into the hidden trash without its own approval (R60) | 1 | — | — | 3 (P3) | 3 (P3) | 3 (P3) |
| Restore after a stage fails: folder and late entry stay in `.trash`, named | 3 | — | — | 6 (P2) | 6 (P2) | 6 (P2) |
| Busy folder: moves answer `conflict` repeatedly | 2 | — | — | 4 (P2) | 4 (P2) | 4 (P2) |
| Extra `mv` processes slow moves and edits | 2 | — | — | — | — | 6 (P3) |

Every residual not marked otherwise is P1. Impact-4+ chance per year,
range (largest p to Σp) and independent: D 5-19.5% (18.0%); C 0.5-5.5%
(5.4%); A 0.5-5% (4.9%), its memory-safety row replacing ADR-001's read
race and the filter row; B 5-9.5% (9.2%). Highest score: D 8; C 6; A 6;
B 10. These rows hold with `mounts: []`; the mount rows below add to
them when mounts are listed.

### Mounts inside the vault (A5), under any option above

- M1, refuse every mount on reads and writes: nothing new to check; the
  owner's mounted folders are not served.
- M2, listed mounts (W28 option C, recommended): `mounts` lists
  vault-relative folders; each must be the mount point at start, not
  stacked, not aliasing the root or another entry, and holding no
  protected location (configuration, audit, state); the server holds a
  descriptor on it for its life, so its mount ID cannot be reused, and
  enters it only at its listed path while that mount is there; an absent
  or changed one closes its subtree. Writes stay on one mount and one
  `st_dev`: temporary files in the target folder, trash per mount, moves
  across mounts refused, writes only on ext4, btrfs, xfs and tmpfs.
  DES-003 item 5.
- M3, serve any mount, checking containment by path only (today's
  reads): no configuration; every row below at its inherent score.

| Risk | I | Inh. P (M3) | Inh. | M1 res. | M2 res. |
| --- | --- | --- | --- | --- | --- |
| Read through a mount nobody listed | 4 | 2 | 8 | 4 | 4 |
| Listed path served after its mount changed (remount, stack, reused ID or device) | 4 | 2 | 8 | — | 4: held descriptor, ID per open |
| No-replace silently non-atomic on a mount without native support | 4 | 2 | 8 | — | 4: writes only on ext4, btrfs, xfs, tmpfs after a start exchange probe |
| One tree served under two paths (bind alias), a path limit missed | 4 | 2 | 8 | — | 4: extent check |
| A listed mount exposes more than intended (a host folder bound in) | 4 | 2 | 8 | — | 4: `diff` widening and `ack`; start audit line with type, source, root |
| A mount exposes the server's configuration, audit key or state | 4 | 1 | 4 | — | 4: extent check, on each existing protected file's own descriptor; overlay or two-protocol aliases unseen |
| Whatever the operator mounts at a listed path is served at the next start | 4 | — | — | — | 4 (W72) |
| A network or FUSE mount reports one stat for two contents | 4 | 1 | 4 | — | 4 (accepted, README) |
| Mount stacked or detached within one request | 2 | 1 | 2 | — | 2 |
| Remount options or FUSE reconnect inside the same mount | 2 | 2 | 4 | — | 4 (P2) |
| Dead share stalls the whole service (no FUSE request timeout by default, four libuv threads) | 3 | 2 | 6 | — | 3: two shared slots for network and FUSE mounts (W77) |
| Dead shares hold both slots: every network or FUSE mount unavailable | 2 | — | — | — | 4 (P2) |
| A commit reaches a listed mount hidden by a stack or detach during the request, invisible at its path | 2 | 1 | 2 | — | 2: post-commit mount check undoes it or names it |
| Create lands in an empty mount-point folder while its mount is away | 3 | 3 | 9 | 3 | 3: no write below a closed or changed listed path |

Each residual not marked otherwise is P1. Impact-4+ chance per year,
range and independent: M3 5-26% (23.4%); M1 0.5% (0.5%); M2 0.5-4%
(3.9%). Highest score: M3 9; M1 4; M2 4. With C, listed mounts raise C's
total from 0.5-5.5% (5.4%) to 0.5-9% (8.6%); the unlisted-mount row is
counted once.

Value lost by M1: the owner's mounted folders are not served, the reason
for W28 option C. By M2 instead of M3: network and FUSE mounts are
read-only to the server; no move or delete across a mount or subvolume
boundary; a remounted folder waits for the next start; a listed mount
cannot be unmounted without `-l` while the server runs (W71).

Value lost by C instead of A now: ADR-001's out-and-back read race and
a no-replace emulated behind a flag filter stay (impact 4, P1); a mount
placed at an unlisted path during a request sees the open before the
refusal; three `mv` processes per folder move; `fdinfo` reads on every
opened entry and one `mountinfo` read per request; a held descriptor per
listed mount. By D: nothing built; every row inherent.

## Decision

C, because:

- Over A: with the same protocol, C reaches 0.5-5.5% impact-4+ chance
  and A 0.5-5%; both score at most 6 (C: `mv` cost and a failed restore;
  A: a failed restore). A's extra closures (ADR-001's read race, the
  flag-filter row, the open before the mount check) are impact 4, 4 and 3
  at P1; ADR-004's Decision forbids building the addon before its revision ("Order of work", "Steps 3-7 wait for the
  revision"). None of DES-003 items 1-4, 6 or 7 needs a call Node lacks.
- Over B: `node:ffi` is "Stability: 1 - Experimental" and "unsafe"
  (`ffi.md:9-18`), documents no errno access, and B scores 10 on memory
  safety, with a 5-9.5% impact-4+ chance against C's 0.5-5.5%.
- Over D: D's impact-4+ chance is 5-19.5% against C's 0.5-5.5%, and D
  leaves R63 open to a sync race (DES-003 item 1 sequence).

Staged moves compare the second pass with the first instead of calling
`approve` again: a second approval needs coverage at names that no longer
exist, where git falls back to the index (DES-003 N17); comparing answers
`conflict` and the caller's retry sees the late file.

Mounts: M2, once W48 confirms W28 option C:

- Over M1: serves what the owner asked for (W28 C) at a highest score of
  4, the same as M1's; M1's chance is 0.5% against M2's 3.9%.
- Over M3: every M3 row at 8 or 9 drops to 4 or 3; M3's impact-4+ chance
  is 23.4% against 3.9%. The decisive facts are checkable: lowest-free
  mount IDs and devices (`fs/namespace.c:219-229`, `fs/super.c:1261`),
  gnulib's non-atomic no-replace fallback (`renameatu.c:100-170`), and
  `EXDEV` across mounts (`rename.2:405-411`).

`openat2`, `renameat2` and `statx` on Linux stay in ADR-004's addon (its
step 7), behind `src/resolver/anchor.ts`, decided in ADR-004's revision.

Rules:

- `src/resolver/anchor.ts`, one job: hold folder descriptors under one
  pinned root and prove them still there (kernel path and mount id). The
  wiring pins the root once; resolver, writer and fact store share it.
  The root is in place while its path opens to the pinned `(dev, ino)`
  and mount ID. After the root path is replaced or covered, reads, writes
  and coverage refuse; the fact store checks the root in place on entry
  to and before the return of every coverage call, cached or not.
- Every opened folder and leaf, on reads and writes, is on its expected
  mount: the recorded mount of the deepest ready listed path at or above
  it, else the root's. With `mounts: []`, the default, that refuses every
  mount. A listed folder must also keep its recorded `(dev, ino)`.
- `mounts` (M2): a list of vault-relative folder paths, default `[]`;
  shape checked at load, `diff`, `explain`, `dry-run` and start; state
  (exists, folder, the mount point at that path, not stacked, not under
  an unlisted mount, no extent overlap with the root or another entry, no
  protected location in its extent, each existing protected file taken
  through its own descriptor, WSL type allowlist) checked on the
  held root at start, `explain` and `dry-run`. A ready entry is held by a
  descriptor for the server's life. An entry that fails its state is
  closed, with a warning and an audit line, and the server starts; a
  listed mount that changes while serving stays closed until the next
  start. An added entry is a `diff` widening. Each request refuses a
  known unlisted mount point from one `mountinfo` read before opening
  it. File calls on listed network and FUSE mounts share two slots; a
  call waiting over 10 s answers unavailable.
- Writes only on file systems whose `statfs` type is ext4, btrfs, xfs or
  tmpfs, each with a passing privileged run (TASK-011 AC-15), and where
  the start probe's `mv --exchange` swapped two files on that mount: a
  writable root failing either refuses the start; a listed mount failing
  either answers `read-only-mount`.
- A write never crosses a mount or an `st_dev`: temporary files in the
  target's folder; delete into `<mount>/.trash/<stamp>/<path below the
  mount>`; a move across mounts or subvolumes, or a move or delete of or
  around a listed folder, answers `cross-mount` before any change; no
  write makes a listed folder.
- A folder `move` or `delete` first renames the folder into its per-call
  `.trash/<UTC time>-<random>/<path>` on its own mount, compares it there
  with the first pass, sweeps its folder listings, its stat keys and the
  stat keys of the policy inputs the approval used, then publishes
  (`move`) or stays (`delete`); any change renames it back and answers
  `conflict`. A file `move` compares its stat key and the policy inputs
  before the rename. The stage may move an entry written after approval
  into the per-call trash, never to a served path (R60 change, W75).
  Content that cannot be put back stays in `.trash`, and the answer names
  it.
- After each commit the writer re-checks every held folder, the root in
  place and, below a listed mount, that mount's ID at its path; a failure
  answers `conflict` and undoes the commit. Nothing is unlinked unless it
  is first renamed to a private name and proven there to be the server's
  inode with the expected revision.
- `update` swaps with `mv --exchange --no-copy -T`, keeps the displaced
  version unless it is the re-checked inode and revision; on a mismatch
  it swaps back only while the target still holds the caller's inode,
  moves every other version to the trash, naming it, and on a failed
  swap-back answers `conflict` with `cleanupFailed`, naming the hidden
  path and what it holds.
- After each commit, every folder whose entries the step changed is
  `fsync`ed, deepest first; a failure answers `cleanupFailed`.
- The git-crypt mention walk runs through the resolver; an unreadable
  `.gitattributes` counts as a mention.
- Startup checks `mv --exchange` with the existing flags; GNU coreutils
  9.5 stays the floor.

Validation: TASK-011's acceptance items, each a fail-first test with a
deterministic hook at the raced step, mounts through injected mount IDs,
`mountinfo` text and `statfs`; one privileged run on real tmpfs, ext4,
xfs and btrfs mounts (TASK-011 AC-15); review by another model family per
slice.

## Consequences

- Easier: one anchor implementation that ADR-004's addon replaces
  internally; reads, writes and coverage see one root; moves and deletes
  publish only what was judged.
- Harder: a folder move costs three `mv` runs and a second walk, and a
  folder under active sync answers `conflict` until it settles; a folder
  being moved is briefly missing at both paths; a change to a policy
  input during a move answers `conflict`. A native Linux root on a file
  system without native no-replace (NFS, FUSE) can no longer take writes.
  With M2: no move across a mount boundary; network and FUSE mounts are
  read-only to the server and share two call slots; a remounted folder
  waits for a restart; a listed mount needs `umount -l` while the server
  runs; the operator lists each mount.
- Locked in: `conflict` is a public answer of `move` and `delete`, and
  `conflict` answers can carry a trash path; displaced content goes to
  `.trash/` or stays at a hidden `.gvm-` name, never removed. With M2: the
  `mounts` key and its `diff` line (public configuration contract,
  ADR-003), and `cross-mount` and `read-only-mount` answers.
- Reversible: each slice reverts alone; the staging rule can be dropped
  by reverting one commit.
- On acceptance, the same commit rewrites, as ADR-000 requires for a
  changed answer: ADR-001's residual-risk and "Open" lines; ADR-002's
  `mnt_id` rule ("equal the root's" becomes "its expected mount"), its
  delete target (the trash on the source's mount), its update protocol,
  residual risks and "Open" line; ADR-003's change-safety list (adds
  `mounts` gaining an entry) and its contract line; ADR-004 G5 ("on the
  root's mount" becomes "on its expected mount") and W0 (the write
  allowlist on native Linux). This ADR, not a revision draft of ADR-002 or
  ADR-003, carries the decision: `make approve` refuses a draft whose
  target exists (`scripts/move_doc.py:195-196`), and the mount rules
  change the same commit protocol this ADR changes.
- PRD-001.R59 ("the vault's `.trash/` folder") needs a requirement change
  for the trash per mount, before slice S7 (W55); R36's "leave the file
  unchanged" holds at the end of the call, not during the exchange window
  (W50); R60 needs a requirement change for the stage moving an entry
  written after approval into the hidden per-call trash, before slice S4
  (W75).
- Open: ADR-001's out-and-back read race and the check after open (until
  the addon); the `--prev-config` race (plan backlog item 1); binding git
  to the held root (ADR-004 revision); the unique mount ID (the addon);
  the impact-4 P1 residuals C keeps (W78).
