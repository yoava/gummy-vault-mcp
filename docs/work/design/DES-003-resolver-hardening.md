# DES-003 — Resolver hardening

**Status:** draft

## Requirements

PRD-001 R1 (one resolver), R2 (root containment), R3 (file types), R4
(check at access time), R9 (fail closed), R34 (create), R36 (replace with
revision check), R38 (reversible), R58 (move), R59 (delete to trash), R60
(every touched path covered), R63 (no write sheds a restriction).
Governing: ADR-001 (descriptor-anchored resolver, `openat2` deferred),
ADR-002 (anchored writes, `mnt_id`, no-replace `mv`, residual risks),
ADR-003 (facts, git-crypt coverage, configuration contract and `diff`),
ADR-004 (native addon planned, its step 7 Linux `openat2`; G5 same mount).
Proposed: ADR-007 (`docs/work/adr/ADR-007-resolver-hardening.md`), needed
because the design changes ADR-002's move, delete and update commit
protocol, adds `conflict` and `cross-mount` answers to `move` and
`delete`, and adds the `mounts` configuration key (public contract).

Closes plan backlog "Resolver hardening": the `openat2`/`renameat2`
helper and directory anchors, W5, A1, A5, A8, and the `--prev-config`
decision. A5 follows the owner's W28 option C, "support mounted folders
properly" (item 5); it was given by voice and waits on his typed
confirmation (W48). Until then item 5's listed mounts are a proposal;
the rest of the design does not depend on it.

## Context and constraints

Threat model (ADR-004 Context): the MCP caller controls path strings and
bytes only; Obsidian Sync and other local writers change the vault
concurrently; a racing local process with the server's user is the
residual case. Writes run one at a time in-process
(`src/view/write-view.ts:518-520`), so every racer is outside the process.
Scales are ADR-004's (impact 1-5; P1-P5 = 0.5, 5, 20, 50, 85% per
deployment-year).

What Node 26 offers (checked 2026-12-18):

- N1 `node:fs` has no descriptor-relative call: `grep -n -i
  'openat\|renameat\|linkat\|dirfd\|O_PATH\|RESOLVE_'` over
  `doc/api/fs.md` at v26.15.0 prints nothing. `fs.Stats` has no mount id
  (`grep -n -i 'mnt\|statx'` prints nothing).
- N2 libuv 1.52.1 opens by path: `uv__fs_open` calls `open(req->path, …)`
  (`src/unix/fs.c:364`, `371`); `include/uv.h` declares no `openat`,
  `renameat` or `linkat` counterpart.
- N3 `node:ffi` exists since v26.1.0, "Stability: 1 - Experimental",
  "This API is unsafe" (`doc/api/ffi.md:3-18`), restricted under the
  permission model unless `--allow-ffi` (`ffi.md:45-46`); the page never
  mentions errno (`grep -c -i errno` prints 0). `require('node:ffi')`
  loads on v26.15.0 with an ExperimentalWarning (local run).
- N4 glibc has no `openat2` wrapper; the call goes through `syscall(2)`
  (man-pages `openat2.2:20-28`, man-pages at 2afcebc9c0c6). `renameat2`
  has a glibc 2.28 wrapper, Linux 3.15 (`rename.2:507-508`).
- N5 `openat2` `RESOLVE_BENEATH` refuses any component not beneath
  `dirfd`; `RESOLVE_NO_XDEV` refuses crossing any mount, bind mounts
  included; a racing rename makes it fail `EAGAIN` or `EXDEV`, never
  escape (`openat2.2:194-207`, `358-383`, `420-482`). With listed
  mounts (item 5) an addon would resolve in steps, one
  `RESOLVE_NO_XDEV` lookup per mount, from the listed mount's own folder
  descriptor.
- N6 GNU coreutils 9.5 added `mv --exchange`, atomic on one file system
  that supports exchange (coreutils `NEWS:1626-1630`, release 9.5 at
  `NEWS:1526`); ADR-002 already requires 9.5.
- N7 `fsync` of a file does not persist its directory entry; the
  directory needs its own `fsync` (`fsync.2:55-63`).
- N8 No mature package: `npm search openat2` and `renameat2` list
  `@cocalc/openat2` 0.2.0, `@openclaw/fs-safe` 0.29.0 (ADR-004: fails
  maturity), `mv-exchange` 0.1.1 (2018); all below 1.0.

Mount facts (man-pages at 2afcebc9c0c6; gnulib `lib/renameatu.c`
fetched 2026-12-18, SHA-256 prefix 9399dde0d560):

- N9 `/proc/self/fdinfo/<fd>` `mnt_id` is the ID of the mount holding
  the file (`proc_pid_fdinfo.5:52-57`). It is the mount ID of
  `/proc/self/mountinfo` field 1, which "may be reused after umount"
  (`proc_pid_mountinfo.5:36-37`). Field 2 is the parent mount's ID; a
  mount stacked at the same path has the hidden mount as parent, and only
  the top one is reachable (`:40-51`). Field 3 is `st_dev` for files on
  that file system, field 4 the folder of that file system the mount
  shows, field 9 the type (`:70-95`).
- N10 `statx` `STATX_MNT_ID_UNIQUE` (Linux 6.8) gives a mount ID
  "guaranteed to not be reused while the system is running"
  (`statx.2:271`, `446-452`). Node has no `statx`: `grep -n -i
  'statx\|mnt'` over v26.15.0 `doc/api/fs.md` prints nothing; it has
  `fsPromises.statfs(path)` (`fs.md:2181`). The unique ID needs the addon.
- N11 `rename` and `link` fail `EXDEV` across mounts, even two mounts of
  the same file system (`rename.2:405-411`, `link.2:255-261`); `rename`
  can fail `EBUSY` on a mount point (`rename.2:297-312`).
- N12 `RENAME_NOREPLACE` needs file system support: ext4 since Linux
  3.15, btrfs, tmpfs and cifs since 3.17, xfs since 4.0, others in 4.9
  (`rename.2:182-200`); an unsupported flag fails `EINVAL`
  (`rename.2:467-469`). On `EINVAL`, gnulib's `renameatu`, which
  coreutils `mv` uses, emulates `RENAME_NOREPLACE` with `fstatat` then
  `renameat`, "not atomic" (`renameatu.c:100-104`, `121`, `142-157`),
  and fails `RENAME_EXCHANGE` with `ENOTSUP` (`renameatu.c:159-164`). So
  `mv --update=none-fail` silently loses atomicity on such a file
  system, and `mv --exchange` fails closed.
- N13 `statfs` magic: ext2/3/4 0xef53, btrfs 0x9123683e, xfs 0x58465342,
  tmpfs 0x01021994, FUSE 0x65735546 (`statfs.2:75-147`).
- N14 Mount namespaces copy the mount list at creation; later mounts
  propagate only through shared or slave mounts (`mount_namespaces.7:39-58`,
  `84-127`); systemd makes mounts shared at boot (`:997-1009`). The
  server sees its own namespace's mounts, so a check on its descriptors,
  never a path read from elsewhere, decides.

Consequence: Linux `openat2` and `renameat2` need native code, an N-API
addon (ADR-004 M2) or the experimental `node:ffi`. Neither call closes
A1, W5, A8 or a held folder moved after its check (items 1-4 below); each
needs the same protocol work in any option.

## Proposed design

Per item: today, failure sequence, fix, native versus Node.

### 1. Folder move or delete racing a sync (A1)

Today: `#inspect` walks the source and judges each entry
(`src/write/writer.ts:515-567`); `approve` runs once
(`writer.ts:302`, `340`); `#rename` re-checks only the source's inode and
kind, then runs `mv` (`writer.ts:582-608`). ADR-002 lists the gap.

Sequence: rule `deny path: inbox/hr/**` for the caller; the caller holds
`move` on `inbox/**` and `archive/**`.

1. Caller: `move inbox archive/inbox`. The walk finds no `inbox/hr`;
   `approve` allows.
2. During the walk or before `mv`, Sync writes `inbox/hr/salary.md`.
3. `mv` publishes `archive/inbox/hr/salary.md`; the deny no longer
   matches and the caller reads it. R63 broken. The window is the whole
   walk for files under already-walked folders, seconds on a large folder
   with `hold` or `judge` (inferred).

For `delete` the late file lands in `.trash`: hidden and restorable, but
moved without a decision (R60).

Fix, folder sources only (a file source keeps today's inode check; its
tags travel with it):

1. Stage: `mv` the source into this call's private folder
   `.trash/<UTC time>-<random>/<rel>` of the trash on the source's own
   mount (item 5), as `delete` does today. Sync writes by path
   (inferred), and the path is gone.
2. Re-inspect through the staged folder's held descriptor, reporting
   paths as the source's. A file whose stat key (dev, ino, size, mtime,
   ctime) matches the first pass and is not racy (ADR-003's 2 s rule)
   keeps its first judgment; any other file is read and judged again.
   `approve` runs on the second `Touched`.
3. Allowed: `delete` is done; `move` publishes the staged folder to the
   target with the no-replace `mv`, then removes the empty stamp folders.
4. Refused, changed, or past a bound or deadline: undo with a
   no-replace `mv` back to the source and answer `conflict`. If the source
   name was taken meanwhile, the folder stays in `.trash` and the answer
   is `conflict` with its trash path. Nothing is ever removed (R38).

Native versus Node: identical protocol either way; `renameat2` only saves
the `mv` processes. Node now.

### 2. A held folder moved after its re-check (ADR-002 residual)

Today: `#stillHeld` reads the folder's kernel path and mount (the
root's; with item 5, the folder's expected mount) before the commit
(`writer.ts:416-422`); `link`, `rename` and `mv` then act on the
held descriptor (`writer.ts:217`, `276`, `590`).

Sequence: a local process moves `vault/notes` to `/tmp/notes` between
`#stillHeld` and `link`; the create lands in `/tmp/notes/new.md`, outside
the root, and answers ok.

Fix: re-run `#stillHeld` after every commit. Moved: a create unlinks the
name it linked (only while it is still the temporary file's inode), a
move publish or update is undone as item 1 or item 3 undo it; the answer
is `conflict`. The window shrinks from "forever" to the commit-to-undo
span.

Native versus Node: no call binds a commit to a path: `openat2` resolves,
`linkat` and `renameat2` act on the descriptor wherever it now is. Node
now.

### 3. Update overwrites a change after its re-check (ADR-002 residual)

Today: `update` re-reads the revision, then `rename`s the temporary file
over the target (`writer.ts:271-276`). A Sync write between the two is
lost from the vault (kept only in Sync's history).

Fix: `mv --exchange` swaps the temporary file and the target (N6). The
old inode, now under the temporary name, is read through the held folder;
its inode must be the one re-checked and its revision the caller's.
Match: unlink it. Mismatch: exchange back and answer `conflict`; if that
fails, move the displaced version into `.trash/<stamp>/<rel>`.

The temporary file is written in the target's own folder
(`writeTemp(parent, …)`, `writer.ts:702-722`), so the exchange, like
`link` and `rename` today, never crosses a mount (N11). On a file system
without exchange support `mv` fails (N12) and the update answers an error
with the file unchanged.

Residual: a writer holding the old inode open and writing after the check
loses that write, as with `rename` today.

Native versus Node: `renameat2(RENAME_EXCHANGE)` in an addon saves the
process; the protocol is the same. Node now, through `mv` (N6).

### 4. New folders' ancestors not synced (TASK-002 W5)

Today: `#mkdir` makes each missing folder (`writer.ts:484-488`);
`#openFolders` closes each intermediate (`writer.ts:471`); `create` syncs
only the file's folder (`writer.ts:229`), `move` and `trash` the two end
folders (`writer.ts:316-319`, `360-365`).

Sequence: `create a/b/c.md` with `a` and `b` new; power fails within the
file system's commit interval; after reboot `b`'s entry in `a`, or `a`'s
in the root, is gone, and so is `c.md`, which was reported committed (N7).

Fix: `#openFolders` keeps each made folder's parent open; after the
commit, `fsync` each made folder and then its parent, deepest first; a
failure sets `cleanupFailed` (committed, durability unconfirmed). Each
`fsync` acts on its own folder's file system; a made folder's parent is
on the same mount, because a listed mount's folder is never made (item
5).

Native versus Node: `FileHandle.sync()` on a folder suffices. Node now.

### 5. Mounted folders inside the vault (A5, W28 option C)

Today: the writer checks `mnt_id` on every folder and file it opens
against the root's (`writer.ts:411-413`, `458`, `473`, `499`), so writes
refuse every mount; the resolver checks none
(`src/resolver/resolver.ts:88-112`, `src/resolver/fd.ts:147-187`), so
reads enter any mount. `fs.Stats.dev` cannot replace `mnt_id`: two mounts
of one file system share the device (N9 field 3, N11).

Sequences, today and under a naive allowlist:

1. The owner's user mounts an `sshfs` share on `vault/shared` (FUSE
   allows user mounts through its setuid helper (inferred)); a caller
   with `read` on `shared/**` reads the remote tree, and the kernel path
   read-back passes because the path is under the root. Writes and
   deletes there fail.
2. An allowlist that checks only the name: `vault/shared` drops off the
   network and unmounts; a create of `shared/new.md` lands in the empty
   mount-point folder on the root's file system, hidden once the share
   remounts.

Owner direction: W28 option C, "support mounted folders properly"
(typed confirmation pending, W48).

Configuration: key `mounts`, a list of vault-relative folder paths,
default `[]`. With the default every mount inside the vault is refused,
on reads and writes.

```yaml
mounts:
  - shared
  - media/photos
```

Shape, checked by load, `diff`, `explain`, `dry-run` and start (R9: an
invalid list refuses): each entry a string `segmentsOf` accepts (no
leading `/`, `.` or `..`; NFC; valid segments); no dot segment (never
served, R55); not the root; unique after NFC and case folding; at most
32 entries. Strings only: an object form (`{ path, writes }`) can later
sit beside them without breaking a file.

State, checked by start, `explain` and `dry-run` on the held root, never
by `diff` (it reads files without the vault, `config.ts:422-426`). Outer
entries first, the anchor opens each listed folder from the held root,
one `O_NOFOLLOW` segment at a time, so it is inside the root by
construction. It is ready when all hold, else closed with the state in
brackets:

1. it exists (`absent`) and is a folder (`not-a-folder`);
2. its `mnt_id` differs from its parent folder's, and that mount's
   `mountinfo` field 2 is the parent's mount ID: a mount point mounted on
   this folder (`not-a-mount`);
3. every folder above it is on its expected mount (below), so a listed
   path is never reached through an unlisted mount (`under-unlisted`);
4. its `mountinfo` fields 3 and 4 (device, folder of the file system)
   neither equal nor nest with the vault's own view of the root's file
   system or another listed mount's: a bind of `vault/notes` at
   `vault/alias` would serve each note under two paths, and a path limit
   on one would miss the other (`aliases`);
5. under WSL it passes the root's file system allowlist
   (`src/fs/root-type.ts`, ADR-004 F14) (`type-refused`).

For a ready mount the anchor records its mount ID, the listed folder's
`(dev, ino)` and `mountinfo` fields 3, 4 and 9, and whether it takes
writes. A closed entry never stops the start: the server prints one
warning naming the entry and its state, writes an audit line, and serves
nothing at or below it (W52).

Reads: the anchor gives each path an expected mount, the recorded mount
of the deepest ready listed path at or above it, else the root's. Every
opened folder and leaf must be on its expected mount, and a listed folder
must also keep its recorded `(dev, ino)`. Otherwise the open reads as
`special` (missing to a caller, R10) and the walk does not enter it:

- a mount at an unlisted path (a mount nested in a listed one, a
  bind-mounted file): `unlisted-mount`;
- a listed path unmounted, replaced or stacked over since start (N9), or
  whose mount ID was reused by another file system, which the recorded
  `(dev, ino)` catches (inferred: a new FUSE connection gets a new
  device): `mount-changed`;
- anything at or below a closed listed path: `mount-closed`.

A changed mount stays closed until the next start; nothing is re-accepted
while serving (W53). The anchor holds no descriptor into a listed mount
between requests, so an ordinary `umount` is not refused `EBUSY`. A
request already inside a lazily detached mount keeps its descriptors;
its kernel path read-back no longer equals `<root>/<rel>`, so it fails
`outside-root` (inferred from `umount.2:61-65`: the detached tree leaves
the mount table).

Writes, each on one mount:

- Create and update write the temporary file in the target's own folder
  (today, `writer.ts:702-722`), so `link`, `rename` and `mv --exchange`
  never cross a mount (N11). No shared temporary folder is used.
- A listed mount takes writes only when `writes: true` and its `statfs`
  type is ext4, btrfs, xfs or tmpfs, where `RENAME_NOREPLACE` is native
  (N12, N13; `RENAME_EXCHANGE` there inferred, proven by AC-15). Any
  other type (FUSE, NFS, cifs, vfat) is read-only to the server, because
  coreutils' fallback makes no-replace non-atomic (N12); a write there
  answers `invalid`, reason `read-only-mount` (W56).
- Delete moves into the trash on the source's own mount:
  `<mount>/.trash/<UTC time>-<random>/<path below the mount>`, made per
  call as today; the answer and the audit name it from the root
  (`shared/.trash/…`). `.trash` is a dot segment, so it is never served
  at any depth (R55). R59 says "the vault's `.trash/` folder": CHG
  needed (W55).
- A `move` whose ends have different expected mounts, or a `move` or
  `delete` whose source is or holds a listed folder, answers `invalid`,
  reason `cross-mount`, and changes nothing: `mv --no-copy` would fail
  `EXDEV` or `EBUSY` (N11), and copy-then-delete is neither atomic nor one
  reversible step (W54). The message says to create at the target and
  delete the source.
- No write makes a listed folder or anything below a closed one, so a
  create never lands in an empty mount-point folder.
- No-replace, exchange and `fsync` act per mount by construction: each
  commit names its target relative to a held folder on the target's
  expected mount.

Audit (`AuditRecord`, `src/contracts.ts:110-131`):

- At start, one `start` line per entry: `path` the listed path
  (configuration, not caller data); `outcome` `ok` with reason
  `mount-ready` or `mount-read-only`, or `unavailable` with
  `mount-absent`, `mount-not-a-folder`, `mount-not-a-mount`,
  `mount-under-unlisted`, `mount-aliases` or `mount-type-refused`.
- A refused read or write: rule `special`, reason `unlisted-mount`,
  `mount-changed` or `mount-closed`, the path hashed as for every
  denial.
- A refused write: reason `cross-mount` or `read-only-mount`.
- The first `mount-changed` per listed path while serving also goes to
  stderr, once.

`diff` and the accepted state: `AcceptedConfig` gains `mounts`, sorted; a
state recorded before it reads as `[]`. An added entry is a widening
(`mount-added`, needs `ack`, ADR-003 change safety); a removed one
narrows. `explain` prints the state of the path's listed mount, if any,
before the decision; `dry-run` prints every entry's state.

Decisions changed: `mounts`, `cross-mount` and `read-only-mount` are
public contract, decided in ADR-007 (M2). Its acceptance commit rewrites
ADR-002's `mnt_id` rule and delete target, ADR-003's change-safety list,
and ADR-004 G5; ADR-001 changes only in its residual line. PRD-001.R59
needs a CHG for the trash per mount (W55).

Native versus Node: Node reads `fdinfo` per opened entry (three more
system calls; S1 measures the cost against
`docs/records/verification/TASK-003-bench.md`), and `mountinfo` and
`statfs` once per entry at start. The addon would add one
`RESOLVE_NO_XDEV` lookup per mount (N5) and the unique mount ID (N10);
the rules stay.

### 6. The `.gitattributes` walk follows a swapped folder (A8)

Today: with no repository, `gitCryptMention` lists folders by absolute
path (`src/policy/facts.ts:335`) and opens each `.gitattributes` by
absolute path (`facts.ts:347`, `371`); `O_NOFOLLOW` covers only the last
component. It bypasses the resolver (R1).

Sequence: discovery lists `vault/sub` as a folder; a local process
replaces `sub` with a symlink to `/`; the walk lists and descends `/`,
opening every `.gitattributes` on the host. Discovery stalls on a large
tree, and whether an outside file contains `git-crypt` reaches the probe
error.

Fix: the walk runs on `resolver.entries`, admitting only dot entries
named `.gitattributes`, and reads each through `resolver.openStatus` with
the 1 MiB bound (`too-large` still counts as a mention). The change
detection by `lstat` (`facts.ts:303-313`, `608-625`) stays: a swap there
only changes a key, which triggers rediscovery.

Native versus Node: nothing native needed. Node now.

### 7. Directory anchors

Today: the resolver and the writer each pin the root with their own
`openRoot` (`src/wiring.ts:49`, `59`); the fact store and git use the
root path (`wiring.ts:34`, `facts.ts:688`). A root swapped between the
two `openRoot` calls at start leaves reads and writes on different trees.
Held-folder logic (`#where`, `#stillHeld`, `#sameMount`, `#openFolders`)
lives in the writer only.

Fix: `src/resolver/anchor.ts`, one job: hold folder descriptors under the
pinned root and prove them still there. It owns the pinned root, the
recorded mounts (the root's and each ready listed mount's identity, item
5), `open folder under anchor`, `still at its path`, `expected mount of a
path` and `on its expected mount`. Wiring pins the root and probes the
listed mounts once and passes the anchor to the resolver, the writer and
the fact store. An `openat2` backend can replace its internals later
without changing callers.

Binding git to the held root (run it with `cwd` `/proc/self/fd/<root>`)
is an open question, not this design: git reads attributes by path
(ADR-004 Breaks 7).

### 8. `--prev-config` placement race

Today: the file is opened and read (`src/config/config.ts:393-410`); then
`placementProblem` realpaths and stats the path and compares dev and
inode (`config.ts:480-506`). A path component swapped between them can
pass.

Risk: impact 4 (a baseline inside the root lets a caller defeat the
widening check), P1 (a local writer outside the vault racing the
operator's start; outside the MCP threat model): score 4, inherent and
residual. Fix cost: a held-parent placement walk, which duplicates
TASK-005 AC-5's identity checks unless it replaces them. Recommendation:
stays accepted; it moves with the configuration placement work in plan
backlog item 1.

## Architecture rules

- Only `src/resolver/` opens a vault path; `src/write/` and `src/policy/`
  reach the vault through `anchor.ts`, the resolver's `entries` and
  `openStatus`. Guard: `fsCallsDuring` (`src/resolver/testing.ts`) records
  no vault path opened by absolute path during a fact probe.
- Every commit is followed by its anchor re-check; guard: the item 2
  tests, one per commit kind.
- Every opened folder and leaf is on its expected mount, and every commit
  stays on one mount; guard: the item 5 tests (TASK-011 AC-2, AC-11 to
  AC-14).

## Alternatives

Full comparison and risk rows: ADR-007. Summary:

| Design | Closes | Cost |
| --- | --- | --- |
| A. N-API addon: `openat2`, `renameat2`, `linkat`, `mkdirat`, `fsync` | item 5's mount check, one `RESOLVE_NO_XDEV` lookup per mount; the unique mount ID (N10); ADR-001's read race (N5) | ADR-004's build, signing, memory-safety review; items 1-4, 6, 7 still need the Node protocol work |
| B. `node:ffi` to libc `syscall` and `renameat2` | as A | experimental API (N3), no errno contract, hand-written `open_how`; ADR-004 W3 rejected FFI |
| C. Node on `/proc/self/fd` anchors: items 1-7 (recommended) | items 1-7 | three more `mv` runs per folder move, one per update; `fdinfo` reads per opened entry; a reused mount ID caught only by `(dev, ino)` |
| D. Keep today's code | nothing | residual risks stay |

C closes every item A closes except ADR-001's out-and-back read race
(impact 4, P1, kept in ADR-001); A without C closes neither A1 nor W5 nor
A8. A stays the ADR-004 path, built once for macOS and Windows.

Mounts (item 5), any design above: M1 refuse every mount (the earlier
proposal); M2 listed mounts with recorded identity (W28 option C,
recommended); M3 serve any mount, checking only the path. ADR-007 compares
them with risk rows.

## Data and security

No new data or storage; no network of its own. Displaced content (failed
undo, staged folders after a crash) lands under the `.trash/` of its own
mount, hidden and never served; the audit record names the trash path,
never content. Listing a mount makes the server trust that file system's
answers: a network or FUSE file system that reports one stat for two
contents can pass `readChecked`'s before-and-after stat (ADR-007 risk
row); README says so beside the `mounts` key.

## Rollout and rollback

Each slice is one commit and reverts alone. New refusals (`conflict` on
move and delete; unlisted, changed and closed mounts on reads;
`cross-mount` and `read-only-mount` on writes) appear in the audit log.
With `mounts` absent nothing new is served: rolling back S6 or S7 only
closes listed mounts again. A crash during a staged move leaves the
folder in the `.trash/<stamp>/<rel>` of its mount; README states where to
restore it.

## Verification

Deterministic hooks, no timing: each race step runs inside a writer or
resolver hook at the exact step (`afterInspect`, `afterStage`,
`afterPublish`, `afterExchange`, `syncOf`, `mountOf`; the fact store's
`afterList`). Each fix lands with a test that fails on today's tree.
Mount tests run without privileges: they inject `mountOf` (mount ID per
held descriptor), `mountInfoOf` (parsed `mountinfo` lines) and `statfsOf`
(`src/fs/root-type.ts`) into the anchor, because the test host refuses
unprivileged user namespaces (`writer.attack.test.ts:605`); the real
`fdinfo` and `mountinfo` parsers keep tests on fixed text. One privileged
evidence run, by the owner on an Ubuntu host (W57), mounts a tmpfs and a
loop ext4 inside a scratch vault and records the kernel's answers. The
`mv --exchange` call is checked with `strace` where installed, as
`writer.attack.test.ts:257` does for `RENAME_NOREPLACE`. Acceptance items:
TASK-011.

## Open questions

- Owner: W28 option C in writing (W48); a listed mount absent at start
  (W52) or changed while serving (W53); moves across mounts (W54); trash
  per mount and the R59 change (W55); which listed mounts take writes
  (W56); the privileged evidence run (W57).
- Git run in the held root through `/proc/self/fd/<root>` as its `cwd`:
  untested; belongs to ADR-004's revision (binds policy facts to the
  root).
