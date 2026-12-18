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
each item's code, failure sequence and fix.

The question: which mechanism closes these on Linux now, and does Linux
need native code for it.

Facts (DES-003 N1-N8): Node 26 has no descriptor-relative file call and
no mount id in `fs.Stats`; libuv opens by path; `node:ffi` is
experimental, unsafe by its own page, with no errno contract; glibc has no
`openat2` wrapper; `openat2` with `RESOLVE_BENEATH` and `RESOLVE_NO_XDEV`
refuses escapes and mount crossings in one call; GNU coreutils 9.5, which
ADR-002 already requires, has `mv --exchange`; a directory entry needs the
directory's own `fsync`; no package for `openat2` or `renameat2` is 1.0 or
later.

No system call binds a commit to a path: a held folder moved after its
check takes the commit with it under `linkat` and `renameat2` as under
`/proc/self/fd` paths (DES-003 item 2). A1, W5 and A8 are protocol gaps,
not missing calls.

Scales are ADR-004's. Inherent: today's code; residual: after the
option's own mitigations.

## Options considered

### A. N-API addon on Linux now: `openat2`, `renameat2`, `linkat`, `mkdirat`, `fsync`

- Kernel-enforced containment per lookup; `RESOLVE_NO_XDEV` refuses every
  mount (A5); no `mv` processes; `RENAME_EXCHANGE` and `RENAME_NOREPLACE`
  in-process.
- Closes ADR-001's out-and-back read race, which no other option closes.
- Still needs DES-003 items 1, 2, 4, 6 and 7 as protocol work.
- Pulls ADR-004 steps 3 and 7 forward: `node-gyp`, `node-addon-api`,
  prebuilt binaries per architecture, signing, ASan and fuzzing in CI, a
  compiler or prebuilt on every install host. ADR-004 forbids building
  the addon before its revision is accepted.

### B. `node:ffi` calling libc `syscall(SYS_openat2)` and `renameat2`

- No build toolchain; same kernel guarantees as A.
- Stability 1, Experimental; the page warns invalid signatures "can crash
  the process or corrupt memory" (`doc/api/ffi.md:9-18`); no documented
  way to read errno (`grep -c -i errno` prints 0); `struct open_how`
  layout and the syscall number are hand-written; under the permission
  model it needs `--allow-ffi`. ADR-004 rejected FFI (W3) for moving
  memory-safety risk out of the compiler's view.

### C. Pure Node on held `/proc/self/fd` anchors (recommended)

- One anchor module and one pinned root shared by resolver, writer and
  fact store; `mnt_id` checks on reads; folder moves and deletes staged in
  the per-call trash folder, re-inspected and re-approved there, then
  published or undone; every commit followed by its anchor re-check, with
  undo; updates through `mv --exchange` with a post-swap revision check;
  `fsync` of made folders and their parents; the `.gitattributes` walk on
  the resolver.
- No new dependency or toolchain.
- Costs: a folder move runs three `mv` processes instead of one, an
  update one; every opened read entry costs one `fdinfo` read (inferred
  to be measurable on search; benchmarked in TASK-011).
- New public answer: `conflict` from `move` and `delete`.

### D. Keep today's code

- Nothing to build; every row below stays at its inherent score.

| Risk | I | Inh. P | Inh. | A res. | B res. | C res. |
| --- | --- | --- | --- | --- | --- | --- |
| Read through a mount inside the vault (A5) | 4 | 2 | 8 | 4 | 4 | 4 |
| Late descendant moves unchecked, a path restriction shed (A1) | 4 | 2 | 8 | 8 without C's staging | 8 without staging | 4 |
| Commit lands in a held folder moved out after its check | 4 | 1 | 4 | 4 without undo | 4 without undo | 4, window to undo only |
| Ancestor moved out and back during a read (ADR-001) | 4 | 1 | 4 | closed | closed | 4 |
| Resolver and writer pin different roots at start | 4 | 1 | 4 | 4 without one anchor | 4 | closed |
| `--prev-config` swapped after its read (kept, DES-003 item 8) | 4 | 1 | 4 | 4 | 4 | 4 |
| Update overwrites a change after its re-check | 3 | 2 | 6 | 3 with exchange | 3 with exchange | 3 |
| Committed file lost on power failure (W5) | 3 | 1 | 3 | 3 | 3 | 3 |
| `.gitattributes` walk leaves the root (A8) | 3 | 1 | 3 | 3 without C's walk | 3 | closed |
| Memory-safety bug in native code | 5 | — | — | 5 (ADR-004: P1 after ASan, fuzzing) | 10 (P2: no compiler check) | — |
| Experimental API changes or is disabled | 3 | — | — | — | 9 (P3) | — |
| Binary missing for a host | 3 | — | — | 3 (ADR-004) | — | — |
| Crash mid-stage leaves a folder in `.trash` | 3 | — | — | 3 | 3 | 3 (P1) |
| Extra `mv` processes slow moves and edits | 2 | — | — | — | — | 6 (P3) |

Impact-4+ chance per year, range (largest p to Σp) and independent:
D 5-12% (11.5%); C 0.5-2.5% (2.5%); A alone (no C protocol work) 5-7%
(6.9%) with the addon's 0.5% memory-safety row; A on top of C 0.5-2.5%
(2.5%). Highest score: D 8; C 6; A on top of C 5; B 10.

Value lost by C instead of A now: ADR-001's out-and-back read race stays
(impact 4, P1); three `mv` processes per folder move; `fdinfo` reads on
every opened entry. By D: nothing built; every row inherent.

## Decision

C, because:

- Over A: every item A closes, C closes except ADR-001's read race,
  impact 4 at P1 in both today and after C; A closes none of A1, W5, A8
  or the moved-folder commit without C's protocol work (DES-003 items 1,
  2, 4, 6: none needs a call Node lacks); and ADR-004's Decision forbids
  building the addon before its revision (ADR-004 "Order of work", "Steps
  3-7 wait for the revision"). A's impact-4+ range on top of C equals C's
  (0.5-2.5%).
- Over B: `node:ffi` is "Stability: 1 - Experimental" and "unsafe"
  (`ffi.md:9-18`), documents no errno access (`grep -c -i errno ffi.md`:
  0), and B's memory-safety row scores 10 against C's highest 6.
- Over D: D's impact-4+ chance is 5-12% against C's 0.5-2.5%, and D
  leaves R63 open to a sync race (DES-003 item 1 sequence).

`openat2` and `renameat2` on Linux stay in ADR-004's addon (its step 7),
behind `src/resolver/anchor.ts`, decided in ADR-004's revision.

Rules:

- `src/resolver/anchor.ts`, one job: hold folder descriptors under one
  pinned root and prove them still there (kernel path and mount id). The
  wiring pins the root once; resolver, writer and fact store share it.
- Reads refuse any folder or file on another mount than the root's.
- A folder `move` or `delete` first renames the folder into its per-call
  `.trash/<UTC time>-<random>/<path>`, re-inspects it there (files with an
  unchanged, non-racy stat key keep their judgment), runs `approve` again,
  then publishes (`move`) or stays (`delete`); otherwise it is renamed
  back and the call answers `conflict`. Content that cannot be put back
  stays in `.trash`, and the answer names it.
- After each commit the writer re-checks every held folder; a moved one
  undoes the commit and answers `conflict`.
- `update` swaps with `mv --exchange` and checks the displaced inode's
  identity and revision before removing it; a mismatch swaps back.
- Each folder a call made is `fsync`ed, then its parent, deepest first.
- The git-crypt mention walk runs through the resolver.
- Startup checks `mv --exchange` with the existing flags; GNU coreutils
  9.5 stays the floor.

Validation: TASK-011's acceptance items, each a fail-first test with a
deterministic hook at the raced step; review by another model family per
slice.

## Consequences

- Easier: one anchor implementation that ADR-004's addon replaces
  internally; reads and writes see one root; moves and deletes judge what
  they actually move.
- Harder: a folder move costs three `mv` runs and a second walk; a folder
  being moved is briefly missing at both paths.
- Locked in: `conflict` is a public answer of `move` and `delete`;
  displaced content goes to `.trash/`, never removed.
- Reversible: each slice reverts alone; the staging rule can be dropped
  by reverting one commit.
- On acceptance, the same commit rewrites ADR-001's and ADR-002's
  residual-risk and "Open" lines to point here, as ADR-000 requires for a
  changed answer.
- Open: ADR-001's out-and-back read race (until the addon); the
  `--prev-config` race (plan backlog item 1); binding git to the held
  root (ADR-004 revision).
